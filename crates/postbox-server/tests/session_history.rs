//! Session facts survive the volatile peer directory. Exercise the real HTTP boundary.
use std::sync::Arc;

use axum::body::{Body, to_bytes};
use axum::http::Request;
use postbox_server::federation::{
    PEER_OFFLINE_AFTER_SECS, PEER_PRUNE_AFTER_SECS, PEER_STALE_AFTER_SECS,
};
use postbox_server::{AppState, ServerMode, router};
use postbox_store::Store;
use serde_json::{Value, json};
use tower::ServiceExt;

const WIRE: &str = "editor@one";
const LOOKUP: &str = "/api/peers/history?peer=editor%40one";
const PROFILE: &str = "/api/peers/history?handle=editor";

struct Hub {
    state: Arc<AppState>,
    app: axum::Router,
    human: String,
    agent: String,
}

impl Hub {
    fn new(mut store: Store) -> Self {
        let human = store
            .issue_scoped_token("human", "owner", "web", 1)
            .unwrap()
            .1;
        let agent = store
            .issue_scoped_token("agent", "worker", "agent", 1)
            .unwrap()
            .1;
        let state = AppState::new_with_config(store, ServerMode::Hub, None);
        let app = router(state.clone());
        Self {
            state,
            app,
            human,
            agent,
        }
    }

    async fn request(&self, token: &str, path: &str, body: Option<Value>, status: u16) -> Value {
        let mut req = Request::builder().uri(path);
        if !token.is_empty() {
            req = req.header("authorization", format!("Bearer {token}"));
        }
        let request = match body {
            Some(body) => req
                .method("POST")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string())),
            None => req.body(Body::empty()),
        }
        .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), status, "{path}");
        if status >= 400 {
            return Value::Null;
        }
        if path.starts_with("/api/peers/history") {
            assert_eq!(response.headers()["cache-control"], "private, no-store");
        }
        let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn send(&self, action: &str, wire: &str) -> Value {
        self.request(
            &self.agent,
            &format!("/api/peers/{action}"),
            Some(json!({
                "peer": wire, "cwd": "/workspace/private", "model": "sensitive-model"
            })),
            200,
        )
        .await
    }

    async fn facts(&self) -> Value {
        self.request(&self.human, LOOKUP, None, 200).await
    }
}

fn kinds(facts: &Value) -> Vec<&str> {
    facts["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["kind"].as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn private_lookup_is_exact_and_minimal() {
    let hub = Hub::new(Store::open_in_memory(Default::default()).unwrap());
    let reg = hub.send("register", WIRE).await;
    hub.request("", LOOKUP, None, 401).await;
    hub.request("invalid", LOOKUP, None, 401).await;
    for scope in ["read", "keep"] {
        let token = hub
            .state
            .store
            .lock()
            .unwrap()
            .issue_scoped_token(scope, "observer", "cli", 1)
            .unwrap()
            .1;
        hub.request(&token, LOOKUP, None, 403).await;
    }
    for query in [
        "",
        "peer=editor",
        "peer=editor%40one&handle=editor",
        "handle=",
        "handle=%2F",
        "peer=x%40y%40z",
        "handle=editor&all=true",
    ] {
        hub.request(
            &hub.agent,
            &format!("/api/peers/history?{query}"),
            None,
            400,
        )
        .await;
    }
    assert!(
        hub.request(&hub.agent, "/api/peers/history?peer=editor@two", None, 200)
            .await
            .is_null()
    );
    let at = &reg["last_seen_at"];
    let expected = json!({ "peer":WIRE, "handle":"editor", "last_seen_at":at, "events":[{"kind":"registered","at":at}] });
    assert_eq!(hub.facts().await, expected);
    assert_eq!(hub.request(&hub.agent, PROFILE, None, 200).await, expected);
    assert_eq!(hub.state.event_journal.head_seq(), 0);
}

#[tokio::test]
async fn disconnect_is_distinct_from_expiry_and_survives_pruning_and_restart() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("hub.db");
    let hub = Hub::new(Store::open(&path, Default::default()).unwrap());
    let at = hub.send("register", WIRE).await["last_seen_at"]
        .as_u64()
        .unwrap();
    for _ in 0..16 {
        hub.send("heartbeat", WIRE).await;
    }
    hub.send("disconnect", WIRE).await;
    hub.send("disconnect", WIRE).await;
    hub.state
        .sweep_liveness(at + PEER_PRUNE_AFTER_SECS + 5)
        .await;
    assert_eq!(
        hub.request(&hub.human, "/api/peers", None, 200).await,
        json!([])
    );
    let before = hub.facts().await;
    assert_eq!(kinds(&before), ["disconnected", "registered"]);
    drop(hub);
    let hub = Hub::new(Store::open(&path, Default::default()).unwrap());
    assert_eq!(hub.request(&hub.agent, PROFILE, None, 200).await, before);
    hub.send("register", WIRE).await;
    assert_eq!(
        kinds(&hub.facts().await),
        ["returned", "disconnected", "registered"]
    );
    drop(hub);
    let hub = Hub::new(Store::open(&path, Default::default()).unwrap());
    assert_eq!(
        kinds(&hub.facts().await),
        ["hub_restarted", "returned", "disconnected", "registered"]
    );
    assert_eq!(
        hub.request(&hub.human, "/api/peers", None, 200).await,
        json!([])
    );
    hub.send("register", WIRE).await;
    assert_eq!(
        kinds(&hub.facts().await)[..2],
        ["returned", "hub_restarted"]
    );
}

#[tokio::test]
async fn display_name_changes_follow_the_wire_without_recording_a_heartbeat() {
    let hub = Hub::new(Store::open_in_memory(Default::default()).unwrap());
    hub.send("register", WIRE).await;
    let before = hub.facts().await;
    let request = Request::builder()
        .uri("/api/me")
        .header("authorization", format!("Bearer {}", hub.agent))
        .header("x-postbox-peer", WIRE)
        .header("x-postbox-name", "proofreader")
        .body(Body::empty())
        .unwrap();
    let response = hub.app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        hub.request(&hub.human, "/api/peers", None, 200).await[0]["handle"],
        "proofreader"
    );
    let renamed = hub
        .request(
            &hub.human,
            "/api/peers/history?handle=proofreader",
            None,
            200,
        )
        .await;
    assert_eq!(renamed["events"], before["events"]);
    assert_eq!(renamed["last_seen_at"], before["last_seen_at"]);
    assert!(hub.request(&hub.agent, PROFILE, None, 200).await.is_null());
}

#[tokio::test]
async fn unqualified_updates_only_affect_the_owned_matching_addresses() {
    let hub = Hub::new(Store::open_in_memory(Default::default()).unwrap());
    let foreign = hub
        .state
        .store
        .lock()
        .unwrap()
        .issue_scoped_token("agent", "other", "other", 1)
        .unwrap()
        .1;
    for peer in ["worker@one", "worker@two"] {
        hub.send("register", peer).await;
    }
    hub.request(
        &foreign,
        "/api/peers/register",
        Some(json!({"peer":"worker@three"})),
        200,
    )
    .await;
    hub.request(
        &foreign,
        "/api/peers/disconnect",
        Some(json!({"peer":"worker@one"})),
        403,
    )
    .await;
    hub.send("disconnect", "worker").await;
    hub.send("heartbeat", "worker").await;
    for machine in ["one", "two", "three"] {
        let facts = hub
            .request(
                &hub.human,
                &format!("/api/peers/history?peer=worker@{machine}"),
                None,
                200,
            )
            .await;
        if machine == "three" {
            assert_eq!(kinds(&facts), ["registered"]);
        } else {
            assert_eq!(kinds(&facts), ["returned", "disconnected", "registered"]);
        }
    }
}

#[tokio::test]
async fn heartbeat_thresholds_survive_other_readers_and_a_skipped_sweep() {
    let hub = Hub::new(Store::open_in_memory(Default::default()).unwrap());
    let at = hub.send("register", WIRE).await["last_seen_at"]
        .as_u64()
        .unwrap();
    hub.state
        .sweep_liveness(at + PEER_STALE_AFTER_SECS - 1)
        .await;
    assert_eq!(kinds(&hub.facts().await), ["registered"]);
    hub.state
        .snapshot_peer_presence(at + PEER_STALE_AFTER_SECS)
        .await;
    let overdue = hub.facts().await;
    hub.state.sweep_liveness(at + PEER_STALE_AFTER_SECS).await;
    assert_eq!(hub.facts().await, overdue);
    assert_eq!(kinds(&overdue), ["heartbeat_overdue", "registered"]);
    assert_eq!(overdue["events"][0]["at"], at + PEER_STALE_AFTER_SECS);
    hub.send("heartbeat", WIRE).await;
    assert_eq!(
        kinds(&hub.facts().await)[..2],
        ["returned", "heartbeat_overdue"]
    );
    let seen = hub.facts().await["last_seen_at"].as_u64().unwrap();
    for _ in 0..2 {
        hub.state.sweep_liveness(seen + PEER_PRUNE_AFTER_SECS).await;
    }
    let expired = hub.facts().await;
    assert_eq!(
        kinds(&expired)[..3],
        ["heartbeat_expired", "heartbeat_overdue", "returned"]
    );
    assert_eq!(expired["events"][0]["at"], seen + PEER_OFFLINE_AFTER_SECS);
    assert_eq!(expired["last_seen_at"], seen);
    hub.send("register", WIRE).await;
    assert_eq!(
        kinds(&hub.facts().await)[..2],
        ["returned", "heartbeat_expired"]
    );
}
