//! Integration tests for v0.4 durable agent-to-agent activity store and `/api/activity` endpoint.

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use postbox_core::{Config, Principal};
use postbox_server::{router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tower::ServiceExt;

struct Harness {
    app: axum::Router,
    state: Arc<AppState>,
    human: String,
    alice: String,
    bob: String,
    carol: String,
    reader: String,
}

impl Harness {
    fn new() -> Self {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let human = store
            .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
            .unwrap();
        let alice = store
            .issue_token(&Principal::Agent { id: "alice".into() }, "alice-tok", 1)
            .unwrap();
        let bob = store
            .issue_token(&Principal::Agent { id: "bob".into() }, "bob-tok", 1)
            .unwrap();
        let carol = store
            .issue_token(&Principal::Agent { id: "carol".into() }, "carol-tok", 1)
            .unwrap();
        let (_, reader) = store
            .issue_scoped_token("read", "reader-1", "viewer", 1)
            .unwrap();
        let state = AppState::new(store);
        let app = router(Arc::clone(&state));
        Self {
            app,
            state,
            human,
            alice,
            bob,
            carol,
            reader,
        }
    }

    async fn req(
        &self,
        method: &str,
        uri: &str,
        tok: Option<&str>,
        peer_header: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut b = Request::builder().method(method).uri(uri);
        if let Some(t) = tok {
            b = b.header("authorization", format!("Bearer {t}"));
        }
        if let Some(p) = peer_header {
            b = b.header("x-postbox-peer", p);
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

    async fn register_peer(&self, tok: &str, peer: &str, cwd: &str) -> Value {
        let (st, v) = self
            .req(
                "POST",
                "/api/peers/register",
                Some(tok),
                None,
                Some(json!({ "peer": peer, "cwd": cwd })),
            )
            .await;
        assert_eq!(st, StatusCode::OK, "register_peer failed: {v}");
        v
    }
}

#[tokio::test]
async fn activity_endpoint_requires_auth_and_validates_query() {
    let h = Harness::new();

    let (st, _) = h.req("GET", "/api/activity", None, None, None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    let (st, _) = h
        .req("GET", "/api/activity", Some(&h.reader), None, None)
        .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = h
        .req("GET", "/api/activity?kind=not_a_kind", Some(&h.human), None, None)
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _) = h
        .req("GET", "/api/activity?pair=missing_pipe", Some(&h.human), None, None)
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn activity_records_send_ask_reply_disconnect_fail_claim_handoff_and_filters() {
    let h = Harness::new();

    let alice_view = h
        .register_peer(&h.alice, "alice@m1", "/workspace/alpha")
        .await;
    let bob_view = h
        .register_peer(&h.bob, "bob@m1", "/workspace/beta")
        .await;
    let carol_view = h
        .register_peer(&h.carol, "carol@m2", "/workspace/gamma")
        .await;
    let carol_handle = carol_view["handle"].as_str().unwrap().to_string();
    let alice_handle = alice_view["handle"].as_str().unwrap().to_string();
    let bob_handle = bob_view["handle"].as_str().unwrap().to_string();

    // 1. peer_send: alice@m1 -> bob@m1
    let (st, _) = h
        .req(
            "POST",
            "/api/peers/send",
            Some(&h.alice),
            None,
            Some(json!({
                "from": "alice@m1",
                "to": "bob@m1",
                "text": "build green on alpha",
                "correlation_id": "corr-send-1"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // 2. peer_ask + peer_reply: bob@m1 -> alice@m1
    let (st, _) = h
        .req(
            "POST",
            "/api/peers/ask",
            Some(&h.bob),
            None,
            Some(json!({
                "from": "bob@m1",
                "to": "alice@m1",
                "text": "ready to deploy?",
                "correlation_id": "corr-ask-ok",
                "wait": false,
                "timeout_ms": 10000
            })),
        )
        .await;
    assert_eq!(st, StatusCode::ACCEPTED);

    let reply_ready_at = std::time::Instant::now() + Duration::from_millis(15);
    loop {
        if std::time::Instant::now() >= reply_ready_at {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    let (st, _) = h
        .req(
            "POST",
            "/api/peers/reply",
            Some(&h.alice),
            None,
            Some(json!({
                "correlation_id": "corr-ask-ok",
                "from": "alice@m1",
                "text": "ship it"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // 3. peer_ask -> ask_failed on peer disconnect: alice@m1 -> carol@m2
    let (st, _) = h
        .req(
            "POST",
            "/api/peers/ask",
            Some(&h.alice),
            None,
            Some(json!({
                "from": "alice@m1",
                "to": "carol@m2",
                "text": "run smoke test",
                "correlation_id": "corr-ask-disc",
                "wait": false,
                "timeout_ms": 10000
            })),
        )
        .await;
    assert_eq!(st, StatusCode::ACCEPTED);

    let (st, _) = h
        .req(
            "POST",
            "/api/peers/disconnect",
            Some(&h.carol),
            None,
            Some(json!({ "peer": "carol@m2" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // 4. Thread claim (with live active_leases check) then handoff to bob@m1
    let (st, created) = h
        .req(
            "POST",
            "/api/threads",
            Some(&h.human),
            None,
            Some(json!({
                "slug": "v04-release",
                "title": "Release v0.4.0 checklist"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = created["id"].as_str().unwrap().to_string();

    let (st, _) = h
        .req(
            "POST",
            &format!("/api/threads/{tid}/command"),
            Some(&h.alice),
            Some("alice@m1"),
            Some(json!({ "action": "claim" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // Verify active_leases enrichment while alice@m1 holds the lease.
    let (st, mid_feed) = h
        .req("GET", "/api/activity", Some(&h.human), None, None)
        .await;
    assert_eq!(st, StatusCode::OK);
    let alice_node_mid = mid_feed["graph"]["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["id"] == "alice@m1")
        .expect("alice@m1 node present");
    assert_eq!(alice_node_mid["status"], "online");
    assert_eq!(alice_node_mid["cwd"], "/workspace/alpha");
    assert_eq!(alice_node_mid["handle"], alice_handle);
    let leases = alice_node_mid["active_leases"].as_array().unwrap();
    assert_eq!(leases.len(), 1);
    assert_eq!(leases[0]["thread_id"], tid);
    assert_eq!(leases[0]["title"], "Release v0.4.0 checklist");

    // Now hand off thread to bob@m1.
    let (st, _) = h
        .req(
            "POST",
            &format!("/api/threads/{tid}/command"),
            Some(&h.alice),
            Some("alice@m1"),
            Some(json!({
                "action": "handoff",
                "next_target": { "agent": "bob@m1" }
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // 5. Unfiltered GET /api/activity checks
    let (st, feed) = h
        .req("GET", "/api/activity", Some(&h.human), None, None)
        .await;
    assert_eq!(st, StatusCode::OK);

    let items = feed["items"].as_array().unwrap();
    // send + ask(ok) + reply(ok) + ask(disc) + ask_failed(disc) + claim + handoff = 7
    assert_eq!(items.len(), 7, "expected 7 activity items: {items:?}");

    // Paired ask + reply share correlation_id, status=replied, and latency_ms >= 10
    let ask_ok = items
        .iter()
        .find(|i| i["correlation_id"] == "corr-ask-ok" && i["kind"] == "ask")
        .expect("ask row for corr-ask-ok");
    let reply_ok = items
        .iter()
        .find(|i| i["correlation_id"] == "corr-ask-ok" && i["kind"] == "reply")
        .expect("reply row for corr-ask-ok");
    assert_eq!(ask_ok["status"], "replied");
    assert_eq!(reply_ok["status"], "replied");
    assert_eq!(reply_ok["from_peer"], "alice@m1");
    assert_eq!(reply_ok["to_peer"], "bob@m1");
    let ask_lat = ask_ok["latency_ms"].as_u64().expect("ask latency_ms set");
    let reply_lat = reply_ok["latency_ms"]
        .as_u64()
        .expect("reply latency_ms set");
    assert_eq!(ask_lat, reply_lat);
    assert!(ask_lat >= 10, "expected latency_ms >= 10, got {ask_lat}");

    // Disconnected ask is marked failed + paired ask_failed row
    let ask_disc = items
        .iter()
        .find(|i| i["correlation_id"] == "corr-ask-disc" && i["kind"] == "ask")
        .expect("ask row for corr-ask-disc");
    let failed_disc = items
        .iter()
        .find(|i| i["correlation_id"] == "corr-ask-disc" && i["kind"] == "ask_failed")
        .expect("ask_failed row for corr-ask-disc");
    assert_eq!(ask_disc["status"], "failed");
    assert_eq!(failed_disc["status"], "failed");
    assert_eq!(failed_disc["body"], "peer_offline");

    // Claim and handoff rows include thread_id and thread_title
    let claim_row = items
        .iter()
        .find(|i| i["kind"] == "claim")
        .expect("claim row");
    assert_eq!(claim_row["from_peer"], "alice@m1");
    assert_eq!(claim_row["thread_id"], tid);
    assert_eq!(claim_row["thread_title"], "Release v0.4.0 checklist");

    let handoff_row = items
        .iter()
        .find(|i| i["kind"] == "handoff")
        .expect("handoff row");
    assert_eq!(handoff_row["from_peer"], "alice@m1");
    assert_eq!(handoff_row["to_peer"], "bob@m1");
    assert_eq!(handoff_row["thread_id"], tid);
    assert_eq!(handoff_row["thread_title"], "Release v0.4.0 checklist");

    // Conversations grouped by canonical sorted pair
    let convs = feed["conversations"].as_array().unwrap();
    assert_eq!(convs.len(), 2, "expected 2 peer-pair conversations: {convs:?}");
    let ab = convs
        .iter()
        .find(|c| c["pair_key"] == "alice@m1|bob@m1")
        .expect("alice@m1|bob@m1 conversation");
    assert_eq!(ab["peer_a"], "alice@m1");
    assert_eq!(ab["handle_a"], alice_handle);
    assert_eq!(ab["peer_b"], "bob@m1");
    assert_eq!(ab["handle_b"], bob_handle);
    assert_eq!(ab["message_count"], 4); // send, ask, reply, handoff
    assert_eq!(ab["pending_asks"], 0);

    let ac = convs
        .iter()
        .find(|c| c["pair_key"] == "alice@m1|carol@m2")
        .expect("alice@m1|carol@m2 conversation");
    assert_eq!(ac["message_count"], 2); // ask, ask_failed
    assert_eq!(ac["pending_asks"], 0);

    // Graph nodes & edges accuracy
    let nodes = feed["graph"]["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 3);
    let carol_node = nodes
        .iter()
        .find(|n| n["id"] == "carol@m2")
        .expect("carol@m2 node");
    assert_eq!(carol_node["status"], "offline");
    assert_eq!(carol_node["cwd"], "/workspace/gamma");
    let alice_node_end = nodes
        .iter()
        .find(|n| n["id"] == "alice@m1")
        .expect("alice@m1 node");
    assert!(alice_node_end["active_leases"].as_array().unwrap().is_empty());

    let edges = feed["graph"]["edges"].as_array().unwrap();
    let e_ab = edges
        .iter()
        .find(|e| e["from"] == "alice@m1" && e["to"] == "bob@m1")
        .expect("edge alice->bob");
    assert_eq!(e_ab["count"], 3); // send + reply + handoff
    let e_ba = edges
        .iter()
        .find(|e| e["from"] == "bob@m1" && e["to"] == "alice@m1")
        .expect("edge bob->alice");
    assert_eq!(e_ba["count"], 1); // ask
    let e_ac = edges
        .iter()
        .find(|e| e["from"] == "alice@m1" && e["to"] == "carol@m2")
        .expect("edge alice->carol");
    assert_eq!(e_ac["count"], 2); // ask + ask_failed

    // 6. Query filters: peer (by address and by handle), pair (both orders), kind
    let (st, by_peer) = h
        .req("GET", "/api/activity?peer=carol@m2", Some(&h.human), None, None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(by_peer["items"].as_array().unwrap().len(), 2);

    let (st, by_handle) = h
        .req(
            "GET",
            &format!("/api/activity?peer={carol_handle}"),
            Some(&h.human),
            None,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(by_handle["items"].as_array().unwrap().len(), 2);

    let (st, by_pair) = h
        .req(
            "GET",
            "/api/activity?pair=bob@m1|alice@m1",
            Some(&h.human),
            None,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(by_pair["items"].as_array().unwrap().len(), 4);

    let (st, by_kind) = h
        .req("GET", "/api/activity?kind=handoff", Some(&h.human), None, None)
        .await;
    assert_eq!(st, StatusCode::OK);
    let kind_items = by_kind["items"].as_array().unwrap();
    assert_eq!(kind_items.len(), 1);
    assert_eq!(kind_items[0]["kind"], "handoff");

    let (st, limited) = h
        .req("GET", "/api/activity?limit=2", Some(&h.human), None, None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(limited["items"].as_array().unwrap().len(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn peer_activity_broadcasts_over_sse() {
    let h = Harness::new();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = router(Arc::clone(&h.state));
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut stream = TcpStream::connect(addr).await.unwrap();
    let req = format!(
        "GET /api/events HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {}\r\nAccept: text/event-stream\r\n\r\n",
        h.human
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut reader = BufReader::new(stream);
    // Drain HTTP status + headers until blank line.
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await.unwrap();
        assert!(n > 0);
        if line == "\r\n" || line == "\n" {
            break;
        }
    }

    // Trigger a peer_send and confirm `event: peer_activity` arrives over SSE.
    let (st, _) = h
        .req(
            "POST",
            "/api/peers/send",
            Some(&h.alice),
            None,
            Some(json!({
                "from": "alice@m1",
                "to": "bob@m1",
                "text": "sse live ping"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    let got_peer_activity = tokio::time::timeout(Duration::from_secs(2), async {
        let mut last_event = String::new();
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).await.unwrap();
            assert!(n > 0, "SSE stream closed before peer_activity arrived");
            let trimmed = line.trim();
            if let Some(ev) = trimmed.strip_prefix("event:") {
                last_event = ev.trim().to_string();
            } else if trimmed.starts_with("data:") && last_event == "peer_activity" {
                return true;
            }
        }
    })
    .await;

    server.abort();
    assert!(
        matches!(got_peer_activity, Ok(true)),
        "timed out waiting for `event: peer_activity` on /api/events"
    );
}
