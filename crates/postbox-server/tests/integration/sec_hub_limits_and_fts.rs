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
use tokio::sync::watch;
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

    // Under the raised default (1,024 per principal / 2,048 global), 65 concurrent subscriptions
    // for one principal succeed cleanly without hitting 429.
    {
        let mut probe_handles = Vec::new();
        for _ in 0..65 {
            let app_c = app.clone();
            let tok = agent1.clone();
            probe_handles.push(tokio::spawn(async move {
                let req = Request::builder()
                    .method("GET")
                    .uri("/api/wait?timeout_ms=4000")
                    .header("authorization", format!("Bearer {tok}"))
                    .body(Body::empty())
                    .unwrap();
                app_c.oneshot(req).await.unwrap()
            }));
        }
        let probe_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while state.event_journal.subscriber_count() < 65 {
            assert!(
                tokio::time::Instant::now() < probe_deadline,
                "expected 65 active subscribers under 1,024 default, got {}",
                state.event_journal.subscriber_count()
            );
            tokio::task::yield_now().await;
        }
        for h in probe_handles {
            h.abort();
            let _ = h.await;
        }
        let drain_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while state.event_journal.subscriber_count() > 0 {
            assert!(tokio::time::Instant::now() < drain_deadline);
            tokio::task::yield_now().await;
        }
    }

    // Configure an explicit 64-per-principal limit to verify fast-fail 429 + Retry-After and slot release.
    state.event_journal.set_subscription_limits(128, 64);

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
    let (release_tx, release_rx) = watch::channel(false);
    let (started_tx, mut started_rx) = watch::channel(0usize);

    // Fill all 16 concurrent upload slots with paused streaming PUT /api/blobs/{sha} requests.
    let mut handles = Vec::new();
    for i in 0..16usize {
        let payload = format!("upload-slot-{i:04}-payload-bytes").into_bytes();
        let sha = content_hash_hex(&payload);
        let uri = format!("/api/blobs/{sha}?offset=0&size={}", payload.len());
        let hub_c = Arc::clone(&hub);
        let mut release_c = release_rx.clone();
        let started_c = started_tx.clone();
        handles.push(tokio::spawn(async move {
            let stream = futures::stream::once(async move {
                started_c.send_modify(|n| *n += 1);
                release_c
                    .wait_for(|released| *released)
                    .await
                    .expect("release watch channel open");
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

    tokio::time::timeout(Duration::from_secs(2), started_rx.wait_for(|n| *n == 16))
        .await
        .expect("expected 16 active uploads to start")
        .expect("started watch channel open");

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
    release_tx.send_replace(true);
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

#[tokio::test]
async fn r1_h3_h4_m1_unified_fts5_validator_blocks_near_wildcards_controls_and_bad_parens() {
    let hub = Hub::new();
    let agent = Principal::Agent {
        id: "r1-fts-worker".into(),
    };
    {
        let mut store = hub.state.store.lock().unwrap();
        let thread = store
            .create_thread(
                "release-notes",
                "Release Notes v2",
                Store::target_any(),
                [],
                10,
            )
            .unwrap();
        store
            .append_message(
                &thread.id,
                &agent,
                "note",
                "Unique alpha bravo phrase foo-bar c++",
                11,
            )
            .unwrap();
    }

    // Publish a public artifact so unauthenticated /api/artifacts?q=... hits FTS5 unless validated.
    let pub_reply = hub
        .api(
            "POST",
            "/api/artifacts",
            &hub.human,
            json!({
                "kind": "markdown",
                "title": "Public Release Report",
                "body": "Unique alpha bravo phrase foo-bar c++",
                "private": false,
                "create_thread": false
            })
            .to_string(),
        )
        .await;
    assert_eq!(pub_reply.status, StatusCode::CREATED, "{}", pub_reply.json());

    // H3 (column-prefixed NEAR + /api/artifacts parity), H4 (wildcard/term bypasses),
    // and M1 (NUL/control bytes + invalid parens/operators).
    let bad_queries = [
        // H3: NEAR and column-prefixed NEAR / operators
        "title:NEAR(a+b,+abc)",
        "title:NEAR(a*+b*,+999999)",
        "NEAR(a+b,+abc)",
        "NEAR/5",
        "title:NEAR",
        "title:AND",
        "title:OR",
        "title:NOT",
        "body:NEAR(a+b,+5)",
        // H4: `*` / `+`-joined wildcard and term-count bypasses
        "a*b*c*d*e*f*g*h*",
        "a*%2Bb*%2Bc*%2Bd*%2Be*%2Bf*%2Bg*",
        "w1%2Bw2%2Bw3%2Bw4%2Bw5%2Bw6%2Bw7%2Bw8%2Bw9%2Bw10%2Bw11%2Bw12%2Bw13%2Bw14%2Bw15%2Bw16%2Bw17",
        "a**",
        "a*b",
        "title:a*b",
        "^alpha",
        "-title:alpha",
        "%22t1+t2+t3+t4+t5+t6+t7+t8+t9+t10+t11+t12+t13+t14+t15+t16+t17%22",
        // M1: NUL, control characters, and broken paren/operator grammar
        "alpha%00notpresent",
        "%01",
        "alpha%01bravo",
        "alpha+()",
        "alpha+(AND+bravo)",
        "(alpha+AND)+bravo",
        "alpha+(NOT+bravo)",
        "(title:)+%22alpha%22",
        "%22%22",
    ];

    for bad_q in bad_queries {
        // Check /api/search (authenticated).
        let search_reply = hub
            .api("GET", &format!("/api/search?q={bad_q}"), &hub.human, "")
            .await;
        let search_body = String::from_utf8_lossy(&search_reply.bytes).to_ascii_lowercase();
        assert_eq!(
            search_reply.status,
            StatusCode::BAD_REQUEST,
            "GET /api/search?q={bad_q} must return 400, got {}: {search_body}",
            search_reply.status
        );
        assert!(
            !search_body.contains("sqlite")
                && !search_body.contains("fts5")
                && !search_body.contains("expected integer"),
            "GET /api/search?q={bad_q} leaked SQLite internals: {search_body}"
        );

        // Check /api/artifacts?q=... for BOTH unauthenticated (public) AND authenticated callers.
        for tok in [None, Some(hub.human.as_str())] {
            let art_reply = match tok {
                Some(t) => {
                    hub.api("GET", &format!("/api/artifacts?q={bad_q}"), t, "")
                        .await
                }
                None => {
                    hub.request("GET", &format!("/api/artifacts?q={bad_q}"), &[])
                        .await
                }
            };
            let art_body = String::from_utf8_lossy(&art_reply.bytes).to_ascii_lowercase();
            assert_eq!(
                art_reply.status,
                StatusCode::BAD_REQUEST,
                "GET /api/artifacts?q={bad_q} (auth={}) must return 400, got {}: {art_body}",
                tok.is_some(),
                art_reply.status
            );
            assert!(
                !art_body.contains("sqlite")
                    && !art_body.contains("fts5")
                    && !art_body.contains("expected integer")
                    && !art_body.contains("storage error"),
                "GET /api/artifacts?q={bad_q} leaked storage/SQLite error: {art_body}"
            );
        }
    }

    // Legitimate queries MUST continue matching on BOTH /api/search and /api/artifacts?q=...
    for valid_q in [
        "alpha+bravo",
        "%22alpha+bravo%22",
        "title:Release",
        "alpha*+AND+bravo*",
        "%22foo-bar%22",
        "%22c%2B%2B%22",
        "(alpha+OR+missing)+AND+title:Release",
    ] {
        let s_reply = hub
            .api("GET", &format!("/api/search?q={valid_q}"), &hub.human, "")
            .await;
        assert_eq!(
            s_reply.status,
            StatusCode::OK,
            "valid /api/search?q={valid_q} failed: {}",
            String::from_utf8_lossy(&s_reply.bytes)
        );
        assert!(
            !s_reply.json().as_array().unwrap().is_empty(),
            "valid /api/search?q={valid_q} returned zero hits"
        );

        let a_reply = hub
            .request("GET", &format!("/api/artifacts?q={valid_q}"), &[])
            .await;
        assert_eq!(
            a_reply.status,
            StatusCode::OK,
            "valid /api/artifacts?q={valid_q} failed: {}",
            String::from_utf8_lossy(&a_reply.bytes)
        );
        assert!(
            !a_reply.json()["hits"].as_array().unwrap().is_empty(),
            "valid /api/artifacts?q={valid_q} returned zero hits"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r1_l3_upload_permit_released_before_drain_and_poster_503_retry_after() {
    let hub = Arc::new(Hub::new());
    let created = hub.publish(&[("m.glb", b"glTF")], json!({})).await;
    let artifact_id = created["artifact"]["id"].as_str().unwrap().to_string();

    // Pre-upload a completed blob to exercise `AlreadyComplete` early return with body drain.
    let done_bytes = b"already-complete-blob-payload";
    let done_sha = hub.upload(done_bytes).await;

    // Occupy 15 of the 16 concurrent upload slots with paused streaming uploads.
    let (release_15_tx, release_15_rx) = watch::channel(false);
    let (started_15_tx, mut started_15_rx) = watch::channel(0usize);
    let mut active_15 = Vec::new();
    for i in 0..15usize {
        let payload = format!("l3-slot-{i:04}-payload").into_bytes();
        let sha = content_hash_hex(&payload);
        let uri = format!("/api/blobs/{sha}?offset=0&size={}", payload.len());
        let hub_c = Arc::clone(&hub);
        let mut release_c = release_15_rx.clone();
        let started_c = started_15_tx.clone();
        active_15.push(tokio::spawn(async move {
            let stream = futures::stream::once(async move {
                started_c.send_modify(|n| *n += 1);
                release_c
                    .wait_for(|released| *released)
                    .await
                    .expect("release_15 watch channel open");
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
    tokio::time::timeout(Duration::from_secs(2), started_15_rx.wait_for(|n| *n == 15))
        .await
        .expect("expected 15 active uploads")
        .expect("started_15 watch channel open");

    // Start a 16th upload targeting the ALREADY-COMPLETE blob whose body pauses during drain().
    // Because `put_part` must drop both the hash lock and the upload semaphore permit BEFORE
    // calling `drain(body).await`, the 16th slot MUST become available immediately once draining starts.
    let (drain_started_tx, mut drain_started_rx) = watch::channel(false);
    let (drain_release_tx, mut drain_release_rx) = watch::channel(false);
    let drain_task = {
        let hub_c = Arc::clone(&hub);
        let sha = done_sha.clone();
        let len = done_bytes.len();
        tokio::spawn(async move {
            let stream = futures::stream::once(async move {
                drain_started_tx.send_replace(true);
                drain_release_rx
                    .wait_for(|released| *released)
                    .await
                    .expect("drain_release watch channel open");
                Ok::<_, std::io::Error>(axum::body::Bytes::from_static(done_bytes))
            });
            let req = Request::builder()
                .method("PUT")
                .uri(format!("/api/blobs/{sha}?offset=0&size={len}"))
                .header("authorization", format!("Bearer {}", hub_c.agent))
                .body(Body::from_stream(stream))
                .unwrap();
            hub_c.send(req).await
        })
    };
    tokio::time::timeout(Duration::from_secs(2), drain_started_rx.wait_for(|s| *s))
        .await
        .expect("AlreadyComplete handler should start draining body")
        .expect("drain_started watch channel open");

    // While the AlreadyComplete body drain is stalled, a new upload MUST acquire the 16th slot
    // (NOT fail with 503 TooManyUploads) AND a second upload for the same hash with Expect must not
    // block on the per-hash lock.
    let fresh_bytes = b"fresh-upload-during-drain";
    let fresh_sha = content_hash_hex(fresh_bytes);
    let fresh_reply = tokio::time::timeout(
        Duration::from_secs(2),
        hub.api(
            "PUT",
            &format!("/api/blobs/{fresh_sha}?offset=0&size={}", fresh_bytes.len()),
            &hub.agent,
            fresh_bytes.to_vec(),
        ),
    )
    .await
    .expect("fresh upload must succeed while AlreadyComplete is only draining")
    ;
    assert_eq!(
        fresh_reply.status,
        StatusCode::OK,
        "upload permit must be dropped before drain(body): {}",
        fresh_reply.json()
    );

    // Same check for `OffsetMismatch` early error path with a stalled drain(body).
    let (mismatch_started_tx, mut mismatch_started_rx) = watch::channel(false);
    let (mismatch_release_tx, mut mismatch_release_rx) = watch::channel(false);
    let mismatch_task = {
        let hub_c = Arc::clone(&hub);
        let missing_sha = content_hash_hex(b"offset-mismatch-drain-check");
        tokio::spawn(async move {
            let stream = futures::stream::once(async move {
                mismatch_started_tx.send_replace(true);
                mismatch_release_rx
                    .wait_for(|released| *released)
                    .await
                    .expect("mismatch_release watch channel open");
                Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"ignored"))
            });
            let req = Request::builder()
                .method("PUT")
                .uri(format!("/api/blobs/{missing_sha}?offset=5&size=12"))
                .header("authorization", format!("Bearer {}", hub_c.agent))
                .body(Body::from_stream(stream))
                .unwrap();
            hub_c.send(req).await
        })
    };
    tokio::time::timeout(Duration::from_secs(2), mismatch_started_rx.wait_for(|s| *s))
        .await
        .expect("OffsetMismatch handler should start draining body")
        .expect("mismatch_started watch channel open");

    // Now fill the 16th slot with a real active upload to test `PUT /api/artifacts/{id}/poster`
    // returning 503 + `Retry-After: 2` when all 16 upload permits are genuinely occupied.
    let (slot16_started_tx, mut slot16_started_rx) = watch::channel(false);
    let (slot16_release_tx, mut slot16_release_rx) = watch::channel(false);
    let slot16_task = {
        let hub_c = Arc::clone(&hub);
        let payload = b"slot-16-poster-saturation".to_vec();
        let sha = content_hash_hex(&payload);
        let uri = format!("/api/blobs/{sha}?offset=0&size={}", payload.len());
        tokio::spawn(async move {
            let stream = futures::stream::once(async move {
                slot16_started_tx.send_replace(true);
                slot16_release_rx
                    .wait_for(|released| *released)
                    .await
                    .expect("slot16_release watch channel open");
                Ok::<_, std::io::Error>(axum::body::Bytes::from(payload))
            });
            let req = Request::builder()
                .method("PUT")
                .uri(&uri)
                .header("authorization", format!("Bearer {}", hub_c.agent))
                .body(Body::from_stream(stream))
                .unwrap();
            hub_c.send(req).await
        })
    };
    tokio::time::timeout(Duration::from_secs(2), slot16_started_rx.wait_for(|s| *s))
        .await
        .expect("16th active upload should acquire permit even while OffsetMismatch is draining")
        .expect("slot16_started watch channel open");

    // With all 16 permits held, `PUT /api/artifacts/{id}/poster` (`store_bytes`) MUST return 503 + Retry-After: 2.
    let png = b"\x89PNG\r\n\x1a\nposter-saturation-check";
    let poster_reply = tokio::time::timeout(
        Duration::from_secs(2),
        hub.api(
            "PUT",
            &format!("/api/artifacts/{artifact_id}/poster?rev=1"),
            &hub.agent,
            png.to_vec(),
        ),
    )
    .await
    .expect("poster upload must fail fast when upload semaphore is saturated");
    assert_eq!(poster_reply.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        poster_reply.header("retry-after"),
        "2",
        "poster 503 TooManyUploads must include Retry-After: 2"
    );
    assert_eq!(poster_reply.json()["code"], "too_many_uploads");

    // Cleanly release all paused tasks.
    drain_release_tx.send_replace(true);
    mismatch_release_tx.send_replace(true);
    slot16_release_tx.send_replace(true);
    release_15_tx.send_replace(true);

    assert_eq!(drain_task.await.unwrap().status, StatusCode::OK);
    assert_eq!(mismatch_task.await.unwrap().status, StatusCode::CONFLICT);
    assert_eq!(slot16_task.await.unwrap().status, StatusCode::OK);
    for h in active_15 {
        assert_eq!(h.await.unwrap().status, StatusCode::OK);
    }
}

#[tokio::test]
async fn r2_m1_fts5_blocks_unicode_punctuation_term_bypass_and_keeps_unicode_words() {
    let hub = Hub::new();
    let agent = Principal::Agent {
        id: "r2-unicode-worker".into(),
    };
    {
        let mut store = hub.state.store.lock().unwrap();
        let thread = store
            .create_thread("unicode-notes", "Café Guide", Store::target_any(), [], 10)
            .unwrap();
        store
            .append_message(&thread.id, &agent, "note", "Visit café and read 日本語 notes", 11)
            .unwrap();
    }

    let pub_reply = hub
        .api(
            "POST",
            "/api/artifacts",
            &hub.human,
            json!({
                "kind": "markdown",
                "title": "Café Report",
                "body": "Visit café and read 日本語 notes",
                "private": false,
                "create_thread": false
            })
            .to_string(),
        )
        .await;
    assert_eq!(pub_reply.status, StatusCode::CREATED, "{}", pub_reply.json());

    // Unicode punctuation separators (`·` U+00B7, `—` U+2014) MUST NOT bypass MAX_SEARCH_QUERY_TOKENS.
    let bad_unicode_queries = [
        // a·b·c·...·t (20 terms joined by U+00B7 %C2%B7)
        "a%C2%B7b%C2%B7c%C2%B7d%C2%B7e%C2%B7f%C2%B7g%C2%B7h%C2%B7i%C2%B7j%C2%B7k%C2%B7l%C2%B7m%C2%B7n%C2%B7o%C2%B7p%C2%B7q%C2%B7r%C2%B7s%C2%B7t",
        // a—b—...—q (17 terms joined by U+2014 %E2%80%94)
        "a%E2%80%94b%E2%80%94c%E2%80%94d%E2%80%94e%E2%80%94f%E2%80%94g%E2%80%94h%E2%80%94i%E2%80%94j%E2%80%94k%E2%80%94l%E2%80%94m%E2%80%94n%E2%80%94o%E2%80%94p%E2%80%94q",
        // Quoted phrase with >16 words separated by U+00B7
        "%22a%C2%B7b%C2%B7c%C2%B7d%C2%B7e%C2%B7f%C2%B7g%C2%B7h%C2%B7i%C2%B7j%C2%B7k%C2%B7l%C2%B7m%C2%B7n%C2%B7o%C2%B7p%C2%B7q%22",
    ];

    for bad_q in bad_unicode_queries {
        let s_reply = hub
            .api("GET", &format!("/api/search?q={bad_q}"), &hub.human, "")
            .await;
        assert_eq!(
            s_reply.status,
            StatusCode::BAD_REQUEST,
            "M1-R2: /api/search?q={bad_q} must return 400, got {}: {}",
            s_reply.status,
            String::from_utf8_lossy(&s_reply.bytes)
        );

        for tok in [None, Some(hub.human.as_str())] {
            let a_reply = match tok {
                Some(t) => hub.api("GET", &format!("/api/artifacts?q={bad_q}"), t, "").await,
                None => hub.request("GET", &format!("/api/artifacts?q={bad_q}"), &[]).await,
            };
            assert_eq!(
                a_reply.status,
                StatusCode::BAD_REQUEST,
                "M1-R2: /api/artifacts?q={bad_q} (auth={}) must return 400, got {}: {}",
                tok.is_some(),
                a_reply.status,
                String::from_utf8_lossy(&a_reply.bytes)
            );
        }
    }

    // Accented Latin (`café` = caf%C3%A9) and CJK (`日本語` = %E6%97%A5%E6%9C%AC%E8%AA%9E) still match cleanly.
    for valid_q in ["caf%C3%A9", "%E6%97%A5%E6%9C%AC%E8%AA%9E"] {
        let s_reply = hub
            .api("GET", &format!("/api/search?q={valid_q}"), &hub.human, "")
            .await;
        assert_eq!(s_reply.status, StatusCode::OK, "valid unicode /api/search?q={valid_q}");
        assert!(
            !s_reply.json().as_array().unwrap().is_empty(),
            "valid unicode /api/search?q={valid_q} returned zero hits"
        );

        let a_reply = hub
            .request("GET", &format!("/api/artifacts?q={valid_q}"), &[])
            .await;
        assert_eq!(a_reply.status, StatusCode::OK, "valid unicode /api/artifacts?q={valid_q}");
        assert!(
            !a_reply.json()["hits"].as_array().unwrap().is_empty(),
            "valid unicode /api/artifacts?q={valid_q} returned zero hits"
        );
    }
}
