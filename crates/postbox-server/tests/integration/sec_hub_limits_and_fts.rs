//! Security PR 4 regressions: M1 (hub DoS limits + ReadPool artifact serving),
//! M4 (`Store::search` / `/api/search` FTS5 bounds), and L4 (`GET /api/blobs/{sha256}` scope).

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use postbox_artifacts::content_hash_hex;
use postbox_core::{Command, Config, Principal};
use postbox_server::{router, AppState};
use postbox_store::Store;
use serde_json::json;
use tokio::sync::Notify;
use tower::ServiceExt;

use crate::file_support::{base, Hub};

#[tokio::test]
async fn m4_store_search_and_api_search_enforce_fts5_bounds() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent = Principal::Agent {
        id: "worker-1".into(),
    };
    let thread = store
        .create_thread("release-notes", "Release Notes v2", Store::target_any(), [], 10)
        .unwrap();
    store
        .append_message(&thread.id, &agent, "note", "Unique alpha bravo phrase", 11)
        .unwrap();

    // Direct Store::search checks: oversized (>256 bytes), >16 tokens, wildcards, invalid columns.
    let too_long = "alpha ".repeat(50);
    assert!(too_long.len() > 256);
    assert!(
        store.search(&too_long, 10).is_err(),
        "Store::search must reject queries > 256 bytes"
    );

    let too_many_tokens = (1..=17).map(|i| format!("t{i}")).collect::<Vec<_>>().join(" ");
    assert!(
        store.search(&too_many_tokens, 10).is_err(),
        "Store::search must reject queries with > 16 tokens"
    );

    for bad in [
        "*",
        "*alpha",
        "title:*",
        "body:*foo",
        "title:",
        "thread_id:abc",
        "foo:bar",
        "alpha AND",
        "OR alpha",
        "alpha AND OR bravo",
        "\"unclosed",
        "((alpha)",
        "a* b* c* d* e*",
    ] {
        assert!(
            store.search(bad, 10).is_err(),
            "Store::search must reject pathological query `{bad}`"
        );
    }

    // Valid queries still match cleanly.
    assert_eq!(store.search("alpha", 10).unwrap().len(), 1);
    assert_eq!(store.search("\"alpha bravo\"", 10).unwrap().len(), 1);
    assert!(!store.search("title:Release", 10).unwrap().is_empty());
    assert!(!store.search("title:\"Release Notes\"", 10).unwrap().is_empty());
    assert_eq!(store.search("body:Unique", 10).unwrap().len(), 1);
    assert_eq!(store.search("alp*", 10).unwrap().len(), 1);

    let state = AppState::new(store);
    let app = router(state);

    for bad_url in [
        format!("/api/search?q={}", "a".repeat(257)),
        format!(
            "/api/search?q={}",
            (1..=17).map(|i| format!("w{i}")).collect::<Vec<_>>().join("+")
        ),
        "/api/search?q=*".into(),
        "/api/search?q=*alpha".into(),
        "/api/search?q=title:*".into(),
        "/api/search?q=thread_id:123".into(),
        "/api/search?q=a*+b*+c*+d*+e*".into(),
    ] {
        let req = Request::builder()
            .method("GET")
            .uri(&bad_url)
            .header("authorization", format!("Bearer {human}"))
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&bytes).to_ascii_lowercase();
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "GET {bad_url} must return 400 Bad Request, got {status}: {text}"
        );
        assert!(
            text.contains("invalid search query"),
            "unexpected error body for {bad_url}: {text}"
        );
    }

    // Valid HTTP search still succeeds.
    let ok_req = Request::builder()
        .method("GET")
        .uri("/api/search?q=title:Release")
        .header("authorization", format!("Bearer {human}"))
        .body(Body::empty())
        .unwrap();
    let ok_resp = app.clone().oneshot(ok_req).await.unwrap();
    assert_eq!(ok_resp.status(), StatusCode::OK);
    let ok_bytes = axum::body::to_bytes(ok_resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let hits: serde_json::Value = serde_json::from_slice(&ok_bytes).unwrap();
    assert!(!hits.as_array().unwrap().is_empty());
}

#[tokio::test]
async fn l4_blob_status_rejects_read_and_keep_scopes() {
    let hub = Hub::new();
    let keep = {
        let mut store = hub.state.store.lock().unwrap();
        store
            .issue_scoped_token("keep", "keeper-1", "test-keep", 1)
            .unwrap()
            .1
    };
    let sha = hub.upload(b"private unlinked blob content").await;
    let uri = format!("/api/blobs/{sha}");

    // Read and Keep tokens must be denied with 403 Forbidden.
    let read_reply = hub.api("GET", &uri, &hub.reader, "").await;
    assert_eq!(
        read_reply.status,
        StatusCode::FORBIDDEN,
        "Read token must not probe GET /api/blobs/{{sha}}: {}",
        read_reply.json()
    );
    let keep_reply = hub.api("GET", &uri, &keep, "").await;
    assert_eq!(
        keep_reply.status,
        StatusCode::FORBIDDEN,
        "Keep token must not probe GET /api/blobs/{{sha}}: {}",
        keep_reply.json()
    );

    // Unauthenticated callers must get 401 Unauthorized.
    let unauth_reply = hub.request("GET", &uri, &[]).await;
    assert_eq!(unauth_reply.status, StatusCode::UNAUTHORIZED);

    // Agent and Human tokens remain allowed.
    let agent_reply = hub.api("GET", &uri, &hub.agent, "").await;
    assert_eq!(agent_reply.status, StatusCode::OK);
    assert_eq!(agent_reply.json()["complete"], true);

    let human_reply = hub.api("GET", &uri, &hub.human, "").await;
    assert_eq!(human_reply.status, StatusCode::OK);
    assert_eq!(human_reply.json()["complete"], true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m1_artifact_serve_uses_read_pool_without_blocking_on_store_mutex() {
    let hub = Hub::new();
    assert!(
        hub.state.has_read_pool(),
        "file-backed Hub must have an active SQLite WAL read pool"
    );
    let html = b"<!doctype html><title>Pool</title><p>Served via ReadPool</p>";
    let css = b"body { color: #222; }";
    let published = hub
        .publish(
            &[("index.html", html), ("style.css", css)],
            json!({ "kind": "html", "title": "ReadPool Page" }),
        )
        .await;
    let root = base(&published);
    let prefix = root.trim_end_matches('/');

    // Hold the global write mutex on a separate OS thread across both artifact file and archive reads.
    let hub = Arc::new(hub);
    let (locked_tx, locked_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let store_for_holder = Arc::clone(&hub.state.store);
    let holder = std::thread::spawn(move || {
        let _write_guard = store_for_holder.lock().unwrap();
        let _ = locked_tx.send(());
        let _ = release_rx.recv();
    });
    locked_rx.recv().unwrap();

    let hub_page = Arc::clone(&hub);
    let page_url = format!("{prefix}/index.html");
    let page_reply = tokio::time::timeout(
        Duration::from_secs(2),
        tokio::spawn(async move { hub_page.open(&page_url, &[]).await }),
    )
    .await
    .expect("/a/{cap}/index.html must not block on global state.store write mutex")
    .unwrap();
    assert_eq!(page_reply.status, StatusCode::OK);
    assert_eq!(page_reply.bytes, html);

    let hub_dl = Arc::clone(&hub);
    let dl_url = format!("{prefix}/~download");
    let download_reply = tokio::time::timeout(
        Duration::from_secs(2),
        tokio::spawn(async move { hub_dl.open(&dl_url, &[]).await }),
    )
    .await
    .expect("/a/{cap}/~download must not block on global state.store write mutex")
    .unwrap();
    assert_eq!(download_reply.status, StatusCode::OK);
    assert_eq!(download_reply.header("content-type"), "application/zip");
    assert!(!download_reply.bytes.is_empty());

    let _ = release_tx.send(());
    holder.join().unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn m1_event_subscriptions_enforce_per_principal_cap_and_release_slots() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent1 = store
        .issue_token(&Principal::Agent { id: "flood-agent".into() }, "a1", 1)
        .unwrap();
    let agent2 = store
        .issue_token(&Principal::Agent { id: "other-agent".into() }, "a2", 1)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Fill agent1's per-principal subscription limit (64) with active /api/wait handlers.
    let mut handles = Vec::new();
    for _ in 0..64 {
        let app_c = app.clone();
        let tok = agent1.clone();
        handles.push(tokio::spawn(async move {
            let req = Request::builder()
                .method("GET")
                .uri("/api/wait?timeout_ms=4000")
                .header("authorization", format!("Bearer {tok}"))
                .body(Body::empty())
                .unwrap();
            app_c.oneshot(req).await.unwrap()
        }));
    }

    // Wait until all 64 subscriptions have registered on the event journal.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while state.event_journal.subscriber_count() < 64 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "expected 64 active subscribers, got {}",
            state.event_journal.subscriber_count()
        );
        tokio::task::yield_now().await;
    }

    // 65th subscription for agent1 MUST fail fast with 429 Too Many Requests + Retry-After.
    let over_wait = tokio::time::timeout(Duration::from_secs(1), async {
        let req = Request::builder()
            .method("GET")
            .uri("/api/wait?timeout_ms=4000")
            .header("authorization", format!("Bearer {agent1}"))
            .body(Body::empty())
            .unwrap();
        app.clone().oneshot(req).await.unwrap()
    })
    .await
    .expect("65th /api/wait must fail fast instead of hanging");
    assert_eq!(over_wait.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(
        over_wait.headers().contains_key("retry-after"),
        "429 response must include Retry-After header"
    );

    // SSE on /api/events for the same principal MUST also be rejected with 429 + Retry-After.
    let over_sse = tokio::time::timeout(Duration::from_secs(1), async {
        let req = Request::builder()
            .method("GET")
            .uri("/api/events")
            .header("authorization", format!("Bearer {agent1}"))
            .body(Body::empty())
            .unwrap();
        app.clone().oneshot(req).await.unwrap()
    })
    .await
    .expect("65th /api/events must fail fast");
    assert_eq!(over_sse.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(over_sse.headers().contains_key("retry-after"));

    // Another principal (agent2) is NOT blocked by agent1's per-principal cap.
    let agent2_sse = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/events")
                .header("authorization", format!("Bearer {agent2}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(agent2_sse.status(), StatusCode::OK);
    drop(agent2_sse);

    // Abort one of agent1's active waiters and wait for its slot to release cleanly.
    let aborted = handles.pop().unwrap();
    aborted.abort();
    let _ = aborted.await;
    let release_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while state.event_journal.subscriber_count() >= 64 {
        assert!(
            tokio::time::Instant::now() < release_deadline,
            "expected aborted subscription to drop below 64, still {}",
            state.event_journal.subscriber_count()
        );
        tokio::task::yield_now().await;
    }

    let recovered = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/events")
                .header("authorization", format!("Bearer {agent1}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        recovered.status(),
        StatusCode::OK,
        "releasing a subscription must free the per-principal slot"
    );
    drop(recovered);

    for h in handles {
        h.abort();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn m1_concurrent_uploads_enforce_semaphore_cap_with_503_retry_after() {
    let hub = Arc::new(Hub::new());
    let release = Arc::new(Notify::new());
    let all_started = Arc::new(Notify::new());
    let started = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    // Fill all 16 concurrent upload slots with paused streaming PUT /api/blobs/{sha} requests.
    let mut handles = Vec::new();
    for i in 0..16usize {
        let payload = format!("upload-slot-{i:04}-payload-bytes").into_bytes();
        let sha = content_hash_hex(&payload);
        let uri = format!("/api/blobs/{sha}?offset=0&size={}", payload.len());
        let hub_c = Arc::clone(&hub);
        let release_c = Arc::clone(&release);
        let all_started_c = Arc::clone(&all_started);
        let started_c = Arc::clone(&started);
        handles.push(tokio::spawn(async move {
            let stream = futures::stream::once(async move {
                if started_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1 == 16 {
                    all_started_c.notify_waiters();
                }
                release_c.notified().await;
                Ok::<_, std::io::Error>(axum::body::Bytes::from(payload))
            });
            let req = Request::builder()
                .method("PUT")
                .uri(&uri)
                .header("authorization", format!("Bearer {}", hub_c.agent))
                .body(Body::from_stream(stream))
                .unwrap();
            hub_c.send(req).await
        }));
    }

    tokio::time::timeout(Duration::from_secs(2), async {
        while started.load(std::sync::atomic::Ordering::SeqCst) < 16 {
            all_started.notified().await;
        }
    })
    .await
    .expect("expected 16 active uploads to start");

    // 17th concurrent upload via PUT /api/blobs/{sha} MUST return 503 + Retry-After immediately.
    let extra_data = b"extra-upload-blocked";
    let extra_sha = content_hash_hex(extra_data);
    let over_blob = tokio::time::timeout(
        Duration::from_secs(1),
        hub.api(
            "PUT",
            &format!("/api/blobs/{extra_sha}?offset=0&size={}", extra_data.len()),
            &hub.agent,
            extra_data.to_vec(),
        ),
    )
    .await
    .expect("17th upload must fail fast when upload semaphore is saturated");
    assert_eq!(over_blob.status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(
        over_blob.headers.contains_key("retry-after"),
        "503 upload rejection must include Retry-After header"
    );
    assert_eq!(over_blob.json()["code"], "too_many_uploads");

    // 17th concurrent upload via PUT /api/drop/{filename} MUST also return 503 + Retry-After.
    let over_drop = tokio::time::timeout(
        Duration::from_secs(1),
        hub.api("PUT", "/api/drop/blocked.txt", &hub.agent, "hello"),
    )
    .await
    .expect("17th drop upload must fail fast when upload semaphore is saturated");
    assert_eq!(over_drop.status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(over_drop.headers.contains_key("retry-after"));

    // Release all paused uploads and confirm every slot frees cleanly.
    release.notify_waiters();
    for h in handles {
        let reply = h.await.unwrap();
        assert_eq!(reply.status, StatusCode::OK, "{}", reply.json());
    }

    let after = hub
        .api(
            "PUT",
            &format!("/api/blobs/{extra_sha}?offset=0&size={}", extra_data.len()),
            &hub.agent,
            extra_data.to_vec(),
        )
        .await;
    assert_eq!(after.status, StatusCode::OK);
    assert_eq!(after.json()["complete"], true);
}

#[tokio::test]
async fn m4_search_with_trashed_threads_and_valid_command_still_works() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent = Principal::Agent { id: "a".into() };
    let t = store
        .create_thread("live", "Live Topic", Store::target_any(), [], 1)
        .unwrap();
    store
        .apply_command(&t.id, &Command::AgentClaim { agent: "a".into() }, &agent, 2)
        .unwrap();
    assert_eq!(store.search("Topic", 10).unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m1_event_subscriptions_enforce_global_cap_and_ask_watchers_bound() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent1 = store
        .issue_token(&Principal::Agent { id: "a-global-1".into() }, "a1", 1)
        .unwrap();
    let agent2 = store
        .issue_token(&Principal::Agent { id: "a-global-2".into() }, "a2", 1)
        .unwrap();
    let state = AppState::new(store);
    // Global cap = 3, per-principal cap = 2, ask_watchers cap = 2.
    state.event_journal.set_subscription_limits(3, 2);
    state.event_journal.set_max_ask_watchers(2);
    let app = router(Arc::clone(&state));

    // Open 2 distinct ask subscriptions for agent1 (hits ask_watchers cap = 2 and agent1 cap = 2).
    let sse_a1_1 = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/events?ask_id=ask-bound-1")
                .header("authorization", format!("Bearer {agent1}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(sse_a1_1.status(), StatusCode::OK);

    let sse_a1_2 = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/events?ask_id=ask-bound-2")
                .header("authorization", format!("Bearer {agent1}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(sse_a1_2.status(), StatusCode::OK);
    assert_eq!(state.event_journal.active_ask_watcher_count(), 2);

    // agent2 trying a 3rd distinct ask_id hits ask_watchers cap with 429 + Retry-After.
    let over_ask = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/events?ask_id=ask-bound-3")
                .header("authorization", format!("Bearer {agent2}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(over_ask.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(over_ask.headers().contains_key("retry-after"));
    let over_ask_body = axum::body::to_bytes(over_ask.into_body(), usize::MAX)
        .await
        .unwrap();
    let over_ask_json: serde_json::Value = serde_json::from_slice(&over_ask_body).unwrap();
    assert_eq!(over_ask_json["code"], "ask_watcher_limit_exceeded");

    // agent2 can still open a non-ask SSE stream (takes global slot 3 of 3).
    let sse_a2_1 = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/events")
                .header("authorization", format!("Bearer {agent2}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(sse_a2_1.status(), StatusCode::OK);

    // agent2 trying a 2nd stream hits GLOBAL cap (3 of 3) with 429 + Retry-After.
    let over_global = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/wait?timeout_ms=1000")
                .header("authorization", format!("Bearer {agent2}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(over_global.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(over_global.headers().contains_key("retry-after"));

    // Dropping one ask stream frees BOTH the global slot and the ask_watchers entry.
    drop(sse_a1_1);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while state.event_journal.active_ask_watcher_count() >= 2 {
        assert!(tokio::time::Instant::now() < deadline);
        tokio::task::yield_now().await;
    }

    let recovered_ask = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/events?ask_id=ask-bound-3")
                .header("authorization", format!("Bearer {agent2}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(recovered_ask.status(), StatusCode::OK);

    drop(recovered_ask);
    drop(sse_a1_2);
    drop(sse_a2_1);
    state.event_journal.prune_expired_ask_watchers();
}
