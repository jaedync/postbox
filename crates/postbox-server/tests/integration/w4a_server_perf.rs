//! Wave 4A server TDD tests for B18 (WAL RO pool, invalidate-safe token cache, spawn_blocking)
//! and B19 (single-tx coalescing for post_answers & post_message keeping PRAGMA synchronous = FULL).

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use postbox_core::{Command, Config, Principal};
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
    let bytes = axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
        .await
        .unwrap();
    let val = serde_json::from_slice::<Value>(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()));
    (status, val)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b18_token_cache_invalidates_immediately_on_all_revocation_paths() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("auth_cache.db");
    let mut store = Store::open(&db, Config::default()).unwrap();
    let (_h1_meta, h1_tok) = store
        .issue_scoped_token("human", "owner", "human-1", 1000)
        .unwrap();
    let (_h2_meta, h2_tok) = store
        .issue_scoped_token("human", "owner", "human-2", 1001)
        .unwrap();
    let (_h3_meta, h3_tok) = store
        .issue_scoped_token("human", "owner", "human-3", 1002)
        .unwrap();
    let (a_meta, a_tok) = store
        .issue_scoped_token("agent", "worker-1", "agent-1", 1003)
        .unwrap();
    let (r_meta, r_tok) = store
        .issue_scoped_token("read", "reader-1", "read-1", 1004)
        .unwrap();

    let state = AppState::new(store);
    assert!(state.has_read_pool(), "file-backed AppState must open WAL RO pool");
    let app = router(Arc::clone(&state));

    // Warm the token cache for every token.
    for tok in [&h1_tok, &h2_tok, &h3_tok, &a_tok, &r_tok] {
        let (st, _) = json_req(&app, "GET", "/api/threads", Some(tok), None).await;
        assert_eq!(st, StatusCode::OK);
    }

    // 1. Revoke via HTTP DELETE /api/tokens/{id}
    let (st, _) = json_req(
        &app,
        "DELETE",
        &format!("/api/tokens/{}", a_meta.id),
        Some(&h1_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = json_req(&app, "GET", "/api/threads", Some(&a_tok), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED, "revoked agent token must immediately 401");

    // 2. Revoke via direct Store::revoke_token (as used in server/push unit tests)
    state
        .store
        .lock()
        .unwrap()
        .revoke_token(&r_meta.id, 1100)
        .unwrap();
    let (st, _) = json_req(&app, "GET", "/api/threads", Some(&r_tok), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED, "directly revoked read token must immediately 401");

    // 3. Revoke via POST /api/auth/logout
    let (st, _) = json_req(&app, "POST", "/api/auth/logout", Some(&h2_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = json_req(&app, "GET", "/api/threads", Some(&h2_tok), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED, "logged out human token must immediately 401");

    // 4. Revoke via revoke_other_human_tokens (password change path)
    let revoked = state
        .store
        .lock()
        .unwrap()
        .revoke_other_human_tokens("owner", Some(&h1_tok), 1200)
        .unwrap();
    assert_eq!(revoked, 1);
    let (st, _) = json_req(&app, "GET", "/api/threads", Some(&h3_tok), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED, "other human token must immediately 401");
    let (st, _) = json_req(&app, "GET", "/api/threads", Some(&h1_tok), None).await;
    assert_eq!(st, StatusCode::OK, "kept human token must stay valid");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b18_ro_pool_endpoints_and_b19_coalesced_writes_preserve_full_sync() {
    let mem_state = AppState::new(Store::open_in_memory(Config::default()).unwrap());
    assert!(!mem_state.has_read_pool(), "in-memory AppState must fall back cleanly without RO pool");

    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("w4a_e2e.db");
    let mut store = Store::open(&db, Config::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "owner-web", 1000)
        .unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "worker-1", "worker-pi", 1001)
        .unwrap();
    let state = AppState::new(store);
    assert!(state.has_read_pool());
    let app = router(Arc::clone(&state));

    // Verify PRAGMA synchronous = FULL (2) on writer store.
    let (sync_mode, temp_store) = state
        .store
        .lock()
        .unwrap()
        .pragma_synchronous_and_temp_store()
        .unwrap();
    assert_eq!(sync_mode, 2, "PRAGMA synchronous must stay FULL (2)");
    assert_eq!(temp_store, 2, "PRAGMA temp_store must be MEMORY (2)");

    // Publish form + open approval gate.
    let (st, art) = json_req(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        Some(json!({
            "title": "Deploy Release",
            "kind": "form",
            "create_thread": true,
            "payload": {
                "fields": [
                    { "id": "ok", "type": "confirm", "label": "Approve deploy?" }
                ]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{art}");
    let aid = art["artifact"]["id"].as_str().unwrap().to_string();
    let tid = art["artifact"]["thread_id"].as_str().unwrap().to_string();

    {
        let mut s = state.store.lock().unwrap();
        let ap = Principal::Agent {
            id: "worker-1".into(),
        };
        s.apply_command(&tid, &Command::AgentClaim { agent: "worker-1".into() }, &ap, 1010)
            .unwrap();
        s.apply_command(&tid, &Command::AgentAskHuman { agent: "worker-1".into() }, &ap, 1011)
            .unwrap();
    }

    // B19: post_answers commits form answer + gate approve + approval scope + handoff + message + activity + 2 replay events atomically.
    let (st, ans) = json_req(
        &app,
        "POST",
        &format!("/api/artifacts/{aid}/answers"),
        Some(&human_tok),
        Some(json!({
            "expected_rev": 0,
            "expected_artifact_rev": 1,
            "answers": { "ok": true }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{ans}");
    assert_eq!(ans["gate_decision"], "approved");
    assert_eq!(ans["thread"]["record"]["state"]["phase"], "waiting_agent");
    assert_eq!(ans["delivery"]["stage"], "sent");
    let form_seq = ans["event_seq"].as_u64().unwrap();
    assert!(form_seq >= 1);

    // B19: post_message by agent commits handle + message + activity + delivery pickup + replay events atomically.
    let req = Request::builder()
        .method("POST")
        .uri(format!("/api/threads/{tid}/messages"))
        .header(header::AUTHORIZATION, format!("Bearer {agent_tok}"))
        .header("x-postbox-peer", "builder-sess@box")
        .header("x-postbox-name", "builder")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "kind": "comment", "body": "Picked up approval, deploying now." }).to_string(),
        ))
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::CREATED);
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
    let posted: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(posted["author_handle"], "builder");
    let msg_seq = posted["event_seq"].as_u64().unwrap();
    assert!(msg_seq > form_seq);

    // Verify all RO-pooled endpoints see the committed writes immediately.
    let (st, threads) = json_req(&app, "GET", "/api/threads", Some(&human_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(threads.as_array().unwrap().len(), 1);

    let (st, summary) = json_req(&app, "GET", &format!("/api/threads/{tid}"), Some(&human_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(summary["delivery"]["stage"], "picked_up");
    assert_eq!(summary["message_count"], 2);

    let (st, msgs) = json_req(&app, "GET", &format!("/api/threads/{tid}/messages"), Some(&human_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(msgs.as_array().unwrap().len(), 2);

    let (st, hits) = json_req(&app, "GET", "/api/search?q=deploying", Some(&human_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(hits.as_array().unwrap().len(), 1);

    let (st, lib) = json_req(&app, "GET", "/api/library", Some(&human_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(lib["counts"]["all"], 1);

    let (st, act) = json_req(&app, "GET", "/api/activity", Some(&human_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!act["items"].as_array().unwrap().is_empty());

    let (st, arts) = json_req(&app, "GET", "/api/artifacts", Some(&human_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(arts["artifacts"].as_array().unwrap().len(), 1);

    let (st, one_art) = json_req(&app, "GET", &format!("/api/artifacts/{aid}"), Some(&human_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(one_art["artifact"]["id"], aid);

    let (st, ans_list) = json_req(&app, "GET", &format!("/api/artifacts/{aid}/answers"), Some(&human_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ans_list["answers"].as_array().unwrap().len(), 1);

    let (st, revs) = json_req(&app, "GET", &format!("/api/artifacts/{aid}/revisions"), Some(&human_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(revs["revisions"].as_array().unwrap().len(), 1);

    let (st, cmts) = json_req(&app, "GET", &format!("/api/artifacts/{aid}/comments"), Some(&human_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(cmts["comments"].is_array());

    // Offloaded sweep_ephemeral_handles completes cleanly.
    let _pruned = state.sweep_ephemeral_handles(9_999_999_999).await;
}
