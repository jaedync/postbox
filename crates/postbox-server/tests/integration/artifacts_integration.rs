//! Adversarial end-to-end integration tests for `postbox-artifacts` + `postbox-store` + `postbox-server`:
//! 1. Secret scanner blocks PEM keys, API keys, and tokens even with `allow_infra: true` and `private: true`.
//! 2. Private-infra scanner blocks `100.64.1.5`, `192.168.1.10`, and `/home/alice/secret` on public publish,
//!    allows on `private: true`, and hides private artifacts from unauthenticated callers.
//! 3. Agent/public tokens submitting a form answer receive HTTP 403 Forbidden; human token receives 200 OK
//!    with `via: "human"`, increments `server_rev`, and stale `server_rev` returns 409 Conflict.
//! 4. JPEG EXIF stripper removes APP1/Exif bytes from a crafted JPEG while preserving SOI/SOS/EOI.
//! 5. Diff parser + per-hunk accept/reject + gallery pagination (>450 items) + human-only gallery decisions
//!    + anchored comments + FTS5 search + immutable revisions + offline export + preview card + push subs.

use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use postbox_artifacts::exif::strip_jpeg_exif;
use postbox_core::{Config, Principal};
use postbox_server::{router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

struct TestHarness {
    app: axum::Router,
    human_tok: String,
    reader_tok: String,
    agent_tok: String,
    agent2_tok: String,
}

impl TestHarness {
    fn new() -> Self {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let human_tok = store
            .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
            .unwrap();
        let reader_tok = store
            .issue_token(&Principal::Human { id: "reader".into() }, "web", 1)
            .unwrap();
        let agent_tok = store
            .issue_token(&Principal::Agent { id: "worker-1".into() }, "pi", 1)
            .unwrap();
        let agent2_tok = store
            .issue_token(&Principal::Agent { id: "worker-2".into() }, "pi", 1)
            .unwrap();
        let state = AppState::new(store);
        let app = router(Arc::clone(&state));
        Self {
            app,
            human_tok,
            reader_tok,
            agent_tok,
            agent2_tok,
        }
    }

    async fn json_req(
        &self,
        method: &str,
        uri: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder().method(method).uri(uri);
        if let Some(tok) = token {
            builder = builder.header("authorization", format!("Bearer {tok}"));
        }
        let req = match body {
            Some(v) => builder
                .header("content-type", "application/json")
                .body(Body::from(v.to_string()))
                .unwrap(),
            None => builder.body(Body::empty()).unwrap(),
        };
        let resp = self.app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
            .await
            .unwrap();
        let parsed = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}));
        (status, parsed)
    }

    async fn text_req(
        &self,
        method: &str,
        uri: &str,
        token: Option<&str>,
    ) -> (StatusCode, String) {
        let mut builder = Request::builder().method(method).uri(uri);
        if let Some(tok) = token {
            builder = builder.header("authorization", format!("Bearer {tok}"));
        }
        let req = builder.body(Body::empty()).unwrap();
        let resp = self.app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&bytes).into_owned())
    }
}

#[tokio::test]
async fn report_reads_are_human_personal_and_bound_to_the_displayed_revision() {
    let h = TestHarness::new();
    let owner = Some(h.human_tok.as_str());
    let agent = Some(h.agent_tok.as_str());
    let (status, report) = h.json_req("POST", "/api/artifacts", agent, Some(json!({
        "kind": "markdown", "title": "Summary", "body": "One", "create_thread": true
    }))).await;
    assert_eq!(status, StatusCode::CREATED);
    let id = report["artifact"]["id"].as_str().unwrap();
    let tid = report["artifact"]["thread_id"].as_str().unwrap();
    let read = format!("/api/artifacts/{id}/read");
    let thread = format!("/api/threads/{tid}");
    let (status, list) = h.json_req("GET", "/api/threads", owner, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list[0]["message_count"], 0);
    assert_eq!(list[0]["artifact_unread"], true);

    let detail = format!("/api/artifacts/{id}");
    assert_eq!(h.json_req("GET", &detail, owner, None).await.1["artifact_unread"], true);
    assert!(h.json_req("GET", &detail, agent, None).await.1.get("artifact_unread").is_none());
    let first = Some(json!({"artifact_rev": 1}));
    for (viewer, expected) in [(agent, StatusCode::FORBIDDEN), (None, StatusCode::UNAUTHORIZED)] {
        let (status, _) = h.json_req("POST", &read, viewer, first.clone()).await;
        assert_eq!(status, expected);
    }
    assert_eq!(h.json_req("GET", &thread, owner, None).await.1["artifact_unread"], true);
    for _ in 0..2 {
        let (status, receipt) = h.json_req("POST", &read, owner, first.clone()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(receipt["artifact_id"], id);
        assert_eq!(receipt["artifact_rev"], 1);
        assert_eq!(receipt["via"], "human");
        assert_eq!(receipt["principal_id"], "owner");
        assert_eq!(h.json_req("GET", &thread, owner, None).await.1["artifact_unread"], false);
    }
    let reader = Some(h.reader_tok.as_str());
    assert_eq!(h.json_req("GET", &detail, owner, None).await.1["artifact_unread"], false);
    assert_eq!(h.json_req("GET", &thread, reader, None).await.1["artifact_unread"], true);
    let (status, _) = h.json_req("POST", "/api/artifacts", agent, Some(json!({
        "kind": "markdown", "title": "Summary", "body": "Two", "artifact_id": id
    }))).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(h.json_req("POST", &read, owner, first).await.0, StatusCode::CONFLICT);
    let list = h.json_req("GET", "/api/threads", owner, None).await.1;
    assert_eq!(list[0]["artifact_rev"], 2);
    assert_eq!(list[0]["artifact_unread"], true);
    let (status, _) = h.json_req("POST", &read, owner, Some(json!({"artifact_rev": 2}))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(h.json_req("GET", &thread, owner, None).await.1["artifact_unread"], false);
}

#[tokio::test]
async fn adversarial_1_secret_scanner_blocks_even_with_private_and_allow_infra() {
    let h = TestHarness::new();
    let pem = format!(
        "{}{}\nMIIEpAIBAAKCAQEAtest\n{}{}",
        "-----BEGIN RSA ", "PRIVATE KEY-----", "-----END RSA ", "PRIVATE KEY-----"
    );
    let anthropic = format!("{}{}", "sk-ant-", "api03-abcdefghijklmnopqrstuvwx");
    let gh = format!("{}{}", "ghp_", "1234567890abcdefghijklmnopqrstuvwxyz");
    let pbx = format!("{}{}", "pbx_", "01950000111122223333444455556666");

    for (label, secret_text) in [
        ("pem", pem),
        ("anthropic", anthropic),
        ("github", gh),
        ("postbox", pbx),
    ] {
        let (status, body) = h
            .json_req(
                "POST",
                "/api/artifacts",
                Some(&h.human_tok),
                Some(json!({
                    "title": format!("Leak test {label}"),
                    "kind": "markdown",
                    "body": format!("Secret: {secret_text}"),
                    "private": true,
                    "allow_infra": true
                })),
            )
            .await;
        assert_eq!(
            status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "{label} must be refused even with private=true and allow_infra=true"
        );
        assert_eq!(body["code"], "secret_detected");
        assert_eq!(body["secret_blocked"], true);
    }
}

#[tokio::test]
async fn adversarial_2_private_infra_blocks_public_and_allows_private() {
    let h = TestHarness::new();
    for sample in [
        "tailnet 100.64.1.5 endpoint",
        "lan 192.168.1.10 router",
        "path /home/alice/secret",
    ] {
        let (pub_status, pub_body) = h
            .json_req(
                "POST",
                "/api/artifacts",
                Some(&h.agent_tok),
                Some(json!({
                    "title": "Public report",
                    "kind": "markdown",
                    "body": sample,
                    "private": false,
                    "allow_infra": false
                })),
            )
            .await;
        assert_eq!(pub_status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(pub_body["code"], "private_infra_detected");
        assert_eq!(pub_body["secret_blocked"], false);

        let (priv_status, priv_body) = h
            .json_req(
                "POST",
                "/api/artifacts",
                Some(&h.agent_tok),
                Some(json!({
                    "title": "Private report",
                    "kind": "markdown",
                    "body": sample,
                    "private": true,
                    "allow_infra": false
                })),
            )
            .await;
        assert_eq!(priv_status, StatusCode::CREATED);
        assert!(!priv_body["warnings"].as_array().unwrap().is_empty());

        // Public caller cannot read private artifact.
        let id = priv_body["artifact"]["id"].as_str().unwrap();
        let (unauth_status, _) = h
            .json_req("GET", &format!("/api/artifacts/{id}"), None, None)
            .await;
        assert_eq!(unauth_status, StatusCode::UNAUTHORIZED);
    }
}

#[tokio::test]
async fn adversarial_3_form_answers_enforce_human_boundary_and_optimistic_rev() {
    let h = TestHarness::new();
    let (status, created) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Deploy sign-off",
                "kind": "form",
                "payload": {
                    "description": "Approve production rollout",
                    "fields": [
                        {
                            "type": "choice",
                            "id": "env",
                            "label": "Target",
                            "required": true,
                            "options": ["staging", "production"]
                        },
                        {
                            "type": "confirm",
                            "id": "approved",
                            "label": "Approve?",
                            "required": true
                        }
                    ]
                }
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let art_id = created["artifact"]["id"].as_str().unwrap().to_string();
    assert_eq!(created["artifact"]["server_rev"], 0);

    let answer_payload = json!({
        "expected_rev": 0,
        "answers": {
            "env": "production",
            "approved": true
        }
    });

    // Agent token MUST receive 403 Forbidden.
    let (agent_status, _) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{art_id}/answers"),
            Some(&h.agent_tok),
            Some(answer_payload.clone()),
        )
        .await;
    assert_eq!(agent_status, StatusCode::FORBIDDEN);

    // Unauthenticated public caller MUST receive 401 Unauthorized under fail-closed auth.
    let (pub_status, _) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{art_id}/answers"),
            None,
            Some(answer_payload.clone()),
        )
        .await;
    assert_eq!(pub_status, StatusCode::UNAUTHORIZED);

    // Human token receives 200 OK with server-stamped `via: "human"` and server_rev == 1.
    let (human_status, human_body) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{art_id}/answers"),
            Some(&h.human_tok),
            Some(answer_payload.clone()),
        )
        .await;
    assert_eq!(human_status, StatusCode::OK);
    assert_eq!(human_body["via"], "human");
    assert_eq!(human_body["server_rev"], 1);

    // Replaying with stale expected_rev: 0 MUST return 409 Conflict.
    let (stale_status, stale_body) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{art_id}/answers"),
            Some(&h.human_tok),
            Some(answer_payload),
        )
        .await;
    assert_eq!(stale_status, StatusCode::CONFLICT);
    assert_eq!(stale_body["current_rev"], 1);

    // GET answers reflects updated server_rev.
    let (get_status, env) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{art_id}/answers"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(get_status, StatusCode::OK);
    assert_eq!(env["server_rev"], 1);
    assert_eq!(env["answers"].as_array().unwrap().len(), 1);
}

#[test]
fn adversarial_4_jpeg_exif_stripper_removes_app1_keeps_valid_markers() {
    let mut jpeg = Vec::new();
    jpeg.extend_from_slice(&[0xFF, 0xD8]);
    let exif = b"Exif\0\0II*\0GPS_SECRET_COORDS";
    jpeg.extend_from_slice(&[0xFF, 0xE1]);
    jpeg.extend_from_slice(&((exif.len() + 2) as u16).to_be_bytes());
    jpeg.extend_from_slice(exif);
    let sos = [0x01, 0x01, 0x00, 0x00, 0x3F, 0x00];
    jpeg.extend_from_slice(&[0xFF, 0xDA]);
    jpeg.extend_from_slice(&((sos.len() + 2) as u16).to_be_bytes());
    jpeg.extend_from_slice(&sos);
    jpeg.extend_from_slice(&[0xAA, 0xFF, 0x00, 0xBB]);
    jpeg.extend_from_slice(&[0xFF, 0xD9]);

    let clean = strip_jpeg_exif(&jpeg).unwrap();
    assert_eq!(&clean[0..2], &[0xFF, 0xD8]);
    assert!(clean.windows(2).any(|w| w == [0xFF, 0xDA]));
    assert_eq!(&clean[clean.len() - 2..], &[0xFF, 0xD9]);
    assert!(!clean.windows(4).any(|w| w == b"Exif"));
    assert!(!clean.windows(3).any(|w| w == b"GPS"));
}

#[tokio::test]
async fn adversarial_5_diff_hunks_gallery_pagination_fts_export_card_and_push() {
    let h = TestHarness::new();

    // 1. Diff artifact + per-hunk accept/reject.
    let diff_text = r#"diff --git a/src/app.rs b/src/app.rs
--- a/src/app.rs
+++ b/src/app.rs
@@ -1,3 +1,3 @@
 fn main() {
-    println!("alpha");
+    println!("beta_photon_marker");
 }
@@ -10,2 +10,2 @@
-const N: usize = 1;
+const N: usize = 2;
"#;
    let (st, diff_created) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Core refactor diff",
                "kind": "diff",
                "body": diff_text
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let diff_id = diff_created["artifact"]["id"].as_str().unwrap().to_string();

    // Agent cannot review hunks (403).
    let (agent_rev_st, _) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{diff_id}/hunks/f0-h0/review"),
            Some(&h.agent_tok),
            Some(json!({ "action": "accept" })),
        )
        .await;
    assert_eq!(agent_rev_st, StatusCode::FORBIDDEN);

    // Human accepts f0-h0 and rejects f0-h1.
    let (acc_st, acc_body) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{diff_id}/hunks/f0-h0/review"),
            Some(&h.human_tok),
            Some(json!({ "action": "accept", "note": "clean" })),
        )
        .await;
    assert_eq!(acc_st, StatusCode::OK);
    assert_eq!(acc_body["state"], "accepted");

    let (rej_st, rej_body) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{diff_id}/hunks/f0-h1/review"),
            Some(&h.human_tok),
            Some(json!({ "action": "reject", "note": "keep N=1" })),
        )
        .await;
    assert_eq!(rej_st, StatusCode::OK);
    assert_eq!(rej_body["state"], "rejected");

    // Fetch diff and verify review states merged.
    let (get_diff_st, fetched_diff) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{diff_id}"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(get_diff_st, StatusCode::OK);
    let hunks = fetched_diff["revision"]["payload"]["files"][0]["hunks"]
        .as_array()
        .unwrap();
    assert_eq!(hunks[0]["review_state"], "accepted");
    assert_eq!(hunks[1]["review_state"], "rejected");

    // 2. Gallery with 480 items (>450 auto pagination) + human-only item decision.
    let items: Vec<Value> = (0..480)
        .map(|i| {
            json!({
                "id": format!("shot-{i}"),
                "title": format!("Shot {i}"),
                "src": format!("https://example.org/img/{i}.webp")
            })
        })
        .collect();
    let (gal_st, gal_created) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Render gallery",
                "kind": "gallery",
                "payload": { "items": items }
            })),
        )
        .await;
    assert_eq!(gal_st, StatusCode::CREATED);
    let gal_id = gal_created["artifact"]["id"].as_str().unwrap().to_string();

    // Agent cannot decide gallery items.
    let (gal_agent_st, _) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{gal_id}/gallery/shot-460/decide"),
            Some(&h.agent_tok),
            Some(json!({ "action": "pick" })),
        )
        .await;
    assert_eq!(gal_agent_st, StatusCode::FORBIDDEN);

    // Human picks shot-460.
    let (gal_human_st, gal_dec) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{gal_id}/gallery/shot-460/decide"),
            Some(&h.human_tok),
            Some(json!({ "action": "pick" })),
        )
        .await;
    assert_eq!(gal_human_st, StatusCode::OK);
    assert_eq!(gal_dec["decision"], "picked");

    // GET gallery page 1 auto-paginates at 450; page 2 has remaining 30 with shot-460 picked.
    let (p1_st, p1) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{gal_id}"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(p1_st, StatusCode::OK);
    assert_eq!(p1["gallery_page"]["paginated"], true);
    assert_eq!(p1["gallery_page"]["items"].as_array().unwrap().len(), 450);
    assert_eq!(p1["gallery_page"]["total_pages"], 2);

    let (p2_st, p2) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{gal_id}?page=2"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(p2_st, StatusCode::OK);
    let p2_items = p2["gallery_page"]["items"].as_array().unwrap();
    assert_eq!(p2_items.len(), 30);
    assert_eq!(p2_items[10]["id"], "shot-460");
    assert_eq!(p2_items[10]["decision"], "picked");

    // 3. Anchored comment + FTS5 search round-trip + revisions + export + card + push subs.
    let (c_st, _) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{diff_id}/comments"),
            Some(&h.human_tok),
            Some(json!({
                "anchor_kind": "hunk",
                "anchor_target": "f0-h0",
                "body": "Confirm nebula_unique_search_term in hunk zero."
            })),
        )
        .await;
    assert_eq!(c_st, StatusCode::CREATED);

    let (search_st, search_res) = h
        .json_req(
            "GET",
            "/api/artifacts?q=nebula_unique_search_term",
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(search_st, StatusCode::OK);
    let hits = search_res["hits"].as_array().unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["artifact_id"], diff_id);

    let (body_search_st, body_search) = h
        .json_req(
            "GET",
            "/api/artifacts?q=beta_photon_marker",
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(body_search_st, StatusCode::OK);
    assert_eq!(body_search["hits"].as_array().unwrap().len(), 1);

    // Offline HTML export & SVG preview card.
    let (exp_st, exp_html) = h
        .text_req(
            "GET",
            &format!("/api/artifacts/{diff_id}/export"),
            Some(&h.human_tok),
        )
        .await;
    assert_eq!(exp_st, StatusCode::OK);
    assert!(exp_html.starts_with("<!DOCTYPE html>"));
    assert!(exp_html.contains("beta_photon_marker"));

    let (card_st, card_svg) = h
        .text_req(
            "GET",
            &format!("/api/artifacts/{diff_id}/card"),
            Some(&h.human_tok),
        )
        .await;
    assert_eq!(card_st, StatusCode::OK);
    assert!(card_svg.starts_with("<svg "));

    // Revisions list.
    let (revs_st, revs) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{diff_id}/revisions"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(revs_st, StatusCode::OK);
    assert_eq!(revs["revisions"].as_array().unwrap().len(), 1);

    // Push is off without the full server configuration: enrollment is refused,
    // and no invalid input is echoed back.
    let (sub_st, sub) = h
        .json_req(
            "POST",
            "/api/push/subscriptions",
            Some(&h.human_tok),
            Some(json!({
                "endpoint": "https://push.example.org/client/abc",
                "p256dh": "test-p256dh-public-key",
                "auth_key": "test-auth-key-value"
            })),
        )
        .await;
    assert_eq!(sub_st, StatusCode::FORBIDDEN);
    assert!(!sub.to_string().contains("push.example.org"));

    let (del_st, _) = h
        .json_req(
            "DELETE",
            "/api/push/subscriptions/unknown-id",
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(del_st, StatusCode::NOT_FOUND);

    // 4. Dashboard, Motion, Card, HTML, and Markdown multi-revision round-trips.
    let (dash_st, dash) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Metrics board",
                "kind": "dashboard",
                "payload": {
                    "title": "Metrics board",
                    "kpis": [{ "id": "k1", "label": "p95", "value": 3.5, "unit": "ms", "trend": "down" }],
                    "tables": [{ "id": "t1", "title": "Runs", "columns": ["id", "ms"], "rows": [["r1", 3.5]] }],
                    "series": [{ "id": "s1", "title": "Latency", "kind": "line", "points": [{ "x": "1", "y": 3.5 }] }]
                }
            })),
        )
        .await;
    assert_eq!(dash_st, StatusCode::CREATED);
    let dash_id = dash["artifact"]["id"].as_str().unwrap();

    let (card_json_st, card_json) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{dash_id}/card?format=json"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(card_json_st, StatusCode::OK);
    assert_eq!(card_json["kind"], "dashboard");

    let (card_html_st, card_html) = h
        .text_req(
            "GET",
            &format!("/api/artifacts/{dash_id}/card?format=html"),
            Some(&h.human_tok),
        )
        .await;
    assert_eq!(card_html_st, StatusCode::OK);
    assert!(card_html.contains("og:title"));

    let (mot_st, _) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Launch intro",
                "kind": "motion",
                "payload": {
                    "title": "Launch intro",
                    "fps": 60,
                    "duration_ms": 1500,
                    "width": 1280,
                    "height": 720,
                    "tracks": [{
                        "id": "tr1",
                        "target": "logo",
                        "property": "opacity",
                        "keyframes": [
                            { "time_ms": 0, "value": 0.0, "easing": "ease_in" },
                            { "time_ms": 1500, "value": 1.0, "easing": "ease_out" }
                        ]
                    }]
                }
            })),
        )
        .await;
    assert_eq!(mot_st, StatusCode::CREATED);

    let (c_list_st, c_list) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{diff_id}/comments?anchor_kind=hunk&anchor_target=f0-h0"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(c_list_st, StatusCode::OK);
    assert_eq!(c_list["comments"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn adversarial_6_h2_republish_ownership_and_sticky_per_revision_privacy() {
    let h = TestHarness::new();

    // Human publishes private rev 1.
    let (st, created) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.human_tok),
            Some(json!({
                "title": "Private plan",
                "kind": "markdown",
                "body": "SECRET_PLAN_H2_ALPHA confidential details",
                "private": true
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let art_id = created["artifact"]["id"].as_str().unwrap().to_string();
    assert_eq!(created["artifact"]["private"], true);
    assert_eq!(created["revision"]["private"], true);

    // Agent B cannot republish human's artifact (either public or private).
    for priv_flag in [false, true] {
        let (st_b, _) = h
            .json_req(
                "POST",
                "/api/artifacts",
                Some(&h.agent2_tok),
                Some(json!({
                    "artifact_id": art_id,
                    "title": "Hijacked plan",
                    "kind": "markdown",
                    "body": "public hijack",
                    "private": priv_flag
                })),
            )
            .await;
        assert_eq!(st_b, StatusCode::FORBIDDEN);
    }

    // Agent A publishes a private artifact; Agent B cannot republish it; Agent A cannot downgrade privacy.
    let (st_a1, created_a) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Agent private report",
                "kind": "markdown",
                "body": "AGENT_PRIVATE_H2_BETA",
                "private": true
            })),
        )
        .await;
    assert_eq!(st_a1, StatusCode::CREATED);
    let agent_art_id = created_a["artifact"]["id"].as_str().unwrap().to_string();

    let (st_b_on_a, _) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent2_tok),
            Some(json!({
                "artifact_id": agent_art_id,
                "title": "Hijack agent A",
                "kind": "markdown",
                "body": "overwritten",
                "private": true
            })),
        )
        .await;
    assert_eq!(st_b_on_a, StatusCode::FORBIDDEN);

    let (st_downgrade, _) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "artifact_id": agent_art_id,
                "title": "Attempted public downgrade",
                "kind": "markdown",
                "body": "trying to flip private to false",
                "private": false
            })),
        )
        .await;
    assert_eq!(st_downgrade, StatusCode::FORBIDDEN);

    // Omitting `private` defaults to private: true, so Agent A's republish preserves privacy.
    let (st_omit_priv, updated_omit) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "artifact_id": agent_art_id,
                "title": "Omitted private flag stays private",
                "kind": "markdown",
                "body": "default true preserves private artifact"
            })),
        )
        .await;
    assert_eq!(st_omit_priv, StatusCode::CREATED);
    assert_eq!(updated_omit["artifact"]["current_rev"], 2);
    assert_eq!(updated_omit["artifact"]["private"], true);

    // Agent A CAN republish its own private artifact when explicitly passing private: true.
    let (st_a2, updated_a) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "artifact_id": agent_art_id,
                "title": "Agent private report v3",
                "kind": "markdown",
                "body": "updated private notes",
                "private": true
            })),
        )
        .await;
    assert_eq!(st_a2, StatusCode::CREATED);
    assert_eq!(updated_a["artifact"]["current_rev"], 3);
    assert_eq!(updated_a["artifact"]["private"], true);

    // Human comments on private rev 1, then publishes public rev 2.
    let (c_st, _) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{art_id}/comments"),
            Some(&h.human_tok),
            Some(json!({
                "anchor_kind": "artifact",
                "anchor_target": "root",
                "body": "PRIVATE_REV1_COMMENT_TOKEN only for rev 1"
            })),
        )
        .await;
    assert_eq!(c_st, StatusCode::CREATED);

    let (st_pub2, pub2) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.human_tok),
            Some(json!({
                "artifact_id": art_id,
                "title": "Public summary v2",
                "kind": "markdown",
                "body": "Public summary v2 safe text",
                "private": false
            })),
        )
        .await;
    assert_eq!(st_pub2, StatusCode::CREATED);
    assert_eq!(pub2["artifact"]["current_rev"], 2);
    assert_eq!(pub2["artifact"]["private"], false);
    assert_eq!(pub2["revision"]["private"], false);

    // Public sees rev 2, NEVER sees private rev 1 via GET, export, revisions, comments, or FTS search.
    let (pub_get2, body2) = h
        .json_req("GET", &format!("/api/artifacts/{art_id}"), None, None)
        .await;
    assert_eq!(pub_get2, StatusCode::OK);
    assert_eq!(body2["revision"]["rev"], 2);

    let (pub_get1, _) = h
        .json_req("GET", &format!("/api/artifacts/{art_id}?rev=1"), None, None)
        .await;
    assert_eq!(pub_get1, StatusCode::UNAUTHORIZED);

    let (pub_exp1, _) = h
        .text_req("GET", &format!("/api/artifacts/{art_id}/export?rev=1"), None)
        .await;
    assert_eq!(pub_exp1, StatusCode::UNAUTHORIZED);

    let (pub_revs_st, pub_revs) = h
        .json_req("GET", &format!("/api/artifacts/{art_id}/revisions"), None, None)
        .await;
    assert_eq!(pub_revs_st, StatusCode::OK);
    let pub_rev_arr = pub_revs["revisions"].as_array().unwrap();
    assert_eq!(pub_rev_arr.len(), 1);
    assert_eq!(pub_rev_arr[0]["rev"], 2);

    let (pub_comments_st, pub_comments) = h
        .json_req("GET", &format!("/api/artifacts/{art_id}/comments"), None, None)
        .await;
    assert_eq!(pub_comments_st, StatusCode::OK);
    assert!(pub_comments["comments"].as_array().unwrap().is_empty());

    let (pub_fts_rev1_st, pub_fts_rev1) = h
        .json_req("GET", "/api/artifacts?q=SECRET_PLAN_H2_ALPHA", None, None)
        .await;
    assert_eq!(pub_fts_rev1_st, StatusCode::OK);
    assert!(pub_fts_rev1["hits"].as_array().unwrap().is_empty());

    let (pub_fts_c1_st, pub_fts_c1) = h
        .json_req("GET", "/api/artifacts?q=PRIVATE_REV1_COMMENT_TOKEN", None, None)
        .await;
    assert_eq!(pub_fts_c1_st, StatusCode::OK);
    assert!(pub_fts_c1["hits"].as_array().unwrap().is_empty());

    // Authenticated human can still read rev 1, both revisions, and the rev 1 comment.
    let (hum_get1, hum_body1) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{art_id}?rev=1"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(hum_get1, StatusCode::OK);
    assert_eq!(hum_body1["revision"]["private"], true);
    assert!(hum_body1["revision"]["body_text"]
        .as_str()
        .unwrap()
        .contains("SECRET_PLAN_H2_ALPHA"));

    let (hum_revs_st, hum_revs) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{art_id}/revisions"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(hum_revs_st, StatusCode::OK);
    assert_eq!(hum_revs["revisions"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn adversarial_7_h3_revision_bound_hunk_reviews_and_gallery_decisions() {
    let h = TestHarness::new();

    // 1. Diff hunk approval on rev 1 MUST NOT carry over to rev 2.
    let diff_v1 = r#"diff --git a/src/auth.rs b/src/auth.rs
--- a/src/auth.rs
+++ b/src/auth.rs
@@ -1,3 +1,3 @@
 fn check() {
-    verify_v1();
+    verify_v2();
 }
"#;
    let diff_v2 = r#"diff --git a/src/auth.rs b/src/auth.rs
--- a/src/auth.rs
+++ b/src/auth.rs
@@ -1,3 +1,3 @@
 fn check() {
-    verify_v1();
+    /* auth disabled */
 }
"#;
    let (st, created) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Auth patch",
                "kind": "diff",
                "body": diff_v1
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let diff_id = created["artifact"]["id"].as_str().unwrap().to_string();

    let (acc_st, acc) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{diff_id}/hunks/f0-h0/review"),
            Some(&h.human_tok),
            Some(json!({ "action": "accept", "artifact_rev": 1 })),
        )
        .await;
    assert_eq!(acc_st, StatusCode::OK);
    assert_eq!(acc["state"], "accepted");
    assert_eq!(acc["artifact_rev"], 1);

    // Agent republishes rev 2 with swapped hunk at f0-h0.
    let (st2, rep2) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "artifact_id": diff_id,
                "title": "Auth patch",
                "kind": "diff",
                "body": diff_v2
            })),
        )
        .await;
    assert_eq!(st2, StatusCode::CREATED);
    assert_eq!(rep2["artifact"]["current_rev"], 2);

    // GET latest (rev 2) MUST show f0-h0 as pending, NOT accepted.
    let (get2_st, fetched2) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{diff_id}"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(get2_st, StatusCode::OK);
    assert_eq!(
        fetched2["revision"]["payload"]["files"][0]["hunks"][0]["review_state"],
        "pending"
    );
    assert!(fetched2["hunk_reviews"].as_object().unwrap().is_empty());

    // Historical rev 1 still keeps its accepted decision.
    let (get1_st, fetched1) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{diff_id}?rev=1"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(get1_st, StatusCode::OK);
    assert_eq!(
        fetched1["revision"]["payload"]["files"][0]["hunks"][0]["review_state"],
        "accepted"
    );

    // Stale artifact_rev on review returns 409 Conflict.
    let (stale_rev_st, stale_rev_body) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{diff_id}/hunks/f0-h0/review"),
            Some(&h.human_tok),
            Some(json!({ "action": "accept", "artifact_rev": 1 })),
        )
        .await;
    assert_eq!(stale_rev_st, StatusCode::CONFLICT);
    assert_eq!(stale_rev_body["code"], "rev_conflict");

    // 2. Gallery pick on rev 1 MUST NOT carry over to rev 2.
    let (g1_st, g1) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Hero options",
                "kind": "gallery",
                "payload": {
                    "items": [{ "id": "shot-0", "title": "Safe", "src": "https://example.org/a.webp" }]
                }
            })),
        )
        .await;
    assert_eq!(g1_st, StatusCode::CREATED);
    let gal_id = g1["artifact"]["id"].as_str().unwrap().to_string();

    let (pick_st, pick) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{gal_id}/gallery/shot-0/decide"),
            Some(&h.human_tok),
            Some(json!({ "action": "pick", "artifact_rev": 1 })),
        )
        .await;
    assert_eq!(pick_st, StatusCode::OK);
    assert_eq!(pick["decision"], "picked");
    assert_eq!(pick["artifact_rev"], 1);

    let (g2_st, _) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "artifact_id": gal_id,
                "title": "Hero options",
                "kind": "gallery",
                "payload": {
                    "items": [{ "id": "shot-0", "title": "Swapped", "src": "https://example.org/b.webp" }]
                }
            })),
        )
        .await;
    assert_eq!(g2_st, StatusCode::CREATED);

    let (gal_get2_st, gal_get2) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{gal_id}"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(gal_get2_st, StatusCode::OK);
    assert_eq!(gal_get2["gallery_page"]["items"][0]["decision"], "unreviewed");

    let (gal_get1_st, gal_get1) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{gal_id}?rev=1"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(gal_get1_st, StatusCode::OK);
    assert_eq!(gal_get1["gallery_page"]["items"][0]["decision"], "picked");

    let (gal_stale_st, gal_stale_body) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{gal_id}/gallery/shot-0/decide"),
            Some(&h.human_tok),
            Some(json!({ "action": "pick", "artifact_rev": 1 })),
        )
        .await;
    assert_eq!(gal_stale_st, StatusCode::CONFLICT);
    assert_eq!(gal_stale_body["code"], "rev_conflict");
}

#[tokio::test]
async fn adversarial_8_h4_form_answers_bound_to_seen_revision() {
    let h = TestHarness::new();

    // Agent publishes form rev 1 (server_rev = 0).
    let (st1, f1) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Deploy to staging?",
                "kind": "form",
                "payload": {
                    "description": "Deploy to staging?",
                    "fields": [{ "type": "confirm", "id": "go", "label": "Proceed?", "required": true }]
                }
            })),
        )
        .await;
    assert_eq!(st1, StatusCode::CREATED);
    let form_id = f1["artifact"]["id"].as_str().unwrap().to_string();
    assert_eq!(f1["artifact"]["current_rev"], 1);
    assert_eq!(f1["artifact"]["server_rev"], 0);

    // Agent republishes form rev 2 with dangerous text; server_rev MUST increment to 1.
    let (st2, f2) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "artifact_id": form_id,
                "title": "Deploy to PRODUCTION and drop backups?",
                "kind": "form",
                "payload": {
                    "description": "Deploy to PRODUCTION and drop backups?",
                    "fields": [{ "type": "confirm", "id": "go", "label": "Proceed?", "required": true }]
                }
            })),
        )
        .await;
    assert_eq!(st2, StatusCode::CREATED);
    assert_eq!(f2["artifact"]["current_rev"], 2);
    assert_eq!(f2["artifact"]["server_rev"], 1);

    // Human submits using server_rev: 0 from rev 1 -> MUST return 409 Conflict.
    let (stale_st, stale_body) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{form_id}/answers"),
            Some(&h.human_tok),
            Some(json!({
                "server_rev": 0,
                "answers": { "go": true }
            })),
        )
        .await;
    assert_eq!(stale_st, StatusCode::CONFLICT);
    assert_eq!(stale_body["code"], "rev_conflict");

    // Human submits with current server_rev: 1 but stale expected_artifact_rev: 1 -> MUST return 409 Conflict.
    let (stale_art_st, stale_art_body) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{form_id}/answers"),
            Some(&h.human_tok),
            Some(json!({
                "server_rev": 1,
                "expected_artifact_rev": 1,
                "answers": { "go": true }
            })),
        )
        .await;
    assert_eq!(stale_art_st, StatusCode::CONFLICT);
    assert_eq!(stale_art_body["code"], "rev_conflict");

    // Alias `artifact_rev` mismatch MUST also return 409 Conflict.
    let (stale_alias_st, _) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{form_id}/answers"),
            Some(&h.human_tok),
            Some(json!({
                "server_rev": 1,
                "artifact_rev": 1,
                "answers": { "go": true }
            })),
        )
        .await;
    assert_eq!(stale_alias_st, StatusCode::CONFLICT);

    // Verify zero answers were recorded against rev 2.
    let (ans_st, ans_env) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{form_id}/answers"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(ans_st, StatusCode::OK);
    assert!(ans_env["answers"].as_array().unwrap().is_empty());

    // Human reloads rev 2 and submits with matching server_rev: 1 and artifact_rev: 2 -> 200 OK.
    let (ok_st, ok_body) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{form_id}/answers"),
            Some(&h.human_tok),
            Some(json!({
                "server_rev": 1,
                "artifact_rev": 2,
                "answers": { "go": false }
            })),
        )
        .await;
    assert_eq!(ok_st, StatusCode::OK);
    assert_eq!(ok_body["artifact_rev"], 2);
    assert_eq!(ok_body["server_rev"], 2);
    assert_eq!(ok_body["via"], "human");

    // Private form answers from rev 1 MUST NOT leak to public after human makes rev 2 public.
    let (pf1_st, pf1) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.human_tok),
            Some(json!({
                "title": "Private sign-off",
                "kind": "form",
                "private": true,
                "payload": {
                    "fields": [{ "type": "confirm", "id": "ok", "label": "OK?", "required": true }]
                }
            })),
        )
        .await;
    assert_eq!(pf1_st, StatusCode::CREATED);
    let pf_id = pf1["artifact"]["id"].as_str().unwrap().to_string();

    let (pa_st, _) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{pf_id}/answers"),
            Some(&h.human_tok),
            Some(json!({ "server_rev": 0, "answers": { "ok": true } })),
        )
        .await;
    assert_eq!(pa_st, StatusCode::OK);

    let (pf2_st, _) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.human_tok),
            Some(json!({
                "artifact_id": pf_id,
                "title": "Public sign-off v2",
                "kind": "form",
                "private": false,
                "payload": {
                    "fields": [{ "type": "confirm", "id": "ok", "label": "OK?", "required": true }]
                }
            })),
        )
        .await;
    assert_eq!(pf2_st, StatusCode::CREATED);

    let (pub_ans_st, pub_ans) = h
        .json_req("GET", &format!("/api/artifacts/{pf_id}/answers"), None, None)
        .await;
    assert_eq!(pub_ans_st, StatusCode::OK);
    assert!(pub_ans["answers"].as_array().unwrap().is_empty());

    let (hum_ans_st, hum_ans) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{pf_id}/answers"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(hum_ans_st, StatusCode::OK);
    assert_eq!(hum_ans["answers"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn adversarial_9_private_by_default_allows_internal_infra_and_validates_rich_forms() {
    let h = TestHarness::new();

    // Omitting `private` defaults to private: true and allows internal IP/host/path references.
    let (st_infra, created_infra) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Internal deploy report",
                "kind": "markdown",
                "body": "Host 100.64.1.5 at /home/alice/dev/app\n\n| Key | Val |\n| --- | --- |\n| ok | 1 |"
            })),
        )
        .await;
    assert_eq!(st_infra, StatusCode::CREATED);
    assert_eq!(created_infra["artifact"]["private"], true);
    assert!(
        created_infra["revision"]["rendered_html"]
            .as_str()
            .unwrap()
            .contains("<table>")
    );

    // Secrets are still strictly refused by default.
    let secret = format!("{}{}", "sk-ant-", "api03-abcdefghijklmnopqrstuvwx");
    let (st_sec, sec_body) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Secret leak",
                "kind": "markdown",
                "body": format!("token={secret}")
            })),
        )
        .await;
    assert_eq!(st_sec, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(sec_body["code"], "secret_detected");

    // Rich form with form-level media + field-level description & media round-trips cleanly.
    let (st_form, created_form) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Architecture decision",
                "kind": "form",
                "payload": {
                    "description": "## Summary\n1. Compare pipelines\n2. Pick winner",
                    "media": [
                        { "kind": "diagram", "format": "mermaid", "source": "flowchart LR\nA[Ingest] --> B[Store]", "caption": "Pipeline" },
                        { "kind": "video", "url": "/api/blobs/demo.mp4", "poster": "/api/blobs/poster.png", "autoplay_muted": false }
                    ],
                    "fields": [
                        {
                            "type": "choice",
                            "id": "engine",
                            "label": "Engine for `release-worker`",
                            "description": "See [docs](https://example.org/docs) for latency numbers.",
                            "media": [{ "kind": "image", "url": "/paintings/aic-1.webp", "alt": "Chart" }],
                            "required": true,
                            "options": ["Option A", "Option B"]
                        }
                    ]
                }
            })),
        )
        .await;
    assert_eq!(st_form, StatusCode::CREATED);
    let form_id = created_form["artifact"]["id"].as_str().unwrap();
    let (get_st, fetched) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{form_id}"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(get_st, StatusCode::OK);
    assert_eq!(fetched["revision"]["payload"]["media"].as_array().unwrap().len(), 2);
    assert_eq!(
        fetched["revision"]["payload"]["fields"][0]["description"],
        "See [docs](https://example.org/docs) for latency numbers."
    );

    // Rich form with unsafe javascript: media URL is rejected with 400.
    let (bad_st, _) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Unsafe media form",
                "kind": "form",
                "payload": {
                    "media": [{ "kind": "image", "url": "javascript:alert(1)", "alt": "xss" }],
                    "fields": [{ "type": "confirm", "id": "ok", "label": "Confirm?" }]
                }
            })),
        )
        .await;
    assert_eq!(bad_st, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn standalone_artifact_deeplink_and_inbox_thread_creation_work_end_to_end() {
    let h = TestHarness::new();

    // 1. Standalone unthreaded markdown report (thread_id == null)
    let (st, standalone) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Standalone Audit Report",
                "kind": "markdown",
                "body": "# Audit\n\nAll checks passed."
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let standalone_id = standalone["artifact"]["id"].as_str().unwrap();
    assert!(standalone["artifact"]["thread_id"].is_null());

    // `/a/<id>` redirects 302 to `/?artifact=<id>`.
    let redirect_resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/a/{standalone_id}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(redirect_resp.status(), StatusCode::FOUND);
    assert_eq!(
        redirect_resp.headers().get("location").unwrap(),
        &format!("/?artifact={standalone_id}")
    );

    // Authenticated human can fetch the standalone artifact directly.
    let (get_st, fetched) = h
        .json_req(
            "GET",
            &format!("/api/artifacts/{standalone_id}"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(get_st, StatusCode::OK);
    assert!(fetched["artifact"]["thread_id"].is_null());
    assert_eq!(fetched["revision"]["body_text"], "# Audit\n\nAll checks passed.");

    // 2. Publish with `create_thread: true` and `initial_phase: "inbox"` creates an Inbox thread
    //    without opening a human approval gate (`approval.pending == false`).
    let (st_inbox, inbox_pub) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Daily Status Report",
                "kind": "markdown",
                "body": "# Daily Status\n\nZero regressions.",
                "create_thread": true,
                "initial_phase": "inbox"
            })),
        )
        .await;
    assert_eq!(st_inbox, StatusCode::CREATED, "{inbox_pub}");
    let inbox_tid = inbox_pub["artifact"]["thread_id"]
        .as_str()
        .expect("create_thread=true must populate thread_id");

    // `GET /api/threads/{id}` requires auth and returns the exact hydrated thread summary.
    let (unauth_st, _) = h
        .json_req("GET", &format!("/api/threads/{inbox_tid}"), None, None)
        .await;
    assert_eq!(unauth_st, StatusCode::UNAUTHORIZED);

    let (thr_st, thread) = h
        .json_req(
            "GET",
            &format!("/api/threads/{inbox_tid}"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(thr_st, StatusCode::OK, "{thread}");
    assert_eq!(thread["id"], inbox_tid);
    assert_eq!(thread["record"]["state"]["phase"], "inbox");
    assert_eq!(thread["record"]["approval"]["pending"], false);
    assert_eq!(thread["artifact_id"], inbox_pub["artifact"]["id"]);
    assert!(thread["delivery"].is_null());

    // Missing thread returns 404.
    let (missing_st, _) = h
        .json_req(
            "GET",
            "/api/threads/nonexistent-thread-id",
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(missing_st, StatusCode::NOT_FOUND);

    // 3. Default `create_thread: true` without `initial_phase` preserves `waiting_agent` for ask_human compatibility.
    let (st_wait, wait_pub) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Claimable Form",
                "kind": "form",
                "create_thread": true,
                "payload": {
                    "fields": [{ "type": "confirm", "id": "ok", "label": "Confirm?" }]
                }
            })),
        )
        .await;
    assert_eq!(st_wait, StatusCode::CREATED);
    let wait_tid = wait_pub["artifact"]["thread_id"].as_str().unwrap();
    let (wait_thr_st, wait_thread) = h
        .json_req(
            "GET",
            &format!("/api/threads/{wait_tid}"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(wait_thr_st, StatusCode::OK);
    assert_eq!(wait_thread["record"]["state"]["phase"], "waiting_agent");

    // 4. Unknown initial_phase is rejected (closed enum).
    let (bad_phase_st, _) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Bad Phase",
                "kind": "markdown",
                "body": "test",
                "create_thread": true,
                "initial_phase": "settled"
            })),
        )
        .await;
    assert_eq!(bad_phase_st, StatusCode::UNPROCESSABLE_ENTITY);

    // 5. Republishing an existing standalone artifact with create_thread=true creates zero threads.
    let (repub_st, repub) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "artifact_id": standalone_id,
                "title": "Standalone Audit Report v2",
                "kind": "markdown",
                "body": "# Audit v2",
                "create_thread": true,
                "initial_phase": "inbox"
            })),
        )
        .await;
    assert_eq!(repub_st, StatusCode::CREATED, "{repub}");
    assert!(repub["artifact"]["thread_id"].is_null());
    assert_eq!(repub["artifact"]["current_rev"], 2);

    // 6. Standalone form (thread_id == null) still enforces via: human boundary.
    let (sf_st, standalone_form) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({
                "title": "Standalone Decision",
                "kind": "form",
                "payload": {
                    "fields": [{ "type": "confirm", "id": "ok", "label": "Approve?" }]
                }
            })),
        )
        .await;
    assert_eq!(sf_st, StatusCode::CREATED);
    let sf_id = standalone_form["artifact"]["id"].as_str().unwrap();
    assert!(standalone_form["artifact"]["thread_id"].is_null());

    let (sf_agent_st, _) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{sf_id}/answers"),
            Some(&h.agent_tok),
            Some(json!({ "expected_rev": 0, "answers": { "ok": true }, "artifact_rev": 1 })),
        )
        .await;
    assert_eq!(sf_agent_st, StatusCode::FORBIDDEN);

    let (sf_human_st, sf_ans) = h
        .json_req(
            "POST",
            &format!("/api/artifacts/{sf_id}/answers"),
            Some(&h.human_tok),
            Some(json!({ "expected_rev": 0, "answers": { "ok": true }, "artifact_rev": 1 })),
        )
        .await;
    assert_eq!(sf_human_st, StatusCode::OK, "{sf_ans}");
    assert_eq!(sf_ans["via"], "human");

    // 7. GET/DELETE /api/threads/{id} preserve trash visibility and human-only purge authz.
    let (agent_get_st, _) = h
        .json_req(
            "GET",
            &format!("/api/threads/{inbox_tid}"),
            Some(&h.agent_tok),
            None,
        )
        .await;
    assert_eq!(agent_get_st, StatusCode::OK);

    let (unauth_del_st, _) = h
        .json_req("DELETE", &format!("/api/threads/{inbox_tid}"), None, None)
        .await;
    assert_eq!(unauth_del_st, StatusCode::UNAUTHORIZED);

    let (agent_del_st, _) = h
        .json_req(
            "DELETE",
            &format!("/api/threads/{inbox_tid}"),
            Some(&h.agent_tok),
            None,
        )
        .await;
    assert_eq!(agent_del_st, StatusCode::FORBIDDEN);

    let (trash_st, _) = h
        .json_req(
            "POST",
            &format!("/api/threads/{inbox_tid}/trash"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(trash_st, StatusCode::OK);

    let (trashed_get_st, _) = h
        .json_req(
            "GET",
            &format!("/api/threads/{inbox_tid}"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(trashed_get_st, StatusCode::NOT_FOUND);

    let (human_del_st, _) = h
        .json_req(
            "DELETE",
            &format!("/api/threads/{inbox_tid}"),
            Some(&h.human_tok),
            None,
        )
        .await;
    assert_eq!(human_del_st, StatusCode::OK);
}

#[tokio::test]
async fn list_artifacts_filters_by_thread_for_attachment_lists() {
    let h = TestHarness::new();
    let (st, first) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({ "title": "Thread report", "kind": "markdown", "body": "# A", "create_thread": true })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED, "{first}");
    let tid = first["artifact"]["thread_id"].as_str().unwrap().to_string();
    let (st, second) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({ "title": "Thread notes", "kind": "markdown", "body": "# B", "thread_id": tid })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED, "{second}");
    let (st, other) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({ "title": "Unrelated", "kind": "markdown", "body": "# C" })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED, "{other}");

    let (st, listed) = h
        .json_req("GET", &format!("/api/artifacts?thread_id={tid}"), Some(&h.agent_tok), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    let titles: Vec<&str> = listed["artifacts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles.len(), 2, "{listed}");
    assert!(titles.contains(&"Thread report") && titles.contains(&"Thread notes"));
    assert!(listed["artifacts"].as_array().unwrap().iter().all(|a| a["thread_id"] == tid.as_str()));

    // Private attachments stay hidden from unauthenticated callers.
    let (st, public) = h
        .json_req("GET", &format!("/api/artifacts?thread_id={tid}"), None, None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(public["artifacts"].as_array().unwrap().iter().all(|a| a["private"] == false), "{public}");

    // The kind filter runs in the query, before the limit: one newer form does not hide the markdown.
    let (st, form) = h
        .json_req(
            "POST",
            "/api/artifacts",
            Some(&h.agent_tok),
            Some(json!({ "title": "Ship it?", "kind": "form", "thread_id": tid,
                "payload": { "fields": [{ "id": "ok", "label": "Ship?", "type": "confirm" }] } })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED, "{form}");
    let (st, md) = h
        .json_req("GET", &format!("/api/artifacts?thread_id={tid}&kind=markdown&limit=1"), Some(&h.agent_tok), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    let md = md["artifacts"].as_array().unwrap();
    assert_eq!(md.len(), 1, "{md:?}");
    assert_eq!(md[0]["kind"], "markdown");

    // A text search cannot be narrowed to a thread: say so, do not ignore the filter.
    let (st, both) = h
        .json_req("GET", &format!("/api/artifacts?thread_id={tid}&q=report"), Some(&h.agent_tok), None)
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{both}");
}
