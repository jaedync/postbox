//! A forum notification is one addressed thread reply, not a second direct message.
use std::sync::Arc;

use axum::body::{Body, to_bytes};
use axum::http::Request;
use postbox_core::Principal;
use postbox_core::rpc::RpcRequest;
use postbox_server::federation::{PEER_OFFLINE_AFTER_SECS, PEER_STALE_AFTER_SECS};
use postbox_server::{AppState, ServerMode, router};
use postbox_store::Store;
use serde_json::{Value, json};
use tower::ServiceExt;

const WIRE: &str = "worker@one";
const REGISTER: &str = "/api/peers/register";
const HEARTBEAT: &str = "/api/peers/heartbeat";

fn listener(wire: &str) -> Value {
    json!({"peer":wire, "forum_listening":true, "forum_receipts":true})
}

struct Hub {
    state: Arc<AppState>,
    app: axum::Router,
    human: String,
    agent: String,
    thread: String,
}

impl Hub {
    fn new(mut store: Store) -> Self {
        let human = store
            .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
            .unwrap();
        let agent = store
            .issue_token(
                &Principal::Agent {
                    id: "worker".into(),
                },
                "pi",
                1,
            )
            .unwrap();
        let thread = store
            .create_thread("topic", "Topic", Store::target_any(), [], 1)
            .unwrap()
            .id;
        let state = AppState::new_with_config(store, ServerMode::Hub, None);
        let app = router(state.clone());
        Self {
            state,
            app,
            human,
            agent,
            thread,
        }
    }

    async fn request(&self, token: &str, path: &str, body: Option<Value>, status: u16) -> Value {
        let mut req = Request::builder().uri(path);
        if !token.is_empty() {
            req = req.header("authorization", format!("Bearer {token}"));
        }
        let req = match body {
            Some(body) => req
                .method("POST")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string())),
            None => req.body(Body::empty()),
        }
        .unwrap();
        let response = self.app.clone().oneshot(req).await.unwrap();
        assert_eq!(response.status(), status, "{path}");
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        if status >= 400 && status != 408 {
            return Value::Null;
        }
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn reply(&self, token: &str, notify: Option<Value>, status: u16) -> Value {
        let mut body = json!({"kind":"comment", "body":"Check the draft"});
        if let Some(value) = notify {
            body["notify_peer"] = value;
        }
        let path = format!("/api/threads/{}/messages", self.thread);
        self.request(token, &path, Some(body), status).await
    }

    async fn assert_listening(&self, wire: &str, expected: bool) {
        let peers = self.request(&self.human, "/api/peers", None, 200).await;
        let peer = peers
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["address"] == wire)
            .unwrap();
        assert_eq!(peer["forum_listening"], expected, "{peer}");
    }
}

#[tokio::test]
async fn one_addressed_reply_reaches_only_its_wire_live_and_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("forum.db");
    let mut hub = Hub::new(Store::open(&path, Default::default()).unwrap());
    for wire in [WIRE, "worker@two"] {
        hub.request(&hub.agent, REGISTER, Some(listener(wire)), 200)
            .await;
    }
    let wait = "/api/wait?peer=worker@one&since=0&timeout_ms=10000";
    let event = {
        let mut live = std::pin::pin!(hub.request(&hub.agent, wait, None, 200));
        assert!(futures::poll!(&mut live).is_pending());
        for writer in [&hub.agent, &hub.human] {
            let msg = hub.reply(writer, None, 201).await;
            assert!(msg.get("notify_peer").is_none());
        }
        hub.reply(&hub.human, Some(json!("worker@two")), 201).await;
        assert!(futures::poll!(&mut live).is_pending());
        let msg = hub.reply(&hub.human, Some(json!(WIRE)), 201).await;
        assert_eq!(msg["notify_peer"], WIRE);
        let event = live.await["event"].clone();
        assert_eq!(event["kind"], "thread_reply");
        assert_eq!(event["via"], "human");
        assert_eq!(event["notify_peer"], WIRE);
        assert_eq!(event["message_id"], msg["id"]);
        assert_eq!(event["body"], msg["body"]);
        assert_eq!(event["seq"], msg["event_seq"]);
        assert_eq!(event["seq"], 4);
        event
    };
    assert_eq!(hub.state.event_journal.head_seq(), 4);
    let rows = hub
        .request(
            &hub.human,
            &format!("/api/threads/{}/messages", hub.thread),
            None,
            200,
        )
        .await;
    assert_eq!(rows.as_array().unwrap().len(), 4);
    assert_eq!(rows[3]["id"], event["message_id"]);
    let inbox = hub
        .request(&hub.agent, "/api/peers/inbox/worker@one", None, 200)
        .await;
    assert_eq!(inbox, json!([]));

    // Replay must not depend on a cached capability or a live registration.
    drop(hub.app);
    drop(hub.state);
    hub.state = AppState::new_with_config(
        Store::open(&path, Default::default()).unwrap(),
        ServerMode::Hub,
        None,
    );
    hub.app = router(hub.state.clone());
    let replay = hub
        .request(&hub.agent, &format!("{wait}&replies_only=true"), None, 200)
        .await;
    assert_eq!(replay["event"], event);
    for (since, expected) in [None, None, Some("worker@two"), Some(WIRE)]
        .into_iter()
        .enumerate()
    {
        let wait = format!(
            "/api/wait?thread_id={}&since={since}&timeout_ms=1",
            hub.thread
        );
        let replay = hub.request(&hub.human, &wait, None, 200).await;
        assert_eq!(
            replay["event"].get("notify_peer"),
            expected.map(|s| json!(s)).as_ref()
        );
        assert_eq!(replay["event"]["seq"], since + 1);
    }
    for filter in [
        "peer=worker&since=0",
        "peer=worker::worker@one&since=0",
        "peer=worker@one&since=4",
        "peer=worker@two&since=3",
    ] {
        hub.request(
            &hub.human,
            &format!("/api/wait?{filter}&timeout_ms=1"),
            None,
            408,
        )
        .await;
    }
}

#[tokio::test]
async fn reroute_wakes_the_new_peer_but_not_a_thread_waiter() {
    let hub = Hub::new(Store::open_in_memory(Default::default()).unwrap());
    let next = "worker@two";
    for wire in [WIRE, next] {
        hub.request(&hub.agent, REGISTER, Some(listener(wire)), 200)
            .await;
    }
    let first = hub.reply(&hub.human, Some(json!(WIRE)), 201).await;
    let wait = format!(
        "/api/wait?thread_id={}&since=1&replies_only=true",
        hub.thread
    );
    let mut live = std::pin::pin!(hub.request(&hub.agent, &wait, None, 200));
    assert!(futures::poll!(&mut live).is_pending());
    hub.request(
        &hub.human,
        &format!("/api/threads/{}/notifications/reroute", hub.thread),
        Some(json!({"delivery_ids":[first["delivery_id"]], "notify_peer":next})),
        200,
    )
    .await;
    assert!(futures::poll!(&mut live).is_pending());
    let timeout = hub
        .request(&hub.agent, &format!("{wait}&timeout_ms=1"), None, 408)
        .await;
    assert_eq!(timeout["last_seq"], 2);
    for filter in [String::new(), format!("&peer={next}&replies_only=true")] {
        let url = format!("/api/wait?since=1&timeout_ms=1{filter}");
        let replay = hub.request(&hub.agent, &url, None, 200).await;
        assert_eq!(replay["event"]["seq"], 2);
        assert_eq!(replay["event"]["rerouted"], true);
        assert_eq!(replay["event"]["message_id"], first["id"]);
    }
    let second = hub.reply(&hub.human, None, 201).await;
    let delivered = live.await;
    assert_eq!(delivered["event"]["seq"], 3);
    assert_eq!(delivered["event"]["message_id"], second["id"]);
    assert_eq!(hub.request(&hub.agent, &wait, None, 200).await, delivered);
}

#[tokio::test]
async fn rejects_invalid_or_unauthorized_notifications_before_saving() {
    let hub = Hub::new(Store::open_in_memory(Default::default()).unwrap());
    hub.request(&hub.agent, REGISTER, Some(listener(WIRE)), 200)
        .await;
    hub.reply("", Some(json!(WIRE)), 401).await;
    hub.reply(&hub.agent, Some(json!(WIRE)), 403).await;
    for bad in [
        "",
        "worker",
        "worker@",
        "worker@@one",
        " worker@one",
        "worker@one ",
        "worker::worker@one",
    ] {
        hub.reply(&hub.human, Some(json!(bad)), 400).await;
    }
    for bad in [Value::Null, json!(true), json!([WIRE])] {
        hub.reply(&hub.human, Some(bad), 422).await;
    }
    for unknown in ["worker@missing", "Worker@one"] {
        hub.reply(&hub.human, Some(json!(unknown)), 409).await;
    }
    let rows = hub
        .request(
            &hub.human,
            &format!("/api/threads/{}/messages", hub.thread),
            None,
            200,
        )
        .await;
    assert_eq!(rows, json!([]));
    assert_eq!(hub.state.event_journal.head_seq(), 0);
}

#[tokio::test]
async fn each_presence_update_must_opt_in_again_even_on_the_same_address() {
    let hub = Hub::new(Store::open_in_memory(Default::default()).unwrap());
    let mut previous = false;
    let legacy = json!({"peer":WIRE, "forum_listening":true});
    let no_receipts = json!({"peer":WIRE, "forum_listening":true, "forum_receipts":false});
    let disabled = json!({"peer":WIRE, "forum_listening":false, "forum_receipts":true});
    for (route, mut body, listening) in [
        (REGISTER, legacy.clone(), false),
        (HEARTBEAT, listener(WIRE), true),
        (HEARTBEAT, legacy.clone(), false),
        (REGISTER, listener(WIRE), true),
        (REGISTER, legacy, false),
        (HEARTBEAT, listener(WIRE), true),
        (HEARTBEAT, no_receipts.clone(), false),
        (REGISTER, no_receipts, false),
        (REGISTER, json!({"peer":WIRE, "forum_receipts":true}), false),
        (HEARTBEAT, disabled, false),
        (REGISTER, listener(WIRE), true),
        (REGISTER, json!({"peer":WIRE}), false),
        (HEARTBEAT, listener(WIRE), true),
        (HEARTBEAT, json!({"peer":WIRE}), false),
        (REGISTER, listener(WIRE), true),
        ("/api/peers/disconnect", json!({"peer":WIRE}), false),
        (HEARTBEAT, json!({"peer":WIRE}), false),
    ] {
        body["harness"] = json!("pi");
        let mut updates = hub.state.subscribe_events();
        let peer = hub.request(&hub.agent, route, Some(body), 200).await;
        if previous != listening {
            assert_eq!(updates.try_recv().expect(route).kind, "peer_updated");
        }
        previous = listening;
        if route == REGISTER || route == HEARTBEAT {
            assert_eq!(peer["forum_listening"], listening);
        }
        hub.assert_listening(WIRE, listening).await;
        hub.reply(
            &hub.human,
            Some(json!(WIRE)),
            if listening { 201 } else { 409 },
        )
        .await;
    }
    assert_eq!(hub.state.event_journal.head_seq(), 6);
}

#[tokio::test]
async fn human_presence_never_advertises_a_forum_listener() {
    let hub = Hub::new(Store::open_in_memory(Default::default()).unwrap());
    hub.request(&hub.agent, REGISTER, Some(listener(WIRE)), 200)
        .await;
    for (route, wire) in [
        (HEARTBEAT, WIRE),
        (REGISTER, "owner@one"),
        (HEARTBEAT, "owner@two"),
    ] {
        let peer = hub
            .request(&hub.human, route, Some(listener(wire)), 200)
            .await;
        assert_eq!(peer["forum_listening"], false);
        hub.assert_listening(wire, false).await;
        hub.reply(&hub.human, Some(json!(wire)), 409).await;
    }
    assert_eq!(hub.state.event_journal.head_seq(), 0);
}

#[tokio::test]
async fn presence_expiry_revokes_the_route_until_a_new_opt_in() {
    let hub = Hub::new(Store::open_in_memory(Default::default()).unwrap());
    for ttl in [PEER_STALE_AFTER_SECS, PEER_OFFLINE_AFTER_SECS] {
        let peer = hub
            .request(&hub.agent, HEARTBEAT, Some(listener(WIRE)), 200)
            .await;
        let seen = peer["last_seen_at"].as_u64().unwrap();
        let mut updates = hub.state.subscribe_events();
        hub.state.sweep_liveness(seen + ttl).await;
        assert_eq!(updates.try_recv().unwrap().kind, "peer_updated");
        hub.state.sweep_liveness(seen + ttl + 1).await;
        assert!(
            updates.is_empty(),
            "expiry must not repeat on the next tick"
        );
        hub.reply(&hub.human, Some(json!(WIRE)), 409).await;
        hub.assert_listening(WIRE, false).await;
    }
    assert_eq!(hub.state.event_journal.head_seq(), 0);
}

#[tokio::test]
async fn no_implicit_opt_in_for_socket_aliases_or_malformed_capabilities() {
    let hub = Hub::new(Store::open_in_memory(Default::default()).unwrap());
    hub.state
        .handle_rpc(RpcRequest::Register {
            id: "worker".into(),
            name: "worker".into(),
            machine: "one".into(),
            cwd: ".".into(),
        })
        .await;
    hub.assert_listening(WIRE, false).await;
    hub.reply(&hub.human, Some(json!(WIRE)), 409).await;
    for (route, status) in [(REGISTER, 422), (HEARTBEAT, 400)] {
        for field in ["forum_listening", "forum_receipts"] {
            for invalid in [json!("true"), json!(1), Value::Null] {
                let mut body = listener(WIRE);
                body[field] = invalid;
                hub.request(&hub.agent, route, Some(body), status).await;
            }
        }
    }
    hub.request(&hub.agent, HEARTBEAT, Some(listener(WIRE)), 200)
        .await;
    hub.assert_listening(WIRE, true).await;
    let (_, other) = hub
        .state
        .store
        .lock()
        .unwrap()
        .issue_scoped_token("agent", "other", "pi", 1)
        .unwrap();
    for route in [REGISTER, HEARTBEAT] {
        hub.request(
            &other,
            route,
            Some(json!({"peer": WIRE, "forum_listening":false})),
            403,
        )
        .await;
    }
    hub.request(&hub.agent, HEARTBEAT, Some(listener("worker")), 400)
        .await;
    hub.assert_listening(WIRE, true).await;
}
