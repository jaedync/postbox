//! Regression tests for Postbox audit batch PR PB-2:
//! - PB-H2: `PublishScanner` recognizes every `Viewer::Text` file type from `bundle.rs`.
//! - PB-M3: `get_card` and `publish` do not hold `state.store` / `BEGIN IMMEDIATE` across
//!   HTML sanitization, regex scanning, or card rendering.

use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use postbox_server::AppState;
use postbox_store::artifacts::watch_html_read_sanitizations;
use serde_json::json;

use crate::file_support::{id, Hub};

/// Hold `state.store` on a dedicated OS thread until dropped so async test tasks never hold
/// a `std::sync::MutexGuard` across `.await` while testing lock-free request paths.
struct HeldStoreLock {
    release: Option<std::sync::mpsc::Sender<()>>,
    holder: Option<std::thread::JoinHandle<()>>,
}

impl HeldStoreLock {
    fn acquire(state: &Arc<AppState>) -> Self {
        let store = Arc::clone(&state.store);
        let (locked_tx, locked_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let holder = std::thread::spawn(move || {
            let _guard = store.lock().expect("lock store");
            let _ = locked_tx.send(());
            let _ = release_rx.recv();
        });
        locked_rx.recv().expect("holder thread acquired store lock");
        Self {
            release: Some(release_tx),
            holder: Some(holder),
        }
    }
}

impl Drop for HeldStoreLock {
    fn drop(&mut self) {
        if let Some(tx) = self.release.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.holder.take() {
            let _ = handle.join();
        }
    }
}

#[tokio::test]
async fn pb_h2_nul_prefixed_viewer_text_uploads_refuse_with_422() {
    let hub = Hub::new();
    let secret_val = format!("{}{}", "Sup3rS3c", "ret99");
    let secret_blob = format!("\0\ndb_password = \"{secret_val}\"\n").into_bytes();
    let ipv4_blob = b"\0\nhost = 192.168.42.10\n".to_vec();
    let custom_blob = b"\0\nendpoint = corp-vault.example\n".to_vec();

    let secret_sha = hub.upload(&secret_blob).await;
    let ipv4_sha = hub.upload(&ipv4_blob).await;
    let custom_sha = hub.upload(&custom_blob).await;

    // Seed the scan cache with `text_typed = false` using a binary path first,
    // proving subsequent `Viewer::Text` paths cannot inherit a cached binary pass.
    let bin_ipv4 = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "Binary Seed",
                "private": false,
                "files": [{ "path": "seed.bin", "sha256": ipv4_sha }],
            }),
        )
        .await;
    assert_eq!(bin_ipv4.status, StatusCode::CREATED, "{}", bin_ipv4.json());

    for path in ["deploy.ps1", "Makefile", "config.hcl", "schema.proto"] {
        // 1. Secret assignment in NUL-prefixed blob must refuse with 422 secret_detected
        //    under both public and private publish policies.
        for private in [false, true] {
            let reply = hub
                .api_json(
                    "POST",
                    "/api/artifacts",
                    &hub.agent,
                    json!({
                        "kind": "files",
                        "title": format!("Secret {path}"),
                        "private": private,
                        "files": [{ "path": path, "sha256": secret_sha }],
                    }),
                )
                .await;
            let body = reply.json();
            assert_eq!(
                (reply.status, &body["code"], &body["secret_blocked"]),
                (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    &json!("secret_detected"),
                    &json!(true)
                ),
                "PB-H2 secret refusal failed for `{path}` (private={private}): {body}"
            );
            assert!(
                body["findings"]
                    .as_array()
                    .is_some_and(|arr| arr.iter().any(|f| {
                        f["rule"] == "secret-assignment" && f["file"] == path
                    })),
                "PB-H2 expected secret-assignment finding for `{path}`: {body}"
            );
        }

        // 2. Private IPv4 in NUL-prefixed blob must refuse public publish with 422.
        let ipv4_reply = hub
            .api_json(
                "POST",
                "/api/artifacts",
                &hub.agent,
                json!({
                    "kind": "files",
                    "title": format!("IPv4 {path}"),
                    "private": false,
                    "files": [{ "path": path, "sha256": ipv4_sha }],
                }),
            )
            .await;
        let ipv4_body = ipv4_reply.json();
        assert_eq!(
            (ipv4_reply.status, &ipv4_body["code"], &ipv4_body["secret_blocked"]),
            (
                StatusCode::UNPROCESSABLE_ENTITY,
                &json!("private_infra_detected"),
                &json!(false)
            ),
            "PB-H2 private IPv4 refusal failed for `{path}`: {ipv4_body}"
        );
        assert!(
            ipv4_body["findings"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|f| {
                    f["snippet"] == "192.168.42.10" && f["file"] == path
                })),
            "PB-H2 expected 192.168.42.10 finding for `{path}`: {ipv4_body}"
        );

        // 3. Custom infra pattern in NUL-prefixed blob must refuse public publish with 422.
        let custom_reply = hub
            .api_json(
                "POST",
                "/api/artifacts",
                &hub.agent,
                json!({
                    "kind": "files",
                    "title": format!("Custom {path}"),
                    "private": false,
                    "files": [{ "path": path, "sha256": custom_sha }],
                    "custom_infra_patterns": [r"\bcorp-vault\.example\b"],
                }),
            )
            .await;
        let custom_body = custom_reply.json();
        assert_eq!(
            (custom_reply.status, &custom_body["code"]),
            (
                StatusCode::UNPROCESSABLE_ENTITY,
                &json!("private_infra_detected")
            ),
            "PB-H2 custom_infra refusal failed for `{path}`: {custom_body}"
        );
        assert!(
            custom_body["findings"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|f| {
                    f["snippet"] == "corp-vault.example" && f["file"] == path
                })),
            "PB-H2 expected corp-vault.example finding for `{path}`: {custom_body}"
        );
    }

    // 4. Same-bundle dedup must promote `Makefile` over `raw.bin` for a shared NUL-prefixed blob.
    let dedup_reply = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "Dedup Promotion",
                "private": false,
                "files": [
                    { "path": "raw.bin", "sha256": ipv4_sha },
                    { "path": "Makefile", "sha256": ipv4_sha },
                ],
            }),
        )
        .await;
    assert_eq!(
        (dedup_reply.status, &dedup_reply.json()["code"]),
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            &json!("private_infra_detected")
        ),
        "PB-H2 dedup must promote Makefile over raw.bin: {}",
        dedup_reply.json()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pb_m3_get_card_skips_sanitize_document_and_never_locks_writer_store() {
    let hub = Hub::new();
    assert!(
        hub.state.has_read_pool(),
        "file-backed Hub must open WAL read-only pool"
    );

    // Publish one public HTML artifact (without payload.description, testing body fallback)
    // and one private HTML artifact (with payload.description and tags).
    let pub_html = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "html",
                "title": "Public HTML Card",
                "private": false,
                "body": "<!doctype html>\n<style>main{color:teal}</style><main>Hello card</main><script>probe()</script>",
            }),
        )
        .await;
    assert_eq!(pub_html.status, StatusCode::CREATED, "{}", pub_html.json());
    let pub_id = id(&pub_html.json());

    let priv_html = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "html",
                "title": "Private HTML Card",
                "private": true,
                "body": "<!doctype html><main>Secret layout</main>",
                "payload": {
                    "description": "Private card summary",
                    "tags": ["perf", "card"],
                },
            }),
        )
        .await;
    assert_eq!(priv_html.status, StatusCode::CREATED, "{}", priv_html.json());
    let priv_id = id(&priv_html.json());

    // Warm the human token cache so auth resolves lock-free.
    let warm = hub.api("GET", "/api/threads", &hub.human, "").await;
    assert_eq!(warm.status, StatusCode::OK);

    // 1. GET /api/artifacts/{id}/card across svg, html, and json must NOT invoke sanitize_document.
    let pub_probe = watch_html_read_sanitizations(&pub_id);
    let priv_probe = watch_html_read_sanitizations(&priv_id);

    let svg = hub.open(&format!("/api/artifacts/{pub_id}/card"), &[]).await;
    assert_eq!(svg.status, StatusCode::OK);
    assert!(svg.header("content-type").starts_with("image/svg+xml"));
    assert!(String::from_utf8_lossy(&svg.bytes).contains("Public HTML Card"));

    let html = hub
        .open(&format!("/api/artifacts/{pub_id}/card?format=html"), &[])
        .await;
    assert_eq!(html.status, StatusCode::OK);
    assert!(html.header("content-type").starts_with("text/html"));
    assert!(String::from_utf8_lossy(&html.bytes).contains("og:title"));

    let json_card = hub
        .open(&format!("/api/artifacts/{pub_id}/card?format=json"), &[])
        .await;
    assert_eq!(json_card.status, StatusCode::OK);
    assert_eq!(json_card.json()["title"], "Public HTML Card");
    assert_eq!(json_card.json()["description"], "<!doctype html>");
    assert_eq!(json_card.json()["rev"], 1);

    let priv_card = hub
        .api(
            "GET",
            &format!("/api/artifacts/{priv_id}/card?format=json"),
            &hub.human,
            "",
        )
        .await;
    assert_eq!(priv_card.status, StatusCode::OK);
    assert_eq!(priv_card.json()["description"], "Private card summary");
    assert_eq!(priv_card.json()["tags"], json!(["perf", "card"]));

    assert_eq!(
        pub_probe.count(),
        0,
        "PB-M3: get_card must never invoke sanitize_document for public HTML artifact"
    );
    assert_eq!(
        priv_probe.count(),
        0,
        "PB-M3: get_card must never invoke sanitize_document for private HTML artifact"
    );

    // Confirm GET /api/artifacts/{id} still invokes sanitize_document (probe is live).
    let full = hub.open(&format!("/api/artifacts/{pub_id}"), &[]).await;
    assert_eq!(full.status, StatusCode::OK);
    assert_eq!(
        pub_probe.count(),
        1,
        "full GET /api/artifacts/{{id}} must still sanitize HTML via row_to_revision"
    );

    // 2. While state.store writer mutex is held, GET /card must complete without blocking
    //    (both public unauthenticated, private unauthenticated 401, and private cached-auth 200).
    let held_lock = HeldStoreLock::acquire(&hub.state);
    let app_c = hub.app.clone();
    let pub_id_c = pub_id.clone();
    let priv_id_c = priv_id.clone();
    let human_tok = hub.human.clone();
    let mut card_task = tokio::spawn(async move {
        use axum::body::Body;
        use axum::http::Request;
        use tower::ServiceExt;

        let req_pub_svg = Request::builder()
            .method("GET")
            .uri(format!("/api/artifacts/{pub_id_c}/card"))
            .body(Body::empty())
            .unwrap();
        let r_svg = app_c.clone().oneshot(req_pub_svg).await.unwrap();

        let req_pub_html = Request::builder()
            .method("GET")
            .uri(format!("/api/artifacts/{pub_id_c}/card?format=html"))
            .body(Body::empty())
            .unwrap();
        let r_html = app_c.clone().oneshot(req_pub_html).await.unwrap();

        let req_priv_anon = Request::builder()
            .method("GET")
            .uri(format!("/api/artifacts/{priv_id_c}/card"))
            .body(Body::empty())
            .unwrap();
        let r_priv_anon = app_c.clone().oneshot(req_priv_anon).await.unwrap();

        let req_priv_auth = Request::builder()
            .method("GET")
            .uri(format!("/api/artifacts/{priv_id_c}/card?format=json"))
            .header("authorization", format!("Bearer {human_tok}"))
            .body(Body::empty())
            .unwrap();
        let r_priv_auth = app_c.clone().oneshot(req_priv_auth).await.unwrap();

        (
            r_svg.status(),
            r_html.status(),
            r_priv_anon.status(),
            r_priv_auth.status(),
        )
    });
    let outcome = tokio::time::timeout(Duration::from_secs(2), &mut card_task).await;
    drop(held_lock);
    let statuses = match outcome {
        Ok(joined) => joined.unwrap(),
        Err(_) => {
            let _ = card_task.await;
            panic!("PB-M3: GET /api/artifacts/{{id}}/card blocked waiting on state.store mutex");
        }
    };
    assert_eq!(
        statuses,
        (
            StatusCode::OK,
            StatusCode::OK,
            StatusCode::UNAUTHORIZED,
            StatusCode::OK
        )
    );

    // 3. Concurrent GET /card reads and POST /api/threads writes both succeed cleanly.
    let mut handles = Vec::new();
    for i in 0..8usize {
        let app_r = hub.app.clone();
        let pid = pub_id.clone();
        handles.push(tokio::spawn(async move {
            use axum::body::Body;
            use axum::http::Request;
            use tower::ServiceExt;

            let req = Request::builder()
                .method("GET")
                .uri(format!("/api/artifacts/{pid}/card"))
                .body(Body::empty())
                .unwrap();
            let resp = app_r.oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK, "card read #{i}");
        }));

        let app_w = hub.app.clone();
        let tok = hub.agent.clone();
        handles.push(tokio::spawn(async move {
            use axum::body::Body;
            use axum::http::Request;
            use tower::ServiceExt;

            let req = Request::builder()
                .method("POST")
                .uri("/api/threads")
                .header("authorization", format!("Bearer {tok}"))
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({ "slug": format!("pb-m3-card-t-{i}"), "title": format!("Thread {i}") })
                        .to_string(),
                ))
                .unwrap();
            let resp = app_w.oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::CREATED, "thread write #{i}");
        }));
    }
    for h in handles {
        h.await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pb_m3_publish_scan_and_prepare_run_outside_store_lock_and_do_not_block_threads() {
    let hub = Hub::new();
    assert!(hub.state.has_read_pool());

    // Warm the agent token cache so auth resolves lock-free.
    let warm = hub.api("GET", "/api/threads", &hub.agent, "").await;
    assert_eq!(warm.status, StatusCode::OK);

    // 1. While state.store writer mutex is held, rejected publishes (scanner & content validation)
    //    must complete immediately without acquiring state.store.
    let secret_val = format!("{}{}", "Sup3rS3c", "ret99");
    let held_lock = HeldStoreLock::acquire(&hub.state);
    let app_c = hub.app.clone();
    let agent_tok = hub.agent.clone();
    let mut reject_task = tokio::spawn(async move {
        use axum::body::Body;
        use axum::http::Request;
        use tower::ServiceExt;

        let post = |body: serde_json::Value| {
            let app = app_c.clone();
            let tok = agent_tok.clone();
            async move {
                let req = Request::builder()
                    .method("POST")
                    .uri("/api/artifacts")
                    .header("authorization", format!("Bearer {tok}"))
                    .header("content-type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap();
                let resp = app.oneshot(req).await.unwrap();
                let status = resp.status();
                let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
                    .await
                    .unwrap();
                let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or_default();
                (status, json)
            }
        };

        let r_infra = post(json!({
            "kind": "html",
            "title": "Public IP Leak",
            "private": false,
            "body": "<p>host 192.168.42.10</p>",
        }))
        .await;
        let r_secret = post(json!({
            "kind": "markdown",
            "title": "Secret Leak",
            "private": true,
            "body": format!("db_password = \"{secret_val}\""),
        }))
        .await;
        let r_bad_form = post(json!({
            "kind": "form",
            "title": "Empty Form",
            "payload": { "fields": [] },
        }))
        .await;

        (r_infra, r_secret, r_bad_form)
    });
    let outcome = tokio::time::timeout(Duration::from_secs(2), &mut reject_task).await;
    drop(held_lock);
    let ((st_infra, body_infra), (st_secret, body_secret), (st_bad_form, body_bad_form)) =
        match outcome {
            Ok(joined) => joined.unwrap(),
            Err(_) => {
                let _ = reject_task.await;
                panic!(
                    "PB-M3: POST /api/artifacts scan/prepare blocked waiting on state.store mutex"
                );
            }
        };
    assert_eq!(
        (st_infra, &body_infra["code"]),
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            &json!("private_infra_detected")
        )
    );
    assert_eq!(
        (st_secret, &body_secret["code"]),
        (StatusCode::UNPROCESSABLE_ENTITY, &json!("secret_detected"))
    );
    assert_eq!(st_bad_form, StatusCode::BAD_REQUEST, "{body_bad_form}");

    // 2. Valid HTML, Markdown+files (full_view), and Card (rev 1 + rev 2) publishes succeed
    //    concurrently with POST /api/threads writes and preserve exact view/payload semantics.
    let note_sha = hub.upload(b"attached note content").await;
    let html_pub = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "html",
                "title": "Sanitized Page",
                "private": false,
                "body": "<!doctype html><style>main{color:navy}</style><main>Body</main><script>x()</script>",
            }),
        )
        .await;
    assert_eq!(html_pub.status, StatusCode::CREATED, "{}", html_pub.json());
    let html_json = html_pub.json();
    let rendered = html_json["revision"]["rendered_html"].as_str().unwrap();
    assert!(rendered.contains("<style>main{color:navy}</style>"));
    assert!(!rendered.contains("<script"));
    assert_eq!(html_json["view"]["viewer"], "page");

    let md_pub = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "markdown",
                "title": "Doc With File",
                "body": "See [notes](notes.txt).",
                "files": [{ "path": "notes.txt", "sha256": note_sha }],
            }),
        )
        .await;
    assert_eq!(md_pub.status, StatusCode::CREATED, "{}", md_pub.json());
    let md_json = md_pub.json();
    let base_url = md_json["view"]["base_url"].as_str().unwrap();
    assert!(
        md_json["revision"]["rendered_html"]
            .as_str()
            .unwrap()
            .contains(&format!("{base_url}notes.txt")),
        "full_view must rewrite markdown file links after releasing state.store: {md_json}"
    );

    // Card rev 1 -> rev 2 must stamp authoritative id and rev into payload and rendered_html.
    let card_v1 = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "card",
                "title": "Card v1",
                "payload": { "description": "First", "tags": ["v1"] },
            }),
        )
        .await;
    assert_eq!(card_v1.status, StatusCode::CREATED, "{}", card_v1.json());
    let card_id = id(&card_v1.json());
    assert_eq!(card_v1.json()["revision"]["payload"]["id"], card_id);
    assert_eq!(card_v1.json()["revision"]["payload"]["rev"], 1);

    let card_v2 = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "artifact_id": card_id,
                "kind": "card",
                "title": "Card v2",
                "payload": { "description": "Second", "tags": ["v2"] },
            }),
        )
        .await;
    assert_eq!(card_v2.status, StatusCode::CREATED, "{}", card_v2.json());
    assert_eq!(card_v2.json()["revision"]["payload"]["id"], card_id);
    assert_eq!(card_v2.json()["revision"]["payload"]["rev"], 2);
    assert!(card_v2.json()["revision"]["rendered_html"]
        .as_str()
        .unwrap()
        .contains("Card v2"));

    // Concurrent HTML publishes + POST /api/threads writes all succeed cleanly.
    let mut tasks = Vec::new();
    for i in 0..6usize {
        let app_p = hub.app.clone();
        let tok_p = hub.agent.clone();
        tasks.push(tokio::spawn(async move {
            use axum::body::Body;
            use axum::http::Request;
            use tower::ServiceExt;

            let req = Request::builder()
                .method("POST")
                .uri("/api/artifacts")
                .header("authorization", format!("Bearer {tok_p}"))
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({
                        "kind": "html",
                        "title": format!("Concurrent HTML {i}"),
                        "body": format!("<main><p>Item {i}</p></main>"),
                    })
                    .to_string(),
                ))
                .unwrap();
            let resp = app_p.oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::CREATED, "html publish #{i}");
        }));

        let app_t = hub.app.clone();
        let tok_t = hub.agent.clone();
        tasks.push(tokio::spawn(async move {
            use axum::body::Body;
            use axum::http::Request;
            use tower::ServiceExt;

            let req = Request::builder()
                .method("POST")
                .uri("/api/threads")
                .header("authorization", format!("Bearer {tok_t}"))
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({ "slug": format!("pb-m3-pub-t-{i}"), "title": format!("Pub Thread {i}") })
                        .to_string(),
                ))
                .unwrap();
            let resp = app_t.oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::CREATED, "thread write #{i}");
        }));
    }
    for t in tasks {
        t.await.unwrap();
    }
}
