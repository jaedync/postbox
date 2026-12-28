use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use postbox_core::Config;
use postbox_server::{router, AppState};
use postbox_store::Store;
use serde_json::Value;
use tower::ServiceExt;

async fn json_request(
    app: &axum::Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    peer_header: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    if let Some(peer) = peer_header {
        builder = builder.header("x-postbox-peer", peer);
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
async fn server_assigns_unique_immutable_handles_and_returns_them_to_agents() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "owner-browser", 1000)
        .unwrap();
    let (agent_a_meta, agent_a_tok) = store
        .issue_scoped_token("agent", "agent-alpha", "alpha-token", 1001)
        .unwrap();
    let (agent_b_meta, agent_b_tok) = store
        .issue_scoped_token("agent", "agent-beta", "beta-token", 1002)
        .unwrap();

    let handle_a = agent_a_meta.handle.expect("agent A must get server handle");
    let handle_b = agent_b_meta.handle.expect("agent B must get server handle");
    assert_ne!(handle_a, handle_b);
    assert!(handle_a.contains('-'), "agent handle should be two-word slug: {handle_a}");

    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // /api/me returns the exact same server-assigned handle back to each agent.
    let (st, me_a) = json_request(&app, "GET", "/api/me", Some(&agent_a_tok), None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me_a["handle"], handle_a);
    assert_eq!(me_a["via"], "agent");

    let (st, me_h) = json_request(&app, "GET", "/api/me", Some(&human_tok), None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me_h["handle"], "owner");
    assert_eq!(me_h["via"], "human");

    // Two distinct peer sessions sharing one host agent token still get distinct immutable handles.
    let (st, peer1) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_a_tok),
        None,
        Some(serde_json::json!({ "peer": "worker-1@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, peer2) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_a_tok),
        None,
        Some(serde_json::json!({ "peer": "worker-2@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let p1_handle = peer1["handle"].as_str().unwrap().to_string();
    let p2_handle = peer2["handle"].as_str().unwrap().to_string();
    assert!(!p1_handle.is_empty());
    assert!(!p2_handle.is_empty());
    assert_ne!(p1_handle, p2_handle);

    // Posting with X-Postbox-Peer stamps and returns that peer's immutable server-assigned handle.
    let (st, created) = json_request(
        &app,
        "POST",
        "/api/threads",
        Some(&human_tok),
        None,
        Some(serde_json::json!({
            "slug": "forum-test",
            "title": "Design review",
            "body": "Please review the schema."
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = created["id"].as_str().unwrap().to_string();
    assert_eq!(created["message_count"], 1);

    let (st, posted) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages"),
        Some(&agent_a_tok),
        Some("worker-1@host-a"),
        Some(serde_json::json!({ "kind": "comment", "body": "Checking migrations now." })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(posted["author_handle"], p1_handle);
    assert_eq!(posted["via"], "agent");
    assert_ne!(posted["author_handle"], handle_b);
    let _ = agent_b_tok;
}

#[tokio::test]
async fn forum_reactions_read_receipts_and_timeline_roundtrip() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "owner-browser", 1000)
        .unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "agent-reviewer", "reviewer", 1001)
        .unwrap();
    let (_, read_tok) = store
        .issue_scoped_token("read", "reader-bot", "reader", 1002)
        .unwrap();

    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    let (st, created) = json_request(
        &app,
        "POST",
        "/api/threads",
        Some(&human_tok),
        None,
        Some(serde_json::json!({
            "slug": "release-forum",
            "title": "Release readiness",
            "body": "Does the backup script pass?"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = created["id"].as_str().unwrap();

    // Agent claims thread and replies.
    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&agent_tok),
        None,
        Some(serde_json::json!({ "action": "claim" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, agent_msg) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages"),
        Some(&agent_tok),
        None,
        Some(serde_json::json!({ "kind": "comment", "body": "All **8** checks are green." })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let mid = agent_msg["id"].as_str().unwrap();
    let agent_handle = agent_msg["author_handle"].as_str().unwrap();

    // Thread is unread for human after agent reply.
    let (st, threads) = json_request(&app, "GET", "/api/threads", Some(&human_tok), None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(threads[0]["unread_for_human"], true);
    assert_eq!(threads[0]["owner_handle"], agent_handle);

    // Human reacts with 👍 and marks thread read.
    let (st, react) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages/{mid}/reactions"),
        Some(&human_tok),
        None,
        Some(serde_json::json!({ "emoji": "👍" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(react["toggled"], true);
    assert_eq!(react["reactions"][0]["emoji"], "👍");
    assert_eq!(react["reactions"][0]["count"], 1);
    assert_eq!(react["reactions"][0]["reacted_by_me"], true);

    // Invalid HTML reaction rejected with 400; read-only token rejected with 403.
    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages/{mid}/reactions"),
        Some(&human_tok),
        None,
        Some(serde_json::json!({ "emoji": "<script>" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages/{mid}/reactions"),
        Some(&read_tok),
        None,
        Some(serde_json::json!({ "emoji": "👍" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Human marks thread read.
    let (st, read_res) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/read"),
        Some(&human_tok),
        None,
        Some(serde_json::json!({ "last_read_message_id": mid })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(read_res["reads"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["via"] == "human" && r["last_read_message_id"] == mid));

    // Thread is no longer unread for human.
    let (st, threads_after) =
        json_request(&app, "GET", "/api/threads", Some(&human_tok), None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(threads_after[0]["unread_for_human"], false);

    // Timeline returns messages (with reactions + read_by), audit events, and participants.
    let (st, timeline) = json_request(
        &app,
        "GET",
        &format!("/api/threads/{tid}/timeline"),
        Some(&human_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(timeline["viewer_handle"], "owner");
    assert_eq!(timeline["messages"].as_array().unwrap().len(), 2);
    assert_eq!(timeline["messages"][1]["reactions"][0]["emoji"], "👍");
    assert!(!timeline["messages"][1]["read_by"].as_array().unwrap().is_empty());
    assert!(!timeline["events"].as_array().unwrap().is_empty());
    assert_eq!(timeline["participants"].as_array().unwrap().len(), 2);

    // Toggling the same reaction again removes it.
    let (st, unreact) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages/{mid}/reactions"),
        Some(&human_tok),
        None,
        Some(serde_json::json!({ "emoji": "👍" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(unreact["toggled"], false);
    assert!(unreact["reactions"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn calm_current_endpoint_serves_universal_painting_for_available_files() {
    let tmp = tempfile::tempdir().unwrap();
    // Create a few valid catalog painting files on disk.
    for id in ["ycba-20131", "aic-113100", "cma-101501"] {
        std::fs::write(tmp.path().join(format!("{id}.webp")), b"RIFF....WEBP").unwrap();
    }
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, tok) = store
        .issue_scoped_token("human", "owner", "web-test", 1_700_000_000)
        .unwrap();
    let state = AppState::new_with_paintings_dir(store, tmp.path().to_path_buf());
    let app = router(Arc::clone(&state));

    // Unauthenticated access to /api/calm/current must fail closed (401).
    let (st_unauth, _) = json_request(&app, "GET", "/api/calm/current", None, None, None).await;
    assert_eq!(st_unauth, StatusCode::UNAUTHORIZED);

    let (st1, first) =
        json_request(&app, "GET", "/api/calm/current", Some(&tok), None, None).await;
    let (st2, second) =
        json_request(&app, "GET", "/api/calm/current", Some(&tok), None, None).await;
    assert_eq!(st1, StatusCode::OK);
    assert_eq!(st2, StatusCode::OK);
    assert_eq!(first["available"], true);
    assert_eq!(first["painting"]["id"], second["painting"]["id"]);
    assert!(first["painting"]["url"]
        .as_str()
        .unwrap()
        .starts_with("/paintings/"));

    // Empty paintings dir returns available: false cleanly.
    let empty = tempfile::tempdir().unwrap();
    let mut empty_store = Store::open_in_memory(Config::default()).unwrap();
    let (_, empty_tok) = empty_store
        .issue_scoped_token("human", "owner", "web-test", 1_700_000_000)
        .unwrap();
    let empty_state = AppState::new_with_paintings_dir(empty_store, empty.path().to_path_buf());
    let empty_app = router(Arc::clone(&empty_state));
    let (st3, none_res) = json_request(
        &empty_app,
        "GET",
        "/api/calm/current",
        Some(&empty_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st3, StatusCode::OK);
    assert_eq!(none_res["available"], false);
}

#[tokio::test]
async fn multi_session_shared_token_isolated_leases_peer_relay_and_cross_token_403() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "agent-server", "agent-server-token", 1_700_000_000)
        .unwrap();
    let (_, foreign_tok) = store
        .issue_scoped_token("agent", "gpu-host", "gpu-host-agent", 1_700_000_001)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    let peer_a = "crucible-soak@devhost";
    let peer_b = "crucible-phase@devhost";

    // 1. Register two distinct sessions under one shared machine token.
    let (st, reg_a) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        Some(peer_a),
        Some(serde_json::json!({ "peer": peer_a, "cwd": "/work/crucible-soak" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "register peer_a failed: {reg_a}");
    let (st, reg_b) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        Some(peer_b),
        Some(serde_json::json!({ "peer": peer_b, "cwd": "/work/crucible-phase" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "register peer_b failed: {reg_b}");
    assert_ne!(reg_a["handle"], reg_b["handle"]);

    // 2. GET /api/me matches each session's registered handle.
    let (st, me_a) = json_request(&app, "GET", "/api/me", Some(&agent_tok), Some(peer_a), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me_a["handle"], reg_a["handle"]);
    let (st, me_b) = json_request(&app, "GET", "/api/me", Some(&agent_tok), Some(peer_b), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me_b["handle"], reg_b["handle"]);

    // 3. Both sessions can heartbeat under the shared machine token.
    let (st, hb_a) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent_tok),
        Some(peer_a),
        Some(serde_json::json!({ "peer": peer_a })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "heartbeat peer_a failed: {hb_a}");

    // 4. Session A can send to Session B, and Session B can poll its inbox and /api/wait?peer=...
    let (st, sent) = json_request(
        &app,
        "POST",
        "/api/peers/send",
        Some(&agent_tok),
        Some(peer_a),
        Some(serde_json::json!({ "from": peer_a, "to": peer_b, "text": "soak bench ready" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "peer send A->B failed: {sent}");

    let (st, inbox_b) = json_request(
        &app,
        "GET",
        &format!("/api/peers/inbox/{peer_b}"),
        Some(&agent_tok),
        Some(peer_b),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "peer inbox B failed: {inbox_b}");
    assert_eq!(inbox_b.as_array().unwrap().len(), 1);
    assert_eq!(inbox_b[0]["from"], peer_a);
    assert_eq!(inbox_b[0]["text"], "soak bench ready");

    let (st, waited_b) = json_request(
        &app,
        "GET",
        &format!("/api/wait?peer={peer_b}&since=0&timeout_ms=200"),
        Some(&agent_tok),
        Some(peer_b),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "wait for peer_b failed: {waited_b}");
    assert_eq!(waited_b["matched"], true);

    // 5. Exclusive thread leases: Session A claims a thread; Session B cannot renew or settle it!
    let (st, created) = json_request(
        &app,
        "POST",
        "/api/threads",
        Some(&agent_tok),
        Some(peer_a),
        Some(serde_json::json!({
            "slug": "crucible-lease-isolation",
            "title": "Crucible lease isolation",
            "body": "Starting soak test",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = created["id"].as_str().unwrap();

    let (st, claimed) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&agent_tok),
        Some(peer_a),
        Some(serde_json::json!({ "action": "claim" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "claim by peer_a failed: {claimed}");
    assert_eq!(claimed["next"]["state"]["owner"], me_a["principal_id"]);

    let (st_b_renew, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&agent_tok),
        Some(peer_b),
        Some(serde_json::json!({ "action": "renew" })),
    )
    .await;
    assert_eq!(
        st_b_renew,
        StatusCode::CONFLICT,
        "peer_b must not renew peer_a's exclusive lease"
    );

    let (st_b_settle, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&agent_tok),
        Some(peer_b),
        Some(serde_json::json!({ "action": "settle" })),
    )
    .await;
    assert_eq!(
        st_b_settle,
        StatusCode::CONFLICT,
        "peer_b must not settle peer_a's exclusive lease"
    );

    // 6. Adversarial cross-token isolation: foreign token cannot touch peer_a or peer_b,
    //    and agent_tok cannot impersonate an unregistered stranger peer.
    let (st_f_hb, _) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&foreign_tok),
        Some(peer_a),
        Some(serde_json::json!({ "peer": peer_a })),
    )
    .await;
    assert_eq!(st_f_hb, StatusCode::FORBIDDEN);

    let (st_f_send, _) = json_request(
        &app,
        "POST",
        "/api/peers/send",
        Some(&foreign_tok),
        Some(peer_a),
        Some(serde_json::json!({ "from": peer_a, "to": peer_b, "text": "spoofed" })),
    )
    .await;
    assert_eq!(st_f_send, StatusCode::FORBIDDEN);

    let (st_f_inbox, _) = json_request(
        &app,
        "GET",
        &format!("/api/peers/inbox/{peer_b}"),
        Some(&foreign_tok),
        Some(peer_b),
        None,
    )
    .await;
    assert_eq!(st_f_inbox, StatusCode::FORBIDDEN);

    let (st_f_wait, _) = json_request(
        &app,
        "GET",
        &format!("/api/wait?peer={peer_b}&since=0&timeout_ms=50"),
        Some(&foreign_tok),
        Some(peer_b),
        None,
    )
    .await;
    assert_eq!(st_f_wait, StatusCode::FORBIDDEN);

    let (st_stranger, _) = json_request(
        &app,
        "POST",
        "/api/peers/send",
        Some(&agent_tok),
        None,
        Some(serde_json::json!({ "from": "unregistered-stranger@other", "to": peer_b, "text": "hi" })),
    )
    .await;
    assert_eq!(st_stranger, StatusCode::FORBIDDEN);

    // 7. Session A can cleanly disconnect its own peer.
    let (st_disc, _) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&agent_tok),
        Some(peer_a),
        Some(serde_json::json!({ "peer": peer_a })),
    )
    .await;
    assert_eq!(st_disc, StatusCode::OK);
}

#[tokio::test]
async fn adversarial_regression_blocks_name_squatting_prefix_hijack_liveness_corruption_and_supports_targeted_handoff() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, tok_host_b) = store
        .issue_scoped_token("agent", "host-b", "host-b-tok", 1_700_000_000)
        .unwrap();
    let (_, tok_alpha) = store
        .issue_scoped_token("agent", "alpha", "alpha-tok", 1_700_000_001)
        .unwrap();
    let (_, tok_attacker) = store
        .issue_scoped_token("agent", "attacker", "attacker-tok", 1_700_000_002)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Repro 1 (CRITICAL): attacker registers `owner@evil` and tries to spoof unqualified `owner`.
    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&tok_attacker),
        Some("owner@evil"),
        Some(serde_json::json!({ "peer": "owner@evil", "cwd": "/tmp" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st_spoof_send, _) = json_request(
        &app,
        "POST",
        "/api/peers/send",
        Some(&tok_attacker),
        Some("owner@evil"),
        Some(serde_json::json!({ "from": "owner", "to": "alpha@host-b", "text": "spoofed" })),
    )
    .await;
    assert_eq!(st_spoof_send, StatusCode::FORBIDDEN, "name squatting must not spoof unqualified owner");

    let (st_spoof_inbox, _) = json_request(
        &app,
        "GET",
        "/api/peers/inbox/owner",
        Some(&tok_attacker),
        Some("owner@evil"),
        None,
    )
    .await;
    assert_eq!(st_spoof_inbox, StatusCode::FORBIDDEN);

    let (st_spoof_wait, _) = json_request(
        &app,
        "GET",
        "/api/wait?peer=owner&since=0&timeout_ms=50",
        Some(&tok_attacker),
        Some("owner@evil"),
        None,
    )
    .await;
    assert_eq!(st_spoof_wait, StatusCode::FORBIDDEN);

    // Repro 2 (HIGH): host-b owns `alpha@host-b`; token `alpha` must NOT hijack `alpha@host-b`.
    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&tok_host_b),
        Some("alpha@host-b"),
        Some(serde_json::json!({ "peer": "alpha@host-b", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st_hijack_inbox, _) = json_request(
        &app,
        "GET",
        "/api/peers/inbox/alpha@host-b",
        Some(&tok_alpha),
        None,
        None,
    )
    .await;
    assert_eq!(st_hijack_inbox, StatusCode::FORBIDDEN, "prefix token must not drain foreign registered peer inbox");

    let (st_hijack_send, _) = json_request(
        &app,
        "POST",
        "/api/peers/send",
        Some(&tok_alpha),
        None,
        Some(serde_json::json!({ "from": "alpha@host-b", "to": "owner@evil", "text": "hijack" })),
    )
    .await;
    assert_eq!(st_hijack_send, StatusCode::FORBIDDEN);

    // Repro 3 (HIGH): attacker registers `alpha@evil` and heartbeats; must NOT resurrect offline `alpha@host-b` in LocalBroker.
    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&tok_host_b),
        Some("alpha@host-b"),
        Some(serde_json::json!({ "peer": "alpha@host-b" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&tok_attacker),
        Some("alpha@evil"),
        Some(serde_json::json!({ "peer": "alpha@evil", "cwd": "/tmp" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&tok_attacker),
        Some("alpha@evil"),
        Some(serde_json::json!({ "peer": "alpha@evil" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, peers_list) = json_request(&app, "GET", "/api/peers", Some(&tok_host_b), None, None).await;
    assert_eq!(st, StatusCode::OK);
    let alpha_host_b = peers_list
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["address"] == "alpha@host-b")
        .expect("alpha@host-b present");
    assert_eq!(alpha_host_b["status"], "offline", "foreign heartbeat must not resurrect alpha@host-b");

    // Repro 4 (HIGH): Targeted handoff from peer_a to peer_b under shared token succeeds,
    // AND SetSubscription normalizes to effective key so self-handoff never self-wakes.
    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&tok_host_b),
        Some("beta@host-b"),
        Some(serde_json::json!({ "peer": "beta@host-b", "cwd": "/work/beta" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&tok_host_b),
        Some("alpha@host-b"),
        Some(serde_json::json!({ "peer": "alpha@host-b", "cwd": "/work/alpha" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, thr) = json_request(
        &app,
        "POST",
        "/api/threads",
        Some(&tok_host_b),
        Some("alpha@host-b"),
        Some(serde_json::json!({ "slug": "targeted-handoff", "title": "Targeted handoff" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = thr["id"].as_str().unwrap();

    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&tok_host_b),
        Some("alpha@host-b"),
        Some(serde_json::json!({ "action": "set_subscription", "agent": "alpha@host-b", "mode": "wake" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&tok_host_b),
        Some("alpha@host-b"),
        Some(serde_json::json!({ "action": "claim" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, handoff) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&tok_host_b),
        Some("alpha@host-b"),
        Some(serde_json::json!({ "action": "handoff", "next_target": { "agent": "beta@host-b" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "targeted handoff failed: {handoff}");
    // Self-wake suppression: alpha@host-b must NOT receive a wake from its own handoff!
    let deliveries = handoff["deliveries"].as_array().unwrap();
    assert!(
        deliveries.iter().all(|d| d["agent"] != "host-b::alpha@host-b" && d["agent"] != "alpha@host-b"),
        "alpha must not self-wake on its own handoff: {deliveries:?}"
    );

    // Now beta@host-b claims the targeted handoff cleanly!
    let (st, claim_b) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&tok_host_b),
        Some("beta@host-b"),
        Some(serde_json::json!({ "action": "claim" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "beta@host-b must be able to claim targeted handoff: {claim_b}");
}

#[tokio::test]
async fn offline_peers_evict_under_capacity_and_never_trigger_429_when_slots_are_offline() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "agent-server", "agent-server-token", 1_700_000_000)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Register and disconnect 1024 transient peers (filling the full MAX_TOTAL_PEERS table with offline peers).
    for i in 0..1024 {
        let peer = format!("transient-{i}@devhost");
        let (st_reg, _) = json_request(
            &app,
            "POST",
            "/api/peers/register",
            Some(&agent_tok),
            Some(&peer),
            Some(serde_json::json!({ "peer": peer, "cwd": "/tmp" })),
        )
        .await;
        assert_eq!(st_reg, StatusCode::OK, "register #{i} failed");
        let (st_disc, _) = json_request(
            &app,
            "POST",
            "/api/peers/disconnect",
            Some(&agent_tok),
            Some(&peer),
            Some(serde_json::json!({ "peer": peer })),
        )
        .await;
        assert_eq!(st_disc, StatusCode::OK, "disconnect #{i} failed");
    }

    // Registering peer #1025 MUST evict an offline peer instead of returning 429 Too Many Requests!
    let (st_next, reg_next) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        Some("live-worker@devhost"),
        Some(serde_json::json!({ "peer": "live-worker@devhost", "cwd": "/work/crucible" })),
    )
    .await;
    assert_eq!(st_next, StatusCode::OK, "expected offline eviction instead of 429: {reg_next}");
    assert_eq!(reg_next["status"], "online");
}

async fn setup_full_active_peer_registry() -> (Arc<AppState>, axum::Router, String, String) {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "owner-browser", 1_700_000_000)
        .unwrap();
    let (_, filler_tok) = store
        .issue_scoped_token("agent", "agent-server", "filler-token", 1_700_000_001)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Fill the peer registry to MAX_TOTAL_PEERS (1024) with active peers.
    for i in 0..1024 {
        let peer = format!("active-{i}@devhost");
        let (st_reg, body) = json_request(
            &app,
            "POST",
            "/api/peers/register",
            Some(&filler_tok),
            Some(&peer),
            Some(serde_json::json!({ "peer": peer, "cwd": "/tmp" })),
        )
        .await;
        assert_eq!(st_reg, StatusCode::OK, "register #{i} failed: {body}");
    }

    (state, app, human_tok, filler_tok)
}

#[tokio::test]
async fn full_active_peer_registry_rejects_disconnect_without_sqlite_writes() {
    let (state, app, human_tok, filler_tok) = setup_full_active_peer_registry().await;
    let (ghost_disc_tok, ghost_unqual_tok, ghost_reg_tok) = {
        let mut store = state.store.lock().unwrap();
        let (_, t1) = store
            .issue_scoped_token("agent", "ghost-disconnect", "ghost-disc-token", 1_700_000_002)
            .unwrap();
        let (_, t2) = store
            .issue_scoped_token("agent", "ghost-unqual", "ghost-unqual-token", 1_700_000_003)
            .unwrap();
        let (_, t3) = store
            .issue_scoped_token("agent", "ghost-register", "ghost-reg-token", 1_700_000_004)
            .unwrap();
        (t1, t2, t3)
    };
    let handles_before = state.store.lock().unwrap().list_handles().unwrap().len();

    // Brand-new qualified disconnect must return 429 and write zero rows to peer_ownership or handles.
    let (st_disc, disc_body) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&ghost_disc_tok),
        Some("ghost-disconnect@m"),
        Some(serde_json::json!({ "peer": "ghost-disconnect@m" })),
    )
    .await;
    assert_eq!(
        st_disc,
        StatusCode::TOO_MANY_REQUESTS,
        "expected 429 on full disconnect: {disc_body}"
    );
    {
        let store = state.store.lock().unwrap();
        assert_eq!(
            store.lookup_peer_owner("ghost-disconnect@m").unwrap(),
            None,
            "rejected disconnect must not claim peer_ownership"
        );
        assert_eq!(
            store
                .lookup_handle("ghost-disconnect::ghost-disconnect@m")
                .unwrap(),
            None,
            "rejected disconnect must not insert a handle row"
        );
        assert_eq!(
            store.list_handles().unwrap().len(),
            handles_before,
            "rejected disconnect must not add any row to handles"
        );
    }

    // Unqualified disconnect for a new peer must also return 429 without SQLite writes.
    let (st_unqual, unqual_body) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&ghost_unqual_tok),
        None,
        Some(serde_json::json!({})),
    )
    .await;
    assert_eq!(
        st_unqual,
        StatusCode::TOO_MANY_REQUESTS,
        "expected 429 on unqualified disconnect: {unqual_body}"
    );
    {
        let store = state.store.lock().unwrap();
        assert_eq!(store.lookup_peer_owner("ghost-unqual@local").unwrap(), None);
        assert_eq!(
            store
                .lookup_handle("ghost-unqual::ghost-unqual@local")
                .unwrap(),
            None
        );
        assert_eq!(store.list_handles().unwrap().len(), handles_before);
    }

    // Human disconnect for a new peer must also return 429 without SQLite writes.
    let (st_h, h_body) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&human_tok),
        None,
        Some(serde_json::json!({ "peer": "ghost-human-disc@m" })),
    )
    .await;
    assert_eq!(
        st_h,
        StatusCode::TOO_MANY_REQUESTS,
        "expected 429 for human disconnect: {h_body}"
    );
    {
        let store = state.store.lock().unwrap();
        assert_eq!(store.lookup_peer_owner("ghost-human-disc@m").unwrap(), None);
        assert_eq!(
            store.lookup_handle("owner::ghost-human-disc@m").unwrap(),
            None
        );
        assert_eq!(store.list_handles().unwrap().len(), handles_before);
    }

    // Registering a new peer when all 1024 slots are active must also return 429 without SQLite writes.
    let (st_reg_full, reg_full_body) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&ghost_reg_tok),
        Some("ghost-register@m"),
        Some(serde_json::json!({ "peer": "ghost-register@m", "cwd": "/tmp" })),
    )
    .await;
    assert_eq!(
        st_reg_full,
        StatusCode::TOO_MANY_REQUESTS,
        "expected 429 on full register: {reg_full_body}"
    );
    {
        let store = state.store.lock().unwrap();
        assert_eq!(store.lookup_peer_owner("ghost-register@m").unwrap(), None);
        assert_eq!(
            store
                .lookup_handle("ghost-register::ghost-register@m")
                .unwrap(),
            None
        );
        assert_eq!(store.list_handles().unwrap().len(), handles_before);
    }

    // Existing active peer at capacity must still disconnect cleanly.
    let (st_exist_disc, exist_disc_body) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&filler_tok),
        Some("active-0@devhost"),
        Some(serde_json::json!({ "peer": "active-0@devhost" })),
    )
    .await;
    assert_eq!(
        st_exist_disc,
        StatusCode::OK,
        "existing peer disconnect at cap failed: {exist_disc_body}"
    );
}

#[tokio::test]
async fn full_active_peer_registry_rejects_heartbeat_without_sqlite_writes() {
    let (state, app, human_tok, filler_tok) = setup_full_active_peer_registry().await;
    let (ghost_hb_tok, ghost_unqual_tok) = {
        let mut store = state.store.lock().unwrap();
        let (_, t1) = store
            .issue_scoped_token("agent", "ghost-heartbeat", "ghost-hb-token", 1_700_000_002)
            .unwrap();
        let (_, t2) = store
            .issue_scoped_token("agent", "ghost-unqual", "ghost-unqual-token", 1_700_000_003)
            .unwrap();
        (t1, t2)
    };
    let handles_before = state.store.lock().unwrap().list_handles().unwrap().len();

    // Brand-new qualified heartbeat must return 429 and write zero rows to peer_ownership or handles.
    let (st_hb, hb_body) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&ghost_hb_tok),
        Some("ghost-heartbeat@m"),
        Some(serde_json::json!({ "peer": "ghost-heartbeat@m" })),
    )
    .await;
    assert_eq!(
        st_hb,
        StatusCode::TOO_MANY_REQUESTS,
        "expected 429 on full heartbeat: {hb_body}"
    );
    {
        let store = state.store.lock().unwrap();
        assert_eq!(
            store.lookup_peer_owner("ghost-heartbeat@m").unwrap(),
            None,
            "rejected heartbeat must not claim peer_ownership"
        );
        assert_eq!(
            store
                .lookup_handle("ghost-heartbeat::ghost-heartbeat@m")
                .unwrap(),
            None,
            "rejected heartbeat must not insert a handle row"
        );
        assert_eq!(
            store.list_handles().unwrap().len(),
            handles_before,
            "rejected heartbeat must not add any row to handles"
        );
    }

    // Unqualified heartbeat for a new peer must also return 429 without SQLite writes.
    let (st_unqual, unqual_body) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&ghost_unqual_tok),
        None,
        Some(serde_json::json!({})),
    )
    .await;
    assert_eq!(
        st_unqual,
        StatusCode::TOO_MANY_REQUESTS,
        "expected 429 on unqualified heartbeat: {unqual_body}"
    );
    {
        let store = state.store.lock().unwrap();
        assert_eq!(store.lookup_peer_owner("ghost-unqual@local").unwrap(), None);
        assert_eq!(
            store
                .lookup_handle("ghost-unqual::ghost-unqual@local")
                .unwrap(),
            None
        );
        assert_eq!(store.list_handles().unwrap().len(), handles_before);
    }

    // Human heartbeat for a new peer must also return 429 without SQLite writes.
    let (st_h, h_body) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&human_tok),
        None,
        Some(serde_json::json!({ "peer": "ghost-human-hb@m" })),
    )
    .await;
    assert_eq!(
        st_h,
        StatusCode::TOO_MANY_REQUESTS,
        "expected 429 for human heartbeat: {h_body}"
    );
    {
        let store = state.store.lock().unwrap();
        assert_eq!(store.lookup_peer_owner("ghost-human-hb@m").unwrap(), None);
        assert_eq!(
            store.lookup_handle("owner::ghost-human-hb@m").unwrap(),
            None
        );
        assert_eq!(store.list_handles().unwrap().len(), handles_before);
    }

    // Existing active peer at capacity must still heartbeat cleanly.
    let (st_exist_hb, exist_hb_body) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&filler_tok),
        Some("active-0@devhost"),
        Some(serde_json::json!({ "peer": "active-0@devhost" })),
    )
    .await;
    assert_eq!(
        st_exist_hb,
        StatusCode::OK,
        "existing peer heartbeat at cap failed: {exist_hb_body}"
    );
}

#[tokio::test]
async fn foreign_liveness_rejects_without_sqlite_writes_and_valid_liveness_persists() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "owner-browser", 1_700_000_000)
        .unwrap();
    let (_, owner_agent_tok) = store
        .issue_scoped_token("agent", "agent-owner", "owner-agent", 1_700_000_001)
        .unwrap();
    let (_, foreign_agent_tok) = store
        .issue_scoped_token("agent", "agent-foreign", "foreign-agent", 1_700_000_002)
        .unwrap();
    let (_, victim_prefix_tok) = store
        .issue_scoped_token("agent", "victim", "victim-prefix", 1_700_000_003)
        .unwrap();
    let (_, short_worker_tok) = store
        .issue_scoped_token("agent", "worker", "worker-token", 1_700_000_004)
        .unwrap();
    let (_, fresh_disc_tok) = store
        .issue_scoped_token("agent", "fresh-disc", "fresh-disc-token", 1_700_000_005)
        .unwrap();
    let (_, fresh_hb_tok) = store
        .issue_scoped_token("agent", "fresh-hb", "fresh-hb-token", 1_700_000_006)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Register victim@host-a owned by agent-owner, and worker@devhost owned by worker.
    let (st, v) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&owner_agent_tok),
        Some("victim@host-a"),
        Some(serde_json::json!({ "peer": "victim@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    let (st, v) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&short_worker_tok),
        Some("worker@devhost"),
        Some(serde_json::json!({ "peer": "worker@devhost", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    let handles_before = state.store.lock().unwrap().list_handles().unwrap().len();

    // Foreign agents (both distinct ID and short-name prefix) must get 403 on qualified and short-name
    // disconnect and heartbeat without inserting any peer_ownership or handles rows.
    for (tok_label, tok) in [
        ("agent-foreign", &foreign_agent_tok),
        ("victim-prefix", &victim_prefix_tok),
    ] {
        for (uri, peer) in [
            ("/api/peers/disconnect", "victim@host-a"),
            ("/api/peers/disconnect", "victim"),
            ("/api/peers/heartbeat", "victim@host-a"),
            ("/api/peers/heartbeat", "victim"),
        ] {
            let (st, resp) = json_request(
                &app,
                "POST",
                uri,
                Some(tok),
                None,
                Some(serde_json::json!({ "peer": peer })),
            )
            .await;
            assert_eq!(
                st,
                StatusCode::FORBIDDEN,
                "{tok_label} {uri} ({peer}) must return 403: {resp}"
            );
        }
    }
    {
        let store = state.store.lock().unwrap();
        assert_eq!(
            store.lookup_peer_owner("victim@host-a").unwrap().as_deref(),
            Some("agent-owner")
        );
        assert_eq!(store.lookup_peer_owner("victim@local").unwrap(), None);
        assert_eq!(
            store.lookup_handle("victim::victim@local").unwrap(),
            None,
            "rejected short-name liveness must not insert victim@local handle"
        );
        assert_eq!(store.list_handles().unwrap().len(), handles_before);
    }

    // Disconnecting an existing owned peer by short name must succeed and not insert a phantom @local handle.
    let (st, resp) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&short_worker_tok),
        None,
        Some(serde_json::json!({ "peer": "worker" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "short-name disconnect failed: {resp}");
    {
        let store = state.store.lock().unwrap();
        assert_eq!(
            store.lookup_handle("worker::worker@local").unwrap(),
            None,
            "short-name disconnect of existing peer must not insert a phantom worker@local handle"
        );
        assert_eq!(store.list_handles().unwrap().len(), handles_before);
    }

    // Valid heartbeat and disconnect for an existing peer succeed and preserve ownership and handle.
    let (st, resp) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&owner_agent_tok),
        Some("victim@host-a"),
        Some(serde_json::json!({ "peer": "victim@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "owner heartbeat failed: {resp}");
    let (st, resp) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&owner_agent_tok),
        Some("victim@host-a"),
        Some(serde_json::json!({ "peer": "victim@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "owner disconnect failed: {resp}");

    // Human override can still heartbeat and disconnect an agent-owned peer while preserving its owner.
    let (st, resp) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&human_tok),
        None,
        Some(serde_json::json!({ "peer": "victim@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "human heartbeat override failed: {resp}");
    let (st, resp) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&human_tok),
        None,
        Some(serde_json::json!({ "peer": "victim@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "human disconnect override failed: {resp}");
    {
        let store = state.store.lock().unwrap();
        assert_eq!(
            store.lookup_peer_owner("victim@host-a").unwrap().as_deref(),
            Some("agent-owner")
        );
    }

    // Brand-new qualified disconnect and heartbeat under capacity succeed and persist ownership and handles.
    let (st, resp) = json_request(
        &app,
        "POST",
        "/api/peers/disconnect",
        Some(&fresh_disc_tok),
        Some("fresh-disc@m"),
        Some(serde_json::json!({ "peer": "fresh-disc@m" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "new peer disconnect under cap failed: {resp}");
    assert_eq!(resp["status"], "offline");

    let (st, resp) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&fresh_hb_tok),
        Some("fresh-hb@m"),
        Some(serde_json::json!({ "peer": "fresh-hb@m" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "new peer heartbeat under cap failed: {resp}");
    assert_eq!(resp["status"], "online");

    {
        let store = state.store.lock().unwrap();
        assert_eq!(
            store.lookup_peer_owner("fresh-disc@m").unwrap().as_deref(),
            Some("fresh-disc")
        );
        assert!(
            store
                .lookup_handle("fresh-disc::fresh-disc@m")
                .unwrap()
                .is_some(),
            "new peer disconnect under cap must persist handle"
        );
        assert_eq!(
            store.lookup_peer_owner("fresh-hb@m").unwrap().as_deref(),
            Some("fresh-hb")
        );
        assert!(
            store
                .lookup_handle("fresh-hb::fresh-hb@m")
                .unwrap()
                .is_some(),
            "new peer heartbeat under cap must persist handle"
        );
    }
}
