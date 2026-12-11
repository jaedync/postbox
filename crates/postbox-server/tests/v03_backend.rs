//! Integration and security regression tests for v0.3 backend deliverables:
//! - Safe Trash & 30-day restore (threads + artifacts) with live SSE `thread_updated` events
//! - Security fail-closed checks (401 unauth, 403 agent/read/keep on human-only endpoints)
//! - Artifact revision history completeness (`current_rev`, `rev ASC`, fields, privacy boundary)
//! - Human-only `GET /api/auth/devices` (never exposing `device_code`)
//! - Human-only `GET /api/admin/status`
//! - Human-only Web Push enrollment

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use postbox_core::{Config, Principal};
use postbox_server::{router, AppState, ServerMode};
use postbox_store::{Store, DEFAULT_TRASH_TTL_SECS};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tower::ServiceExt;

struct Harness {
    app: axum::Router,
    state: Arc<AppState>,
    human: String,
    agent: String,
    read: String,
    keep: String,
}

impl Harness {
    fn new(mode: ServerMode, paintings_dir: Option<std::path::PathBuf>) -> Self {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let human = store
            .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
            .unwrap();
        let agent = store
            .issue_token(&Principal::Agent { id: "worker-1".into() }, "pi", 1)
            .unwrap();
        let (_, read) = store
            .issue_scoped_token("read", "reader-1", "viewer", 1)
            .unwrap();
        let (_, keep) = store
            .issue_scoped_token("keep", "keeper-1", "keeper", 1)
            .unwrap();
        let state = AppState::new_with_config(store, mode, paintings_dir);
        let app = router(Arc::clone(&state));
        Self {
            app,
            state,
            human,
            agent,
            read,
            keep,
        }
    }

    async fn req(
        &self,
        method: &str,
        uri: &str,
        tok: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut b = Request::builder().method(method).uri(uri);
        if let Some(t) = tok {
            b = b.header("authorization", format!("Bearer {t}"));
        }
        let req = match body {
            Some(v) => b
                .header("content-type", "application/json")
                .body(Body::from(v.to_string()))
                .unwrap(),
            None => b.body(Body::empty()).unwrap(),
        };
        let resp = self.app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
            .await
            .unwrap();
        let parsed = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()));
        (status, parsed)
    }
}

async fn wait_for_sse_thread_updated(
    reader: &mut BufReader<TcpStream>,
    expected_thread_id: &str,
    expected_phase: &str,
) {
    let res = tokio::time::timeout(Duration::from_secs(2), async {
        let mut last_event = String::new();
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).await.unwrap();
            assert!(n > 0, "SSE stream closed unexpectedly");
            let trimmed = line.trim();
            if let Some(ev) = trimmed.strip_prefix("event:") {
                last_event = ev.trim().to_string();
            } else if let Some(data) = trimmed.strip_prefix("data:")
                && last_event == "thread_updated"
            {
                let v: Value = serde_json::from_str(data.trim()).unwrap();
                if v["thread_id"].as_str() == Some(expected_thread_id)
                    && v["phase"].as_str() == Some(expected_phase)
                {
                    return;
                }
            }
        }
    })
    .await;
    assert!(
        res.is_ok(),
        "timed out waiting for SSE `thread_updated` (thread={expected_thread_id}, phase={expected_phase})"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn trash_lifecycle_threads_and_artifacts_with_sse_and_search_exclusion() {
    let h = Harness::new(ServerMode::Local, None);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv_app = router(Arc::clone(&h.state));
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, srv_app).await;
    });

    // Connect a live SSE client to verify `thread_updated` events on trash/restore/purge.
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let raw_req = format!(
        "GET /api/events HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {}\r\nAccept: text/event-stream\r\n\r\n",
        h.human
    );
    stream.write_all(raw_req.as_bytes()).await.unwrap();
    let mut reader = BufReader::new(stream);
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        if line == "\r\n" {
            break;
        }
    }

    // Create two threads and one artifact.
    let (st, t1) = h
        .req(
            "POST",
            "/api/threads",
            Some(&h.human),
            Some(json!({ "slug": "t1", "title": "SearchableTrashThread" })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let t1_id = t1["id"].as_str().unwrap().to_string();

    let (st, t2) = h
        .req(
            "POST",
            "/api/threads",
            Some(&h.human),
            Some(json!({ "slug": "t2", "title": "SecondThread" })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let t2_id = t2["id"].as_str().unwrap().to_string();

    let (st, a1) = h
        .req(
            "POST",
            "/api/artifacts",
            Some(&h.human),
            Some(json!({
                "title": "ArtifactToTrash",
                "kind": "markdown",
                "body": "uniqueartifacttrashphrase content",
                "thread_id": t1_id
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let a1_id = a1["artifact"]["id"].as_str().unwrap().to_string();

    // Trash thread t1 -> 30-day TTL + live SSE `thread_updated`.
    let (st, trashed_t) = h
        .req("POST", &format!("/api/threads/{t1_id}/trash"), Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK, "trash thread failed: {trashed_t}");
    assert_eq!(trashed_t["ok"], true);
    assert_eq!(trashed_t["id"], t1_id);
    let t_at = trashed_t["trashed_at"].as_u64().unwrap();
    let p_at = trashed_t["purge_at"].as_u64().unwrap();
    assert_eq!(p_at - t_at, DEFAULT_TRASH_TTL_SECS);
    wait_for_sse_thread_updated(&mut reader, &t1_id, "trashed").await;

    // Active thread list & search MUST exclude t1.
    let (st, active_threads) = h.req("GET", "/api/threads", Some(&h.human), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(active_threads.as_array().unwrap().len(), 1);
    assert_eq!(active_threads[0]["id"], t2_id);

    let (st, hits) = h
        .req("GET", "/api/search?q=SearchableTrashThread", Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(hits.as_array().unwrap().is_empty());

    // Trash artifact a1 -> excluded from active list & search.
    let (st, trashed_a) = h
        .req("POST", &format!("/api/artifacts/{a1_id}/trash"), Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK, "trash artifact failed: {trashed_a}");
    assert_eq!(trashed_a["ok"], true);
    assert_eq!(
        trashed_a["purge_at"].as_u64().unwrap() - trashed_a["trashed_at"].as_u64().unwrap(),
        DEFAULT_TRASH_TTL_SECS
    );

    let (st, list_a) = h.req("GET", "/api/artifacts", Some(&h.human), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(list_a["artifacts"].as_array().unwrap().is_empty());

    let (st, search_a) = h
        .req("GET", "/api/artifacts?q=uniqueartifacttrashphrase", Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(search_a["hits"].as_array().unwrap().is_empty());

    // GET /api/trash lists both with trashed_at, purge_at, trashed_by.
    let (st, trash_list) = h.req("GET", "/api/trash", Some(&h.human), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(trash_list["threads"].as_array().unwrap().len(), 1);
    assert_eq!(trash_list["threads"][0]["id"], t1_id);
    assert_eq!(trash_list["threads"][0]["trashed_by"], "owner");
    assert!(trash_list["threads"][0]["trashed_at"].as_u64().is_some());
    assert!(trash_list["threads"][0]["purge_at"].as_u64().is_some());
    assert_eq!(trash_list["artifacts"].as_array().unwrap().len(), 1);
    assert_eq!(trash_list["artifacts"][0]["id"], a1_id);
    assert_eq!(trash_list["artifacts"][0]["trashed_by"], "owner");

    // Restore t1 and a1 -> SSE event fires and items return to active queries.
    let (st, restored_t) = h
        .req("POST", &format!("/api/threads/{t1_id}/restore"), Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(restored_t["ok"], true);
    assert_eq!(restored_t["id"], t1_id);
    wait_for_sse_thread_updated(&mut reader, &t1_id, "waiting_agent").await;

    let (st, restored_a) = h
        .req("POST", &format!("/api/artifacts/{a1_id}/restore"), Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(restored_a["ok"], true);
    assert_eq!(restored_a["id"], a1_id);

    let (st, active_threads) = h.req("GET", "/api/threads", Some(&h.human), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(active_threads.as_array().unwrap().len(), 2);

    // DELETE active thread WITHOUT ?now=1 MUST be rejected (409 Conflict).
    let (st, _) = h
        .req("DELETE", &format!("/api/threads/{t1_id}"), Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // DELETE active thread WITH ?now=1 permanently purges and emits SSE `thread_updated`.
    let (st, purged_t1) = h
        .req("DELETE", &format!("/api/threads/{t1_id}?now=1"), Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(purged_t1, json!({ "ok": true, "id": t1_id, "purged": true }));
    wait_for_sse_thread_updated(&mut reader, &t1_id, "purged").await;

    // Trash t2, then DELETE without ?now=1 succeeds because it is already trashed.
    let (st, _) = h
        .req("POST", &format!("/api/threads/{t2_id}/trash"), Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    let (st, purged_t2) = h
        .req("DELETE", &format!("/api/threads/{t2_id}"), Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(purged_t2, json!({ "ok": true, "id": t2_id, "purged": true }));

    // DELETE active artifact requires ?now=1 (matches DELETE /api/threads/{id} safe trash guard).
    let (st, _) = h
        .req("DELETE", &format!("/api/artifacts/{a1_id}"), Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, purged_a1) = h
        .req("DELETE", &format!("/api/artifacts/{a1_id}?now=1"), Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(purged_a1, json!({ "ok": true, "id": a1_id, "purged": true }));

    let (st, list_a) = h.req("GET", "/api/artifacts", Some(&h.human), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(list_a["artifacts"].as_array().unwrap().is_empty());

    srv.abort();
}

#[tokio::test]
async fn security_regressions_for_trash_devices_admin_and_vapid() {
    let h = Harness::new(ServerMode::Hub, None);

    // Seed one thread and one artifact so non-404 permission checks hit real rows.
    let (_, t) = h
        .req(
            "POST",
            "/api/threads",
            Some(&h.human),
            Some(json!({ "slug": "sec", "title": "Security target" })),
        )
        .await;
    let tid = t["id"].as_str().unwrap().to_string();

    let (_, a) = h
        .req(
            "POST",
            "/api/artifacts",
            Some(&h.human),
            Some(json!({ "title": "Sec art", "kind": "markdown", "body": "hello" })),
        )
        .await;
    let aid = a["artifact"]["id"].as_str().unwrap().to_string();

    let human_only_routes = [
        ("GET", "/api/trash".to_string()),
        ("POST", format!("/api/threads/{tid}/trash")),
        ("POST", format!("/api/threads/{tid}/restore")),
        ("DELETE", format!("/api/threads/{tid}?now=1")),
        ("POST", format!("/api/artifacts/{aid}/trash")),
        ("POST", format!("/api/artifacts/{aid}/restore")),
        ("DELETE", format!("/api/artifacts/{aid}")),
        ("GET", "/api/auth/devices".to_string()),
        ("GET", "/api/admin/status".to_string()),
        ("GET", "/api/push/vapid-public-key".to_string()),
        ("DELETE", "/api/push/subscriptions/unknown".to_string()),
    ];

    // 1. Unauthenticated callers get 401 Unauthorized on every route.
    for (method, uri) in &human_only_routes {
        let (st, body) = h.req(method, uri, None, None).await;
        assert_eq!(
            st,
            StatusCode::UNAUTHORIZED,
            "{method} {uri} unauth must be 401, got {st}: {body}"
        );
    }
    let sub = json!({"endpoint":"https://example.org/path", "p256dh":"invalid", "auth_key":"invalid"});
    let (st, _) = h.req("POST", "/api/push/subscriptions", None, Some(sub.clone())).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // 2. Agent, read, and keep tokens MUST get 403 Forbidden on every human-only route.
    for (label, tok) in [
        ("agent", &h.agent),
        ("read", &h.read),
        ("keep", &h.keep),
    ] {
        for (method, uri) in &human_only_routes {
            let (st, body) = h.req(method, uri, Some(tok), None).await;
            assert_eq!(
                st,
                StatusCode::FORBIDDEN,
                "{label} token on {method} {uri} must get 403, got {st}: {body}"
            );
        }
        let (st, _) = h
            .req("POST", "/api/push/subscriptions", Some(tok), Some(sub.clone()))
            .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn artifact_revisions_completeness_and_privacy_boundary() {
    let h = Harness::new(ServerMode::Local, None);

    // Publish rev 1 (public).
    let (st, r1) = h
        .req(
            "POST",
            "/api/artifacts",
            Some(&h.human),
            Some(json!({
                "title": "Design Doc v1",
                "kind": "markdown",
                "body": "Initial public draft",
                "private": false
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let aid = r1["artifact"]["id"].as_str().unwrap().to_string();

    // Republish rev 2 (private).
    let (st, _) = h
        .req(
            "POST",
            "/api/artifacts",
            Some(&h.human),
            Some(json!({
                "artifact_id": aid,
                "title": "Design Doc v2",
                "kind": "markdown",
                "body": "Internal private revision",
                "private": true
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);

    // Republish rev 3 (public again).
    let (st, _) = h
        .req(
            "POST",
            "/api/artifacts",
            Some(&h.human),
            Some(json!({
                "artifact_id": aid,
                "title": "Design Doc v3",
                "kind": "markdown",
                "body": "Final public release",
                "private": false
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);

    // Authenticated caller sees all 3 revisions ordered rev ASC with current_rev=3 and full fields.
    let (st, auth_revs) = h
        .req("GET", &format!("/api/artifacts/{aid}/revisions"), Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(auth_revs["artifact_id"], aid);
    assert_eq!(auth_revs["current_rev"], 3);
    let revs = auth_revs["revisions"].as_array().unwrap();
    assert_eq!(revs.len(), 3);
    for (idx, rev) in revs.iter().enumerate() {
        assert_eq!(rev["rev"], (idx + 1) as u64);
        assert!(rev["created_at"].as_u64().is_some());
        assert_eq!(rev["author"], "owner");
        assert_eq!(rev["via"], "human");
        assert!(rev["body_text"].as_str().is_some());
        assert!(rev.get("payload").is_some());
    }
    assert_eq!(revs[0]["body_text"], "Initial public draft");
    assert_eq!(revs[1]["body_text"], "Internal private revision");
    assert_eq!(revs[2]["body_text"], "Final public release");

    // Unauthenticated public caller sees only public revisions [1, 3] (rev 2 filtered out).
    let (st, pub_revs) = h
        .req("GET", &format!("/api/artifacts/{aid}/revisions"), None, None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(pub_revs["current_rev"], 3);
    let pub_list = pub_revs["revisions"].as_array().unwrap();
    assert_eq!(pub_list.len(), 2);
    assert_eq!(pub_list[0]["rev"], 1);
    assert_eq!(pub_list[1]["rev"], 3);

    // Fully private artifact rejects unauthenticated callers on /revisions with 403.
    let (st, priv_art) = h
        .req(
            "POST",
            "/api/artifacts",
            Some(&h.human),
            Some(json!({
                "title": "Secret Plan",
                "kind": "markdown",
                "body": "Private only",
                "private": true
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let priv_id = priv_art["artifact"]["id"].as_str().unwrap().to_string();

    let (st, _) = h
        .req("GET", &format!("/api/artifacts/{priv_id}/revisions"), None, None)
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn admin_status_and_devices_listing_endpoints() {
    let dir = tempfile::tempdir().unwrap();
    let paintings = dir.path().join("paintings");
    std::fs::create_dir_all(&paintings).unwrap();
    std::fs::write(paintings.join("aic-113100.webp"), b"webp1").unwrap();
    std::fs::write(paintings.join("cma-101501.webp"), b"webp2").unwrap();
    std::fs::write(paintings.join("not-a-painting.txt"), b"ignore").unwrap();

    let h = Harness::new(ServerMode::Hub, Some(paintings));

    // Start two device-code login sessions; deny one, keep one pending.
    let (st, d1) = h
        .req(
            "POST",
            "/api/auth/device/start",
            None,
            Some(json!({ "scope": "agent", "label": "laptop-cli" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let d1_user_code = d1["user_code"].as_str().unwrap().to_string();
    let d1_device_code = d1["device_code"].as_str().unwrap().to_string();

    let (st, d2) = h
        .req(
            "POST",
            "/api/auth/device/start",
            None,
            Some(json!({ "scope": "read", "label": "denied-tablet" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let d2_user_code = d2["user_code"].as_str().unwrap().to_string();

    let (st, _) = h
        .req(
            "POST",
            "/api/auth/device/deny",
            Some(&h.human),
            Some(json!({ "user_code": d2_user_code })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // GET /api/auth/devices lists only pending unexpired request and NEVER exposes device_code.
    let (st, devices_resp) = h
        .req("GET", "/api/auth/devices", Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    let devices_str = devices_resp.to_string();
    assert!(
        !devices_str.contains(&d1_device_code),
        "device_code MUST NEVER appear in /api/auth/devices response"
    );
    let devices = devices_resp["devices"].as_array().unwrap();
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0]["user_code"], d1_user_code);
    assert_eq!(devices[0]["label"], "laptop-cli");
    assert_eq!(devices[0]["scope"], "agent");
    assert!(devices[0]["principal_id"].as_str().is_some());
    assert!(devices[0]["created_at"].as_u64().is_some());
    assert!(devices[0]["expires_at"].as_u64().is_some());
    assert!(devices[0].get("device_code").is_none());

    // Create 2 threads (trash 1) and 2 artifacts (trash 1) -> verify /api/admin/status.
    let (_, t1) = h
        .req(
            "POST",
            "/api/threads",
            Some(&h.human),
            Some(json!({ "slug": "s1", "title": "Active thread" })),
        )
        .await;
    let (_, t2) = h
        .req(
            "POST",
            "/api/threads",
            Some(&h.human),
            Some(json!({ "slug": "s2", "title": "Trashed thread" })),
        )
        .await;
    let _ = h
        .req(
            "POST",
            &format!("/api/threads/{}/trash", t2["id"].as_str().unwrap()),
            Some(&h.human),
            None,
        )
        .await;
    let _ = t1;

    let (_, a1) = h
        .req(
            "POST",
            "/api/artifacts",
            Some(&h.human),
            Some(json!({ "title": "Active art", "kind": "markdown", "body": "a1" })),
        )
        .await;
    let (_, a2) = h
        .req(
            "POST",
            "/api/artifacts",
            Some(&h.human),
            Some(json!({ "title": "Trashed art", "kind": "markdown", "body": "a2" })),
        )
        .await;
    let _ = h
        .req(
            "POST",
            &format!("/api/artifacts/{}/trash", a2["artifact"]["id"].as_str().unwrap()),
            Some(&h.human),
            None,
        )
        .await;
    let _ = a1;

    let (st, status) = h
        .req("GET", "/api/admin/status", Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK, "admin status failed: {status}");
    assert_eq!(status["mode"], "hub");
    assert_eq!(status["version"], env!("CARGO_PKG_VERSION"));
    assert!(status["uptime_secs"].as_u64().is_some());
    assert!(status["db_bytes"].as_u64().unwrap() > 0);
    assert_eq!(status["threads_total"], 1);
    assert_eq!(status["artifacts_total"], 1);
    assert_eq!(status["trash_total"], 2);
    assert_eq!(status["paintings_count"], 2);
    assert!(status["push_enabled"].is_boolean());
}

#[tokio::test]
async fn adversarial_regressions_artifact_purge_guard_deep_link_messages_and_paintings_manifest() {
    let h = Harness::new(ServerMode::Hub, None);

    // H3 regression: active artifact DELETE without ?now=1 must return 409 Conflict.
    let (st, art) = h
        .req(
            "POST",
            "/api/artifacts",
            Some(&h.human),
            Some(json!({ "title": "Protected art", "kind": "markdown", "body": "keep me safe" })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let art_id = art["artifact"]["id"].as_str().unwrap().to_string();

    let (st, body) = h
        .req("DELETE", &format!("/api/artifacts/{art_id}"), Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::CONFLICT, "active artifact purge must fail without ?now=1: {body}");

    let (st, body) = h
        .req("DELETE", &format!("/api/artifacts/{art_id}?now=1"), Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK, "force artifact purge with ?now=1 should succeed: {body}");

    // H1 regression: /a/{id} redirects cleanly to /?artifact={id}.
    let req = Request::builder()
        .method("GET")
        .uri("/a/01a24df2-419b-73dd-b0a9-e872440df12e")
        .body(Body::empty())
        .unwrap();
    let resp = h.app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::FOUND);
    assert_eq!(
        resp.headers().get("location").unwrap(),
        "/?artifact=01a24df2-419b-73dd-b0a9-e872440df12e"
    );

    // M2 regression: /paintings/manifest.json reports count without 404 console errors (auth-gated in hub mode).
    let (st_unauth, _) = h.req("GET", "/paintings/manifest.json", None, None).await;
    assert_eq!(st_unauth, StatusCode::UNAUTHORIZED);
    let (st, manifest) = h
        .req("GET", "/paintings/manifest.json", Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(manifest["count"], 0);

    // M1 regression: GET /api/threads/{id}/messages returns persisted thread messages.
    let (st, t) = h
        .req(
            "POST",
            "/api/threads",
            Some(&h.human),
            Some(json!({ "slug": "msg-test", "title": "Message hydration" })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = t["id"].as_str().unwrap().to_string();

    let (st, _) = h
        .req(
            "POST",
            &format!("/api/threads/{tid}/messages"),
            Some(&h.human),
            Some(json!({ "kind": "note", "body": "Persisted hello" })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, msgs) = h
        .req("GET", &format!("/api/threads/{tid}/messages"), Some(&h.human), None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(msgs.as_array().unwrap().len(), 1);
    assert_eq!(msgs[0]["body"], "Persisted hello");
}
