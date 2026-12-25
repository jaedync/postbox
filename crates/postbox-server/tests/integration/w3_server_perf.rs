//! Wave 3 server performance & correctness tests (T9 CachedAuth + B20 heartbeat fast-path + B35 artifact meta).

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use postbox_core::Config;
use postbox_server::{router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

async fn json_req(
    app: &axum::Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut b = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        b = b.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    let req = if let Some(v) = body {
        b.header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(v.to_string()))
            .unwrap()
    } else {
        b.body(Body::empty()).unwrap()
    };
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let val = serde_json::from_slice::<Value>(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()));
    (status, val)
}

#[tokio::test]
async fn t9_cached_auth_middleware_preserves_ticket_auth_and_b20_heartbeat_fast_path() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "owner-tok", 1000)
        .unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "agent-server", "host-tok", 1001)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Register peer A and verify steady-state heartbeat succeeds and skips SQLite handle rewrites.
    let (st, reg) = json_req(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        Some(json!({ "peer": "worker-1111@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "register failed: {reg}");
    assert_eq!(reg["handle"], "worker");

    // Snapshot `created_at` of `handles` row for this peer.
    let handle_key = "agent-server::worker-1111@host-a";
    let initial_created_at: u64 = state
        .store
        .lock()
        .unwrap()
        .list_handles()
        .unwrap()
        .into_iter()
        .find(|h| h.principal_id == handle_key)
        .expect("handle must exist")
        .created_at;

    // Steady-state heartbeat with unchanged display_name must succeed and stay in-memory.
    let (st, hb) = json_req(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent_tok),
        Some(json!({ "peer": "worker-1111@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "heartbeat failed: {hb}");
    assert_eq!(hb["handle"], "worker");

    let after_fast_created_at: u64 = state
        .store
        .lock()
        .unwrap()
        .list_handles()
        .unwrap()
        .into_iter()
        .find(|h| h.principal_id == handle_key)
        .expect("handle must exist")
        .created_at;
    assert_eq!(initial_created_at, after_fast_created_at);

    // Changing display_name on heartbeat bypasses fast path and updates the handle cleanly.
    let (st, hb_renamed) = json_req(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent_tok),
        Some(json!({ "peer": "worker-1111@host-a", "display_name": "planner" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "renamed heartbeat failed: {hb_renamed}");
    assert_eq!(hb_renamed["handle"], "planner");

    // T9: `/api/events/ticket` + `/api/wait?ticket=...` still work end-to-end with CachedAuth.
    let (st, ticket_resp) = json_req(
        &app,
        "POST",
        "/api/events/ticket",
        Some(&human_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "ticket mint failed: {ticket_resp}");
    let ticket = ticket_resp["ticket"].as_str().unwrap();

    let (st, wait_resp) = json_req(
        &app,
        "GET",
        &format!("/api/wait?peer=worker-1111@host-a&timeout_ms=20&ticket={ticket}"),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::REQUEST_TIMEOUT, "ticket wait failed: {wait_resp}");

    // B35: HTML artifact comment endpoints use get_artifact_meta cleanly.
    let (st, art) = json_req(
        &app,
        "POST",
        "/api/artifacts",
        Some(&human_tok),
        Some(json!({
            "title": "HTML Page",
            "kind": "html",
            "body": "<div>Hello</div>",
            "create_thread": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "artifact publish failed: {art}");
    let art_id = art["artifact"]["id"].as_str().unwrap();

    let (st, comment) = json_req(
        &app,
        "POST",
        &format!("/api/artifacts/{art_id}/comments"),
        Some(&human_tok),
        Some(json!({
            "anchor_kind": "artifact",
            "anchor_target": "top",
            "body": "Looks good"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "post comment failed: {comment}");

    let (st, comments) = json_req(
        &app,
        "GET",
        &format!("/api/artifacts/{art_id}/comments"),
        Some(&human_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "get comments failed: {comments}");
    assert_eq!(comments["comments"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn h1_regression_b20_heartbeat_fast_path_rechecks_wall_clock_offline_status() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "agent-server", "host-tok", 1000)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // 1. Register peer A -> gets `worker`.
    let (st, reg_a) = json_req(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        Some(json!({ "peer": "worker-1111@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "reg_a failed: {reg_a}");
    assert_eq!(reg_a["handle"], "worker");

    // 2. Peer B registers -> gets `worker-2`.
    let (st, reg_b) = json_req(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        Some(json!({ "peer": "worker-2222@host-a", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "reg_b failed: {reg_b}");
    assert_eq!(reg_b["handle"], "worker-2");

    // 3. Peer A renames online to `builder` -> M1 bumps offline_epoch so Peer B immediately upgrades to `worker`.
    let (st, ren_a) = json_req(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent_tok),
        Some(json!({ "peer": "worker-1111@host-a", "display_name": "builder" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "ren_a failed: {ren_a}");
    assert_eq!(ren_a["handle"], "builder");

    let (st, hb_b) = json_req(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent_tok),
        Some(json!({ "peer": "worker-2222@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "hb_b failed: {hb_b}");
    assert_eq!(
        hb_b["handle"], "worker",
        "Peer B must immediately upgrade to `worker` after Peer A renames online"
    );
}
