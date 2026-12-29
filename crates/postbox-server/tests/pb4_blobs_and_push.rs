//! A retry must still belong to the current attachment after a file publish.

#[path = "integration/file_support/mod.rs"]
mod file_support;

use axum::http::StatusCode;
use file_support::Hub;
use serde_json::json;

#[tokio::test]
async fn file_bundle_supersedes_a_reserved_form_before_the_next_attempt() {
    let hub = Hub::new();
    let form = json!({
        "kind": "form", "title": "Question", "create_thread": true, "initial_phase": "inbox",
        "payload": {"fields": [{"id": "go", "type": "confirm", "label": "Proceed?"}]}
    });
    let reply = hub.api_json("POST", "/api/artifacts", &hub.agent, form).await;
    assert_eq!(reply.status, StatusCode::CREATED);
    let body = reply.json();
    let tid = body["artifact"]["thread_id"].as_str().unwrap();
    let job = {
        let mut store = hub.state.store.lock().unwrap();
        let token = store.authenticate_scoped(&hub.human).unwrap();
        store
            .upsert_push_subscription("https://example.org/device", "point", "auth", None, &token, 1)
            .unwrap();
        let job = store.reserve_pushes(tid, "owner").unwrap().pop().unwrap();
        assert!(store.push_target(&job).unwrap().is_some());
        job
    };

    hub.publish(&[("notes.txt", b"Decision notes")], json!({"thread_id": tid})).await;
    let mut store = hub.state.store.lock().unwrap();
    assert!(store.push_target(&job).unwrap().is_none());
    assert!(store.reserve_pushes(tid, "owner").unwrap().is_empty());
}
