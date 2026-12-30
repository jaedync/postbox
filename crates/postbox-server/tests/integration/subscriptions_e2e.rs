//! End-to-end verification for Stream C cross-harness response subscriptions:
//! 1. Zero-race replay: human submits form answer BEFORE `GET /api/wait` connects.
//! 2. Live reactive `postbox watch --artifact <id> --once`: exits 0 in <500 ms on human answer.
//! 3. Live reactive `postbox watch --ask <id> --once`: exits 0 with exact reply text on `RpcRequest::Reply`.
//! 4. Filtered SSE: `GET /api/events?artifact_id=X` delivers ONLY events for artifact `X`.
//! 5. Wait timeout (`408`), `postbox watch` timeout exit code (`124`), `--exec`, and `--format claude-hook`.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use postbox_core::rpc::RpcRequest;
use postbox_core::{Config, Principal};
use postbox_server::federation::http_request;
use postbox_server::{router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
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

fn form_artifact_payload(title: &str) -> Value {
    json!({
        "title": title,
        "kind": "form",
        "private": false,
        "payload": {
            "description": "Confirm deployment parameters",
            "fields": [
                { "id": "ship", "label": "Approve deployment?", "type": "confirm", "required": true },
                { "id": "notes", "label": "Notes", "type": "text", "required": false }
            ]
        }
    })
}

/// Run the subscriber synchronously at the first notification. This forces
/// the answer to land before the publish handler serializes its response.
struct AnswerOnNotification(Arc<AppState>);

impl std::task::Wake for AnswerOnNotification {
    fn wake(self: Arc<Self>) {
        use postbox_server::events::ResponseEventKind;

        let form = self.0.store.try_lock().expect("notification after commit")
            .list_artifacts(None, true, 1)
            .unwrap()
            .pop()
            .unwrap();
        self.0.event_journal.publish(
            ResponseEventKind::FormAnswered {
                artifact_id: form.id,
                thread_id: form.thread_id,
                via: "human".into(),
                principal_id: "owner".into(),
                server_rev: 1,
                artifact_rev: Some(1),
                gate_decision: Default::default(),
                feedback: None,
                unanswered: Vec::new(),
                answers: [("ship".to_owned(), json!(true))].into(),
            },
            1,
        );
    }
}

#[tokio::test]
async fn publish_cursor_precedes_an_answer_triggered_by_the_first_notification() {
    use std::task::{Context, Waker};

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent = store
        .issue_token(&Principal::Agent { id: "writer".into() }, "pi", 1)
        .unwrap();
    let state = AppState::new(store);
    let mut updates = state.subscribe_events();
    let waker = Waker::from(Arc::new(AnswerOnNotification(state.clone())));
    let mut update = std::pin::pin!(updates.recv());
    assert!(update.as_mut().poll(&mut Context::from_waker(&waker)).is_pending());

    let mut form = form_artifact_payload("Fast form");
    form["create_thread"] = json!(true);
    let request = Request::post("/api/artifacts")
        .header("authorization", format!("Bearer {agent}"))
        .header("content-type", "application/json")
        .body(Body::from(form.to_string())).unwrap();
    let (status, result) = json_response(router(state.clone()).oneshot(request).await.unwrap()).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(state.event_journal.head_seq(), 1);
    assert_eq!(result["event_seq"], 0, "since must include the immediate answer");
}

#[tokio::test]
async fn one_reply_wait_skips_a_full_window_of_read_receipts() {
    use postbox_server::events::{DEFAULT_RING_CAPACITY, ResponseEventKind};

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let reader = store
        .issue_token(
            &Principal::Human {
                id: "reader".into(),
            },
            "test",
            1,
        )
        .unwrap();
    let tid = store
        .create_thread("topic", "Topic", Store::target_any(), [], 1)
        .unwrap().id;
    let state = AppState::new(store);
    let app = router(state.clone());
    for _ in 1..DEFAULT_RING_CAPACITY {
        state.event_journal.publish(
            ResponseEventKind::ThreadRead {
                thread_id: tid.clone(),
                actor: "reader".into(),
                actor_handle: None,
                via: "human".into(),
                last_read_message_id: None,
            },
            1,
        );
    }
    let last = state.event_journal.publish(
        ResponseEventKind::ThreadReply {
            thread_id: tid.clone(),
            actor: "reader".into(),
            actor_handle: None,
            via: "human".into(),
            message_id: "answer".into(),
            message_kind: "reply".into(),
            notify_peer: None,
            delivery_id: None,
            rerouted: false,
            notified: Box::default(),
            body: "Ready".into(),
        },
        2,
    );
    for (filter, seq) in [("", 1), ("&replies_only=true", last.seq)] {
        let request = Request::get(format!(
            "/api/wait?thread_id={tid}&since=0&timeout_ms=1{filter}"
        ))
        .header("authorization", format!("Bearer {reader}"))
        .body(Body::empty())
        .unwrap();
        let (status, result) = json_response(app.clone().oneshot(request).await.unwrap()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(result["event"]["seq"], seq, "filter: {filter}");
    }
}

#[tokio::test]
async fn test_1_zero_race_replay_form_answer_before_wait_connects() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent_tok = store
        .issue_token(&Principal::Agent { id: "worker-1".into() }, "pi", 1)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Agent publishes a form artifact and records the returned event_seq cursor.
    let (st, published) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/artifacts")
                    .header("authorization", format!("Bearer {agent_tok}"))
                    .header("content-type", "application/json")
                    .body(Body::from(form_artifact_payload("Zero-race gate").to_string()))
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "publish failed: {published}");
    let artifact_id = published["artifact"]["id"].as_str().unwrap().to_string();
    let pre_seq = published["event_seq"]
        .as_u64()
        .expect("POST /api/artifacts must return event_seq");

    // Human submits the form answer BEFORE /api/wait ever connects.
    let (st, ans) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/artifacts/{artifact_id}/answers"))
                    .header("authorization", format!("Bearer {human_tok}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "server_rev": 0,
                            "answers": { "ship": true, "notes": "go ahead" }
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "submit answers failed: {ans}");
    assert_eq!(ans["via"], "human");

    // Now the subscriber calls GET /api/wait with since=<pre_seq>: must return 200 immediately!
    let t0 = Instant::now();
    let (st, waited) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri(format!(
                        "/api/wait?artifact_id={artifact_id}&since={pre_seq}&timeout_ms=5000"
                    ))
                    .header("authorization", format!("Bearer {agent_tok}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    let elapsed = t0.elapsed();
    assert_eq!(st, StatusCode::OK, "wait failed: {waited}");
    assert!(
        elapsed < Duration::from_millis(200),
        "zero-race replay took {elapsed:?}, expected immediate return"
    );
    assert_eq!(waited["matched"], true);
    assert_eq!(waited["event"]["kind"], "form_answered");
    assert_eq!(waited["event"]["artifact_id"], artifact_id);
    assert_eq!(waited["event"]["via"], "human");
    assert_eq!(waited["event"]["server_rev"], 1);
    assert_eq!(waited["event"]["answers"]["ship"], true);
    assert_eq!(waited["event"]["answers"]["notes"], "go ahead");
    assert!(waited["event"]["seq"].as_u64().unwrap() > pre_seq);

    // Waiting again with since=matched_seq times out cleanly with 408 and last_seq.
    let matched_seq = waited["event"]["seq"].as_u64().unwrap();
    let (st, timed_out) = json_response(
        app.oneshot(
            Request::builder()
                .method("GET")
                .uri(format!(
                    "/api/wait?artifact_id={artifact_id}&since={matched_seq}&timeout_ms=40"
                ))
                .header("authorization", format!("Bearer {agent_tok}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::REQUEST_TIMEOUT);
    assert_eq!(timed_out["matched"], false);
    assert_eq!(timed_out["timeout"], true);
    assert!(timed_out["last_seq"].as_u64().unwrap() >= matched_seq);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_2_live_postbox_watch_artifact_once_exits_fast_on_human_answer() {
    let bin = find_postbox_binary().expect("compiled postbox binary must exist");

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent_tok = store
        .issue_token(&Principal::Agent { id: "worker-1".into() }, "pi", 1)
        .unwrap();
    let state = AppState::new(store);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = format!("http://{addr}");
    let srv_state = Arc::clone(&state);
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router(srv_state)).await;
    });

    // Publish form artifact over HTTP.
    let pub_resp = http_request(
        "POST",
        &format!("{server}/api/artifacts"),
        Some(&agent_tok),
        Some(form_artifact_payload("Live watch form")),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(pub_resp.status, 201, "body: {}", pub_resp.body);
    let published: Value = serde_json::from_str(&pub_resp.body).unwrap();
    let artifact_id = published["artifact"]["id"].as_str().unwrap().to_string();
    let pre_seq = published["event_seq"].as_u64().unwrap();

    // Spawn compiled `postbox watch --artifact <id> --since <seq> --once`.
    let watch_child = TokioCommand::new(&bin)
        .args([
            "--server",
            &server,
            "--token",
            &agent_tok,
            "watch",
            "--artifact",
            &artifact_id,
            "--since",
            &pre_seq.to_string(),
            "--once",
            "--timeout",
            "5s",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    // Wait until `postbox watch` has subscribed to the event journal before measuring exit latency.
    let sub_deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if state.event_journal.subscriber_count() > 0 {
            break;
        }
        assert!(Instant::now() < sub_deadline, "postbox watch did not subscribe in time");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let submit_started = Instant::now();
    let ans_resp = http_request(
        "POST",
        &format!("{server}/api/artifacts/{artifact_id}/answers"),
        Some(&human_tok),
        Some(json!({
            "server_rev": 0,
            "answers": { "ship": true, "notes": "approved live" }
        })),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(ans_resp.status, 200, "body: {}", ans_resp.body);

    let output = tokio::time::timeout(Duration::from_secs(3), watch_child.wait_with_output())
        .await
        .expect("postbox watch timed out")
        .unwrap();
    let reaction_ms = submit_started.elapsed().as_millis();
    assert!(
        output.status.success(),
        "postbox watch failed (code {:?}): stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        reaction_ms < 500,
        "postbox watch took {reaction_ms} ms after human submit (must be <500 ms)"
    );

    let event: Value = serde_json::from_slice(&output.stdout).expect("stdout must be JSON");
    assert_eq!(event["kind"], "form_answered");
    assert_eq!(event["artifact_id"], artifact_id);
    assert_eq!(event["via"], "human");
    assert_eq!(event["server_rev"], 1);
    assert_eq!(event["answers"]["ship"], true);
    assert_eq!(event["answers"]["notes"], "approved live");

    srv.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_3_live_postbox_watch_ask_once_exits_with_exact_reply() {
    let bin = find_postbox_binary().expect("compiled postbox binary must exist");

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent_tok = store
        .issue_token(&Principal::Agent { id: "coord".into() }, "pi", 1)
        .unwrap();
    let worker_tok = store
        .issue_token(&Principal::Agent { id: "worker-1".into() }, "worker", 1)
        .unwrap();
    let state = AppState::new(store);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = format!("http://{addr}");
    let srv_state = Arc::clone(&state);
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router(srv_state)).await;
    });

    // Start an Ask so a real ask_id is issued and queued in peer's inbox.
    let ask_state = Arc::clone(&state);
    let ask_task = tokio::spawn(async move {
        ask_state
            .handle_rpc(RpcRequest::Ask {
                from: "coord".into(),
                to: "worker-1".into(),
                text: "Is build green?".into(),
                timeout_ms: 5000,
            })
            .await
    });

    // Poll worker-1 inbox to obtain the ask_id.
    let poll_deadline = Instant::now() + Duration::from_secs(2);
    let ask_id = loop {
        if let postbox_core::rpc::RpcResponse::Ok {
            messages: Some(msgs),
            ..
        } = state
            .handle_rpc(RpcRequest::PollInbox {
                peer: "worker-1".into(),
            })
            .await
            && let Some(m) = msgs.into_iter().find_map(|m| m.ask_id)
        {
            break m;
        }
        assert!(Instant::now() < poll_deadline, "worker-1 must receive ask_id");
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    let pre_seq = state.event_journal.head_seq();

    // Spawn `postbox watch --ask <id> --since <seq> --once`.
    let watch_child = TokioCommand::new(&bin)
        .args([
            "--server",
            &server,
            "--token",
            &agent_tok,
            "watch",
            "--ask",
            &ask_id,
            "--since",
            &pre_seq.to_string(),
            "--once",
            "--timeout",
            "5s",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let watch_deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if state.event_journal.has_ask_watcher(&ask_id) {
            break;
        }
        assert!(Instant::now() < watch_deadline, "postbox watch --ask did not connect in time");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Peer sends RpcRequest::Reply over HTTP /api/rpc using worker-1's bound token.
    let reply_resp = http_request(
        "POST",
        &format!("{server}/api/rpc"),
        Some(&worker_tok),
        Some(json!({
            "op": "reply",
            "ask_id": ask_id,
            "from": "worker-1",
            "text": "all checks green"
        })),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(reply_resp.status, 200, "reply body: {}", reply_resp.body);

    let output = tokio::time::timeout(Duration::from_secs(3), watch_child.wait_with_output())
        .await
        .expect("postbox watch --ask timed out")
        .unwrap();
    assert!(
        output.status.success(),
        "postbox watch --ask failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let event: Value = serde_json::from_slice(&output.stdout).expect("stdout must be JSON");
    assert_eq!(event["kind"], "ask_replied");
    assert_eq!(event["ask_id"], ask_id);
    assert_eq!(event["from"], "worker-1");
    assert_eq!(event["reply"], "all checks green");

    let ask_resp = ask_task.await.unwrap();
    assert!(matches!(
        ask_resp,
        postbox_core::rpc::RpcResponse::Ok { reply: Some(ref r), .. } if r == "all checks green"
    ));

    // Also verify timeout exit code 124 and claude-hook format on timeout vs match.
    let timeout_out = TokioCommand::new(&bin)
        .args([
            "--server",
            &server,
            "--token",
            &agent_tok,
            "watch",
            "--ask",
            "nonexistent-ask",
            "--once",
            "--timeout",
            "80ms",
        ])
        .output()
        .await
        .unwrap();
    assert_eq!(
        timeout_out.status.code(),
        Some(124),
        "timed-out watch must exit 124"
    );

    srv.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_4_filtered_sse_delivers_only_matching_artifact_events() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent_tok = store
        .issue_token(&Principal::Agent { id: "worker-1".into() }, "pi", 1)
        .unwrap();
    let state = AppState::new(store);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = format!("http://{addr}");
    let srv_state = Arc::clone(&state);
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router(srv_state)).await;
    });

    // Publish two distinct form artifacts X and Y plus an unrelated thread.
    let rx = http_request(
        "POST",
        &format!("{server}/api/artifacts"),
        Some(&agent_tok),
        Some(form_artifact_payload("Artifact X")),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    let art_x = serde_json::from_str::<Value>(&rx.body).unwrap()["artifact"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let ry = http_request(
        "POST",
        &format!("{server}/api/artifacts"),
        Some(&agent_tok),
        Some(form_artifact_payload("Artifact Y")),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    let art_y = serde_json::from_str::<Value>(&ry.body).unwrap()["artifact"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    // Connect raw SSE stream filtered to artifact_id=X.
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let req = format!(
        "GET /api/events?artifact_id={art_x} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {agent_tok}\r\nAccept: text/event-stream\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();

    let mut reader = BufReader::new(stream);
    // Read HTTP response headers.
    let mut header_line = String::new();
    let mut status_ok = false;
    loop {
        header_line.clear();
        let n = reader.read_line(&mut header_line).await.unwrap();
        assert!(n > 0, "SSE connection closed before headers");
        if header_line.starts_with("HTTP/1.1 200") {
            status_ok = true;
        }
        if header_line == "\r\n" {
            break;
        }
    }
    assert!(status_ok, "expected 200 OK for filtered SSE");

    // Emit unrelated events: thread creation, thread message, and Artifact Y form answer.
    let tr = http_request(
        "POST",
        &format!("{server}/api/threads"),
        Some(&agent_tok),
        Some(json!({ "slug": "noise-thread", "title": "Noise" })),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    let noise_tid = serde_json::from_str::<Value>(&tr.body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let _ = http_request(
        "POST",
        &format!("{server}/api/threads/{noise_tid}/messages"),
        Some(&agent_tok),
        Some(json!({ "kind": "note", "body": "unrelated noise" })),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    let _ = http_request(
        "POST",
        &format!("{server}/api/artifacts/{art_y}/answers"),
        Some(&human_tok),
        Some(json!({ "server_rev": 0, "answers": { "ship": false } })),
        Duration::from_secs(5),
    )
    .await
    .unwrap();

    // Now emit the target event on Artifact X.
    let _ = http_request(
        "POST",
        &format!("{server}/api/artifacts/{art_x}/answers"),
        Some(&human_tok),
        Some(json!({ "server_rev": 0, "answers": { "ship": true, "notes": "target X" } })),
        Duration::from_secs(5),
    )
    .await
    .unwrap();

    // Read SSE lines until we get the first `data:` payload; it MUST be Artifact X (zero noise).
    let mut saw_id = None;
    let mut saw_data: Option<Value> = None;
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        let mut line = String::new();
        match tokio::time::timeout(Duration::from_millis(300), reader.read_line(&mut line)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(_)) => {
                let trimmed = line.trim();
                if let Some(id_val) = trimmed.strip_prefix("id:") {
                    saw_id = Some(id_val.trim().to_string());
                } else if let Some(data_val) = trimmed.strip_prefix("data:") {
                    let parsed: Value = serde_json::from_str(data_val.trim()).unwrap();
                    saw_data = Some(parsed);
                    break;
                }
            }
            _ => {}
        }
    }

    let first_event = saw_data.expect("must receive matching SSE event for Artifact X");
    assert_eq!(first_event["kind"], "form_answered");
    assert_eq!(first_event["artifact_id"], art_x);
    assert_eq!(first_event["answers"]["notes"], "target X");
    assert!(
        saw_id
            .as_deref()
            .and_then(|s| s.parse::<u64>().ok())
            .is_some(),
        "SSE stream must emit numeric monotonic `id: <seq>`, got {saw_id:?}"
    );

    srv.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_5_watch_exec_claude_hook_artifact_reviews_and_private_auth() {
    let bin = find_postbox_binary().expect("compiled postbox binary must exist");

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent_tok = store
        .issue_token(&Principal::Agent { id: "worker-1".into() }, "pi", 1)
        .unwrap();
    let state = AppState::new(store);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = format!("http://{addr}");
    let srv_state = Arc::clone(&state);
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router(srv_state)).await;
    });

    // 1. Private artifact wait rejects unauthenticated callers with 401.
    let priv_pub = http_request(
        "POST",
        &format!("{server}/api/artifacts"),
        Some(&agent_tok),
        Some(json!({
            "title": "Private note",
            "kind": "markdown",
            "body": "Internal review notes",
            "private": true
        })),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(priv_pub.status, 201);
    let priv_json: Value = serde_json::from_str(&priv_pub.body).unwrap();
    let priv_art_id = priv_json["artifact"]["id"].as_str().unwrap().to_string();
    let priv_seq = priv_json["event_seq"].as_u64().unwrap();

    let unauth_wait = http_request(
        "GET",
        &format!("{server}/api/wait?artifact_id={priv_art_id}&timeout_ms=50"),
        None,
        None,
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(unauth_wait.status, 401);

    // 2. Adding a comment emits ArtifactReviewed, replayable via /api/wait with since.
    let comment_resp = http_request(
        "POST",
        &format!("{server}/api/artifacts/{priv_art_id}/comments"),
        Some(&human_tok),
        Some(json!({
            "anchor_kind": "artifact",
            "anchor_target": "root",
            "body": "Looks solid"
        })),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(comment_resp.status, 201, "comment: {}", comment_resp.body);

    let auth_wait = http_request(
        "GET",
        &format!("{server}/api/wait?artifact_id={priv_art_id}&since={priv_seq}&timeout_ms=1000"),
        Some(&agent_tok),
        None,
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(auth_wait.status, 200);
    let waited: Value = serde_json::from_str(&auth_wait.body).unwrap();
    assert_eq!(waited["event"]["kind"], "artifact_reviewed");
    assert_eq!(waited["event"]["action"], "comment_added");

    // 3. `postbox watch --thread <id> --once --format claude-hook --exec ...`
    let thr_resp = http_request(
        "POST",
        &format!("{server}/api/threads"),
        Some(&agent_tok),
        Some(json!({ "slug": "exec-hook", "title": "Exec hook test" })),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(thr_resp.status, 201);
    let thr_json: Value = serde_json::from_str(&thr_resp.body).unwrap();
    let tid = thr_json["id"].as_str().unwrap().to_string();
    let thr_seq = thr_json["event_seq"].as_u64().unwrap();

    let tmp_dir = tempfile::tempdir().unwrap();
    let hook_capture = tmp_dir.path().join("captured.txt");
    let exec_cmd = format!(
        "printf '%s:%s:' \"$POSTBOX_EVENT_SEQ\" \"$POSTBOX_EVENT_KIND\" > '{}'; cat >> '{}'",
        hook_capture.display(),
        hook_capture.display()
    );

    let watch_child = TokioCommand::new(&bin)
        .args([
            "--server",
            &server,
            "--token",
            &agent_tok,
            "watch",
            "--thread",
            &tid,
            "--since",
            &thr_seq.to_string(),
            "--once",
            "--format",
            "claude-hook",
            "--exec",
            &exec_cmd,
            "--timeout",
            "5s",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let msg_resp = http_request(
        "POST",
        &format!("{server}/api/threads/{tid}/messages"),
        Some(&human_tok),
        Some(json!({ "kind": "reply", "body": "Ship it now" })),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(msg_resp.status, 201);

    let output = tokio::time::timeout(Duration::from_secs(3), watch_child.wait_with_output())
        .await
        .expect("watch --exec timed out")
        .unwrap();
    assert!(
        output.status.success(),
        "watch --exec failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let claude_out: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        claude_out["hookSpecificOutput"]["hookEventName"],
        "PostboxReply"
    );
    assert_eq!(claude_out["event"]["kind"], "thread_reply");
    assert_eq!(claude_out["event"]["body"], "Ship it now");

    let captured = std::fs::read_to_string(&hook_capture).unwrap();
    assert!(captured.contains(":thread_reply:"));
    assert!(captured.contains("Ship it now"));

    srv.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_6_sse_flushes_initial_connected_comment_under_200ms_on_empty_journal() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let state = AppState::new(store);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv_state = Arc::clone(&state);
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router(srv_state)).await;
    });

    let mut stream = TcpStream::connect(addr).await.unwrap();
    let req = format!(
        "GET /api/events HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {human_tok}\r\nAccept: text/event-stream\r\n\r\n"
    );
    let started = Instant::now();
    stream.write_all(req.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();

    let mut reader = BufReader::new(stream);
    let mut cursor = None;
    let mut status_ok = false;
    loop {
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_millis(200), reader.read_line(&mut line))
            .await
            .expect("timed out waiting for SSE HTTP headers")
            .unwrap();
        assert!(n > 0, "SSE connection closed before headers");
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("x-postbox-cursor")
        {
            cursor = Some(value.trim().to_string());
        }
        if line.starts_with("HTTP/1.1 200") {
            status_ok = true;
        }
        if line == "\r\n" {
            break;
        }
    }
    assert!(status_ok, "expected 200 OK from /api/events");
    assert_eq!(cursor.as_deref(), Some("0"), "resume before the first event");

    // Read the very first body chunk on an empty journal; it must arrive in <200 ms.
    let mut first_comment = String::new();
    let got_comment = tokio::time::timeout(Duration::from_millis(200), async {
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).await.unwrap();
            if n == 0 {
                break false;
            }
            let trimmed = line.trim();
            if trimmed.starts_with(':') {
                first_comment = trimmed.to_string();
                break true;
            }
        }
    })
    .await;
    let elapsed = started.elapsed();

    srv.abort();

    assert!(
        matches!(got_comment, Ok(true)),
        "expected initial SSE comment chunk within 200 ms on empty journal, elapsed={elapsed:?}, res={got_comment:?}"
    );
    assert!(
        elapsed < Duration::from_millis(200),
        "first SSE chunk arrived too slowly: {elapsed:?}"
    );
    assert!(
        first_comment.contains("connected"),
        "expected `:connected` comment, got `{first_comment}`"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_7_event_seq_persists_across_server_restart_and_wakes_watcher() {
    let bin = find_postbox_binary().expect("compiled postbox binary must exist");
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("postbox-restart.sqlite");

    // 1. Boot server #1 on file-backed SQLite DB and advance event_seq to K >= 5.
    let (human_tok, agent_tok, artifact_id, pre_seq) = {
        let mut store = Store::open(&db_path, Config::default()).unwrap();
        let human_tok = store
            .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
            .unwrap();
        let agent_tok = store
            .issue_token(&Principal::Agent { id: "worker-1".into() }, "pi", 1)
            .unwrap();
        let state = AppState::new(store);
        let app = router(Arc::clone(&state));

        // Create a thread and post 4 messages so event_seq advances to at least 5.
        let (st, thr) = json_response(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/api/threads")
                        .header("authorization", format!("Bearer {agent_tok}"))
                        .header("content-type", "application/json")
                        .body(Body::from(
                            json!({ "slug": "restart-seq", "title": "Restart sequence test" })
                                .to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "create thread failed: {thr}");
        let tid = thr["id"].as_str().unwrap().to_string();

        for i in 1..=4 {
            let (st, msg) = json_response(
                app.clone()
                    .oneshot(
                        Request::builder()
                            .method("POST")
                            .uri(format!("/api/threads/{tid}/messages"))
                            .header("authorization", format!("Bearer {agent_tok}"))
                            .header("content-type", "application/json")
                            .body(Body::from(
                                json!({ "kind": "comment", "body": format!("msg {i}") })
                                    .to_string(),
                            ))
                            .unwrap(),
                    )
                    .await
                    .unwrap(),
            )
            .await;
            assert_eq!(st, StatusCode::CREATED, "post message failed: {msg}");
        }

        // Publish form artifact and record event_seq = K before server #1 shuts down.
        let (st, published) = json_response(
            app.clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/api/artifacts")
                        .header("authorization", format!("Bearer {agent_tok}"))
                        .header("content-type", "application/json")
                        .body(Body::from(
                            form_artifact_payload("Survives restart").to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "publish failed: {published}");
        let artifact_id = published["artifact"]["id"].as_str().unwrap().to_string();
        let pre_seq = published["event_seq"].as_u64().unwrap();
        assert!(
            pre_seq >= 5,
            "expected pre_seq >= 5 before restart, got {pre_seq}"
        );

        (human_tok, agent_tok, artifact_id, pre_seq)
    };

    // 2. Simulate full server restart: open the exact same SQLite file with a fresh AppState.
    let store2 = Store::open(&db_path, Config::default()).unwrap();
    let state2 = AppState::new(store2);
    assert_eq!(
        state2.event_journal.head_seq(),
        pre_seq,
        "restarted server must resume event_journal.head_seq() from SQLite"
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = format!("http://{addr}");
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router(Arc::clone(&state2))).await;
    });

    // 3. Submit human answer on restarted server and verify K + 1 + immediate watcher delivery
    //    (zero wall-clock sleeps: pre_seq is durable across restart so both live and replay succeed).
    let watch_child = TokioCommand::new(&bin)
        .args([
            "--server",
            &server,
            "--token",
            &agent_tok,
            "watch",
            "--artifact",
            &artifact_id,
            "--since",
            &pre_seq.to_string(),
            "--once",
            "--timeout",
            "3s",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let ans_resp = http_request(
        "POST",
        &format!("{server}/api/artifacts/{artifact_id}/answers"),
        Some(&human_tok),
        Some(json!({
            "server_rev": 0,
            "answers": { "ship": true, "notes": "after restart" }
        })),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(ans_resp.status, 200, "body: {}", ans_resp.body);
    let ans_json: Value = serde_json::from_str(&ans_resp.body).unwrap();
    assert_eq!(
        ans_json["event_seq"].as_u64(),
        Some(pre_seq + 1),
        "first event after restart must be K + 1, got {}",
        ans_json["event_seq"]
    );

    let output = tokio::time::timeout(Duration::from_secs(3), watch_child.wait_with_output())
        .await
        .expect("postbox watch timed out after restart")
        .unwrap();
    assert!(
        output.status.success(),
        "postbox watch failed (code {:?}): stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let event: Value = serde_json::from_slice(&output.stdout).expect("stdout must be JSON");
    assert_eq!(event["kind"], "form_answered");
    assert_eq!(event["artifact_id"], artifact_id);
    assert_eq!(event["seq"].as_u64(), Some(pre_seq + 1));
    assert_eq!(event["answers"]["notes"], "after restart");

    srv.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_8_ahead_since_cursor_heals_on_wait_and_sse() {
    let bin = find_postbox_binary().expect("compiled postbox binary must exist");

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent_tok = store
        .issue_token(&Principal::Agent { id: "worker-1".into() }, "pi", 1)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Publish form artifact on a fresh server (head_seq == 0).
    let (st, published) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/artifacts")
                    .header("authorization", format!("Bearer {agent_tok}"))
                    .header("content-type", "application/json")
                    .body(Body::from(form_artifact_payload("Ahead cursor").to_string()))
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let artifact_id = published["artifact"]["id"].as_str().unwrap().to_string();

    // 1. `/api/wait` with stale cursor `since=999` (> head_seq=0) times out with cursor_reset=true and last_seq=0.
    let (st, timed_out) = json_response(
        app.clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri(format!(
                        "/api/wait?artifact_id={artifact_id}&since=999&timeout_ms=30"
                    ))
                    .header("authorization", format!("Bearer {agent_tok}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::REQUEST_TIMEOUT);
    assert_eq!(timed_out["last_seq"].as_u64(), Some(0));
    assert_eq!(
        timed_out["cursor_reset"].as_bool(),
        Some(true),
        "ahead since cursor must report cursor_reset=true: {timed_out}"
    );

    // 2. Live HTTP server: both SSE (`since=999`) and `postbox watch --since 999` must heal and receive seq=1!
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = format!("http://{addr}");
    let srv_state = Arc::clone(&state);
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router(srv_state)).await;
    });

    // Connect SSE with stale `since=999`.
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let req = format!(
        "GET /api/events?artifact_id={artifact_id}&since=999 HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {agent_tok}\r\nAccept: text/event-stream\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();
    let mut reader = BufReader::new(stream);
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        if line == "\r\n" {
            break;
        }
    }

    // Read immediate `event: resync` frame carrying `id: 0` and `"reason":"cursor_reset"`.
    let mut saw_resync = false;
    let mut saw_id_zero = false;
    let resync_check = tokio::time::timeout(Duration::from_millis(500), async {
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).await.unwrap();
            if n == 0 {
                break;
            }
            let trimmed = line.trim();
            if trimmed == "id: 0" {
                saw_id_zero = true;
            }
            if trimmed.contains("\"kind\":\"resync\"") && trimmed.contains("\"cursor_reset\"") {
                saw_resync = true;
                break;
            }
        }
    })
    .await;
    assert!(resync_check.is_ok(), "timed out waiting for cursor_reset resync SSE frame");
    assert!(saw_id_zero, "expected `id: 0` on cursor_reset SSE frame");
    assert!(saw_resync, "expected `reason: cursor_reset` in resync SSE payload");

    // Submit human form answer immediately after SSE resync frame proved subscription is live (no sleep).
    let ans_resp = http_request(
        "POST",
        &format!("{server}/api/artifacts/{artifact_id}/answers"),
        Some(&human_tok),
        Some(json!({
            "server_rev": 0,
            "answers": { "ship": true, "notes": "healed" }
        })),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert_eq!(ans_resp.status, 200, "body: {}", ans_resp.body);

    // SSE stream receives healed `form_answered` with `id: 1`.
    let mut saw_sse_answer = false;
    let sse_check = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).await.unwrap();
            if n == 0 {
                break;
            }
            if line.contains("\"kind\":\"form_answered\"") && line.contains("\"healed\"") {
                saw_sse_answer = true;
                break;
            }
        }
    })
    .await;
    assert!(
        sse_check.is_ok() && saw_sse_answer,
        "SSE stream did not receive healed form_answered event"
    );
    srv.abort();

    // 3. Deterministic E2E check of `postbox watch`'s 408 `cursor_reset: true` healing loop
    //    across slices (zero sleeps): slice 1 sends `since=999`, server returns 408 with
    //    `last_seq=10, cursor_reset=true`, slice 2 must rebase to `since=10` and receive `seq=11`.
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_server = format!("http://{mock_addr}");
    let mock_task = tokio::spawn(async move {
        let mut seen_request_lines = Vec::new();
        for step in 0..2 {
            let (sock, _) = mock_listener.accept().await.unwrap();
            let mut reader = BufReader::new(sock);
            let mut req_line = String::new();
            reader.read_line(&mut req_line).await.unwrap();
            loop {
                let mut hdr = String::new();
                reader.read_line(&mut hdr).await.unwrap();
                if hdr == "\r\n" || hdr.is_empty() {
                    break;
                }
            }
            seen_request_lines.push(req_line.trim().to_string());
            let mut sock = reader.into_inner();
            let (status_line, body) = if step == 0 {
                (
                    "HTTP/1.1 408 Request Timeout",
                    r#"{"matched":false,"timeout":true,"last_seq":10,"cursor_reset":true}"#,
                )
            } else {
                (
                    "HTTP/1.1 200 OK",
                    r#"{"matched":true,"event":{"seq":11,"at":100,"kind":"form_answered","artifact_id":"art-heal-loop","via":"human","principal_id":"owner","server_rev":1,"answers":{"ship":true}}}"#,
                )
            };
            let resp = format!(
                "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
            sock.flush().await.unwrap();
        }
        seen_request_lines
    });

    let watch_output = tokio::time::timeout(
        Duration::from_secs(5),
        TokioCommand::new(&bin)
            .args([
                "--server",
                &mock_server,
                "--token",
                &agent_tok,
                "watch",
                "--artifact",
                "art-heal-loop",
                "--since",
                "999",
                "--once",
                "--no-ack",
                "--timeout",
                "5s",
            ])
            .output(),
    )
    .await
    .expect("postbox watch 408 healing loop timed out")
    .unwrap();
    assert!(
        watch_output.status.success(),
        "postbox watch failed: {}",
        String::from_utf8_lossy(&watch_output.stderr)
    );
    let event: Value = serde_json::from_slice(&watch_output.stdout).unwrap();
    assert_eq!(event["kind"], "form_answered");
    assert_eq!(event["seq"].as_u64(), Some(11));

    let req_lines = mock_task.await.unwrap();
    assert_eq!(req_lines.len(), 2);
    assert!(
        req_lines[0].contains("since=999"),
        "first slice must send original stale cursor since=999, got {}",
        req_lines[0]
    );
    assert!(
        req_lines[1].contains("since=10"),
        "second slice must rebase to since=10 after 408 cursor_reset=true, got {}",
        req_lines[1]
    );
}
