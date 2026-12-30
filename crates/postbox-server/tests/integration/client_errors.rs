//! Errors of the pages: a browser reports them, and an agent reads them.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::channels::hub;

fn report() -> Value {
    json!({"area": "push", "step": "save", "name": "HttpError", "message": "400 invalid push subscription", "source": "push.js:101:9", "device": "iPhone app", "ui_version": "0123456789abcdef", "later": 1})
}

#[tokio::test]
async fn an_agent_reads_the_errors_that_a_browser_reported() {
    let hub = hub();
    for _ in 0..2 {
        let (status, _) = hub.call("POST", "/api/client-errors", &hub.human, report()).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
    }
    let (status, listed) = hub.call("GET", "/api/client-errors", &hub.agent, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let errors = listed["errors"].as_array().unwrap();
    assert_eq!(errors.len(), 1, "equal errors share one row");
    let first = &errors[0];
    assert_eq!((&first["count"], &first["step"], &first["reader"]), (&json!(2), &json!("save"), &json!("human:owner")));
    let later = first["last_at"].as_u64().unwrap() + 1;
    let (_, none) = hub.call("GET", &format!("/api/client-errors?since={later}"), &hub.agent, Value::Null).await;
    assert_eq!(none["errors"], json!([]));
}

#[tokio::test]
async fn a_stranger_and_a_large_report_are_refused() {
    let hub = hub();
    for method in ["GET", "POST"] {
        let request = Request::builder().method(method).uri("/api/client-errors").header("content-type", "application/json").body(Body::from(report().to_string())).unwrap();
        assert_eq!(hub.app.clone().oneshot(request).await.unwrap().status(), StatusCode::UNAUTHORIZED, "{method}");
    }
    let mut large = report();
    large["message"] = json!("x".repeat(9000));
    let (status, _) = hub.call("POST", "/api/client-errors", &hub.human, large).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    let (status, _) = hub.call("POST", "/api/client-errors", &hub.human, json!({"area": "push"})).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
}
