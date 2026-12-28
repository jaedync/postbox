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
