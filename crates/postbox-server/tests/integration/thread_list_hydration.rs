//! HTTP: `GET /api/threads` carries linked artifact metadata and participants.
use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use postbox_core::{Config, Principal};
use postbox_server::{router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

async fn call(app: &axum::Router, method: &str, uri: &str, token: Option<&str>, body: Option<Value>) -> (StatusCode, Value) {
    let mut b = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        b = b.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    let req = match body {
        Some(v) => b.header(header::CONTENT_TYPE, "application/json").body(Body::from(v.to_string())).unwrap(),
        None => b.body(Body::empty()).unwrap(),
    };
    let resp = app.clone().oneshot(req).await.unwrap();
    let st = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 4 * 1024 * 1024).await.unwrap();
    (st, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

#[tokio::test]
async fn follows_are_private_persistent_and_do_not_subscribe_an_agent() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("test.db");
    let mut store = Store::open(&file, Config::default()).unwrap();
    let topic = store.create_thread("guide", "Guide", Store::target_any(), [], 1).unwrap();
    let endpoint = format!("/api/threads/{}/follow", topic.id);
    let human = store.issue_token(&Principal::Human { id: "alice".into() }, "web", 1).unwrap();
    let second = store.issue_token(&Principal::Human { id: "beth".into() }, "web", 1).unwrap();
    let bot = store.issue_token(&Principal::Agent { id: "alice".into() }, "web", 1).unwrap();
    let app = router(AppState::new(store));
    for auth in [None, Some(bot.as_str())] {
        let (code, _) = call(&app,"POST",&endpoint,auth,Some(json!({"following":true}))).await;
        assert!(matches!(code.as_u16(),401 | 403), "{code}");
    }
    for _ in 0..2 {
        let (code, response) = call(&app,"POST",&endpoint,Some(&human),Some(json!({"following":true}))).await;
        assert_eq!(code, StatusCode::OK);
        assert_eq!(response["following"],true);
    }
    drop(app);
    let app = router(AppState::new(Store::open(&file, Config::default()).unwrap()));
    for (auth, expected) in [(&human,true),(&second,false),(&bot,false)] {
        let (code, topics) = call(&app,"GET","/api/threads",Some(auth),None).await;
        assert_eq!(code,StatusCode::OK);
        assert_eq!(topics[0]["following"].as_bool().unwrap_or(false),expected);
        let direct = format!("/api/threads/{}", topic.id);
        let (code, opened) = call(&app,"GET",&direct,Some(auth),None).await;
        assert_eq!(code,StatusCode::OK);
        assert_eq!(opened["following"].as_bool().unwrap_or(false),expected);
        assert_eq!(topics[0]["updated_at"],1);
        assert_eq!(topics[0]["record"]["subscriptions"],json!({}));
    }
    let (code, _) = call(&app,"POST",&endpoint,Some(&human),Some(json!({"following":false}))).await;
    assert_eq!(code, StatusCode::OK);
    let (_, topics) = call(&app,"GET","/api/threads",Some(&human),None).await;
    assert_ne!(topics[0]["following"],true);
    let (code, _) = call(&app,"POST","/api/threads/absent/follow",Some(&human),Some(json!({"following":true}))).await;
    assert_eq!(code, StatusCode::NOT_FOUND);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn concurrent_replies_have_the_same_timeline_and_journal_order() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let topic = store.create_thread("guide", "Guide", Store::target_any(), [], 1).unwrap();
    let path = format!("/api/threads/{}/messages", topic.id);
    let mut writers = Vec::new();
    for i in 0..6 {
        let writer = Principal::Agent { id: format!("worker-{i}") };
        writers.push(store.issue_token(&writer, "writer", 1).unwrap());
    }
    let human = store.issue_token(&Principal::Human { id: "owner".into() }, "web", 1).unwrap();
    let app = router(AppState::new(store));
    let peer = json!({"peer":"worker-0@one", "forum_listening":true, "forum_receipts":true});
    let (status, _) = call(&app, "POST", "/api/peers/register", Some(&writers[0]), Some(peer)).await;
    assert_eq!(status, StatusCode::OK);
    let mut tasks = tokio::task::JoinSet::new();
    for index in 0..96 {
        let targeted = index % 7 == 0;
        let writer = if targeted { &human } else { &writers[index % writers.len()] };
        let (app, path, writer) = (app.clone(), path.clone(), writer.clone());
        tasks.spawn(async move {
            let mut body = json!({"kind":"comment", "body":format!("Report {index}")});
            if targeted { body["notify_peer"] = json!("worker-0@one"); }
            let (status, msg) = call(&app, "POST", &path, Some(&writer), Some(body)).await;
            assert!(status.is_success());
            assert_eq!(msg.get("notify_peer").is_some(), targeted);
            (msg["event_seq"].as_u64().unwrap(), msg["id"].clone())
        });
    }
    let mut receipts = Vec::new();
    while let Some(result) = tasks.join_next().await {
        receipts.push(result.unwrap());
    }
    receipts.sort_by_key(|r| r.0);
    let (status, messages) = call(&app, "GET", &path, Some(&writers[0]), None).await;
    assert_eq!(status, StatusCode::OK);
    let rows = messages.as_array().unwrap();
    assert_eq!(rows.len(), 96);
    for (i, (_, id)) in receipts.iter().enumerate() {
        assert_eq!(id, &rows[i]["id"], "reply {i} has a different replay position");
    }
}

#[tokio::test]
async fn search_links_to_one_live_thread_without_marking_it_read() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store.issue_token(&Principal::Human { id: "owner".into() }, "h", 1).unwrap();
    let agent = Principal::Agent { id: "writer".into() };
    let topic = store.create_thread("guide", "Guide", Store::target_any(), [], 1).unwrap();
    let first = store.append_message(&topic.id, &agent, "comment", "Unique", 1).unwrap();
    store.append_message(&topic.id, &agent, "comment", "Final", 2).unwrap();
    let app = router(AppState::new(store));
    let path = format!("/api/threads/{}", topic.id);
    let (status, _) = call(&app, "GET", &path, None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, hits) = call(&app, "GET", "/api/search?q=Unique", Some(&human), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(hits[0]["message_id"], first.id);
    let (status, summary) = call(&app, "GET", &path, Some(&human), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(summary["id"], topic.id);
    assert_eq!(summary["message_count"], 2);
    assert_eq!(summary["unread_for_human"], true);
    let (status, _) = call(&app, "POST", &format!("{path}/trash"), Some(&human), None).await;
    assert!(status.is_success());
    let (status, _) = call(&app, "GET", &path, Some(&human), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn thread_creation_reports_only_the_opening_author_when_there_is_a_post() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let token = store.issue_token(&Principal::Human { id: "owner".into() }, "h", 1).unwrap();
    let app = router(AppState::new(store));

    let empty = json!({"slug": "empty", "title": "Empty"});
    let (st, created) = call(&app, "POST", "/api/threads", Some(&token), Some(empty)).await;
    assert_eq!(st, StatusCode::CREATED);
    assert!(created.get("contributors").is_none(), "{created}");

    let post = json!({"slug": "hello", "title": "Hello", "body": "First post"});
    let (st, created) = call(&app, "POST", "/api/threads", Some(&token), Some(post)).await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(created["contributors"], json!([{"handle": "owner", "via": "human"}]));

    let (st, threads) = call(&app, "GET", "/api/threads", Some(&token), None).await;
    assert_eq!(st, StatusCode::OK);
    let row = threads.as_array().unwrap().iter().find(|t| t["id"] == created["id"]).unwrap();
    assert_eq!(row["contributors"], created["contributors"]);
}

#[tokio::test]
async fn thread_list_hydrates_form_metadata_and_rejects_anonymous() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human_tok = store.issue_token(&Principal::Human { id: "owner".into() }, "h", 1).unwrap();
    let agent_tok = store.issue_token(&Principal::Agent { id: "quiet-agent".into() }, "a", 1).unwrap();
    let app = router(AppState::new(store));

    let (st, _) = call(&app, "GET", "/api/threads", None, None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED, "anonymous callers must not list threads");

    let (st, published) = call(&app, "POST", "/api/artifacts", Some(&agent_tok), Some(json!({
        "slug": "go-form", "title": "Go?", "kind": "form", "create_thread": true,
        "payload": { "fields": [{ "type": "confirm", "id": "ok", "label": "Go?" }] }
    }))).await;
    assert_eq!(st, StatusCode::CREATED, "{published}");
    let art_id = published["artifact"]["id"].as_str().unwrap().to_string();
    let tid = published["artifact"]["thread_id"].as_str().unwrap().to_string();

    let (st, threads) = call(&app, "GET", "/api/threads", Some(&human_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    let row = threads.as_array().unwrap().iter().find(|t| t["id"] == tid.as_str()).unwrap().clone();
    assert_eq!(row["artifact_id"], art_id.as_str());
    assert_eq!(row["artifact_kind"], "form");
    assert_eq!(row["artifact_rev"], 1);
    assert_eq!(row["artifact_server_rev"], published["artifact"]["server_rev"]);
    let parts = row["participants"].as_array().unwrap();
    assert_eq!(parts.len(), 1, "{row}");
    assert_eq!(parts[0]["via"], "agent");
    assert!(row.get("owner_handle").is_none(), "participation must not set owner_handle");
}
