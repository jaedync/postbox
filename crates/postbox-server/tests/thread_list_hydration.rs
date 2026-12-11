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
