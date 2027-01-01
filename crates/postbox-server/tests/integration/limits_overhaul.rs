//! RED->GREEN integration tests for PR B server default-limits overhaul:
//! - Subscription limits raised to 1024 per principal / 2048 global
//! - RAM event ring (2048 / 16 MiB) + SQLite `event_replay` retention (50,000 / 256 MiB, env-configurable)
//! - Peer inbox raised to 4096 with 429 backpressure error (zero silent drops)
//! - Uncapped ask timeout > 5 minutes with liveness fast-fail preserved + 7-day remote reply TTL
//! - Web Push TTL raised to 7 days (604,800 s)
//! - Backward-compatible `?offset=` pagination on `/api/activity` and `/api/artifacts`
//! - Federation HTTP response limit 32 MiB, JSON body limits (32 MiB artifacts, 16 MiB messages/answers),
//!   form feedback 64,000 chars, and direct relay body limit 1 MiB

use std::sync::Arc;
use std::time::Duration;

use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use axum::Router;
use postbox_core::Config;
use postbox_server::events::{
    ResponseEventKind, DEFAULT_MAX_CONCURRENT_SUBSCRIPTIONS,
    DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL, DEFAULT_RING_CAPACITY,
    DEFAULT_SQLITE_REPLAY_MAX_BYTES, DEFAULT_SQLITE_REPLAY_MAX_EVENTS, MAX_REPLAY_BYTES,
};
use postbox_server::federation::{
    MAX_HTTP_RESPONSE_BYTES, MAX_INBOX_MESSAGES_PER_PEER as FED_MAX_INBOX_MESSAGES_PER_PEER,
    REMOTE_REPLY_TTL_SECS,
};
use postbox_server::liveness::{
    clamp_ask_timeout_ms, compute_deadline_secs, AskLifecycle, DEFAULT_ASK_TIMEOUT_MS,
};
use postbox_server::{
    now_secs, router, AppState, MAX_INBOX_MESSAGES_PER_PEER,
};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

struct TestHub {
    state: Arc<AppState>,
    app: Router,
    human: String,
    agent_a: String,
    agent_b: String,
    agent_c: String,
}

impl TestHub {
    fn new() -> Self {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let (_, human) = store
            .issue_scoped_token("human", "owner", "owner", 1)
            .unwrap();
        let (_, agent_a) = store
            .issue_scoped_token("agent", "alpha", "alpha", 1)
            .unwrap();
        let (_, agent_b) = store
            .issue_scoped_token("agent", "beta", "beta", 1)
            .unwrap();
        let (_, agent_c) = store
            .issue_scoped_token("agent", "gamma", "gamma", 1)
            .unwrap();
        let state = AppState::new(store);
        let app = router(Arc::clone(&state));
        Self {
            state,
            app,
            human,
            agent_a,
            agent_b,
            agent_c,
        }
    }

    async fn call(
        &self,
        method: &str,
        uri: &str,
        token: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut req = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {token}"));
        let body = match body {
            Some(v) => {
                req = req.header("content-type", "application/json");
                Body::from(v.to_string())
            }
            None => Body::empty(),
        };
        let resp = self
            .app
            .clone()
            .oneshot(req.body(body).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), 64 * 1024 * 1024).await.unwrap();
        let val = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes)));
        (status, val)
    }

    async fn call_raw(
        &self,
        method: &str,
        uri: &str,
        token: &str,
        raw_json: String,
    ) -> (StatusCode, Value) {
        let req = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(Body::from(raw_json))
            .unwrap();
        let resp = self.app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), 64 * 1024 * 1024).await.unwrap();
        let val = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes)));
        (status, val)
    }
}

#[test]
fn server_default_limit_constants_match_approved_overhaul() {
    assert_eq!(DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL, 1024);
    assert_eq!(DEFAULT_MAX_CONCURRENT_SUBSCRIPTIONS, 2048);
    assert_eq!(DEFAULT_RING_CAPACITY, 2048);
    assert_eq!(MAX_REPLAY_BYTES, 16 * 1024 * 1024);
    assert_eq!(DEFAULT_SQLITE_REPLAY_MAX_EVENTS, 50_000);
    assert_eq!(DEFAULT_SQLITE_REPLAY_MAX_BYTES, 256 * 1024 * 1024);
    assert_eq!(MAX_INBOX_MESSAGES_PER_PEER, 4096);
    assert_eq!(FED_MAX_INBOX_MESSAGES_PER_PEER, 4096);
    assert_eq!(REMOTE_REPLY_TTL_SECS, 7 * 24 * 60 * 60);
    assert_eq!(MAX_HTTP_RESPONSE_BYTES, 32 * 1024 * 1024);
    assert_eq!(DEFAULT_ASK_TIMEOUT_MS, 30_000);
    assert_eq!(clamp_ask_timeout_ms(None), 30_000);
    assert_eq!(clamp_ask_timeout_ms(Some(0)), 1);
    assert_eq!(clamp_ask_timeout_ms(Some(600_000)), 600_000);
    assert_eq!(clamp_ask_timeout_ms(Some(3_600_000)), 3_600_000);
    assert_eq!(compute_deadline_secs(1000, 600_000), 1600);
    assert_eq!(compute_deadline_secs(1000, 3_600_000), 4600);
    assert_eq!(compute_deadline_secs(u64::MAX - 5, 600_000), u64::MAX);
}

#[tokio::test]
async fn sqlite_event_replay_retains_beyond_ram_ring_and_preserves_peer_isolation() {
    let hub = TestHub::new();

    // Register peers so peer ownership is stamped on PeerMessage events.
    let (st, _) = hub
        .call(
            "POST",
            "/api/peers/register",
            &hub.agent_a,
            Some(json!({"peer": "alpha@m1"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = hub
        .call(
            "POST",
            "/api/peers/register",
            &hub.agent_b,
            Some(json!({"peer": "beta@m1"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = hub
        .call(
            "POST",
            "/api/peers/register",
            &hub.agent_c,
            Some(json!({"peer": "gamma@m1"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // Send a private peer message early so it will be evicted from the 2048 RAM ring.
    let (st, sent) = hub
        .call(
            "POST",
            "/api/peers/send",
            &hub.agent_a,
            Some(json!({
                "from": "alpha@m1",
                "to": "beta@m1",
                "text": "retained-in-sqlite-after-ram-eviction",
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{sent}");
    let private_seq = hub.state.event_journal.head_seq();
    assert!(private_seq >= 1);

    // Publish DEFAULT_RING_CAPACITY + 25 unrelated events so `private_seq` is evicted from RAM ring
    // while still retained inside SQLite `event_replay` (default 50,000 events).
    for i in 0..(DEFAULT_RING_CAPACITY + 25) {
        hub.state.event_journal.publish(
            ResponseEventKind::ThreadStateChanged {
                thread_id: format!("t-noise-{i}"),
                phase: "purged".into(),
                actor: None,
                deliveries: Vec::new(),
            },
            100 + i as u64,
        );
    }

    // 1. Authorized recipient `beta` replays the RAM-evicted PeerMessage from SQLite with missed=0.
    let since = private_seq - 1;
    let (st, batch) = hub
        .call(
            "GET",
            &format!("/api/events/replay?peer=beta@m1&since={since}"),
            &hub.agent_b,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{batch}");
    assert!(batch.get("missed").is_none(), "SQLite replay should have missed=0: {batch}");
    let events = batch["events"].as_array().unwrap();
    assert_eq!(events.len(), 1, "{batch}");
    assert_eq!(events[0]["seq"], private_seq);
    assert_eq!(events[0]["text"], "retained-in-sqlite-after-ram-eviction");

    // 2. `/api/wait` also replays it immediately from SQLite.
    let (st, wait_resp) = hub
        .call(
            "GET",
            &format!("/api/wait?peer=beta@m1&since={since}&timeout_ms=10"),
            &hub.agent_b,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{wait_resp}");
    assert_eq!(wait_resp["event"]["seq"], private_seq);
    assert!(wait_resp.get("missed").is_none(), "{wait_resp}");

    // 3. Foreign agent `gamma` requesting `All` since 0 MUST NOT see `alpha -> beta`'s private message.
    let (st, foreign_batch) = hub
        .call(
            "GET",
            &format!("/api/events/replay?since={since}&limit=20"),
            &hub.agent_c,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{foreign_batch}");
    for ev in foreign_batch["events"].as_array().unwrap() {
        assert_ne!(
            ev["seq"].as_u64(),
            Some(private_seq),
            "SQLite replay must enforce PeerEventOwners isolation: {ev}"
        );
    }

    // 4. Shrinking SQLite replay retention below current count causes future publishes to evict
    //    old rows from SQLite and accurately report `missed > 0`.
    hub.state
        .event_journal
        .set_sqlite_replay_limits(DEFAULT_RING_CAPACITY + 10, MAX_REPLAY_BYTES);
    hub.state.event_journal.publish(
        ResponseEventKind::ThreadStateChanged {
            thread_id: "t-evict-trigger".into(),
            phase: "purged".into(),
            actor: None,
            deliveries: Vec::new(),
        },
        9999,
    );
    let (st, after_evict) = hub
        .call(
            "GET",
            &format!("/api/events/replay?since={since}&limit=5"),
            &hub.human,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{after_evict}");
    assert!(
        after_evict["missed"].as_u64().unwrap_or(0) > 0,
        "eviction past SQLite floor must report missed > 0: {after_evict}"
    );
}

#[tokio::test]
async fn inbox_holds_4096_and_returns_429_backpressure_without_dropping_oldest() {
    let hub = TestHub::new();
    for (tok, peer) in [(&hub.agent_a, "alpha@m1"), (&hub.agent_b, "beta@m1")] {
        let (st, _) = hub
            .call("POST", "/api/peers/register", tok, Some(json!({"peer": peer})))
            .await;
        assert_eq!(st, StatusCode::OK);
    }

    // Fill beta@m1's inbox to exact capacity (4096).
    for i in 0..MAX_INBOX_MESSAGES_PER_PEER {
        let (st, body) = hub
            .call(
                "POST",
                "/api/peers/send",
                &hub.agent_a,
                Some(json!({
                    "from": "alpha@m1",
                    "to": "beta@m1",
                    "text": format!("msg-{i}"),
                })),
            )
            .await;
        assert_eq!(st, StatusCode::OK, "send #{i} failed: {body}");
    }

    // On a busy machine the sends above can take longer than the time after which a silent peer is stale.
    let (st, _) = hub
        .call(
            "POST",
            "/api/peers/heartbeat",
            &hub.agent_b,
            Some(json!({"peer": "beta@m1"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // 4097th send MUST fail with 429 Too Many Requests instead of silently dropping msg-0.
    let (st, err_send) = hub
        .call(
            "POST",
            "/api/peers/send",
            &hub.agent_a,
            Some(json!({
                "from": "alpha@m1",
                "to": "beta@m1",
                "text": "overflow-send",
            })),
        )
        .await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS, "{err_send}");

    // 4097th ask MUST fail with 429 inbox_full and leave zero active wait edges.
    let (st, err_ask) = hub
        .call(
            "POST",
            "/api/peers/ask",
            &hub.agent_a,
            Some(json!({
                "from": "alpha@m1",
                "to": "beta@m1",
                "text": "overflow-ask",
                "wait": false,
            })),
        )
        .await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS, "{err_ask}");
    assert_eq!(err_ask["code"], "inbox_full", "{err_ask}");
    assert_eq!(hub.state.liveness.active_wait_edges(), 0);

    // Draining inbox must return all 4096 messages intact starting at msg-0.
    let (st, drained) = hub
        .call("GET", "/api/peers/inbox/beta@m1", &hub.agent_b, None)
        .await;
    assert_eq!(st, StatusCode::OK, "{drained}");
    let list = drained.as_array().unwrap();
    assert_eq!(list.len(), MAX_INBOX_MESSAGES_PER_PEER);
    assert_eq!(list.first().unwrap()["text"], "msg-0");
    assert_eq!(
        list.last().unwrap()["text"],
        format!("msg-{}", MAX_INBOX_MESSAGES_PER_PEER - 1)
    );
}

#[tokio::test]
async fn ask_timeouts_past_five_minutes_are_honored_while_liveness_fast_fails() {
    let hub = TestHub::new();
    for (tok, peer) in [(&hub.agent_a, "alpha@m1"), (&hub.agent_b, "beta@m1")] {
        let (st, _) = hub
            .call("POST", "/api/peers/register", tok, Some(json!({"peer": peer})))
            .await;
        assert_eq!(st, StatusCode::OK);
    }

    // 1. Ask with timeout_ms = 600_000 (10 minutes, wait: false) is not clamped to 300_000.
    let (st, accepted) = hub
        .call(
            "POST",
            "/api/peers/ask",
            &hub.agent_a,
            Some(json!({
                "from": "alpha@m1",
                "to": "beta@m1",
                "text": "long-job",
                "timeout_ms": 600_000,
                "wait": false,
            })),
        )
        .await;
    assert_eq!(st, StatusCode::ACCEPTED, "{accepted}");
    assert_eq!(accepted["timeout_ms"], 600_000);
    let ask_id = accepted["correlation_id"].as_str().unwrap().to_string();

    // Sweeping liveness at created_at + 400 s must NOT expire a 600 s ask.
    let now = now_secs();
    let premature = hub.state.liveness.sweep(now + 400, &[]);
    assert!(
        premature.is_empty(),
        "600 s ask must not expire at +400 s: {premature:?}"
    );

    // Disconnecting beta@m1 MUST fast-fail the ask immediately with peer_offline.
    let (st, disc) = hub
        .call(
            "POST",
            "/api/peers/disconnect",
            &hub.agent_b,
            Some(json!({"peer": "beta@m1"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{disc}");
    assert_eq!(disc["failed_asks"], 1);
    assert!(matches!(
        hub.state.liveness.get_lifecycle(&ask_id),
        Some(AskLifecycle::Failed { .. })
    ));

    // 2. Re-register beta@m1 and verify blocking `wait: true` with huge timeout_ms (`u64::MAX`)
    //    never panics Tokio's timer and resolves immediately on reply.
    let (st, _) = hub
        .call(
            "POST",
            "/api/peers/register",
            &hub.agent_b,
            Some(json!({"peer": "beta@m1"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    let app_for_ask = hub.app.clone();
    let tok_a = hub.agent_a.clone();
    let ask_handle = tokio::spawn(async move {
        let req = Request::builder()
            .method("POST")
            .uri("/api/peers/ask")
            .header("authorization", format!("Bearer {tok_a}"))
            .header("content-type", "application/json")
            .body(Body::from(
                json!({
                    "from": "alpha@m1",
                    "to": "beta@m1",
                    "correlation_id": "ask-huge-timeout",
                    "text": "wait-as-long-as-needed",
                    "timeout_ms": u64::MAX,
                    "wait": true,
                })
                .to_string(),
            ))
            .unwrap();
        let resp = app_for_ask.oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        (status, serde_json::from_slice::<Value>(&bytes).unwrap())
    });

    // Wait until the ask is pending in liveness (yield loop, zero fixed sleep).
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !matches!(
        hub.state.liveness.get_lifecycle("ask-huge-timeout"),
        Some(AskLifecycle::Pending { .. })
    ) {
        assert!(std::time::Instant::now() < deadline, "ask did not register in time");
        tokio::task::yield_now().await;
    }

    let (st, rep) = hub
        .call(
            "POST",
            "/api/peers/reply",
            &hub.agent_b,
            Some(json!({
                "correlation_id": "ask-huge-timeout",
                "from": "beta@m1",
                "text": "done-cleanly",
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{rep}");

    let (ask_st, ask_body) = ask_handle.await.unwrap();
    assert_eq!(ask_st, StatusCode::OK, "{ask_body}");
    assert_eq!(ask_body["reply"], "done-cleanly");
}

#[tokio::test]
async fn activity_and_artifacts_http_pagination_contract_works() {
    let hub = TestHub::new();

    // Seed 5 activity rows.
    for i in 1..=5u64 {
        hub.state
            .store
            .lock()
            .unwrap()
            .record_activity(postbox_store::NewActivity {
                kind: postbox_store::ActivityKind::Send,
                correlation_id: None,
                from_peer: "alpha@m1".into(),
                from_handle: "alpha".into(),
                to_peer: Some("beta@m1".into()),
                to_handle: Some("beta".into()),
                thread_id: None,
                thread_title: None,
                body: format!("act-{i}"),
                status: postbox_store::ActivityStatus::Sent,
                latency_ms: None,
                created_at: 100 + i,
            })
            .unwrap();
    }

    let (st, p1) = hub
        .call("GET", "/api/activity?limit=2&offset=0", &hub.human, None)
        .await;
    assert_eq!(st, StatusCode::OK, "{p1}");
    assert_eq!(p1["items"].as_array().unwrap().len(), 2);
    assert_eq!(p1["has_more"], true);
    assert_eq!(p1["next_offset"], 2);
    assert!(!p1["conversations"].as_array().unwrap().is_empty());

    let (st, p2) = hub
        .call("GET", "/api/activity?limit=2&offset=2", &hub.human, None)
        .await;
    assert_eq!(st, StatusCode::OK, "{p2}");
    assert_eq!(p2["items"].as_array().unwrap().len(), 2);
    assert_eq!(p2["has_more"], true);
    assert_eq!(p2["next_offset"], 4);

    let (st, p3) = hub
        .call("GET", "/api/activity?limit=2&offset=4", &hub.human, None)
        .await;
    assert_eq!(st, StatusCode::OK, "{p3}");
    assert_eq!(p3["items"].as_array().unwrap().len(), 1);
    assert_eq!(p3["has_more"], false);
    assert!(
        p3.as_object().unwrap().contains_key("next_offset") && p3["next_offset"].is_null(),
        "next_offset must always serialize as null when has_more is false: {p3}"
    );

    let (st, _) = hub
        .call("GET", "/api/activity?offset=-1", &hub.human, None)
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Seed a thread + 5 artifacts for list, kind, thread_id, and search pagination.
    let (st, thread) = hub
        .call(
            "POST",
            "/api/threads",
            &hub.human,
            Some(json!({"slug": "pag", "title": "Pagination Topic"})),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED, "{thread}");
    let tid = thread["id"].as_str().unwrap().to_string();

    for i in 1..=5 {
        let (st, art) = hub
            .call(
                "POST",
                "/api/artifacts",
                &hub.human,
                Some(json!({
                    "title": format!("Paged Needle {i}"),
                    "kind": "markdown",
                    "body": format!("Needle content {i}"),
                    "thread_id": tid,
                })),
            )
            .await;
        assert_eq!(st, StatusCode::CREATED, "{art}");
    }

    // All / kind list pagination.
    let (st, a1) = hub
        .call("GET", "/api/artifacts?kind=markdown&limit=2&offset=0", &hub.human, None)
        .await;
    assert_eq!(st, StatusCode::OK, "{a1}");
    assert_eq!(a1["artifacts"].as_array().unwrap().len(), 2);
    assert_eq!(a1["has_more"], true);
    assert_eq!(a1["next_offset"], 2);

    let (st, a3) = hub
        .call("GET", "/api/artifacts?kind=markdown&limit=2&offset=4", &hub.human, None)
        .await;
    assert_eq!(st, StatusCode::OK, "{a3}");
    assert_eq!(a3["artifacts"].as_array().unwrap().len(), 1);
    assert_eq!(a3["has_more"], false);
    assert!(a3.as_object().unwrap().contains_key("next_offset") && a3["next_offset"].is_null());

    // thread_id pagination.
    let (st, t1) = hub
        .call(
            "GET",
            &format!("/api/artifacts?thread_id={tid}&limit=3&offset=0"),
            &hub.human,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{t1}");
    assert_eq!(t1["artifacts"].as_array().unwrap().len(), 3);
    assert_eq!(t1["has_more"], true);
    assert_eq!(t1["next_offset"], 3);

    let (st, t2) = hub
        .call(
            "GET",
            &format!("/api/artifacts?thread_id={tid}&limit=3&offset=3"),
            &hub.human,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{t2}");
    assert_eq!(t2["artifacts"].as_array().unwrap().len(), 2);
    assert_eq!(t2["has_more"], false);
    assert!(t2.as_object().unwrap().contains_key("next_offset") && t2["next_offset"].is_null());

    // Search pagination.
    let (st, s1) = hub
        .call("GET", "/api/artifacts?q=needle&limit=2&offset=0", &hub.human, None)
        .await;
    assert_eq!(st, StatusCode::OK, "{s1}");
    assert_eq!(s1["hits"].as_array().unwrap().len(), 2);
    assert_eq!(s1["has_more"], true);
    assert_eq!(s1["next_offset"], 2);

    let (st, s3) = hub
        .call("GET", "/api/artifacts?q=needle&limit=2&offset=4", &hub.human, None)
        .await;
    assert_eq!(st, StatusCode::OK, "{s3}");
    assert_eq!(s3["hits"].as_array().unwrap().len(), 1);
    assert_eq!(s3["has_more"], false);
    assert!(s3.as_object().unwrap().contains_key("next_offset") && s3["next_offset"].is_null());

    let (st, _) = hub
        .call("GET", "/api/artifacts?offset=invalid", &hub.human, None)
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn json_body_limits_and_1_mib_relay_limit_are_enforced() {
    let hub = TestHub::new();
    for (tok, peer) in [(&hub.agent_a, "alpha@m1"), (&hub.agent_b, "beta@m1")] {
        let (st, _) = hub
            .call("POST", "/api/peers/register", tok, Some(json!({"peer": peer})))
            .await;
        assert_eq!(st, StatusCode::OK);
    }

    // 1. Direct relay body accepts exact 1 MiB and rejects 1 MiB + 1 with 413.
    let one_mib = "a".repeat(1024 * 1024);
    let (st, ok_relay) = hub
        .call(
            "POST",
            "/api/peers/send",
            &hub.agent_a,
            Some(json!({
                "from": "alpha@m1",
                "to": "beta@m1",
                "text": one_mib,
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{ok_relay}");

    let over_one_mib = "a".repeat(1024 * 1024 + 1);
    let (st, _) = hub
        .call(
            "POST",
            "/api/peers/send",
            &hub.agent_a,
            Some(json!({
                "from": "alpha@m1",
                "to": "beta@m1",
                "text": over_one_mib,
            })),
        )
        .await;
    assert_eq!(st, StatusCode::PAYLOAD_TOO_LARGE);

    // 2. POST /api/artifacts accepts > 2 MiB JSON (3 MiB) and rejects > 32 MiB with 413.
    let three_mib = "m".repeat(3 * 1024 * 1024);
    let (st, art) = hub
        .call(
            "POST",
            "/api/artifacts",
            &hub.human,
            Some(json!({
                "title": "Large Report",
                "kind": "markdown",
                "body": three_mib,
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED, "{art}");

    let over_32_mib = format!(
        r#"{{"title":"Too Big","kind":"markdown","body":"{}"}}"#,
        "x".repeat(32 * 1024 * 1024 + 64)
    );
    let (st, _) = hub
        .call_raw("POST", "/api/artifacts", &hub.human, over_32_mib)
        .await;
    assert_eq!(st, StatusCode::PAYLOAD_TOO_LARGE);

    // 3. POST /api/threads/{id}/messages accepts > 2 MiB JSON (3 MiB) and rejects > 16 MiB with 413.
    let (st, thread) = hub
        .call(
            "POST",
            "/api/threads",
            &hub.human,
            Some(json!({"slug": "large-msg", "title": "Large Messages"})),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED, "{thread}");
    let tid = thread["id"].as_str().unwrap();

    let (st, msg_resp) = hub
        .call(
            "POST",
            &format!("/api/threads/{tid}/messages"),
            &hub.human,
            Some(json!({"kind": "comment", "body": three_mib})),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED, "{msg_resp}");

    let over_16_mib = format!(
        r#"{{"kind":"comment","body":"{}"}}"#,
        "x".repeat(16 * 1024 * 1024 + 64)
    );
    let (st, _) = hub
        .call_raw(
            "POST",
            &format!("/api/threads/{tid}/messages"),
            &hub.human,
            over_16_mib,
        )
        .await;
    assert_eq!(st, StatusCode::PAYLOAD_TOO_LARGE);

    // 4. Form answers accept 64,000-char feedback and reject > 16 MiB body with 413.
    let (st, form) = hub
        .call(
            "POST",
            "/api/artifacts",
            &hub.human,
            Some(json!({
                "title": "Feedback Check",
                "kind": "form",
                "payload": {
                    "fields": [{"type": "confirm", "id": "ok", "label": "Ok", "required": true}]
                }
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED, "{form}");
    let fid = form["artifact"]["id"].as_str().unwrap();
    let max_feedback = "f".repeat(64_000);
    let (st, ans) = hub
        .call(
            "POST",
            &format!("/api/artifacts/{fid}/answers"),
            &hub.human,
            Some(json!({
                "server_rev": 0,
                "artifact_rev": 1,
                "answers": {"ok": true},
                "feedback": max_feedback,
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{ans}");

    let over_16_mib_ans = format!(
        r#"{{"server_rev":1,"artifact_rev":1,"answers":{{"ok":true}},"feedback":"{}"}}"#,
        "x".repeat(16 * 1024 * 1024 + 64)
    );
    let (st, _) = hub
        .call_raw(
            "POST",
            &format!("/api/artifacts/{fid}/answers"),
            &hub.human,
            over_16_mib_ans,
        )
        .await;
    assert_eq!(st, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn r1_h1_recover_wal_prefix_does_not_duplicate_ram_buffered_form_answers() {
    let hub = TestHub::new();
    // Force SQLite event_replay to retain fewer events than the 2,048-event RAM ring so
    // `sqlite_through > ram_through` once RAM evicts at least one older event.
    hub.state
        .event_journal
        .set_sqlite_replay_limits(10, 256 * 1024 * 1024);

    let (st, form) = hub
        .call(
            "POST",
            "/api/artifacts",
            &hub.human,
            Some(json!({
                "title": "H1 Replay Dedup Form",
                "kind": "form",
                "payload": {
                    "fields": [{"type": "confirm", "id": "ok", "label": "Ok", "required": true}]
                }
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED, "{form}");
    let fid = form["artifact"]["id"].as_str().unwrap().to_string();

    // Answer #1 will be evicted from BOTH RAM and SQLite after 2,050 filler events.
    let (st, a1) = hub
        .call(
            "POST",
            &format!("/api/artifacts/{fid}/answers"),
            &hub.human,
            Some(json!({
                "server_rev": 0,
                "artifact_rev": 1,
                "answers": {"ok": true},
                "feedback": "first-evicted-from-both",
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{a1}");
    let seq1 = a1["event_seq"].as_u64().unwrap();

    // Publish 10 filler events, then Answer #2 so Answer #2 stays INSIDE the 2,048-event RAM
    // ring while being evicted from the 10-event SQLite event_replay window.
    for i in 0..10u64 {
        hub.state.event_journal.publish(
            ResponseEventKind::AskReplied {
                ask_id: format!("h1-pre-{i}"),
                from: "worker".into(),
                from_handle: None,
                from_label: None,
                reply: "ok".into(),
            },
            100 + i,
        );
    }

    let (st, a2) = hub
        .call(
            "POST",
            &format!("/api/artifacts/{fid}/answers"),
            &hub.human,
            Some(json!({
                "server_rev": 1,
                "artifact_rev": 1,
                "answers": {"ok": true},
                "feedback": "second-in-ram-only",
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{a2}");
    let seq2 = a2["event_seq"].as_u64().unwrap();

    // Push RAM past its 2,048-event capacity so Answer #1 is evicted from RAM (`ram_through >= seq1`)
    // while Answer #2 remains in RAM (`seq2 > ram_through`) and SQLite only retains the last 10 events.
    for i in 0..2040u64 {
        hub.state.event_journal.publish(
            ResponseEventKind::AskReplied {
                ask_id: format!("h1-post-{i}"),
                from: "worker".into(),
                from_handle: None,
                from_label: None,
                reply: "ok".into(),
            },
            200 + i,
        );
    }

    // Replaying all answers since 0 must return [seq1, seq2] with ZERO duplicates and has_more=false.
    let (st, batch_all) = hub
        .call(
            "GET",
            &format!("/api/events/replay?artifact_id={fid}&since=0&limit=10"),
            &hub.human,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{batch_all}");
    let seqs: Vec<u64> = batch_all["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["seq"].as_u64().unwrap())
        .collect();
    assert_eq!(seqs, vec![seq1, seq2], "must not duplicate RAM-buffered answer: {batch_all}");
    assert_eq!(batch_all["has_more"], false, "{batch_all}");

    // Replaying with limit=1 after seq1 must return [seq2] with has_more=false (not duplicated!).
    let (st, batch_one) = hub
        .call(
            "GET",
            &format!("/api/events/replay?artifact_id={fid}&since={seq1}&limit=1"),
            &hub.human,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{batch_one}");
    let one_seqs: Vec<u64> = batch_one["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["seq"].as_u64().unwrap())
        .collect();
    assert_eq!(one_seqs, vec![seq2], "{batch_one}");
    assert_eq!(batch_one["has_more"], false, "false has_more from duplicate answer: {batch_one}");
}
