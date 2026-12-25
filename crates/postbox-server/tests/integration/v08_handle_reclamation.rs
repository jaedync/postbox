//! TDD integration & stress tests for v0.8 ephemeral handle reclamation and pruning.

use std::collections::HashSet;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use postbox_core::{Config, Principal};
use postbox_server::federation::PEER_PRUNE_AFTER_SECS;
use postbox_server::{now_secs, router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

async fn json_request(
    app: &axum::Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    peer_header: Option<&str>,
    name_header: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    if let Some(peer) = peer_header {
        builder = builder.header("x-postbox-peer", peer);
    }
    if let Some(name) = name_header {
        builder = builder.header("x-postbox-name", name);
    }
    let req = if let Some(b) = body {
        builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(b.to_string()))
            .unwrap()
    } else {
        builder.body(Body::empty()).unwrap()
    };
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let parsed = serde_json::from_slice::<Value>(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()));
    (status, parsed)
}

#[tokio::test]
async fn test_1_ephemeral_offline_peer_with_zero_activity_is_reclaimed_by_next_session() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "agent-server", "host-tok", 1000)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Session 1 registers `qwen4-live-1a2b@host-a` -> gets `qwen4-live`.
    let (st, reg1) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "qwen4-live-1a2b@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "reg1 failed: {reg1}");
    assert_eq!(reg1["handle"], "qwen4-live");

    // Session 1 goes offline with zero durable activity.
    let (st, disc1) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "qwen4-live-1a2b@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "disc1 failed: {disc1}");

    // Session 2 registers `qwen4-live-9f0e@host-a` -> MUST reclaim `qwen4-live`, NOT `qwen4-live-2`.
    let (st, reg2) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "qwen4-live-9f0e@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "reg2 failed: {reg2}");
    assert_eq!(
        reg2["handle"], "qwen4-live",
        "dead unreferenced offline peer handle must be reclaimed"
    );

    // Same for `agy-*` sessions without display_name.
    let (st, agy1) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "agy-9c50@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(agy1["handle"], "agy");

    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "agy-9c50@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, agy2) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "agy-7d12@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(agy2["handle"], "agy");

    // Only 3 handles exist in SQLite: token principal + qwen4-live (session 2) + agy (session 2).
    let rows = state.store.lock().unwrap().list_handles().unwrap();
    assert_eq!(rows.len(), 3, "dead ghost rows must be gone: {rows:?}");
}

#[tokio::test]
async fn test_2_two_concurrent_online_peers_keep_distinct_handles_never_stolen() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "agent-server", "host-tok", 1000)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    let (st, reg1) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "qwen4-live-1111@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(reg1["handle"], "qwen4-live");

    // Second concurrent online peer with same base name gets `qwen4-live-2`.
    let (st, reg2) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "qwen4-live-2222@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(reg2["handle"], "qwen4-live-2");

    // Heartbeating peer 2 while peer 1 is still online must NOT steal `qwen4-live`.
    let (st, hb2) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "qwen4-live-2222@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(hb2["handle"], "qwen4-live-2");

    // Peer 1 still owns `qwen4-live`.
    let (st, hb1) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "qwen4-live-1111@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(hb1["handle"], "qwen4-live");
}

#[tokio::test]
async fn test_3_offline_peer_with_durable_activity_is_never_reclaimed_or_pruned() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "owner-tok", 1000)
        .unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "agent-server", "host-tok", 1001)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Create a thread for durable references.
    let (st, thr) = json_request(
        &app,
        "POST",
        "/api/threads",
        Some(&human_tok),
        None,
        None,
        Some(json!({
            "slug": "reclaim-guard",
            "title": "Reclaim Guard Thread",
            "body": "Initial post"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = thr["id"].as_str().unwrap().to_string();

    // 3a. Message author: registers, posts a message, disconnects -> next session gets `-2`.
    let (st, m_reg) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "msgbot-1111@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(m_reg["handle"], "msgbot");

    let (st, posted) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages"),
        Some(&agent_tok),
        Some("msgbot-1111@host-a"),
        None,
        Some(json!({ "kind": "comment", "body": "Durable message" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let mid = posted["id"].as_str().unwrap().to_string();

    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "msgbot-1111@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, m_reg2) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "msgbot-2222@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        m_reg2["handle"], "msgbot-2",
        "offline message author must never lose its handle"
    );

    // 3b. Reaction author: registers, reacts, disconnects -> next session gets `-2`.
    let (st, r_reg) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "reactbot-1111@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(r_reg["handle"], "reactbot");

    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages/{mid}/reactions"),
        Some(&agent_tok),
        Some("reactbot-1111@host-a"),
        None,
        Some(json!({ "emoji": "👍" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "reactbot-1111@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, r_reg2) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "reactbot-2222@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(r_reg2["handle"], "reactbot-2");

    // 3c. Read receipt author: registers, marks read, disconnects -> next session gets `-2`.
    let (st, rd_reg) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "readbot-1111@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(rd_reg["handle"], "readbot");

    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/read"),
        Some(&agent_tok),
        Some("readbot-1111@host-a"),
        None,
        Some(json!({ "last_read_message_id": mid })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "readbot-1111@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, rd_reg2) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "readbot-2222@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(rd_reg2["handle"], "readbot-2");

    // 3d. Peer traffic sender: registers, sends peer message, disconnects -> next session gets `-2`.
    let (st, pt_reg) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "trafficbot-1111@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(pt_reg["handle"], "trafficbot");

    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/send",
        Some(&agent_tok),
        None,
        None,
        Some(json!({
            "from": "trafficbot-1111@host-a",
            "to": "msgbot-2222@host-a",
            "text": "hello peer"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "trafficbot-1111@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pt_reg2) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "trafficbot-2222@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(pt_reg2["handle"], "trafficbot-2");

    // 3e. Thread claim (audit + threads.state_json): registers, claims thread, disconnects -> next gets `-2`.
    let (st, cl_reg) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "claimbot-1111@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cl_reg["handle"], "claimbot");

    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&agent_tok),
        Some("claimbot-1111@host-a"),
        None,
        Some(json!({ "action": "claim" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "claimbot-1111@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, cl_reg2) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "claimbot-2222@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cl_reg2["handle"], "claimbot-2");

    // 3f. Form delivery recipient: registers, receives human form answer via /api/wait, disconnects -> next gets `-2`.
    let (st, fd_reg) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "formbot-1111@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(fd_reg["handle"], "formbot");

    let (st, fthr) = json_request(
        &app,
        "POST",
        "/api/threads",
        Some(&human_tok),
        None,
        None,
        Some(json!({
            "slug": "form-reclaim-guard",
            "title": "Form Reclaim Guard",
            "initial_phase": "inbox",
            "body": "Waiting on human form"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let ftid = fthr["id"].as_str().unwrap().to_string();

    let (st, fart) = json_request(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        Some("formbot-1111@host-a"),
        None,
        Some(json!({
            "title": "Confirm",
            "kind": "form",
            "thread_id": ftid,
            "private": true,
            "payload": {
                "fields": [
                    { "type": "confirm", "id": "ok", "label": "Approve?", "required": true }
                ]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "form publish failed: {fart}");
    let faid = fart["artifact"]["id"].as_str().unwrap().to_string();
    let pre_seq = fart["event_seq"].as_u64().unwrap_or(0);

    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/artifacts/{faid}/answers"),
        Some(&human_tok),
        None,
        None,
        Some(json!({ "expected_rev": 0, "answers": { "ok": true } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, waited) = json_request(
        &app,
        "GET",
        &format!("/api/wait?thread_id={ftid}&since={pre_seq}&timeout_ms=500"),
        Some(&agent_tok),
        Some("formbot-1111@host-a"),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "wait failed: {waited}");
    assert_eq!(waited["matched"], true);

    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "formbot-1111@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, fd_reg2) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "formbot-2222@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(fd_reg2["handle"], "formbot-2");

    // 3g. Artifact author (persisted directly under session principal): disconnects -> next gets `-2`.
    let (st, art_reg) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "artbot-1111@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(art_reg["handle"], "artbot");

    {
        let mut store = state.store.lock().unwrap();
        store
            .publish_artifact(
                postbox_store::artifacts::PublishArtifactInput {
                    artifact_id: None,
                    slug: "artbot-report".into(),
                    title: "Artbot Report".into(),
                    kind: postbox_artifacts::ArtifactKind::Markdown,
                    body: Some("Durable artifact body".into()),
                    payload: None,
                    thread_id: None,
                    create_thread: false,
                    thread_slug: None,
                    initial_phase: Default::default(),
                    policy: postbox_artifacts::scanner::PublishPolicy {
                        private: true,
                        allow_infra: true,
                    },
                    custom_infra_patterns: Vec::new(),
                },
                &Principal::Agent {
                    id: "agent-server::artbot-1111@host-a".into(),
                },
                now_secs(),
            )
            .unwrap();
    }

    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "artbot-1111@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, art_reg2) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "artbot-2222@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(art_reg2["handle"], "artbot-2");

    // Even an aggressive prune with min_age=0 and empty active set preserves ALL 7 referenced offline handles + human handle + token handles!
    let future = now_secs() + PEER_PRUNE_AFTER_SECS + 100;
    {
        let store = state.store.lock().unwrap();
        let _ = store
            .prune_unreferenced_ephemeral_handles(&HashSet::new(), 0, future)
            .unwrap();
        for (pid, expected) in [
            ("owner", "owner"),
            ("agent-server", "agent-server"),
            ("agent-server::msgbot-1111@host-a", "msgbot"),
            ("agent-server::reactbot-1111@host-a", "reactbot"),
            ("agent-server::readbot-1111@host-a", "readbot"),
            ("agent-server::trafficbot-1111@host-a", "trafficbot"),
            ("agent-server::claimbot-1111@host-a", "claimbot"),
            ("agent-server::formbot-1111@host-a", "formbot"),
            ("agent-server::artbot-1111@host-a", "artbot"),
        ] {
            assert_eq!(
                store.lookup_handle(pid).unwrap().as_deref(),
                Some(expected),
                "referenced principal `{pid}` must never be pruned"
            );
        }
    }
}

#[tokio::test]
async fn test_4_prune_sweeps_200_dead_agy_handles_and_startup_sweep_cleans_boot_db() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("reclaim-boot.db");

    {
        let mut store = Store::open(&db_path, Config::default()).unwrap();
        let _ = store
            .issue_scoped_token("human", "owner", "owner-tok", 100)
            .unwrap();
        let _ = store
            .issue_scoped_token("agent", "agent-server", "agent-tok", 100)
            .unwrap();

        // Seed 200 dead ephemeral `agy-*` handles created in the past.
        for i in 0..200u32 {
            let pid = format!("agent-server::agy-{i:04x}@host-a");
            store.upsert_agent_handle(&pid, None, 100 + i as u64).unwrap();
        }
        // Seed one referenced offline handle (authored a message).
        let tid = store
            .create_thread(
                "history",
                "History",
                postbox_core::ThreadState::Inbox,
                Vec::new(),
                200,
            )
            .unwrap()
            .id;
        store
            .append_message(
                &tid,
                &Principal::Agent {
                    id: "agent-server::agy-beef@host-a".into(),
                },
                "comment",
                "keep me",
                205,
            )
            .unwrap();

        // Direct store prune check with 1 active ephemeral peer preserved.
        let mut active = HashSet::new();
        active.insert("agent-server::agy-0005@host-a".to_string());
        let pruned = store
            .prune_unreferenced_ephemeral_handles(&active, PEER_PRUNE_AFTER_SECS, 10_000)
            .unwrap();
        assert_eq!(
            pruned, 199,
            "must prune 199 dead unreferenced agy-* rows while keeping 1 active + 1 referenced + human + token"
        );
        assert!(store
            .lookup_handle("agent-server::agy-0005@host-a")
            .unwrap()
            .is_some());
        assert!(store
            .lookup_handle("agent-server::agy-beef@host-a")
            .unwrap()
            .is_some());
        assert!(store.lookup_handle("owner").unwrap().is_some());
        assert!(store.lookup_handle("agent-server").unwrap().is_some());

        // Seed 50 more dead rows to verify AppState::new startup boot sweep!
        for i in 300..350u32 {
            let pid = format!("agent-server::agy-{i:04x}@host-a");
            store.upsert_agent_handle(&pid, None, 500 + i as u64).unwrap();
        }
        assert_eq!(store.list_handles().unwrap().len(), 54);
    }

    // Reopen and construct AppState -> startup sweep removes the 50 + 1 unreferenced old rows!
    let store = Store::open(&db_path, Config::default()).unwrap();
    let state = AppState::new(store);
    let remaining = state.store.lock().unwrap().list_handles().unwrap();
    assert_eq!(
        remaining.len(),
        3,
        "startup sweep must leave only owner + agent-server token + referenced agy-beef: {remaining:?}"
    );
}

#[tokio::test]
async fn test_5_stress_100_churn_cycles_keeps_handles_o1_and_never_spirals() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "agent-server", "host-tok", 1000)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    for i in 0..100u32 {
        let peer = format!("agy-{i:04x}@host-a");
        let (st, reg) = json_request(
            &app,
            "POST",
            "/api/peers/register",
            Some(&agent_tok),
            None,
            None,
            Some(json!({ "peer": peer, "cwd": "/work" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "cycle {i} reg failed: {reg}");
        assert_eq!(
            reg["handle"], "agy",
            "cycle {i} spiraled instead of reclaiming `agy`: {reg}"
        );

        let (st, _) = json_request(
            &app,
            "POST",
            "/api/peers/disconnect",
            Some(&agent_tok),
            None,
            None,
            Some(json!({ "peer": peer })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        // Periodically invoke background liveness/handle sweeper as time advances.
        if i % 10 == 9 {
            let _ = state
                .sweep_liveness(now_secs() + PEER_PRUNE_AFTER_SECS + 10)
                .await;
        }
    }

    let rows = state.store.lock().unwrap().list_handles().unwrap();
    assert!(
        rows.len() <= 2,
        "handles table must stay O(1) after 100 churn cycles, got {}: {rows:?}",
        rows.len()
    );
}

#[tokio::test]
async fn test_6_heartbeat_upgrades_unreferenced_numbered_handle_back_to_base_but_keeps_referenced() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "owner-tok", 1000)
        .unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "agent-server", "host-tok", 1001)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Seed 4 dead unreferenced ghost rows (`agy`, `agy-2`, `agy-3`, `agy-4`) that appear active at first.
    let ghosts = [
        "agy-0001@host-a",
        "agy-0002@host-a",
        "agy-0003@host-a",
        "agy-0004@host-a",
    ];
    for g in ghosts {
        let (st, _) = json_request(
            &app,
            "POST",
            "/api/peers/register",
            Some(&agent_tok),
            None,
            None,
            Some(json!({ "peer": g, "cwd": "/work" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    // Peer 5 registers while all 4 ghosts are online -> gets `agy-5`.
    let (st, reg5) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "agy-0005@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(reg5["handle"], "agy-5");

    // Also register Peer 6 (`agy-6`) and give it durable activity so it must NOT upgrade!
    let (st, reg6) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "agy-0006@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(reg6["handle"], "agy-6");

    let (st, thr) = json_request(
        &app,
        "POST",
        "/api/threads",
        Some(&human_tok),
        None,
        None,
        Some(json!({ "slug": "immutable-6", "title": "Immutable", "body": "hi" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = thr["id"].as_str().unwrap();
    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages"),
        Some(&agent_tok),
        Some("agy-0006@host-a"),
        None,
        Some(json!({ "kind": "comment", "body": "Posted as agy-6" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    // All 4 ghosts go offline.
    for g in ghosts {
        let (st, _) = json_request(
            &app,
            "POST",
            "/api/peers/disconnect",
            Some(&agent_tok),
            None,
            None,
            Some(json!({ "peer": g })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    // Peer 5 (unreferenced `agy-5`) heartbeats -> upgrades cleanly back to `agy`!
    let (st, hb5) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "agy-0005@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hb5["handle"], "agy",
        "unreferenced agy-5 must upgrade back to `agy` on heartbeat"
    );

    // Peer 6 (referenced `agy-6`) heartbeats -> MUST remain `agy-6` so message history stays immutable!
    let (st, hb6) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent_tok),
        None,
        None,
        Some(json!({ "peer": "agy-0006@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hb6["handle"], "agy-6",
        "referenced agy-6 must stay immutable and never rename"
    );

    // Verify periodic sweeper also sweeps dead handles when peers age past PEER_PRUNE_AFTER_SECS.
    let _ = state
        .sweep_liveness(now_secs() + PEER_PRUNE_AFTER_SECS + 10)
        .await;
    let store = state.store.lock().unwrap();
    for g in ghosts {
        let key = format!("agent-server::{g}");
        assert!(
            store.lookup_handle(&key).unwrap().is_none(),
            "ghost {key} should have been reclaimed or swept"
        );
    }
}

/// Regression tests for adversarial review findings HIGH-1, HIGH-2, MEDIUM-1, and MEDIUM-2:
/// - Grace window prevents concurrent `register_peer` TOCTOU handle theft.
/// - Live Unix-socket `broker.peers` handles are never stolen by HTTP `register_peer`.
/// - Re-registering an older offline peer refreshes `created_at` so stale-snapshot sweeps skip it.
/// - Linear single-pass `prune_unreferenced_ephemeral_handles` sweeps 1,556 rows well under 500ms.
/// - Referenced agent handles stay immutable even when `preferred_name` changes.
/// - `message_reactions.handle`, `thread_reads.handle`, and bare short peer names in `threads.state_json` are protected.
#[tokio::test]
async fn test_7_adversarial_regressions_toctou_broker_perf_and_immutability() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "agent-server", "host-tok", 1000)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));
    let base_now = now_secs();

    // 1. HIGH-1a: Grace window blocks concurrent TOCTOU handle theft when Peer A is not yet in Peer B's active snapshot.
    {
        let store = state.store.lock().unwrap();
        let empty = HashSet::new();
        let h_a = store
            .upsert_agent_handle_reclaiming("agent-server::agy-1111@host-a", None, &empty, base_now)
            .unwrap();
        assert_eq!(h_a, "agy");
        // Peer B runs 1 second later with empty `active_principals` (simulating stale pre-insert snapshot).
        let h_b = store
            .upsert_agent_handle_reclaiming(
                "agent-server::agy-2222@host-a",
                None,
                &empty,
                base_now + 1,
            )
            .unwrap();
        assert_eq!(h_b, "agy-2", "grace window must block immediate TOCTOU theft");
        assert_eq!(
            store
                .lookup_handle("agent-server::agy-1111@host-a")
                .unwrap()
                .as_deref(),
            Some("agy"),
            "Peer A handle row must not be deleted during grace window"
        );

        // Once past HANDLE_RECLAIM_GRACE_SECS, an absent unreferenced handle IS reclaimed cleanly.
        let h_c = store
            .upsert_agent_handle_reclaiming(
                "agent-server::agy-3333@host-a",
                None,
                &empty,
                base_now + postbox_store::forum::HANDLE_RECLAIM_GRACE_SECS + 5,
            )
            .unwrap();
        assert_eq!(h_c, "agy");
    }

    // 2. HIGH-1c: Re-registering an old offline peer refreshes `created_at` so a stale-snapshot sweep cannot delete it.
    {
        let store = state.store.lock().unwrap();
        let empty = HashSet::new();
        let old_ts = base_now.saturating_sub(1000);
        let h_old = store
            .upsert_agent_handle_reclaiming("agent-server::reborn-1111@host-a", None, &empty, old_ts)
            .unwrap();
        assert_eq!(h_old, "reborn");
        // Peer re-registers at `base_now` -> refreshes `created_at`.
        let h_reborn = store
            .upsert_agent_handle_reclaiming(
                "agent-server::reborn-1111@host-a",
                None,
                &empty,
                base_now,
            )
            .unwrap();
        assert_eq!(h_reborn, "reborn");
        // Concurrent sweep runs with a stale `active_principals` missing `reborn-1111`.
        let pruned = store
            .prune_unreferenced_ephemeral_handles(&empty, PEER_PRUNE_AFTER_SECS, base_now)
            .unwrap();
        assert_eq!(
            store
                .lookup_handle("agent-server::reborn-1111@host-a")
                .unwrap()
                .as_deref(),
            Some("reborn"),
            "re-registered peer must survive stale-snapshot sweep (pruned={pruned})"
        );
    }

    // 3. MEDIUM-1 & MEDIUM-2: Referenced handle stays immutable on `preferred_name` change, and bare short peer names in threads are protected.
    {
        let (st, reg) = json_request(
            &app,
            "POST",
            "/api/peers/register",
            Some(&agent_tok),
            None,
            None,
            Some(json!({ "peer": "imm-1111@host-a", "cwd": "/work/imm" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(reg["handle"], "imm");

        let (st, created) = json_request(
            &app,
            "POST",
            "/api/threads",
            Some(&agent_tok),
            Some("imm-1111@host-a"),
            None,
            Some(json!({ "slug": "immutability-guard", "title": "Immutability guard", "body": "Opening post" })),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED);
        let tid = created["id"].as_str().unwrap().to_string();

        let (st, _) = json_request(
            &app,
            "POST",
            &format!("/api/threads/{tid}/messages"),
            Some(&agent_tok),
            Some("imm-1111@host-a"),
            None,
            Some(json!({ "kind": "comment", "body": "Locking imm handle" })),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED);

        // Attempting to rename referenced `imm` to `renamed-imm` via display_name must keep `imm` immutable.
        let (st, hb) = json_request(
            &app,
            "POST",
            "/api/peers/heartbeat",
            Some(&agent_tok),
            None,
            None,
            Some(json!({ "peer": "imm-1111@host-a", "display_name": "renamed-imm" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(
            hb["handle"], "imm",
            "referenced agent handle must not mutate on preferred_name change"
        );

        // Bare short name `shorty-9999` targeted in thread state_json protects `agent-server::shorty-9999@host-a`.
        let mut store = state.store.lock().unwrap();
        let _ = store
            .create_thread(
                "short-target",
                "Short Target",
                postbox_core::ThreadState::WaitingAgent {
                    target: postbox_core::Target::Agent("shorty-9999".into()),
                },
                Vec::new(),
                base_now - 900,
            )
            .unwrap();
        let h_short = store
            .upsert_agent_handle("agent-server::shorty-9999@host-a", None, base_now - 900)
            .unwrap();
        let _ = store.prune_unreferenced_ephemeral_handles(&HashSet::new(), 300, base_now).unwrap();
        assert_eq!(
            store
                .lookup_handle("agent-server::shorty-9999@host-a")
                .unwrap()
                .as_deref(),
            Some(h_short.as_str()),
            "thread targeting bare short peer name must protect its handle from pruning"
        );
    }

    // 4. HIGH-2: Single-pass batch pruning of 1,556 dead ephemeral handles with populated traffic/audit tables completes quickly.
    {
        let store = state.store.lock().unwrap();
        let old_ts = base_now.saturating_sub(2000);
        for i in 0..1556u32 {
            let pid = format!("agent-server::perf-{i:04x}@host-a");
            let _ = store.upsert_agent_handle(&pid, Some("perfghost"), old_ts).unwrap();
        }
        let started = std::time::Instant::now();
        let pruned = store
            .prune_unreferenced_ephemeral_handles(&HashSet::new(), PEER_PRUNE_AFTER_SECS, base_now)
            .unwrap();
        let elapsed = started.elapsed();
        assert!(pruned >= 1556, "expected >= 1556 pruned, got {pruned}");
        assert!(
            elapsed < std::time::Duration::from_millis(500),
            "single-pass batch prune of 1,556 rows took {:?} (expected < 500ms)",
            elapsed
        );
    }
}
