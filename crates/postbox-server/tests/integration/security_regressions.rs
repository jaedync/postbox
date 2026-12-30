//! Security regression suite verifying every Opus adversarial finding in `secfix-auth-fed`:
//! - C1: Fail-closed `/api/*` auth, `/api/rpc` principal binding, `/api/peers/inbox/{peer}` auth.
//! - C2: Fail-closed thread/search/peer/SSE/wait reads & writes, `SetSubscription` binding,
//!   browser SSE `?ticket=` auth, exact `/api/threads/{id}/keep` scope check, `ThreadSummary.artifact_id`.
//! - H1 / M8: Durable SQLite scoped tokens surviving daemon restarts + listing/revocation of all tokens.
//! - H5: Device-code phishing guard (scope capped at `agent`, `principal_id` ignored, pending inspect,
//!   explicit human scope override required).
//! - H6: SSRF host/IP blocking, human-only remote endpoints, peer ownership protection,
//!   `reply_endpoint` allowlist enforcement.
//! - M1: Duplicate active `correlation_id` rejected with `409 Conflict` without killing first waiter.
//! - M7: Agent `from` identity bound to token `principal_id` across peer relay endpoints.

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use postbox_core::{Config, Principal};
use postbox_server::{router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

struct Harness {
    app: axum::Router,
    state: Arc<AppState>,
    human: String,
    agent1: String,
    agent2: String,
    bob: String,
    read: String,
    keep: String,
}

fn build_app(store: Store) -> (axum::Router, Arc<AppState>) {
    let state = AppState::new(store);
    (router(Arc::clone(&state)), state)
}

async fn call(
    app: &axum::Router,
    method: &str,
    uri: &str,
    tok: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut b = Request::builder().method(method).uri(uri);
    if let Some(t) = tok {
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
    let val = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()));
    (status, val)
}

impl Harness {
    fn new() -> Self {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let human = store
            .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
            .unwrap();
        let agent1 = store
            .issue_token(&Principal::Agent { id: "worker-1".into() }, "pi1", 1)
            .unwrap();
        let agent2 = store
            .issue_token(&Principal::Agent { id: "worker-2".into() }, "pi2", 1)
            .unwrap();
        let bob = store
            .issue_token(&Principal::Agent { id: "bob".into() }, "bob", 1)
            .unwrap();
        let (_, read) = store
            .issue_scoped_token("read", "reader-1", "viewer", 1)
            .unwrap();
        let (_, keep) = store
            .issue_scoped_token("keep", "keeper-1", "keeper", 1)
            .unwrap();
        let (app, state) = build_app(store);
        Self {
            app,
            state,
            human,
            agent1,
            agent2,
            bob,
            read,
            keep,
        }
    }

    async fn req(
        &self,
        method: &str,
        uri: &str,
        tok: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        call(&self.app, method, uri, tok, body).await
    }
}

#[tokio::test]
async fn c1_c2_fail_closed_api_routes_and_allowlist() {
    let h = Harness::new();

    // Non-allowlisted `/api/*` routes MUST return 401 when unauthenticated.
    for (method, uri, body) in [
        ("GET", "/api/threads", None),
        ("POST", "/api/threads", Some(json!({"slug":"s","title":"t"}))),
        (
            "POST",
            "/api/threads/t1/command",
            Some(json!({"action":"set_subscription","agent":"worker-1","mode":"silent"})),
        ),
        (
            "POST",
            "/api/threads/t1/messages",
            Some(json!({"kind":"note","body":"anon"})),
        ),
        ("POST", "/api/threads/t1/keep", None),
        ("GET", "/api/search?q=test", None),
        ("POST", "/api/rpc", Some(json!({"op":"ping"}))),
        ("GET", "/api/events", None),
        ("GET", "/api/wait?timeout_ms=10", None),
        ("POST", "/api/events/ticket", None),
        ("GET", "/api/tokens", None),
        ("POST", "/api/tokens", Some(json!({"scope":"read","label":"x"}))),
        ("DELETE", "/api/tokens/id1", None),
        ("GET", "/api/auth/device/pending/ABCD-1234", None),
        (
            "POST",
            "/api/auth/device/approve",
            Some(json!({"user_code":"ABCD-1234"})),
        ),
        (
            "POST",
            "/api/auth/device/deny",
            Some(json!({"user_code":"ABCD-1234"})),
        ),
        ("GET", "/api/peers", None),
        (
            "POST",
            "/api/peers/register",
            Some(json!({"peer":"bob@m1"})),
        ),
        (
            "POST",
            "/api/peers/send",
            Some(json!({"from":"a@m1","to":"b@m1","text":"hi"})),
        ),
        (
            "POST",
            "/api/peers/ask",
            Some(json!({"from":"a@m1","to":"b@m1","text":"hi","timeout_ms":10})),
        ),
        (
            "POST",
            "/api/peers/reply",
            Some(json!({"correlation_id":"c1","from":"b@m1","text":"ok"})),
        ),
        ("GET", "/api/peers/inbox/bob@m1", None),
        ("POST", "/api/peers/inbox/bob@m1", None),
        (
            "POST",
            "/api/federation/forward",
            Some(json!({"kind":"peer_send","correlation_id":"c","from":"a","to":"b","text":"x"})),
        ),
        (
            "POST",
            "/api/artifacts",
            Some(json!({"title":"t","kind":"markdown","body":"hi"})),
        ),
        (
            "POST",
            "/api/artifacts/a1/answers",
            Some(json!({"expected_rev":0,"answers":{}})),
        ),
        (
            "POST",
            "/api/artifacts/a1/comments",
            Some(json!({"anchor_kind":"artifact","anchor_target":"root","body":"hi"})),
        ),
        (
            "POST",
            "/api/artifacts/a1/hunks/f0-h0/review",
            Some(json!({"action":"accept"})),
        ),
        (
            "POST",
            "/api/artifacts/a1/gallery/g1/decide",
            Some(json!({"action":"pick"})),
        ),
        (
            "POST",
            "/api/push/subscriptions",
            Some(json!({"endpoint":"https://example.org/p","p256dh":"k","auth_key":"a"})),
        ),
        ("DELETE", "/api/push/subscriptions/s1", None),
    ] {
        let (st, v) = h.req(method, uri, None, body).await;
        assert_eq!(
            st,
            StatusCode::UNAUTHORIZED,
            "{method} {uri} must fail closed with 401 when unauthenticated, got {st}: {v}"
        );
    }

    // Explicit public allowlist remains reachable.
    let (st, _) = h.req("GET", "/healthz", None, None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = h.req("GET", "/api/artifacts", None, None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = h
        .req("POST", "/api/auth/device/start", None, Some(json!({"label":"ok"})))
        .await;
    assert_eq!(st, StatusCode::OK);
}

#[tokio::test]
async fn c1_rpc_and_peer_inbox_enforce_principal_binding() {
    let h = Harness::new();

    // Agent 1 cannot send RPC as `owner` (403).
    let (st, _) = h
        .req(
            "POST",
            "/api/rpc",
            Some(&h.agent1),
            Some(json!({"op":"send","from":"owner","to":"bob","text":"forged"})),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Agent 1 sends RPC as itself (200).
    let (st, _) = h
        .req(
            "POST",
            "/api/rpc",
            Some(&h.agent1),
            Some(json!({"op":"send","from":"worker-1","to":"bob","text":"legit"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // Agent 2 cannot poll bob's inbox via /api/rpc (403).
    let (st, _) = h
        .req(
            "POST",
            "/api/rpc",
            Some(&h.agent2),
            Some(json!({"op":"poll_inbox","peer":"bob"})),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Bob drains its own inbox via /api/rpc (200).
    let (st, v) = h
        .req(
            "POST",
            "/api/rpc",
            Some(&h.bob),
            Some(json!({"op":"poll_inbox","peer":"bob"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["messages"][0]["text"], "legit");

    // Peer relay inbox: send to bob@m1; unauth -> 401, worker-2 -> 403, bob -> 200 (GET and POST).
    let (st, _) = h
        .req(
            "POST",
            "/api/peers/send",
            Some(&h.agent1),
            Some(json!({"from":"worker-1@m1","to":"bob@m1","text":"secret rotation"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = h.req("GET", "/api/peers/inbox/bob@m1", None, None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    let (st, _) = h
        .req("POST", "/api/peers/inbox/bob@m1", Some(&h.agent2), None)
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = h
        .req("GET", "/api/peers/inbox/bob@m1", Some(&h.read), None)
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Legitimate recipient `bob` reads via POST /api/peers/inbox/bob@m1.
    let (st, v) = h
        .req("POST", "/api/peers/inbox/bob@m1", Some(&h.bob), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v[0]["text"], "secret rotation");
}

#[tokio::test]
async fn c2_subscription_binding_keep_scope_sse_ticket_and_thread_artifact_id() {
    let h = Harness::new();

    // Create thread with worker-1 subscribed.
    let (st, t) = h
        .req(
            "POST",
            "/api/threads",
            Some(&h.agent1),
            Some(json!({"slug":"rel","title":"Release plan","subscribers":[["worker-1","wake"]]})),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = t["id"].as_str().unwrap().to_string();

    // Agent 2 cannot silence worker-1's subscription (403).
    let (st, _) = h
        .req(
            "POST",
            &format!("/api/threads/{tid}/command"),
            Some(&h.agent2),
            Some(json!({"action":"set_subscription","agent":"worker-1","mode":"silent"})),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Agent 1 can update its own subscription (200), and human can update any (200).
    let (st, _) = h
        .req(
            "POST",
            &format!("/api/threads/{tid}/command"),
            Some(&h.agent1),
            Some(json!({"action":"set_subscription","agent":"worker-1","mode":"digest"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = h
        .req(
            "POST",
            &format!("/api/threads/{tid}/command"),
            Some(&h.human),
            Some(json!({"action":"set_subscription","agent":"worker-1","mode":"wake"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // P10 keep-scope exact route check: `DELETE /api/push/subscriptions/pin` MUST be 403, not 404.
    let (st, _) = h
        .req("DELETE", "/api/push/subscriptions/pin", Some(&h.keep), None)
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = h
        .req("POST", &format!("/api/threads/{tid}/keep"), Some(&h.keep), None)
        .await;
    assert_eq!(st, StatusCode::OK);

    // Publish an artifact linked to `tid` and verify `GET /api/threads` returns `artifact_id` (H7 support).
    let (st, art) = h
        .req(
            "POST",
            "/api/artifacts",
            Some(&h.agent1),
            Some(json!({"title":"Linked doc","kind":"markdown","body":"hello","thread_id":tid})),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let aid = art["artifact"]["id"].as_str().unwrap().to_string();

    let (st, threads) = h.req("GET", "/api/threads", Some(&h.read), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(threads[0]["artifact_id"], aid);

    // Browser SSE ticket auth: read token can mint ticket and connect to /api/wait and /api/events.
    let (st, ticket_resp) = h
        .req("POST", "/api/events/ticket", Some(&h.read), None)
        .await;
    assert_eq!(st, StatusCode::OK, "{ticket_resp}");
    let ticket = ticket_resp["ticket"].as_str().unwrap().to_string();

    // Ticket works on /api/wait (replays thread_created or times out with 408, never 401).
    let (st, _) = h
        .req(
            "GET",
            &format!("/api/wait?since=0&timeout_ms=20&ticket={ticket}"),
            None,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // PB-B04: tickets are single-use, so mint a fresh ticket for /api/events.
    let (st, ticket2_resp) = h
        .req("POST", "/api/events/ticket", Some(&h.read), None)
        .await;
    assert_eq!(st, StatusCode::OK, "{ticket2_resp}");
    let ticket2 = ticket2_resp["ticket"].as_str().unwrap().to_string();

    // Fresh ticket works on /api/events (returns 200 SSE stream).
    let sse_req = Request::builder()
        .uri(format!("/api/events?ticket={ticket2}"))
        .body(Body::empty())
        .unwrap();
    let sse_resp = h.app.clone().oneshot(sse_req).await.unwrap();
    assert_eq!(sse_resp.status(), StatusCode::OK);

    // Invalid ticket returns 401; valid ticket CANNOT authenticate /api/threads.
    let (st, _) = h
        .req("GET", "/api/wait?timeout_ms=10&ticket=tkt_bogus", None, None)
        .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    let (st, _) = h
        .req("GET", &format!("/api/threads?ticket={ticket}"), None, None)
        .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn h1_m8_tokens_persist_across_restart_and_bootstrap_token_is_revocable() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("postbox.db");
    let human_tok = {
        let mut s = Store::open(&db, Config::default()).unwrap();
        s.issue_token(&Principal::Human { id: "owner".into() }, "bootstrap", 1)
            .unwrap()
    };

    let (minted_agent, device_tok, bootstrap_id) = {
        let (app, _) = build_app(Store::open(&db, Config::default()).unwrap());
        let (st, v) = call(
            &app,
            "POST",
            "/api/tokens",
            Some(&human_tok),
            Some(json!({"scope":"agent","label":"w1"})),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED);
        let minted_agent = v["token"].as_str().unwrap().to_string();

        // Also mint a device-code token.
        let (_, started) = call(
            &app,
            "POST",
            "/api/auth/device/start",
            None,
            Some(json!({"scope":"read","label":"tablet"})),
        )
        .await;
        let uc = started["user_code"].as_str().unwrap();
        let dc = started["device_code"].as_str().unwrap();
        let (st, _) = call(
            &app,
            "POST",
            "/api/auth/device/approve",
            Some(&human_tok),
            Some(json!({"user_code": uc})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let (_, polled) = call(
            &app,
            "POST",
            "/api/auth/device/poll",
            None,
            Some(json!({"device_code": dc})),
        )
        .await;
        let device_tok = polled["token"].as_str().unwrap().to_string();

        // GET /api/tokens includes bootstrap token + minted agent + device read = 3.
        let (st, list) = call(&app, "GET", "/api/tokens", Some(&human_tok), None).await;
        assert_eq!(st, StatusCode::OK);
        let arr = list.as_array().unwrap();
        assert_eq!(arr.len(), 3, "all tokens must appear: {list}");
        let bootstrap_id = arr
            .iter()
            .find(|t| t["label"] == "bootstrap")
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        (minted_agent, device_tok, bootstrap_id)
    };

    // Simulate daemon restart: brand new AppState over the same SQLite DB file.
    let (app, _) = build_app(Store::open(&db, Config::default()).unwrap());
    let (st, _) = call(
        &app,
        "POST",
        "/api/threads",
        Some(&minted_agent),
        Some(json!({"slug":"after-restart","title":"Persisted"})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "minted agent token must survive restart");

    let (st, _) = call(&app, "GET", "/api/threads", Some(&device_tok), None).await;
    assert_eq!(st, StatusCode::OK, "device token must survive restart");

    // Revoke the bootstrap human token itself and verify revocation persists across another restart.
    let (st, _) = call(
        &app,
        "DELETE",
        &format!("/api/tokens/{bootstrap_id}"),
        Some(&human_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (app_after_revoke, _) = build_app(Store::open(&db, Config::default()).unwrap());
    let (st, _) = call(&app_after_revoke, "GET", "/api/tokens", Some(&human_tok), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn h5_device_code_phishing_guard_caps_scope_and_ignores_principal_id() {
    let h = Harness::new();

    // Attacker requests scope=human and principal_id=owner without a token.
    let (st, started) = h
        .req(
            "POST",
            "/api/auth/device/start",
            None,
            Some(json!({"scope":"human","label":"worker-7","principal_id":"owner"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{started}");
    assert_eq!(started["scope"], "agent", "device_start must cap human -> agent");
    let uc = started["user_code"].as_str().unwrap().to_string();
    let dc = started["device_code"].as_str().unwrap().to_string();

    // Pending inspection endpoint is human-only.
    let (st, _) = h
        .req("GET", &format!("/api/auth/device/pending/{uc}"), Some(&h.agent1), None)
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, pending) = h
        .req("GET", &format!("/api/auth/device/pending/{uc}"), Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK, "{pending}");
    assert_eq!(pending["requested_scope"], "agent");
    assert_eq!(pending["label"], "worker-7");
    assert!(pending["created_at"].as_u64().is_some());
    assert!(pending["expires_at"].as_u64().is_some());

    // Human approves WITHOUT passing explicit `scope: "human"`.
    let (st, approved) = h
        .req(
            "POST",
            "/api/auth/device/approve",
            Some(&h.human),
            Some(json!({"user_code": uc})),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{approved}");
    assert_eq!(approved["scope"], "agent");
    assert_ne!(approved["principal_id"], "owner");

    let (_, polled) = h
        .req(
            "POST",
            "/api/auth/device/poll",
            None,
            Some(json!({"device_code": dc})),
        )
        .await;
    assert_eq!(polled["scope"], "agent");
    let issued = polled["token"].as_str().unwrap();

    // Issued token MUST NOT be able to mint tokens (not human).
    let (st, _) = h
        .req(
            "POST",
            "/api/tokens",
            Some(issued),
            Some(json!({"scope":"human","label":"persist"})),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Explicit `scope: "human"` from human approver DOES grant human scope.
    let (_, s2) = h
        .req("POST", "/api/auth/device/start", None, Some(json!({"label":"ipad"})))
        .await;
    let uc2 = s2["user_code"].as_str().unwrap();
    let dc2 = s2["device_code"].as_str().unwrap();
    let (st, a2) = h
        .req(
            "POST",
            "/api/auth/device/approve",
            Some(&h.human),
            Some(json!({"user_code": uc2, "scope": "human", "principal_id": "ipad-owner"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{a2}");
    assert_eq!(a2["scope"], "human");
    let (_, p2) = h
        .req("POST", "/api/auth/device/poll", None, Some(json!({"device_code": dc2})))
        .await;
    assert_eq!(p2["scope"], "human");
}

#[tokio::test]
async fn h6_ssrf_peer_hijack_and_reply_endpoint_are_blocked() {
    let h = Harness::new();

    // Agent cannot register a remote HTTP endpoint at all (403).
    let (st, _) = h
        .req(
            "POST",
            "/api/peers/register",
            Some(&h.agent1),
            Some(json!({"peer":"bob@m2","endpoint":"http://93.184.216.34:7740","bearer_token":"pbx_x"})),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Agent 1 registers local peer; Agent 2 cannot hijack/overwrite it (403).
    let (st, _) = h
        .req(
            "POST",
            "/api/peers/register",
            Some(&h.agent1),
            Some(json!({"peer":"worker-1@m1","cwd":"/work"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = h
        .req(
            "POST",
            "/api/peers/register",
            Some(&h.agent2),
            Some(json!({"peer":"worker-1@m1","cwd":"/hijacked"})),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Even a human token cannot register loopback, RFC1918, link-local, CGNAT, or query-smuggled endpoints
    // when POSTBOX_ALLOW_LOCAL_FEDERATION is not set.
    for bad_ep in [
        "http://127.0.0.1:7740",
        "http://localhost:7740",
        "http://169.254.169.254/latest/meta-data",
        "http://10.0.0.1:7740",
        "http://192.168.1.5:7740",
        "http://100.64.1.5:7740",
        "http://[::1]:7740",
        "http://93.184.216.34:7740/admin?x=",
    ] {
        let (st, v) = h
            .req(
                "POST",
                "/api/peers/register",
                Some(&h.human),
                Some(json!({"peer":"ssrf@m2","endpoint":bad_ep,"bearer_token":"pbx_x"})),
            )
            .await;
        assert!(
            st == StatusCode::FORBIDDEN || st == StatusCode::BAD_REQUEST,
            "endpoint `{bad_ep}` must be rejected, got {st}: {v}"
        );
    }

    // Arbitrary unregistered `reply_endpoint` on /api/federation/forward is rejected with 403.
    let (st, _) = h
        .req(
            "POST",
            "/api/federation/forward",
            Some(&h.human),
            Some(json!({
                "kind": "peer_ask",
                "correlation_id": "fwd-ssrf-1",
                "from": "alpha@m1",
                "to": "bob@m2",
                "text": "hi",
                "reply_endpoint": "http://93.184.216.34:7740"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn m1_duplicate_correlation_id_returns_409_and_preserves_first_waiter() {
    let h = Arc::new(Harness::new());
    let h1 = Arc::clone(&h);
    let first = tokio::spawn(async move {
        h1.req(
            "POST",
            "/api/peers/ask",
            Some(&h1.agent1),
            Some(json!({"from":"worker-1@m1","to":"bob@m1","text":"q1","correlation_id":"c-dup","timeout_ms":3000})),
        )
        .await
    });
    let active_deadline = std::time::Instant::now() + Duration::from_secs(2);
    loop {
        if h.state.liveness.active_wait_edges() >= 1 {
            break;
        }
        assert!(
            std::time::Instant::now() < active_deadline,
            "first ask did not register active wait edge"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Second concurrent ask with the same correlation_id MUST fail with 409 Conflict.
    let (st2, _) = h
        .req(
            "POST",
            "/api/peers/ask",
            Some(&h.agent2),
            Some(json!({"from":"worker-2@m1","to":"bob@m1","text":"q2","correlation_id":"c-dup","timeout_ms":3000})),
        )
        .await;
    assert_eq!(st2, StatusCode::CONFLICT);

    // Bob replies to c-dup -> FIRST waiter receives its reply cleanly.
    let (st_rep, _) = h
        .req(
            "POST",
            "/api/peers/reply",
            Some(&h.bob),
            Some(json!({"correlation_id":"c-dup","from":"bob@m1","text":"answer for q1"})),
        )
        .await;
    assert_eq!(st_rep, StatusCode::OK);

    let (st1, v1) = first.await.unwrap();
    assert_eq!(st1, StatusCode::OK);
    assert_eq!(v1["reply"], "answer for q1");
}

/// An ask belongs to the peer that it names. Every way to answer it must refuse another agent, and
/// the refused answer must leave the ask open for its target.
#[tokio::test]
async fn an_agent_cannot_answer_an_ask_that_was_sent_to_another_agent() {
    let h = Harness::new();
    let ask = |id: &str| json!({"from":"worker-1@m1","to":"bob@m1","text":"deploy?","correlation_id":id,"wait":false});
    let answer = |id: &str, from: &str| json!({"correlation_id":id,"from":from,"text":"forged"});
    for (id, uri, forged) in [
        ("over-http", "/api/peers/reply", answer("over-http", "worker-2@m1")),
        ("over-rpc", "/api/rpc", json!({"op":"reply","ask_id":"over-rpc","from":"worker-2@m1","text":"forged"})),
        ("over-relay", "/api/federation/forward", {
            let mut envelope = answer("over-relay", "bob@m1");
            envelope["kind"] = json!("peer_reply");
            envelope
        }),
    ] {
        let (st, v) = h.req("POST", "/api/peers/ask", Some(&h.agent1), Some(ask(id))).await;
        assert_eq!(st, StatusCode::ACCEPTED, "{v}");
        let (st, v) = h.req("POST", uri, Some(&h.agent2), Some(forged)).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "worker-2 answered bob's ask {id}: {v}");
        let (st, v) = h.req("POST", "/api/peers/reply", Some(&h.bob), Some(answer(id, "bob@m1"))).await;
        assert_eq!(st, StatusCode::OK, "the target can still answer {id}: {v}");
    }
}

/// The hub that got an ask from another hub keeps a reply route. A refused answer must not use it up.
#[tokio::test]
async fn an_agent_cannot_answer_an_ask_that_another_hub_sent_to_another_agent() {
    let h = Harness::new();
    let ask = json!({"kind":"peer_ask","correlation_id":"r1","from":"far@m9","to":"bob@m1","text":"deploy?"});
    let (st, v) = h.req("POST", "/api/federation/forward", Some(&h.human), Some(ask)).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let answer = |from: &str| Some(json!({"correlation_id":"r1","from":from,"text":"yes"}));
    let (st, v) = h.req("POST", "/api/peers/reply", Some(&h.agent2), answer("worker-2@m1")).await;
    assert_eq!(st, StatusCode::FORBIDDEN, "{v}");
    let ask = json!({"kind":"peer_ask","correlation_id":"r1","from":"far@m9","to":"bob@m1","text":"again?"});
    let (st, v) = h.req("POST", "/api/federation/forward", Some(&h.human), Some(ask)).await;
    assert_eq!(st, StatusCode::CONFLICT, "the reply route is gone: {v}");
}

/// A tool can name a peer without its machine. The clients of that name take the ask, so they answer it.
#[tokio::test]
async fn the_owner_of_a_short_name_answers_an_ask_for_that_name() {
    let h = Harness::new();
    let (st, v) = h.req("POST", "/api/peers/register", Some(&h.agent1), Some(json!({"peer":"carol@m1"}))).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    for (id, uri) in [("s1", "/api/peers/reply"), ("s2", "/api/rpc")] {
        let ask = json!({"from":"worker-2@m1","to":"carol","text":"ready?","correlation_id":id,"wait":false});
        let (st, v) = h.req("POST", "/api/peers/ask", Some(&h.agent2), Some(ask)).await;
        assert_eq!(st, StatusCode::ACCEPTED, "{v}");
        let answer = |from: &str| Some(json!({"op":"reply","ask_id":id,"correlation_id":id,"from":from,"text":"yes"}));
        let (st, v) = h.req("POST", uri, Some(&h.bob), answer("bob@m1")).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{id}: {v}");
        let (st, v) = h.req("POST", uri, Some(&h.agent1), answer("carol@m1")).await;
        assert_eq!(st, StatusCode::OK, "{id}: {v}");
    }
}

/// An ask id belongs to its first asker. A second ask with the same id could move the first one,
/// which waits through a restart, to another target.
#[tokio::test]
async fn an_agent_cannot_reuse_the_id_of_an_ask_from_another_agent() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("postbox.db");
    let open = || Store::open(&path, Config::default()).unwrap();
    let mut store = open();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "owner", 1)
        .unwrap();
    let mut issue = |id: &str| store.issue_token(&Principal::Agent { id: id.into() }, id, 1).unwrap();
    let (asker, other, bob) = (issue("worker-1"), issue("worker-2"), issue("bob"));
    let (app, state) = build_app(store);
    let ask = |from: &str, to: &str| json!({"from":from,"to":to,"text":"?","correlation_id":"c1","wait":false});
    let (st, v) = call(&app, "POST", "/api/peers/ask", Some(&asker), Some(ask("worker-1@m1", "bob@m1"))).await;
    assert_eq!(st, StatusCode::ACCEPTED, "{v}");
    drop((app, state));

    let (app, _state) = build_app(open());
    let mut relayed = ask("far@m9", "worker-2@m2");
    relayed["kind"] = json!("peer_ask");
    let (st, v) = call(&app, "POST", "/api/peers/ask", Some(&other), Some(ask("worker-2@m1", "worker-2@m2"))).await;
    assert_eq!(st, StatusCode::CONFLICT, "/api/peers/ask: {v}");
    // PB-B01: Ordinary agent cannot call /api/federation/forward at all (403); even a Human
    // relay cannot reuse the correlation_id of an existing ask (409).
    let (st, v) = call(&app, "POST", "/api/federation/forward", Some(&other), Some(relayed.clone())).await;
    assert_eq!(st, StatusCode::FORBIDDEN, "/api/federation/forward by agent: {v}");
    let (st, v) = call(&app, "POST", "/api/federation/forward", Some(&human), Some(relayed)).await;
    assert_eq!(st, StatusCode::CONFLICT, "/api/federation/forward by human: {v}");
    let (st, v) = call(&app, "POST", "/api/peers/ask", Some(&asker), Some(ask("worker-1@m1", "bob@m1"))).await;
    assert_eq!(st, StatusCode::ACCEPTED, "the first asker can ask again: {v}");
    let answer = json!({"correlation_id":"c1","from":"bob@m1","text":"yes"});
    let (st, v) = call(&app, "POST", "/api/peers/reply", Some(&bob), Some(answer)).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let (st, v) = call(&app, "POST", "/api/peers/ask", Some(&other), Some(ask("worker-2@m1", "bob@m1"))).await;
    assert_eq!(st, StatusCode::CONFLICT, "bob can still answer the first text with this id: {v}");
}

/// The reply route of an ask from another hub is known by its id. A local ask with that id would
/// take the answer, and the inbox would leave the ask out when the local one ends.
#[tokio::test]
async fn a_local_ask_cannot_take_the_id_of_an_ask_from_another_hub() {
    let h = Harness::new();
    let relayed = json!({"kind":"peer_ask","correlation_id":"dup","from":"far@m9","to":"bob@m1","text":"deploy?"});
    let (st, v) = h.req("POST", "/api/federation/forward", Some(&h.human), Some(relayed)).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let ask = json!({"from":"worker-2@m1","to":"worker-1@m1","text":"?","correlation_id":"dup","timeout_ms":20});
    let (st, v) = h.req("POST", "/api/peers/ask", Some(&h.agent2), Some(ask)).await;
    assert_eq!(st, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["code"], "duplicate_ask_id", "{v}");
    let (_, inbox) = h.req("GET", "/api/peers/inbox/bob@m1", Some(&h.bob), None).await;
    assert_eq!(inbox[0]["text"], "deploy?", "{inbox}");
}

/// The inbox leaves out asks that ended. An ask from another hub must not look like one of them.
#[tokio::test]
async fn an_ask_from_another_hub_is_refused_or_delivered_but_never_lost() {
    let h = Harness::new();
    let ask = json!({"from":"worker-1@m1","to":"bob@m1","text":"first","correlation_id":"status","timeout_ms":20});
    let (st, _) = h.req("POST", "/api/peers/ask", Some(&h.agent1), Some(ask)).await;
    assert_eq!(st, StatusCode::GATEWAY_TIMEOUT);
    for (id, expected) in [("status", StatusCode::CONFLICT), ("other", StatusCode::OK)] {
        let relayed = json!({"kind":"peer_ask","from":"far@m9","to":"bob@m1","text":id,"correlation_id":id});
        let (st, v) = h.req("POST", "/api/federation/forward", Some(&h.human), Some(relayed)).await;
        assert_eq!(st, expected, "{v}");
    }
    let (_, inbox) = h.req("GET", "/api/peers/inbox/bob@m1", Some(&h.bob), None).await;
    assert_eq!(inbox.as_array().unwrap().len(), 1, "{inbox}");
    assert_eq!(inbox[0]["text"], "other");
}

/// The relay between hubs must not let an ordinary agent speak for local OR remote peers.
#[tokio::test]
async fn an_agent_cannot_speak_for_a_local_peer_through_the_relay() {
    let h = Harness::new();
    let (st, v) = h.req("POST", "/api/peers/register", Some(&h.bob), Some(json!({"peer":"bob@m1"}))).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    for kind in ["peer_send", "peer_ask"] {
        let message = |from: &str| {
            Some(json!({"kind":kind,"correlation_id":from,"from":from,"to":"worker-1@m1","text":"hi"}))
        };
        for forged in ["bob@m1", "bob", "far@m9"] {
            let (st, v) = h.req("POST", "/api/federation/forward", Some(&h.agent2), message(forged)).await;
            assert_eq!(st, StatusCode::FORBIDDEN, "{kind} from {forged}: {v}");
        }
    }
}

/// After a restart only the activity log knows the ask. A waiting subscriber still takes a reply,
/// so the target check must read the log.
#[tokio::test]
async fn an_agent_cannot_answer_an_ask_from_before_a_restart_for_another_agent() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("postbox.db");
    let open = || Store::open(&path, Config::default()).unwrap();
    let mut store = open();
    let mut issue = |id: &str| store.issue_token(&Principal::Agent { id: id.into() }, id, 1).unwrap();
    let (asker, other, bob) = (issue("worker-1"), issue("worker-2"), issue("bob"));
    let (app, state) = build_app(store);
    let ask = json!({"from":"worker-1@m1","to":"bob@m1","text":"deploy?","correlation_id":"c1","wait":false});
    let (st, v) = call(&app, "POST", "/api/peers/ask", Some(&asker), Some(ask)).await;
    assert_eq!(st, StatusCode::ACCEPTED, "{v}");
    drop((app, state));

    let (app, state) = build_app(open());
    let _watcher = state.event_journal.subscribe(
        postbox_server::events::SubscriptionTarget::Ask { ask_id: "c1".into() },
        None,
    );
    let answer = |from: &str| Some(json!({"correlation_id":"c1","from":from,"text":"yes"}));
    let (st, v) = call(&app, "POST", "/api/peers/reply", Some(&other), answer("worker-2@m1")).await;
    assert_eq!(st, StatusCode::FORBIDDEN, "{v}");
    let (st, v) = call(&app, "POST", "/api/peers/reply", Some(&bob), answer("bob@m1")).await;
    assert_eq!(st, StatusCode::OK, "{v}");
}

/// A session that only sends heartbeats shows its folder in the peer list from the first one.
#[tokio::test]
async fn a_first_heartbeat_records_the_folder_of_the_session() {
    let h = Harness::new();
    let beat = Some(json!({"peer":"bob@m1","cwd":" /srv/app "}));
    let (st, v) = h.req("POST", "/api/peers/heartbeat", Some(&h.bob), beat).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let (_, peers) = h.req("GET", "/api/peers", Some(&h.bob), None).await;
    let list = peers.as_array().or_else(|| peers["peers"].as_array()).unwrap();
    assert_eq!(list[0]["cwd"], "/srv/app", "{peers}");
}

/// An ask that ended is not work for its target: a reply to it gets 404.
#[tokio::test]
async fn an_ask_that_timed_out_leaves_the_inbox_of_its_target() {
    let h = Harness::new();
    let ask = |id: &str, ms: u64| Some(json!({"from":"worker-1@m1","to":"bob@m1","text":id,"correlation_id":id,"timeout_ms":ms,"wait":ms < 100}));
    let (st, _) = h.req("POST", "/api/peers/ask", Some(&h.agent1), ask("late", 20)).await;
    assert_eq!(st, StatusCode::GATEWAY_TIMEOUT);
    let (st, _) = h.req("POST", "/api/peers/ask", Some(&h.agent1), ask("open", 60_000)).await;
    assert_eq!(st, StatusCode::ACCEPTED);
    let (st, _) = h.req("POST", "/api/rpc", Some(&h.agent1), Some(json!({"op":"ask","from":"worker-1@m1","to":"bob","text":"socket","timeout_ms":20}))).await;
    assert_eq!(st, StatusCode::OK);
    let (_, inbox) = h.req("GET", "/api/peers/inbox/bob@m1", Some(&h.bob), None).await;
    let texts: Vec<_> = inbox.as_array().unwrap().iter().map(|m| m["text"].as_str().unwrap()).collect();
    assert_eq!(texts, ["open"]);
    let (_, polled) = h.req("POST", "/api/rpc", Some(&h.bob), Some(json!({"op":"poll_inbox","peer":"bob"}))).await;
    assert_eq!(polled["messages"], json!([]), "{polled}");
}

#[tokio::test]
async fn m7_agent_cannot_impersonate_from_on_peer_relay() {
    let h = Harness::new();

    for (uri, body) in [
        (
            "/api/peers/send",
            json!({"from":"bob@m1","to":"worker-2@m1","text":"forged"}),
        ),
        (
            "/api/peers/ask",
            json!({"from":"owner@m1","to":"bob@m1","text":"forged","timeout_ms":50}),
        ),
        (
            "/api/peers/reply",
            json!({"correlation_id":"c-any","from":"bob@m1","text":"forged"}),
        ),
    ] {
        let (st, v) = h.req("POST", uri, Some(&h.agent1), Some(body)).await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "worker-1 impersonating another `from` on {uri} must get 403, got {st}: {v}"
        );
    }

    // Sending with matching identity succeeds.
    let (st, _) = h
        .req(
            "POST",
            "/api/peers/send",
            Some(&h.agent1),
            Some(json!({"from":"worker-1@m1","to":"bob@m1","text":"authentic"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
}

#[tokio::test]
async fn m5_bounded_inboxes_device_codes_and_sse_ticket_caps() {
    let h = Harness::new();

    // 1. Peer relay inbox holds MAX_INBOX_MESSAGES_PER_PEER (4,096) and returns 429 on overflow
    //    without dropping the oldest unread message.
    let cap = postbox_server::MAX_INBOX_MESSAGES_PER_PEER;
    for i in 0..cap {
        let (st, _) = h
            .req(
                "POST",
                "/api/peers/send",
                Some(&h.agent1),
                Some(json!({"from":"worker-1@m1","to":"bob@m1","text":format!("msg-{i}")})),
            )
            .await;
        assert_eq!(st, StatusCode::OK);
    }
    let (st, _) = h
        .req(
            "POST",
            "/api/peers/send",
            Some(&h.agent1),
            Some(json!({"from":"worker-1@m1","to":"bob@m1","text":"overflow"})),
        )
        .await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS);
    let (st, inbox) = h
        .req("POST", "/api/peers/inbox/bob@m1", Some(&h.bob), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    let msgs = inbox.as_array().unwrap();
    assert_eq!(msgs.len(), cap, "federation inbox must cap at {cap} messages");
    assert_eq!(msgs.first().unwrap()["text"], "msg-0");
    assert_eq!(msgs.last().unwrap()["text"], format!("msg-{}", cap - 1));

    // 2. Local RPC broker inbox holds MAX_INBOX_MESSAGES_PER_PEER (4,096) and returns `inbox_full`
    //    on overflow without dropping the oldest unread message.
    for i in 0..cap {
        let (st, body) = h
            .req(
                "POST",
                "/api/rpc",
                Some(&h.agent1),
                Some(json!({"op":"send","from":"worker-1","to":"bob","text":format!("rpc-{i}")})),
            )
            .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["status"], "ok", "rpc send #{i}: {body}");
    }
    let (st, over_rpc) = h
        .req(
            "POST",
            "/api/rpc",
            Some(&h.agent1),
            Some(json!({"op":"send","from":"worker-1","to":"bob","text":"rpc-overflow"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(over_rpc["status"], "err", "{over_rpc}");
    assert_eq!(over_rpc["code"], "inbox_full", "{over_rpc}");
    let (st, drained) = h
        .req(
            "POST",
            "/api/rpc",
            Some(&h.bob),
            Some(json!({"op":"poll_inbox","peer":"bob"})),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let rpc_msgs = drained["messages"].as_array().unwrap();
    assert_eq!(rpc_msgs.len(), cap, "broker inbox must cap at {cap} messages");
    assert_eq!(rpc_msgs.first().unwrap()["text"], "rpc-0");
    assert_eq!(rpc_msgs.last().unwrap()["text"], format!("rpc-{}", cap - 1));

    // 3. Device codes cap at 1,024 active sessions across clients and reject the 1,025th with 429.
    use axum::extract::ConnectInfo;
    use std::net::SocketAddr;
    for i in 0..1024u32 {
        let mut req = Request::builder()
            .method("POST")
            .uri("/api/auth/device/start")
            .header("content-type", "application/json")
            .body(Body::from(
                json!({"label":format!("dev-{i}"),"expires_in":300}).to_string(),
            ))
            .unwrap();
        req.extensions_mut().insert(ConnectInfo(SocketAddr::from((
            [198, 51, ((i / 256) + 1) as u8, (i % 256) as u8],
            40000,
        ))));
        let resp = h.app.clone().oneshot(req).await.unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::OK,
            "device_start #{i} from distinct client IP should succeed"
        );
    }
    let mut overflow_req = Request::builder()
        .method("POST")
        .uri("/api/auth/device/start")
        .header("content-type", "application/json")
        .body(Body::from(
            json!({"label":"overflow","expires_in":300}).to_string(),
        ))
        .unwrap();
    overflow_req
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([198, 51, 99, 99], 40000))));
    let overflow_resp = h.app.clone().oneshot(overflow_req).await.unwrap();
    assert_eq!(overflow_resp.status(), StatusCode::TOO_MANY_REQUESTS);

    // 4. SSE tickets cap at 2,048 active tickets and reject the 2,049th with 429.
    for i in 0..2048u32 {
        let (st, _) = h
            .req("POST", "/api/events/ticket", Some(&h.read), None)
            .await;
        assert_eq!(st, StatusCode::OK, "ticket #{i} should succeed");
    }
    let (st, _) = h
        .req("POST", "/api/events/ticket", Some(&h.read), None)
        .await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn m6_fts5_syntax_error_returns_400_and_sse_emits_resync_on_lag() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::{TcpListener, TcpStream};

    // 1. FTS5 syntax errors must map to 400 Bad Request without leaking SQLite internals.
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let (app, state) = build_app(store);

    for bad_q in ["%22unterminated", "AND+OR", "no_such_col:foo", ""] {
        let (st, v) = call(
            &app,
            "GET",
            &format!("/api/search?q={bad_q}"),
            Some(&human),
            None,
        )
        .await;
        assert_eq!(
            st,
            StatusCode::BAD_REQUEST,
            "FTS5 syntax error `{bad_q}` must return 400, got {st}: {v}"
        );
        let text = v.to_string().to_ascii_lowercase();
        assert!(text.contains("invalid search query"), "body: {v}");
        assert!(!text.contains("fts5"), "must not leak sqlite fts5 internals: {v}");
        assert!(!text.contains("sqlite"), "must not leak sqlite internals: {v}");
    }

    // 2. SSE broadcast lag past retained SQLite replay history must emit `event: resync`
    //    with `{"kind":"resync","missed":n}`.
    state.event_journal.set_sqlite_replay_limits(
        postbox_server::events::DEFAULT_RING_CAPACITY,
        postbox_server::events::MAX_REPLAY_BYTES,
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv_app = app.clone();
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, srv_app).await;
    });

    let mut stream = TcpStream::connect(addr).await.unwrap();
    let req = format!(
        "GET /api/events HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {human}\r\nAccept: text/event-stream\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut reader = BufReader::new(stream);
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        if line == "\r\n" || line == "\n" || line.is_empty() {
            break;
        }
    }

    // Flood the event journal (>2048 channel capacity) to trigger broadcast::RecvError::Lagged(n).
    for i in 0..2600u64 {
        state.event_journal.publish(
            postbox_server::events::ResponseEventKind::AskReplied {
                ask_id: format!("ask-{i}"),
                from: "worker".into(),
                from_handle: None,
                from_label: None,
                reply: "ok".into(),
            },
            1000 + i,
        );
    }

    let mut saw_resync_event = false;
    let mut saw_resync_payload = false;
    let read_res = tokio::time::timeout(Duration::from_secs(3), async {
        for _ in 0..400 {
            let mut line = String::new();
            let n = reader.read_line(&mut line).await.unwrap();
            if n == 0 {
                break;
            }
            if line.trim() == "event: resync" {
                saw_resync_event = true;
            }
            if line.contains("\"kind\":\"resync\"") && line.contains("\"missed\":") {
                saw_resync_payload = true;
                break;
            }
        }
    })
    .await;
    srv.abort();
    assert!(read_res.is_ok(), "timed out waiting for SSE resync event");
    assert!(saw_resync_event, "expected `event: resync` frame on SSE lag");
    assert!(
        saw_resync_payload,
        "expected `{{\"kind\":\"resync\",\"missed\":n}}` payload on SSE lag"
    );
}
