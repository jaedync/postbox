//! Integration tests for v0.7 backend deliverables:
//! 1. Peer `model` and `harness` registration, header fallback, and preservation across heartbeats.
//! 2. Mid-session model/harness updates broadcasting live `peer_updated` SSE events.
//! 3. Strict sanitization and length limits for `model` (<= 128 chars) and `harness` (<= 32 slug).
//! 4. Propagation of `model` and `harness` into `GET /api/activity` graph nodes.

use std::time::Duration;

use axum::body::Body;
use axum::http::{header, HeaderMap, Request, StatusCode};
use postbox_core::Config;
use postbox_server::federation::{sanitize_harness, sanitize_model, MAX_HARNESS_LEN, MAX_MODEL_LEN};
use postbox_server::{router, AppState, ServerMode};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

async fn json_req(
    app: &axum::Router,
    method: &str,
    uri: &str,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, HeaderMap, Value) {
    let mut b = Request::builder().method(method).uri(uri);
    for (k, v) in extra_headers {
        b = b.header(*k, *v);
    }
    let req = match body {
        Some(v) => b
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(v.to_string()))
            .unwrap(),
        None => b.body(Body::empty()).unwrap(),
    };
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
        .await
        .unwrap();
    let text = String::from_utf8_lossy(&bytes).to_string();
    let parsed = serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text));
    (status, headers, parsed)
}

fn setup_server() -> (tempfile::TempDir, std::sync::Arc<AppState>, axum::Router, String) {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
    let (_, raw_token) = store
        .issue_scoped_token("agent", "worker-box", "v07-agent", 1_700_000_000)
        .unwrap();
    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(state.clone());
    (dir, state, app, format!("Bearer {raw_token}"))
}

#[test]
fn sanitize_model_and_harness_enforce_bounds_and_strip_control_chars() {
    assert_eq!(
        sanitize_model("  anthropic/claude-opus-4-6\r\n\t\x00 "),
        Some("anthropic/claude-opus-4-6".to_string())
    );
    assert_eq!(sanitize_model("   \n\x07\x1b  "), None);

    let overlong_model = format!("provider/{}", "m".repeat(200));
    let sanitized_model = sanitize_model(&overlong_model).unwrap();
    assert_eq!(sanitized_model.chars().count(), MAX_MODEL_LEN);
    assert!(sanitized_model.starts_with("provider/mmm"));

    assert_eq!(sanitize_harness("Pi"), Some("pi".to_string()));
    assert_eq!(
        sanitize_harness("  Claude Code \n "),
        Some("claude-code".to_string())
    );
    assert_eq!(
        sanitize_harness("Antigravity!"),
        Some("antigravity".to_string())
    );
    assert_eq!(sanitize_harness("Codex"), Some("codex".to_string()));
    assert_eq!(sanitize_harness("---___..."), None);

    let overlong_harness = "custom-harness-name-exceeding-thirty-two-characters";
    let sanitized_harness = sanitize_harness(overlong_harness).unwrap();
    assert!(sanitized_harness.len() <= MAX_HARNESS_LEN);
    assert!(!sanitized_harness.ends_with('-'));
}

#[tokio::test]
async fn register_heartbeat_preserve_update_broadcast_and_header_fallback() {
    let (_dir, state, app, auth) = setup_server();
    let mut rx = state.subscribe_events();

    // 1. Register with model and harness in JSON body; emits `peer_updated`.
    let (st, _, reg) = json_req(
        &app,
        "POST",
        "/api/peers/register",
        &[("authorization", &auth)],
        Some(json!({
            "peer": "pi-alpha@local",
            "cwd": "/work/postbox",
            "model": "anthropic/claude-opus-4-6",
            "harness": "Pi",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "register failed: {reg}");
    assert_eq!(reg["model"], "anthropic/claude-opus-4-6");
    assert_eq!(reg["harness"], "pi");

    let ev = tokio::time::timeout(Duration::from_millis(250), rx.recv())
        .await
        .expect("register with model+harness must emit peer_updated")
        .unwrap();
    assert_eq!(ev.kind, "peer_updated");

    // 2. Heartbeat omitting model and harness must preserve existing values and NOT emit peer_updated.
    let (st, _, hb1) = json_req(
        &app,
        "POST",
        "/api/peers/heartbeat",
        &[("authorization", &auth)],
        Some(json!({
            "peer": "pi-alpha@local",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "heartbeat failed: {hb1}");
    assert_eq!(hb1["model"], "anthropic/claude-opus-4-6");
    assert_eq!(hb1["harness"], "pi");
    assert!(
        rx.try_recv().is_err(),
        "heartbeat without metadata changes should not emit peer_updated"
    );

    // 3. Heartbeat updating model mid-session updates stored value and emits peer_updated.
    let (st, _, hb2) = json_req(
        &app,
        "POST",
        "/api/peers/heartbeat",
        &[("authorization", &auth)],
        Some(json!({
            "peer": "pi-alpha@local",
            "model": "openai/gpt-5.4",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "model-switch heartbeat failed: {hb2}");
    assert_eq!(hb2["model"], "openai/gpt-5.4");
    assert_eq!(hb2["harness"], "pi");

    let ev2 = tokio::time::timeout(Duration::from_millis(250), rx.recv())
        .await
        .expect("mid-session model change must emit peer_updated")
        .unwrap();
    assert_eq!(ev2.kind, "peer_updated");

    // 4. Register another peer using X-Postbox-Model / X-Postbox-Harness header fallback.
    let (st, _, reg_hdr) = json_req(
        &app,
        "POST",
        "/api/peers/register",
        &[
            ("authorization", &auth),
            ("x-postbox-model", "gemini-2.5-pro"),
            ("x-postbox-harness", "Antigravity"),
        ],
        Some(json!({
            "peer": "agy-beta@local",
            "cwd": "/work/postbox",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "header register failed: {reg_hdr}");
    assert_eq!(reg_hdr["model"], "gemini-2.5-pro");
    assert_eq!(reg_hdr["harness"], "antigravity");

    // 5. Register a peer without model/harness; verify keys are omitted (`skip_serializing_if`).
    let (st, _, reg_plain) = json_req(
        &app,
        "POST",
        "/api/peers/register",
        &[("authorization", &auth)],
        Some(json!({
            "peer": "plain-gamma@local",
            "cwd": "/work/postbox",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(reg_plain.get("model").is_none());
    assert!(reg_plain.get("harness").is_none());

    // 6. Verify GET /api/peers exposes exact sanitized model and harness fields.
    let (st, _, peers) = json_req(&app, "GET", "/api/peers", &[("authorization", &auth)], None).await;
    assert_eq!(st, StatusCode::OK);
    let list = peers.as_array().unwrap();
    let alpha = list.iter().find(|p| p["address"] == "pi-alpha@local").unwrap();
    assert_eq!(alpha["model"], "openai/gpt-5.4");
    assert_eq!(alpha["harness"], "pi");

    let beta = list.iter().find(|p| p["address"] == "agy-beta@local").unwrap();
    assert_eq!(beta["model"], "gemini-2.5-pro");
    assert_eq!(beta["harness"], "antigravity");

    let gamma = list
        .iter()
        .find(|p| p["address"] == "plain-gamma@local")
        .unwrap();
    assert!(gamma.get("model").is_none());
    assert!(gamma.get("harness").is_none());
}

#[tokio::test]
async fn activity_graph_nodes_propagate_model_and_harness_for_live_and_active_peers() {
    let (_dir, _state, app, auth) = setup_server();

    // Register two peers with distinct harnesses and models.
    for (peer, model, harness) in [
        ("codex-one@local", "gpt-5.4", "codex"),
        ("claude-two@local", "claude-sonnet-4-6", "claude-code"),
    ] {
        let (st, _, body) = json_req(
            &app,
            "POST",
            "/api/peers/register",
            &[("authorization", &auth)],
            Some(json!({
                "peer": peer,
                "cwd": "/work/repo",
                "model": model,
                "harness": harness,
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "register {peer} failed: {body}");
    }

    // Check /api/activity before any traffic (live peer nodes).
    let (st, _, feed_before) =
        json_req(&app, "GET", "/api/activity", &[("authorization", &auth)], None).await;
    assert_eq!(st, StatusCode::OK);
    let nodes_before = feed_before["graph"]["nodes"].as_array().unwrap();
    let n_codex = nodes_before
        .iter()
        .find(|n| n["id"] == "codex-one@local")
        .expect("codex peer node missing");
    assert_eq!(n_codex["model"], "gpt-5.4");
    assert_eq!(n_codex["harness"], "codex");

    // Send a message from codex-one@local to claude-two@local so both appear in traffic history.
    let (st, _, send_body) = json_req(
        &app,
        "POST",
        "/api/peers/send",
        &[("authorization", &auth)],
        Some(json!({
            "from": "codex-one@local",
            "to": "claude-two@local",
            "text": "ready for review",
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "send failed: {send_body}");

    // Update claude-two@local's model via header fallback on heartbeat.
    let (st, _, _) = json_req(
        &app,
        "POST",
        "/api/peers/heartbeat",
        &[
            ("authorization", &auth),
            ("x-postbox-model", "claude-opus-4-6"),
        ],
        Some(json!({ "peer": "claude-two@local" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Check /api/activity enriches existing traffic graph nodes with updated model & harness.
    let (st, _, feed_after) =
        json_req(&app, "GET", "/api/activity", &[("authorization", &auth)], None).await;
    assert_eq!(st, StatusCode::OK);
    let nodes_after = feed_after["graph"]["nodes"].as_array().unwrap();
    let n_codex_after = nodes_after
        .iter()
        .find(|n| n["id"] == "codex-one@local")
        .unwrap();
    assert_eq!(n_codex_after["model"], "gpt-5.4");
    assert_eq!(n_codex_after["harness"], "codex");
    assert_eq!(n_codex_after["message_count"], 1);

    let n_claude_after = nodes_after
        .iter()
        .find(|n| n["id"] == "claude-two@local")
        .unwrap();
    assert_eq!(n_claude_after["model"], "claude-opus-4-6");
    assert_eq!(n_claude_after["harness"], "claude-code");
}
