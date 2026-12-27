//! Cross-lane end-to-end verification across all four Postbox v0.1 subsystems:
//! embedded Web PWA assets, device-code & scoped-token auth, artifacts API &
//! human trust boundary, and `postbox publish` CLI integration.

use std::net::SocketAddr;
use std::sync::Arc;

use axum::body::{to_bytes, Body};
use axum::extract::ConnectInfo;
use axum::http::{Request, StatusCode};
use postbox_core::{Config, Principal};
use postbox_server::web_assets::ui_version;
use postbox_server::{router, AppState};
use postbox_store::Store;
use tower::ServiceExt;

async fn json_response(resp: axum::response::Response) -> (StatusCode, serde_json::Value) {
    let status = resp.status();
    let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    let val = serde_json::from_slice(&bytes).unwrap_or_else(|_| {
        serde_json::json!({ "raw": String::from_utf8_lossy(&bytes).to_string() })
    });
    (status, val)
}

#[tokio::test]
async fn embedded_web_pwa_assets_are_served_without_api_auth_on_this_machine() {
    let store = Store::open_in_memory(Config::default()).unwrap();
    let state = AppState::new(store);
    let app = router(state);

    let ui = format!("/ui/{}", ui_version());
    for (path, expected_ct, expected_needle) in [
        ("/", "text/html", "Postbox"),
        (format!("{ui}/styles.css").as_str(), "text/css", "--bg"),
        ("/manifest.webmanifest", "application/manifest+json", "Postbox"),
        ("/icon.svg", "image/svg+xml", "<svg"),
        ("/sw.js", "application/javascript", "showNotification"),
        (&format!("{ui}/src/app.js"), "application/javascript", "createApiClient"),
        (&format!("{ui}/src/calm.js"), "application/javascript", "pickPainting"),
        (&format!("{ui}/src/paintings.js"), "application/javascript", "PAINTINGS"),
    ] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header("host", "127.0.0.1:7740")
                    .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 50123))))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "failed route {path}");
        let ct = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(
            ct.contains(expected_ct),
            "route {path} expected content-type {expected_ct}, got {ct}"
        );
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let text = String::from_utf8_lossy(&bytes);
        assert!(
            text.contains(expected_needle),
            "route {path} missing expected content `{expected_needle}`"
        );
    }

    let missing = app
        .oneshot(
            Request::builder()
                .uri("/src/nonexistent.js")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn federation_scoped_tokens_work_end_to_end_on_artifacts_api() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let bootstrap_human = store
        .issue_token(
            &Principal::Human {
                id: "owner".into(),
            },
            "bootstrap",
            100,
        )
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Mint an agent token via device-code flow.
    let (st, started) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/auth/device/start")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "scope": "agent", "label": "worker-1" }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let device_code = started["device_code"].as_str().unwrap().to_string();
    let user_code = started["user_code"].as_str().unwrap().to_string();

    let (st, _) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/auth/device/approve")
                    .header("authorization", format!("Bearer {bootstrap_human}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "user_code": user_code }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, polled) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/auth/device/poll")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "device_code": device_code }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let agent_token = polled["token"].as_str().unwrap().to_string();

    // Mint a read-only token and a second human token via POST /api/tokens.
    let (st, read_tok_resp) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/tokens")
                    .header("authorization", format!("Bearer {bootstrap_human}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "scope": "read", "label": "viewer" }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let read_token = read_tok_resp["token"].as_str().unwrap().to_string();
    let read_token_id = read_tok_resp["id"].as_str().unwrap().to_string();

    let (st, human_tok_resp) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/tokens")
                    .header("authorization", format!("Bearer {bootstrap_human}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "scope": "human", "label": "ipad" }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let fed_human_token = human_tok_resp["token"].as_str().unwrap().to_string();

    // Read token cannot publish an artifact (403).
    let form_req_body = serde_json::json!({
        "title": "Release gate",
        "kind": "form",
        "private": true,
        "payload": {
            "description": "Approve release candidate",
            "fields": [
                { "id": "ship", "label": "Ship release?", "type": "confirm", "required": true }
            ]
        }
    })
    .to_string();
    let (st, _) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/artifacts")
                    .header("authorization", format!("Bearer {read_token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(form_req_body.clone()))
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Federation-minted agent token CAN publish a private form artifact.
    let (st, created) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/artifacts")
                    .header("authorization", format!("Bearer {agent_token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(form_req_body))
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "resp: {created}");
    let artifact_id = created["artifact"]["id"].as_str().unwrap().to_string();

    // Read token CAN read the private artifact before revocation.
    let (st, _) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri(format!("/api/artifacts/{artifact_id}"))
                    .header("authorization", format!("Bearer {read_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Federation-minted agent token is REJECTED (403) on form answer submission.
    let answer_body = serde_json::json!({
        "server_rev": 0,
        "answers": { "ship": true }
    })
    .to_string();
    let (st, _) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/artifacts/{artifact_id}/answers"))
                    .header("authorization", format!("Bearer {agent_token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(answer_body.clone()))
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Federation-minted human token SUCCEEDS (200) and stamps via: human.
    let (st, ans_resp) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/artifacts/{artifact_id}/answers"))
                    .header("authorization", format!("Bearer {fed_human_token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(answer_body.clone()))
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "resp: {ans_resp}");
    assert_eq!(ans_resp["via"], "human");
    assert_eq!(ans_resp["server_rev"], 1);

    // Stale server_rev returns 409 with `server_rev` field for Web PWA compatibility.
    let (st, conflict_resp) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/artifacts/{artifact_id}/answers"))
                    .header("authorization", format!("Bearer {fed_human_token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(answer_body))
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(conflict_resp["server_rev"], 1);

    // Revoking read_token causes 401 on subsequent reads.
    let (st, _) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/api/tokens/{read_token_id}"))
                    .header("authorization", format!("Bearer {bootstrap_human}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = json_response(
        app.oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/api/artifacts/{artifact_id}"))
                .header("authorization", format!("Bearer {read_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
}
