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

    // The key says which post it is. The answer names the worker of that post.
    let (status, other) = hub.call("POST", &path, &hub.agent, json!({"kind": "message", "body": "Other", "as": "boss", "key": "run7:12"})).await;
    assert_eq!((status, &other["author_handle"]), (StatusCode::OK, &first["author_handle"]));

    // The key is of one thread.
    let other = thread(&hub).await;
    assert_eq!(hub.call("POST", &other, &hub.agent, body).await.0, StatusCode::CREATED);
}

#[tokio::test]
async fn a_second_try_with_the_same_key_makes_no_second_thread() {
    let hub = hub();
    let make = async |token: &str, key: Value| {
        let (status, thread) = hub.call("POST", "/api/threads", token, json!({"slug": "swarm", "title": "Swarm", "body": "Hello", "key": key})).await;
        (status, thread["id"].as_str().map(String::from), thread["message_count"].clone())
    };
    let first = make(&hub.agent, json!("run7")).await;
    assert_eq!((first.0, &first.2), (StatusCode::CREATED, &json!(1)));
    let second = make(&hub.agent, json!("run7")).await;
    assert_eq!((second.0, &second.1, &second.2), (StatusCode::OK, &first.1, &json!(1)));
    // Another key, another author and no key make new threads.
    let others = [make(&hub.agent, json!("run8")).await, make(&hub.human, json!("run7")).await, make(&hub.agent, Value::Null).await];
    for other in others {
        assert_eq!(other.0, StatusCode::CREATED);
        assert_ne!(other.1, first.1);
    }
    assert_eq!(make(&hub.agent, json!(" ")).await.0, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn only_an_agent_can_post_for_a_worker() {
    let hub = hub();
    let path = thread(&hub).await;
    for (extra, status) in [(json!({"as": "scout"}), StatusCode::BAD_REQUEST), (json!({"key": "1"}), StatusCode::CREATED), (json!({"key": "1"}), StatusCode::OK)] {
        let mut body = json!({"kind": "message", "body": "Hello"});
        body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        assert_eq!(hub.call("POST", &path, &hub.human, body.clone()).await.0, status, "{extra}");
        body["notify_peers"] = json!(["mira@one"]);
        assert_eq!(hub.call("POST", &path, &hub.human, body).await.0, StatusCode::BAD_REQUEST, "{extra}");
    }
    for bad in [json!({"as": "@/"}), json!({"as": "owner"}), json!({"key": " "}), json!({"key": "k".repeat(121)}), json!({"key": "a\nb"})] {
        let mut body = json!({"kind": "message", "body": "Hello"});
        body.as_object_mut().unwrap().extend(bad.as_object().unwrap().clone());
        assert_eq!(hub.call("POST", &path, &hub.agent, body).await.0, StatusCode::BAD_REQUEST, "{bad}");
    }
    assert_eq!(list(&hub, &path).await.len(), 1);
}
