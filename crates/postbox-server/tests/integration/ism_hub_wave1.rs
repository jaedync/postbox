//! Integration tests for Postbox Hub Implicit State Machine Wave 1A fixes:
//! - Q2: Refuse unmatchable handoff / thread target (`h3` + unknown/ambiguous/offline)
//! - D1: Live SSE streams and `/api/wait` end immediately when token ends (`c1` + expiry + password)
//! - D5: Durable remote routes in SQLite decoupled from presence timers (`h5` + >300 s + restart)
//! - D4: Unified peer registry and shared RPC/HTTP routing (`c7`, `c8`, `c9`, `h6` + ambiguous 409)
//! - D2: Event journal sequence guard inside SQLite write transaction (`h8`)

use std::sync::Arc;
use std::time::Duration;

use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use futures::StreamExt;
use postbox_core::rpc::{RpcRequest, RpcResponse};
use postbox_core::{Config, Principal};
use postbox_server::{now_secs, router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

async fn wait_for_subscribers(state: &AppState, expected: usize) {
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while state.event_journal.subscriber_count() < expected {
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for {expected} active journal subscribers (observed {})",
            state.event_journal.subscriber_count()
        );
        tokio::task::yield_now().await;
    }
}

async fn call_as(
    app: &axum::Router,
    method: &str,
    uri: &str,
    tok: &str,
    peer: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {tok}"))
        .header("content-type", "application/json");
    if let Some(p) = peer {
        req = req.header("x-postbox-peer", p);
    }
    let body = if body.is_null() {
        Body::empty()
    } else {
        Body::from(body.to_string())
    };
    let resp = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
    let st = resp.status();
    let bytes = to_bytes(resp.into_body(), 8 << 20).await.unwrap();
    (
        st,
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!({"raw": String::from_utf8_lossy(&bytes)})),
    )
}

struct Wave1Hub {
    app: axum::Router,
    state: Arc<AppState>,
    human: String,
    a: String,
    b: String,
}

fn hub() -> Wave1Hub {
    hub_on(Store::open_in_memory(Config::default()).unwrap())
}

fn hub_on(mut store: Store) -> Wave1Hub {
    let (_, human) = store.issue_scoped_token("human", "owner", "web", 1).unwrap();
    let (_, a) = store.issue_scoped_token("agent", "agent-a", "a", 1).unwrap();
    let (_, b) = store.issue_scoped_token("agent", "agent-b", "b", 1).unwrap();
    let state = AppState::new(store);
    state.federation.set_allow_local_federation(true);
    Wave1Hub {
        app: router(Arc::clone(&state)),
        state,
        human,
        a,
        b,
    }
}

impl Wave1Hub {
    async fn thread(&self) -> String {
        let (st, t) = call_as(
            &self.app,
            "POST",
            "/api/threads",
            &self.a,
            None,
            json!({"slug":"t","title":"T"}),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{t}");
        t["id"].as_str().unwrap().to_string()
    }

    async fn cmd(&self, tok: &str, tid: &str, body: Value) -> (StatusCode, Value) {
        call_as(
            &self.app,
            "POST",
            &format!("/api/threads/{tid}/command"),
            tok,
            None,
            body,
        )
        .await
    }

    async fn row(&self, tid: &str) -> Value {
        let (_, all) = call_as(&self.app, "GET", "/api/threads", &self.human, None, Value::Null).await;
        all.as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == tid)
            .cloned()
            .unwrap_or(Value::Null)
    }
}

/// Q2 (h3): Handoff to a peer's unique handle resolves to that peer so the peer can claim it.
#[tokio::test]
async fn q2_h3_handoff_to_handle_and_short_name_resolves_for_claim() {
    let h = hub();
    let tid = h.thread().await;
    let (st, p) = call_as(
        &h.app,
        "POST",
        "/api/peers/register",
        &h.b,
        None,
        json!({"peer":"bob@m1","display_name":"bob-label"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{p}");
    let handle = p["handle"].as_str().unwrap().to_string();

    assert_eq!(
        h.cmd(&h.a, &tid, json!({"action":"claim"})).await.0,
        StatusCode::OK
    );
    let (st, out) = h
        .cmd(
            &h.a,
            &tid,
            json!({"action":"handoff","next_target":{"agent":handle}}),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "handoff to unique handle failed: {out}");
    let (bob, bob_out) = call_as(
        &h.app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        &h.b,
        Some("bob@m1"),
        json!({"action":"claim"}),
    )
    .await;
    assert_eq!(
        bob,
        StatusCode::OK,
        "H3: bob@m1 must be able to claim thread handed off by handle: {bob_out}"
    );

    // Also verify handoff by unique short name (`bob`) resolves cleanly and lets bob@m1 claim.
    let tid2 = h.thread().await;
    assert_eq!(
        h.cmd(&h.a, &tid2, json!({"action":"claim"})).await.0,
        StatusCode::OK
    );
    let (st, out) = h
        .cmd(
            &h.a,
            &tid2,
            json!({"action":"handoff","next_target":{"agent":"bob"}}),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "handoff to unique short name failed: {out}");
    let (bob2, bob2_out) = call_as(
        &h.app,
        "POST",
        &format!("/api/threads/{tid2}/command"),
        &h.b,
        Some("bob@m1"),
        json!({"action":"claim"}),
    )
    .await;
    assert_eq!(
        bob2,
        StatusCode::OK,
        "bob@m1 must claim thread handed off by short name: {bob2_out}"
    );
}

/// Q2: Unknown, empty, and ambiguous targets return 4xx and preserve the active lease;
/// known offline peers remain valid handoff targets.
#[tokio::test]
async fn q2_refuses_unknown_or_ambiguous_target_keeps_lease_and_accepts_offline_peer() {
    let h = hub();
    let tid = h.thread().await;

    // Unknown target on thread creation is rejected with 404.
    let (st, body) = call_as(
        &h.app,
        "POST",
        "/api/threads",
        &h.a,
        None,
        json!({"slug":"bad-create","title":"Bad","target":{"agent":"inbox"}}),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND, "unknown create target must return 404: {body}");

    // Empty target on thread creation is rejected with 400.
    let (st, body) = call_as(
        &h.app,
        "POST",
        "/api/threads",
        &h.a,
        None,
        json!({"slug":"empty-create","title":"Empty","target":{"agent":"   "}}),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "empty create target must return 400: {body}");

    // Claim thread as agent-a.
    assert_eq!(
        h.cmd(&h.a, &tid, json!({"action":"claim"})).await.0,
        StatusCode::OK
    );

    // Handoff to unknown target (`ghost`, `inbox`, `owner`) fails 404 and preserves agent-a's lease.
    for unknown in ["ghost", "inbox", "owner", "nobody@m9"] {
        let (st, body) = h
            .cmd(
                &h.a,
                &tid,
                json!({"action":"handoff","next_target":{"agent":unknown}}),
            )
            .await;
        assert_eq!(
            st,
            StatusCode::NOT_FOUND,
            "unknown target `{unknown}` must return 404: {body}"
        );
        let row = h.row(&tid).await;
        assert_eq!(row["record"]["state"]["phase"], "working");
        assert_eq!(row["record"]["state"]["owner"], "agent-a");
    }

    // Ambiguous short name (`worker` registered on m1 and m2) returns 409 and preserves lease.
    assert_eq!(
        call_as(
            &h.app,
            "POST",
            "/api/peers/register",
            &h.a,
            None,
            json!({"peer":"worker@m1"}),
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        call_as(
            &h.app,
            "POST",
            "/api/peers/register",
            &h.b,
            None,
            json!({"peer":"worker@m2"}),
        )
        .await
        .0,
        StatusCode::OK
    );
    let (st, body) = h
        .cmd(
            &h.a,
            &tid,
            json!({"action":"handoff","next_target":{"agent":"worker"}}),
        )
        .await;
    assert_eq!(
        st,
        StatusCode::CONFLICT,
        "ambiguous short name must return 409: {body}"
    );
    let row = h.row(&tid).await;
    assert_eq!(row["record"]["state"]["phase"], "working");
    assert_eq!(row["record"]["state"]["owner"], "agent-a");

    // Register a peer, disconnect it (offline), and confirm handoff to the offline peer succeeds.
    assert_eq!(
        call_as(
            &h.app,
            "POST",
            "/api/peers/register",
            &h.b,
            None,
            json!({"peer":"sleepy@m2","display_name":"sleepy-bot"}),
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        call_as(
            &h.app,
            "POST",
            "/api/peers/disconnect",
            &h.b,
            None,
            json!({"peer":"sleepy@m2"}),
        )
        .await
        .0,
        StatusCode::OK
    );
    let (st, body) = h
        .cmd(
            &h.a,
            &tid,
            json!({"action":"handoff","next_target":{"agent":"sleepy-bot"}}),
        )
        .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "handoff to known offline peer by handle must succeed: {body}"
    );
    let (claim_st, claim_body) = call_as(
        &h.app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        &h.b,
        Some("sleepy@m2"),
        json!({"action":"claim"}),
    )
    .await;
    assert_eq!(
        claim_st,
        StatusCode::OK,
        "offline peer must be able to claim once it returns: {claim_body}"
    );

    // Also confirm a pruned offline peer (removed from live registry past 300 s) still resolves via durable ownership.
    let now = postbox_server::now_secs();
    h.state.sweep_liveness(now + 400).await;
    let tid_pruned = h.thread().await;
    assert_eq!(
        h.cmd(&h.a, &tid_pruned, json!({"action":"claim"})).await.0,
        StatusCode::OK
    );
    let (st, body) = h
        .cmd(
            &h.a,
            &tid_pruned,
            json!({"action":"handoff","next_target":{"agent":"sleepy@m2"}}),
        )
        .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "handoff to pruned known offline peer must succeed: {body}"
    );
    let (claim_st, claim_body) = call_as(
        &h.app,
        "POST",
        &format!("/api/threads/{tid_pruned}/command"),
        &h.b,
        Some("sleepy@m2"),
        json!({"action":"claim"}),
    )
    .await;
    assert_eq!(
        claim_st,
        StatusCode::OK,
        "pruned offline peer must be able to claim once it returns: {claim_body}"
    );
}

/// D1 (c1): Revoking a token closes open `/api/events` streams (both direct bearer and
/// event-ticket streams) and immediately ends in-flight `/api/wait` requests with 401.
#[tokio::test]
async fn d1_c1_revoked_token_closes_open_sse_and_wait() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let owner = store
        .issue_token(&Principal::Human { id: "owner".into() }, "owner", 1)
        .unwrap();
    let (victim_rec, victim) = store
        .issue_scoped_token("human", "owner", "tablet", 1)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));
    let (_, t) = call_as(
        &app,
        "POST",
        "/api/threads",
        &owner,
        None,
        json!({"slug":"s","title":"T"}),
    )
    .await;
    let tid = t["id"].as_str().unwrap().to_string();

    // Open direct bearer SSE stream.
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/events")
                .header("authorization", format!("Bearer {victim}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let mut stream = resp.into_body().into_data_stream();
    let first = tokio::time::timeout(Duration::from_secs(2), stream.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&first).contains("connected"));

    // Also open an event-ticket SSE stream backed by the same victim token.
    let (st, tk_body) = call_as(&app, "POST", "/api/events/ticket", &victim, None, Value::Null).await;
    assert_eq!(st, StatusCode::OK, "{tk_body}");
    let ticket = tk_body["ticket"].as_str().unwrap();
    let resp_tk = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/events?ticket={ticket}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_tk.status(), StatusCode::OK);
    let mut ticket_stream = resp_tk.into_body().into_data_stream();
    let first_tk = tokio::time::timeout(Duration::from_secs(2), ticket_stream.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&first_tk).contains("connected"));

    // Start a long `/api/wait` in the background on the same victim token.
    let head = state.event_journal.head_seq();
    let app_wait = app.clone();
    let victim_wait = victim.clone();
    let wait_task = tokio::spawn(async move {
        call_as(
            &app_wait,
            "GET",
            &format!("/api/wait?since={head}&timeout_ms=30000"),
            &victim_wait,
            None,
            Value::Null,
        )
        .await
    });
    wait_for_subscribers(&state, 3).await;

    // Revoke the victim token.
    let (st, _) = call_as(
        &app,
        "DELETE",
        &format!("/api/tokens/{}", victim_rec.id),
        &owner,
        None,
        Value::Null,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // `/api/wait` must terminate immediately with 401 instead of hanging or delivering events.
    let (wait_st, wait_body) = tokio::time::timeout(Duration::from_secs(2), wait_task)
        .await
        .expect("wait_handler must abort promptly on token revocation")
        .unwrap();
    assert_eq!(
        wait_st,
        StatusCode::UNAUTHORIZED,
        "revoked /api/wait must return 401: {wait_body}"
    );

    // Post a private message after revocation.
    let (st, _) = call_as(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages"),
        &owner,
        None,
        json!({"kind":"note","body":"SECRET AFTER REVOKE"}),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    // Both open SSE streams must close cleanly without delivering the post-revocation secret.
    for (label, s) in [("bearer", &mut stream), ("ticket", &mut ticket_stream)] {
        let mut seen = String::new();
        while let Ok(Some(Ok(chunk))) =
            tokio::time::timeout(Duration::from_millis(400), s.next()).await
        {
            seen.push_str(&String::from_utf8_lossy(&chunk));
        }
        assert!(
            !seen.contains("SECRET AFTER REVOKE"),
            "D1 ({label}): revoked token still received private reply: {seen}"
        );
        let ended = tokio::time::timeout(Duration::from_millis(400), s.next())
            .await
            .expect("revoked stream must reach EOF");
        assert!(ended.is_none(), "D1 ({label}): expected stream EOF");
    }
}

/// D1: Expiring token closes open SSE stream and aborts in-flight `/api/wait` with 401.
#[tokio::test]
async fn d1_expired_token_closes_open_sse_and_wait() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let owner = store
        .issue_token(&Principal::Human { id: "owner".into() }, "owner", 1)
        .unwrap();
    let now = now_secs();
    let (_, short_lived) = store
        .issue_scoped_token_with_expiry("human", "owner", "short", now, Some(now + 2))
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));
    let (_, t) = call_as(
        &app,
        "POST",
        "/api/threads",
        &owner,
        None,
        json!({"slug":"exp","title":"Exp"}),
    )
    .await;
    let tid = t["id"].as_str().unwrap().to_string();

    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/events")
                .header("authorization", format!("Bearer {short_lived}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let mut stream = resp.into_body().into_data_stream();
    let first = tokio::time::timeout(Duration::from_secs(2), stream.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&first).contains("connected"));

    let head = state.event_journal.head_seq();
    let app_wait = app.clone();
    let short_wait = short_lived.clone();
    let wait_task = tokio::spawn(async move {
        call_as(
            &app_wait,
            "GET",
            &format!("/api/wait?since={head}&timeout_ms=30000"),
            &short_wait,
            None,
            Value::Null,
        )
        .await
    });

    // Wait for expiry to fire (`now + 2`, wait up to 4s).
    let (wait_st, wait_body) = tokio::time::timeout(Duration::from_secs(4), wait_task)
        .await
        .expect("wait_handler must abort promptly on token expiry")
        .unwrap();
    assert_eq!(
        wait_st,
        StatusCode::UNAUTHORIZED,
        "expired /api/wait must return 401: {wait_body}"
    );

    let (st, _) = call_as(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages"),
        &owner,
        None,
        json!({"kind":"note","body":"SECRET AFTER EXPIRY"}),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let mut seen = String::new();
    while let Ok(Some(Ok(chunk))) =
        tokio::time::timeout(Duration::from_millis(400), stream.next()).await
    {
        seen.push_str(&String::from_utf8_lossy(&chunk));
    }
    assert!(
        !seen.contains("SECRET AFTER EXPIRY"),
        "D1: expired token still received private reply: {seen}"
    );
    let ended = tokio::time::timeout(Duration::from_millis(400), stream.next())
        .await
        .expect("expired stream must reach EOF");
    assert!(ended.is_none(), "D1: expected expired stream EOF");
}

/// D1: Changing the admin password revokes other human sessions and immediately closes
/// their open SSE streams and `/api/wait` requests.
#[tokio::test]
async fn d1_password_change_closes_other_human_sse_and_wait() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let owner = store
        .issue_token(&Principal::Human { id: "owner".into() }, "owner", 1)
        .unwrap();
    let (_, other_human) = store
        .issue_scoped_token("human", "owner", "stolen-laptop", 1)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));
    let (_, t) = call_as(
        &app,
        "POST",
        "/api/threads",
        &owner,
        None,
        json!({"slug":"pw","title":"PW"}),
    )
    .await;
    let tid = t["id"].as_str().unwrap().to_string();

    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/events")
                .header("authorization", format!("Bearer {other_human}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let mut stream = resp.into_body().into_data_stream();
    let first = tokio::time::timeout(Duration::from_secs(2), stream.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&first).contains("connected"));

    let head = state.event_journal.head_seq();
    let app_wait = app.clone();
    let other_wait = other_human.clone();
    let wait_task = tokio::spawn(async move {
        call_as(
            &app_wait,
            "GET",
            &format!("/api/wait?since={head}&timeout_ms=30000"),
            &other_wait,
            None,
            Value::Null,
        )
        .await
    });
    wait_for_subscribers(&state, 2).await;

    // Owner configures/rotates admin password, which revokes all other human sessions.
    let (st, pw_body) = call_as(
        &app,
        "POST",
        "/api/auth/password",
        &owner,
        None,
        json!({"new_password":"rotated-new-password"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "password setup failed: {pw_body}");

    let (wait_st, wait_body) = tokio::time::timeout(Duration::from_secs(2), wait_task)
        .await
        .expect("wait_handler must abort promptly on password change")
        .unwrap();
    assert_eq!(
        wait_st,
        StatusCode::UNAUTHORIZED,
        "password-revoked /api/wait must return 401: {wait_body}"
    );

    let (st, _) = call_as(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages"),
        &owner,
        None,
        json!({"kind":"note","body":"SECRET AFTER PW CHANGE"}),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let mut seen = String::new();
    while let Ok(Some(Ok(chunk))) =
        tokio::time::timeout(Duration::from_millis(400), stream.next()).await
    {
        seen.push_str(&String::from_utf8_lossy(&chunk));
    }
    assert!(
        !seen.contains("SECRET AFTER PW CHANGE"),
        "D1: session revoked by password change still received private reply: {seen}"
    );
    let ended = tokio::time::timeout(Duration::from_millis(400), stream.next())
        .await
        .expect("password-revoked stream must reach EOF");
    assert!(ended.is_none(), "D1: expected stream EOF after password change");
}

/// D5 (h5): Remote HTTP routes live durably in SQLite, never expire on presence timers
/// (60 s stale / 300 s prune), survive hub restart, never silently fall back to local queue
/// on forward error, and can only be added or removed by human commands.
#[tokio::test]
async fn d5_h5_remote_routes_survive_timers_and_restart_and_never_fall_back_local() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("postbox.db");
    let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let c = Arc::clone(&hits);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server_task = tokio::spawn(async move {
        let app = axum::Router::new().fallback(move || {
            c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async { axum::Json(json!({"status":"accepted"})) }
        });
        axum::serve(listener, app).await.unwrap();
    });

    let h = hub_on(Store::open(&db_path, Config::default()).unwrap());
    let (st, b) = call_as(
        &h.app,
        "POST",
        "/api/peers/register",
        &h.human,
        None,
        json!({"peer":"beta@m9","endpoint":endpoint,"bearer_token":"pbx_secret_remote"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{b}");

    // 1. Initial send forwards.
    let (st, first) = call_as(
        &h.app,
        "POST",
        "/api/peers/send",
        &h.human,
        None,
        json!({"from":"owner","to":"beta@m9","text":"hello-1"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{first}");
    assert_eq!(first["status"], "forwarded");

    // 2. Past 60 s stale timer: route stays Online and an open ask does NOT fail with peer_stale.
    let now = now_secs();
    let (ask_st, ask_body) = call_as(
        &h.app,
        "POST",
        "/api/peers/ask",
        &h.human,
        None,
        json!({"from":"owner","to":"beta@m9","text":"q","timeout_ms":300000,"wait":false}),
    )
    .await;
    assert_eq!(
        ask_st,
        StatusCode::ACCEPTED,
        "D5: remote ask must be accepted: {ask_body}"
    );
    let failed_at_61 = h.state.sweep_liveness(now + 61).await;
    assert!(
        failed_at_61.is_empty(),
        "D5: open ask to remote route must not fail with peer_stale at 61 s: {failed_at_61:?}"
    );

    // 3. Past 300 s prune timer: route survives and send still forwards (never local `delivered`).
    h.state.sweep_liveness(now + 301).await;
    let (st, second) = call_as(
        &h.app,
        "POST",
        "/api/peers/send",
        &h.human,
        None,
        json!({"from":"owner","to":"beta@m9","text":"hello-2"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{second}");
    assert_eq!(
        second["status"], "forwarded",
        "D5: route must not be pruned after 300 s or fall back to local queue: {second}"
    );
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 3);

    // 4. Across hub restart: SQLite reloads the remote route automatically and never leaks bearer_token.
    let human_tok = h.human.clone();
    let agent_tok = h.a.clone();
    drop(h);
    let restarted_state = AppState::new(Store::open(&db_path, Config::default()).unwrap());
    restarted_state.federation.set_allow_local_federation(true);
    let restarted_app = router(Arc::clone(&restarted_state));

    let (st, peers) = call_as(&restarted_app, "GET", "/api/peers", &human_tok, None, Value::Null).await;
    assert_eq!(st, StatusCode::OK, "{peers}");
    let peers_text = peers.to_string();
    assert!(!peers_text.contains("pbx_secret_remote"), "bearer_token must never leak");
    assert!(
        peers
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["address"] == "beta@m9" && p["transport"] == "remote_http" && p["status"] == "online"),
        "D5: remote route must reload online after hub restart: {peers}"
    );

    let (st, third) = call_as(
        &restarted_app,
        "POST",
        "/api/peers/send",
        &human_tok,
        None,
        json!({"from":"owner","to":"beta@m9","text":"hello-after-restart"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{third}");
    assert_eq!(
        third["status"], "forwarded",
        "D5: send after restart must forward: {third}"
    );
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 4);

    // 5. When remote hub is unreachable, send returns 502 and NEVER queues locally.
    server_task.abort();
    let (st, err_body) = call_as(
        &restarted_app,
        "POST",
        "/api/peers/send",
        &human_tok,
        None,
        json!({"from":"owner","to":"beta@m9","text":"while-down"}),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::BAD_GATEWAY,
        "D5: unreachable remote route must return 502, never local delivery: {err_body}"
    );
    let (st, inbox) = call_as(
        &restarted_app,
        "GET",
        "/api/peers/inbox/beta@m9",
        &human_tok,
        None,
        Value::Null,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        inbox.as_array().unwrap().len(),
        0,
        "D5: failed remote send must never enqueue locally: {inbox}"
    );

    // 6. Only human commands may remove a remote route (`agent` -> 403, `human` -> 200).
    let (st, _) = call_as(
        &restarted_app,
        "DELETE",
        "/api/peers/routes/beta@m9",
        &agent_tok,
        None,
        Value::Null,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, del_body) = call_as(
        &restarted_app,
        "DELETE",
        "/api/peers/routes/beta@m9",
        &human_tok,
        None,
        Value::Null,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "human route removal failed: {del_body}");
}

/// D4 (c7): A socket peer can reply via RPC to an inbound federated ask and the reply forwards to the remote hub.
#[tokio::test]
async fn d4_c7_socket_reply_to_federated_ask_forwards_to_remote_hub() {
    let h = hub();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let c = Arc::clone(&hits);
    tokio::spawn(async move {
        let app = axum::Router::new().fallback(move || {
            c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async { axum::Json(json!({"status":"accepted"})) }
        });
        axum::serve(listener, app).await.unwrap();
    });

    let (st, b) = call_as(
        &h.app,
        "POST",
        "/api/peers/register",
        &h.human,
        None,
        json!({"peer":"claude@m9","endpoint":endpoint}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{b}");

    let r = h
        .state
        .handle_rpc(RpcRequest::Register {
            id: "1".into(),
            name: "worker".into(),
            machine: "local".into(),
            cwd: ".".into(),
        })
        .await;
    assert!(matches!(r, RpcResponse::Ok { .. }), "{r:?}");

    let (st, b) = call_as(
        &h.app,
        "POST",
        "/api/federation/forward",
        &h.human,
        None,
        json!({"kind":"peer_ask","correlation_id":"fed-ask-1","from":"claude@m9","to":"worker@local","text":"status?"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{b}");

    let RpcResponse::Ok {
        messages: Some(msgs),
        ..
    } = h
        .state
        .handle_rpc(RpcRequest::PollInbox {
            peer: "worker".into(),
        })
        .await
    else {
        panic!("expected socket inbox messages");
    };
    assert_eq!(msgs.len(), 1);
    let ask_id = msgs[0].ask_id.clone().unwrap();

    let r = h
        .state
        .handle_rpc(RpcRequest::Reply {
            ask_id,
            from: "worker".into(),
            text: "done".into(),
        })
        .await;
    assert!(
        matches!(r, RpcResponse::Ok { .. }),
        "D4 (c7): socket reply to federated ask must forward cleanly: {r:?}"
    );
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
}

/// D4 (c8): A socket RPC send to a remote peer forwards to the remote hub instead of queuing locally.
#[tokio::test]
async fn d4_c8_socket_send_to_remote_peer_forwards_to_remote_hub() {
    let h = hub();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let c = Arc::clone(&hits);
    tokio::spawn(async move {
        let app = axum::Router::new().fallback(move || {
            c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async { axum::Json(json!({"status":"accepted"})) }
        });
        axum::serve(listener, app).await.unwrap();
    });

    let (st, b) = call_as(
        &h.app,
        "POST",
        "/api/peers/register",
        &h.human,
        None,
        json!({"peer":"claude@m9","endpoint":endpoint}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{b}");

    let r = h
        .state
        .handle_rpc(RpcRequest::Send {
            from: "worker".into(),
            to: "claude@m9".into(),
            text: "hi".into(),
            thread_id: None,
        })
        .await;
    assert!(matches!(r, RpcResponse::Ok { .. }), "{r:?}");
    assert_eq!(
        hits.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "D4 (c8): socket send to remote route must forward to remote hub"
    );
}

/// D4 (c9): HTTP short-name send and socket qualified send both land in the unified peer inbox.
#[tokio::test]
async fn d4_c9_http_short_name_and_socket_qualified_sends_reach_unified_inbox() {
    let h = hub();
    let reg = h
        .state
        .handle_rpc(RpcRequest::Register {
            id: "1".into(),
            name: "worker".into(),
            machine: "local".into(),
            cwd: ".".into(),
        })
        .await;
    assert!(matches!(reg, RpcResponse::Ok { .. }), "{reg:?}");

    let (st, b) = call_as(
        &h.app,
        "POST",
        "/api/peers/send",
        &h.human,
        None,
        json!({"from":"boss","to":"worker","text":"hi"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{b}");
    let RpcResponse::Ok {
        messages: Some(msgs),
        ..
    } = h
        .state
        .handle_rpc(RpcRequest::PollInbox {
            peer: "worker".into(),
        })
        .await
    else {
        panic!("expected Ok(messages)");
    };
    assert_eq!(
        msgs.len(),
        1,
        "D4 (c9): HTTP short-name send must arrive in socket inbox: {msgs:?}"
    );
    assert_eq!(msgs[0].text, "hi");

    let r = h
        .state
        .handle_rpc(RpcRequest::Send {
            from: "boss".into(),
            to: "worker@local".into(),
            text: "qualified".into(),
            thread_id: None,
        })
        .await;
    assert!(matches!(r, RpcResponse::Ok { .. }), "{r:?}");
    let RpcResponse::Ok {
        messages: Some(msgs2),
        ..
    } = h
        .state
        .handle_rpc(RpcRequest::PollInbox {
            peer: "worker".into(),
        })
        .await
    else {
        panic!("expected Ok(messages)");
    };
    assert_eq!(
        msgs2.len(),
        1,
        "D4 (c9b): socket qualified send must arrive in short-name poll: {msgs2:?}"
    );
    assert_eq!(msgs2[0].text, "qualified");
}

/// D4 (h6) + ambiguous-409: Sending to a unique short name delivers to canonical `name@machine`
/// for both `/api/wait` and `/api/peers/inbox`, while an ambiguous short name returns `409 Conflict`.
#[tokio::test]
async fn d4_h6_short_name_send_canonicalizes_and_ambiguous_short_name_returns_409() {
    let h = hub();
    assert_eq!(
        call_as(
            &h.app,
            "POST",
            "/api/peers/register",
            &h.b,
            None,
            json!({"peer":"dev@box"}),
        )
        .await
        .0,
        StatusCode::OK
    );

    let (st, out) = call_as(
        &h.app,
        "POST",
        "/api/peers/send",
        &h.human,
        None,
        json!({"from":"owner","to":"dev","text":"hello"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{out}");
    assert_eq!(out["to"], "dev@box");

    // `/api/wait?peer=dev@box` sees the canonicalized event immediately.
    let (w, w_body) = call_as(
        &h.app,
        "GET",
        "/api/wait?peer=dev@box&since=0&timeout_ms=400",
        &h.b,
        Some("dev@box"),
        Value::Null,
    )
    .await;
    assert_eq!(
        w,
        StatusCode::OK,
        "D4 (h6): wait on dev@box must receive short-name send: {w_body}"
    );
    assert_eq!(w_body["event"]["to"], "dev@box");

    // `/api/peers/inbox/dev@box` drains the same message.
    let (i, inbox) = call_as(
        &h.app,
        "GET",
        "/api/peers/inbox/dev@box",
        &h.b,
        Some("dev@box"),
        Value::Null,
    )
    .await;
    assert_eq!(i, StatusCode::OK, "{inbox}");
    assert_eq!(inbox.as_array().unwrap().len(), 1);
    assert_eq!(inbox[0]["text"], "hello");

    // Register a second `dev` on another machine -> short name `dev` is now ambiguous (409).
    assert_eq!(
        call_as(
            &h.app,
            "POST",
            "/api/peers/register",
            &h.a,
            None,
            json!({"peer":"dev@laptop"}),
        )
        .await
        .0,
        StatusCode::OK
    );

    let (st_send, body_send) = call_as(
        &h.app,
        "POST",
        "/api/peers/send",
        &h.human,
        None,
        json!({"from":"owner","to":"dev","text":"which one?"}),
    )
    .await;
    assert_eq!(
        st_send,
        StatusCode::CONFLICT,
        "ambiguous short-name send must return 409: {body_send}"
    );

    let (st_ask, body_ask) = call_as(
        &h.app,
        "POST",
        "/api/peers/ask",
        &h.human,
        None,
        json!({"from":"owner","to":"dev","text":"which one?","wait":false}),
    )
    .await;
    assert_eq!(
        st_ask,
        StatusCode::CONFLICT,
        "ambiguous short-name ask must return 409: {body_ask}"
    );

    let (st_inbox, body_inbox) = call_as(
        &h.app,
        "GET",
        "/api/peers/inbox/dev",
        &h.human,
        None,
        Value::Null,
    )
    .await;
    assert_eq!(
        st_inbox,
        StatusCode::CONFLICT,
        "ambiguous short-name inbox must return 409: {body_inbox}"
    );
}

// ---------------------------------------------------------------------------
// D2 (Hub Sequence Guard): H8 stale in-memory next_seq recovers inside SQLite tx
// ---------------------------------------------------------------------------

#[tokio::test]
async fn d2_h8_stale_in_memory_seq_recovers_inside_sqlite_tx() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("postbox.db");
    let one = hub_on(Store::open(&db, Config::default()).unwrap());
    let two = AppState::new(Store::open(&db, Config::default()).unwrap());
    let app2 = router(Arc::clone(&two));

    let tid = one.thread().await;
    let (form_st, form_body) = call_as(
        &one.app,
        "POST",
        "/api/artifacts",
        &one.a,
        None,
        json!({
            "slug": "deploy",
            "title": "deploy",
            "kind": "form",
            "thread_id": tid,
            "payload": {
                "fields": [{"type": "confirm", "id": "go", "label": "deploy", "required": true}]
            }
        }),
    )
    .await;
    assert_eq!(form_st, StatusCode::CREATED, "{form_body}");
    let form = form_body["artifact"]["id"].as_str().unwrap().to_string();
    let rev = form_body["artifact"]["current_rev"].as_u64().unwrap();
    // Register a forum-listening peer on hub 1 so we also exercise `publish_notifications`.
    let (reg_st, reg_body) = call_as(
        &one.app,
        "POST",
        "/api/peers/register",
        &one.b,
        None,
        json!({
            "peer": "worker@m1",
            "forum_listening": true,
            "forum_receipts": true
        }),
    )
    .await;
    assert_eq!(reg_st, StatusCode::OK, "{reg_body}");

    // Hub 2 advances SQLite `event_journal_meta.last_seq` ahead of Hub 1's cached `next_seq`.
    for i in 0..3 {
        let (st, body) = call_as(
            &app2,
            "POST",
            "/api/threads",
            &one.a,
            None,
            json!({"slug": format!("other-{i}"), "title": "Other"}),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{body}");
    }
    let head_after_two = two.event_journal.head_seq();

    // 1. Human form answer on Hub 1 (`commit_with_events_then`) must succeed (200 OK).
    let (ans_st, ans_body) = call_as(
        &one.app,
        "POST",
        &format!("/api/artifacts/{form}/answers"),
        &one.human,
        None,
        json!({"server_rev": 0, "artifact_rev": rev, "answers": {"go": true}}),
    )
    .await;
    assert_eq!(
        ans_st,
        StatusCode::OK,
        "D2: stale in-memory next_seq must not break human form answers: {ans_body}"
    );
    assert!(
        one.state.event_journal.head_seq() > head_after_two,
        "Hub 1 journal head must advance past Hub 2 head ({head_after_two})"
    );

    // 2. Subsequent normal posts on Hub 1 must all succeed (201 CREATED).
    for i in 0..3 {
        let (st, body) = call_as(
            &one.app,
            "POST",
            &format!("/api/threads/{tid}/messages"),
            &one.a,
            None,
            json!({"kind": "note", "body": format!("post-{i}")}),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "post {i} failed: {body}");
    }

    // 3. Hub 2 advances again -> Hub 1 addressed forum notification (`publish_notifications`).
    let (st2, b2) = call_as(
        &app2,
        "POST",
        "/api/threads",
        &one.a,
        None,
        json!({"slug": "other-notif", "title": "Other Notif"}),
    )
    .await;
    assert_eq!(st2, StatusCode::CREATED, "{b2}");
    let head_before_notif = two.event_journal.head_seq();

    let (notif_st, notif_body) = call_as(
        &one.app,
        "POST",
        &format!("/api/threads/{tid}/messages"),
        &one.human,
        None,
        json!({"kind": "note", "body": "ping worker", "notify_peer": "worker@m1"}),
    )
    .await;
    assert_eq!(
        notif_st,
        StatusCode::CREATED,
        "D2: publish_notifications must recover from stale next_seq: {notif_body}"
    );
    assert!(one.state.event_journal.head_seq() > head_before_notif);

    // 4. Hub 2 advances again -> Hub 1 peer traffic (`publish_recorded`).
    let (st3, b3) = call_as(
        &app2,
        "POST",
        "/api/threads",
        &one.a,
        None,
        json!({"slug": "other-peer", "title": "Other Peer"}),
    )
    .await;
    assert_eq!(st3, StatusCode::CREATED, "{b3}");
    let head_before_peer = two.event_journal.head_seq();

    let (peer_st, peer_body) = call_as(
        &one.app,
        "POST",
        "/api/peers/send",
        &one.human,
        None,
        json!({"from": "owner", "to": "worker@m1", "text": "hello after seq advance"}),
    )
    .await;
    assert_eq!(peer_st, StatusCode::OK, "{peer_body}");
    let persisted_head = one.state.store.lock().unwrap().get_event_seq().unwrap();
    assert!(
        persisted_head > head_before_peer,
        "D2: publish_recorded must advance SQLite event_journal_meta past {head_before_peer}, got {persisted_head}"
    );
    assert_eq!(one.state.event_journal.head_seq(), persisted_head);
}

// ---------------------------------------------------------------------------
// R1 Review Fixes (H1, H2, M1, M2, L4)
// ---------------------------------------------------------------------------

/// H1 (Q2): RemoteHttp routes (before and after deletion) and human-owned local peers
/// are not claimable agent thread targets; handoff and create_thread refuse with 4xx
/// and preserve the active lease.
#[tokio::test]
async fn r1_h1_q2_refuses_remote_http_and_human_owned_targets_before_and_after_route_delete() {
    let h = hub();
    let tid = h.thread().await;
    assert_eq!(h.cmd(&h.a, &tid, json!({"action": "claim"})).await.0, StatusCode::OK);

    // Register a RemoteHttp route `beta@m9` and a human-owned local peer `humanbox@m2`.
    let (st, reg_remote) = call_as(
        &h.app,
        "POST",
        "/api/peers/register",
        &h.human,
        None,
        json!({"peer": "beta@m9", "endpoint": "http://127.0.0.1:49991"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{reg_remote}");
    let remote_handle = reg_remote["handle"].as_str().unwrap().to_string();

    let (st, reg_human_local) = call_as(
        &h.app,
        "POST",
        "/api/peers/register",
        &h.human,
        None,
        json!({"peer": "humanbox@m2"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{reg_human_local}");
    let human_local_handle = reg_human_local["handle"].as_str().unwrap().to_string();

    // 1. Before deleting `beta@m9`, handoff and create_thread must refuse full, short,
    //    handle, and canonical `owner::beta@m9` forms and keep Agent A's lease.
    for target in [
        "beta@m9",
        "beta",
        remote_handle.as_str(),
        "owner::beta@m9",
        "humanbox@m2",
        "humanbox",
        human_local_handle.as_str(),
        "owner::humanbox@m2",
    ] {
        let (ho_st, ho_body) = h
            .cmd(
                &h.a,
                &tid,
                json!({"action": "handoff", "next_target": {"agent": target}}),
            )
            .await;
        assert!(
            ho_st.is_client_error(),
            "H1: handoff to non-claimable target `{target}` must fail 4xx: {ho_st} {ho_body}"
        );
        let row = h.row(&tid).await;
        assert_eq!(
            row["record"]["state"]["phase"], "working",
            "H1: failed handoff to `{target}` must preserve sender lease: {row}"
        );
        assert_eq!(row["record"]["state"]["owner"], "agent-a");

        let (ct_st, ct_body) = call_as(
            &h.app,
            "POST",
            "/api/threads",
            &h.a,
            None,
            json!({"slug": "bad-target", "title": "Bad", "target": {"agent": target}}),
        )
        .await;
        assert!(
            ct_st.is_client_error(),
            "H1: create_thread targeting `{target}` must fail 4xx: {ct_st} {ct_body}"
        );
    }

    // 2. Delete the remote route -> stale peer_ownership/handles rows must STILL refuse 4xx.
    let (del_st, del_body) = call_as(
        &h.app,
        "DELETE",
        "/api/peers/routes/beta@m9",
        &h.human,
        None,
        Value::Null,
    )
    .await;
    assert_eq!(del_st, StatusCode::OK, "{del_body}");

    for target in ["beta@m9", "beta", remote_handle.as_str(), "owner::beta@m9"] {
        let (ho_st, ho_body) = h
            .cmd(
                &h.a,
                &tid,
                json!({"action": "handoff", "next_target": {"agent": target}}),
            )
            .await;
        assert!(
            ho_st.is_client_error(),
            "H1: deleted remote route `{target}` must still fail 4xx: {ho_st} {ho_body}"
        );
        let row = h.row(&tid).await;
        assert_eq!(row["record"]["state"]["phase"], "working");
        assert_eq!(row["record"]["state"]["owner"], "agent-a");
    }
}

/// H2 (Q2): A non-peer agent handle or bare active agent principal colliding with a peer short
/// name must return 409 Conflict and preserve the sender's lease, while non-colliding bare
/// handles and principals continue to resolve cleanly.
#[tokio::test]
async fn r1_h2_q2_rejects_colliding_bare_handle_or_principal_with_409_and_keeps_non_colliding() {
    let h = hub();
    // Issue bare active agent tokens:
    // - `solo-agent` (no colliding peer)
    // - `worker` (will collide with `worker@m1` registered by `agent-b`)
    // - `agent-c` with non-peer handle `alpha` (will collide with `alpha@m1` registered by `agent-b`)
    // - `agent-d` with non-colliding non-peer handle `delta`
    let (solo_tok, worker_tok, alpha_tok, delta_tok) = {
        let mut store = h.state.store.lock().unwrap();
        let now = now_secs();
        assert_eq!(store.upsert_agent_handle("agent-c", Some("alpha"), now).unwrap(), "alpha");
        assert_eq!(store.upsert_agent_handle("agent-d", Some("delta"), now).unwrap(), "delta");
        let (_, s) = store.issue_scoped_token("agent", "solo-agent", "solo", now).unwrap();
        let (_, w) = store.issue_scoped_token("agent", "worker", "w", now).unwrap();
        let (_, c) = store.issue_scoped_token("agent", "agent-c", "c", now).unwrap();
        let (_, d) = store.issue_scoped_token("agent", "agent-d", "d", now).unwrap();
        (s, w, c, d)
    };
    // Have `agent-c` post a note so its non-peer handle `alpha` is referenced and immutable
    // when `agent-b` registers peer `alpha@m1` (whose peer short name is also `alpha`).
    let setup_tid = h.thread().await;
    assert_eq!(
        call_as(
            &h.app,
            "POST",
            &format!("/api/threads/{setup_tid}/messages"),
            &alpha_tok,
            None,
            json!({"kind": "note", "body": "agent-c owns handle alpha"}),
        )
        .await
        .0,
        StatusCode::CREATED
    );
    let _ = &worker_tok;

    // Agent B registers peers `alpha@m1` and `worker@m1`.
    assert_eq!(
        call_as(
            &h.app,
            "POST",
            "/api/peers/register",
            &h.b,
            None,
            json!({"peer": "alpha@m1"}),
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        h.state
            .store
            .lock()
            .unwrap()
            .lookup_agent_principal_by_handle("alpha")
            .unwrap()
            .as_deref(),
        Some("agent-c"),
        "precondition: agent-c must retain non-peer handle `alpha`"
    );
    assert_eq!(
        call_as(
            &h.app,
            "POST",
            "/api/peers/register",
            &h.b,
            None,
            json!({"peer": "worker@m1"}),
        )
        .await
        .0,
        StatusCode::OK
    );

    let tid = h.thread().await;
    assert_eq!(h.cmd(&h.a, &tid, json!({"action": "claim"})).await.0, StatusCode::OK);

    // 1. Colliding bare handle `alpha` (`agent-c` vs `agent-b::alpha@m1`) -> 409 Conflict.
    let (st_alpha, body_alpha) = h
        .cmd(
            &h.a,
            &tid,
            json!({"action": "handoff", "next_target": {"agent": "alpha"}}),
        )
        .await;
    assert_eq!(
        st_alpha,
        StatusCode::CONFLICT,
        "H2: colliding bare handle `alpha` must return 409, not misroute to agent-b: {body_alpha}"
    );
    let row = h.row(&tid).await;
    assert_eq!(row["record"]["state"]["phase"], "working");
    assert_eq!(row["record"]["state"]["owner"], "agent-a");

    // 2. Colliding bare principal `worker` (`worker` vs `agent-b::worker@m1`) -> 409 Conflict.
    let (st_worker, body_worker) = h
        .cmd(
            &h.a,
            &tid,
            json!({"action": "handoff", "next_target": {"agent": "worker"}}),
        )
        .await;
    assert_eq!(
        st_worker,
        StatusCode::CONFLICT,
        "H2: colliding bare principal `worker` must return 409, not misroute to agent-b: {body_worker}"
    );
    let row = h.row(&tid).await;
    assert_eq!(row["record"]["state"]["phase"], "working");
    assert_eq!(row["record"]["state"]["owner"], "agent-a");

    // 3. Non-colliding bare handle `delta` resolves cleanly to `agent-d` and `agent-d` can claim.
    let (st_delta, body_delta) = h
        .cmd(
            &h.a,
            &tid,
            json!({"action": "handoff", "next_target": {"agent": "delta"}}),
        )
        .await;
    assert_eq!(st_delta, StatusCode::OK, "{body_delta}");
    assert_eq!(
        h.cmd(&delta_tok, &tid, json!({"action": "claim"})).await.0,
        StatusCode::OK
    );

    // 4. Non-colliding bare principal `solo-agent` resolves cleanly and `solo-agent` can claim.
    let (st_solo, body_solo) = h
        .cmd(
            &delta_tok,
            &tid,
            json!({"action": "handoff", "next_target": {"agent": "solo-agent"}}),
        )
        .await;
    assert_eq!(st_solo, StatusCode::OK, "{body_solo}");
    assert_eq!(
        h.cmd(&solo_tok, &tid, json!({"action": "claim"})).await.0,
        StatusCode::OK
    );
}

/// M1 (D5): Short-name `POST /api/peers/disconnect` targeting a RemoteHttp-only peer must return
/// 409 Conflict instead of inserting a phantom offline `LocalUnix` peer (`beta@local`).
#[tokio::test]
async fn r1_m1_short_name_disconnect_on_remote_http_returns_409_without_phantom_local_peer() {
    let h = hub();
    let (st, reg) = call_as(
        &h.app,
        "POST",
        "/api/peers/register",
        &h.human,
        None,
        json!({"peer": "beta@m9", "endpoint": "http://127.0.0.1:49992"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{reg}");

    let (disc_st, disc_body) = call_as(
        &h.app,
        "POST",
        "/api/peers/disconnect",
        &h.human,
        None,
        json!({"peer": "beta"}),
    )
    .await;
    assert_eq!(
        disc_st,
        StatusCode::CONFLICT,
        "M1: short-name disconnect of RemoteHttp-only peer must return 409: {disc_body}"
    );

    let (list_st, peers) = call_as(&h.app, "GET", "/api/peers", &h.human, None, Value::Null).await;
    assert_eq!(list_st, StatusCode::OK, "{peers}");
    let arr = peers.as_array().unwrap();
    assert_eq!(
        arr.len(),
        1,
        "M1: disconnect must not insert phantom local peer: {peers}"
    );
    assert_eq!(arr[0]["address"], "beta@m9");
    assert_eq!(arr[0]["transport"], "remote_http");
}

/// M2 (D4): When `forward_peer_ask` fails with 409 (ambiguous short-name target), it must not
/// leak `correlation_id` in `pending_remote_replies`, so retrying with a full peer address succeeds.
#[tokio::test]
async fn r1_m2_forward_peer_ask_rolls_back_pending_route_on_ambiguous_409() {
    let h = hub();
    assert_eq!(
        call_as(
            &h.app,
            "POST",
            "/api/peers/register",
            &h.a,
            None,
            json!({"peer": "dev@box"}),
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        call_as(
            &h.app,
            "POST",
            "/api/peers/register",
            &h.b,
            None,
            json!({"peer": "dev@laptop"}),
        )
        .await
        .0,
        StatusCode::OK
    );

    let corr_id = "fwd-ambig-rollback-1";
    let (st_ambig, body_ambig) = call_as(
        &h.app,
        "POST",
        "/api/federation/forward",
        &h.human,
        None,
        json!({
            "kind": "peer_ask",
            "correlation_id": corr_id,
            "from": "caller@m9",
            "to": "dev",
            "text": "ambiguous question"
        }),
    )
    .await;
    assert_eq!(
        st_ambig,
        StatusCode::CONFLICT,
        "M2: ambiguous forwarded ask must return 409: {body_ambig}"
    );

    // Retrying the same correlation_id with a full qualified address must succeed (200 OK),
    // proving `pending_remote_replies` did not leak the failed entry.
    let (st_retry, body_retry) = call_as(
        &h.app,
        "POST",
        "/api/federation/forward",
        &h.human,
        None,
        json!({
            "kind": "peer_ask",
            "correlation_id": corr_id,
            "from": "caller@m9",
            "to": "dev@box",
            "text": "qualified question"
        }),
    )
    .await;
    assert_eq!(
        st_retry,
        StatusCode::OK,
        "M2: retrying correlation_id after ambiguous 409 must succeed: {body_retry}"
    );
}

/// L4: `/api/wait`, `/api/events/replay`, and `/api/events` must return 409 Conflict when
/// `peer=<short_name>` is ambiguous instead of silently waiting until timeout.
#[tokio::test]
async fn r1_l4_wait_replay_and_sse_reject_ambiguous_short_name_with_409() {
    let h = hub();
    assert_eq!(
        call_as(
            &h.app,
            "POST",
            "/api/peers/register",
            &h.a,
            None,
            json!({"peer": "dev@box"}),
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        call_as(
            &h.app,
            "POST",
            "/api/peers/register",
            &h.b,
            None,
            json!({"peer": "dev@laptop"}),
        )
        .await
        .0,
        StatusCode::OK
    );

    let (st_wait, body_wait) = call_as(
        &h.app,
        "GET",
        "/api/wait?peer=dev&since=0&timeout_ms=200",
        &h.human,
        None,
        Value::Null,
    )
    .await;
    assert_eq!(
        st_wait,
        StatusCode::CONFLICT,
        "L4: /api/wait?peer=<ambiguous> must return 409: {body_wait}"
    );

    let (st_replay, body_replay) = call_as(
        &h.app,
        "GET",
        "/api/events/replay?peer=dev&since=0",
        &h.human,
        None,
        Value::Null,
    )
    .await;
    assert_eq!(
        st_replay,
        StatusCode::CONFLICT,
        "L4: /api/events/replay?peer=<ambiguous> must return 409: {body_replay}"
    );

    let (st_sse, body_sse) = call_as(
        &h.app,
        "GET",
        "/api/events?peer=dev&since=0",
        &h.human,
        None,
        Value::Null,
    )
    .await;
    assert_eq!(
        st_sse,
        StatusCode::CONFLICT,
        "L4: /api/events?peer=<ambiguous> must return 409: {body_sse}"
    );
}
