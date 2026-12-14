//! End-to-end receipt, pickup, and compare-and-reroute tests against the real router.
use std::sync::Arc;

use axum::body::{Body, to_bytes};
use axum::http::Request;
use postbox_server::{AppState, ServerMode, router};
use postbox_store::Store;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

const FIRST: &str = "worker@one";
const SECOND: &str = "worker@two";

struct Hub {
    state: Arc<AppState>,
    app: axum::Router,
    human: String,
    agent: String,
    thread: String,
}

impl Hub {
    async fn new(mut store: Store) -> Self {
        let (_, human) = store
            .issue_scoped_token("human", "owner", "web", 1)
            .unwrap();
        let (_, agent) = store
            .issue_scoped_token("agent", "worker", "pi", 1)
            .unwrap();
        let thread = store
            .create_thread("topic", "Topic", Store::target_any(), [], 1)
            .unwrap()
            .id;
        let state = AppState::new_with_config(store, ServerMode::Hub, None);
        let app = router(state.clone());
        let hub = Self {
            state,
            app,
            human,
            agent,
            thread,
        };
        for peer in [FIRST, SECOND] {
            hub.call(
                &hub.agent,
                None,
                "/api/peers/register",
                Some(json!({"peer":peer,"forum_listening":true})),
                200,
            )
            .await;
        }
        hub
    }

    async fn memory() -> Self {
        Self::new(Store::open_in_memory(Default::default()).unwrap()).await
    }

    fn path(&self, suffix: &str) -> String {
        format!("/api/threads/{}/notifications{suffix}", self.thread)
    }

    async fn request(
        &self,
        token: &str,
        peer: Option<&str>,
        path: &str,
        body: Option<Value>,
    ) -> (u16, Value) {
        let mut req = Request::builder().uri(path);
        if !token.is_empty() {
            req = req.header("authorization", format!("Bearer {token}"));
        }
        if let Some(peer) = peer {
            req = req.header("x-postbox-peer", peer);
        }
        let req = match body {
            Some(value) => req
                .method("POST")
                .header("content-type", "application/json")
                .body(Body::from(value.to_string())),
            None => req.body(Body::empty()),
        }
        .unwrap();
        let response = self.app.clone().oneshot(req).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        (
            status.as_u16(),
            if status.is_success() {
                serde_json::from_slice(&bytes).unwrap()
            } else {
                Value::Null
            },
        )
    }

    async fn call(
        &self,
        token: &str,
        peer: Option<&str>,
        path: &str,
        body: Option<Value>,
        expected: u16,
    ) -> Value {
        let (status, value) = self.request(token, peer, path, body).await;
        assert_eq!(status, expected, "{path}");
        value
    }

    async fn post(&self, text: &str) -> Value {
        let path = format!("/api/threads/{}/messages", self.thread);
        self.call(
            &self.human,
            None,
            &path,
            Some(json!({"kind":"comment", "body": text, "notify_peer":FIRST})),
            201,
        )
        .await
    }

    async fn list(&self) -> Value {
        self.call(&self.human, None, &self.path(""), None, 200)
            .await
    }

    async fn pickup(&self, peer: &str, ids: Value) -> Value {
        self.call(
            &self.agent,
            Some(peer),
            &self.path("/pickup"),
            Some(json!({"delivery_ids":ids})),
            200,
        )
        .await["accepted"]
            .clone()
    }

    async fn reroute(&self, ids: Value, peer: &str, status: u16) -> Value {
        self.call(
            &self.human,
            None,
            &self.path("/reroute"),
            Some(json!({"delivery_ids":ids,"notify_peer":peer})),
            status,
        )
        .await
    }

    async fn replay(&self, peer: &str, after: u64) -> Value {
        let path = format!("/api/wait?peer={peer}&since={after}&replies_only=true&timeout_ms=1");
        self.call(&self.agent, Some(peer), &path, None, 200).await["event"].clone()
    }
}

#[tokio::test]
async fn only_pickup_by_the_exact_recipient_confirms_a_waiting_post() {
    let hub = Hub::memory().await;
    let msg = hub.post("Check the draft").await;
    let id = &msg["delivery_id"];
    assert!(id.is_string(), "targeted POST must return a delivery ID");
    assert_eq!(
        Uuid::parse_str(id.as_str().unwrap())
            .unwrap()
            .get_version_num(),
        4
    );
    let event = hub.replay(FIRST, 0).await;
    assert_eq!(event["message_id"], msg["id"]);
    assert_eq!(event["delivery_id"], *id);
    assert!(event.get("rerouted").is_none());
    let waiting = json!([{"thread_id":hub.thread,"message_id":msg["id"],"delivery_id":id,"notify_peer":FIRST,"requested_at":msg["created_at"],"status":"waiting","picked_up_at":null}]);
    assert_eq!(hub.list().await, waiting);
    let mut updates = hub.state.subscribe_events();
    assert_eq!(hub.pickup(SECOND, json!([id])).await, json!([]));
    assert_eq!(hub.list().await, waiting);
    assert!(updates.is_empty());
    assert_eq!(hub.pickup(FIRST, json!([id])).await, json!([id]));
    let update = updates.try_recv().unwrap();
    assert_eq!(update.kind, "thread_updated");
    assert_eq!(update.thread_id, Some(hub.thread.clone()));
    let picked = hub.list().await;
    assert_eq!(picked[0]["status"], "picked_up");
    assert!(picked[0]["picked_up_at"].as_u64().unwrap() >= msg["created_at"].as_u64().unwrap());
    assert_eq!(hub.pickup(FIRST, json!([id])).await, json!([id]));
    assert!(updates.is_empty());
    assert_eq!(hub.list().await, picked);
    hub.reroute(json!([id]), SECOND, 409).await;
}
