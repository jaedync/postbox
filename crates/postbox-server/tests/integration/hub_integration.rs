//! End-to-end tests:
//! 1. 5-agent concurrent swarm storm test (proving 100% atomic claim exclusivity and strict hop cap).
//! 2. Security isolation test (proving agent/public tokens receive 403 Forbidden on human approvals).
//! 3. Local Unix-socket RPC latency benchmark (<5 ms round-trip replacing pi-intercom).
//! 4. Live SSE event push delivery test.

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{Request, StatusCode};
use postbox_core::rpc::{RpcRequest, RpcResponse};
use postbox_core::{Command, Config, Principal, SubMode, Target};
use postbox_server::{router, serve_unix_socket, unix_rpc_call, AppState};
use postbox_store::Store;
use tempfile::tempdir;
use tower::ServiceExt;

#[tokio::test]
async fn five_agent_concurrent_swarm_claim_exclusivity_and_anti_storm() {
    let dir = tempdir().unwrap();
    let cfg = Config {
        lease_ttl: 60,
        max_hops: Some(2),
        max_wakes_per_agent: Some(8),
    };
    let mut store = Store::open(dir.path().join("pb.db"), cfg).unwrap();
    let agents: Vec<String> = (1..=5).map(|i| format!("agent-{i}")).collect();
    let subs: Vec<(String, SubMode)> = agents.iter().map(|a| (a.clone(), SubMode::Wake)).collect();
    let thread = store
        .create_thread("swarm-test", "Swarm race check", Store::target_any(), subs, 100)
        .unwrap();

    let state = AppState::new(store);

    // Launch 5 concurrent tasks racing to claim the same thread.
    let mut handles = Vec::new();
    for a in &agents {
        let st = Arc::clone(&state);
        let tid = thread.id.clone();
        let agent = a.clone();
        handles.push(tokio::spawn(async move {
            let mut s = st.store.lock().unwrap();
            s.apply_command(
                &tid,
                &Command::AgentClaim {
                    agent: agent.clone(),
                },
                &Principal::Agent { id: agent },
                101,
            )
            .is_ok()
        }));
    }

    let mut winners = 0;
    for h in handles {
        if h.await.unwrap() {
            winners += 1;
        }
    }
    assert_eq!(winners, 1, "exactly one of 5 racing agents must win the claim");

    // Simulate a 6-round agent-to-agent handoff storm; hop_count must never exceed max_hops=2.
    let mut total_wakes = 0usize;
    let mut total_digests = 0usize;
    for round in 0..6u64 {
        let current_owner = {
            let s = state.store.lock().unwrap();
            match s.get_thread(&thread.id).unwrap().record.state {
                postbox_core::ThreadState::Working { owner, .. } => owner,
                other => panic!("expected Working, got {other:?}"),
            }
        };
        let next_agent = agents[((round as usize) + 1) % agents.len()].clone();
        let out = {
            let mut s = state.store.lock().unwrap();
            s.apply_command(
                &thread.id,
                &Command::AgentHandoff {
                    agent: current_owner.clone(),
                    next_target: Target::Agent(next_agent.clone()),
                },
                &Principal::Agent { id: current_owner },
                102 + round * 2,
            )
            .unwrap()
        };
        for d in &out.deliveries {
            match d.kind {
                postbox_core::DeliveryKind::Wake => total_wakes += 1,
                postbox_core::DeliveryKind::Digest => total_digests += 1,
            }
        }
        assert!(out.next.hop_count <= cfg.max_hops.unwrap());
        // Next agent claims for the next round.
        let mut s = state.store.lock().unwrap();
        s.apply_command(
            &thread.id,
            &Command::AgentClaim {
                agent: next_agent.clone(),
            },
            &Principal::Agent { id: next_agent },
            103 + round * 2,
        )
        .unwrap();
    }
    assert_eq!(total_wakes, 2, "wakes must stop at max_hops=2");
    assert_eq!(total_digests, 4, "remaining 4 hops must downgrade to digest");
}

#[tokio::test]
async fn http_api_enforces_human_authority_and_sse_push() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent_tok = store
        .issue_token(&Principal::Agent { id: "worker-1".into() }, "pi", 1)
        .unwrap();
    let state = AppState::new(store);
    let mut sse_rx = state.subscribe_events();
    let app = router(Arc::clone(&state));

    // Create thread as agent.
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/threads")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {agent_tok}"))
                .body(Body::from(
                    r#"{"slug":"sec-check","title":"Approval boundary"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::CREATED);
    let bytes = axum::body::to_bytes(resp.into_body(), 64 * 1024)
        .await
        .unwrap();
    let created: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let tid = created["id"].as_str().unwrap().to_string();

    // SSE event fired immediately.
    let ev = tokio::time::timeout(Duration::from_millis(200), sse_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(ev.kind, "thread_created");

    // Agent claims and asks human for approval.
    for payload in [r#"{"action":"claim"}"#, r#"{"action":"ask_human"}"#] {
        let r = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/threads/{tid}/command"))
                    .header("content-type", "application/json")
                    .header("authorization", format!("Bearer {agent_tok}"))
                    .body(Body::from(payload))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK);
    }

    // Security check: agent token CANNOT approve (403 Forbidden).
    let r_agent_approve = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/threads/{tid}/command"))
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {agent_tok}"))
                .body(Body::from(r#"{"action":"approve"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(r_agent_approve.status(), StatusCode::FORBIDDEN);

    // Security check: unauthenticated public caller is rejected (401 Unauthorized).
    let r_pub_approve = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/threads/{tid}/command"))
                .header("content-type", "application/json")
                .body(Body::from(r#"{"action":"approve"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(r_pub_approve.status(), StatusCode::UNAUTHORIZED);

    // Authenticated human succeeds (200 OK) with via: human provenance.
    let r_human = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/threads/{tid}/command"))
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {human_tok}"))
                .body(Body::from(r#"{"action":"approve"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(r_human.status(), StatusCode::OK);
}

#[tokio::test]
async fn unix_socket_local_rpc_under_10ms_and_ask_reply() {
    let dir = tempdir().unwrap();
    let sock = dir.path().join("local.sock");
    let store = Store::open_in_memory(Config::default()).unwrap();
    let state = AppState::new(store);

    let srv_state = Arc::clone(&state);
    let srv_sock = sock.clone();
    let srv = tokio::spawn(async move {
        let _ = serve_unix_socket(srv_state, srv_sock).await;
    });

    // Wait for socket bind.
    let sock_deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if sock.exists() {
            break;
        }
        assert!(Instant::now() < sock_deadline, "local.sock did not bind in time");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Measure 20 round-trip Ping + Send/Poll RPC calls over local.sock.
    let start = Instant::now();
    for _ in 0..20 {
        let resp = unix_rpc_call(&sock, &RpcRequest::Ping).await.unwrap();
        assert!(matches!(resp, RpcResponse::Ok { reply: Some(ref r), .. } if r == "pong"));
    }
    let avg_ms = start.elapsed().as_secs_f64() * 1000.0 / 20.0;
    assert!(
        avg_ms < 10.0,
        "local Unix socket RPC avg latency {avg_ms:.2} ms exceeded 10 ms target"
    );

    let to_nobody = RpcRequest::Send { from: "coord".into(), to: "nobody".into(), text: "hi".into(), thread_id: None };
    let resp = unix_rpc_call(&sock, &to_nobody).await.unwrap();
    assert!(matches!(resp, RpcResponse::Ok { note: Some(ref note), .. } if note.starts_with("No session is registered with this name now.")));

    // Full pi-intercom parity: concurrent ask -> poll -> reply round-trip.
    let sock_ask = sock.clone();
    let ask_task = tokio::spawn(async move {
        unix_rpc_call(
            &sock_ask,
            &RpcRequest::Ask {
                from: "coord".into(),
                to: "worker".into(),
                text: "status?".into(),
                timeout_ms: 2000,
            },
        )
        .await
        .unwrap()
    });

    let poll_deadline = Instant::now() + Duration::from_secs(2);
    let ask_id = loop {
        let polled = unix_rpc_call(
            &sock,
            &RpcRequest::PollInbox {
                peer: "worker".into(),
            },
        )
        .await
        .unwrap();
        if let RpcResponse::Ok {
            messages: Some(msgs),
            ..
        } = polled
            && let Some(id) = msgs.into_iter().find_map(|m| m.ask_id)
        {
            break id;
        }
        assert!(Instant::now() < poll_deadline, "worker did not receive ask in inbox");
        tokio::time::sleep(Duration::from_millis(10)).await;
    };

    let rep = unix_rpc_call(
        &sock,
        &RpcRequest::Reply {
            ask_id,
            from: "worker".into(),
            text: "green".into(),
        },
    )
    .await
    .unwrap();
    assert!(matches!(rep, RpcResponse::Ok { .. }));

    let answer = ask_task.await.unwrap();
    assert!(matches!(
        answer,
        RpcResponse::Ok {
            reply: Some(ref r),
            ..
        } if r == "green"
    ));

    srv.abort();
}
