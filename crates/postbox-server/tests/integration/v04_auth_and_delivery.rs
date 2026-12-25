use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use postbox_core::Config;
use postbox_server::{router, AppState};
use postbox_store::{pbkdf2_hmac_sha256, Store};
use serde_json::{json, Value};
use tower::ServiceExt;

async fn raw_request(
    app: &axum::Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, axum::http::HeaderMap, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    for (k, v) in extra_headers {
        builder = builder.header(*k, *v);
    }
    let mut req = if let Some(b) = body {
        builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(b.to_string()))
            .unwrap()
    } else {
        builder.body(Body::empty()).unwrap()
    };
    // Simulate a local reverse proxy peer so X-Forwarded-* header tests exercise trusted loopback proxy logic.
    req.extensions_mut().insert(axum::extract::ConnectInfo(
        std::net::SocketAddr::from(([127, 0, 0, 1], 12345)),
    ));
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let parsed = serde_json::from_slice::<Value>(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()));
    (status, headers, parsed)
}

async fn json_request(
    app: &axum::Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    peer_header: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let extras: Vec<(&str, &str)> = peer_header
        .map(|p| vec![("x-postbox-peer", p)])
        .unwrap_or_default();
    let (st, _, val) = raw_request(app, method, uri, token, &extras, body).await;
    (st, val)
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[tokio::test]
async fn pbkdf2_vectors_wrong_password_401_and_bruteforce_429_rate_limit() {
    // Official RFC 6070 / NIST PBKDF2-HMAC-SHA256 test vectors.
    let dk_1 = pbkdf2_hmac_sha256(b"password", b"salt", 1, 32);
    assert_eq!(
        to_hex(&dk_1),
        "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
    );
    let dk_4096 = pbkdf2_hmac_sha256(b"password", b"salt", 4096, 32);
    assert_eq!(
        to_hex(&dk_4096),
        "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"
    );

    let store = Store::open_in_memory(Config::default()).unwrap();
    let app = router(AppState::new(store));

    // Five consecutive wrong password attempts return 401; the 6th returns 429 with Retry-After.
    for attempt in 1..=5 {
        let (st, _, body) = raw_request(
            &app,
            "POST",
            "/api/auth/login",
            None,
            &[("x-forwarded-for", "203.0.113.42")],
            Some(json!({ "password": format!("wrong-{attempt}") })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNAUTHORIZED,
            "attempt {attempt} should fail 401: {body}"
        );
    }

    let (st, hdrs, body) = raw_request(
        &app,
        "POST",
        "/api/auth/login",
        None,
        &[("x-forwarded-for", "203.0.113.42")],
        Some(json!({ "password": "postbox" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::TOO_MANY_REQUESTS,
        "6th attempt in 60s window must return 429: {body}"
    );
    let retry_after = hdrs
        .get(header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .expect("429 response must include numeric Retry-After header");
    assert!((1..=60).contains(&retry_after));

    // A separate client IP is not blocked by another client's failed attempts.
    let (st, _, ok_body) = raw_request(
        &app,
        "POST",
        "/api/auth/login",
        None,
        &[("x-forwarded-for", "198.51.100.7")],
        Some(json!({ "password": "postbox", "label": "ipad-safari" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "clean client login failed: {ok_body}");
    assert_eq!(ok_body["principal_id"], "owner");
    assert_eq!(ok_body["via"], "human");
    assert_eq!(ok_body["is_default_password"], true);
    assert!(ok_body["token"].as_str().unwrap().starts_with("pbx_"));
}

#[tokio::test]
async fn default_password_change_persists_across_sqlite_reopen_and_rejects_agents() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("v04-auth.db");

    let (human_token, agent_token, updated_at) = {
        let mut store = Store::open(&db_path, Config::default()).unwrap();
        let (_, agent_tok) = store
            .issue_scoped_token("agent", "worker-1", "worker", 100)
            .unwrap();
        let app = router(AppState::new(store));

        // Login with default password `"postbox"` (public endpoint, no bearer token).
        let (st, login_resp) = json_request(
            &app,
            "POST",
            "/api/auth/login",
            None,
            None,
            Some(json!({ "password": "postbox" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "default login failed: {login_resp}");
        let h_tok = login_resp["token"].as_str().unwrap().to_string();
        assert_eq!(login_resp["principal_id"], "owner");
        assert_eq!(login_resp["via"], "human");
        assert_eq!(login_resp["is_default_password"], true);

        // Unauthenticated status/password change returns 401; agent token returns 403.
        let (st, _) = json_request(&app, "GET", "/api/auth/password/status", None, None, None).await;
        assert_eq!(st, StatusCode::UNAUTHORIZED);

        let (st, _) = json_request(
            &app,
            "GET",
            "/api/auth/password/status",
            Some(&agent_tok),
            None,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);

        let (st, _) = json_request(
            &app,
            "POST",
            "/api/auth/password",
            Some(&agent_tok),
            None,
            Some(json!({
                "current_password": "postbox",
                "new_password": "agent-hack-attempt"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);

        // Human checks status before rotation.
        let (st, status_before) = json_request(
            &app,
            "GET",
            "/api/auth/password/status",
            Some(&h_tok),
            None,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(status_before["is_default_password"], true);
        assert!(status_before["updated_at"].is_null());

        // Wrong current password returns 401.
        let (st, _) = json_request(
            &app,
            "POST",
            "/api/auth/password",
            Some(&h_tok),
            None,
            Some(json!({
                "current_password": "wrong-password",
                "new_password": "new-strong-password"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::UNAUTHORIZED);

        // New password shorter than 6 bytes returns 400.
        let (st, _) = json_request(
            &app,
            "POST",
            "/api/auth/password",
            Some(&h_tok),
            None,
            Some(json!({
                "current_password": "postbox",
                "new_password": "12345"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST);

        // New password longer than 256 bytes returns 400.
        let (st, _) = json_request(
            &app,
            "POST",
            "/api/auth/password",
            Some(&h_tok),
            None,
            Some(json!({
                "current_password": "postbox",
                "new_password": "a".repeat(257)
            })),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST);

        // Rotate password cleanly.
        let (st, changed) = json_request(
            &app,
            "POST",
            "/api/auth/password",
            Some(&h_tok),
            None,
            Some(json!({
                "current_password": "postbox",
                "new_password": "changed-pass-1"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "password change failed: {changed}");
        assert_eq!(changed["ok"], true);
        assert_eq!(changed["is_default_password"], false);
        let ts = changed["updated_at"].as_u64().expect("updated_at u64");
        assert!(ts > 0);

        // Old password immediately fails 401.
        let (st, _) = json_request(
            &app,
            "POST",
            "/api/auth/login",
            None,
            None,
            Some(json!({ "password": "postbox" })),
        )
        .await;
        assert_eq!(st, StatusCode::UNAUTHORIZED);

        (h_tok, agent_tok, ts)
    };

    // Simulate full daemon restart: reopen SQLite Store on disk.
    let reopened = Store::open(&db_path, Config::default()).unwrap();
    let app2 = router(AppState::new(reopened));

    // Old default password still rejected after restart.
    let (st, _) = json_request(
        &app2,
        "POST",
        "/api/auth/login",
        None,
        None,
        Some(json!({ "password": "postbox" })),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // New password succeeds after restart and reports is_default_password = false.
    let (st, login2) = json_request(
        &app2,
        "POST",
        "/api/auth/login",
        None,
        None,
        Some(json!({ "password": "changed-pass-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "login after reopen failed: {login2}");
    assert_eq!(login2["is_default_password"], false);
    assert_eq!(login2["via"], "human");

    // Status reflects persisted updated_at, and agent token is still forbidden.
    let (st, status_after) = json_request(
        &app2,
        "GET",
        "/api/auth/password/status",
        Some(&human_token),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(status_after["is_default_password"], false);
    assert_eq!(status_after["updated_at"], updated_at);

    let (st, _) = json_request(
        &app2,
        "GET",
        "/api/auth/password/status",
        Some(&agent_token),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn form_submit_auto_advances_inbox_and_tracks_delivery_monotonically() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "owner-web", 1000)
        .unwrap();
    let (agent_meta, agent_tok) = store
        .issue_scoped_token("agent", "agent-deploy", "deploy-bot", 1001)
        .unwrap();
    let agent_handle = agent_meta.handle.expect("agent must have server handle");

    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // 1. Agent creates a thread, claims it, and asks human (`inbox` + `approval.pending = true`).
    let (st, created) = json_request(
        &app,
        "POST",
        "/api/threads",
        Some(&agent_tok),
        None,
        Some(json!({
            "slug": "prod-release-gate",
            "title": "Approve v0.4 release"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = created["id"].as_str().unwrap().to_string();

    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&agent_tok),
        None,
        Some(json!({ "action": "claim" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, asked) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&agent_tok),
        None,
        Some(json!({ "action": "ask_human" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(asked["next"]["state"]["phase"], "inbox");
    assert_eq!(asked["next"]["approval"]["pending"], true);

    // 2. Agent publishes a form artifact linked to `tid`. Delivery starts at `waiting_human`.
    let (st, published) = json_request(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "slug": "release-form",
            "title": "Release checklist",
            "kind": "form",
            "thread_id": tid,
            "payload": {
                "fields": [
                    { "type": "confirm", "id": "ship", "label": "Ship now?", "required": true },
                    { "type": "choice", "id": "ring", "label": "Rollout ring", "required": true, "options": ["canary", "prod"] },
                    { "type": "text", "id": "note", "label": "Notes", "required": false }
                ]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "form publish failed: {published}");
    let form_id = published["artifact"]["id"].as_str().unwrap().to_string();
    let pre_seq = published["event_seq"].as_u64().unwrap();

    // Thread list & timeline show delivery stage `waiting_human`.
    let (st, inbox_list) = json_request(
        &app,
        "GET",
        "/api/threads?phase=inbox",
        Some(&human_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let item = inbox_list
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == tid)
        .expect("thread must be in inbox");
    assert_eq!(item["delivery"]["stage"], "waiting_human");
    assert_eq!(item["delivery"]["artifact_id"], form_id);

    // Agent reading/posting while still `waiting_human` MUST NOT mark delivery as `picked_up`.
    let (st, read_before) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/read"),
        Some(&agent_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let pre_submit_seq = read_before["event_seq"].as_u64().unwrap().max(pre_seq);
    let (st, tl_before) = json_request(
        &app,
        "GET",
        &format!("/api/threads/{tid}/timeline"),
        Some(&human_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tl_before["delivery"]["stage"], "waiting_human");

    // 3. Human submits the form in one tap:
    //    - clears `approval.pending`, moves thread out of `inbox` (`waiting_agent`)
    //    - appends a readable `form_answer` message
    //    - sets `delivery.stage == "sent"`
    let (st, submitted) = json_request(
        &app,
        "POST",
        &format!("/api/artifacts/{form_id}/answers"),
        Some(&human_tok),
        None,
        Some(json!({
            "server_rev": 0,
            // Explicit consent needs the revision the human saw.
            "artifact_rev": 1,
            "answers": {
                "ship": true,
                "ring": "canary",
                "note": "watch latency"
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "form submit failed: {submitted}");
    assert_eq!(submitted["delivery"]["stage"], "sent");
    assert_eq!(submitted["delivery"]["artifact_id"], form_id);

    // Thread is no longer in `inbox`!
    let (st, inbox_after) = json_request(
        &app,
        "GET",
        "/api/threads?phase=inbox",
        Some(&human_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !inbox_after.as_array().unwrap().iter().any(|t| t["id"] == tid),
        "thread must leave inbox after human submits linked form"
    );

    // Explicit confirm=true on the current bound form: `waiting_agent`, `approval.pending == false`,
    // `approved_by == "human"`.
    let (st, all_threads) = json_request(
        &app,
        "GET",
        "/api/threads",
        Some(&human_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let updated_thread = all_threads
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == tid)
        .expect("thread must exist");
    assert_eq!(updated_thread["record"]["state"]["phase"], "waiting_agent");
    assert_eq!(updated_thread["record"]["approval"]["pending"], false);
    assert_eq!(updated_thread["record"]["approval"]["approved_by"], "human");
    assert_eq!(updated_thread["delivery"]["stage"], "sent");

    // Forum timeline has a clean `form_answer` message summarizing the answers.
    let (st, tl_sent) = json_request(
        &app,
        "GET",
        &format!("/api/threads/{tid}/timeline"),
        Some(&human_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tl_sent["delivery"]["stage"], "sent");
    let form_msg = tl_sent["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["kind"] == "form_answer")
        .expect("timeline must contain a form_answer summary message");
    assert_eq!(form_msg["via"], "human");
    let body_text = form_msg["body"].as_str().unwrap();
    assert!(body_text.contains("Ship now?: true"), "body: {body_text}");
    assert!(body_text.contains("Rollout ring: canary"), "body: {body_text}");
    assert!(body_text.contains("Notes: watch latency"), "body: {body_text}");

    // 4. Agent calls `/api/wait?thread_id={tid}&since={pre_submit_seq}` -> receives FormAnswered and advances delivery to `delivered` with agent handle.
    let (st, waited) = json_request(
        &app,
        "GET",
        &format!("/api/wait?thread_id={tid}&since={pre_submit_seq}&timeout_ms=2000"),
        Some(&agent_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "wait failed: {waited}");
    assert_eq!(waited["matched"], true);
    assert_eq!(waited["event"]["kind"], "form_answered");

    let (st, tl_delivered) = json_request(
        &app,
        "GET",
        &format!("/api/threads/{tid}/timeline"),
        Some(&human_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tl_delivered["delivery"]["stage"], "delivered");
    assert_eq!(
        tl_delivered["delivery"]["delivered_to_handle"],
        agent_handle
    );

    // 5. Agent calls `mark_read` -> automatically advances delivery to `picked_up` with agent handle.
    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/read"),
        Some(&agent_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, tl_picked) = json_request(
        &app,
        "GET",
        &format!("/api/threads/{tid}/timeline"),
        Some(&human_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tl_picked["delivery"]["stage"], "picked_up");
    assert_eq!(tl_picked["delivery"]["delivered_to_handle"], agent_handle);
    assert_eq!(tl_picked["delivery"]["picked_up_by_handle"], agent_handle);

    // 6. Monotonic check: attempting to ack back to `delivered` NEVER regresses `picked_up`.
    let (st, ack_res) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/delivery/ack"),
        Some(&agent_tok),
        None,
        Some(json!({ "stage": "delivered" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "monotonic ack failed: {ack_res}");
    assert_eq!(ack_res["ok"], true);
    assert_eq!(ack_res["delivery"]["stage"], "picked_up");
    assert_eq!(ack_res["delivery"]["picked_up_by_handle"], agent_handle);

    // Human without X-Postbox-Peer is forbidden from calling `/delivery/ack`.
    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/delivery/ack"),
        Some(&human_tok),
        None,
        Some(json!({ "stage": "picked_up" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn agent_post_message_and_claim_and_explicit_ack_advance_delivery() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "owner-web", 1000)
        .unwrap();
    let (agent_meta, agent_tok) = store
        .issue_scoped_token("agent", "agent-worker", "worker", 1001)
        .unwrap();
    let agent_handle = agent_meta.handle.unwrap();

    let app = router(AppState::new(store));

    // Helper closure-style flow 1: agent `post_message` advances `sent` -> `picked_up`.
    let (st, t1) = json_request(
        &app,
        "POST",
        "/api/threads",
        Some(&agent_tok),
        None,
        Some(json!({ "slug": "msg-pickup", "title": "Message pickup", "initial_phase": "inbox" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid1 = t1["id"].as_str().unwrap().to_string();

    let (st, f1) = json_request(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "slug": "form-1",
            "title": "Quick decision",
            "kind": "form",
            "thread_id": tid1,
            "payload": { "fields": [{ "type": "confirm", "id": "ok", "label": "Proceed?", "required": true }] }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let fid1 = f1["artifact"]["id"].as_str().unwrap().to_string();

    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/artifacts/{fid1}/answers"),
        Some(&human_tok),
        None,
        Some(json!({ "server_rev": 0, "answers": { "ok": true } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Agent posts a message -> jumps `sent` -> `picked_up`.
    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid1}/messages"),
        Some(&agent_tok),
        None,
        Some(json!({ "kind": "comment", "body": "Got it, rolling out now." })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, tl1) = json_request(
        &app,
        "GET",
        &format!("/api/threads/{tid1}/timeline"),
        Some(&human_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tl1["delivery"]["stage"], "picked_up");
    assert_eq!(tl1["delivery"]["picked_up_by_handle"], agent_handle);

    // Flow 2: agent `claim` advances `sent` -> `picked_up`, and human with `X-Postbox-Peer` can ack `delivered`.
    let (st, t2) = json_request(
        &app,
        "POST",
        "/api/threads",
        Some(&agent_tok),
        None,
        Some(json!({ "slug": "claim-pickup", "title": "Claim pickup", "initial_phase": "inbox" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid2 = t2["id"].as_str().unwrap().to_string();

    let (st, f2) = json_request(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "slug": "form-2",
            "title": "Claim gate",
            "kind": "form",
            "thread_id": tid2,
            "payload": { "fields": [{ "type": "confirm", "id": "ok", "label": "Claim?", "required": true }] }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let fid2 = f2["artifact"]["id"].as_str().unwrap().to_string();

    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/artifacts/{fid2}/answers"),
        Some(&human_tok),
        None,
        Some(json!({ "server_rev": 0, "answers": { "ok": true } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Authenticated principal with X-Postbox-Peer acknowledges `delivered`.
    let (st, ack_del) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid2}/delivery/ack"),
        Some(&human_tok),
        Some("peer-runner@host"),
        Some(json!({ "stage": "delivered" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "peer ack failed: {ack_del}");
    assert_eq!(ack_del["delivery"]["stage"], "delivered");
    assert!(ack_del["delivery"]["delivered_to_handle"].is_string());

    // Agent claims the thread -> advances `delivered` -> `picked_up`.
    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid2}/command"),
        Some(&agent_tok),
        None,
        Some(json!({ "action": "claim" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, tl2) = json_request(
        &app,
        "GET",
        &format!("/api/threads/{tid2}/timeline"),
        Some(&human_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tl2["delivery"]["stage"], "picked_up");
    assert_eq!(tl2["delivery"]["picked_up_by_handle"], agent_handle);
}

#[tokio::test]
async fn security_regressions_xff_spoof_concurrent_burst_token_revocation_and_ack_forgery() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "agent-1", "agent-1", 1000)
        .unwrap();
    let (_, read_tok) = store
        .issue_scoped_token("read", "reader-1", "reader-1", 1001)
        .unwrap();
    let (_, keep_tok) = store
        .issue_scoped_token("keep", "keeper-1", "keeper-1", 1002)
        .unwrap();

    store.set_password("initial-pass-01", 999).unwrap();
    let app = router(AppState::new(store));

    // H2: Authenticated sessions (e.g. agent tokens) cannot call `/api/auth/login`.
    let (st, _) = json_request(
        &app,
        "POST",
        "/api/auth/login",
        Some(&agent_tok),
        None,
        Some(json!({ "password": "initial-pass-01" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // H1: Rotating leftmost X-Forwarded-For or rotating X-Real-IP cannot bypass rate limit
    // when rightmost proxy-appended X-Forwarded-For hop is constant.
    for i in 1..=5 {
        let spoof_xff = format!("198.51.100.{i}, 203.0.113.99");
        let spoof_real = format!("198.51.100.{}", 100 + i);
        let (st, _, _) = raw_request(
            &app,
            "POST",
            "/api/auth/login",
            None,
            &[("x-forwarded-for", &spoof_xff), ("x-real-ip", &spoof_real)],
            Some(json!({ "password": "wrong-password" })),
        )
        .await;
        assert_eq!(st, StatusCode::UNAUTHORIZED);
    }
    let (st, _, _) = raw_request(
        &app,
        "POST",
        "/api/auth/login",
        None,
        &[
            ("x-forwarded-for", "198.51.100.250, 203.0.113.99"),
            ("x-real-ip", "198.51.100.251"),
        ],
        Some(json!({ "password": "postbox" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::TOO_MANY_REQUESTS,
        "rightmost XFF hop must override spoofed X-Real-IP and enforce 429"
    );

    // H1: Pre-PBKDF2 slot reservation blocks concurrent burst past MAX_LOGIN_FAILURES.
    {
        let limiter = postbox_server::password_auth::LoginRateLimiter::new();
        let mut guards = Vec::new();
        for _ in 0..postbox_server::password_auth::MAX_LOGIN_FAILURES {
            guards.push(limiter.reserve_attempt("203.0.113.55", 5000).unwrap());
        }
        assert!(
            limiter.reserve_attempt("203.0.113.55", 5000).is_err(),
            "6th concurrent in-flight attempt must be rejected before PBKDF2"
        );
        drop(guards);
        assert!(
            limiter.reserve_attempt("203.0.113.55", 5000).is_ok(),
            "dropping guards must release in-flight slots"
        );
    }

    // H2: Two browser logins -> changing password revokes the other human session, keeps caller & agent active.
    let (st, _, login_a) = raw_request(
        &app,
        "POST",
        "/api/auth/login",
        None,
        &[("x-forwarded-for", "203.0.113.10")],
        Some(json!({ "password": "initial-pass-01", "label": "attacker-tab" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let human_a = login_a["token"].as_str().unwrap().to_string();

    let (st, _, login_b) = raw_request(
        &app,
        "POST",
        "/api/auth/login",
        None,
        &[("x-forwarded-for", "203.0.113.11")],
        Some(json!({ "password": "initial-pass-01", "label": "owner-ipad" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let human_b = login_b["token"].as_str().unwrap().to_string();

    let (st, rotated) = json_request(
        &app,
        "POST",
        "/api/auth/password",
        Some(&human_b),
        None,
        Some(json!({
            "current_password": "initial-pass-01",
            "new_password": "fresh-pass-99"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "password rotation failed: {rotated}");
    assert_eq!(rotated["revoked_sessions"], 1);

    // Old human_a token is now revoked (401); human_b and agent_tok remain valid.
    let (st, _) = json_request(&app, "GET", "/api/auth/password/status", Some(&human_a), None, None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    let (st, _) = json_request(&app, "GET", "/api/auth/password/status", Some(&human_b), None, None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = json_request(&app, "GET", "/api/threads", Some(&agent_tok), None, None).await;
    assert_eq!(st, StatusCode::OK);

    // H3: Agent cannot forge delivery on a non-form thread or unanswered form.
    let (st, plain_t) = json_request(
        &app,
        "POST",
        "/api/threads",
        Some(&agent_tok),
        None,
        Some(json!({ "slug": "no-form-thread", "title": "Plain thread" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let plain_tid = plain_t["id"].as_str().unwrap().to_string();

    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{plain_tid}/delivery/ack"),
        Some(&agent_tok),
        None,
        Some(json!({ "stage": "picked_up", "artifact_id": "forged-art-id" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "forged delivery ack must be rejected");

    // M7 + M5 + M8: Confirm=false does NOT approve; read/keep tokens on /api/wait do NOT advance delivery;
    // second form on the same thread resets delivery cleanly.
    let (st, t_multi) = json_request(
        &app,
        "POST",
        "/api/threads",
        Some(&agent_tok),
        None,
        Some(json!({ "slug": "multi-form-gate", "title": "Multi-form gate" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = t_multi["id"].as_str().unwrap().to_string();

    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&agent_tok),
        None,
        Some(json!({ "action": "claim" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&agent_tok),
        None,
        Some(json!({ "action": "ask_human" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, form1) = json_request(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "slug": "gate-form-1",
            "title": "Confirm gate 1",
            "kind": "form",
            "thread_id": tid,
            "payload": {
                "fields": [
                    { "type": "confirm", "id": "approve_ship", "label": "Approve deploy?", "required": false }
                ]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let form1_id = form1["artifact"]["id"].as_str().unwrap().to_string();
    let seq_before = form1["event_seq"].as_u64().unwrap();

    // Unanswered form cannot be acked.
    let (st, _) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/delivery/ack"),
        Some(&agent_tok),
        None,
        Some(json!({ "stage": "delivered" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // M7: Human submits confirm = false -> must NOT stamp approval.approved_by = "human".
    let (st, ans1) = json_request(
        &app,
        "POST",
        &format!("/api/artifacts/{form1_id}/answers"),
        Some(&human_b),
        None,
        Some(json!({ "server_rev": 0, "answers": { "approve_ship": false } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "confirm=false submit failed: {ans1}");
    assert_eq!(ans1["delivery"]["stage"], "sent");

    let (st, threads_after_reject) =
        json_request(&app, "GET", "/api/threads", Some(&human_b), None, None).await;
    assert_eq!(st, StatusCode::OK);
    let thr = threads_after_reject
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == tid)
        .unwrap();
    assert!(
        thr["record"]["approval"]["approved_by"].is_null(),
        "confirm=false must not approve thread: {thr}"
    );

    // M5: `read` and `keep` tokens waiting on `/api/wait` must NOT advance delivery to `delivered`.
    for tok in [&read_tok, &keep_tok] {
        let (st, w) = json_request(
            &app,
            "GET",
            &format!("/api/wait?thread_id={tid}&since={seq_before}&timeout_ms=1000"),
            Some(tok),
            None,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "read/keep wait failed: {w}");
    }
    let (st, tl_still_sent) = json_request(
        &app,
        "GET",
        &format!("/api/threads/{tid}/timeline"),
        Some(&human_b),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        tl_still_sent["delivery"]["stage"], "sent",
        "read/keep tokens must not mutate delivery stage"
    );

    // Agent marks form1 picked_up.
    let (st, ack1) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/delivery/ack"),
        Some(&agent_tok),
        None,
        Some(json!({ "stage": "picked_up", "artifact_id": form1_id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ack1["delivery"]["stage"], "picked_up");

    // M8: Publishing a second form on the same thread resets delivery to `waiting_human` for form2!
    let (st, form2) = json_request(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "slug": "gate-form-2",
            "title": "Confirm gate 2",
            "kind": "form",
            "thread_id": tid,
            "payload": {
                "fields": [
                    { "type": "confirm", "id": "approve_ship", "label": "Approve revised plan?", "required": true }
                ]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let form2_id = form2["artifact"]["id"].as_str().unwrap().to_string();
    assert_ne!(form1_id, form2_id);

    let (st, tl_form2) = json_request(
        &app,
        "GET",
        &format!("/api/threads/{tid}/timeline"),
        Some(&human_b),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tl_form2["delivery"]["artifact_id"], form2_id);
    assert_eq!(tl_form2["delivery"]["stage"], "waiting_human");
}
