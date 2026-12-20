//! Exercise journal boundaries through the router without timers or remote peers.
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, BodyDataStream, to_bytes};
use axum::http::Request;
use futures::StreamExt;
use postbox_core::Principal;
use postbox_core::rpc::{RpcRequest, RpcResponse};
use postbox_server::events::{EventJournal, ResponseEventKind, SubscriptionTarget};
use postbox_server::{AppState, router};
use postbox_store::Store;
use serde_json::{Value, json};
use tokio::time::timeout;
use tower::ServiceExt;

struct Hub {
    state: Arc<AppState>,
    app: axum::Router,
    token: String,
}

impl Hub {
    fn new() -> Self {
        Self::with_journal(EventJournal::with_capacity(3))
    }

    fn with_journal(journal: EventJournal) -> Self {
        let mut store = Store::open_in_memory(Default::default()).unwrap();
        let token = store
            .issue_token(&Principal::Human { id: "test".into() }, "test", 1)
            .unwrap();
        let mut state = AppState::new(store);
        Arc::get_mut(&mut state).unwrap().event_journal = journal;
        let app = router(Arc::clone(&state));
        Self { state, app, token }
    }

    fn request(&self, path: &str) -> axum::http::request::Builder {
        Request::builder()
            .uri(path)
            .header("authorization", format!("Bearer {}", self.token))
    }

    async fn json(&self, path: &str, body: Option<Value>, status: u16) -> Value {
        let request = match body {
            Some(body) => self
                .request(path)
                .method("POST")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string())),
            None => self.request(path).body(Body::empty()),
        }
        .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), status, "{path}");
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8(bytes.to_vec()).unwrap()))
    }

    async fn stream(&self, path: &str, cursor: Option<u64>) -> BodyDataStream {
        let mut builder = self.request(path);
        if let Some(seq) = cursor {
            builder = builder.header("last-event-id", seq);
        }
        let response = self
            .app
            .clone()
            .oneshot(builder.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let mut stream = response.into_body().into_data_stream();
        assert!(frame(&mut stream).await.contains("connected"));
        stream
    }

    fn publish(&self, n: u64) {
        self.state.event_journal.publish(
            ResponseEventKind::AskReplied {
                ask_id: "a".into(),
                from: "worker".into(),
                from_handle: None,
                from_label: None,
                reply: n.to_string(),
            },
            n,
        );
    }
}

async fn frame(stream: &mut BodyDataStream) -> String {
    let bytes = timeout(Duration::from_secs(2), stream.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    String::from_utf8(bytes.to_vec()).unwrap()
}

#[tokio::test]
async fn sse_reconnect_uses_last_delivered_id_instead_of_replaying_the_original_url() {
    let hub = Hub::new();
    for n in 1..=3 {
        hub.publish(n);
    }
    let mut resumed = hub.stream("/api/events?since=0", Some(2)).await;
    let next = frame(&mut resumed).await;
    assert!(next.contains("id: 3\n"), "{next}");
    hub.publish(4);
    assert!(frame(&mut resumed).await.contains("id: 4\n"));
}

#[tokio::test]
async fn peer_watch_ignores_digests_but_thread_history_keeps_them() {
    use postbox_core::{DeliveryEvent, DeliveryKind};
    let hub = Hub::new();
    for kind in [DeliveryKind::Digest, DeliveryKind::Wake] {
        hub.state.event_journal.publish(
            ResponseEventKind::ThreadStateChanged {
                thread_id: "topic".into(),
                phase: "waiting_agent".into(),
                actor: None,
                deliveries: vec![DeliveryEvent {
                    agent: "worker".into(),
                    kind,
                }],
            },
            1,
        );
    }
    let thread = hub
        .json("/api/wait?thread_id=topic&since=0", None, 200)
        .await;
    let peer = hub.json("/api/wait?peer=worker&since=0", None, 200).await;
    assert_eq!(thread["event"]["seq"], 1);
    assert_eq!(peer["event"]["seq"], 2);
}

#[tokio::test]
async fn matching_live_wait_reports_an_ahead_cursor_reset() {
    let hub = Hub::new();
    let mut wait = Box::pin(hub.json("/api/wait?ask_id=a&since=99", None, 200));
    assert!(futures::poll!(&mut wait).is_pending());
    assert!(hub.state.event_journal.has_ask_watcher("a"));
    hub.publish(1);
    let matched = wait.await;
    assert_eq!(matched["cursor_reset"], true);
    assert_eq!(matched["event"]["seq"], 1);
}

#[tokio::test]
async fn history_loss_is_visible_without_discarding_the_remaining_replay() {
    let hub = Hub::new();
    for n in 1..=5 {
        hub.publish(n);
    }
    let mut stream = hub.stream("/api/events?since=0", None).await;
    let gap = frame(&mut stream).await;
    assert!(
        gap.contains("event: resync") && gap.contains("\"missed\":2"),
        "{gap}"
    );
    assert!(frame(&mut stream).await.contains("id: 3\n"));
    let found = hub.json("/api/wait?since=0&timeout_ms=1", None, 200).await;
    assert_eq!(found["missed"], 2);
    assert_eq!(found["event"]["seq"], 3);
    let timed = hub
        .json("/api/wait?ask_id=other&since=0&timeout_ms=1", None, 408)
        .await;
    assert_eq!(timed["missed"], 2);
    assert_eq!(timed["last_seq"], 5);
    let exact = hub.json("/api/wait?since=2&timeout_ms=1", None, 200).await;
    assert!(exact.get("missed").is_none());
    assert_eq!(exact["event"]["seq"], 3);
}

#[tokio::test]
async fn a_browser_stream_can_ask_for_visible_heartbeats() {
    let hub = Hub::new();
    // Keepalive comments never reach EventSource listeners, so a page cannot see them.
    let mut beating = hub.stream("/api/events?heartbeat=true", None).await;
    let beat = frame(&mut beating).await;
    assert!(beat.contains("event: heartbeat\n"), "{beat}");
    assert!(!beat.contains("id:"), "a heartbeat must not move Last-Event-ID: {beat}");
    hub.publish(1);
    assert!(frame(&mut beating).await.contains("id: 1\n"));

    let mut quiet = hub.stream("/api/events?since=1", None).await;
    assert!(
        timeout(Duration::from_millis(200), quiet.next()).await.is_err(),
        "streams without the opt-in keep the old frames"
    );
}

#[tokio::test]
async fn idle_sse_disconnect_releases_its_ask_watcher_without_another_publication() {
    let hub = Hub::new();
    let stream = hub.stream("/api/events?ask_id=idle", None).await;
    assert!(hub.state.event_journal.has_ask_watcher("idle"));
    drop(stream);
    timeout(Duration::from_secs(2), async {
        while hub.state.event_journal.has_ask_watcher("idle") {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("idle stream left a watcher behind");
}

// Try a real inbox poll at the last instant before an ask becomes replayable.
// If it succeeds, a responder can finish before the pending record exists.
#[derive(Default)]
struct PollDuringPublish(std::sync::OnceLock<std::sync::Weak<AppState>>);

impl postbox_server::events::EventSeqPersister for PollDuringPublish {
    fn persist_seq(&self, seq: u64, _: u64) -> Result<(), String> {
        use futures::FutureExt;
        assert_eq!(seq, 1);
        let state = self.0.get().unwrap().upgrade().unwrap();
        let poll = state.handle_rpc(RpcRequest::PollInbox {
            peer: "worker".into(),
        });
        if let Some(response) = poll.now_or_never() {
            assert!(
                matches!(response, RpcResponse::Ok { messages: Some(m), .. } if m.is_empty()),
                "the worker can read the ask before publication"
            );
        }
        Ok(())
    }
}

async fn pending_ask_hub() -> Hub {
    let probe = Arc::new(PollDuringPublish::default());
    let hub = Hub::with_journal(EventJournal::with_persistence(3, 0, Some(probe.clone())));
    probe.0.set(Arc::downgrade(&hub.state)).unwrap();
    let registered = hub
        .state
        .handle_rpc(RpcRequest::Register {
            id: "worker@local".into(),
            name: "worker".into(),
            machine: "local".into(),
            cwd: ".".into(),
        })
        .await;
    assert!(matches!(registered, RpcResponse::Ok { .. }));
    hub
}

async fn confirm_pending_ask(hub: &Hub) {
    assert_eq!(hub.state.event_journal.head_seq(), 1);
    let response = hub
        .state
        .handle_rpc(RpcRequest::PollInbox {
            peer: "worker".into(),
        })
        .await;
    assert!(matches!(response, RpcResponse::Ok { messages: Some(m), .. }
        if m.len() == 1 && m[0].ask_id.is_some()));
}

#[tokio::test]
async fn rpc_ask_is_not_pollable_before_publication() {
    let hub = pending_ask_hub().await;
    let mut ask = Box::pin(hub.state.handle_rpc(RpcRequest::Ask {
        from: "origin".into(),
        to: "worker".into(),
        text: "ready?".into(),
        timeout_ms: 10000,
    }));
    assert!(futures::poll!(&mut ask).is_pending());
    confirm_pending_ask(&hub).await;
}

#[tokio::test]
async fn http_ask_is_not_pollable_before_publication() {
    let hub = pending_ask_hub().await;
    let body = json!({"from":"origin", "to":"worker@local", "text":"ready?", "wait":false});
    hub.json("/api/peers/ask", Some(body), 202).await;
    confirm_pending_ask(&hub).await;
}

#[tokio::test]
async fn nonblocking_ask_returns_a_safe_cursor_for_an_immediate_reply() {
    let hub = Hub::new();
    let ask = hub
        .json(
            "/api/peers/ask",
            Some(json!({
                "from":"sender", "to":"worker", "text":"ready?", "wait":false,
            })),
            202,
        )
        .await;
    let id = ask["ask_id"].as_str().unwrap();
    hub.json(
        "/api/peers/reply",
        Some(json!({"from":"worker", "correlation_id":id, "text":"yes"})),
        200,
    )
    .await;
    let cursor = ask["event_seq"].as_u64().expect("missing event_seq");
    let answer = hub
        .json(
            &format!("/api/wait?ask_id={id}&since={cursor}&timeout_ms=1"),
            None,
            200,
        )
        .await;
    assert_eq!(answer["event"]["reply"], "yes");
}

#[tokio::test]
async fn a_live_watcher_does_not_reopen_completed_or_failed_asks() {
    for failed in [false, true] {
        let hub = Hub::new();
        let _watcher = hub
            .state
            .event_journal
            .subscribe(SubscriptionTarget::Ask { ask_id: "a".into() }, None);
        hub.json(
            "/api/peers/ask",
            Some(json!({
                "from":"sender", "to":"worker", "text":"ready?", "correlation_id":"a", "wait":false,
            })),
            202,
        )
        .await;
        let reply = json!({"from":"worker", "correlation_id":"a", "text":"yes"});
        if failed {
            hub.json("/api/peers/disconnect", Some(json!({"peer":"worker"})), 200)
                .await;
        } else {
            hub.json("/api/peers/reply", Some(reply.clone()), 200).await;
        }
        assert_eq!(hub.state.liveness.active_wait_edges(), 0);
        let head = hub.state.event_journal.head_seq();
        let late = hub
            .state
            .handle_rpc(RpcRequest::Reply {
                ask_id: "a".into(),
                from: "worker".into(),
                text: "late".into(),
            })
            .await;
        assert!(matches!(late, RpcResponse::Err { .. }), "{late:?}");
        hub.json("/api/peers/reply", Some(reply), 404).await;
        assert_eq!(hub.state.event_journal.head_seq(), head);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_watcher_only_ask_has_one_winning_reply() {
    let hub = Hub::new();
    let _watcher = hub
        .state
        .event_journal
        .subscribe(SubscriptionTarget::Ask { ask_id: "a".into() }, None);
    let mut replies = tokio::task::JoinSet::new();
    let barrier = Arc::new(tokio::sync::Barrier::new(32));
    for n in 0..32 {
        let state = Arc::clone(&hub.state);
        let barrier = Arc::clone(&barrier);
        replies.spawn(async move {
            barrier.wait().await;
            state
                .handle_rpc(RpcRequest::Reply {
                    ask_id: "a".into(),
                    from: "worker".into(),
                    text: n.to_string(),
                })
                .await
        });
    }
    let mut accepted = 0;
    while let Some(result) = replies.join_next().await {
        match result.unwrap() {
            RpcResponse::Ok { .. } => accepted += 1,
            RpcResponse::Err { code, .. } => assert_eq!(code, "ask_not_found"),
        }
    }
    assert_eq!(accepted, 1);
    assert_eq!(hub.state.event_journal.head_seq(), 1);
}

#[tokio::test]
async fn incoming_relay_messages_wake_peer_subscribers_once_and_preserve_ask_type() {
    let hub = Hub::new();
    let mut cursor = 0;
    let registered = hub
        .state
        .handle_rpc(RpcRequest::Register {
            id: "worker@local".into(),
            name: "worker".into(),
            machine: "local".into(),
            cwd: ".".into(),
        })
        .await;
    assert!(matches!(registered, RpcResponse::Ok { .. }));
    for kind in ["peer_send", "peer_ask"] {
        let data = json!({"kind":kind, "from":"sender", "to":"worker@local", "text":kind, "correlation_id":"a"});
        hub.json("/api/federation/forward", Some(data), 200).await;
        let found = hub
            .json(
                &format!("/api/wait?peer=worker@local&since={cursor}&timeout_ms=1"),
                None,
                200,
            )
            .await;
        let event = &found["event"];
        assert_eq!(event["seq"], cursor + 1);
        assert_eq!(event["kind"], "peer_message");
        assert_eq!(event["text"], kind);
        assert_eq!(
            event["ask_id"].as_str(),
            (kind == "peer_ask").then_some("a")
        );
        let polled = hub
            .state
            .handle_rpc(RpcRequest::PollInbox {
                peer: "worker".into(),
            })
            .await;
        let RpcResponse::Ok {
            messages: Some(messages),
            ..
        } = polled
        else {
            panic!("worker's socket inbox missing");
        };
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].id, event["message_id"]);
        assert_eq!(messages[0].ask_id.as_deref(), event["ask_id"].as_str());
        cursor += 1;
    }
    assert_eq!(hub.state.event_journal.head_seq(), cursor);
    assert_eq!(
        hub.json("/api/peers/inbox/worker@local", None, 200).await,
        json!([])
    );
}

#[tokio::test]
async fn a_forwarded_peer_message_can_reference_a_thread_on_the_sending_hub() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("external.db");
    let open = || {
        let mut store = Store::open(&path, Default::default()).unwrap();
        let token = store
            .issue_token(&Principal::Human { id: "test".into() }, "test", 1)
            .unwrap();
        let state = AppState::new(store);
        Hub {
            app: router(Arc::clone(&state)),
            state,
            token,
        }
    };
    let hub = open();
    let send = json!({
        "kind": "peer_send", "from": "sender", "to": "remote@local",
        "thread_id": "remote-thread", "correlation_id": "c", "text": "hello",
    });
    hub.json("/api/federation/forward", Some(send), 200).await;
    let wait = "/api/wait?peer=remote@local&since=0&timeout_ms=1";
    let resp = hub.json(wait, None, 200).await;
    assert_eq!(resp["event"]["thread_id"], "remote-thread");
    drop(hub);
    assert_eq!(open().json(wait, None, 200).await, resp);
}

async fn read_local(hub: &Hub) -> Vec<String> {
    let result = hub
        .state
        .handle_rpc(RpcRequest::PollInbox {
            peer: "worker".into(),
        })
        .await;
    let RpcResponse::Ok {
        messages: Some(messages),
        ..
    } = result
    else {
        panic!("local inbox unavailable");
    };
    messages.into_iter().map(|m| m.id).collect()
}

#[tokio::test]
async fn local_and_qualified_polls_compete_for_each_bridged_message() {
    let hub = Hub::new();
    let registered = hub
        .state
        .handle_rpc(RpcRequest::Register {
            id: "worker@local".into(),
            name: "worker".into(),
            machine: "local".into(),
            cwd: ".".into(),
        })
        .await;
    assert!(matches!(registered, RpcResponse::Ok { .. }));
    let path = "/api/peers/inbox/worker@local";
    for round in 0..12 {
        let payload = json!({"from":"sender", "to":"worker@local", "text":format!("{round}")});
        hub.json("/api/peers/send", Some(payload), 200).await;
        let (http, socket) = match round % 3 {
            0 => (hub.json(path, None, 200).await, read_local(&hub).await),
            1 => {
                let local = read_local(&hub).await;
                (hub.json(path, None, 200).await, local)
            }
            _ => tokio::join!(hub.json(path, None, 200), read_local(&hub)),
        };
        let messages = http.as_array().unwrap();
        assert_eq!(
            messages.len() + socket.len(),
            1,
            "drain order {}",
            round % 3
        );
    }
}
