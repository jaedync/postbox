//! One agent session posts for its workers. Readers see the name of the worker, and a second try makes no second post.
use axum::http::StatusCode;
use serde_json::{json, Value};

use super::channels::{hub, Hub};

async fn thread(hub: &Hub) -> String {
    let (_, thread) = hub.call("POST", "/api/threads", &hub.agent, json!({"slug": "swarm", "title": "Swarm"})).await;
    format!("/api/threads/{}/messages", thread["id"].as_str().unwrap())
}

async fn list(hub: &Hub, path: &str) -> Vec<Value> {
    let (_, list) = hub.call("GET", path, &hub.human, Value::Null).await;
    list.as_array().or(list["messages"].as_array()).unwrap().clone()
}

#[tokio::test]
async fn a_post_shows_the_worker_that_wrote_it() {
    let hub = hub();
    let path = thread(&hub).await;
    let (_, me) = hub.call("GET", "/api/me", &hub.agent, Value::Null).await;
    let me = me["handle"].as_str().unwrap();
    let (status, posted) = hub.call("POST", &path, &hub.agent, json!({"kind": "message", "body": "Found it", "as": "Scout Two"})).await;
    assert_eq!((status, &posted["author_handle"]), (StatusCode::CREATED, &json!(format!("{me}/scout-two"))));
    hub.call("POST", &path, &hub.agent, json!({"kind": "message", "body": "The end"})).await;
    let names: Vec<Value> = list(&hub, &path).await.iter().map(|m| m["author_handle"].clone()).collect();
    assert_eq!(names, [json!(format!("{me}/scout-two")), json!(me)]);
    assert!(list(&hub, &path).await.iter().all(|m| m["author"] == "agent-alpha"), "the session stays the author");
}

#[tokio::test]
async fn a_second_try_with_the_same_key_makes_no_second_post() {
    let hub = hub();
    let path = thread(&hub).await;
    let body = json!({"kind": "message", "body": "Found it", "as": "scout", "key": "run7:12"});
    let (status, first) = hub.call("POST", &path, &hub.agent, body.clone()).await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, second) = hub.call("POST", &path, &hub.agent, body.clone()).await;
    assert_eq!(status, StatusCode::OK);
    for field in ["id", "body", "author_handle", "created_at", "event_seq"] {
        assert_eq!(second[field], first[field], "{field}");
    }
    assert_eq!(list(&hub, &path).await.len(), 1);

    // The key is of one thread.
    let other = thread(&hub).await;
    assert_eq!(hub.call("POST", &other, &hub.agent, body).await.0, StatusCode::CREATED);
}

#[tokio::test]
async fn only_an_agent_can_post_for_a_worker() {
    let hub = hub();
    let path = thread(&hub).await;
    for extra in [json!({"as": "scout"}), json!({"key": "1"})] {
        let mut body = json!({"kind": "message", "body": "Hello"});
        body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        assert_eq!(hub.call("POST", &path, &hub.human, body.clone()).await.0, StatusCode::BAD_REQUEST, "{extra}");
        body["notify_peers"] = json!(["mira@one"]);
        assert_eq!(hub.call("POST", &path, &hub.human, body).await.0, StatusCode::BAD_REQUEST, "{extra}");
    }
    for bad in [json!({"as": "@/"}), json!({"key": " "}), json!({"key": "k".repeat(121)}), json!({"key": "a\nb"})] {
        let mut body = json!({"kind": "message", "body": "Hello"});
        body.as_object_mut().unwrap().extend(bad.as_object().unwrap().clone());
        assert_eq!(hub.call("POST", &path, &hub.agent, body).await.0, StatusCode::BAD_REQUEST, "{bad}");
    }
    assert_eq!(list(&hub, &path).await.len(), 0);
}
