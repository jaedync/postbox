//! End-to-end tests for Lane 4 (federation-ops):
//! 1. Device-code login flow (start -> poll pending -> non-human approve 403 -> human approve ->
//!    one-time plaintext token -> replay does NOT leak token -> deny -> expired).
//! 2. Scoped token enforcement (`read`, `keep`, `agent`, `human`) and revocation (`401`).
//! 3. Live two-daemon cross-machine test (`machine-a` <-> `machine-b`) with `alpha@machine-a`
//!    and `beta@machine-b`, correlated `ask`/`reply` relay, durable thread handoff, and live SSE.
//! 4. CLI smoke test (`postbox --help` and `postbox doctor` against a temporary `--local` daemon).

use std::path::PathBuf;
use std::process::Command as ProcessCommand;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use postbox_core::{Config, Principal};
use postbox_server::federation::{
    http_request, DeviceAuthCommand, DeviceAuthState, PeerEvent, PeerStatus, TokenScope,
    transition_device_auth, transition_peer_status,
};
use postbox_server::{router, AppState};
use postbox_store::Store;
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tower::ServiceExt;

async fn json_body(resp: axum::response::Response) -> serde_json::Value {
    let bytes = axum::body::to_bytes(resp.into_body(), 256 * 1024)
        .await
        .expect("read body");
    serde_json::from_slice(&bytes).unwrap_or_else(|_| {
        serde_json::json!({ "_raw": String::from_utf8_lossy(&bytes).to_string() })
    })
}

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

#[test]
fn state_machine_transitions_device_auth_and_peer_status() {
    let pending = DeviceAuthState::Pending { expires_at: 200 };
    let approved = transition_device_auth(
        &pending,
        DeviceAuthCommand::Approve {
            token_id: "tok-1".into(),
            scope: TokenScope::Agent,
        },
        150,
    )
    .expect("approve before expiry");
    assert_eq!(
        approved,
        DeviceAuthState::Approved {
            token_id: "tok-1".into(),
            scope: TokenScope::Agent,
        }
    );

    // Re-approving or denying an already approved record fails.
    assert!(transition_device_auth(&approved, DeviceAuthCommand::Deny, 151).is_err());

    // Approving after expiry fails.
    assert!(transition_device_auth(
        &pending,
        DeviceAuthCommand::Approve {
            token_id: "tok-2".into(),
            scope: TokenScope::Read,
        },
        200,
    )
    .is_err());

    // Expiry transition moves Pending -> Expired once now >= expires_at.
    let expired = transition_device_auth(&pending, DeviceAuthCommand::Expire, 200)
        .expect("expire at deadline");
    assert_eq!(expired, DeviceAuthState::Expired);

    // Peer status lifecycle transitions.
    let s = transition_peer_status(PeerStatus::Offline, PeerEvent::Heartbeat { now: 100 }, 100);
    assert_eq!(s, PeerStatus::Online);
    let s = transition_peer_status(
        s,
        PeerEvent::Tick {
            last_seen_at: 100,
            stale_after: 30,
            offline_after: 90,
        },
        135,
    );
    assert_eq!(s, PeerStatus::Stale);
    let s = transition_peer_status(
        s,
        PeerEvent::Tick {
            last_seen_at: 100,
            stale_after: 30,
            offline_after: 90,
        },
        195,
    );
    assert_eq!(s, PeerStatus::Offline);
}

#[tokio::test]
async fn device_code_login_flow_one_time_token_deny_and_expiry() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "bootstrap", 1)
        .unwrap();
    let agent_tok = store
        .issue_token(&Principal::Agent { id: "worker-1".into() }, "pi", 1)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // 1. Start device login.
    let start_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/device/start")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"scope":"agent","label":"cli-agent"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(start_resp.status(), StatusCode::OK);
    let started = json_body(start_resp).await;
    let device_code = started["device_code"].as_str().unwrap().to_string();
    let user_code = started["user_code"].as_str().unwrap().to_string();
    assert!(user_code.contains('-'), "user_code must be human-typeable: {user_code}");
    assert!(started["expires_in"].as_u64().unwrap() > 0);

    // 2. Poll before approval -> pending.
    let poll_pending = app
        .clone()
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
        .unwrap();
    assert_eq!(poll_pending.status(), StatusCode::OK);
    assert_eq!(json_body(poll_pending).await["status"], "pending");

    // 3. Non-human (agent) approve fails with 403 Forbidden.
    let agent_approve = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/device/approve")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {agent_tok}"))
                .body(Body::from(
                    serde_json::json!({ "user_code": user_code }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(agent_approve.status(), StatusCode::FORBIDDEN);

    // Unauthenticated approve fails closed with 401 Unauthorized.
    let pub_approve = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/device/approve")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({ "user_code": user_code }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(pub_approve.status(), StatusCode::UNAUTHORIZED);

    // 4. Human approve succeeds.
    let human_approve = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/device/approve")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {human_tok}"))
                .body(Body::from(
                    serde_json::json!({ "user_code": user_code }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(human_approve.status(), StatusCode::OK);
    let approve_json = json_body(human_approve).await;
    assert_eq!(approve_json["status"], "approved");
    assert_eq!(approve_json["scope"], "agent");

    // 5. First poll returns plaintext pbx_ token once.
    let first_poll = app
        .clone()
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
        .unwrap();
    assert_eq!(first_poll.status(), StatusCode::OK);
    let first_json = json_body(first_poll).await;
    assert_eq!(first_json["status"], "approved");
    let minted_token = first_json["token"]
        .as_str()
        .expect("first poll returns plaintext token");
    assert!(minted_token.starts_with("pbx_"));

    // Verify minted token works on authenticated endpoint.
    let thread_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/threads")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {minted_token}"))
                .body(Body::from(
                    r#"{"slug":"device-auth-test","title":"Created via device token"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(thread_resp.status(), StatusCode::CREATED);

    // 6. Second poll MUST NOT leak the plaintext token again.
    let second_poll = app
        .clone()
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
        .unwrap();
    assert_eq!(second_poll.status(), StatusCode::OK);
    let second_json = json_body(second_poll).await;
    assert_eq!(second_json["status"], "approved");
    assert!(
        second_json.get("token").is_none() || second_json["token"].is_null(),
        "second poll must never leak plaintext token: {second_json}"
    );
    assert_eq!(second_json["token_consumed"], true);

    // 7. Deny flow.
    let deny_start = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/device/start")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"scope":"read","label":"denied-cli"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    let deny_started = json_body(deny_start).await;
    let deny_dev = deny_started["device_code"].as_str().unwrap().to_string();
    let deny_user = deny_started["user_code"].as_str().unwrap().to_string();

    let deny_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/device/deny")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {human_tok}"))
                .body(Body::from(
                    serde_json::json!({ "user_code": deny_user }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(deny_resp.status(), StatusCode::OK);

    let poll_denied = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/device/poll")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({ "device_code": deny_dev }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(json_body(poll_denied).await["status"], "denied");

    // 8. Expired code flow.
    let exp_start = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/device/start")
                .header("content-type", "application/json")
                .body(Body::from(
                    r#"{"scope":"read","label":"short-ttl","expires_in":1}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    let exp_started = json_body(exp_start).await;
    let exp_dev = exp_started["device_code"].as_str().unwrap().to_string();
    let exp_deadline = std::time::Instant::now() + Duration::from_secs(3);
    let exp_status = loop {
        let poll_expired = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/auth/device/poll")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "device_code": exp_dev }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(poll_expired.status(), StatusCode::OK);
        let body = json_body(poll_expired).await;
        if body["status"] == "expired" || std::time::Instant::now() >= exp_deadline {
            break body["status"].clone();
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(exp_status, "expired");
}

#[tokio::test]
async fn scoped_token_enforcement_and_revocation() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "bootstrap", 1)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Helper to mint a scoped token via POST /api/tokens.
    async fn mint(app: &axum::Router, auth: &str, scope: &str, label: &str) -> (String, String) {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/tokens")
                    .header("content-type", "application/json")
                    .header("authorization", format!("Bearer {auth}"))
                    .body(Body::from(
                        serde_json::json!({ "scope": scope, "label": label }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::CREATED);
        let body = json_body(resp).await;
        (
            body["id"].as_str().unwrap().to_string(),
            body["token"].as_str().unwrap().to_string(),
        )
    }

    let (_read_id, read_tok) = mint(&app, &human_tok, "read", "reader").await;
    let (_keep_id, keep_tok) = mint(&app, &human_tok, "keep", "keeper").await;
    let (agent_id, agent_tok) = mint(&app, &human_tok, "agent", "worker").await;

    // GET /api/tokens lists metadata without leaking plaintext tokens or hashes.
    let list_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/tokens")
                .header("authorization", format!("Bearer {human_tok}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(list_resp.status(), StatusCode::OK);
    let list_json = json_body(list_resp).await;
    let serialized = list_json.to_string();
    assert!(!serialized.contains(&read_tok));
    assert!(!serialized.contains(&agent_tok));
    // All 4 durable SQLite tokens appear (bootstrap human + read + keep + agent).
    assert_eq!(list_json.as_array().unwrap().len(), 4);

    // Agent creates a thread (succeeds).
    let created_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/threads")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {agent_tok}"))
                .body(Body::from(
                    r#"{"slug":"scope-test","title":"Scope boundary check"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(created_resp.status(), StatusCode::CREATED);
    let thread_id = json_body(created_resp).await["id"]
        .as_str()
        .unwrap()
        .to_string();

    // Read token: allowed on GET, rejected (403) on write and keep.
    let read_get = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/threads")
                .header("authorization", format!("Bearer {read_tok}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(read_get.status(), StatusCode::OK);

    let read_write = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/threads")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {read_tok}"))
                .body(Body::from(r#"{"slug":"nope","title":"Should fail"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(read_write.status(), StatusCode::FORBIDDEN);

    let read_keep = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/threads/{thread_id}/keep"))
                .header("authorization", format!("Bearer {read_tok}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(read_keep.status(), StatusCode::FORBIDDEN);

    // Keep token: allowed on keep/pin, rejected (403) on general thread creation/messages.
    let keep_ok = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/threads/{thread_id}/keep"))
                .header("authorization", format!("Bearer {keep_tok}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(keep_ok.status(), StatusCode::OK);

    let keep_write = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/threads")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {keep_tok}"))
                .body(Body::from(r#"{"slug":"nope2","title":"Keep cannot create"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(keep_write.status(), StatusCode::FORBIDDEN);

    // Agent token: rejected (403) on token minting and token listing.
    let agent_mint = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/tokens")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {agent_tok}"))
                .body(Body::from(r#"{"scope":"human","label":"escalation"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(agent_mint.status(), StatusCode::FORBIDDEN);

    // Revoke agent token as human.
    let revoke_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri(format!("/api/tokens/{agent_id}"))
                .header("authorization", format!("Bearer {human_tok}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(revoke_resp.status(), StatusCode::OK);

    // Revoked token MUST be rejected with 401 Unauthorized on both write and read.
    let revoked_write = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/threads")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {agent_tok}"))
                .body(Body::from(r#"{"slug":"revoked","title":"Blocked"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(revoked_write.status(), StatusCode::UNAUTHORIZED);

    let revoked_read = app
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/threads")
                .header("authorization", format!("Bearer {agent_tok}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(revoked_read.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn live_two_daemon_cross_machine_relay_thread_handoff_and_sse() {
    let dir_a = tempdir().unwrap();
    let dir_b = tempdir().unwrap();

    let mut store_a = Store::open(dir_a.path().join("a.db"), Config::default()).unwrap();
    let human_a = store_a
        .issue_token(&Principal::Human { id: "owner-a".into() }, "admin-a", 1)
        .unwrap();
    let tok_a = store_a
        .issue_token(&Principal::Agent { id: "alpha@machine-a".into() }, "fed-a", 1)
        .unwrap();
    let (_, relay_a_from_b) = store_a
        .issue_scoped_token("relay", "machine-b", "relay-from-b", 1)
        .unwrap();
    let state_a = AppState::new(store_a);
    state_a.federation.set_allow_local_federation(true);
    let origin = Arc::clone(&state_a);

    let mut store_b = Store::open(dir_b.path().join("b.db"), Config::default()).unwrap();
    let human_b = store_b
        .issue_token(&Principal::Human { id: "owner-b".into() }, "admin-b", 1)
        .unwrap();
    let tok_b = store_b
        .issue_token(&Principal::Agent { id: "beta@machine-b".into() }, "fed-b", 1)
        .unwrap();
    let (_, relay_b_from_a) = store_b
        .issue_scoped_token("relay", "machine-a", "relay-from-a", 1)
        .unwrap();
    let state_b = AppState::new(store_b);
    state_b.federation.set_allow_local_federation(true);

    let listener_a = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr_a = listener_a.local_addr().unwrap();
    let base_a = format!("http://{addr_a}");
    let srv_a = tokio::spawn(async move {
        let _ = axum::serve(listener_a, router(state_a)).await;
    });

    let listener_b = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr_b = listener_b.local_addr().unwrap();
    let base_b = format!("http://{addr_b}");
    let srv_b = tokio::spawn(async move {
        let _ = axum::serve(listener_b, router(state_b)).await;
    });

    // Register local peers as agents and remote HTTP federation endpoints as human admins (H6).
    let r = http_request(
        "POST",
        &format!("{base_a}/api/peers/register"),
        Some(&tok_a),
        Some(serde_json::json!({
            "name": "alpha",
            "machine": "machine-a",
            "cwd": "/work/a"
        })),
        Duration::from_secs(3),
    )
    .await
    .unwrap();
    assert_eq!(r.status, 200);

    let r = http_request(
        "POST",
        &format!("{base_a}/api/peers/register"),
        Some(&human_a),
        Some(serde_json::json!({
            "name": "beta",
            "machine": "machine-b",
            "endpoint": base_b,
            "bearer_token": relay_b_from_a,
            "cwd": "/work/b"
        })),
        Duration::from_secs(3),
    )
    .await
    .unwrap();
    assert_eq!(r.status, 200);

    let r = http_request(
        "POST",
        &format!("{base_b}/api/peers/register"),
        Some(&tok_b),
        Some(serde_json::json!({
            "name": "beta",
            "machine": "machine-b",
            "cwd": "/work/b"
        })),
        Duration::from_secs(3),
    )
    .await
    .unwrap();
    assert_eq!(r.status, 200);

    let r = http_request(
        "POST",
        &format!("{base_b}/api/peers/register"),
        Some(&human_b),
        Some(serde_json::json!({
            "name": "alpha",
            "machine": "machine-a",
            "endpoint": base_a,
            "bearer_token": relay_a_from_b,
            "cwd": "/work/a"
        })),
        Duration::from_secs(3),
    )
    .await
    .unwrap();
    assert_eq!(r.status, 200);

    // Open a real authenticated TCP SSE stream to Daemon B before federation events fire.
    let mut sse_stream = TcpStream::connect(addr_b).await.unwrap();
    let sse_req = format!(
        "GET /api/events HTTP/1.1\r\nHost: {addr_b}\r\nAuthorization: Bearer {tok_b}\r\nAccept: text/event-stream\r\n\r\n"
    );
    sse_stream.write_all(sse_req.as_bytes()).await.unwrap();
    let mut sse_reader = BufReader::new(sse_stream);
    // Consume HTTP response headers.
    loop {
        let mut line = String::new();
        sse_reader.read_line(&mut line).await.unwrap();
        if line == "\r\n" || line == "\n" || line.is_empty() {
            break;
        }
    }

    // 1. Cross-machine correlated ask/reply: alpha@machine-a -> beta@machine-b.
    let ask_base_a = base_a.clone();
    let ask_tok_a = tok_a.clone();
    let ask_handle = tokio::spawn(async move {
        http_request(
            "POST",
            &format!("{ask_base_a}/api/peers/ask"),
            Some(&ask_tok_a),
            Some(serde_json::json!({
                "from": "alpha@machine-a",
                "to": "beta@machine-b",
                "text": "report cluster status",
                "correlation_id": "corr-live-101",
                "timeout_ms": 5000
            })),
            Duration::from_secs(6),
        )
        .await
        .unwrap()
    });

    // Poll beta@machine-b's inbox on Daemon B until the forwarded ask arrives.
    let inbox_deadline = std::time::Instant::now() + Duration::from_secs(3);
    let received_corr = loop {
        let inbox = http_request(
            "GET",
            &format!("{base_b}/api/peers/inbox/beta@machine-b"),
            Some(&tok_b),
            None,
            Duration::from_secs(2),
        )
        .await
        .unwrap();
        assert_eq!(inbox.status, 200);
        let msgs: serde_json::Value = serde_json::from_str(&inbox.body).unwrap();
        if let Some(arr) = msgs.as_array()
            && !arr.is_empty()
        {
            assert_eq!(arr[0]["from"], "alpha@machine-a");
            assert_eq!(arr[0]["text"], "report cluster status");
            break arr[0]["correlation_id"].as_str().map(String::from);
        }
        if std::time::Instant::now() >= inbox_deadline {
            break None;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    };
    assert_eq!(received_corr.as_deref(), Some("corr-live-101"));

    // beta@machine-b replies on Daemon B, which forwards the reply back to Daemon A.
    let reply_resp = http_request(
        "POST",
        &format!("{base_b}/api/peers/reply"),
        Some(&tok_b),
        Some(serde_json::json!({
            "correlation_id": "corr-live-101",
            "from": "beta@machine-b",
            "text": "cluster healthy: 4/4 nodes"
        })),
        Duration::from_secs(3),
    )
    .await
    .unwrap();
    assert_eq!(reply_resp.status, 200);

    let ask_resp = ask_handle.await.unwrap();
    assert_eq!(ask_resp.status, 200, "ask failed: {}", ask_resp.body);
    let ask_json: serde_json::Value = serde_json::from_str(&ask_resp.body).unwrap();
    assert_eq!(ask_json["correlation_id"], "corr-live-101");
    assert_eq!(ask_json["reply"], "cluster healthy: 4/4 nodes");
    let activity = origin
        .store
        .lock()
        .unwrap()
        .query_activity(postbox_store::ActivityFilter::default())
        .unwrap();
    assert_eq!(activity.conversations[0].pending_asks, 0);
    let rows = activity
        .items
        .iter()
        .filter(|row| row.correlation_id.as_deref() == Some("corr-live-101"))
        .collect::<Vec<_>>();
    assert_eq!(rows.len(), 2);
    assert!(
        rows.iter()
            .all(|row| row.status == postbox_store::ActivityStatus::Replied)
    );
    assert_eq!(rows[0].kind, postbox_store::ActivityKind::Reply);
    assert_eq!(rows[0].body, ask_json["reply"]);

    // 2. Unauthenticated federation forward must fail with 401.
    let unauth_fwd = http_request(
        "POST",
        &format!("{base_b}/api/federation/forward"),
        None,
        Some(serde_json::json!({
            "kind": "thread_handoff",
            "source_machine": "machine-a",
            "slug": "unauth-handoff",
            "title": "Must be rejected",
            "body": "nope"
        })),
        Duration::from_secs(3),
    )
    .await
    .unwrap();
    assert_eq!(unauth_fwd.status, 401);

    // 3. Authenticated durable thread handoff from machine-a -> machine-b using bound relay token.
    let fwd_resp = http_request(
        "POST",
        &format!("{base_b}/api/federation/forward"),
        Some(&relay_b_from_a),
        Some(serde_json::json!({
            "kind": "thread_handoff",
            "source_machine": "machine-a",
            "slug": "cross-machine-deploy",
            "title": "Cross-machine release handoff",
            "target": { "agent": "beta@machine-b" },
            "body": "Build artifacts verified on machine-a; ready for machine-b rollout."
        })),
        Duration::from_secs(3),
    )
    .await
    .unwrap();
    assert_eq!(fwd_resp.status, 201, "forward failed: {}", fwd_resp.body);
    let fwd_json: serde_json::Value = serde_json::from_str(&fwd_resp.body).unwrap();
    let handed_thread_id = fwd_json["thread_id"].as_str().unwrap().to_string();

    // Verify durable thread exists and is searchable on Daemon B.
    let search_resp = http_request(
        "GET",
        &format!("{base_b}/api/search?q=rollout"),
        Some(&tok_b),
        None,
        Duration::from_secs(3),
    )
    .await
    .unwrap();
    assert_eq!(search_resp.status, 200);
    let hits: serde_json::Value = serde_json::from_str(&search_resp.body).unwrap();
    assert!(
        hits.as_array()
            .unwrap()
            .iter()
            .any(|h| h["thread_id"] == handed_thread_id),
        "handed-off thread must be indexed in FTS5 on Daemon B: {hits}"
    );

    // Verify live SSE stream on Daemon B received federation events including thread handoff.
    let mut saw_handoff_sse = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        let mut line = String::new();
        let read = tokio::time::timeout(
            Duration::from_millis(400),
            sse_reader.read_line(&mut line),
        )
        .await;
        if let Ok(Ok(n)) = read
            && n > 0
            && line.contains(&handed_thread_id)
        {
            saw_handoff_sse = true;
            break;
        }
    }
    assert!(
        saw_handoff_sse,
        "Daemon B SSE stream must emit event for handed-off thread {handed_thread_id}"
    );

    // 4. Verify 502 error from a failing remote daemon NEVER reflects the remote response body (H6).
    let secret_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let secret_port = secret_listener.local_addr().unwrap().port();
    let secret_srv = tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        if let Ok((mut sock, _)) = secret_listener.accept().await {
            let mut buf = vec![0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let body = "INTERNAL-ADMIN-SECRET=hunter2";
            let resp = format!(
                "HTTP/1.1 500 Internal Server Error\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });
    let reg_err_peer = http_request(
        "POST",
        &format!("{base_a}/api/peers/register"),
        Some(&human_a),
        Some(serde_json::json!({
            "peer": "errpeer@machine-c",
            "endpoint": format!("http://127.0.0.1:{secret_port}"),
            "bearer_token": "pbx_dummy"
        })),
        Duration::from_secs(3),
    )
    .await
    .unwrap();
    assert_eq!(reg_err_peer.status, 200);
    let err_send = http_request(
        "POST",
        &format!("{base_a}/api/peers/send"),
        Some(&tok_a),
        Some(serde_json::json!({
            "from": "alpha@machine-a",
            "to": "errpeer@machine-c",
            "text": "ping"
        })),
        Duration::from_secs(3),
    )
    .await
    .unwrap();
    assert_eq!(err_send.status, 502);
    assert!(
        !err_send.body.contains("INTERNAL-ADMIN-SECRET"),
        "502 must never reflect remote body: {}",
        err_send.body
    );
    assert!(
        err_send.body.contains("500"),
        "502 should still report status code: {}",
        err_send.body
    );
    secret_srv.abort();

    srv_a.abort();
    srv_b.abort();
}

/// A hub with the agents `worker`, `claude` and `relay`, and another hub behind `far@m9` and
/// `claude@m9` that answers each forwarded message with the next status of `answers`.
async fn hub_with_a_remote(answers: &'static [u16]) -> (axum::Router, Arc<AppState>, [String; 3]) {
    let turn = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let remote = axum::Router::new().fallback(move || {
        let status = answers[turn.fetch_add(1, std::sync::atomic::Ordering::SeqCst).min(answers.len() - 1)];
        async move { (StatusCode::from_u16(status).unwrap(), "{}") }
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let _ = axum::serve(listener, remote).await;
    });

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store.issue_token(&Principal::Human { id: "owner".into() }, "web", 1).unwrap();
    let worker = store.issue_token(&Principal::Agent { id: "worker".into() }, "worker", 1).unwrap();
    let claude = store.issue_token(&Principal::Agent { id: "claude".into() }, "claude", 1).unwrap();
    let (_, relay) = store.issue_scoped_token("relay", "m9", "relay", 1).unwrap();
    let tokens = [worker, claude, relay];
    let state = AppState::new(store);
    state.federation.set_allow_local_federation(true);
    let app = router(Arc::clone(&state));
    for (token, body) in [
        (&tokens[0], serde_json::json!({"peer":"worker@m1"})),
        (&tokens[1], serde_json::json!({"peer":"claude@m1"})),
        (&human, serde_json::json!({"peer":"claude@m9","endpoint":endpoint,"bearer_token":"pbx_x"})),
        (&human, serde_json::json!({"peer":"far@m9","endpoint":endpoint,"bearer_token":"pbx_x"})),
    ] {
        let (status, answer) = post_json(&app, "/api/peers/register", token, body).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
    }
    (app, state, tokens)
}

async fn post_json(app: &axum::Router, uri: &str, token: &str, body: serde_json::Value) -> (StatusCode, serde_json::Value) {
    let request = Request::post(uri)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    (response.status(), json_body(response).await)
}

/// Another hub can name its peer without the machine, also when a peer of this hub has that name.
#[tokio::test]
async fn an_answer_with_the_short_name_of_the_asked_remote_peer_reaches_the_asker() {
    let (app, state, [worker, _, relay]) = hub_with_a_remote(&[200]).await;
    let ask = serde_json::json!({"from":"worker@m1","to":"claude@m9","text":"ready?","correlation_id":"r1","wait":false});
    let (status, answer) = post_json(&app, "/api/peers/ask", &worker, ask).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{answer}");
    let reply = |from: &str| serde_json::json!({"kind":"peer_reply","correlation_id":"r1","from":from,"text":"yes"});
    let (status, answer) = post_json(&app, "/api/federation/forward", &relay, reply("claude@m1")).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "the local peer was not asked: {answer}");
    let (status, answer) = post_json(&app, "/api/federation/forward", &relay, reply("claude")).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let activity = state.store.lock().unwrap().query_activity(postbox_store::ActivityFilter::default()).unwrap();
    let recorded = activity.items.iter().find(|row| row.kind == postbox_store::ActivityKind::Reply).unwrap();
    assert_eq!(recorded.from_peer, "claude@m9", "the answer belongs to the peer that was asked");
}

/// The answer to another hub can fail on the way. The peer can then send it again.
#[tokio::test]
async fn an_answer_that_another_hub_did_not_take_can_be_sent_again() {
    let (app, _state, [worker, _, relay]) = hub_with_a_remote(&[500, 401, 403, 408, 429, 200]).await;
    let ask = serde_json::json!({"kind":"peer_ask","correlation_id":"r2","from":"far@m9","to":"worker@m1","text":"ready?"});
    let (status, answer) = post_json(&app, "/api/federation/forward", &relay, ask).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    for (expected, case) in [
        (StatusCode::BAD_GATEWAY, "the other hub fails"),
        (StatusCode::BAD_GATEWAY, "it does not know the token"),
        (StatusCode::BAD_GATEWAY, "the token has no right"),
        (StatusCode::BAD_GATEWAY, "it waited too long"),
        (StatusCode::BAD_GATEWAY, "it gets too many messages"),
        (StatusCode::OK, "the next try arrives"),
        (StatusCode::NOT_FOUND, "the ask has its answer"),
    ] {
        let reply = serde_json::json!({"correlation_id":"r2","from":"worker@m1","text":"yes"});
        let (status, answer) = post_json(&app, "/api/peers/reply", &worker, reply).await;
        assert_eq!(status, expected, "{case}: {answer}");
    }
}

/// The other hub refuses an answer for good when its ask ended. A new try cannot succeed.
#[tokio::test]
async fn an_answer_that_another_hub_refuses_ends_the_ask() {
    let (app, _state, [worker, _, relay]) = hub_with_a_remote(&[404]).await;
    let ask = serde_json::json!({"kind":"peer_ask","correlation_id":"r3","from":"far@m9","to":"worker@m1","text":"ready?"});
    let (status, answer) = post_json(&app, "/api/federation/forward", &relay, ask).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    for expected in [StatusCode::BAD_GATEWAY, StatusCode::NOT_FOUND] {
        let reply = serde_json::json!({"correlation_id":"r3","from":"worker@m1","text":"yes"});
        let (status, answer) = post_json(&app, "/api/peers/reply", &worker, reply).await;
        assert_eq!(status, expected, "{answer}");
    }
}

#[tokio::test]
async fn cli_smoke_help_and_doctor_against_local_daemon() {
    let bin = find_postbox_binary().expect("compiled postbox binary must exist");

    // 1. Verify postbox --help exposes all required subcommands.
    let help = ProcessCommand::new(&bin).arg("--help").output().unwrap();
    assert!(help.status.success(), "postbox --help failed");
    let stdout = String::from_utf8_lossy(&help.stdout);
    for sub in [
        "serve",
        "ping",
        "send",
        "ask",
        "peers",
        "login",
        "approve",
        "token",
        "thread",
        "search",
        "ask-human",
        "publish",
        "doctor",
    ] {
        assert!(
            stdout.contains(sub),
            "expected subcommand `{sub}` in `postbox --help`:\n{stdout}"
        );
    }

    // 2. Spawn a live `--local` daemon on an ephemeral free port with a temp data dir.
    let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = probe.local_addr().unwrap().port();
    drop(probe);

    let dir = tempdir().unwrap();
    let mut daemon = ProcessCommand::new(&bin)
        .arg("--data-dir")
        .arg(dir.path())
        .arg("serve")
        .arg("--local")
        .arg("--addr")
        .arg(format!("127.0.0.1:{port}"))
        .spawn()
        .unwrap();

    // Wait for local.sock and HTTP /healthz to come up.
    let sock = dir.path().join("local.sock");
    let health_url = format!("http://127.0.0.1:{port}/healthz");
    let ready_deadline = std::time::Instant::now() + Duration::from_secs(60);
    let ready = loop {
        if sock.exists()
            && let Ok(r) = http_request("GET", &health_url, None, None, Duration::from_millis(200)).await
            && r.status == 200
        {
            break true;
        }
        if std::time::Instant::now() >= ready_deadline {
            break false;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert!(ready, "local postbox daemon did not become ready in time");

    // 3. Run `postbox doctor --json` against the live local daemon.
    let doctor = ProcessCommand::new(&bin)
        .arg("--data-dir")
        .arg(dir.path())
        .arg("doctor")
        .arg("--server")
        .arg(format!("http://127.0.0.1:{port}"))
        .arg("--json")
        .output()
        .unwrap();
    let _ = daemon.kill();
    let _ = daemon.wait();

    assert!(
        doctor.status.success(),
        "postbox doctor failed: stdout={} stderr={}",
        String::from_utf8_lossy(&doctor.stdout),
        String::from_utf8_lossy(&doctor.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&doctor.stdout).unwrap();
    assert_eq!(report["ok"], true);
    assert_eq!(report["socket"]["ok"], true);
    assert_eq!(report["database"]["ok"], true);
    assert_eq!(report["http"]["ok"], true);
}
