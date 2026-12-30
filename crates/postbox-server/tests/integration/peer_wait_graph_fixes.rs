//! Regression tests for proven peer wait-graph and relay concurrency fixes (F5, F4, F3, F2).

use std::net::Ipv4Addr;
use std::sync::Arc;

use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use axum::{routing::post, Json, Router};
use futures::FutureExt;
use postbox_core::{Config, Principal};
use postbox_server::events::{ResponseEventKind, SubscriptionTarget};
use postbox_server::liveness::{AskFailureReason, AskLifecycle, AskResolution};
use postbox_server::{now_secs, router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tower::ServiceExt;

const B: &str = "b@node";

type Delivery = (Value, Option<oneshot::Sender<StatusCode>>);

struct Harness {
    state: Arc<AppState>,
    app: Router,
    a: String,
    owner: String,
    human: String,
}

impl Harness {
    fn new() -> Self {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let mut issue = |principal| store.issue_token(&principal, "model", 1).unwrap();
        let a = issue(Principal::Agent { id: "a".into() });
        let owner = issue(Principal::Agent { id: "owner".into() });
        let human = issue(Principal::Human {
            id: "operator".into(),
        });
        let state = AppState::new(store);
        Self {
            app: router(Arc::clone(&state)),
            state,
            a,
            owner,
            human,
        }
    }

    async fn call(&self, method: &str, uri: &str, actor: &str, body: Value) -> (StatusCode, Value) {
        let builder = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {actor}"))
            .header("content-type", "application/json");
        let req = if body.is_null() {
            builder.body(Body::empty()).unwrap()
        } else {
            builder.body(Body::from(body.to_string())).unwrap()
        };
        let res = self.app.clone().oneshot(req).await.unwrap();
        let status = res.status();
        let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
        let out = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes)));
        (status, out)
    }

    async fn setup_remote_sink(&self, peer: &str) -> mpsc::UnboundedReceiver<Delivery> {
        self.state.federation.set_allow_local_federation(true);
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let (tx, rx) = mpsc::unbounded_channel();
        let stop = tx.clone();
        let sink = Router::new().route(
            "/api/federation/forward",
            post(move |Json(msg): Json<Value>| async move {
                tx.send((msg, None)).unwrap();
                StatusCode::OK
            }),
        );
        tokio::spawn(async move {
            axum::serve(listener, sink)
                .with_graceful_shutdown(async move { stop.closed().await })
                .await
                .unwrap();
        });
        let (st, body) = self
            .call(
                "POST",
                "/api/peers/register",
                &self.human,
                json!({"peer": peer, "endpoint": endpoint}),
            )
            .await;
        assert_eq!(st, StatusCode::OK, "register remote route: {body}");
        rx
    }
}

#[tokio::test]
async fn a_send_to_a_name_that_nobody_has_says_so_and_still_waits_for_it() {
    let h = Harness::new();
    let send = |to: &str| h.call("POST", "/api/peers/send", &h.a, json!({"from":"a", "to":to, "text":to}));
    for (op, peer) in [("register", "b-1234@node"), ("register", B), ("disconnect", B)] {
        let (status, _) = h.call("POST", &format!("/api/peers/{op}"), &h.owner, json!({"peer": peer})).await;
        assert_eq!(status, StatusCode::OK);
    }

    let (status, sent) = send("c").await;
    assert_eq!((status, &sent["status"]), (StatusCode::OK, &json!("queued")));
    let note = sent["note"].as_str().unwrap();
    assert!(note.starts_with("No session is registered with this name now."), "{note}");
    let (_, sent) = send("b-123").await;
    assert!(sent["note"].as_str().unwrap().contains("b-1234@node"), "{sent}");

    // A session that is offline, and one that the hub took off its list after a while, still has its name.
    for peer in ["b", B] {
        let (_, sent) = send(peer).await;
        assert_eq!((&sent["status"], sent.get("note")), (&json!("delivered"), None));
        h.state.sweep_liveness(now_secs() + 600).await;
    }

    let (_, inbox) = h.call("GET", "/api/peers/inbox/c", &h.human, Value::Null).await;
    assert_eq!(inbox[0]["text"], "c");

    // A name that is too long to be one is not compared with each session, and does not come back in the note.
    let long = "b".repeat(5000);
    let (status, sent) = h.call("POST", "/api/peers/send", &h.a, json!({"from":"a", "to":long, "text":"hi"})).await;
    assert_eq!(status, StatusCode::OK);
    assert!(sent["note"].as_str().unwrap().len() < 200);
}

#[test]
fn f5_record_immediate_failure_never_overwrites_pending_or_leaks_edge() {
    let h = Harness::new();
    let now = now_secs();
    let mut rx = h
        .state
        .liveness
        .register_ask("q-f5".into(), "a".into(), B.into(), now, 30_000)
        .unwrap();
    assert_eq!(h.state.liveness.active_wait_edges(), 1);

    // Calling record_immediate_failure on an existing Pending ask must NOT overwrite it,
    // must NOT drop its oneshot sender, and must NOT orphan its wait-graph edge.
    assert!(
        !h.state
            .liveness
            .record_immediate_failure("q-f5".into(), AskFailureReason::Cancelled, now),
        "record_immediate_failure must return false for existing Pending ask"
    );

    assert!(
        matches!(
            h.state.liveness.get_lifecycle("q-f5"),
            Some(AskLifecycle::Pending { .. })
        ),
        "record_immediate_failure overwrote Pending ask"
    );
    assert_eq!(
        rx.try_recv(),
        Err(oneshot::error::TryRecvError::Empty),
        "record_immediate_failure dropped pending waiter sender"
    );

    // Sweep at deadline cleanly fails the ask and removes its wait-graph edge.
    let failed = h.state.liveness.sweep(now + 30, &[]);
    assert_eq!(failed.len(), 1);
    assert_eq!(failed[0].reason, AskFailureReason::Timeout);
    assert_eq!(
        rx.try_recv().unwrap(),
        AskResolution::Failed(AskFailureReason::Timeout)
    );
    assert_eq!(h.state.liveness.active_wait_edges(), 0);
}

#[tokio::test]
async fn f3_same_asker_cannot_reuse_retained_replied_or_failed_ask_id() {
    let h = Harness::new();
    let (st, v) = h
        .call("POST", "/api/peers/register", &h.owner, json!({"peer": B}))
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    // 1. Replied ask ID cannot be reused by the same asker.
    let (st, v) = h
        .call(
            "POST",
            "/api/peers/ask",
            &h.a,
            json!({
                "from": "a",
                "to": "b",
                "text": "first",
                "correlation_id": "q-replied",
                "wait": false
            }),
        )
        .await;
    assert_eq!(st, StatusCode::ACCEPTED, "{v}");

    let (st, v) = h
        .call(
            "POST",
            "/api/peers/reply",
            &h.owner,
            json!({"from": B, "correlation_id": "q-replied", "text": "answer"}),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert!(matches!(
        h.state.liveness.get_lifecycle("q-replied"),
        Some(AskLifecycle::Replied { .. })
    ));

    let (st, v) = h
        .call(
            "POST",
            "/api/peers/ask",
            &h.a,
            json!({
                "from": "a",
                "to": "b",
                "text": "reused",
                "correlation_id": "q-replied",
                "wait": false
            }),
        )
        .await;
    assert_eq!(
        st,
        StatusCode::CONFLICT,
        "reusing retained Replied ID must return 409: {v}"
    );
    assert_eq!(v["code"], "duplicate_ask_id", "{v}");
    assert!(matches!(
        h.state.liveness.get_lifecycle("q-replied"),
        Some(AskLifecycle::Replied { ref reply, .. }) if reply == "answer"
    ));
    assert_eq!(h.state.liveness.active_wait_edges(), 0);

    // 2. Failed ask ID (via disconnect / PeerOffline) cannot be reused by the same asker.
    let (st, v) = h
        .call(
            "POST",
            "/api/peers/ask",
            &h.a,
            json!({
                "from": "a",
                "to": "b",
                "text": "will-fail",
                "correlation_id": "q-failed",
                "wait": false
            }),
        )
        .await;
    assert_eq!(st, StatusCode::ACCEPTED, "{v}");
    let (st, v) = h
        .call("POST", "/api/peers/disconnect", &h.owner, json!({"peer": B}))
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert!(matches!(
        h.state.liveness.get_lifecycle("q-failed"),
        Some(AskLifecycle::Failed {
            reason: AskFailureReason::PeerOffline,
            ..
        })
    ));

    // Re-register peer online, then try to reuse `q-failed`.
    let (st, v) = h
        .call("POST", "/api/peers/register", &h.owner, json!({"peer": B}))
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let (st, v) = h
        .call(
            "POST",
            "/api/peers/ask",
            &h.a,
            json!({
                "from": "a",
                "to": "b",
                "text": "reuse-failed",
                "correlation_id": "q-failed",
                "wait": false
            }),
        )
        .await;
    assert_eq!(
        st,
        StatusCode::CONFLICT,
        "reusing retained Failed ID must return 409: {v}"
    );
    assert_eq!(v["code"], "duplicate_ask_id", "{v}");
    assert!(matches!(
        h.state.liveness.get_lifecycle("q-failed"),
        Some(AskLifecycle::Failed {
            reason: AskFailureReason::PeerOffline,
            ..
        })
    ));
    assert_eq!(h.state.liveness.active_wait_edges(), 0);
}

#[tokio::test]
async fn f2_removing_remote_route_fails_pending_asks_immediately_and_preserves_unregistered_local() {
    let h = Harness::new();
    let mut remote_rx = h.setup_remote_sink(B).await;

    // F1 policy check: an ask to an unregistered local peer queues and must NOT be affected
    // when an unrelated remote route is removed.
    let (st, v) = h
        .call(
            "POST",
            "/api/peers/ask",
            &h.a,
            json!({
                "from": "a",
                "to": "ghost@local",
                "text": "queued local",
                "correlation_id": "q-local-unreg",
                "wait": false,
                "timeout_ms": 300_000
            }),
        )
        .await;
    assert_eq!(st, StatusCode::ACCEPTED, "{v}");

    // Async pending ask to remote route `b@node` (addressed by short name `b`).
    let cursor = h.state.event_journal.head_seq();
    let (st, v) = h
        .call(
            "POST",
            "/api/peers/ask",
            &h.a,
            json!({
                "from": "a",
                "to": "b",
                "text": "remote async",
                "correlation_id": "q-remote-async",
                "wait": false,
                "timeout_ms": 300_000
            }),
        )
        .await;
    assert_eq!(st, StatusCode::ACCEPTED, "{v}");
    assert_eq!(remote_rx.recv().await.unwrap().0["correlation_id"], "q-remote-async");

    // Blocking (`wait: true`) pending ask to remote route `b@node`.
    let app_wait = h.app.clone();
    let tok_a = h.a.clone();
    let blocking_ask = tokio::spawn(async move {
        let req = Request::builder()
            .method("POST")
            .uri("/api/peers/ask")
            .header("authorization", format!("Bearer {tok_a}"))
            .header("content-type", "application/json")
            .body(Body::from(
                json!({
                    "from": "a",
                    "to": B,
                    "text": "remote sync",
                    "correlation_id": "q-remote-sync",
                    "wait": true,
                    "timeout_ms": 300_000
                })
                .to_string(),
            ))
            .unwrap();
        let res = app_wait.oneshot(req).await.unwrap();
        let st = res.status();
        let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
        let val: Value = serde_json::from_slice(&bytes).unwrap();
        (st, val)
    });
    assert_eq!(remote_rx.recv().await.unwrap().0["correlation_id"], "q-remote-sync");
    assert_eq!(h.state.liveness.active_wait_edges(), 3);

    // Delete the remote route: both pending remote asks must fail immediately with PeerOffline.
    let (st, del_body) = h
        .call(
            "DELETE",
            &format!("/api/peers/routes/{B}"),
            &h.human,
            Value::Null,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{del_body}");

    // Blocking waiter must wake immediately with 503 peer_offline.
    let (wait_st, wait_body) = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        blocking_ask,
    )
    .await
    .expect("blocking ask did not wake on route removal")
    .unwrap();
    assert_eq!(wait_st, StatusCode::SERVICE_UNAVAILABLE, "{wait_body}");
    assert_eq!(wait_body["code"], "peer_offline", "{wait_body}");

    // Both remote asks are terminal Failed(PeerOffline) and emitted AskFailed events.
    for id in ["q-remote-async", "q-remote-sync"] {
        assert!(
            matches!(
                h.state.liveness.get_lifecycle(id),
                Some(AskLifecycle::Failed {
                    reason: AskFailureReason::PeerOffline,
                    ..
                })
            ),
            "{id} must fail immediately with PeerOffline"
        );
        let mut sub = h.state.event_journal.subscribe(
            SubscriptionTarget::Ask { ask_id: id.into() },
            Some(cursor),
        );
        let ev = sub.next_event().now_or_never().flatten().map(|e| e.event);
        assert!(
            matches!(
                ev,
                Some(ResponseEventKind::AskFailed { ref ask_id, ref target, ref reason, .. })
                    if ask_id == id && target == B && reason == "peer_offline"
            ),
            "{id}: expected AskFailed(peer_offline), got {ev:?}"
        );
    }

    // Unregistered local ask (F1) remains Pending with its 1 wait-graph edge intact.
    assert!(matches!(
        h.state.liveness.get_lifecycle("q-local-unreg"),
        Some(AskLifecycle::Pending { .. })
    ));
    assert_eq!(h.state.liveness.active_wait_edges(), 1);
}

#[tokio::test]
async fn f4_f3_duplicate_id_against_offline_target_returns_409_and_preserves_terminal_record() {
    let h = Harness::new();
    let (st, v) = h
        .call("POST", "/api/peers/register", &h.owner, json!({"peer": B}))
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let (st, v) = h
        .call("POST", "/api/peers/disconnect", &h.owner, json!({"peer": B}))
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    // First ask to offline target fails 503 peer_offline with zero wait edges.
    let (st, v) = h
        .call(
            "POST",
            "/api/peers/ask",
            &h.a,
            json!({
                "from": "a",
                "to": "b",
                "text": "offline-1",
                "correlation_id": "q-off",
                "wait": false
            }),
        )
        .await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "{v}");
    assert_eq!(v["code"], "peer_offline", "{v}");
    assert_eq!(h.state.liveness.active_wait_edges(), 0);

    // Reusing `q-off` against the offline target must return 409 duplicate_ask_id, not 503.
    let (st, v) = h
        .call(
            "POST",
            "/api/peers/ask",
            &h.a,
            json!({
                "from": "a",
                "to": "b",
                "text": "offline-2",
                "correlation_id": "q-off",
                "wait": false
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["code"], "duplicate_ask_id", "{v}");
    assert!(matches!(
        h.state.liveness.get_lifecycle("q-off"),
        Some(AskLifecycle::Failed {
            reason: AskFailureReason::PeerOffline,
            ..
        })
    ));
    assert_eq!(h.state.liveness.active_wait_edges(), 0);
}
