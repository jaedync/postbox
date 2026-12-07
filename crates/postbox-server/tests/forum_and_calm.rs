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
    let store = Store::open_in_memory(Config::default()).unwrap();
    let state = AppState::new_with_paintings_dir(store, tmp.path().to_path_buf());
    let app = router(Arc::clone(&state));

    let (st1, first) = json_request(&app, "GET", "/api/calm/current", None, None, None).await;
    let (st2, second) = json_request(&app, "GET", "/api/calm/current", None, None, None).await;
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
    let empty_store = Store::open_in_memory(Config::default()).unwrap();
    let empty_state = AppState::new_with_paintings_dir(empty_store, empty.path().to_path_buf());
    let empty_app = router(Arc::clone(&empty_state));
    let (st3, none_res) = json_request(&empty_app, "GET", "/api/calm/current", None, None, None).await;
    assert_eq!(st3, StatusCode::OK);
    assert_eq!(none_res["available"], false);
}
