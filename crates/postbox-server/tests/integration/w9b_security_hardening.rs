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
    let mut b = Request::builder().method(method).uri(uri);
    if let Some(t) = token {
        b = b.header("authorization", format!("Bearer {t}"));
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
async fn pb_bv02_hub_and_bootstrapped_store_reject_hardcoded_default_password() {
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

    // 2. ServerMode::Local store with an already-bootstrapped human token MUST also reject "postbox".
    let mut local_store = Store::open_in_memory(Config::default()).unwrap();
    let (_meta, _human_tok) = local_store
        .bootstrap_human_token("owner", "cli-bootstrap", false, 100)
        .unwrap();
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
    assert!(
        st == StatusCode::FORBIDDEN || st == StatusCode::SERVICE_UNAVAILABLE,
        "PB-BV02: Bootstrapped store without configured password must fail closed (403/503), got {st}: {body}"
    );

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

    let (st, v) = req_json(
        &app,
        "POST",
        "/api/federation/forward",
        Some(&relay_m9),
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
