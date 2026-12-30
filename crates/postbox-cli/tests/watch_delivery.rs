//! Exercise delivery with the real watch process and a scripted HTTP hub.

use std::collections::HashMap;
use std::path::Path;
use std::process::Output;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::body::{Body, Bytes};
use axum::extract::Query;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::process::Command;

async fn watch(app: Router, args: &[&str], path: Option<&Path>) -> Output {
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_postbox"));
    cmd.env_clear()
        .kill_on_drop(true)
        .arg("--data-dir")
        .arg(dir.path())
        .args(["--server", &url, "watch", "--once", "--timeout", "5s"])
        .args(args);
    if let Some(path) = path {
        cmd.env("PATH", path);
    }
    let output = cmd.output().await.unwrap();
    server.abort();
    output
}

#[cfg(unix)]
#[tokio::test]
async fn large_wait_event_reaches_stdout_and_exec_stdin_in_full() {
    let app = Router::new().route(
        "/api/wait",
        get(async || {
            Json(json!({"matched":true,"event":{"seq":1,"body":"x".repeat(2 * 1024 * 1024)}}))
        }),
    );
    let out = watch(app, &["--since", "0", "--exec", "cat"], None).await;
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(out.stderr.is_empty());
    let mut lines = out.stdout.splitn(2, |byte| *byte == b'\n');
    let printed = lines.next().unwrap();
    let piped = lines.next().unwrap();
    assert_eq!(printed.len(), piped.len());
    assert!(printed == piped);
    assert_eq!(
        serde_json::from_slice::<Value>(piped).unwrap()["body"]
            .as_str()
            .unwrap()
            .len(),
        2 * 1024 * 1024
    );
}

#[tokio::test]
async fn oversized_chunked_wait_fails_without_retry() {
    let app = Router::new().route(
        "/api/wait",
        get(async || {
            let chunk = Bytes::from(vec![b'x'; 1024 * 1024]);
            let chunks = std::iter::repeat_n(Ok::<_, std::convert::Infallible>(chunk), 33);
            Body::from_stream(futures::stream::iter(chunks))
        }),
    );
    let out = watch(app, &["--since", "0"], None).await;
    let stderr = String::from_utf8(out.stderr).unwrap();
    assert_eq!(out.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains("33554432 byte limit"), "{stderr}");
    assert!(!stderr.contains("retrying"), "{stderr}");
    assert!(out.stdout.is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn only_successful_hooks_acknowledge_form_delivery() {
    let acks = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&acks);
    let app = Router::new().route("/api/wait", get(async || {
        Json(json!({"matched":true,"event":{
            "kind":"form_answered", "seq":4, "thread_id":"t", "artifact_id":"a", "server_rev":2
        }}))
    })).route("/api/threads/t/delivery/ack", post(move |Json(body): Json<Value>| {
        record.lock().unwrap().push(body);
        async { StatusCode::OK }
    }));
    let failed = watch(app.clone(), &["--since", "3", "--exec", "exit 7"], None).await;
    assert_eq!(failed.status.code(), Some(1));
    let stderr = String::from_utf8(failed.stderr).unwrap();
    assert!(acks.lock().unwrap().is_empty(), "failed hook acknowledged delivery: {stderr}");
    assert!(stderr.contains("status"), "{stderr}");
    let ok = watch(app, &["--since", "3", "--exec", "true"], None).await;
    assert!(ok.status.success());
    assert_eq!(
        *acks.lock().unwrap(),
        [json!({"stage":"delivered", "artifact_id":"a", "server_rev":2})]
    );
}

#[cfg(unix)]
#[tokio::test]
async fn nudge_spawn_and_exit_failures_warn_without_failing_delivery() {
    use std::os::unix::fs::PermissionsExt;
    let bin = tempfile::tempdir().unwrap();
    let app = Router::new().route("/api/wait", get(async || {
        Json(json!({"matched":true,"event":{"seq":2,"kind":"peer_message","text":"private\0text"}}))
    }));
    let args = ["--since", "1", "--nudge-herdr", "target"];
    let missing = watch(app.clone(), &args, Some(bin.path())).await;
    let stub = bin.path().join("herdr");
    std::fs::write(&stub, "#!/bin/sh\nexit 17\n").unwrap();
    std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o700)).unwrap();
    let bad_exit = watch(app, &args, Some(bin.path())).await;
    for (out, reason) in [(missing, "spawn"), (bad_exit, "17")] {
        let stderr = String::from_utf8(out.stderr).unwrap();
        assert!(out.status.success(), "{stderr}");
        assert_eq!(
            serde_json::from_slice::<Value>(&out.stdout).unwrap()["text"],
            "private\0text"
        );
        assert!(
            stderr.contains("herdr") && stderr.contains(reason),
            "{stderr}"
        );
        assert!(!stderr.contains("private"));
    }
}

#[tokio::test]
async fn proxy_408_retries_replay_but_wait_408_rebases_without_backoff() {
    let probes = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&probes);
    let app = Router::new()
        .route(
            "/api/events/replay",
            get(move || {
                let attempt = count.fetch_add(1, Ordering::Relaxed);
                async move {
                    if attempt == 0 {
                        (StatusCode::REQUEST_TIMEOUT, Json(json!({"error":"proxy"})))
                    } else {
                        (StatusCode::OK, Json(json!({"last_seq":500})))
                    }
                }
            }),
        )
        .route(
            "/api/wait",
            get(
                async |Query(q): Query<HashMap<String, u64>>| match q["since"] {
                    500 => (
                        StatusCode::REQUEST_TIMEOUT,
                        Json(json!({"timeout":true, "last_seq":0})),
                    ),
                    0 => (
                        StatusCode::OK,
                        Json(json!({"matched":true, "event":{"seq":1}})),
                    ),
                    _ => (
                        StatusCode::BAD_REQUEST,
                        Json(json!({"error":"unexpected cursor"})),
                    ),
                },
            ),
        );
    let out = watch(app, &[], None).await;
    let stderr = String::from_utf8(out.stderr).unwrap();
    assert!(out.status.success(), "{stderr}");
    assert_eq!(probes.load(Ordering::Relaxed), 2);
    assert_eq!(stderr.matches("retrying").count(), 1, "{stderr}");
    assert!(
        stderr.contains("HTTP 408") && stderr.contains("attempt #1"),
        "{stderr}"
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap()["seq"],
        1
    );
}
