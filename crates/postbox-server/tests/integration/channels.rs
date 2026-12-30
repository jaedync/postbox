//! Channels over the HTTP API: who can make one, where a thread goes, and what an agent reports.
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use postbox_core::Config;
use postbox_server::{router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

pub(crate) struct Hub {
    pub(crate) app: axum::Router,
    pub(crate) human: String,
    pub(crate) agent: String,
}

pub(crate) fn hub() -> Hub {
    hub_on(Store::open_in_memory(Config::default()).unwrap())
}

pub(crate) fn hub_on(mut store: Store) -> Hub {
    let (_, human) = store.issue_scoped_token("human", "owner", "browser", 1000).unwrap();
    let (_, agent) = store.issue_scoped_token("agent", "agent-alpha", "alpha", 1001).unwrap();
    Hub { app: router(Arc::clone(&AppState::new(store))), human, agent }
}

impl Hub {
    pub(crate) async fn call(&self, method: &str, uri: &str, token: &str, body: Value) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(if body.is_null() { Body::empty() } else { Body::from(body.to_string()) })
            .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
        let text = String::from_utf8_lossy(&bytes).to_string();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::String(text)))
    }

    async fn directory(&self) -> Value {
        self.call("GET", "/api/channels", &self.agent, Value::Null).await.1
    }
}

#[tokio::test]
async fn a_person_makes_a_channel_and_an_agent_places_its_thread() {
    let hub = hub();
    let (status, _) = hub.call("POST", "/api/channels", &hub.agent, json!({"name": "postbox"})).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, made) = hub.call("POST", "/api/channels", &hub.human, json!({"name": "Postbox", "purpose": "The hub"})).await;
    assert_eq!((status, &made["name"], &made["state"]), (StatusCode::CREATED, &json!("postbox"), &json!("open")));
    let (status, _) = hub.call("POST", "/api/channels", &hub.human, json!({"name": "postbox"})).await;
    assert_eq!(status, StatusCode::CONFLICT);

    let (_, thread) = hub.call("POST", "/api/threads", &hub.agent, json!({"slug": "t", "title": "T"})).await;
    let id = thread["id"].as_str().unwrap();
    let place = format!("/api/threads/{id}/channel");
    let (status, _) = hub.call("PUT", &place, &hub.agent, json!({"channel": "none"})).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = hub.call("PUT", &place, &hub.agent, json!({"channel": "#postbox"})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(hub.directory().await["placements"], json!({ id: "postbox" }));

    // An agent gives a thread its first channel. Only a person moves it later.
    hub.call("POST", "/api/channels", &hub.human, json!({"name": "infra"})).await;
    let (status, _) = hub.call("PUT", &place, &hub.agent, json!({"channel": "infra"})).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = hub.call("PUT", &place, &hub.human, json!({"channel": "infra"})).await;
    assert_eq!(status, StatusCode::OK);

    // A move changes the place of a thread and nothing in its record.
    let (_, after) = hub.call("GET", &format!("/api/threads/{id}"), &hub.human, Value::Null).await;
    assert_eq!(after["record"], thread["record"]);
}

#[tokio::test]
async fn a_person_describes_and_archives_a_channel() {
    let hub = hub();
    hub.call("POST", "/api/channels", &hub.human, json!({"name": "infra"})).await;
    let (status, _) = hub.call("PATCH", "/api/channels/infra", &hub.agent, json!({"purpose": "Mine"})).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, changed) = hub.call("PATCH", "/api/channels/infra", &hub.human, json!({"purpose": "The network"})).await;
    assert_eq!((status, &changed["purpose"]), (StatusCode::OK, &json!("The network")));
    let (_, archived) = hub.call("PATCH", "/api/channels/infra", &hub.human, json!({"state": "archived"})).await;
    assert_eq!((&archived["state"], &archived["purpose"]), (&json!("archived"), &json!("The network")));
    let (_, thread) = hub.call("POST", "/api/threads", &hub.agent, json!({"slug": "t", "title": "T"})).await;
    let place = format!("/api/threads/{}/channel", thread["id"].as_str().unwrap());
    let (status, _) = hub.call("PUT", &place, &hub.agent, json!({"channel": "infra"})).await;
    assert_eq!(status, StatusCode::CONFLICT);
}

#[tokio::test]
async fn an_agent_reports_its_work_and_a_person_cannot() {
    let hub = hub();
    let body = json!({"state": "working", "note": "Run the checks", "channel": "postbox", "done": 2, "total": 5});
    let (status, _) = hub.call("PUT", "/api/me/work", &hub.human, body.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, work) = hub.call("PUT", "/api/me/work", &hub.agent, body).await;
    assert_eq!(status, StatusCode::OK, "{work}");
    let (_, me) = hub.call("GET", "/api/me", &hub.agent, Value::Null).await;
    let listed = &hub.directory().await["work"][0];
    assert_eq!((&listed["handle"], &listed["state"]), (&me["handle"], &json!("working")));
    assert_eq!((&listed["note"], &listed["steps"]), (&json!("Run the checks"), &json!({"done": 2, "total": 5})));
    assert_eq!(listed["channel"], Value::Null, "the hub has no such channel yet");
    hub.call("POST", "/api/channels", &hub.human, json!({"name": "post"})).await;
    assert_eq!(hub.directory().await["work"][0]["channel"], Value::Null, "a part of a word is not a project");
    hub.call("PUT", "/api/me/work", &hub.agent, json!({"state": "working", "channel": "post-office"})).await;
    assert_eq!(hub.directory().await["work"][0]["channel"], json!("post"));
    let (status, _) = hub.call("PUT", "/api/me/work", &hub.agent, json!({"state": "asleep"})).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn a_mark_and_a_mute_follow_the_reader_and_not_the_agent() {
    let hub = hub();
    hub.call("POST", "/api/channels", &hub.human, json!({"name": "infra"})).await;
    let (status, view) = hub.call("PUT", "/api/channels/infra/view", &hub.human, json!({"seen_at": 500, "muted": true})).await;
    assert_eq!((status, &view), (StatusCode::OK, &json!({"channel": "infra", "seen_at": 500, "muted": true, "push": "questions"})));
    let (_, mine) = hub.call("GET", "/api/channels", &hub.human, Value::Null).await;
    assert_eq!(mine["views"], json!([view]));
    assert_eq!(hub.directory().await["views"], json!([]));
}
