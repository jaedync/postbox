//! Agent names: a peer event carries the sender's handle and live label, and
//! `/api/peers` lists the live label beside the permanent handle.

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use postbox_core::rpc::{RpcRequest, RpcResponse};
use postbox_core::Config;
use postbox_server::{router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

const SENDER: &str = "pi-dev-de74@host-a";
const RECEIVER: &str = "pi-dev-aa11@host-a";

struct Hub {
    state: Arc<AppState>,
    app: axum::Router,
    token: String,
}

impl Hub {
    fn new() -> Self {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let (_, token) = store
            .issue_scoped_token("agent", "agent-server", "host-tok", 1000)
            .unwrap();
        let state = AppState::new(store);
        let app = router(Arc::clone(&state));
        Self { state, app, token }
    }

    async fn call(&self, method: &str, uri: &str, peer: Option<&str>, body: Option<Value>) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::AUTHORIZATION, format!("Bearer {}", self.token));
        if let Some(p) = peer {
            builder = builder.header("x-postbox-peer", p);
        }
        let req = match body {
            Some(b) => builder
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(b.to_string()))
                .unwrap(),
            None => builder.body(Body::empty()).unwrap(),
        };
        let resp = self.app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        let parsed = serde_json::from_slice::<Value>(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()));
        (status, parsed)
    }

    async fn register(&self, peer: &str, display_name: &str) -> Value {
        let (st, reg) = self
            .call(
                "POST",
                "/api/peers/register",
                None,
                Some(json!({ "peer": peer, "cwd": "/work", "display_name": display_name })),
            )
            .await;
        assert_eq!(st, StatusCode::OK, "register {peer}: {reg}");
        reg
    }

    async fn heartbeat(&self, peer: &str, display_name: &str) -> Value {
        let (st, hb) = self
            .call(
                "POST",
                "/api/peers/heartbeat",
                None,
                Some(json!({ "peer": peer, "display_name": display_name })),
            )
            .await;
        assert_eq!(st, StatusCode::OK, "heartbeat {peer}: {hb}");
        hb
    }

    async fn send(&self, text: &str) {
        let (st, sent) = self
            .call(
                "POST",
                "/api/peers/send",
                Some(SENDER),
                Some(json!({ "from": SENDER, "to": RECEIVER, "text": text })),
            )
            .await;
        assert_eq!(st, StatusCode::OK, "send: {sent}");
    }

    /// The first event after `since` addressed to `peer`.
    async fn next_event(&self, peer: &str, since: u64) -> Value {
        let (st, waited) = self
            .call("GET", &format!("/api/wait?peer={peer}&since={since}&timeout_ms=1000"), None, None)
            .await;
        assert_eq!(st, StatusCode::OK, "wait: {waited}");
        waited["event"].clone()
    }

    async fn peer_view(&self, address: &str) -> Value {
        let (st, peers) = self.call("GET", "/api/peers", None, None).await;
        assert_eq!(st, StatusCode::OK);
        peers
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["address"] == address)
            .cloned()
            .unwrap_or_else(|| panic!("{address} missing from {peers}"))
    }
}

#[tokio::test]
async fn relayed_peer_message_carries_sender_handle_and_live_label() {
    let hub = Hub::new();
    let reg = hub.register(SENDER, "Postbox Dev").await;
    hub.register(RECEIVER, "quant-scout").await;

    hub.send("first").await;
    let ev = hub.next_event(RECEIVER, 0).await;
    assert_eq!(ev["kind"], "peer_message", "{ev}");
    assert_eq!(ev["from"], SENDER);
    assert_eq!(ev["from_handle"], reg["handle"], "{ev}");
    assert_eq!(ev["from_label"], "postbox-dev", "{ev}");

    // A tab rename reaches the next event through the heartbeat.
    hub.heartbeat(SENDER, "renamed tab").await;
    let seq = ev["seq"].as_u64().unwrap();
    hub.send("second").await;
    let ev2 = hub.next_event(RECEIVER, seq).await;
    assert_eq!(ev2["from_label"], "renamed-tab", "{ev2}");
    assert_eq!(ev2["from_handle"], hub.peer_view(SENDER).await["handle"], "{ev2}");
}

#[tokio::test]
async fn socket_rpc_send_and_ask_carry_sender_handle_and_label() {
    let hub = Hub::new();
    let reg = hub.register(SENDER, "postbox-dev").await;
    hub.register(RECEIVER, "quant-scout").await;

    let resp = hub
        .state
        .handle_rpc(RpcRequest::Send {
            from: SENDER.into(),
            to: RECEIVER.into(),
            text: "over the socket".into(),
            thread_id: None,
        })
        .await;
    assert!(matches!(resp, RpcResponse::Ok { .. }), "{resp:?}");
    let ev = hub.next_event(RECEIVER, 0).await;
    assert_eq!(ev["kind"], "peer_message", "{ev}");
    assert_eq!(ev["from_handle"], reg["handle"], "{ev}");
    assert_eq!(ev["from_label"], "postbox-dev", "{ev}");

    let seq = ev["seq"].as_u64().unwrap();
    let state = Arc::clone(&hub.state);
    let ask = tokio::spawn(async move {
        state
            .handle_rpc(RpcRequest::Ask {
                from: SENDER.into(),
                to: RECEIVER.into(),
                text: "question".into(),
                timeout_ms: 5_000,
            })
            .await
    });
    let ask_ev = hub.next_event(RECEIVER, seq).await;
    assert_eq!(ask_ev["kind"], "peer_message", "{ask_ev}");
    assert!(ask_ev["ask_id"].is_string(), "{ask_ev}");
    assert_eq!(ask_ev["from_label"], "postbox-dev", "{ask_ev}");
    assert_eq!(ask_ev["from_handle"], reg["handle"], "{ask_ev}");

    let ask_id = ask_ev["ask_id"].as_str().unwrap().to_string();
    let (st, replied) = hub
        .call(
            "POST",
            "/api/peers/reply",
            Some(RECEIVER),
            Some(json!({ "correlation_id": ask_id, "from": RECEIVER, "text": "answer" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "reply: {replied}");
    let resp = ask.await.unwrap();
    assert!(matches!(resp, RpcResponse::Ok { .. }), "{resp:?}");

    let (st, waited) = hub
        .call("GET", &format!("/api/wait?ask_id={ask_id}&since=0&timeout_ms=1000"), None, None)
        .await;
    assert_eq!(st, StatusCode::OK, "{waited}");
    let reply_ev = &waited["event"];
    assert_eq!(reply_ev["kind"], "ask_replied", "{reply_ev}");
    assert_eq!(reply_ev["from_label"], "quant-scout", "{reply_ev}");
    assert_eq!(reply_ev["from_handle"], hub.peer_view(RECEIVER).await["handle"], "{reply_ev}");
}

#[tokio::test]
async fn first_handle_follows_the_label_until_the_handle_is_referenced() {
    let hub = Hub::new();
    let reg = hub.register(SENDER, "postbox-dev").await;
    assert_eq!(reg["handle"], "postbox-dev", "{reg}");
    assert_eq!(reg["label"], "postbox-dev", "{reg}");

    // Unreferenced: a rename moves the handle too.
    let hb = hub.heartbeat(SENDER, "quant-scout").await;
    assert_eq!(hb["handle"], "quant-scout", "{hb}");

    let (st, created) = hub
        .call(
            "POST",
            "/api/threads",
            Some(SENDER),
            Some(json!({ "slug": "names-lock", "title": "Names lock", "body": "Opening post" })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED, "{created}");

    // Referenced: the handle stays; the label follows the rename.
    let hb = hub.heartbeat(SENDER, "temp-owner-opus").await;
    assert_eq!(hb["handle"], "quant-scout", "{hb}");
    let view = hub.peer_view(SENDER).await;
    assert_eq!(view["handle"], "quant-scout", "{view}");
    assert_eq!(view["label"], "temp-owner-opus", "{view}");
}

#[tokio::test]
async fn a_reserved_label_is_kept_as_a_label_but_never_becomes_a_handle() {
    let hub = Hub::new();
    let reg = hub.register(SENDER, "owner").await;
    assert_ne!(reg["handle"], "owner", "{reg}");
    assert_eq!(reg["label"], "owner", "{reg}");

    // A control-only or empty name leaves no label.
    hub.register(RECEIVER, "\u{202e}\u{0007}").await;
    let view = hub.peer_view(RECEIVER).await;
    assert!(view.get("label").is_none_or(Value::is_null), "{view}");
}
