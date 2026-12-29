//! Wave 9B security hardening TDD tests covering:
//! - PB-BV02 [Critical]: hardcoded fallback `"postbox"` password removal in Hub/bootstrapped mode
//! - PB-B01  [High]:     `POST /api/federation/forward` authorization & relay binding
//! - PB-B02  [High]:     `check_target_access`, event stream peer isolation, and `All` delivery guard
//! - PB-BV01 [High]:     `GET /api/activity` principal isolation and `Read`/`Keep` redaction

use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use postbox_core::{Config, Principal};
use postbox_server::{router, AppState, ServerMode};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

async fn req_json(
    app: &axum::Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    req_json_with(app, method, uri, token, &[], body).await
}

async fn req_json_with(
    app: &axum::Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut b = Request::builder().method(method).uri(uri);
    if let Some(t) = token {
        b = b.header("authorization", format!("Bearer {t}"));
    }
    for (name, value) in headers {
        b = b.header(*name, *value);
    }
    let req = match body {
        Some(v) => b
            .header("content-type", "application/json")
            .body(Body::from(v.to_string()))
            .unwrap(),
        None => b.body(Body::empty()).unwrap(),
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
async fn pb_bv02_no_mode_accepts_a_hardcoded_default_password() {
    // 1. Fresh ServerMode::Hub store without POSTBOX_ADMIN_PASSWORD or stored hash MUST fail closed.
    let hub_store = Store::open_in_memory(Config::default()).unwrap();
    let hub_app = router(AppState::new_with_config(hub_store, ServerMode::Hub, None));
    let (st, body) = req_json(
        &hub_app,
        "POST",
        "/api/auth/login",
        None,
        Some(json!({ "password": "postbox" })),
    )
    .await;
    assert!(
        st == StatusCode::FORBIDDEN || st == StatusCode::SERVICE_UNAVAILABLE,
        "PB-BV02: Hub mode without configured password must fail closed (403/503), got {st}: {body}"
    );

    // 2. ServerMode::Local MUST reject "postbox" too, on a fresh store and on a bootstrapped one.
    for bootstrapped in [false, true] {
        let mut local_store = Store::open_in_memory(Config::default()).unwrap();
        if bootstrapped {
            local_store
                .bootstrap_human_token("owner", "cli-bootstrap", false, 100)
                .unwrap();
        }
        let local_app = router(AppState::new_with_config(
            local_store,
            ServerMode::Local,
            None,
        ));
        let (st, body) = req_json(
            &local_app,
            "POST",
            "/api/auth/login",
            None,
            Some(json!({ "password": "postbox" })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::SERVICE_UNAVAILABLE,
            "PB-BV02: Local mode without a password must fail closed (bootstrapped={bootstrapped}): {body}"
        );
    }

    // 3. ServerMode::Hub WITH an explicit stored password hash works cleanly and rejects "postbox".
    let mut configured_store = Store::open_in_memory(Config::default()).unwrap();
    configured_store
        .set_password("strong-hub-secret-99", 1000)
        .unwrap();
    let configured_app = router(AppState::new_with_config(
        configured_store,
        ServerMode::Hub,
        None,
    ));
    let (st_bad, _) = req_json(
        &configured_app,
        "POST",
        "/api/auth/login",
        None,
        Some(json!({ "password": "postbox" })),
    )
    .await;
    assert_eq!(st_bad, StatusCode::UNAUTHORIZED);

    let (st_ok, ok_body) = req_json(
        &configured_app,
        "POST",
        "/api/auth/login",
        None,
        Some(json!({ "password": "strong-hub-secret-99" })),
    )
    .await;
    assert_eq!(st_ok, StatusCode::OK, "configured hub login failed: {ok_body}");
    assert_eq!(ok_body["via"], "human");
    assert_eq!(ok_body["is_default_password"], false);
}

#[tokio::test]
async fn pb_b01_federation_forward_blocks_agent_spoofing_and_allows_bound_relay() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent1 = store
        .issue_token(&Principal::Agent { id: "worker-1".into() }, "w1", 1)
        .unwrap();
    let agent2 = store
        .issue_token(&Principal::Agent { id: "worker-2".into() }, "w2", 1)
        .unwrap();
    let bob = store
        .issue_token(&Principal::Agent { id: "bob".into() }, "bob", 1)
        .unwrap();
    let (_, relay_m9) = store
        .issue_scoped_token("relay", "m9", "relay-m9", 1)
        .unwrap();

    // Start a dummy local remote hub to receive outbound ask from worker-1 -> far@m9.
    let remote = axum::Router::new().fallback(|| async { (StatusCode::OK, "{}") });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let remote_task = tokio::spawn(async move {
        let _ = axum::serve(listener, remote).await;
    });

    let state = AppState::new(store);
    state.federation.set_allow_local_federation(true);
    let app = router(Arc::clone(&state));

    for (tok, body) in [
        (&agent1, json!({ "peer": "worker-1@m1" })),
        (&bob, json!({ "peer": "bob@m1" })),
        (
            &human,
            json!({ "peer": "far@m9", "endpoint": endpoint, "bearer_token": "pbx_remote" }),
        ),
    ] {
        let (st, v) = req_json(&app, "POST", "/api/peers/register", Some(tok), Some(body)).await;
        assert_eq!(st, StatusCode::OK, "{v}");
    }

    // worker-1@m1 sends an ask to remote peer far@m9.
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/ask",
        Some(&agent1),
        Some(json!({
            "from": "worker-1@m1",
            "to": "far@m9",
            "text": "deploy status?",
            "correlation_id": "remote-ask-1",
            "wait": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::ACCEPTED, "{v}");

    // Ordinary TokenScope::Agent (agent2) MUST be rejected with 403 on ALL /api/federation/forward envelopes.
    for (case, payload) in [
        (
            "agent spoofing registered remote peer send",
            json!({"kind":"peer_send","correlation_id":"s1","from":"far@m9","to":"bob@m1","text":"spoof"}),
        ),
        (
            "agent spoofing arbitrary sender send",
            json!({"kind":"peer_send","correlation_id":"s2","from":"owner","to":"bob@m1","text":"spoof"}),
        ),
        (
            "agent spoofing remote peer ask",
            json!({"kind":"peer_ask","correlation_id":"a1","from":"far@m9","to":"bob@m1","text":"spoof"}),
        ),
        (
            "agent forging remote ask reply",
            json!({"kind":"peer_reply","correlation_id":"remote-ask-1","from":"far","text":"forged-ok"}),
        ),
        (
            "agent spoofing thread handoff",
            json!({"kind":"thread_handoff","source_machine":"m9","slug":"spoof-h","title":"Spoof","body":"hi"}),
        ),
    ] {
        let (st, v) = req_json(&app, "POST", "/api/federation/forward", Some(&agent2), Some(payload)).await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "PB-B01 ({case}): ordinary agent must get 403, got {st}: {v}"
        );
    }

    // Relay token bound to `m9` cannot access non-forward endpoints.
    let (st, _) = req_json(&app, "GET", "/api/threads", Some(&relay_m9), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = req_json(&app, "GET", "/api/activity", Some(&relay_m9), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Relay token bound to `m9` cannot spoof local peers, arbitrary strings, or other machines.
    for (case, payload) in [
        (
            "relay spoofing local peer",
            json!({"kind":"peer_send","correlation_id":"r-s1","from":"bob@m1","to":"worker-1@m1","text":"spoof"}),
        ),
        (
            "relay spoofing unregistered sender",
            json!({"kind":"peer_send","correlation_id":"r-s2","from":"owner","to":"worker-1@m1","text":"spoof"}),
        ),
        (
            "relay spoofing another remote machine",
            json!({"kind":"peer_send","correlation_id":"r-s3","from":"other@m8","to":"worker-1@m1","text":"spoof"}),
        ),
        (
            "relay spoofing wrong source_machine handoff",
            json!({"kind":"thread_handoff","source_machine":"m8","slug":"wrong-m","title":"Bad","body":"hi"}),
        ),
    ] {
        let (st, v) = req_json(&app, "POST", "/api/federation/forward", Some(&relay_m9), Some(payload)).await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "PB-B01 ({case}): relay must get 403, got {st}: {v}"
        );
    }

    // Authorized relay bound to `m9` CAN forward from registered `far@m9`, answer `remote-ask-1`, and handoff from `m9`.
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/federation/forward",
        Some(&relay_m9),
        Some(json!({"kind":"peer_send","correlation_id":"r-ok1","from":"far@m9","to":"bob@m1","text":"legit"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "legit relay send failed: {v}");

    let (st, v) = req_json(
        &app,
        "POST",
        "/api/federation/forward",
        Some(&relay_m9),
        Some(json!({"kind":"peer_reply","correlation_id":"remote-ask-1","from":"far","text":"legit-reply"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "legit relay reply failed: {v}");

    let sent_at = postbox_server::now_secs().to_string();
    let (st, v) = req_json_with(
        &app,
        "POST",
        "/api/federation/forward",
        Some(&relay_m9),
        &[("x-postbox-timestamp", &sent_at), ("x-postbox-nonce", "legit-handoff-1")],
        Some(json!({"kind":"thread_handoff","source_machine":"m9","slug":"legit-h","title":"Legit","body":"ready"})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "legit relay handoff failed: {v}");

    remote_task.abort();
}

#[tokio::test]
async fn pb_b02_events_and_wait_isolate_peer_events_and_protect_delivery_state() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent1 = store
        .issue_token(&Principal::Agent { id: "worker-1".into() }, "w1", 1)
        .unwrap();
    let agent2 = store
        .issue_token(&Principal::Agent { id: "worker-2".into() }, "w2", 1)
        .unwrap();
    let bob = store
        .issue_token(&Principal::Agent { id: "bob".into() }, "bob", 1)
        .unwrap();
    let (_, read_tok) = store
        .issue_scoped_token("read", "reader-1", "viewer", 1)
        .unwrap();
    let (_, keep_tok) = store
        .issue_scoped_token("keep", "keeper-1", "keeper", 1)
        .unwrap();

    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    for (tok, peer) in [
        (&agent1, "worker-1@m1"),
        (&agent2, "worker-2@m1"),
        (&bob, "bob@m1"),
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

    // Generate private peer traffic: send, ask + reply, and ask_failed.
    let (st, _) = req_json(
        &app,
        "POST",
        "/api/peers/send",
        Some(&agent1),
        Some(json!({"from":"worker-1@m1","to":"bob@m1","text":"SECRET-PEER-MSG"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = req_json(
        &app,
        "POST",
        "/api/peers/ask",
        Some(&agent1),
        Some(json!({
            "from":"worker-1@m1",
            "to":"bob@m1",
            "text":"SECRET-ASK-TEXT",
            "correlation_id":"corr-secret-1",
            "wait":false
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
            "correlation_id":"corr-secret-1",
            "from":"bob@m1",
            "text":"SECRET-REPLY-TEXT"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Trigger an AskFailed (self-cycle for worker-1@m1).
    let (st, _) = req_json(
        &app,
        "POST",
        "/api/peers/ask",
        Some(&agent1),
        Some(json!({
            "from":"worker-1@m1",
            "to":"worker-1@m1",
            "text":"self",
            "correlation_id":"corr-fail-1",
            "wait":false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // 1. agent2, read, and keep MUST receive 403 on explicit ?peer=bob@m1 and ?ask_id=corr-secret-1.
    for (label, tok) in [("agent2", &agent2), ("read", &read_tok), ("keep", &keep_tok)] {
        for uri in [
            "/api/events/replay?peer=bob@m1&since=0",
            "/api/wait?peer=bob@m1&since=0&timeout_ms=20",
            "/api/events?peer=bob@m1&since=0",
            "/api/events/replay?ask_id=corr-secret-1&since=0",
            "/api/wait?ask_id=corr-secret-1&since=0&timeout_ms=20",
            "/api/events?ask_id=corr-secret-1&since=0",
            "/api/events/replay?ask_id=corr-fail-1&since=0",
        ] {
            let (st, v) = req_json(&app, "GET", uri, Some(tok), None).await;
            assert_eq!(
                st,
                StatusCode::FORBIDDEN,
                "PB-B02 ({label} on {uri}): expected 403, got {st}: {v}"
            );
        }
    }

    // 2. agent2, read, and keep calling SubscriptionTarget::All MUST see zero foreign peer events.
    for (label, tok) in [("agent2", &agent2), ("read", &read_tok), ("keep", &keep_tok)] {
        let (st, body) = req_json(&app, "GET", "/api/events/replay?since=0", Some(tok), None).await;
        assert_eq!(st, StatusCode::OK, "{label}: {body}");
        let events = body["events"].as_array().unwrap();
        for ev in events {
            let kind = ev["kind"].as_str().unwrap_or("");
            assert!(
                !matches!(kind, "peer_message" | "ask_replied" | "ask_failed"),
                "PB-B02 ({label}): leaked foreign peer event on All replay: {ev}"
            );
        }
        let (st_w, wbody) =
            req_json(&app, "GET", "/api/wait?since=0&timeout_ms=20", Some(tok), None).await;
        assert_eq!(
            st_w,
            StatusCode::REQUEST_TIMEOUT,
            "PB-B02 ({label}): wait(All) must not match foreign peer events: {wbody}"
        );
    }

    // 3. Owners (agent1, bob) and human still receive their authorized events cleanly.
    let (st, body) = req_json(
        &app,
        "GET",
        "/api/events/replay?ask_id=corr-secret-1&since=0",
        Some(&agent1),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{body}");
    assert_eq!(body["events"].as_array().unwrap().len(), 1);

    let (st, body) = req_json(
        &app,
        "GET",
        "/api/events/replay?peer=bob@m1&since=0",
        Some(&bob),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{body}");
    assert!(!body["events"].as_array().unwrap().is_empty());

    let (st, body) = req_json(&app, "GET", "/api/events/replay?since=0", Some(&human), None).await;
    assert_eq!(st, StatusCode::OK, "{body}");
    assert!(body["events"].as_array().unwrap().len() >= 4);

    // 4. SubscriptionTarget::All MUST NOT mutate form_deliveries from Sent to Delivered on GET.
    let (st, thread_res) = req_json(
        &app,
        "POST",
        "/api/threads",
        Some(&human),
        Some(json!({ "slug": "pb-b02-delivery", "title": "Delivery Guard" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = thread_res["id"].as_str().unwrap().to_string();

    let (st, art_res) = req_json(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent1),
        Some(json!({
            "slug": "pb-b02-form",
            "title": "Approve?",
            "kind": "form",
            "thread_id": tid,
            "payload": {
                "fields": [{ "type": "confirm", "id": "ok", "label": "Proceed?", "required": true }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{art_res}");
    let aid = art_res["artifact"]["id"].as_str().unwrap().to_string();

    let (st, _) = req_json(
        &app,
        "POST",
        &format!("/api/artifacts/{aid}/answers"),
        Some(&human),
        Some(json!({ "expected_rev": 0, "answers": { "ok": true } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Unrelated agent2 calls replay and wait with target=All.
    let (st, _) = req_json(&app, "GET", "/api/events/replay?since=0", Some(&agent2), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = req_json(
        &app,
        "GET",
        "/api/wait?since=0&timeout_ms=20&replies_only=true",
        Some(&agent2),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Delivery stage must STILL be `sent`!
    let (st, thread_view) = req_json(&app, "GET", &format!("/api/threads/{tid}"), Some(&human), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        thread_view["delivery"]["stage"], "sent",
        "PB-B02: GET with target=All must not mark delivery as delivered: {thread_view}"
    );

    // Explicit artifact_id target DOES advance delivery to `delivered`.
    let (st, _) = req_json(
        &app,
        "GET",
        &format!("/api/wait?artifact_id={aid}&since=0&timeout_ms=20"),
        Some(&agent1),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, thread_view2) = req_json(&app, "GET", &format!("/api/threads/{tid}"), Some(&human), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(thread_view2["delivery"]["stage"], "delivered");
}

#[tokio::test]
async fn pb_bv01_activity_isolates_peer_traffic_by_scope_and_owner() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent1 = store
        .issue_token(&Principal::Agent { id: "worker-1".into() }, "w1", 1)
        .unwrap();
    let agent2 = store
        .issue_token(&Principal::Agent { id: "worker-2".into() }, "w2", 1)
        .unwrap();
    let bob = store
        .issue_token(&Principal::Agent { id: "bob".into() }, "bob", 1)
        .unwrap();
    let (_, read_tok) = store
        .issue_scoped_token("read", "reader-1", "viewer", 1)
        .unwrap();
    let (_, keep_tok) = store
        .issue_scoped_token("keep", "keeper-1", "keeper", 1)
        .unwrap();

    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    for (tok, peer) in [
        (&agent1, "worker-1@m1"),
        (&agent2, "worker-2@m1"),
        (&bob, "bob@m1"),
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

    // Private peer exchange between worker-1@m1 and bob@m1.
    let (st, _) = req_json(
        &app,
        "POST",
        "/api/peers/send",
        Some(&agent1),
        Some(json!({"from":"worker-1@m1","to":"bob@m1","text":"TOP-SECRET-BODY-123"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = req_json(
        &app,
        "POST",
        "/api/peers/ask",
        Some(&agent1),
        Some(json!({
            "from":"worker-1@m1",
            "to":"bob@m1",
            "text":"SECRET-ASK-456",
            "correlation_id":"corr-priv-99",
            "wait":false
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
            "correlation_id":"corr-priv-99",
            "from":"bob@m1",
            "text":"SECRET-REPLY-789"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Human sees full activity feed.
    let (st, human_feed) = req_json(&app, "GET", "/api/activity", Some(&human), None).await;
    assert_eq!(st, StatusCode::OK);
    let human_str = human_feed.to_string();
    assert!(human_str.contains("TOP-SECRET-BODY-123"));
    assert!(human_str.contains("SECRET-REPLY-789"));
    assert!(human_str.contains("corr-priv-99"));

    // Participants (agent1 and bob) see their own peer traffic.
    for (label, tok) in [("agent1", &agent1), ("bob", &bob)] {
        let (st, feed) = req_json(&app, "GET", "/api/activity", Some(tok), None).await;
        assert_eq!(st, StatusCode::OK, "{label}: {feed}");
        let raw = feed.to_string();
        assert!(raw.contains("TOP-SECRET-BODY-123"), "{label} should see own message");
        assert!(raw.contains("corr-priv-99"), "{label} should see own correlation_id");
    }

    // Unrelated agent2, read, and keep MUST NOT see foreign private peer bodies or correlation_id.
    for (label, tok) in [("agent2", &agent2), ("read", &read_tok), ("keep", &keep_tok)] {
        for uri in ["/api/activity", "/api/activity?peer=bob@m1"] {
            let (st, feed) = req_json(&app, "GET", uri, Some(tok), None).await;
            assert_eq!(st, StatusCode::OK, "{label} on {uri}: {feed}");
            let raw = feed.to_string();
            for secret in [
                "TOP-SECRET-BODY-123",
                "SECRET-ASK-456",
                "SECRET-REPLY-789",
                "corr-priv-99",
            ] {
                assert!(
                    !raw.contains(secret),
                    "PB-BV01 ({label} on {uri}): leaked `{secret}` in /api/activity: {raw}"
                );
            }
        }
    }
}

#[tokio::test]
async fn pb_b03_federation_dns_fail_closed_and_pinned_connect() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let state = AppState::new(store);
    // allow_local_federation defaults to false.
    let app = router(Arc::clone(&state));

    // Unresolvable hostname MUST fail closed instead of silently succeeding on DNS error.
    let (st, v) = req_json(
        &app,
        "POST",
        "/api/peers/register",
        Some(&human),
        Some(json!({
            "peer": "ghost@remote",
            "endpoint": "http://nonexistent.invalid.postbox-test:7740",
            "bearer_token": "pbx_x"
        })),
    )
    .await;
    assert!(
        st == StatusCode::FORBIDDEN || st == StatusCode::BAD_REQUEST,
        "PB-B03: unresolvable federation endpoint must fail closed, got {st}: {v}"
    );

    // Verify pinned HTTP client connects to the pinned SocketAddr while keeping original Host header.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let pinned_addr = listener.local_addr().unwrap();
    let observed_host = Arc::new(std::sync::Mutex::new(String::new()));
    let observed_c = Arc::clone(&observed_host);
    let srv = tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            for line in req.lines() {
                if line.to_ascii_lowercase().starts_with("host:") {
                    *observed_c.lock().unwrap() = line.to_string();
                }
            }
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .await;
        }
    });
    let resp = postbox_server::federation::http_request_pinned(
        "GET",
        "http://rebind.example.test:7740/healthz",
        &[pinned_addr],
        None,
        &[],
        None,
        std::time::Duration::from_secs(2),
    )
    .await
    .unwrap();
    srv.await.unwrap();
    assert_eq!(resp.status, 200);
    assert_eq!(
        observed_host.lock().unwrap().to_ascii_lowercase(),
        "host: rebind.example.test:7740"
    );
}

#[tokio::test]
async fn pb_b04_event_tickets_are_single_use_and_purged_on_revocation_logout_and_password_rotation() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    store.set_password("ticket-test-pw", 100).unwrap();
    let (h1_meta, h1_tok) = store
        .issue_scoped_token("human", "owner", "tab-1", 100)
        .unwrap();
    let (_, h2_tok) = store
        .issue_scoped_token("human", "owner", "tab-2", 101)
        .unwrap();
    let (a1_meta, a1_tok) = store
        .issue_scoped_token("agent", "worker-1", "w1", 102)
        .unwrap();
    let (_, a2_tok) = store
        .issue_scoped_token("agent", "worker-2", "w2", 103)
        .unwrap();

    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(Arc::clone(&state));

    // 1. Ticket is single-use: first use succeeds (200), second use fails (401).
    let (st, t1) = req_json(&app, "POST", "/api/events/ticket", Some(&a1_tok), None).await;
    assert_eq!(st, StatusCode::OK, "{t1}");
    let ticket1 = t1["ticket"].as_str().unwrap().to_string();
    let (st_use1, _) = req_json(
        &app,
        "GET",
        &format!("/api/events/replay?since=0&ticket={ticket1}"),
        None,
        None,
    )
    .await;
    assert_eq!(st_use1, StatusCode::OK);
    let (st_use2, _) = req_json(
        &app,
        "GET",
        &format!("/api/events/replay?since=0&ticket={ticket1}"),
        None,
        None,
    )
    .await;
    assert_eq!(
        st_use2,
        StatusCode::UNAUTHORIZED,
        "PB-B04: event ticket must be single-use"
    );

    // 2. Revoking token a1 immediately purges a1's unused tickets without touching a2's ticket.
    let (st, t_a1) = req_json(&app, "POST", "/api/events/ticket", Some(&a1_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let ticket_a1 = t_a1["ticket"].as_str().unwrap().to_string();
    let (st, t_a2) = req_json(&app, "POST", "/api/events/ticket", Some(&a2_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let ticket_a2 = t_a2["ticket"].as_str().unwrap().to_string();

    let (st, _) = req_json(
        &app,
        "DELETE",
        &format!("/api/tokens/{}", a1_meta.id),
        Some(&h1_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = req_json(
        &app,
        "GET",
        &format!("/api/events/replay?since=0&ticket={ticket_a1}"),
        None,
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNAUTHORIZED,
        "PB-B04: revoked token's event ticket must be purged immediately"
    );
    let (st, _) = req_json(
        &app,
        "GET",
        &format!("/api/events/replay?since=0&ticket={ticket_a2}"),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "unrelated token's ticket must stay valid");

    // 3. Logout purges the logged-out token's unused tickets.
    let (st, t_a2_logout) = req_json(&app, "POST", "/api/events/ticket", Some(&a2_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let ticket_a2_logout = t_a2_logout["ticket"].as_str().unwrap().to_string();
    let (st, _) = req_json(&app, "POST", "/api/auth/logout", Some(&a2_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = req_json(
        &app,
        "GET",
        &format!("/api/events/replay?since=0&ticket={ticket_a2_logout}"),
        None,
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNAUTHORIZED,
        "PB-B04: logged-out token's event ticket must be purged"
    );

    // 4. Password rotation revokes h1 and purges h1's unused ticket while keeping h2's ticket valid.
    let _ = h1_meta;
    let (st, t_h1) = req_json(&app, "POST", "/api/events/ticket", Some(&h1_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let ticket_h1 = t_h1["ticket"].as_str().unwrap().to_string();
    let (st, t_h2) = req_json(&app, "POST", "/api/events/ticket", Some(&h2_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let ticket_h2 = t_h2["ticket"].as_str().unwrap().to_string();

    let (st, _) = req_json(
        &app,
        "POST",
        "/api/auth/password",
        Some(&h2_tok),
        Some(json!({
            "current_password": "ticket-test-pw",
            "new_password": "rotated-ticket-pw-2"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = req_json(
        &app,
        "GET",
        &format!("/api/events/replay?since=0&ticket={ticket_h1}"),
        None,
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNAUTHORIZED,
        "PB-B04: password rotation must purge revoked human session's event tickets"
    );
    let (st, _) = req_json(
        &app,
        "GET",
        &format!("/api/events/replay?since=0&ticket={ticket_h2}"),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
}

#[tokio::test]
async fn pb_b05_artifact_search_caps_query_maps_fts5_to_400_and_skips_private_for_public() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Create a private artifact only.
    let (st, _) = req_json(
        &app,
        "POST",
        "/api/artifacts",
        Some(&human),
        Some(json!({
            "title": "Private Notes",
            "kind": "markdown",
            "body": "secretzebra internal planning",
            "private": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    // 1. Overlong query (> 256 bytes) returns 400 Bad Request.
    let long_q = "a".repeat(300);
    let (st, v) = req_json(
        &app,
        "GET",
        &format!("/api/artifacts?q={long_q}"),
        Some(&human),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::BAD_REQUEST,
        "PB-B05: overlong q must return 400, got {st}: {v}"
    );

    // 2. Malformed FTS5 syntax returns 400 Bad Request (NEVER 500) for both public and auth callers.
    for bad_q in ["%22unterminated", "AND%20OR%20NOT", "foo%3Abar%3Abaz", "((("] {
        for tok in [None, Some(human.as_str())] {
            let (st, v) = req_json(
                &app,
                "GET",
                &format!("/api/artifacts?q={bad_q}"),
                tok,
                None,
            )
            .await;
            assert_eq!(
                st,
                StatusCode::BAD_REQUEST,
                "PB-B05: malformed FTS5 query `{bad_q}` must return 400, got {st}: {v}"
            );
        }
    }

    // 3. Unauthenticated search returns empty hits when only private artifacts exist.
    let (st, v) = req_json(&app, "GET", "/api/artifacts?q=secretzebra", None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["hits"], json!([]));

    // 4. Authenticated search still finds the private artifact.
    let (st, v) = req_json(
        &app,
        "GET",
        "/api/artifacts?q=secretzebra",
        Some(&human),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["hits"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn pb_b06_publish_scanner_blocks_all_five_evasions() {
    use postbox_artifacts::scanner::{FindingTier, PublishPolicy, PublishScanner, ScanDecision};

    let scanner = PublishScanner::new(&[]).unwrap();

    // Evasion 2: NUL byte in first 8 KiB of text-typed file must NOT downgrade to Binary.
    let nul_html = b"\x00<html><body>db_password = \"Sup3rS3cretValue99\" host 192.168.1.10</body></html>";
    let scan_nul = scanner.scan_file("index.html", nul_html);
    assert!(
        scan_nul
            .findings
            .iter()
            .any(|f| f.tier == FindingTier::Secret && f.rule == "secret-assignment"),
        "PB-B06(2): NUL byte in text-typed file must not bypass secret-assignment: {:?}",
        scan_nul.findings
    );
    assert!(
        scan_nul
            .findings
            .iter()
            .any(|f| f.tier == FindingTier::PrivateInfra && f.rule == "outside-reference"),
        "PB-B06(2): NUL byte in text-typed file must not bypass PrivateInfra: {:?}",
        scan_nul.findings
    );

    // Evasion 3: reads_a_value must NOT suppress literal secrets in function calls without digits.
    for bypass in [
        "password = decode(\"correct-horse-battery\")",
        "api_key = atob(\"SuperSecretAllLetters\")",
        "client_secret = Buffer.from(\"my-super-secret-passphrase\")",
    ] {
        let dec = scanner.evaluate(bypass, PublishPolicy::default());
        assert!(
            matches!(dec, ScanDecision::Refuse { ref findings } if findings.iter().any(|f| f.tier == FindingTier::Secret)),
            "PB-B06(3): reads_a_value must not suppress `{bypass}`, got {dec:?}"
        );
    }

    // Evasion 1, 4, 5 via full HTTP API with blob store on disk.
    let hub = crate::file_support::Hub::new();
    let app = hub.app.clone();
    let human = hub.human.clone();

    // Evasion 1: secret placed past 2 MiB in a text file must be caught and refused (422).
    let mut big_text = vec![b'a'; 2 * 1024 * 1024 + 128];
    big_text.extend_from_slice(b"\ndb_password = \"Sup3rS3cretPast2MiB\"\n");
    let big_reply = hub.try_publish(&[("notes.txt", &big_text)], json!({})).await;
    assert_eq!(
        big_reply.status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "PB-B06(1): secret past 2 MiB must be refused (422), got {}: {}",
        big_reply.status,
        big_reply.json()
    );

    // Evasion 4: JSON payload with secret key/value or escaped quotes must be scanned unescaped.
    let (st_json_kv, v_json_kv) = req_json(
        &app,
        "POST",
        "/api/artifacts",
        Some(&human),
        Some(json!({
            "title": "Dashboard config",
            "kind": "dashboard",
            "payload": {
                "metrics": [
                    { "label": "db_password", "value": "ok" }
                ],
                "db_password": "Sup3rS3cretValue99"
            }
        })),
    )
    .await;
    assert_eq!(
        st_json_kv,
        StatusCode::UNPROCESSABLE_ENTITY,
        "PB-B06(4): JSON key/value secret must be refused (422), got {st_json_kv}: {v_json_kv}"
    );

    let (st_json_esc, v_json_esc) = req_json(
        &app,
        "POST",
        "/api/artifacts",
        Some(&human),
        Some(json!({
            "title": "Form with escaped quote secret",
            "kind": "form",
            "payload": {
                "fields": [{
                    "type": "text",
                    "id": "note",
                    "label": "api_key = \"Sup3rS3cretEscaped99\""
                }]
            }
        })),
    )
    .await;
    assert_eq!(
        st_json_esc,
        StatusCode::UNPROCESSABLE_ENTITY,
        "PB-B06(4): JSON escaped-quote secret must be refused (422), got {st_json_esc}: {v_json_esc}"
    );

    // Evasion 5: Comment anchor_target must be bounded and scanned for secrets/infra.
    let (st_ok, created) = req_json(
        &app,
        "POST",
        "/api/artifacts",
        Some(&human),
        Some(json!({
            "title": "Clean Public Doc",
            "kind": "markdown",
            "body": "Hello world",
            "private": false
        })),
    )
    .await;
    assert_eq!(st_ok, StatusCode::CREATED);
    let aid = created["artifact"]["id"].as_str().unwrap().to_string();

    let synth_tok = format!("{}_{}", "pbx", "1a2b3c4d".repeat(4));
    let (st_sec, v_sec) = req_json(
        &app,
        "POST",
        &format!("/api/artifacts/{aid}/comments"),
        Some(&human),
        Some(json!({
            "anchor_kind": "artifact",
            "anchor_target": format!("sec:{synth_tok}"),
            "body": "looks good"
        })),
    )
    .await;
    assert_eq!(
        st_sec,
        StatusCode::UNPROCESSABLE_ENTITY,
        "PB-B06(5): secret in anchor_target must be refused (422), got {st_sec}: {v_sec}"
    );

    let (st_long, v_long) = req_json(
        &app,
        "POST",
        &format!("/api/artifacts/{aid}/comments"),
        Some(&human),
        Some(json!({
            "anchor_kind": "artifact",
            "anchor_target": "x".repeat(600),
            "body": "looks good"
        })),
    )
    .await;
    assert_eq!(
        st_long,
        StatusCode::BAD_REQUEST,
        "PB-B06(5): oversized anchor_target must be rejected (400), got {st_long}: {v_long}"
    );
}

#[tokio::test]
async fn pb_b07_unix_socket_enforces_0700_dir_0600_mode_and_hardened_service_unit() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let sock_dir = dir.path().join("run");
    let sock_path = sock_dir.join("local.sock");
    let store = Store::open_in_memory(Config::default()).unwrap();
    let state = AppState::new(store);
    let sp = sock_path.clone();
    let srv = tokio::spawn(async move {
        let _ = postbox_server::serve_unix_socket(state, sp).await;
    });

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
    let resp = loop {
        match postbox_server::unix_rpc_call(
            &sock_path,
            &postbox_core::rpc::RpcRequest::ListPeers,
        )
        .await
        {
            Ok(resp) => break resp,
            Err(_) if tokio::time::Instant::now() < deadline => {
                tokio::task::yield_now().await;
            }
            Err(err) => panic!("unix socket did not accept RPC in time: {err}"),
        }
    };
    assert!(matches!(resp, postbox_core::rpc::RpcResponse::Ok { .. }));

    let dir_mode = std::fs::metadata(&sock_dir).unwrap().permissions().mode() & 0o777;
    let sock_mode = std::fs::metadata(&sock_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(dir_mode, 0o700, "PB-B07: socket dir must be 0700, got {:o}", dir_mode);
    assert_eq!(sock_mode, 0o600, "PB-B07: local.sock must be 0600, got {:o}", sock_mode);
    srv.abort();

    // Verify hardened systemd service example.
    let svc_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../deploy/postbox.service.example");
    let svc = std::fs::read_to_string(&svc_path).unwrap();
    assert!(svc.contains("--mode hub"), "PB-B07: postbox.service.example must pass --mode hub");
    assert!(svc.contains("StateDirectoryMode=0700"), "PB-B07: postbox.service.example must set StateDirectoryMode=0700");
    assert!(svc.contains("UMask=0077"), "PB-B07: postbox.service.example must set UMask=0077");
}

#[tokio::test]
async fn pb_w01_pdf_csp_keeps_sandbox_and_redirects_embed_iframe_and_html_accept() {
    let hub = crate::file_support::Hub::new();
    let app = hub.app.clone();
    let pdf_bytes = b"%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF";
    let created = hub.publish(&[("spec.pdf", pdf_bytes)], json!({})).await;
    let url = format!("{}spec.pdf", crate::file_support::base(&created));

    // 1. iframe, object, embed, document, and HTML-accepting plain HTTP navigations all redirect (303).
    for (label, hdrs) in [
        ("iframe", vec![("sec-fetch-dest", "iframe")]),
        ("object", vec![("sec-fetch-dest", "object")]),
        ("embed", vec![("sec-fetch-dest", "embed")]),
        ("plain-http-html-accept", vec![("accept", "text/html,application/xhtml+xml")]),
    ] {
        let mut req = Request::builder()
            .method("GET")
            .uri(&url)
            .header("host", "hub.example");
        for (k, v) in hdrs {
            req = req.header(k, v);
        }
        let resp = app.clone().oneshot(req.body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::SEE_OTHER,
            "PB-W01 ({label}): must redirect to sandboxed PDF viewer"
        );
    }

    // 2. Direct fetch (`Sec-Fetch-Dest: empty`) and Range requests keep `sandbox; default-src 'none'` CSP.
    for (label, hdrs) in [
        ("fetch-empty", vec![("sec-fetch-dest", "empty")]),
        ("range-fetch", vec![("range", "bytes=0-7")]),
    ] {
        let mut req = Request::builder()
            .method("GET")
            .uri(&url)
            .header("host", "hub.example");
        for (k, v) in hdrs {
            req = req.header(k, v);
        }
        let resp = app.clone().oneshot(req.body(Body::empty()).unwrap()).await.unwrap();
        assert!(resp.status().is_success(), "{label}: {}", resp.status());
        let csp = resp
            .headers()
            .get("content-security-policy")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert_eq!(
            csp,
            "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors http://hub.example",
            "PB-W01 ({label}): PDF response must enforce strict sandbox CSP, got `{csp}`"
        );
    }
}

#[tokio::test]
async fn pb_b08_login_rate_limiter_fails_closed_without_peer_ip_and_uses_rightmost_valid_ip() {
    use axum::extract::ConnectInfo;
    use std::net::SocketAddr;

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    store.set_password("rate-limit-pw", 100).unwrap();
    let app = router(AppState::new_with_config(store, ServerMode::Hub, None));

    // 1. When ConnectInfo (peer_ip) is absent (None), X-Forwarded-For MUST NOT be trusted.
    for i in 1..=5 {
        let req = Request::builder()
            .method("POST")
            .uri("/api/auth/login")
            .header("content-type", "application/json")
            .header("x-forwarded-for", format!("198.51.100.{i}"))
            .body(Body::from(json!({ "password": "wrong" }).to_string()))
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    }
    let req6 = Request::builder()
        .method("POST")
        .uri("/api/auth/login")
        .header("content-type", "application/json")
        .header("x-forwarded-for", "198.51.100.99")
        .body(Body::from(json!({ "password": "rate-limit-pw" }).to_string()))
        .unwrap();
    let resp6 = app.clone().oneshot(req6).await.unwrap();
    assert_eq!(
        resp6.status(),
        StatusCode::TOO_MANY_REQUESTS,
        "PB-B08: None peer_ip must not trust rotating X-Forwarded-For"
    );

    // 2. With loopback peer_ip, multiple X-Forwarded-For headers + non-IP values use rightmost valid IpAddr.
    let loopback = ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 45678)));
    for i in 1..=5 {
        let mut req = Request::builder()
            .method("POST")
            .uri("/api/auth/login")
            .header("content-type", "application/json")
            .header("x-forwarded-for", format!("198.51.100.{i}"))
            .header("x-forwarded-for", "203.0.113.77, not-an-ip")
            .body(Body::from(json!({ "password": "wrong" }).to_string()))
            .unwrap();
        req.extensions_mut().insert(loopback);
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    }
    let mut blocked = Request::builder()
        .method("POST")
        .uri("/api/auth/login")
        .header("content-type", "application/json")
        .header("x-forwarded-for", "198.51.100.200")
        .header("x-forwarded-for", "203.0.113.77, garbage-value")
        .body(Body::from(json!({ "password": "rate-limit-pw" }).to_string()))
        .unwrap();
    blocked.extensions_mut().insert(loopback);
    let resp_blocked = app.clone().oneshot(blocked).await.unwrap();
    assert_eq!(
        resp_blocked.status(),
        StatusCode::TOO_MANY_REQUESTS,
        "PB-B08: rightmost valid IpAddr across get_all(x-forwarded-for) must be rate-limited"
    );
}

#[tokio::test]
async fn pb_w04_export_and_card_send_security_headers_and_no_nested_doctype() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    let (st, created) = req_json(
        &app,
        "POST",
        "/api/artifacts",
        Some(&human),
        Some(json!({
            "title": "Card Export Test",
            "kind": "card",
            "body": "Summary description",
            "private": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{created}");
    let aid = created["artifact"]["id"].as_str().unwrap().to_string();

    // 1. export_artifact sends nosniff, X-Frame-Options, Referrer-Policy, strict CSP, and single DOCTYPE.
    let exp_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/artifacts/{aid}/export"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(exp_resp.status(), StatusCode::OK);
    assert_eq!(
        exp_resp.headers().get("x-content-type-options").and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        exp_resp.headers().get("x-frame-options").and_then(|v| v.to_str().ok()),
        Some("DENY")
    );
    assert_eq!(
        exp_resp.headers().get("referrer-policy").and_then(|v| v.to_str().ok()),
        Some("no-referrer")
    );
    assert!(
        exp_resp
            .headers()
            .get("content-security-policy")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|c| c.contains("default-src 'none'")),
        "PB-W04: export_artifact must send strict HTTP CSP"
    );
    let exp_bytes = axum::body::to_bytes(exp_resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let exp_html = String::from_utf8_lossy(&exp_bytes);
    assert_eq!(
        exp_html.to_ascii_lowercase().matches("<!doctype html>").count(),
        1,
        "PB-W04: export_offline_html must never nest <!DOCTYPE html>: {exp_html}"
    );

    // 2. get_card (svg and html) sends nosniff, X-Frame-Options, Referrer-Policy, and strict CSP.
    for fmt in ["svg", "html"] {
        let card_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri(format!("/api/artifacts/{aid}/card?format={fmt}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(card_resp.status(), StatusCode::OK, "format={fmt}");
        assert_eq!(
            card_resp.headers().get("x-content-type-options").and_then(|v| v.to_str().ok()),
            Some("nosniff"),
            "PB-W04: card format={fmt} missing nosniff"
        );
        assert_eq!(
            card_resp.headers().get("x-frame-options").and_then(|v| v.to_str().ok()),
            Some("DENY"),
            "PB-W04: card format={fmt} missing X-Frame-Options"
        );
        assert_eq!(
            card_resp.headers().get("referrer-policy").and_then(|v| v.to_str().ok()),
            Some("no-referrer"),
            "PB-W04: card format={fmt} missing Referrer-Policy"
        );
        assert!(
            card_resp
                .headers()
                .get("content-security-policy")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|c| c.contains("default-src 'none'") && c.contains("sandbox")),
            "PB-W04: card format={fmt} missing strict sandbox CSP"
        );
    }
}

#[tokio::test]
async fn w9b_review_regressions_h1_h2_m1_m2_l1_l2() {
    use postbox_artifacts::scanner::{FindingTier, PublishPolicy, PublishScanner, ScanDecision};

    let scanner = PublishScanner::new(&[]).unwrap();

    // H1: Malformed UTF-16LE text file (BOM + control unit + UTF-16LE secrets & private IP)
    // must scan the decoded UTF-16 text instead of NUL-replacing raw UTF-16 bytes.
    let mut utf16_bad = vec![0xFFu8, 0xFE, 0x01, 0x00];
    let payload_str = format!(
        "db_password = \"Sup3rS3cretUtf16\"\n{}_{}\n192.168.1.10\n",
        "ghp", "1234567890abcdefghijklmnopqrstuvwxyz"
    );
    for unit in payload_str.encode_utf16() {
        utf16_bad.extend_from_slice(&unit.to_le_bytes());
    }
    let scan_h1 = scanner.scan_file("secrets.txt", &utf16_bad);
    assert!(
        scan_h1.findings.iter().any(|f| f.tier == FindingTier::Secret && f.rule == "secret-assignment"),
        "H1: malformed UTF-16 text must still catch secret-assignment: {:?}",
        scan_h1.findings
    );
    assert!(
        scan_h1.findings.iter().any(|f| f.tier == FindingTier::Secret && f.rule == "github-token"),
        "H1: malformed UTF-16 text must still catch github-token: {:?}",
        scan_h1.findings
    );
    assert!(
        scan_h1.findings.iter().any(|f| f.tier == FindingTier::PrivateInfra),
        "H1: malformed UTF-16 text must still catch PrivateInfra: {:?}",
        scan_h1.findings
    );

    // L2: Long minified line (>= 1000 bytes) with call-expression literal secret must be refused.
    let long_line = format!(
        "{};api_key = atob(\"SuperSecretAllLetters\")",
        "function f(x){return x}".repeat(55)
    );
    let dec_l2 = scanner.evaluate(&long_line, PublishPolicy::default());
    assert!(
        matches!(dec_l2, ScanDecision::Refuse { ref findings } if findings.iter().any(|f| f.tier == FindingTier::Secret)),
        "L2: long-line call-expression literal must be refused, got {dec_l2:?}"
    );

    // M1: UTF-16LE file > 2 MiB where chunk 2 begins with > 8 KiB of non-Latin UTF-16LE chars
    // followed by a UTF-16LE secret must preserve UTF-16LE endianness across chunks and refuse (422).
    let hub = crate::file_support::Hub::new();
    let mut big_utf16 = vec![0xFFu8, 0xFE];
    // Fill chunk 1 past 2 MiB with UTF-16LE ASCII 'a'.
    let chunk1_units = (2 * 1024 * 1024) / 2;
    for _ in 0..chunk1_units {
        big_utf16.extend_from_slice(&('a' as u16).to_le_bytes());
    }
    // Start chunk 2 with 10 KiB of CJK '中' (0x4E2D -> zero 0x00 bytes!) so BOM-less sniffing would fail.
    for _ in 0..6000 {
        big_utf16.extend_from_slice(&0x4E2Du16.to_le_bytes());
    }
    for unit in "\ndb_password = \"Sup3rS3cretChunk2Utf16\"\n".encode_utf16() {
        big_utf16.extend_from_slice(&unit.to_le_bytes());
    }
    let m1_reply = hub.try_publish(&[("notes.txt", &big_utf16)], json!({})).await;
    assert_eq!(
        m1_reply.status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "M1: UTF-16LE secret past 2 MiB after CJK probe window must be refused (422), got {}: {}",
        m1_reply.status,
        m1_reply.json()
    );

    // L2 (JSON): JSON string value starting with `\n` must still trigger secret-assignment.
    let (st_l2_json, v_l2_json) = req_json(
        &hub.app,
        "POST",
        "/api/artifacts",
        Some(&hub.human),
        Some(json!({
            "title": "Newline JSON value",
            "kind": "dashboard",
            "payload": {
                "metrics": [{ "label": "x", "value": "1" }],
                "db_password": "\nSup3rS3cretLeadingNewline99"
            }
        })),
    )
    .await;
    assert_eq!(
        st_l2_json,
        StatusCode::UNPROCESSABLE_ENTITY,
        "L2: JSON value with leading newline must be refused (422), got {st_l2_json}: {v_l2_json}"
    );

    // M2: Valid quoted FTS5 search phrases containing colons, leading '*', or operator words succeed (200).
    let (st_pub, _) = req_json(
        &hub.app,
        "POST",
        "/api/artifacts",
        Some(&hub.human),
        Some(json!({
            "title": "Quoted Search Test",
            "kind": "markdown",
            "body": "hello world: ok and foo bar AND OR",
            "private": false
        })),
    )
    .await;
    assert_eq!(st_pub, StatusCode::CREATED);
    for valid_q in ["%22hello%20world%3A%20ok%22", "%22foo%20*bar%22", "%22AND%20OR%22"] {
        let (st, v) = req_json(
            &hub.app,
            "GET",
            &format!("/api/artifacts?q={valid_q}"),
            Some(&hub.human),
            None,
        )
        .await;
        assert_eq!(
            st,
            StatusCode::OK,
            "M2: valid quoted FTS5 phrase `{valid_q}` must return 200, got {st}: {v}"
        );
    }

    // H2 & L1: Watcher-only ask hijack defense, inbound federated ask authorization, and relay reply_endpoint binding.
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent1 = store
        .issue_token(&Principal::Agent { id: "worker-1".into() }, "w1", 1)
        .unwrap();
    let agent2 = store
        .issue_token(&Principal::Agent { id: "worker-2".into() }, "w2", 1)
        .unwrap();
    let bob = store
        .issue_token(&Principal::Agent { id: "bob".into() }, "bob", 1)
        .unwrap();
    let (_, relay_m9) = store
        .issue_scoped_token("relay", "m9", "relay-m9", 1)
        .unwrap();
    let state = AppState::new(store);
    state.federation.set_allow_local_federation(true);
    let app = router(Arc::clone(&state));

    for (tok, body) in [
        (&agent1, json!({ "peer": "worker-1@m1" })),
        (&agent2, json!({ "peer": "worker-2@m1" })),
        (&bob, json!({ "peer": "bob@m1" })),
        (&human, json!({ "peer": "far@m9", "endpoint": "http://127.0.0.1:19999", "bearer_token": "pbx_m9" })),
        (&human, json!({ "peer": "other@m8", "endpoint": "http://127.0.0.1:19998", "bearer_token": "pbx_m8" })),
    ] {
        let (st, v) = req_json(&app, "POST", "/api/peers/register", Some(tok), Some(body)).await;
        assert_eq!(st, StatusCode::OK, "{v}");
    }

    // H2 part 1: agent1 claims watcher-only ask `watch-only-1`; agent2 MUST get 403 and NOT steal ownership.
    let (st, timed) = req_json(
        &app,
        "GET",
        "/api/wait?ask_id=watch-only-1&since=0&timeout_ms=20",
        Some(&agent1),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::REQUEST_TIMEOUT);
    let last_seq = timed["last_seq"].as_u64().unwrap();

    let (st_hijack, v_hijack) = req_json(
        &app,
        "GET",
        "/api/wait?ask_id=watch-only-1&since=0&timeout_ms=20",
        Some(&agent2),
        None,
    )
    .await;
    assert_eq!(
        st_hijack,
        StatusCode::FORBIDDEN,
        "H2: agent2 must not hijack agent1's watcher-only ask: {v_hijack}"
    );

    let (st_rep, _) = req_json(
        &app,
        "POST",
        "/api/peers/reply",
        Some(&bob),
        Some(json!({ "correlation_id": "watch-only-1", "from": "bob@m1", "text": "only-for-agent1" })),
    )
    .await;
    assert_eq!(st_rep, StatusCode::OK);

    let (st_a1, matched) = req_json(
        &app,
        "GET",
        &format!("/api/wait?ask_id=watch-only-1&since={last_seq}&timeout_ms=50"),
        Some(&agent1),
        None,
    )
    .await;
    assert_eq!(st_a1, StatusCode::OK, "H2: legitimate owner agent1 must still receive reply: {matched}");
    assert_eq!(matched["event"]["reply"], "only-for-agent1");

    let (st_a2_after, _) = req_json(
        &app,
        "GET",
        "/api/events/replay?ask_id=watch-only-1&since=0",
        Some(&agent2),
        None,
    )
    .await;
    assert_eq!(st_a2_after, StatusCode::FORBIDDEN);

    // H2 part 2: inbound federated ask targeting bob@m1 rejects unrelated agent2 on ?ask_id=.
    let (st_fwd, v_fwd) = req_json(
        &app,
        "POST",
        "/api/federation/forward",
        Some(&relay_m9),
        Some(json!({
            "kind": "peer_ask",
            "correlation_id": "fed-inbound-1",
            "from": "far@m9",
            "to": "bob@m1",
            "text": "status?"
        })),
    )
    .await;
    assert_eq!(st_fwd, StatusCode::OK, "{v_fwd}");

    let (st_fed_a2, v_fed_a2) = req_json(
        &app,
        "GET",
        "/api/wait?ask_id=fed-inbound-1&since=0&timeout_ms=20",
        Some(&agent2),
        None,
    )
    .await;
    assert_eq!(
        st_fed_a2,
        StatusCode::FORBIDDEN,
        "H2: unrelated agent2 must get 403 on inbound federated ask: {v_fed_a2}"
    );

    // L1: relay bound to m9 cannot specify m8's reply_endpoint in peer_ask.
    let (st_l1, v_l1) = req_json(
        &app,
        "POST",
        "/api/federation/forward",
        Some(&relay_m9),
        Some(json!({
            "kind": "peer_ask",
            "correlation_id": "fed-cross-ep-1",
            "from": "far@m9",
            "to": "bob@m1",
            "text": "redirect?",
            "reply_endpoint": "http://127.0.0.1:19998"
        })),
    )
    .await;
    assert_eq!(
        st_l1,
        StatusCode::FORBIDDEN,
        "L1: relay bound to m9 must not use m8's reply_endpoint: {v_l1}"
    );
}
