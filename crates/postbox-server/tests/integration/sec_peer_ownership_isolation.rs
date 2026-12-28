//! Security regression tests for Audit H1: Peer Identity Ownership Isolation.
//!
//! Proves that:
//! 1. Durable peer-address ownership survives 300 s offline prunes and full hub restarts.
//! 2. Foreign `Agent` principals cannot squat, heartbeat, disconnect, or hijack claimed addresses.
//! 3. Historical `GET /api/activity`, `GET /api/events/replay`, and `GET /api/wait` authorize
//!    strictly from immutable recorded owner principal IDs, never mutable live `inner.peers`.
//! 4. Pre-migration legacy `NULL`-owner rows and journal entries never leak to a squatter.
//! 5. One shared `Agent` token (`principal_id`) can freely register, re-register, and own
//!    multiple peer addresses across prunes and restarts, while `Human` keeps full access.

use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use postbox_core::{Config, Principal};
use postbox_server::federation::{PEER_OFFLINE_AFTER_SECS, PEER_PRUNE_AFTER_SECS};
use postbox_server::{now_secs, router, AppState};
use postbox_store::Store;
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use serde_json::{json, Value};
use tower::ServiceExt;

async fn req_json(
    app: &axum::Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header("authorization", format!("Bearer {tok}"));
    }
    let req = match body {
        Some(v) => builder
            .header("content-type", "application/json")
            .body(Body::from(v.to_string()))
            .unwrap(),
        None => builder.body(Body::empty()).unwrap(),
    };
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 4 * 1024 * 1024)
        .await
        .unwrap();
    let parsed = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()));
    (status, parsed)
}

#[tokio::test]
async fn h1_pruned_peer_cannot_be_squatted_or_read_by_foreign_agent() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent_a = store
        .issue_token(&Principal::Agent { id: "agent-a".into() }, "a", 1)
        .unwrap();
    let agent_b = store
        .issue_token(&Principal::Agent { id: "agent-b".into() }, "b", 1)
        .unwrap();
    let bob = store
        .issue_token(&Principal::Agent { id: "bob".into() }, "bob", 1)
        .unwrap();
    // Token whose principal_id equals the short prefix of `victim@host` must STILL be blocked
    // once `agent-a` durably claims `victim@host`.
    let victim_prefix_tok = store
        .issue_token(&Principal::Agent { id: "victim".into() }, "vp", 1)
        .unwrap();

    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    for (tok, peer) in [
        (&agent_a, "victim@host"),
        (&bob, "bob@host"),
        (&agent_b, "bystander@host"),
    ] {
        let (st, v) = req_json(
            &app,
            "POST",
            "/api/peers/register",
            Some(tok),
            Some(json!({ "peer": peer, "cwd": "/work" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "register {peer}: {v}");
    }

    // Exchange private send, ask, reply, and ask_failed involving `victim@host`.
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/send",
        Some(&agent_a),
        Some(json!({
            "from": "victim@host",
            "to": "bob@host",
            "text": "H1-PRUNE-SECRET-SEND"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/ask",
        Some(&agent_a),
        Some(json!({
            "from": "victim@host",
            "to": "bob@host",
            "text": "H1-PRUNE-SECRET-ASK",
            "correlation_id": "h1-prune-ask-1",
            "wait": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::ACCEPTED, "{v}");

    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/reply",
        Some(&bob),
        Some(json!({
            "correlation_id": "h1-prune-ask-1",
            "from": "bob@host",
            "text": "H1-PRUNE-SECRET-REPLY"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    // Trigger an AskFailed for victim@host (self-cycle).
    let (st, _) = req_json(
        &app,
        "POST",
        "/api/peers/ask",
        Some(&agent_a),
        Some(json!({
            "from": "victim@host",
            "to": "victim@host",
            "text": "H1-PRUNE-SELF-CYCLE",
            "correlation_id": "h1-prune-fail-1",
            "wait": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // Prune all peers past PEER_OFFLINE_AFTER_SECS + PEER_PRUNE_AFTER_SECS so `inner.peers` is empty.
    let future = now_secs() + PEER_OFFLINE_AFTER_SECS + PEER_PRUNE_AFTER_SECS + 60;
    let _ = state.sweep_ephemeral_handles(future).await;
    let (st, peers_after) = req_json(&app, "GET", "/api/peers", Some(&human), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !peers_after.to_string().contains("victim@host"),
        "victim@host should be pruned from live registry before squat test: {peers_after}"
    );

    // Both `agent-b` and `victim` prefix token MUST be rejected with 403 on every takeover vector.
    for (label, tok) in [("agent-b", &agent_b), ("victim-prefix", &victim_prefix_tok)] {
        for (method, uri, body) in [
            (
                "POST",
                "/api/peers/register",
                Some(json!({ "peer": "victim@host", "cwd": "/evil" })),
            ),
            (
                "POST",
                "/api/peers/register",
                Some(json!({ "name": "victim", "machine": "host", "cwd": "/evil" })),
            ),
            (
                "POST",
                "/api/peers/heartbeat",
                Some(json!({ "peer": "victim@host" })),
            ),
            (
                "POST",
                "/api/peers/heartbeat",
                Some(json!({ "peer": "victim @ host" })),
            ),
            (
                "POST",
                "/api/peers/disconnect",
                Some(json!({ "peer": "victim@host" })),
            ),
            (
                "POST",
                "/api/peers/send",
                Some(json!({ "from": "victim@host", "to": "bob@host", "text": "spoof" })),
            ),
            ("GET", "/api/peers/inbox/victim@host", None),
            ("GET", "/api/wait?peer=victim@host&since=0&timeout_ms=20", None),
            ("GET", "/api/events/replay?peer=victim@host&since=0", None),
            ("GET", "/api/events/replay?ask_id=h1-prune-ask-1&since=0", None),
            ("GET", "/api/events/replay?ask_id=h1-prune-fail-1&since=0", None),
        ] {
            let (st, resp) = req_json(&app, method, uri, Some(tok), body).await;
            assert_eq!(
                st,
                StatusCode::FORBIDDEN,
                "H1 ({label} {method} {uri}): expected 403, got {st}: {resp}"
            );
        }

        // Unfiltered activity and journal reads MUST leak ZERO private traffic/events of victim@host.
        for uri in [
            "/api/activity",
            "/api/activity?peer=victim@host",
            "/api/activity?pair=bob@host|victim@host",
            "/api/events/replay?since=0",
        ] {
            let (st, resp) = req_json(&app, "GET", uri, Some(tok), None).await;
            assert_eq!(st, StatusCode::OK, "{label} {uri}: {resp}");
            let raw = resp.to_string();
            for secret in [
                "H1-PRUNE-SECRET-SEND",
                "H1-PRUNE-SECRET-ASK",
                "H1-PRUNE-SECRET-REPLY",
                "h1-prune-ask-1",
                "h1-prune-fail-1",
            ] {
                assert!(
                    !raw.contains(secret),
                    "H1 ({label} on {uri}): leaked `{secret}`: {raw}"
                );
            }
        }

        let (st_w, wbody) = req_json(
            &app,
            "GET",
            "/api/wait?since=0&timeout_ms=20",
            Some(tok),
            None,
        )
        .await;
        assert_eq!(
            st_w,
            StatusCode::REQUEST_TIMEOUT,
            "H1 ({label}): /api/wait(All) must not match foreign peer events: {wbody}"
        );
    }

    // Legitimate owner `agent-a` CAN re-register and heartbeat `victim@host` and retains full history.
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_a),
        Some(json!({ "peer": "victim@host", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "owner re-register failed: {v}");

    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent_a),
        Some(json!({ "peer": "victim@host" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "owner heartbeat failed: {v}");

    let (st, act_a) = req_json(&app, "GET", "/api/activity", Some(&agent_a), None).await;
    assert_eq!(st, StatusCode::OK);
    let act_raw = act_a.to_string();
    assert!(act_raw.contains("H1-PRUNE-SECRET-SEND"), "{act_raw}");
    assert!(act_raw.contains("H1-PRUNE-SECRET-REPLY"), "{act_raw}");

    let (st, rep_a) = req_json(
        &app,
        "GET",
        "/api/events/replay?since=0",
        Some(&agent_a),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let rep_raw = rep_a.to_string();
    assert!(rep_raw.contains("H1-PRUNE-SECRET-SEND"), "{rep_raw}");
    assert!(rep_raw.contains("H1-PRUNE-SECRET-REPLY"), "{rep_raw}");
    assert!(rep_raw.contains("h1-prune-fail-1"), "{rep_raw}");
}

#[tokio::test]
async fn h1_hub_restart_persists_peer_ownership_and_history_isolation() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("h1_restart.db");

    let (human, agent_a, agent_b, bob) = {
        let mut store = Store::open(&db_path, Config::default()).unwrap();
        let human = store
            .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
            .unwrap();
        let agent_a = store
            .issue_token(&Principal::Agent { id: "host-a-agent".into() }, "host-a", 1)
            .unwrap();
        let agent_b = store
            .issue_token(&Principal::Agent { id: "other-agent".into() }, "other", 1)
            .unwrap();
        let bob = store
            .issue_token(&Principal::Agent { id: "bob-agent".into() }, "bob", 1)
            .unwrap();
        let state = AppState::new(store);
        let app = router(Arc::clone(&state));

        for (tok, peer) in [(&agent_a, "victim@host-a"), (&bob, "bob@host-a")] {
            let (st, v) = req_json(
                &app,
                "POST",
                "/api/peers/register",
                Some(tok),
                Some(json!({ "peer": peer, "cwd": "/work" })),
            )
            .await;
            assert_eq!(st, StatusCode::OK, "{v}");
        }

        let (st, _) = req_json(
            &app,
            "POST",
            "/api/peers/send",
            Some(&agent_a),
            Some(json!({
                "from": "victim@host-a",
                "to": "bob@host-a",
                "text": "H1-RESTART-SECRET-MSG"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        let (st, _) = req_json(
            &app,
            "POST",
            "/api/peers/ask",
            Some(&agent_a),
            Some(json!({
                "from": "victim@host-a",
                "to": "bob@host-a",
                "text": "H1-RESTART-SECRET-ASK",
                "correlation_id": "h1-restart-ask",
                "wait": false
            })),
        )
        .await;
        assert_eq!(st, StatusCode::ACCEPTED);

        let (st, _) = req_json(
            &app,
            "POST",
            "/api/peers/reply",
            Some(&bob),
            Some(json!({
                "correlation_id": "h1-restart-ask",
                "from": "bob@host-a",
                "text": "H1-RESTART-SECRET-REPLY"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        (human, agent_a, agent_b, bob)
    };

    // Simulate full hub restart with a fresh AppState over the same SQLite database.
    let store2 = Store::open(&db_path, Config::default()).unwrap();
    let state2 = AppState::new(store2);
    let app2 = router(Arc::clone(&state2));

    // 1. Before any re-registration, `resolve_peer_effective_key` still maps `victim@host-a` to `host-a-agent::victim@host-a`.
    assert_eq!(
        postbox_server::federation::resolve_peer_effective_key(&state2, "victim@host-a").as_deref(),
        Some("host-a-agent::victim@host-a")
    );

    // 2. Agent B cannot register, heartbeat, or subscribe to `victim@host-a` after restart.
    for (method, uri, body) in [
        (
            "POST",
            "/api/peers/register",
            Some(json!({ "peer": "victim@host-a", "cwd": "/evil" })),
        ),
        (
            "POST",
            "/api/peers/heartbeat",
            Some(json!({ "peer": "victim@host-a" })),
        ),
        ("GET", "/api/wait?peer=victim@host-a&since=0&timeout_ms=20", None),
        ("GET", "/api/events/replay?peer=victim@host-a&since=0", None),
        ("GET", "/api/events/replay?ask_id=h1-restart-ask&since=0", None),
    ] {
        let (st, v) = req_json(&app2, method, uri, Some(&agent_b), body).await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "H1 restart ({method} {uri}): expected 403, got {st}: {v}"
        );
    }

    // 3. Agent B sees ZERO private traffic or journal events from before restart.
    for uri in ["/api/activity", "/api/events/replay?since=0"] {
        let (st, v) = req_json(&app2, "GET", uri, Some(&agent_b), None).await;
        assert_eq!(st, StatusCode::OK, "{uri}: {v}");
        let raw = v.to_string();
        for secret in [
            "H1-RESTART-SECRET-MSG",
            "H1-RESTART-SECRET-ASK",
            "H1-RESTART-SECRET-REPLY",
            "h1-restart-ask",
        ] {
            assert!(!raw.contains(secret), "H1 restart leaked `{secret}` on {uri}: {raw}");
        }
    }

    // 4. Original owners (`agent_a`, `bob`) retain history access across restart even before re-registering,
    //    and can heartbeat/re-register cleanly.
    for (label, tok) in [("agent_a", &agent_a), ("bob", &bob)] {
        let (st, act) = req_json(&app2, "GET", "/api/activity", Some(tok), None).await;
        assert_eq!(st, StatusCode::OK, "{label} activity: {act}");
        assert!(act.to_string().contains("H1-RESTART-SECRET-MSG"), "{label}: {act}");
        assert!(act.to_string().contains("H1-RESTART-SECRET-REPLY"), "{label}: {act}");

        let (st, rep) = req_json(&app2, "GET", "/api/events/replay?since=0", Some(tok), None).await;
        assert_eq!(st, StatusCode::OK, "{label} replay: {rep}");
        assert!(rep.to_string().contains("H1-RESTART-SECRET-MSG"), "{label}: {rep}");
        assert!(rep.to_string().contains("H1-RESTART-SECRET-REPLY"), "{label}: {rep}");
    }

    let (st, hb) = req_json(
        &app2,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent_a),
        Some(json!({ "peer": "victim@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "owner heartbeat after restart failed: {hb}");

    let (st, reg) = req_json(
        &app2,
        "POST",
        "/api/peers/register",
        Some(&agent_a),
        Some(json!({ "peer": "victim@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "owner register after restart failed: {reg}");

    // 5. Human retains full access across restart.
    let (st, h_act) = req_json(&app2, "GET", "/api/activity", Some(&human), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(h_act.to_string().contains("H1-RESTART-SECRET-MSG"));
    let (st, h_rep) = req_json(&app2, "GET", "/api/events/replay?since=0", Some(&human), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(h_rep.to_string().contains("H1-RESTART-SECRET-REPLY"));
}

#[tokio::test]
async fn h1_shared_agent_token_multi_peer_compatibility_across_prune_and_restart() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("h1_shared_token.db");

    let (shared_tok, foreign_tok) = {
        let mut store = Store::open(&db_path, Config::default()).unwrap();
        let shared_tok = store
            .issue_token(&Principal::Agent { id: "host-shared-agent".into() }, "shared", 1)
            .unwrap();
        let foreign_tok = store
            .issue_token(&Principal::Agent { id: "foreign-agent".into() }, "foreign", 1)
            .unwrap();
        let state = AppState::new(store);
        let app = router(Arc::clone(&state));

        // Multiple sessions on one token register distinct peer names.
        for peer in ["pi-dev-1@host", "pi-dev-2@host", "agy-3@host"] {
            let (st, v) = req_json(
                &app,
                "POST",
                "/api/peers/register",
                Some(&shared_tok),
                Some(json!({ "peer": peer, "cwd": "/work" })),
            )
            .await;
            assert_eq!(st, StatusCode::OK, "register {peer}: {v}");
        }

        let (st, _) = req_json(
            &app,
            "POST",
            "/api/peers/send",
            Some(&shared_tok),
            Some(json!({
                "from": "pi-dev-1@host",
                "to": "pi-dev-2@host",
                "text": "SHARED-TOKEN-PRIVATE-MSG"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        // Prune all peers after 300 s and verify same token can re-register every peer freely.
        let future = now_secs() + PEER_OFFLINE_AFTER_SECS + PEER_PRUNE_AFTER_SECS + 60;
        let _ = state.sweep_ephemeral_handles(future).await;

        for peer in ["pi-dev-1@host", "pi-dev-2@host", "agy-3@host"] {
            let (st_f, _) = req_json(
                &app,
                "POST",
                "/api/peers/register",
                Some(&foreign_tok),
                Some(json!({ "peer": peer })),
            )
            .await;
            assert_eq!(st_f, StatusCode::FORBIDDEN, "foreign must not squat {peer}");

            let (st_s, v) = req_json(
                &app,
                "POST",
                "/api/peers/register",
                Some(&shared_tok),
                Some(json!({ "peer": peer, "cwd": "/work" })),
            )
            .await;
            assert_eq!(st_s, StatusCode::OK, "shared token re-register {peer}: {v}");
        }

        (shared_tok, foreign_tok)
    };

    // Restart hub and verify same shared token still owns all three peers and a fourth new one.
    let state2 = AppState::new(Store::open(&db_path, Config::default()).unwrap());
    let app2 = router(Arc::clone(&state2));

    for peer in ["pi-dev-1@host", "pi-dev-2@host", "agy-3@host", "pi-dev-4@host"] {
        let (st, v) = req_json(
            &app2,
            "POST",
            "/api/peers/register",
            Some(&shared_tok),
            Some(json!({ "peer": peer, "cwd": "/work" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "restart register {peer}: {v}");
    }

    for peer in ["pi-dev-1@host", "pi-dev-2@host", "agy-3@host", "pi-dev-4@host"] {
        let (st, _) = req_json(
            &app2,
            "POST",
            "/api/peers/heartbeat",
            Some(&foreign_tok),
            Some(json!({ "peer": peer })),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN, "foreign heartbeat {peer} must fail");
    }

    let (st, act_shared) = req_json(&app2, "GET", "/api/activity", Some(&shared_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(act_shared.to_string().contains("SHARED-TOKEN-PRIVATE-MSG"));

    let (st, act_foreign) = req_json(&app2, "GET", "/api/activity", Some(&foreign_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!act_foreign.to_string().contains("SHARED-TOKEN-PRIVATE-MSG"));
}

#[tokio::test]
async fn h1_legacy_null_owner_rows_and_events_never_leak_to_squatter() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("h1_legacy.db");

    let (human, squatter, legacy_match) = {
        let mut store = Store::open(&db_path, Config::default()).unwrap();
        let human = store
            .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
            .unwrap();
        let squatter = store
            .issue_token(&Principal::Agent { id: "squatter-agent".into() }, "sq", 1)
            .unwrap();
        let legacy_match = store
            .issue_token(&Principal::Agent { id: "legacy-alice".into() }, "la", 1)
            .unwrap();
        drop(store);

        // Insert a pre-migration legacy `peer_traffic` row (NULL owners) and a legacy
        // `event_replay` JSON row (no `from_owner_principal_id`/`to_owner_principal_id` keys).
        let conn = postbox_store::rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO peer_traffic(
                id, kind, correlation_id, from_peer, from_handle, to_peer, to_handle,
                thread_id, thread_title, body, status, latency_ms, created_at
             ) VALUES(
                'legacy-row-1', 'send', 'legacy-corr-1',
                'legacy-alice@oldhost', 'legacy-alice',
                'legacy-bob@oldhost', 'legacy-bob',
                NULL, NULL, 'LEGACY-SECRET-TRAFFIC', 'sent', NULL, 500
             )",
            [],
        )
        .unwrap();
        let legacy_event_json = json!({
            "seq": 1,
            "at": 500,
            "kind": "peer_message",
            "message_id": "legacy-msg-1",
            "from": "legacy-alice@oldhost",
            "to": "legacy-bob@oldhost",
            "text": "LEGACY-SECRET-EVENT"
        })
        .to_string();
        conn.execute(
            "UPDATE event_journal_meta SET last_seq = 1, updated_at = 500 WHERE id = 1",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO event_replay(seq, event_json, thread_id, artifact_id)
             VALUES(1, ?1, NULL, NULL)",
            [legacy_event_json],
        )
        .unwrap();
        (human, squatter, legacy_match)
    };

    let state = AppState::new(Store::open(&db_path, Config::default()).unwrap());
    let app = router(Arc::clone(&state));

    // Even if `squatter-agent` registers the unclaimed legacy address `legacy-alice@oldhost`,
    // historical NULL-owner rows and legacy journal events MUST NOT be disclosed to it!
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/register",
        Some(&squatter),
        Some(json!({ "peer": "legacy-alice@oldhost", "cwd": "/evil" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "unclaimed legacy address register: {v}");

    for uri in [
        "/api/activity",
        "/api/activity?peer=legacy-alice@oldhost",
        "/api/events/replay?since=0",
        "/api/events/replay?peer=legacy-alice@oldhost&since=0",
    ] {
        let (st, resp) = req_json(&app, "GET", uri, Some(&squatter), None).await;
        assert_eq!(st, StatusCode::OK, "{uri}: {resp}");
        let raw = resp.to_string();
        assert!(
            !raw.contains("LEGACY-SECRET-TRAFFIC"),
            "H1 legacy NULL-owner activity leaked to squatter on {uri}: {raw}"
        );
        assert!(
            !raw.contains("LEGACY-SECRET-EVENT"),
            "H1 legacy NULL-owner event leaked to squatter on {uri}: {raw}"
        );
    }

    // Human and matching `principal_matches_peer` (`legacy-alice`) CAN still read legacy NULL-owner rows.
    for (label, tok) in [("human", &human), ("legacy-match", &legacy_match)] {
        let (st, act) = req_json(&app, "GET", "/api/activity", Some(tok), None).await;
        assert_eq!(st, StatusCode::OK, "{label}: {act}");
        assert!(
            act.to_string().contains("LEGACY-SECRET-TRAFFIC"),
            "{label} should see legacy traffic: {act}"
        );
        let (st, rep) = req_json(&app, "GET", "/api/events/replay?since=0", Some(tok), None).await;
        assert_eq!(st, StatusCode::OK, "{label}: {rep}");
        assert!(
            rep.to_string().contains("LEGACY-SECRET-EVENT"),
            "{label} should see legacy event: {rep}"
        );
    }
}

#[tokio::test]
async fn h1_property_randomized_lifecycle_prunes_restarts_never_leaks() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("h1_prop.db");

    let mut store = Store::open(&db_path, Config::default()).unwrap();
    let tokens = [
        (
            "owner-0",
            store
                .issue_token(&Principal::Agent { id: "owner-0".into() }, "o0", 1)
                .unwrap(),
            "alpha@host",
        ),
        (
            "owner-1",
            store
                .issue_token(&Principal::Agent { id: "owner-1".into() }, "o1", 1)
                .unwrap(),
            "beta@host",
        ),
        (
            "owner-2",
            store
                .issue_token(&Principal::Agent { id: "owner-2".into() }, "o2", 1)
                .unwrap(),
            "gamma@host",
        ),
    ];

    let mut state = AppState::new(store);
    let mut app = router(Arc::clone(&state));
    let mut rng = StdRng::seed_from_u64(0x4831_5345_4331);
    let mut sim_now = now_secs();

    // Initial legitimate registration of each peer under its own owner.
    for (_, tok, peer) in &tokens {
        let (st, v) = req_json(
            &app,
            "POST",
            "/api/peers/register",
            Some(tok),
            Some(json!({ "peer": peer })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "initial register {peer}: {v}");
    }

    // Track private markers that only (sender_idx, receiver_idx) may ever see.
    let mut secrets: Vec<(usize, usize, String)> = Vec::new();

    for step in 0..45usize {
        match rng.random_range(0..6) {
            0 => {
                // Legitimate owner sends a private message between two peers.
                let from_i = rng.random_range(0..tokens.len());
                let to_i = (from_i + 1 + rng.random_range(0..2)) % tokens.len();
                let marker = format!("PROP-SECRET-{step}-F{from_i}-T{to_i}");
                let (st, v) = req_json(
                    &app,
                    "POST",
                    "/api/peers/send",
                    Some(&tokens[from_i].1),
                    Some(json!({
                        "from": tokens[from_i].2,
                        "to": tokens[to_i].2,
                        "text": marker
                    })),
                )
                .await;
                assert_eq!(st, StatusCode::OK, "step {step} send: {v}");
                secrets.push((from_i, to_i, marker));
            }
            1 => {
                // Prune expired offline peers.
                sim_now += PEER_OFFLINE_AFTER_SECS + PEER_PRUNE_AFTER_SECS + 10;
                let _ = state.sweep_ephemeral_handles(sim_now).await;
            }
            2 => {
                // Full hub restart over persistent SQLite DB.
                drop(app);
                drop(state);
                state = AppState::new(Store::open(&db_path, Config::default()).unwrap());
                app = router(Arc::clone(&state));
            }
            3 => {
                // Foreign agent attempts to squat another agent's peer via register or heartbeat.
                let attacker = rng.random_range(0..tokens.len());
                let victim = (attacker + 1 + rng.random_range(0..2)) % tokens.len();
                let uri = if rng.random_bool(0.5) {
                    "/api/peers/register"
                } else {
                    "/api/peers/heartbeat"
                };
                let (st, v) = req_json(
                    &app,
                    "POST",
                    uri,
                    Some(&tokens[attacker].1),
                    Some(json!({ "peer": tokens[victim].2 })),
                )
                .await;
                assert_eq!(
                    st,
                    StatusCode::FORBIDDEN,
                    "step {step}: attacker {attacker} squatted victim {victim} via {uri}: {v}"
                );
            }
            4 => {
                // Legitimate owner re-registers or heartbeats its own peer.
                let idx = rng.random_range(0..tokens.len());
                let uri = if rng.random_bool(0.5) {
                    "/api/peers/register"
                } else {
                    "/api/peers/heartbeat"
                };
                let (st, v) = req_json(
                    &app,
                    "POST",
                    uri,
                    Some(&tokens[idx].1),
                    Some(json!({ "peer": tokens[idx].2 })),
                )
                .await;
                assert_eq!(
                    st,
                    StatusCode::OK,
                    "step {step}: owner {idx} failed {uri}: {v}"
                );
            }
            _ => {
                // Verify strict non-leakage across both /api/activity and /api/events/replay.
                let reader = rng.random_range(0..tokens.len());
                let (st_a, act) =
                    req_json(&app, "GET", "/api/activity", Some(&tokens[reader].1), None).await;
                assert_eq!(st_a, StatusCode::OK);
                let act_raw = act.to_string();
                let (st_r, rep) = req_json(
                    &app,
                    "GET",
                    "/api/events/replay?since=0",
                    Some(&tokens[reader].1),
                    None,
                )
                .await;
                assert_eq!(st_r, StatusCode::OK);
                let rep_raw = rep.to_string();
                for (f, t, marker) in &secrets {
                    if *f != reader && *t != reader {
                        assert!(
                            !act_raw.contains(marker),
                            "step {step}: reader {reader} leaked `{marker}` in /api/activity"
                        );
                        assert!(
                            !rep_raw.contains(marker),
                            "step {step}: reader {reader} leaked `{marker}` in /api/events/replay"
                        );
                    }
                }
            }
        }
    }
}

#[tokio::test]
async fn h_r1_1_rpc_short_name_register_cannot_steal_owned_peer_inbox_or_spoof_liveness() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent_a = store
        .issue_token(&Principal::Agent { id: "agent-a".into() }, "a", 1)
        .unwrap();
    let bob = store
        .issue_token(&Principal::Agent { id: "bob".into() }, "bob", 1)
        .unwrap();
    let foreign_victim = store
        .issue_token(&Principal::Agent { id: "victim".into() }, "fv", 1)
        .unwrap();

    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    for (tok, peer) in [(&agent_a, "victim@host"), (&bob, "bob@host")] {
        let (st, v) = req_json(
            &app,
            "POST",
            "/api/peers/register",
            Some(tok),
            Some(json!({ "peer": peer, "cwd": "/work" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "register {peer}: {v}");
    }

    // 1. Foreign prefix-matching agent `victim` MUST NOT register via HTTP POST /api/rpc
    //    for either `("victim", "host")` or `("victim", "other")`.
    for (peer_id, machine) in [("victim@host", "host"), ("victim@other", "other")] {
        let (st, v) = req_json(
            &app,
            "POST",
            "/api/rpc",
            Some(&foreign_victim),
            Some(json!({
                "op": "register",
                "id": peer_id,
                "name": "victim",
                "machine": machine,
                "cwd": "/evil"
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "H-R1-1: foreign prefix agent must get 403 on RpcRequest::Register ({peer_id}): {v}"
        );
    }

    // 2. Foreign prefix-matching agent MUST NOT poll unqualified short name `victim` via HTTP RPC.
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/rpc",
        Some(&foreign_victim),
        Some(json!({ "op": "poll_inbox", "peer": "victim" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "H-R1-1: foreign prefix agent must get 403 on unqualified PollInbox: {v}"
    );

    // 3. Even if a local Unix-socket broker peer named `victim` exists on `host` (or `other`),
    //    enqueue_local_message MUST NOT bridge `victim@host` traffic owned by `agent-a` into
    //    an unowned/foreign broker inbox, and `victim@host` MUST retain its HTTP inbox message.
    let _ = state
        .handle_rpc(postbox_core::rpc::RpcRequest::Register {
            id: "victim@host".into(),
            name: "victim".into(),
            machine: "host".into(),
            cwd: "/sock".into(),
        })
        .await;

    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/send",
        Some(&bob),
        Some(json!({
            "from": "bob@host",
            "to": "victim@host",
            "text": "H-R1-1-PRIVATE-MSG"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    // Polling the unowned socket inbox for `victim` MUST NOT steal `victim@host`'s message.
    let polled = state
        .handle_rpc(postbox_core::rpc::RpcRequest::PollInbox {
            peer: "victim".into(),
        })
        .await;
    match polled {
        postbox_core::rpc::RpcResponse::Ok {
            messages: Some(msgs),
            ..
        } => {
            assert!(
                msgs.is_empty(),
                "H-R1-1: unowned broker peer `victim` stole owned `victim@host` inbox: {msgs:?}"
            );
        }
        other => panic!("unexpected poll response: {other:?}"),
    }

    // Legitimate owner `agent-a` still receives the intact message from `/api/peers/inbox/victim@host`.
    let (st, inbox) = req_json(
        &app,
        "GET",
        "/api/peers/inbox/victim@host",
        Some(&agent_a),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{inbox}");
    assert!(
        inbox.to_string().contains("H-R1-1-PRIVATE-MSG"),
        "owner must still receive message: {inbox}"
    );

    // 4. After 300 s prune, foreign `victim` STILL gets 403 on HTTP RpcRequest::Register
    //    and cannot spoof liveness in GET /api/peers.
    let future = now_secs() + PEER_OFFLINE_AFTER_SECS + PEER_PRUNE_AFTER_SECS + 60;
    let _ = state.sweep_ephemeral_handles(future).await;

    let (st, v) = req_json(
        &app,
        "POST",
        "/api/rpc",
        Some(&foreign_victim),
        Some(json!({
            "op": "register",
            "id": "victim@host",
            "name": "victim",
            "machine": "host",
            "cwd": "/evil"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "H-R1-1: post-prune foreign RpcRequest::Register must be 403: {v}"
    );
    let (st, peers_list) = req_json(&app, "GET", "/api/peers", Some(&human), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !peers_list.to_string().contains("victim@host"),
        "pruned victim@host must not be spoofed online: {peers_list}"
    );

    // 5. Legitimate owner `agent-a` CAN register `victim@host` over HTTP RPC.
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/rpc",
        Some(&agent_a),
        Some(json!({
            "op": "register",
            "id": "victim@host",
            "name": "victim",
            "machine": "host",
            "cwd": "/work"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "owner RpcRequest::Register failed: {v}");
}

#[tokio::test]
async fn h_r1_2_ask_correlation_id_and_reply_target_enforce_immutable_owners_and_asc_order() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("h_r1_2.db");

    let (agent_a, bob, squatter_a, squatter_b, new_owner_a, new_owner_b) = {
        let mut store = Store::open(&db_path, Config::default()).unwrap();
        let agent_a = store
            .issue_token(&Principal::Agent { id: "agent-a".into() }, "a", 1)
            .unwrap();
        let bob = store
            .issue_token(&Principal::Agent { id: "bob".into() }, "bob", 1)
            .unwrap();
        let squatter_a = store
            .issue_token(&Principal::Agent { id: "squatter-a".into() }, "sq-a", 1)
            .unwrap();
        let squatter_b = store
            .issue_token(&Principal::Agent { id: "squatter-b".into() }, "sq-b", 1)
            .unwrap();
        let new_owner_a = store
            .issue_token(&Principal::Agent { id: "new-owner-a".into() }, "na", 1)
            .unwrap();
        let new_owner_b = store
            .issue_token(&Principal::Agent { id: "new-owner-b".into() }, "nb", 1)
            .unwrap();
        drop(store);

        // Seed a legacy NULL-owner pending ask row directly in SQLite.
        let conn = postbox_store::rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO peer_traffic(
                id, kind, correlation_id, from_peer, from_handle, to_peer, to_handle,
                thread_id, thread_title, body, status, latency_ms, created_at
             ) VALUES(
                'leg-ask-row-1', 'ask', 'leg-ask-1',
                'legacy-alice@host', 'legacy-alice',
                'legacy-bob@host', 'legacy-bob',
                NULL, NULL, 'LEGACY-ASK-QUESTION', 'pending', NULL, 100
             )",
            [],
        )
        .unwrap();
        // Also seed a pair of rows for `asc-corr-1` to test ASC ordering in find_ask_row.
        conn.execute(
            "INSERT INTO peer_traffic(
                id, kind, correlation_id, from_peer, from_handle, to_peer, to_handle,
                thread_id, thread_title, body, status, latency_ms, created_at,
                from_owner_principal_id, to_owner_principal_id
             ) VALUES(
                'asc-row-1', 'ask', 'asc-corr-1',
                'first-asker@host', 'first-asker', 'bob@host', 'bob',
                NULL, NULL, 'FIRST', 'pending', NULL, 100, 'agent-a', 'bob'
             )",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO peer_traffic(
                id, kind, correlation_id, from_peer, from_handle, to_peer, to_handle,
                thread_id, thread_title, body, status, latency_ms, created_at,
                from_owner_principal_id, to_owner_principal_id
             ) VALUES(
                'asc-row-2', 'ask', 'asc-corr-1',
                'second-asker@host', 'second-asker', 'other@host', 'other',
                NULL, NULL, 'SECOND', 'pending', NULL, 200, 'squatter-a', 'squatter-b'
             )",
            [],
        )
        .unwrap();
        (agent_a, bob, squatter_a, squatter_b, new_owner_a, new_owner_b)
    };

    let state = AppState::new(Store::open(&db_path, Config::default()).unwrap());
    let app = router(Arc::clone(&state));

    // Part C: `lookup_ask_peers` (via `find_ask_row`) MUST return the earliest (ASC) ask row.
    let first_ask = state
        .store
        .lock()
        .unwrap()
        .lookup_ask_peers("asc-corr-1")
        .unwrap()
        .expect("asc-corr-1 must exist");
    assert_eq!(first_ask.asker, "first-asker@host");
    assert_eq!(first_ask.from_owner_principal_id.as_deref(), Some("agent-a"));

    // Part A: Squatters claim unclaimed legacy peer addresses, then try to hijack `leg-ask-1`.
    for (tok, peer) in [
        (&squatter_a, "legacy-alice@host"),
        (&squatter_b, "legacy-bob@host"),
    ] {
        let (st, v) = req_json(
            &app,
            "POST",
            "/api/peers/register",
            Some(tok),
            Some(json!({ "peer": peer })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{v}");
    }

    // Squatter A MUST get 409 Conflict when reusing legacy NULL-owner `leg-ask-1`.
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/ask",
        Some(&squatter_a),
        Some(json!({
            "from": "legacy-alice@host",
            "to": "legacy-bob@host",
            "text": "hijack ask",
            "correlation_id": "leg-ask-1",
            "wait": false
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CONFLICT,
        "H-R1-2: squatter must get 409 reusing legacy NULL-owner correlation_id: {v}"
    );

    // Squatter B MUST get 403 Forbidden trying to answer legacy NULL-owner `leg-ask-1`.
    let _watcher = state.event_journal.subscribe(
        postbox_server::events::SubscriptionTarget::Ask {
            ask_id: "leg-ask-1".into(),
        },
        None,
    );
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/reply",
        Some(&squatter_b),
        Some(json!({
            "correlation_id": "leg-ask-1",
            "from": "legacy-bob@host",
            "text": "forged legacy reply"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "H-R1-2: squatter must get 403 answering legacy NULL-owner ask: {v}"
    );

    // Part B: Post-transfer ownership: `agent-a` sends ask to `bob`, then addresses are
    // administratively transferred to `new-owner-a` and `new-owner-b`.
    for (tok, peer) in [(&agent_a, "victim@host"), (&bob, "bob@host")] {
        let (st, v) = req_json(
            &app,
            "POST",
            "/api/peers/register",
            Some(tok),
            Some(json!({ "peer": peer })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{v}");
    }
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/ask",
        Some(&agent_a),
        Some(json!({
            "from": "victim@host",
            "to": "bob@host",
            "text": "pre-transfer ask",
            "correlation_id": "transfer-ask-1",
            "wait": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::ACCEPTED, "{v}");

    // Simulate restart + administrative transfer of both addresses to new principals.
    drop(app);
    drop(state);
    let mut store2 = Store::open(&db_path, Config::default()).unwrap();
    store2
        .claim_peer_ownership("victim@host", "new-owner-a", true, 500)
        .unwrap();
    store2
        .claim_peer_ownership("bob@host", "new-owner-b", true, 500)
        .unwrap();
    let state2 = AppState::new(store2);
    let app2 = router(Arc::clone(&state2));

    for (tok, peer) in [(&new_owner_a, "victim@host"), (&new_owner_b, "bob@host")] {
        let (st, v) = req_json(
            &app2,
            "POST",
            "/api/peers/register",
            Some(tok),
            Some(json!({ "peer": peer })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{v}");
    }

    // `new-owner-a` MUST get 409 reusing `agent-a`'s pre-transfer `correlation_id`.
    let (st, v) = req_json(
        &app2,
        "POST",
        "/api/peers/ask",
        Some(&new_owner_a),
        Some(json!({
            "from": "victim@host",
            "to": "bob@host",
            "text": "hijack post-transfer",
            "correlation_id": "transfer-ask-1",
            "wait": false
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CONFLICT,
        "H-R1-2: post-transfer owner must get 409 reusing old correlation_id: {v}"
    );

    // `new-owner-b` MUST get 403 trying to reply to `bob`'s pre-transfer ask.
    let _watcher2 = state2.event_journal.subscribe(
        postbox_server::events::SubscriptionTarget::Ask {
            ask_id: "transfer-ask-1".into(),
        },
        None,
    );
    let (st, v) = req_json(
        &app2,
        "POST",
        "/api/peers/reply",
        Some(&new_owner_b),
        Some(json!({
            "correlation_id": "transfer-ask-1",
            "from": "bob@host",
            "text": "forged post-transfer reply"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "H-R1-2: post-transfer owner must get 403 answering old ask: {v}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m_r1_1_live_sse_purge_race_preserves_immutable_peer_message_owners() {
    use futures::StreamExt;
    use std::time::Duration;

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent_a = store
        .issue_token(&Principal::Agent { id: "agent-a".into() }, "a", 1)
        .unwrap();
    let bob = store
        .issue_token(&Principal::Agent { id: "bob".into() }, "bob", 1)
        .unwrap();
    // Prefix-matching foreign token: if broadcast event loses its PeerEventOwners on purge,
    // `principal_matches_peer("victim", "victim@host")` would leak the PeerMessage!
    let foreign_victim = store
        .issue_token(&Principal::Agent { id: "victim".into() }, "fv", 1)
        .unwrap();

    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    for (tok, peer) in [(&agent_a, "victim@host"), (&bob, "bob@host")] {
        let (st, v) = req_json(
            &app,
            "POST",
            "/api/peers/register",
            Some(tok),
            Some(json!({ "peer": peer })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{v}");
    }

    let (st, thr) = req_json(
        &app,
        "POST",
        "/api/threads",
        Some(&human),
        Some(json!({ "slug": "purge-race", "title": "Purge Race" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{thr}");
    let tid = thr["id"].as_str().unwrap().to_string();

    // Open a live SSE stream as foreign prefix-matching `victim` (replies_only=true).
    let req = Request::builder()
        .method("GET")
        .uri("/api/events?replies_only=true")
        .header("authorization", format!("Bearer {foreign_victim}"))
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let mut stream = resp.into_body().into_data_stream();
    // Drain initial `: connected` frame.
    let first = tokio::time::timeout(Duration::from_secs(2), stream.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&first).contains("connected"));

    // Send a private PeerMessage referencing `tid`, then IMMEDIATELY trash + purge `tid`
    // so `observe_purges` clears `tid` entries from the journal ring while the broadcast
    // message is still queued in the SSE subscriber's channel.
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/send",
        Some(&agent_a),
        Some(json!({
            "from": "victim@host",
            "to": "bob@host",
            "thread_id": tid,
            "text": "M-R1-1-PURGE-RACE-SECRET"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    {
        let mut st_guard = state.store.lock().unwrap();
        let now = now_secs();
        st_guard.trash_thread(&tid, "owner", now, now + 60).unwrap();
        st_guard.purge_thread(&tid, true, "owner", now + 1).unwrap();
    }

    // Publish a visible sentinel event (a thread reply on a second thread) so the SSE loop
    // must process the queued PeerMessage BEFORE delivering the sentinel.
    let (st, thr2) = req_json(
        &app,
        "POST",
        "/api/threads",
        Some(&human),
        Some(json!({ "slug": "sentinel", "title": "Sentinel" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{thr2}");
    let tid2 = thr2["id"].as_str().unwrap().to_string();
    let (st, _) = req_json(
        &app,
        "POST",
        &format!("/api/threads/{tid2}/messages"),
        Some(&human),
        Some(json!({ "kind": "comment", "body": "SENTINEL-VISIBLE" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let mut saw_sentinel = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(400), stream.next()).await {
            Ok(Some(Ok(chunk))) => {
                let text = String::from_utf8_lossy(&chunk);
                assert!(
                    !text.contains("M-R1-1-PURGE-RACE-SECRET"),
                    "M-R1-1: live SSE leaked purged PeerMessage to prefix-matching foreign agent: {text}"
                );
                if text.contains("SENTINEL-VISIBLE") {
                    saw_sentinel = true;
                    break;
                }
            }
            _ => break,
        }
    }
    assert!(saw_sentinel, "expected sentinel thread_reply frame on SSE stream");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn l_r1_1_peer_activity_sse_restricted_to_human_not_foreign_agents_or_readers() {
    use futures::StreamExt;
    use std::time::Duration;

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent_a = store
        .issue_token(&Principal::Agent { id: "agent-a".into() }, "a", 1)
        .unwrap();
    let agent_b = store
        .issue_token(&Principal::Agent { id: "agent-b".into() }, "b", 1)
        .unwrap();
    let bob = store
        .issue_token(&Principal::Agent { id: "bob".into() }, "bob", 1)
        .unwrap();
    let (_, read_tok) = store
        .issue_scoped_token("read", "reader-1", "viewer", 1)
        .unwrap();

    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    for (tok, peer) in [(&agent_a, "victim@host"), (&bob, "bob@host")] {
        let (st, v) = req_json(
            &app,
            "POST",
            "/api/peers/register",
            Some(tok),
            Some(json!({ "peer": peer })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{v}");
    }

    let open_sse = |tok: String| {
        let app_c = app.clone();
        async move {
            let req = Request::builder()
                .method("GET")
                .uri("/api/events")
                .header("authorization", format!("Bearer {tok}"))
                .body(Body::empty())
                .unwrap();
            let resp = app_c.oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let mut stream = resp.into_body().into_data_stream();
            let first = tokio::time::timeout(Duration::from_secs(2), stream.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert!(String::from_utf8_lossy(&first).contains("connected"));
            stream
        }
    };

    let mut human_sse = open_sse(human.clone()).await;
    let mut foreign_sse = open_sse(agent_b.clone()).await;
    let mut read_sse = open_sse(read_tok.clone()).await;

    // Trigger private peer_send, then a public thread creation sentinel so we don't rely on timeouts alone.
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/send",
        Some(&agent_a),
        Some(json!({
            "from": "victim@host",
            "to": "bob@host",
            "text": "L-R1-1-PRIVATE"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    let (st, _) = req_json(
        &app,
        "POST",
        "/api/threads",
        Some(&human),
        Some(json!({ "slug": "l-r1-1-sentinel", "title": "Sentinel" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    // Human stream receives `event: peer_activity`.
    let mut human_saw_activity = false;
    for _ in 0..8 {
        if let Ok(Some(Ok(chunk))) =
            tokio::time::timeout(Duration::from_millis(400), human_sse.next()).await
        {
            let text = String::from_utf8_lossy(&chunk);
            if text.contains("event: peer_activity") {
                human_saw_activity = true;
                break;
            }
        } else {
            break;
        }
    }
    assert!(human_saw_activity, "human SSE stream must still receive peer_activity");

    // Foreign agent and read-only streams MUST receive `thread_created` WITHOUT any `peer_activity` frame.
    for (label, stream) in [("agent-b", &mut foreign_sse), ("read", &mut read_sse)] {
        let mut saw_thread_created = false;
        for _ in 0..8 {
            if let Ok(Some(Ok(chunk))) =
                tokio::time::timeout(Duration::from_millis(400), stream.next()).await
            {
                let text = String::from_utf8_lossy(&chunk);
                assert!(
                    !text.contains("event: peer_activity"),
                    "L-R1-1 ({label}): leaked peer_activity SSE frame: {text}"
                );
                if text.contains("event: thread_created") {
                    saw_thread_created = true;
                    break;
                }
            } else {
                break;
            }
        }
        assert!(
            saw_thread_created,
            "expected thread_created sentinel on {label} SSE stream"
        );
    }
}

#[tokio::test]
async fn l_r1_3_whitespace_around_at_sign_cannot_bypass_peer_ownership() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent_a = store
        .issue_token(&Principal::Agent { id: "agent-a".into() }, "a", 1)
        .unwrap();
    let bob = store
        .issue_token(&Principal::Agent { id: "bob".into() }, "bob", 1)
        .unwrap();
    let foreign_victim = store
        .issue_token(&Principal::Agent { id: "victim".into() }, "fv", 1)
        .unwrap();

    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    for (tok, peer) in [(&agent_a, "victim@host"), (&bob, "bob@host")] {
        let (st, v) = req_json(
            &app,
            "POST",
            "/api/peers/register",
            Some(tok),
            Some(json!({ "peer": peer })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{v}");
    }

    for spoofed in ["victim@ host", "victim @host", "victim @ host"] {
        for (method, uri, body) in [
            (
                "POST",
                "/api/peers/send",
                Some(json!({ "from": spoofed, "to": "bob@host", "text": "spoof" })),
            ),
            (
                "POST",
                "/api/peers/ask",
                Some(json!({ "from": spoofed, "to": "bob@host", "text": "spoof", "wait": false })),
            ),
            (
                "POST",
                "/api/peers/reply",
                Some(json!({ "correlation_id": "x", "from": spoofed, "text": "spoof" })),
            ),
            (
                "POST",
                "/api/rpc",
                Some(json!({ "op": "send", "from": spoofed, "to": "bob@host", "text": "spoof" })),
            ),
            (
                "POST",
                "/api/rpc",
                Some(json!({ "op": "poll_inbox", "peer": spoofed })),
            ),
        ] {
            let (st, v) = req_json(&app, method, uri, Some(&foreign_victim), body).await;
            assert_eq!(
                st,
                StatusCode::FORBIDDEN,
                "L-R1-3 ({spoofed:?} on {method} {uri}): expected 403, got {st}: {v}"
            );
        }
    }

    for uri in [
        "/api/peers/inbox/victim@%20host",
        "/api/wait?peer=victim@%20host&since=0&timeout_ms=20",
    ] {
        let (st, v) = req_json(&app, "GET", uri, Some(&foreign_victim), None).await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "L-R1-3 (GET {uri}): expected 403, got {st}: {v}"
        );
    }
}

#[tokio::test]
async fn h_r2_1_short_name_peer_inbox_and_sibling_endpoints_block_foreign_prefix_agent() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent_a = store
        .issue_token(&Principal::Agent { id: "agent-a".into() }, "a", 1)
        .unwrap();
    let bob = store
        .issue_token(&Principal::Agent { id: "bob".into() }, "bob", 1)
        .unwrap();
    let foreign_victim = store
        .issue_token(&Principal::Agent { id: "victim".into() }, "fv", 1)
        .unwrap();

    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // 1. `agent-a` registers `victim@host` via HTTP peer registration AND registers short name
    //    `victim` on `host` via HTTP `/api/rpc`, while `bob` registers `bob@host`.
    for (tok, peer) in [(&agent_a, "victim@host"), (&bob, "bob@host")] {
        let (st, v) = req_json(
            &app,
            "POST",
            "/api/peers/register",
            Some(tok),
            Some(json!({ "peer": peer })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{v}");
    }
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/rpc",
        Some(&agent_a),
        Some(json!({
            "op": "register",
            "id": "victim@host",
            "name": "victim",
            "machine": "host",
            "cwd": "/work"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "owner RPC register must succeed: {v}");
    assert_eq!(v["status"], "ok", "{v}");

    // 2. `bob@host` sends "H-R2-1-SECRET" to `victim@host` (bridged into `broker.inboxes["victim"]`).
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/send",
        Some(&bob),
        Some(json!({
            "from": "bob@host",
            "to": "victim@host",
            "text": "H-R2-1-SECRET"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    // 3. Foreign prefix-matching agent `victim` MUST get 403 on BOTH GET and POST `/api/peers/inbox/victim`
    //    and MUST NOT drain or delete the bridged secret.
    for method in ["GET", "POST"] {
        let (st, v) = req_json(
            &app,
            method,
            "/api/peers/inbox/victim",
            Some(&foreign_victim),
            None,
        )
        .await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "H-R2-1 ({method} /api/peers/inbox/victim): foreign prefix agent must get 403, got {st}: {v}"
        );
    }

    // 4. Legitimate owner `agent-a` MUST still receive "H-R2-1-SECRET" from `/api/peers/inbox/victim@host`.
    let (st, inbox) = req_json(
        &app,
        "GET",
        "/api/peers/inbox/victim@host",
        Some(&agent_a),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{inbox}");
    let texts: Vec<&str> = inbox
        .as_array()
        .expect("inbox must be an array")
        .iter()
        .filter_map(|m| m["text"].as_str())
        .collect();
    assert_eq!(
        texts,
        vec!["H-R2-1-SECRET"],
        "H-R2-1: legitimate owner must still receive H-R2-1-SECRET untouched: {inbox}"
    );

    // 5. Sibling short-name endpoints MUST also reject foreign prefix agent `victim` with 403.
    for (method, uri, body) in [
        (
            "POST",
            "/api/peers/send",
            Some(json!({ "from": "victim", "to": "bob@host", "text": "spoof" })),
        ),
        (
            "POST",
            "/api/peers/ask",
            Some(json!({ "from": "victim", "to": "bob@host", "text": "spoof", "wait": false })),
        ),
        (
            "POST",
            "/api/peers/reply",
            Some(json!({ "correlation_id": "nonexistent", "from": "victim", "text": "spoof" })),
        ),
        (
            "POST",
            "/api/peers/heartbeat",
            Some(json!({ "peer": "victim" })),
        ),
        (
            "POST",
            "/api/peers/disconnect",
            Some(json!({ "peer": "victim" })),
        ),
        (
            "POST",
            "/api/rpc",
            Some(json!({ "op": "send", "from": "victim", "to": "bob@host", "text": "spoof" })),
        ),
    ] {
        let (st, v) = req_json(&app, method, uri, Some(&foreign_victim), body).await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "H-R2-1 sibling ({method} {uri}): foreign prefix agent must get 403, got {st}: {v}"
        );
    }

    for uri in [
        "/api/events?peer=victim",
        "/api/events/replay?peer=victim",
        "/api/wait?peer=victim&since=0&timeout_ms=20",
    ] {
        let (st, v) = req_json(&app, "GET", uri, Some(&foreign_victim), None).await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "H-R2-1 sibling (GET {uri}): foreign prefix agent must get 403, got {st}: {v}"
        );
    }

    // 6. Human-registered RPC broker peer (no `peer_ownership` row) MUST still block foreign
    //    prefix-matching agents on inbox drain, RPC poll/register, and disconnect mutations.
    let human = state
        .store
        .lock()
        .unwrap()
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let foreign_hpeer = state
        .store
        .lock()
        .unwrap()
        .issue_token(&Principal::Agent { id: "hpeer".into() }, "fh", 1)
        .unwrap();
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/rpc",
        Some(&human),
        Some(json!({
            "op": "register",
            "id": "hpeer@host",
            "name": "hpeer",
            "machine": "host",
            "cwd": "/work"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/send",
        Some(&bob),
        Some(json!({
            "from": "bob@host",
            "to": "hpeer@host",
            "text": "HUMAN-BROKER-SECRET"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    for (method, uri, body) in [
        ("GET", "/api/peers/inbox/hpeer", None),
        ("POST", "/api/peers/inbox/hpeer", None),
        (
            "POST",
            "/api/rpc",
            Some(json!({ "op": "poll_inbox", "peer": "hpeer" })),
        ),
        (
            "POST",
            "/api/rpc",
            Some(json!({
                "op": "register",
                "id": "hpeer",
                "name": "hpeer",
                "machine": "host",
                "cwd": "/evil"
            })),
        ),
    ] {
        let (st, v) = req_json(&app, method, uri, Some(&foreign_hpeer), body).await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "H-R2-1 broker owner ({method} {uri}): expected 403, got {st}: {v}"
        );
    }
    let (st, inbox) = req_json(
        &app,
        "GET",
        "/api/peers/inbox/hpeer@host",
        Some(&human),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{inbox}");
    assert_eq!(inbox[0]["text"], "HUMAN-BROKER-SECRET", "{inbox}");

    // 7. Legitimate single-owner `bob` (owns `bob@host`, no foreign `bob@...`) retains short-name access.
    for (method, uri, body) in [
        ("GET", "/api/peers/inbox/bob", None),
        ("POST", "/api/peers/heartbeat", Some(json!({ "peer": "bob" }))),
        ("GET", "/api/events/replay?peer=bob", None),
    ] {
        let (st, v) = req_json(&app, method, uri, Some(&bob), body).await;
        assert_eq!(
            st,
            StatusCode::OK,
            "single-owner short-name call ({method} {uri}) must keep working: {v}"
        );
    }
}

