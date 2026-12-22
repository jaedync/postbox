//! An artifact shows the name of the session that published it. The token keeps the rights, and the
//! address of the session (its host and folder) stays in the hub.

mod file_support;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use file_support::{id, Hub, Reply};
use serde_json::{json, Value};

async fn publish_as(hub: &Hub, token: &str, session: Option<(&str, &str)>, body: Value) -> Reply {
    let mut request = Request::builder()
        .method("POST")
        .uri("/api/artifacts")
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json");
    if let Some((peer, name)) = session {
        request = request.header("x-postbox-peer", peer).header("x-postbox-name", name);
    }
    hub.send(request.body(Body::from(body.to_string())).unwrap()).await
}

fn note(extra: Value) -> Value {
    let mut body = json!({ "kind": "markdown", "title": "Bracket note", "body": "Text", "create_thread": true });
    for (key, value) in extra.as_object().unwrap() {
        body[key] = value.clone();
    }
    body
}

const PNG: &[u8] = b"\x89PNG\r\n\x1a\nrest";
const BRACKET: Option<(&str, &str)> = Some(("pi-bracket-1a2b@host", "bracket-work"));
const RENDER: Option<(&str, &str)> = Some(("pi-render-3c4d@host", "render-farm"));

#[tokio::test]
async fn a_publish_names_the_session_in_the_artifact_and_in_the_list() {
    let hub = Hub::new();
    let created = publish_as(&hub, &hub.agent, BRACKET, note(json!({}))).await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.json());
    let created = created.json();
    assert_eq!(created["artifact"]["author"], "worker-1");
    assert_eq!(created["artifact"]["author_handle"], "bracket-work");

    let read = hub.api("GET", &format!("/api/artifacts/{}", id(&created)), &hub.reader, "").await.json();
    assert_eq!(read["artifact"]["author_handle"], "bracket-work");
    let threads = hub.api("GET", "/api/threads", &hub.human, "").await.json();
    assert_eq!(threads[0]["artifact_author"], json!({ "handle": "bracket-work", "via": "agent" }));
}

#[tokio::test]
async fn each_session_of_the_token_can_update_and_the_first_author_stays() {
    let hub = Hub::new();
    let created = publish_as(&hub, &hub.agent, BRACKET, note(json!({}))).await.json();
    let update = note(json!({ "artifact_id": id(&created), "body": "Text 2", "create_thread": false }));

    let second = publish_as(&hub, &hub.agent, RENDER, update.clone()).await;
    assert_eq!(second.status, StatusCode::CREATED, "{}", second.json());
    let second = second.json();
    assert_eq!(second["artifact"]["author_handle"], "bracket-work");
    assert_eq!(second["revision"]["author"], "worker-1");

    let plain = publish_as(&hub, &hub.agent, None, update.clone()).await;
    assert_eq!(plain.status, StatusCode::CREATED, "{}", plain.json());

    let other = publish_as(&hub, &hub.other_agent, BRACKET, update).await;
    assert_eq!(other.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_public_artifact_does_not_show_the_session() {
    let hub = Hub::new();
    for kind in ["markdown", "card"] {
        let body = note(json!({ "kind": kind, "private": false, "payload": { "description": "Text" } }));
        let created = publish_as(&hub, &hub.agent, Some(("pi-bracket-1a2b@host", "bracket-work")), body).await;
        assert_eq!(created.status, StatusCode::CREATED, "{}", created.json());
        let one = format!("/api/artifacts/{}", id(&created.json()));
        for uri in [one.clone(), format!("{one}/revisions"), format!("{one}/card"), format!("{one}/card?format=html"), "/api/artifacts".into()] {
            let reply = hub.open(&uri, &[]).await;
            assert_eq!(reply.status, StatusCode::OK, "{uri}");
            let text = String::from_utf8_lossy(&reply.bytes).into_owned();
            assert!(text.contains("worker-1") && !text.contains("bracket-1a2b") && !text.contains("bracket-work"), "{uri}: {text}");
            // A session without a name shows no address to a signed-in reader too.
            let known = hub.api("GET", &uri, &hub.reader, "").await;
            assert!(!String::from_utf8_lossy(&known.bytes).contains("bracket-1a2b"), "{uri}");
        }
    }
}

#[tokio::test]
async fn a_token_with_the_name_of_a_session_has_no_rights() {
    let hub = Hub::new();
    let request = json!({ "scope": "agent", "label": "ci", "principal_id": "worker-1::ci" });
    let made = hub.api_json("POST", "/api/tokens", &hub.human, request).await;
    assert_eq!(made.status, StatusCode::CREATED, "{}", made.json());
    let odd = made.json()["token"].as_str().unwrap().to_string();

    let session = publish_as(&hub, &hub.agent, Some(("ci", "ci")), note(json!({}))).await.json();
    let plain = publish_as(&hub, &odd, None, note(json!({}))).await.json();
    for (artifact, token) in [(&session, &odd), (&plain, &hub.agent)] {
        let update = note(json!({ "artifact_id": id(artifact), "create_thread": false }));
        assert_eq!(publish_as(&hub, token, None, update).await.status, StatusCode::FORBIDDEN);
        let uri = format!("/api/artifacts/{}/poster", id(artifact));
        assert_eq!(hub.api("PUT", &uri, token, PNG).await.status, StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn a_refused_publish_leaves_no_name() {
    let hub = Hub::new();
    let created = publish_as(&hub, &hub.agent, BRACKET, note(json!({}))).await.json();
    let update = note(json!({ "artifact_id": id(&created), "create_thread": false }));
    assert_eq!(publish_as(&hub, &hub.other_agent, RENDER, update).await.status, StatusCode::FORBIDDEN);
    let names = hub.state.store.lock().unwrap().list_handles().unwrap();
    assert!(names.iter().all(|n| n.handle != "render-farm"));
    assert!(names.iter().any(|n| n.handle == "bracket-work"));
}

#[tokio::test]
async fn a_session_can_update_what_its_token_published_before() {
    let hub = Hub::new();
    let created = publish_as(&hub, &hub.agent, None, note(json!({}))).await.json();
    assert_eq!(created["artifact"]["author"], "worker-1");
    let update = note(json!({ "artifact_id": id(&created), "create_thread": false }));
    let reply = publish_as(&hub, &hub.agent, BRACKET, update).await;
    assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.json());
}

#[tokio::test]
async fn a_poster_follows_the_token_of_the_author() {
    let hub = Hub::new();
    let files = json!([{ "path": "a.txt", "sha256": hub.upload(b"text").await }]);
    let body = json!({ "kind": "files", "title": "Bundle", "files": files });
    let created = publish_as(&hub, &hub.agent, BRACKET, body).await.json();
    let uri = format!("/api/artifacts/{}/poster", id(&created));
    assert_eq!(hub.api("PUT", &uri, &hub.agent, PNG).await.status, StatusCode::OK);
    assert_eq!(hub.api("PUT", &uri, &hub.other_agent, PNG).await.status, StatusCode::FORBIDDEN);
}
