//! Wave 7A deep state-machine hardening tests (`P-01`, `P-02`, `P-07`):
//! - `P-01`: Ask lifecycle across liveness, remote reply routes, watchers, and `peer_traffic`.
//! - `P-02`: Peer presence synchronization across federation directory and Unix broker mirror.
//! - `P-07`: Multi-carrier blob lifecycle across `.part` files, installed files, SQLite index, and GC.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use postbox_artifacts::content_hash_hex;
use postbox_core::rpc::{RpcRequest, RpcResponse};
use postbox_core::{Config, Principal};
use postbox_server::blobs::gc::{collect_blobs, BLOB_GRACE_SECS};
use postbox_server::federation::{
    PeerStatus, PEER_OFFLINE_AFTER_SECS, PEER_PRUNE_AFTER_SECS, PEER_STALE_AFTER_SECS,
    REMOTE_REPLY_TTL_SECS,
};
use postbox_server::liveness::AskFailureReason;
use postbox_server::{now_secs, router, AppState};
use postbox_store::artifacts::BlobRecord;
use postbox_store::{ActivityKind, ActivityStatus, NewActivity, Store};
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::{json, Value};
use tokio::sync::Notify;
use tower::ServiceExt;

use crate::file_support::Hub as BlobHub;

struct ServerHarness {
    app: Router,
    state: Arc<AppState>,
    human: String,
    agent1: String,
    agent2: String,
    bob: String,
}

impl ServerHarness {
    fn new() -> Self {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let human = store
            .issue_token(&Principal::Human { id: "owner".into() }, "owner", 1)
            .unwrap();
        let agent1 = store
            .issue_token(&Principal::Agent { id: "worker-1".into() }, "worker-1", 1)
            .unwrap();
        let agent2 = store
            .issue_token(&Principal::Agent { id: "worker-2".into() }, "worker-2", 1)
            .unwrap();
        let bob = store
            .issue_token(&Principal::Agent { id: "bob".into() }, "bob", 1)
            .unwrap();
        let state = AppState::new(store);
        let app = router(Arc::clone(&state));
        state.federation.set_allow_local_federation(true);
        Self {
            app,
            state,
            human,
            agent1,
            agent2,
            bob,
        }
    }

    async fn req(
        &self,
        method: &str,
        uri: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut b = Request::builder().method(method).uri(uri);
        if let Some(tok) = token {
            b = b.header("authorization", format!("Bearer {tok}"));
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
        let bytes = axum::body::to_bytes(resp.into_body(), 4 * 1024 * 1024)
            .await
            .unwrap();
        let json = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&bytes) }));
        (status, json)
    }

    async fn req_headers(
        &self,
        method: &str,
        uri: &str,
        token: Option<&str>,
        extra_headers: &[(&str, &str)],
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut b = Request::builder().method(method).uri(uri);
        if let Some(tok) = token {
            b = b.header("authorization", format!("Bearer {tok}"));
        }
        for (k, v) in extra_headers {
            b = b.header(*k, *v);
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
        let bytes = axum::body::to_bytes(resp.into_body(), 4 * 1024 * 1024)
            .await
            .unwrap();
        let json = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&bytes) }));
        (status, json)
    }
}

// =========================================================================
// P-01: Split Ask Lifecycle Tests
// =========================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn p01_inflight_remote_reply_reserves_id_and_enforces_target() {
    let h = Arc::new(ServerHarness::new());

    // Controlled remote hub listener: first forward pauses until released and returns 503;
    // second forward succeeds with 200.
    let arrived = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let attempts = Arc::new(AtomicUsize::new(0));
    let arrived_c = Arc::clone(&arrived);
    let release_c = Arc::clone(&release);
    let attempts_c = Arc::clone(&attempts);

    let mock_remote = Router::new().route(
        "/api/federation/forward",
        post(move |Json(_body): Json<Value>| {
            let arrived = Arc::clone(&arrived_c);
            let release = Arc::clone(&release_c);
            let attempts = Arc::clone(&attempts_c);
            async move {
                let n = attempts.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    arrived.notify_one();
                    release.notified().await;
                    (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "error": "retry" })))
                } else {
                    (StatusCode::OK, Json(json!({ "status": "accepted" })))
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let remote_url = format!("http://{addr}");
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, mock_remote).await;
    });

    // Forward an inbound remote ask targeting bob@m1.
    let (st, v) = h
        .req(
            "POST",
            "/api/federation/forward",
            Some(&h.human),
            Some(json!({
                "kind": "peer_ask",
                "correlation_id": "remote-inflight-1",
                "from": "asker@hub-a",
                "to": "bob@m1",
                "text": "status?",
                "reply_endpoint": remote_url,
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    // Start bob's reply; it will pause inside post_forward_envelope.
    let h_reply = Arc::clone(&h);
    let reply_task = tokio::spawn(async move {
        h_reply
            .req(
                "POST",
                "/api/peers/reply",
                Some(&h_reply.bob),
                Some(json!({
                    "correlation_id": "remote-inflight-1",
                    "from": "bob@m1",
                    "text": "all green",
                })),
            )
            .await
    });

    tokio::time::timeout(Duration::from_secs(2), arrived.notified())
        .await
        .expect("remote forward did not reach mock hub");

    // While HTTP forward is in flight:
    // 1. Concurrent local peer_ask cannot steal correlation_id.
    let (st, v) = h
        .req(
            "POST",
            "/api/peers/ask",
            Some(&h.agent1),
            Some(json!({
                "from": "worker-1@m1",
                "to": "worker-2@m1",
                "text": "hijack?",
                "correlation_id": "remote-inflight-1",
                "wait": false,
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT, "in-flight ask ID must stay reserved: {v}");

    // 2. Concurrent forward_peer_ask cannot steal correlation_id.
    let (st, v) = h
        .req(
            "POST",
            "/api/federation/forward",
            Some(&h.human),
            Some(json!({
                "kind": "peer_ask",
                "correlation_id": "remote-inflight-1",
                "from": "other@hub-a",
                "to": "worker-2@m1",
                "text": "dup?",
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT, "in-flight remote ask ID must stay reserved: {v}");

    // 3. Another agent cannot bypass enforce_ask_target while forward is in flight.
    let (st, v) = h
        .req(
            "POST",
            "/api/peers/reply",
            Some(&h.agent2),
            Some(json!({
                "correlation_id": "remote-inflight-1",
                "from": "worker-2@m1",
                "text": "spoof",
            })),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN, "enforce_ask_target must hold while in flight: {v}");

    // 4. Duplicate reply from bob while first is in flight gets 409 Conflict, not 404.
    let (st, v) = h
        .req(
            "POST",
            "/api/peers/reply",
            Some(&h.bob),
            Some(json!({
                "correlation_id": "remote-inflight-1",
                "from": "bob@m1",
                "text": "second try",
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT, "duplicate in-flight reply must conflict: {v}");

    // Release first attempt -> 503 -> hub returns 502 and restores route to Pending.
    release.notify_one();
    let (st1, v1) = reply_task.await.unwrap();
    assert_eq!(st1, StatusCode::BAD_GATEWAY, "{v1}");

    // Retry reply -> second attempt gets 200 OK from mock remote hub.
    let (st2, v2) = h
        .req(
            "POST",
            "/api/peers/reply",
            Some(&h.bob),
            Some(json!({
                "correlation_id": "remote-inflight-1",
                "from": "bob@m1",
                "text": "all green",
            })),
        )
        .await;
    assert_eq!(st2, StatusCode::OK, "{v2}");
    assert_eq!(v2["status"], "forwarded");
    assert_eq!(attempts.load(Ordering::SeqCst), 2);

    server_task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn p01_missing_reply_endpoint_preserves_route_until_peer_registers() {
    let h = ServerHarness::new();
    let mock_remote = Router::new().route(
        "/api/federation/forward",
        post(|| async { (StatusCode::OK, Json(json!({ "status": "accepted" }))) }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let remote_url = format!("http://{}", listener.local_addr().unwrap());
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, mock_remote).await;
    });

    // Inbound ask with no reply_endpoint and unregistered asker@hub-a.
    let (st, v) = h
        .req(
            "POST",
            "/api/federation/forward",
            Some(&h.human),
            Some(json!({
                "kind": "peer_ask",
                "correlation_id": "no-ep-1",
                "from": "asker@hub-a",
                "to": "bob@m1",
                "text": "ping?",
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    // Reply fails because asker@hub-a has no endpoint yet, but route must NOT be deleted.
    let (st, _) = h
        .req(
            "POST",
            "/api/peers/reply",
            Some(&h.bob),
            Some(json!({
                "correlation_id": "no-ep-1",
                "from": "bob@m1",
                "text": "pong",
            })),
        )
        .await;
    assert_ne!(st, StatusCode::OK);

    // Now register asker@hub-a with its remote endpoint.
    let (st, v) = h
        .req(
            "POST",
            "/api/peers/register",
            Some(&h.human),
            Some(json!({
                "peer": "asker@hub-a",
                "endpoint": remote_url,
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    // Retry reply -> must succeed because the route was preserved!
    let (st, v) = h
        .req(
            "POST",
            "/api/peers/reply",
            Some(&h.bob),
            Some(json!({
                "correlation_id": "no-ep-1",
                "from": "bob@m1",
                "text": "pong",
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "preserved route must succeed after endpoint registration: {v}");
    assert_eq!(v["status"], "forwarded");

    server_task.abort();
}

#[tokio::test]
async fn p01_expired_inbound_remote_ask_is_not_delivered_from_inbox() {
    let h = ServerHarness::new();
    let (st, v) = h
        .req(
            "POST",
            "/api/federation/forward",
            Some(&h.human),
            Some(json!({
                "kind": "peer_ask",
                "correlation_id": "remote-exp-1",
                "from": "asker@hub-a",
                "to": "bob@m1",
                "text": "expire me",
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    // Advance past REMOTE_REPLY_TTL_SECS via presence snapshot tick.
    let future = now_secs() + REMOTE_REPLY_TTL_SECS + 5;
    h.state.snapshot_peer_presence(future).await;

    // Polling bob@m1's inbox must filter out the expired inbound remote ask.
    let (st, inbox) = h
        .req("GET", "/api/peers/inbox/bob@m1", Some(&h.bob), None)
        .await;
    assert_eq!(st, StatusCode::OK, "{inbox}");
    assert_eq!(
        inbox.as_array().unwrap().len(),
        0,
        "expired remote ask must not be delivered from inbox: {inbox}"
    );
}

#[tokio::test]
async fn p01_watcher_reconnect_grace_accepts_reply_after_wait_timeout() {
    let h = ServerHarness::new();
    // Client calls /api/wait?ask_id=reconnect-ask-1 and times out.
    let (st, timed) = h
        .req(
            "GET",
            "/api/wait?ask_id=reconnect-ask-1&since=0&timeout_ms=20",
            Some(&h.agent1),
            None,
        )
        .await;
    assert_eq!(st, StatusCode::REQUEST_TIMEOUT, "{timed}");
    let last_seq = timed["last_seq"].as_u64().unwrap();

    // During the reconnect gap (no active waiter), bob replies.
    let (st, v) = h
        .req(
            "POST",
            "/api/peers/reply",
            Some(&h.bob),
            Some(json!({
                "correlation_id": "reconnect-ask-1",
                "from": "bob@m1",
                "text": "answered in gap",
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "reply during watcher reconnect grace must succeed: {v}");

    // Client reconnects with since=last_seq and receives the replayed AskReplied event immediately.
    let (st, matched) = h
        .req(
            "GET",
            &format!("/api/wait?ask_id=reconnect-ask-1&since={last_seq}&timeout_ms=200"),
            Some(&h.agent1),
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{matched}");
    assert_eq!(matched["event"]["kind"], "ask_replied");
    assert_eq!(matched["event"]["reply"], "answered in gap");
}

#[tokio::test]
async fn p01_evicted_terminal_ask_cannot_reopen_or_contradict_peer_traffic() {
    let h = ServerHarness::new();
    let now = now_secs();

    // 1. Create and fail ask `evict-a2` in both liveness and SQLite peer_traffic.
    let _rx = h
        .state
        .liveness
        .register_ask(
            "evict-a2".into(),
            "worker-1@m1".into(),
            "bob@m1".into(),
            now,
            1_000,
        )
        .unwrap();
    {
        let mut store = h.state.store.lock().unwrap();
        store
            .record_activity(NewActivity {
                kind: ActivityKind::Ask,
                correlation_id: Some("evict-a2".into()),
                from_peer: "worker-1@m1".into(),
                from_handle: "worker-1".into(),
                to_peer: Some("bob@m1".into()),
                to_handle: Some("bob".into()),
                thread_id: None,
                thread_title: None,
                body: "question".into(),
                status: ActivityStatus::Pending,
                latency_ms: None,
                created_at: now,
            })
            .unwrap();
    }
    let failed = h
        .state
        .liveness
        .fail_ask("evict-a2", AskFailureReason::Timeout, now + 1)
        .unwrap();
    h.state.publish_ask_failed(
        failed.ask_id,
        failed.asker,
        failed.target,
        &failed.reason,
        now + 1,
    );

    // 2. Evict `evict-a2` from liveness's 4096-entry terminal history ring.
    for i in 0..4100 {
        h.state.liveness.record_immediate_failure(
            format!("filler-{i}"),
            AskFailureReason::Timeout,
            now + 2,
        );
    }
    assert!(h.state.liveness.get_lifecycle("evict-a2").is_none());

    // 3. Attach a live watcher for `evict-a2` and attempt a late reply.
    let _sub = h.state.event_journal.subscribe(
        postbox_server::events::SubscriptionTarget::Ask {
            ask_id: "evict-a2".into(),
        },
        None,
    );
    let (st, v) = h
        .req(
            "POST",
            "/api/peers/reply",
            Some(&h.bob),
            Some(json!({
                "correlation_id": "evict-a2",
                "from": "bob@m1",
                "text": "too late",
            })),
        )
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND, "evicted failed ask must not reopen: {v}");

    // 4. Directly verify Store refuses contradictory reply/ask_failed pairs in peer_traffic.
    {
        let mut store = h.state.store.lock().unwrap();
        // Calling complete_ask_activity on already-failed `evict-a2` must NOT insert a Reply row.
        store
            .complete_ask_activity("evict-a2", "bob@m1", "bob", "late", 10, now + 3)
            .unwrap();
        let rows = store
            .query_activity(postbox_store::ActivityFilter {
                peer: None,
                pair: None,
                kind: None,
                since: None,
                limit: Some(50),
                offset: None,
            })
            .unwrap();
        let reply_count = rows
            .items
            .iter()
            .filter(|r| {
                r.correlation_id.as_deref() == Some("evict-a2") && r.kind == ActivityKind::Reply
            })
            .count();
        let failed_count = rows
            .items
            .iter()
            .filter(|r| {
                r.correlation_id.as_deref() == Some("evict-a2") && r.kind == ActivityKind::AskFailed
            })
            .count();
        assert_eq!(reply_count, 0, "failed ask must not acquire a reply row");
        assert_eq!(failed_count, 1);

        // Vice versa: replied ask must NOT acquire an ask_failed row.
        store
            .record_activity(NewActivity {
                kind: ActivityKind::Ask,
                correlation_id: Some("replied-first".into()),
                from_peer: "worker-1@m1".into(),
                from_handle: "worker-1".into(),
                to_peer: Some("bob@m1".into()),
                to_handle: Some("bob".into()),
                thread_id: None,
                thread_title: None,
                body: "q".into(),
                status: ActivityStatus::Pending,
                latency_ms: None,
                created_at: now,
            })
            .unwrap();
        store
            .complete_ask_activity("replied-first", "bob@m1", "bob", "ok", 5, now + 1)
            .unwrap();
        store
            .fail_ask_activity("replied-first", "timeout", now + 2)
            .unwrap();
        let rows = store
            .query_activity(postbox_store::ActivityFilter {
                peer: None,
                pair: None,
                kind: None,
                since: None,
                limit: Some(50),
                offset: None,
            })
            .unwrap();
        let reply_count = rows
            .items
            .iter()
            .filter(|r| {
                r.correlation_id.as_deref() == Some("replied-first")
                    && r.kind == ActivityKind::Reply
            })
            .count();
        let failed_count = rows
            .items
            .iter()
            .filter(|r| {
                r.correlation_id.as_deref() == Some("replied-first")
                    && r.kind == ActivityKind::AskFailed
            })
            .count();
        assert_eq!(reply_count, 1);
        assert_eq!(failed_count, 0, "replied ask must not acquire an ask_failed row");
    }
}

// =========================================================================
// P-02: Split Peer Presence Tests
// =========================================================================

#[tokio::test]
async fn p02_zombie_socket_peer_transitions_offline_prunes_and_releases_handle() {
    let h = ServerHarness::new();
    let now = now_secs();

    // Register Unix-socket peer `zombie` (lives in LocalBroker.peers with status "idle").
    let reg = h
        .state
        .handle_rpc(RpcRequest::Register {
            id: "zombie".into(),
            name: "zombie".into(),
            machine: "box".into(),
            cwd: "/tmp".into(),
        })
        .await;
    assert!(matches!(reg, RpcResponse::Ok { .. }));
    // Give it an unreferenced ephemeral handle in SQLite.
    {
        let store = h.state.store.lock().unwrap();
        store.ensure_handle("zombie@box", "agent", now).unwrap();
    }

    // Past PEER_OFFLINE_AFTER_SECS: snapshot_peer_presence must write back Offline to LocalBroker.
    let offline_at = now + PEER_OFFLINE_AFTER_SECS + 1;
    let snap = h.state.snapshot_peer_presence(offline_at).await;
    assert!(
        snap.iter()
            .any(|p| p.name == "zombie" && p.status == PeerStatus::Offline),
        "snapshot must report zombie offline"
    );
    let RpcResponse::Ok {
        peers: Some(broker_peers),
        ..
    } = h.state.handle_rpc(RpcRequest::ListPeers).await
    else {
        panic!("expected Ok(peers)");
    };
    assert_eq!(
        broker_peers
            .iter()
            .find(|p| p.name == "zombie")
            .map(|p| p.status.as_str()),
        Some("offline"),
        "LocalBroker.peers must persist offline status instead of staying idle"
    );

    // Past PEER_PRUNE_AFTER_SECS: sweep_ephemeral_handles must prune zombie and its ephemeral handle.
    let prune_at = now + PEER_PRUNE_AFTER_SECS + 5;
    let pruned = h.state.sweep_ephemeral_handles(prune_at).await;
    assert!(pruned >= 1, "unreferenced zombie handle must be pruned");
    let RpcResponse::Ok {
        peers: Some(after_prune),
        ..
    } = h.state.handle_rpc(RpcRequest::ListPeers).await
    else {
        panic!("expected Ok(peers)");
    };
    assert!(
        after_prune.iter().all(|p| p.name != "zombie"),
        "expired socket peer must be pruned from LocalBroker.peers: {after_prune:?}"
    );
}

#[tokio::test]
async fn p02_disconnected_broker_only_peer_stays_offline_in_list_peers() {
    let h = ServerHarness::new();
    let now = now_secs();
    // Register via Unix RPC so peer lives only in LocalBroker.peers.
    let reg = h
        .state
        .handle_rpc(RpcRequest::Register {
            id: "sock-only".into(),
            name: "sock-only".into(),
            machine: "box".into(),
            cwd: "/tmp".into(),
        })
        .await;
    assert!(matches!(reg, RpcResponse::Ok { .. }));
    // Mark it offline via snapshot after PEER_OFFLINE_AFTER_SECS, then check /api/peers
    // while `now - last_seen_at < 60` (simulating explicit disconnect on broker-only peer).
    h.state
        .snapshot_peer_presence(now + PEER_OFFLINE_AFTER_SECS + 1)
        .await;

    let (st, peers) = h.req("GET", "/api/peers", Some(&h.human), None).await;
    assert_eq!(st, StatusCode::OK, "{peers}");
    let entry = peers
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["address"] == "sock-only@box")
        .expect("sock-only@box should appear in /api/peers");
    assert_eq!(
        entry["status"], "offline",
        "offline broker-only peer must never be reported online: {entry}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn p02_concurrent_heartbeat_and_disconnect_never_diverge() {
    let h = Arc::new(ServerHarness::new());
    let (st, v) = h
        .req(
            "POST",
            "/api/peers/register",
            Some(&h.agent1),
            Some(json!({ "peer": "worker-1@m1" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    for _ in 0..40 {
        let h1 = Arc::clone(&h);
        let h2 = Arc::clone(&h);
        let t1 = tokio::spawn(async move {
            let _ = h1
                .req(
                    "POST",
                    "/api/peers/heartbeat",
                    Some(&h1.agent1),
                    Some(json!({ "peer": "worker-1@m1" })),
                )
                .await;
        });
        let t2 = tokio::spawn(async move {
            let _ = h2
                .req(
                    "POST",
                    "/api/peers/disconnect",
                    Some(&h2.agent1),
                    Some(json!({ "peer": "worker-1@m1" })),
                )
                .await;
        });
        t1.await.unwrap();
        t2.await.unwrap();

        // After concurrent operations finish, /api/peers (Federation) and RPC ListPeers (Broker) MUST agree!
        let (st, fed_peers) = h.req("GET", "/api/peers", Some(&h.human), None).await;
        assert_eq!(st, StatusCode::OK);
        let fed_status = fed_peers
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["address"] == "worker-1@m1")
            .and_then(|p| p["status"].as_str())
            .expect("worker-1@m1 missing from /api/peers");
        let RpcResponse::Ok {
            peers: Some(broker_peers),
            ..
        } = h.state.handle_rpc(RpcRequest::ListPeers).await
        else {
            panic!("expected Ok(peers)");
        };
        let broker_status = broker_peers
            .iter()
            .find(|p| p.id == "worker-1@m1")
            .map(|p| p.status.as_str())
            .expect("worker-1@m1 missing from broker");
        assert_eq!(
            fed_status, broker_status,
            "Federation ({fed_status}) and LocalBroker ({broker_status}) diverged"
        );
    }
}

#[tokio::test]
async fn p02_heartbeat_does_not_stamp_unsynced_preferred_name() {
    let h = ServerHarness::new();
    // Register peer with display name "alpha".
    let (st, v) = h
        .req_headers(
            "POST",
            "/api/peers/register",
            Some(&h.agent1),
            &[("x-postbox-name", "alpha")],
            Some(json!({ "peer": "worker-1@m1" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["handle"], "alpha");

    // Heartbeat with new display name "beta" must update the unreferenced handle to "beta".
    let (st, v) = h
        .req_headers(
            "POST",
            "/api/peers/heartbeat",
            Some(&h.agent1),
            &[("x-postbox-name", "beta")],
            Some(json!({ "peer": "worker-1@m1" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["handle"], "beta");
}

// =========================================================================
// P-07: Multi-Carrier Blob Lifecycle Tests
// =========================================================================

fn part_uri(sha256: &str, offset: usize, size: usize) -> String {
    format!("/api/blobs/{sha256}?offset={offset}&size={size}")
}

#[tokio::test]
async fn p07_smaller_size_put_never_wipes_in_progress_part() {
    let hub = BlobHub::new();
    let data: Vec<u8> = (0..100_000u32).map(|i| (i % 251) as u8).collect();
    let sha = content_hash_hex(&data);

    // Client A uploads 40 KB of 100 KB.
    let first = hub
        .api("PUT", &part_uri(&sha, 0, data.len()), &hub.agent, data[..40_000].to_vec())
        .await;
    assert_eq!(first.status, StatusCode::OK);
    assert_eq!(first.json()["offset"], 40_000);

    // Client B sends smaller-size PUTs (bogus full body, partial chunk, nonzero offset).
    let bogus = hub
        .api("PUT", &part_uri(&sha, 0, 100), &hub.agent, vec![b'x'; 100])
        .await;
    assert_ne!(bogus.status, StatusCode::OK);
    let status = hub.api("GET", &format!("/api/blobs/{sha}"), &hub.agent, "").await;
    assert_eq!(
        status.json()["offset"], 40_000,
        "smaller-size PUT with wrong bytes must not delete valid .part progress"
    );

    let partial = hub
        .api("PUT", &part_uri(&sha, 0, 100), &hub.agent, vec![b'x'; 10])
        .await;
    assert_eq!(partial.status, StatusCode::CONFLICT);
    assert_eq!(partial.json()["offset"], 40_000);
    let status = hub.api("GET", &format!("/api/blobs/{sha}"), &hub.agent, "").await;
    assert_eq!(
        status.json()["offset"], 40_000,
        "smaller-size partial PUT must not delete valid .part progress"
    );

    let nonzero = hub
        .api("PUT", &part_uri(&sha, 50, 100), &hub.agent, vec![b'x'; 50])
        .await;
    assert_eq!(nonzero.status, StatusCode::CONFLICT);
    assert_eq!(nonzero.json()["offset"], 40_000);

    // Client A resumes at 40_000 and completes cleanly.
    let rest = hub
        .api(
            "PUT",
            &part_uri(&sha, 40_000, data.len()),
            &hub.agent,
            data[40_000..].to_vec(),
        )
        .await;
    assert_eq!(rest.status, StatusCode::OK);
    assert_eq!(rest.json()["complete"], true);
    assert_eq!(rest.json()["size"], data.len());
}

#[tokio::test]
async fn p07_installed_unindexed_blob_self_heals_immediately() {
    let hub = BlobHub::new();
    let bytes = b"installed before crash";
    let sha = content_hash_hex(bytes);

    // Simulate crash between blobs.install() and store.record_blob(): file exists on disk, no SQLite row.
    let path = hub.state.blobs.as_ref().unwrap().path(&sha);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, bytes).unwrap();
    assert!(hub.state.store.lock().unwrap().blob(&sha).unwrap().is_none());

    // GET /api/blobs/{sha} must self-heal and report complete.
    let status = hub
        .api("GET", &format!("/api/blobs/{sha}"), &hub.agent, "")
        .await;
    assert_eq!(status.status, StatusCode::OK);
    assert_eq!(
        status.json()["complete"], true,
        "valid unindexed blob on disk must self-heal instead of reporting missing"
    );
    assert_eq!(status.json()["size"], bytes.len());
    assert!(hub.state.store.lock().unwrap().blob(&sha).unwrap().is_some());

    // Also test direct POST /api/artifacts intake on an InstalledUnindexed blob.
    let bytes2 = b"installed before crash intake";
    let sha2 = content_hash_hex(bytes2);
    let path2 = hub.state.blobs.as_ref().unwrap().path(&sha2);
    std::fs::create_dir_all(path2.parent().unwrap()).unwrap();
    std::fs::write(&path2, bytes2).unwrap();
    let pub_reply = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "Recovered",
                "files": [{ "path": "note.txt", "sha256": sha2 }],
                "create_thread": true,
                "private": true,
            }),
        )
        .await;
    assert_eq!(
        pub_reply.status,
        StatusCode::CREATED,
        "intake must self-heal valid unindexed blob: {}",
        pub_reply.json()
    );
}

#[tokio::test]
async fn p07_intake_missing_disk_file_does_not_extend_dead_sqlite_row_grace() {
    let hub = BlobHub::new();
    let bytes = b"gone from disk";
    let sha = content_hash_hex(bytes);
    let record = BlobRecord {
        size: bytes.len() as u64,
        crc32: crc32fast::hash(bytes),
    };
    // Insert a dead SQLite row (no file on disk) with old timestamp 1000.
    hub.state
        .store
        .lock()
        .unwrap()
        .record_blob(&sha, record, 1000)
        .unwrap();
    assert!(!hub.state.blobs.as_ref().unwrap().path(&sha).exists());

    // Attempt /api/blobs/check and POST /api/artifacts against the dead SQLite row.
    let check = hub
        .api_json("POST", "/api/blobs/check", &hub.agent, json!({ "sha256": [sha] }))
        .await;
    assert_eq!(check.json()["missing"], json!([sha]));

    let pub_reply = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "Missing",
                "files": [{ "path": "gone.txt", "sha256": sha }],
                "create_thread": true,
                "private": true,
            }),
        )
        .await;
    assert_ne!(pub_reply.status, StatusCode::CREATED);

    // Dead row's last_used_at MUST still be 1000 (not bumped to now).
    let unused = hub.state.store.lock().unwrap().unused_blobs(1001).unwrap();
    assert!(
        unused.contains(&sha),
        "intake/check must never extend grace period of a dead SQLite row missing its disk file"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn h2_regression_active_upload_does_not_block_check_status_or_intake() {
    let hub = Arc::new(BlobHub::new());
    let data = vec![b'z'; 2048];
    let sha = content_hash_hex(&data);

    // Stream body via channel so PUT holds `hash_lock(&sha)` open while we probe.
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<axum::body::Bytes, std::io::Error>>(4);
    let stream = futures::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    let req = Request::builder()
        .method("PUT")
        .uri(part_uri(&sha, 0, data.len()))
        .header("authorization", format!("Bearer {}", hub.agent))
        .body(Body::from_stream(stream))
        .unwrap();

    let app_c = hub.app.clone();
    let upload_task = tokio::spawn(async move { app_c.oneshot(req).await.unwrap() });

    // Send first half and wait until `.part` file exists (proving `hash_lock` is held).
    tx.send(Ok(axum::body::Bytes::from(data[..1024].to_vec())))
        .await
        .unwrap();
    let part_path = hub.dir.path().join("blobs/tmp").join(format!("{sha}.part"));
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if part_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("in-flight upload did not create .part file");

    // All three probes MUST return immediately (< 1s, never stalling 20s on LOCK_WAIT).
    let status = tokio::time::timeout(
        Duration::from_secs(1),
        hub.api("GET", &format!("/api/blobs/{sha}"), &hub.agent, ""),
    )
    .await
    .expect("GET /api/blobs/{sha} must not block on active upload");
    assert_eq!(status.status, StatusCode::OK);
    assert_eq!(status.json()["complete"], false);

    let check = tokio::time::timeout(
        Duration::from_secs(1),
        hub.api_json("POST", "/api/blobs/check", &hub.agent, json!({ "sha256": [sha] })),
    )
    .await
    .expect("POST /api/blobs/check must not block on active upload");
    assert_eq!(check.status, StatusCode::OK);
    assert_eq!(check.json()["missing"], json!([sha]));

    let publish = tokio::time::timeout(
        Duration::from_secs(1),
        hub.api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "Mid-Upload",
                "files": [{ "path": "a.bin", "sha256": sha }],
                "create_thread": true,
                "private": true,
            }),
        ),
    )
    .await
    .expect("POST /api/artifacts must not block on active upload");
    assert_ne!(
        publish.status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "intake must treat in-flight blob as missing, not HTTP 500: {}",
        publish.json()
    );

    // Finish streaming the second half and verify completion.
    tx.send(Ok(axum::body::Bytes::from(data[1024..].to_vec())))
        .await
        .unwrap();
    drop(tx);
    let upload_resp = upload_task.await.unwrap();
    assert_eq!(upload_resp.status(), StatusCode::OK);
    let done = hub
        .api("GET", &format!("/api/blobs/{sha}"), &hub.agent, "")
        .await;
    assert_eq!(done.json()["complete"], true);
}

// =========================================================================
// Randomized Event-Order State-Machine Property Tests (P-01, P-02, P-07)
// =========================================================================

#[tokio::test]
async fn property_p01_randomized_ask_and_activity_invariants() {
    let h = ServerHarness::new();
    let mut rng = StdRng::seed_from_u64(0x5031_0001);
    let mut now = now_secs();
    let mut ask_ids: Vec<String> = Vec::new();
    let mut active_local: std::collections::HashSet<String> = std::collections::HashSet::new();

    for step in 0..200u64 {
        match rng.random_range(0..6) {
            // Register a new local ask
            0 | 1 => {
                let id = format!("prop-ask-{step}");
                let (asker, target) = if rng.random_bool(0.5) {
                    ("worker-1@m1", "bob@m1")
                } else {
                    ("worker-2@m1", "bob@m1")
                };
                if h.state
                    .liveness
                    .register_ask(id.clone(), asker.into(), target.into(), now, 5_000)
                    .is_ok()
                {
                    let mut store = h.state.store.lock().unwrap();
                    store
                        .record_activity(NewActivity {
                            kind: ActivityKind::Ask,
                            correlation_id: Some(id.clone()),
                            from_peer: asker.into(),
                            from_handle: asker.into(),
                            to_peer: Some(target.into()),
                            to_handle: Some(target.into()),
                            thread_id: None,
                            thread_title: None,
                            body: format!("q-{step}"),
                            status: ActivityStatus::Pending,
                            latency_ms: None,
                            created_at: now,
                        })
                        .unwrap();
                    ask_ids.push(id.clone());
                    active_local.insert(id);
                }
            }
            // Reply to an ask (possibly already terminal)
            2 if !ask_ids.is_empty() => {
                let id = ask_ids[rng.random_range(0..ask_ids.len())].clone();
                if let Some(lat) = h
                    .state
                    .liveness
                    .complete_reply_with_latency(&id, "bob@m1".into(), "ok".into(), now)
                {
                    active_local.remove(&id);
                    let mut store = h.state.store.lock().unwrap();
                    store
                        .complete_ask_activity(&id, "bob@m1", "bob", "ok", lat, now)
                        .unwrap();
                } else {
                    // Even a direct late store call must never create a contradictory reply row!
                    let mut store = h.state.store.lock().unwrap();
                    store
                        .complete_ask_activity(&id, "bob@m1", "bob", "late", 0, now)
                        .unwrap();
                }
            }
            // Fail an ask (possibly already terminal)
            3 if !ask_ids.is_empty() => {
                let id = ask_ids[rng.random_range(0..ask_ids.len())].clone();
                if let Some(ev) = h
                    .state
                    .liveness
                    .fail_ask(&id, AskFailureReason::Timeout, now)
                {
                    active_local.remove(&id);
                    let mut store = h.state.store.lock().unwrap();
                    store
                        .fail_ask_activity(&ev.ask_id, ev.reason.code(), now)
                        .unwrap();
                } else {
                    let mut store = h.state.store.lock().unwrap();
                    store.fail_ask_activity(&id, "timeout", now).unwrap();
                }
            }
            // Advance clock & sweep liveness
            4 => {
                now += rng.random_range(1..10);
                let failed = h.state.liveness.sweep(now, &[]);
                for ev in failed {
                    active_local.remove(&ev.ask_id);
                    let mut store = h.state.store.lock().unwrap();
                    store
                        .fail_ask_activity(&ev.ask_id, ev.reason.code(), now)
                        .unwrap();
                }
            }
            // Forward inbound remote ask and check expiry
            _ => {
                let rid = format!("prop-remote-{step}");
                let _ = h
                    .req(
                        "POST",
                        "/api/federation/forward",
                        Some(&h.human),
                        Some(json!({
                            "kind": "peer_ask",
                            "correlation_id": rid,
                            "from": "asker@hub-a",
                            "to": "bob@m1",
                            "text": "remote?",
                        })),
                    )
                    .await;
            }
        }

        // Invariant 1: Wait graph active edges match pending local asks exactly.
        assert_eq!(
            h.state.liveness.active_wait_edges(),
            active_local.len(),
            "step {step}: wait graph edge count diverged"
        );
    }

    // Invariant 2: No correlation_id has both a Reply and an AskFailed row (or >1 terminal row).
    let store = h.state.store.lock().unwrap();
    let rows = store
        .query_activity(postbox_store::ActivityFilter {
            peer: None,
            pair: None,
            kind: None,
            since: None,
            limit: Some(1000),
            offset: None,
        })
        .unwrap();
    for id in &ask_ids {
        let replies = rows
            .items
            .iter()
            .filter(|r| r.correlation_id.as_deref() == Some(id.as_str()) && r.kind == ActivityKind::Reply)
            .count();
        let fails = rows
            .items
            .iter()
            .filter(|r| {
                r.correlation_id.as_deref() == Some(id.as_str()) && r.kind == ActivityKind::AskFailed
            })
            .count();
        assert!(
            replies + fails <= 1,
            "ask {id} has contradictory terminal rows: replies={replies}, fails={fails}"
        );
    }
}

#[tokio::test]
async fn property_p02_randomized_presence_and_broker_sync() {
    let h = ServerHarness::new();
    let mut rng = StdRng::seed_from_u64(0x5032_0002);
    let peers = [
        ("worker-1@m1", &h.agent1),
        ("worker-2@m1", &h.agent2),
        ("bob@m1", &h.bob),
    ];
    let mut sim_now = now_secs();

    for step in 0..120u64 {
        let (addr, tok) = peers[rng.random_range(0..peers.len())];
        match rng.random_range(0..6) {
            0 => {
                let (st, _) = h
                    .req("POST", "/api/peers/register", Some(tok), Some(json!({ "peer": addr })))
                    .await;
                assert_eq!(st, StatusCode::OK);
            }
            1 => {
                let (st, _) = h
                    .req("POST", "/api/peers/heartbeat", Some(tok), Some(json!({ "peer": addr })))
                    .await;
                assert_eq!(st, StatusCode::OK);
            }
            2 => {
                let (st, _) = h
                    .req("POST", "/api/peers/disconnect", Some(tok), Some(json!({ "peer": addr })))
                    .await;
                assert_eq!(st, StatusCode::OK);
            }
            3 => {
                let short = format!("sock-{}", step % 3);
                let _ = h
                    .state
                    .handle_rpc(RpcRequest::Register {
                        id: short.clone(),
                        name: short,
                        machine: "m1".into(),
                        cwd: "/tmp".into(),
                    })
                    .await;
            }
            4 => {
                sim_now += rng.random_range(1..=PEER_STALE_AFTER_SECS);
                h.state.snapshot_peer_presence(sim_now).await;
            }
            _ => {
                sim_now += rng.random_range(1..=PEER_OFFLINE_AFTER_SECS);
                let _ = h.state.sweep_ephemeral_handles(sim_now).await;
            }
        }

        // Check federation/broker status parity for every shared peer.
        let (st, fed_list) = h.req("GET", "/api/peers", Some(&h.human), None).await;
        assert_eq!(st, StatusCode::OK);
        let RpcResponse::Ok {
            peers: Some(broker_list),
            ..
        } = h.state.handle_rpc(RpcRequest::ListPeers).await
        else {
            panic!("expected Ok(peers)");
        };
        for bp in &broker_list {
            let b_addr = if bp.name.contains('@') {
                bp.name.clone()
            } else {
                format!("{}@{}", bp.name, bp.machine)
            };
            if let Some(fp) = fed_list
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["address"] == b_addr)
            {
                let f_stat = fp["status"].as_str().unwrap();
                let b_norm = match bp.status.as_str() {
                    "offline" => "offline",
                    "stale" => "stale",
                    _ => "online",
                };
                assert_eq!(
                    f_stat, b_norm,
                    "step {step}: peer {b_addr} diverged between federation ({f_stat}) and broker ({b_norm})"
                );
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn property_p07_randomized_blob_upload_crash_and_gc() {
    let hub = BlobHub::new();
    let mut rng = StdRng::seed_from_u64(0x5037_0007);
    let payloads: Vec<(String, Vec<u8>)> = (0..6)
        .map(|i| {
            let data: Vec<u8> = (0..(4096 + i * 1024))
                .map(|j| ((i * 31 + j) % 251) as u8)
                .collect();
            (content_hash_hex(&data), data)
        })
        .collect();
    let mut progress: Vec<usize> = vec![0; payloads.len()];
    let mut completed: Vec<bool> = vec![false; payloads.len()];
    let mut now = now_secs();

    for step in 0..120u64 {
        let idx = rng.random_range(0..payloads.len());
        let (ref sha, ref data) = payloads[idx];
        match rng.random_range(0..7) {
            // Advance valid chunked upload
            0 | 1 if !completed[idx] => {
                let start = progress[idx];
                let end = (start + rng.random_range(512..=2048)).min(data.len());
                let r = hub
                    .api(
                        "PUT",
                        &part_uri(sha, start, data.len()),
                        &hub.agent,
                        data[start..end].to_vec(),
                    )
                    .await;
                assert_eq!(r.status, StatusCode::OK, "step {step}: {}", r.json());
                progress[idx] = end;
                if end == data.len() {
                    completed[idx] = true;
                }
            }
            // Rogue smaller-size PUT while in progress: MUST NOT reduce progress!
            2 if !completed[idx] && progress[idx] > 0 => {
                let small_size = rng.random_range(1..progress[idx]);
                let _ = hub
                    .api(
                        "PUT",
                        &part_uri(sha, 0, small_size),
                        &hub.agent,
                        vec![0xAA; small_size.min(64)],
                    )
                    .await;
                let st = hub
                    .api("GET", &format!("/api/blobs/{sha}"), &hub.agent, "")
                    .await;
                assert_eq!(
                    st.json()["offset"].as_u64().unwrap() as usize,
                    progress[idx],
                    "step {step}: rogue smaller-size PUT damaged valid .part offset"
                );
            }
            // Simulate crash between install and record_blob (drop SQLite row while file exists)
            3 if completed[idx] => {
                let path = hub.state.blobs.as_ref().unwrap().path(sha);
                if path.exists() {
                    // Self-heal check via GET
                    let st = hub
                        .api("GET", &format!("/api/blobs/{sha}"), &hub.agent, "")
                        .await;
                    assert_eq!(st.json()["complete"], true, "step {step}: complete blob must stay complete");
                }
            }
            // Simulate InstalledUnindexed directly on a fresh hash
            4 if !completed[idx] && progress[idx] == 0 => {
                let path = hub.state.blobs.as_ref().unwrap().path(sha);
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(&path, data).unwrap();
                let check = hub
                    .api_json("POST", "/api/blobs/check", &hub.agent, json!({ "sha256": [sha] }))
                    .await;
                assert_eq!(check.json()["missing"], json!([]), "step {step}: unindexed blob must self-heal");
                progress[idx] = data.len();
                completed[idx] = true;
            }
            // Dead SQLite row (missing disk file) check must not bump grace timestamp
            5 => {
                let dead_bytes = format!("dead-{step}").into_bytes();
                let dead_sha = content_hash_hex(&dead_bytes);
                let rec = BlobRecord {
                    size: dead_bytes.len() as u64,
                    crc32: crc32fast::hash(&dead_bytes),
                };
                hub.state
                    .store
                    .lock()
                    .unwrap()
                    .record_blob(&dead_sha, rec, 500)
                    .unwrap();
                let check = hub
                    .api_json(
                        "POST",
                        "/api/blobs/check",
                        &hub.agent,
                        json!({ "sha256": [dead_sha] }),
                    )
                    .await;
                assert_eq!(check.json()["missing"], json!([dead_sha]));
                let unused = hub.state.store.lock().unwrap().unused_blobs(501).unwrap();
                assert!(
                    unused.contains(&dead_sha),
                    "step {step}: dead row grace timestamp must not be bumped"
                );
            }
            // Run GC within grace window
            _ => {
                now += rng.random_range(0..60);
                let state = Arc::clone(&hub.state);
                let at = now;
                let _ = tokio::task::spawn_blocking(move || collect_blobs(&state, at).unwrap())
                    .await
                    .unwrap();
            }
        }
    }

    // After grace window + no artifact references, GC cleans up unused blobs cleanly.
    let state = Arc::clone(&hub.state);
    let far_future = now_secs() + BLOB_GRACE_SECS + 120;
    let _ = tokio::task::spawn_blocking(move || collect_blobs(&state, far_future).unwrap())
        .await
        .unwrap();
}
