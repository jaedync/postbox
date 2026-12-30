//! Wave 4A TDD tests for B21 (`GET /api/events/replay?since=&limit=` batched reconnect replay
//! without per-event global `peer_activity` SSE broadcasts, preserving `/api/wait` compatibility).

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use postbox_core::Config;
use postbox_server::events::ResponseEventKind;
use postbox_server::{router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

async fn get_json(app: &axum::Router, uri: &str, token: Option<&str>) -> (StatusCode, Value) {
    let mut b = Request::builder().method("GET").uri(uri);
    if let Some(tok) = token {
        b = b.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    let resp = app.clone().oneshot(b.body(Body::empty()).unwrap()).await.unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
        .await
        .unwrap();
    let val = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()));
    (status, val)
}

#[tokio::test]
async fn b21_batched_replay_pages_without_peer_activity_sse_chatter() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "owner-web", 1000)
        .unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "worker-1", "worker-pi", 1001)
        .unwrap();
    let thread = store
        .create_thread("replay-topic", "Replay Topic", Store::target_any(), [], 1000)
        .unwrap();
    let tid = thread.id.clone();

    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Publish 35 thread_reply events on this thread.
    for i in 1..=35u64 {
        state.event_journal.publish(
            ResponseEventKind::ThreadReply {
                thread_id: tid.clone(),
                message_id: format!("m-{i}").into(),
                actor: "owner".into(),
                actor_handle: Some("you".into()),
                via: Box::from("human"),
                body: format!("reply #{i}").into(),
                message_kind: Box::from("comment"),
                notify_peer: None,
                delivery_id: None,
                rerouted: false,
                notified: Box::default(),
            },
            1000 + i,
        );
    }

    // Subscribe to HubEvent broadcast BEFORE replaying to assert ZERO peer_activity broadcasts!
    let mut hub_rx = state.subscribe_events();

    // Walk all 35 events in pages of 10 (4 requests: 10 + 10 + 10 + 5).
    let mut since = 0u64;
    let mut collected_seqs = Vec::new();
    let mut pages = 0usize;
    loop {
        let (st, body) = get_json(
            &app,
            &format!("/api/events/replay?thread_id={tid}&since={since}&limit=10&replies_only=true"),
            Some(&agent_tok),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "replay failed: {body}");
        pages += 1;
        let events = body["events"].as_array().expect("events array");
        for ev in events {
            collected_seqs.push(ev["seq"].as_u64().unwrap());
        }
        let has_more = body["has_more"].as_bool().expect("has_more bool");
        let last_seq = body["last_seq"].as_u64().expect("last_seq u64");
        assert!(last_seq >= since);
        since = last_seq;
        if !has_more {
            assert_eq!(last_seq, 35);
            break;
        }
    }
    assert_eq!(pages, 4);
    assert_eq!(collected_seqs, (1..=35).collect::<Vec<u64>>());

    // Verify ZERO global `peer_activity` broadcasts were triggered by batched replay!
    let mut activity_broadcasts = 0usize;
    while let Ok(ev) = hub_rx.try_recv() {
        if ev.kind == "peer_activity" {
            activity_broadcasts += 1;
        }
    }
    assert_eq!(
        activity_broadcasts, 0,
        "batched /api/events/replay must not emit global peer_activity SSE chatter"
    );

    // Single-request full drain with default limit (100) returns all 35 in 1 RTT.
    let (st, single) = get_json(
        &app,
        &format!("/api/events/replay?thread_id={tid}&since=0&limit=100"),
        Some(&human_tok),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(single["events"].as_array().unwrap().len(), 35);
    assert_eq!(single["has_more"], false);
    assert_eq!(single["last_seq"], 35);

    // Ahead cursor sets cursor_reset = true and returns empty events with last_seq = head.
    let (st, ahead) = get_json(
        &app,
        &format!("/api/events/replay?thread_id={tid}&since=999&limit=100"),
        Some(&human_tok),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ahead["events"].as_array().unwrap().len(), 0);
    assert_eq!(ahead["cursor_reset"], true);
    assert_eq!(ahead["has_more"], false);
    assert_eq!(ahead["last_seq"], 35);

    // Event ticket auth works on /api/events/replay just like /api/wait.
    let ticket_req = Request::builder()
        .method("POST")
        .uri("/api/events/ticket")
        .header(header::AUTHORIZATION, format!("Bearer {human_tok}"))
        .body(Body::empty())
        .unwrap();
    let ticket_resp = app.clone().oneshot(ticket_req).await.unwrap();
    assert_eq!(ticket_resp.status(), StatusCode::OK);
    let ticket_val: Value = serde_json::from_slice(
        &axum::body::to_bytes(ticket_resp.into_body(), 65536).await.unwrap(),
    )
    .unwrap();
    let ticket = ticket_val["ticket"].as_str().unwrap();
    let (st, via_ticket) = get_json(
        &app,
        &format!("/api/events/replay?thread_id={tid}&since=30&limit=10&ticket={ticket}"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "ticket auth on replay failed: {via_ticket}");
    assert_eq!(via_ticket["events"].as_array().unwrap().len(), 5);

    // Backward compatibility: /api/wait still returns single-event format.
    let (st, wait_one) = get_json(
        &app,
        &format!("/api/wait?thread_id={tid}&since=34&timeout_ms=50"),
        Some(&human_tok),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(wait_one["matched"], true);
    assert_eq!(wait_one["event"]["seq"], 35);
}

#[tokio::test]
async fn b21_batched_replay_marks_form_delivery_for_agent_once_per_form() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "owner-web", 1000)
        .unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "worker-1", "worker-pi", 1001)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Publish a form and submit a human answer.
    let pub_req = Request::builder()
        .method("POST")
        .uri("/api/artifacts")
        .header(header::AUTHORIZATION, format!("Bearer {agent_tok}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "title": "Confirm Gate",
                "kind": "form",
                "create_thread": true,
                "payload": {
                    "fields": [{ "id": "ok", "type": "confirm", "label": "Ok?" }]
                }
            })
            .to_string(),
        ))
        .unwrap();
    let pub_resp = app.clone().oneshot(pub_req).await.unwrap();
    assert_eq!(pub_resp.status(), StatusCode::CREATED);
    let pub_val: Value = serde_json::from_slice(
        &axum::body::to_bytes(pub_resp.into_body(), 1024 * 1024).await.unwrap(),
    )
    .unwrap();
    let aid = pub_val["artifact"]["id"].as_str().unwrap();
    let tid = pub_val["artifact"]["thread_id"].as_str().unwrap();

    let ans_req = Request::builder()
        .method("POST")
        .uri(format!("/api/artifacts/{aid}/answers"))
        .header(header::AUTHORIZATION, format!("Bearer {human_tok}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "expected_rev": 0,
                "expected_artifact_rev": 1,
                "answers": { "ok": true }
            })
            .to_string(),
        ))
        .unwrap();
    let ans_resp = app.clone().oneshot(ans_req).await.unwrap();
    assert_eq!(ans_resp.status(), StatusCode::OK);

    // Agent replays via /api/events/replay -> receives FormAnswered AND delivery advances to delivered.
    let (st, replay) = get_json(
        &app,
        &format!("/api/events/replay?artifact_id={aid}&since=0&limit=50"),
        Some(&agent_tok),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{replay}");
    assert_eq!(replay["events"].as_array().unwrap().len(), 1);
    assert_eq!(replay["events"][0]["kind"], "form_answered");

    let (st, summary) = get_json(&app, &format!("/api/threads/{tid}"), Some(&human_tok)).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(summary["delivery"]["stage"], "delivered");
}
