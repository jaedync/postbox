//! End-to-end TDD & adversarial verification for Postbox v0.2:
//! 1. Direct (`a -> a`) and 3-way (`a -> b -> c -> a`) wait-graph deadlock detection (`409 Conflict`).
//! 2. Peer disconnect fast-fail: `postbox watch --ask <id> --once` exits `<300 ms` with exit code `125` (`peer_offline`).
//! 3. Peer stale heartbeat TTL fast-fail via `sweep_liveness` (`peer_stale`).
//! 4. Hard server deadline expiry via `sweep_liveness` (`timeout`).
//! 5. Central Hub mode (`postbox serve --mode hub`, zero Unix socket) + remote `postbox doctor --remote`.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use postbox_core::rpc::{RpcRequest, RpcResponse};
use postbox_core::{Config, Principal};
use postbox_server::federation::{http_request, PeerStatus, PEER_STALE_AFTER_SECS};
use postbox_server::liveness::{
    transition_ask_lifecycle, AskEvent, AskFailureReason, AskLifecycle, AskLifecycleError,
    AskResolution, LivenessEngine, PeerPresenceSnapshot, WaitGraph,
};
use postbox_server::{now_secs, router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tempfile::tempdir;
use tokio::net::TcpListener;
use tokio::process::Command as TokioCommand;
use tower::ServiceExt;

fn find_postbox_binary() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("CARGO_BIN_EXE_postbox") {
        let pb = PathBuf::from(p);
        if pb.is_file() {
            return Some(pb);
        }
    }
    if let Ok(target_dir) = std::env::var("CARGO_TARGET_DIR") {
        let pb = PathBuf::from(target_dir).join("debug").join("postbox");
        if pb.is_file() {
            return Some(pb);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors() {
            let candidate = ancestor.join("postbox");
            if candidate.is_file() {
                return Some(candidate);
            }
            let debug_candidate = ancestor.join("debug").join("postbox");
            if debug_candidate.is_file() {
                return Some(debug_candidate);
            }
        }
    }
    None
}

async fn json_response(resp: axum::response::Response) -> (StatusCode, Value) {
    let status = resp.status();
    let bytes = to_bytes(resp.into_body(), 2 * 1024 * 1024).await.unwrap();
    let parsed = serde_json::from_slice(&bytes).unwrap_or_else(|_| {
        json!({ "raw": String::from_utf8_lossy(&bytes).to_string() })
    });
    (status, parsed)
}

async fn post_json(
    app: &axum::Router,
    uri: &str,
    token: &str,
    body: Value,
) -> (StatusCode, Value) {
    let req = Request::builder()
        .method("POST")
        .uri(uri)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    json_response(app.clone().oneshot(req).await.unwrap()).await
}

async fn get_json(app: &axum::Router, uri: &str, token: &str) -> (StatusCode, Value) {
    let req = Request::builder()
        .method("GET")
        .uri(uri)
        .header("authorization", format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    json_response(app.clone().oneshot(req).await.unwrap()).await
}

#[tokio::test]
async fn test_1_direct_and_three_way_wait_cycle_detection_returns_409_and_emits_ask_failed() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let tok_a = store
        .issue_token(&Principal::Agent { id: "a".into() }, "a", 1)
        .unwrap();
    let tok_b = store
        .issue_token(&Principal::Agent { id: "b".into() }, "b", 1)
        .unwrap();
    let tok_c = store
        .issue_token(&Principal::Agent { id: "c".into() }, "c", 1)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // 1a. Direct self-ask `a -> a` MUST be rejected immediately with 409 Conflict.
    let (st_self, body_self) = post_json(
        &app,
        "/api/peers/ask",
        &tok_a,
        json!({
            "from": "a",
            "to": "a",
            "text": "talking to myself",
            "correlation_id": "ask-self",
            "timeout_ms": 5000
        }),
    )
    .await;
    assert_eq!(st_self, StatusCode::CONFLICT, "self-ask must return 409: {body_self}");
    assert_eq!(body_self["code"], "wait_cycle_detected");
    assert_eq!(body_self["cycle"], json!(["a", "a"]));

    // EventJournal received AskFailed for ask-self, and GET /api/wait marks failed: true.
    let (st_wait_self, wait_self) =
        get_json(&app, "/api/wait?ask_id=ask-self&since=0&timeout_ms=200", &tok_a).await;
    assert_eq!(st_wait_self, StatusCode::OK);
    assert_eq!(wait_self["matched"], true);
    assert_eq!(wait_self["failed"], true);
    assert_eq!(wait_self["event"]["kind"], "ask_failed");
    assert_eq!(wait_self["event"]["reason"], "cycle_detected");
    assert_eq!(wait_self["event"]["cycle"], json!(["a", "a"]));

    // 1b. Three-way cycle: `a -> b` (pending), `b -> c` (pending), then `c -> a` rejected 409!
    let app_ab = app.clone();
    let tok_a_clone = tok_a.clone();
    let ask_ab = tokio::spawn(async move {
        post_json(
            &app_ab,
            "/api/peers/ask",
            &tok_a_clone,
            json!({
                "from": "a",
                "to": "b",
                "text": "step 1",
                "correlation_id": "ask-ab",
                "timeout_ms": 10000
            }),
        )
        .await
    });

    let app_bc = app.clone();
    let tok_b_clone = tok_b.clone();
    let ask_bc = tokio::spawn(async move {
        post_json(
            &app_bc,
            "/api/peers/ask",
            &tok_b_clone,
            json!({
                "from": "b",
                "to": "c",
                "text": "step 2",
                "correlation_id": "ask-bc",
                "timeout_ms": 10000
            }),
        )
        .await
    });

    // Wait until both `a -> b` and `b -> c` edges are active in WaitGraph.
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if state.liveness.active_wait_edges() == 2 {
            break;
        }
        assert!(Instant::now() < deadline, "wait edges did not reach 2");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(state.liveness.active_wait_edges(), 2);

    // Now `c` asks `a`: MUST reject immediately with 409 and exact cycle `["c", "a", "b", "c"]`!
    let (st_ca, body_ca) = post_json(
        &app,
        "/api/peers/ask",
        &tok_c,
        json!({
            "from": "c",
            "to": "a",
            "text": "deadlock!",
            "correlation_id": "ask-ca",
            "timeout_ms": 10000
        }),
    )
    .await;
    assert_eq!(st_ca, StatusCode::CONFLICT, "3-way cycle must return 409: {body_ca}");
    assert_eq!(body_ca["code"], "wait_cycle_detected");
    assert_eq!(body_ca["cycle"], json!(["c", "a", "b", "c"]));

    // Also verify RpcRequest::Ask rejects the same cycle with `wait_cycle_detected`.
    let rpc_err = state
        .handle_rpc(RpcRequest::Ask {
            from: "c".into(),
            to: "a".into(),
            text: "rpc deadlock".into(),
            timeout_ms: 5000,
        })
        .await;
    match rpc_err {
        RpcResponse::Err { code, cycle, .. } => {
            assert_eq!(code, "wait_cycle_detected");
            assert_eq!(cycle, Some(vec!["c".into(), "a".into(), "b".into(), "c".into()]));
        }
        other => panic!("expected RpcResponse::Err wait_cycle_detected, got {other:?}"),
    }

    // Verify EventJournal emitted `AskFailed` for `ask-ca` matching both `ask_id` and `peer=c`.
    let (st_wait_ca, wait_ca) =
        get_json(&app, "/api/wait?ask_id=ask-ca&since=0&timeout_ms=200", &tok_c).await;
    assert_eq!(st_wait_ca, StatusCode::OK);
    assert_eq!(wait_ca["matched"], true);
    assert_eq!(wait_ca["failed"], true);
    assert_eq!(wait_ca["event"]["kind"], "ask_failed");
    assert_eq!(wait_ca["event"]["asker"], "c");
    assert_eq!(wait_ca["event"]["target"], "a");
    assert_eq!(wait_ca["event"]["cycle"], json!(["c", "a", "b", "c"]));

    // Cleanly reply to `ask-bc` and `ask-ab` so wait graph drains to zero.
    let (st_rbc, _) = post_json(
        &app,
        "/api/peers/reply",
        &tok_c,
        json!({ "correlation_id": "ask-bc", "from": "c", "text": "done bc" }),
    )
    .await;
    assert_eq!(st_rbc, StatusCode::OK);
    let (st_rab, _) = post_json(
        &app,
        "/api/peers/reply",
        &tok_b,
        json!({ "correlation_id": "ask-ab", "from": "b", "text": "done ab" }),
    )
    .await;
    assert_eq!(st_rab, StatusCode::OK);

    let (st1, res1) = ask_ab.await.unwrap();
    let (st2, res2) = ask_bc.await.unwrap();
    assert_eq!(st1, StatusCode::OK);
    assert_eq!(res1["reply"], "done ab");
    assert_eq!(st2, StatusCode::OK);
    assert_eq!(res2["reply"], "done bc");
    assert_eq!(state.liveness.active_wait_edges(), 0);
}

#[tokio::test]
async fn test_2_peer_disconnect_fast_fails_watch_under_300ms_with_exit_125() {
    let Some(bin) = find_postbox_binary() else {
        panic!("postbox binary not found; build `postbox-cli` first");
    };

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let tok_a = store
        .issue_token(&Principal::Agent { id: "a".into() }, "a", 1)
        .unwrap();
    let tok_b = store
        .issue_token(&Principal::Agent { id: "b".into() }, "b", 1)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    // Register peer `b` and send a heartbeat; verify impersonation is rejected 403.
    let reg = http_request(
        "POST",
        &format!("{base_url}/api/peers/register"),
        Some(&tok_b),
        Some(json!({ "name": "b", "machine": "local", "cwd": "." })),
        Duration::from_secs(2),
    )
    .await
    .unwrap();
    assert_eq!(reg.status, 200);

    let hb_ok = http_request(
        "POST",
        &format!("{base_url}/api/peers/heartbeat"),
        Some(&tok_b),
        Some(json!({ "peer": "b" })),
        Duration::from_secs(2),
    )
    .await
    .unwrap();
    assert_eq!(hb_ok.status, 200);

    let hb_forged = http_request(
        "POST",
        &format!("{base_url}/api/peers/heartbeat"),
        Some(&tok_a),
        Some(json!({ "peer": "b" })),
        Duration::from_secs(2),
    )
    .await
    .unwrap();
    assert_eq!(hb_forged.status, 403, "agent a must not heartbeat for b");

    // Start blocking ask from `a` to `b` with correlation_id `ask-disconnect-1`.
    let ask_url = format!("{base_url}/api/peers/ask");
    let ask_tok = tok_a.clone();
    let ask_handle = tokio::spawn(async move {
        http_request(
            "POST",
            &ask_url,
            Some(&ask_tok),
            Some(json!({
                "from": "a",
                "to": "b",
                "text": "please run analysis",
                "correlation_id": "ask-disconnect-1",
                "timeout_ms": 30000
            })),
            Duration::from_secs(10),
        )
        .await
    });

    let edge_deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if state.liveness.active_wait_edges() == 1 {
            break;
        }
        assert!(Instant::now() < edge_deadline, "wait edge did not become active");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(state.liveness.active_wait_edges(), 1);

    // Spawn `postbox watch --ask ask-disconnect-1 --once` (without --timeout to test bounded default too).
    let child = TokioCommand::new(&bin)
        .args([
            "--server",
            &base_url,
            "--token",
            &tok_a,
            "watch",
            "--ask",
            "ask-disconnect-1",
            "--once",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn postbox watch");

    // Wait until the watcher has subscribed to `ask-disconnect-1` on the server.
    let watch_deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if state.event_journal.has_ask_watcher("ask-disconnect-1") {
            break;
        }
        assert!(
            Instant::now() < watch_deadline,
            "postbox watch did not connect in time"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        state.event_journal.has_ask_watcher("ask-disconnect-1"),
        "postbox watch did not connect in time"
    );

    // Now `b` calls `POST /api/peers/disconnect` -> watch MUST exit <300 ms with code 125!
    let t_disconnect = Instant::now();
    let disc = http_request(
        "POST",
        &format!("{base_url}/api/peers/disconnect"),
        Some(&tok_b),
        Some(json!({})),
        Duration::from_secs(2),
    )
    .await
    .unwrap();
    assert_eq!(disc.status, 200);
    let disc_json: Value = serde_json::from_str(&disc.body).unwrap();
    assert_eq!(disc_json["status"], "offline");
    assert_eq!(disc_json["failed_asks"], 1);

    let output = child.wait_with_output().await.expect("wait on postbox watch");
    let elapsed = t_disconnect.elapsed();
    assert!(
        elapsed < Duration::from_millis(300),
        "postbox watch took {elapsed:?} after disconnect (expected <300 ms)"
    );
    assert_eq!(
        output.status.code(),
        Some(125),
        "expected exit code 125 for ask_failed, got {:?} (stdout: {}, stderr: {})",
        output.status.code(),
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );

    let stdout_json: Value =
        serde_json::from_slice(&output.stdout).expect("watch stdout must be valid JSON");
    assert_eq!(stdout_json["kind"], "ask_failed");
    assert_eq!(stdout_json["ask_id"], "ask-disconnect-1");
    assert_eq!(stdout_json["reason"], "peer_offline");

    // In-flight HTTP `POST /api/peers/ask` ALSO unblocked immediately with 503 + peer_offline.
    let ask_resp = ask_handle.await.unwrap().unwrap();
    assert_eq!(ask_resp.status, 503);
    let ask_err: Value = serde_json::from_str(&ask_resp.body).unwrap();
    assert_eq!(ask_err["code"], "peer_offline");
    assert_eq!(state.liveness.active_wait_edges(), 0);

    srv.abort();
}

#[tokio::test]
async fn test_3_peer_stale_heartbeat_fast_fails_via_sweep_liveness() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let tok_a = store
        .issue_token(&Principal::Agent { id: "a".into() }, "a", 1)
        .unwrap();
    let tok_b = store
        .issue_token(&Principal::Agent { id: "b".into() }, "b", 1)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Register `b` (online at t0).
    let (st_reg, _) = post_json(
        &app,
        "/api/peers/register",
        &tok_b,
        json!({ "name": "b", "machine": "local", "cwd": "." }),
    )
    .await;
    assert_eq!(st_reg, StatusCode::OK);
    let t0 = now_secs();

    // `a` asks `b` with a long 120s deadline so deadline does NOT expire before stale TTL (60s).
    let app_ask = app.clone();
    let tok_a_clone = tok_a.clone();
    let ask_task = tokio::spawn(async move {
        post_json(
            &app_ask,
            "/api/peers/ask",
            &tok_a_clone,
            json!({
                "from": "a",
                "to": "b",
                "text": "still alive?",
                "correlation_id": "ask-stale-1",
                "timeout_ms": 120000
            }),
        )
        .await
    });

    let stale_edge_deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if state.liveness.active_wait_edges() == 1 {
            break;
        }
        assert!(Instant::now() < stale_edge_deadline, "stale ask wait edge did not become active");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(state.liveness.active_wait_edges(), 1);

    // Advance clock past heartbeat stale TTL (60s) but before offline (180s) and ask deadline (120s).
    let failed = state.sweep_liveness(t0 + PEER_STALE_AFTER_SECS + 5).await;
    assert_eq!(failed.len(), 1);
    assert_eq!(failed[0].ask_id, "ask-stale-1");
    assert_eq!(failed[0].reason, AskFailureReason::PeerStale);

    // In-flight waiter woke immediately with 503 + peer_stale.
    let (st_ask, body_ask) = tokio::time::timeout(Duration::from_secs(1), ask_task)
        .await
        .expect("waiter must wake immediately")
        .unwrap();
    assert_eq!(st_ask, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body_ask["code"], "peer_stale");

    // `/api/wait` returns `matched: true, failed: true, event.reason: "peer_stale"`.
    let (st_wait, wait_body) =
        get_json(&app, "/api/wait?ask_id=ask-stale-1&since=0&timeout_ms=200", &tok_a).await;
    assert_eq!(st_wait, StatusCode::OK);
    assert_eq!(wait_body["matched"], true);
    assert_eq!(wait_body["failed"], true);
    assert_eq!(wait_body["event"]["reason"], "peer_stale");
    assert_eq!(state.liveness.active_wait_edges(), 0);
}

#[tokio::test]
async fn test_4_hard_deadline_expiry_transitions_to_failed_timeout_via_sweep_liveness() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let tok_a = store
        .issue_token(&Principal::Agent { id: "a".into() }, "a", 1)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    let t0 = now_secs();
    let app_ask = app.clone();
    let tok_a_clone = tok_a.clone();
    let ask_task = tokio::spawn(async move {
        post_json(
            &app_ask,
            "/api/peers/ask",
            &tok_a_clone,
            json!({
                "from": "a",
                "to": "silent-peer",
                "text": "hello?",
                "correlation_id": "ask-deadline-1",
                "timeout_ms": 5000
            }),
        )
        .await
    });

    let timeout_edge_deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if state.liveness.active_wait_edges() == 1 {
            break;
        }
        assert!(Instant::now() < timeout_edge_deadline, "deadline ask wait edge did not become active");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(state.liveness.active_wait_edges(), 1);

    // Sweep at `t0 + 10` (past the 5s server deadline).
    let failed = state.sweep_liveness(t0 + 10).await;
    assert_eq!(failed.len(), 1);
    assert_eq!(failed[0].ask_id, "ask-deadline-1");
    assert_eq!(failed[0].reason, AskFailureReason::Timeout);

    assert!(matches!(
        state.liveness.get_lifecycle("ask-deadline-1"),
        Some(AskLifecycle::Failed {
            reason: AskFailureReason::Timeout,
            ..
        })
    ));
    assert_eq!(state.liveness.active_wait_edges(), 0);

    // Waiter unblocked immediately with 504 Gateway Timeout.
    let (st_ask, body_ask) = tokio::time::timeout(Duration::from_secs(1), ask_task)
        .await
        .expect("waiter must wake immediately on deadline sweep")
        .unwrap();
    assert_eq!(st_ask, StatusCode::GATEWAY_TIMEOUT);
    assert_eq!(body_ask["code"], "timeout");

    // EventJournal emitted `AskFailed(timeout)`.
    let (st_wait, wait_body) =
        get_json(&app, "/api/wait?ask_id=ask-deadline-1&since=0&timeout_ms=200", &tok_a).await;
    assert_eq!(st_wait, StatusCode::OK);
    assert_eq!(wait_body["matched"], true);
    assert_eq!(wait_body["failed"], true);
    assert_eq!(wait_body["event"]["kind"], "ask_failed");
    assert_eq!(wait_body["event"]["reason"], "timeout");
}

#[tokio::test]
async fn test_5_central_hub_mode_and_remote_doctor_pass_with_zero_unix_socket() {
    let Some(bin) = find_postbox_binary() else {
        panic!("postbox binary not found; build `postbox-cli` first");
    };

    let dir = tempdir().unwrap();
    let data_dir = dir.path();

    // Bootstrap a human token in the hub's data directory.
    let boot = TokioCommand::new(&bin)
        .args([
            "--data-dir",
            data_dir.to_str().unwrap(),
            "token",
            "bootstrap",
            "--principal",
            "owner",
            "--label",
            "hub-test",
        ])
        .output()
        .await
        .expect("run token bootstrap");
    assert!(
        boot.status.success(),
        "bootstrap failed: {}",
        String::from_utf8_lossy(&boot.stderr)
    );
    let boot_json: Value = serde_json::from_slice(&boot.stdout).unwrap();
    let token = boot_json["token"].as_str().unwrap().to_string();

    // Pick a free loopback port, then close listener and launch `postbox serve --mode hub`.
    let free_port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let bind_addr = format!("127.0.0.1:{free_port}");
    let server_url = format!("http://{bind_addr}");

    let mut hub = TokioCommand::new(&bin)
        .args([
            "--data-dir",
            data_dir.to_str().unwrap(),
            "serve",
            "--mode",
            "hub",
            "--addr",
            &bind_addr,
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn postbox serve --mode hub");

    let ready_deadline = Instant::now() + Duration::from_secs(5);
    let ready = loop {
        if let Ok(resp) = http_request(
            "GET",
            &format!("{server_url}/healthz"),
            None,
            None,
            Duration::from_millis(500),
        )
        .await
            && resp.status == 200
        {
            break true;
        }
        if Instant::now() >= ready_deadline {
            break false;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    };
    assert!(ready, "hub daemon did not become healthy in time");

    // Hub mode MUST NOT create `local.sock` unless `--unix-socket` is explicitly requested.
    assert!(
        !data_dir.join("local.sock").exists(),
        "hub mode must not create local.sock by default"
    );

    // Run `postbox doctor --remote` from an empty client data dir (no local db or socket!).
    let client_dir = tempdir().unwrap();
    let doc = TokioCommand::new(&bin)
        .args([
            "--data-dir",
            client_dir.path().to_str().unwrap(),
            "doctor",
            "--remote",
            "--server",
            &server_url,
            "--token",
            &token,
        ])
        .output()
        .await
        .expect("run postbox doctor --remote");
    let doc_stdout = String::from_utf8_lossy(&doc.stdout);
    let doc_stderr = String::from_utf8_lossy(&doc.stderr);
    assert!(
        doc.status.success(),
        "doctor --remote failed: stdout={doc_stdout}, stderr={doc_stderr}"
    );
    assert!(
        doc_stdout.contains("Postbox doctor (remote hub): PASS"),
        "expected remote hub PASS header, got: {doc_stdout}"
    );

    // JSON output reports remote mode, healthz RTT, and valid auth.
    let doc_json_out = TokioCommand::new(&bin)
        .args([
            "--data-dir",
            client_dir.path().to_str().unwrap(),
            "doctor",
            "--remote",
            "--json",
            "--server",
            &server_url,
            "--token",
            &token,
        ])
        .output()
        .await
        .expect("run postbox doctor --remote --json");
    assert!(doc_json_out.status.success());
    let doc_val: Value = serde_json::from_slice(&doc_json_out.stdout).unwrap();
    assert_eq!(doc_val["ok"], true);
    assert_eq!(doc_val["mode"], "remote");
    assert_eq!(doc_val["healthz"]["ok"], true);
    assert!(doc_val["healthz"]["rtt_ms"].as_f64().is_some());
    assert_eq!(doc_val["auth"]["ok"], true);

    // Invalid bearer token MUST fail `postbox doctor --remote`.
    let doc_bad = TokioCommand::new(&bin)
        .args([
            "--data-dir",
            client_dir.path().to_str().unwrap(),
            "doctor",
            "--remote",
            "--server",
            &server_url,
            "--token",
            "pbx_invalid_token_value",
        ])
        .output()
        .await
        .expect("run postbox doctor --remote with bad token");
    assert!(!doc_bad.status.success(), "doctor --remote must reject bad token");

    // Reject conflicting `--local --mode hub`.
    let conflict = TokioCommand::new(&bin)
        .args(["serve", "--local", "--mode", "hub"])
        .output()
        .await
        .expect("run conflicting serve flags");
    assert!(!conflict.status.success());

    let _ = hub.kill().await;
    let _ = hub.wait().await;
}

#[test]
fn unit_ask_lifecycle_and_wait_graph_fuzz_preserve_dag_invariants() {
    let pending = AskLifecycle::Pending {
        ask_id: "ask-1".into(),
        asker: "a".into(),
        target: "b".into(),
        created_at: 100,
        deadline_at: 130,
    };
    let replied = transition_ask_lifecycle(
        pending.clone(),
        AskEvent::Reply {
            reply: "ok".into(),
            at: 105,
        },
    )
    .unwrap();
    assert_eq!(
        transition_ask_lifecycle(
            replied,
            AskEvent::Fail {
                reason: AskFailureReason::Timeout,
                at: 131,
            },
        ),
        Err(AskLifecycleError::AlreadyTerminal)
    );

    let failed = transition_ask_lifecycle(
        pending,
        AskEvent::Fail {
            reason: AskFailureReason::PeerOffline,
            at: 110,
        },
    )
    .unwrap();
    assert_eq!(
        transition_ask_lifecycle(
            failed,
            AskEvent::Reply {
                reply: "late".into(),
                at: 111,
            },
        ),
        Err(AskLifecycleError::AlreadyTerminal)
    );

    // Randomized property/fuzz check over 500 WaitGraph mutations.
    let nodes = ["a", "b", "c", "d", "e", "f"];
    let mut g = WaitGraph::new();
    let mut active: Vec<String> = Vec::new();
    let mut seed: u64 = 0x5EED_CAFE_1234_5678;
    let mut next_rand = || -> usize {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (seed >> 33) as usize
    };

    for step in 0..500usize {
        let from = nodes[next_rand() % nodes.len()];
        let to = nodes[next_rand() % nodes.len()];
        let id = format!("ask-{step}");
        if g.add_edge(id.clone(), from.into(), to.into()).is_ok() {
            active.push(id);
            for n in &nodes {
                for neigh in &nodes {
                    if g.has_edge(n, neigh) {
                        assert!(g.detect_cycle(neigh, n).is_some());
                    }
                }
            }
        }
        if !active.is_empty() && next_rand() % 3 == 0 {
            let idx = next_rand() % active.len();
            let removed = active.swap_remove(idx);
            assert!(g.remove_edge(&removed));
        }
    }
    for id in active {
        assert!(g.remove_edge(&id));
    }
    assert!(g.is_empty());

    // Direct LivenessEngine sweep checks deadlines + offline + stale together.
    let engine = LivenessEngine::new();
    let mut rx_to = engine
        .register_ask("a1".into(), "alice".into(), "bob".into(), 100, 5_000)
        .unwrap();
    let mut rx_off = engine
        .register_ask("a2".into(), "alice".into(), "carol".into(), 100, 30_000)
        .unwrap();
    let mut rx_st = engine
        .register_ask("a3".into(), "alice".into(), "dave".into(), 100, 30_000)
        .unwrap();
    let peers = vec![
        PeerPresenceSnapshot {
            address: "bob@m1".into(),
            name: "bob".into(),
            status: PeerStatus::Online,
        },
        PeerPresenceSnapshot {
            address: "carol@m1".into(),
            name: "carol".into(),
            status: PeerStatus::Offline,
        },
        PeerPresenceSnapshot {
            address: "dave@m1".into(),
            name: "dave".into(),
            status: PeerStatus::Stale,
        },
    ];
    assert_eq!(engine.sweep(102, &peers).len(), 2);
    assert_eq!(
        rx_off.try_recv().unwrap(),
        AskResolution::Failed(AskFailureReason::PeerOffline)
    );
    assert_eq!(
        rx_st.try_recv().unwrap(),
        AskResolution::Failed(AskFailureReason::PeerStale)
    );
    assert_eq!(engine.sweep(105, &peers).len(), 1);
    assert_eq!(
        rx_to.try_recv().unwrap(),
        AskResolution::Failed(AskFailureReason::Timeout)
    );
    assert_eq!(engine.active_wait_edges(), 0);
}
