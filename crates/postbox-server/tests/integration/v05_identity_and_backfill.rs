use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use postbox_core::{Config, ThreadRecord, ThreadState};
use postbox_server::{router, AppState};
use postbox_store::rusqlite::{params, Connection};
use postbox_store::{backfill_answered_forms, Store};
use serde_json::Value;
use tower::ServiceExt;

async fn json_request(
    app: &axum::Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    peer_header: Option<&str>,
    name_header: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    if let Some(peer) = peer_header {
        builder = builder.header("x-postbox-peer", peer);
    }
    if let Some(name) = name_header {
        builder = builder.header("x-postbox-name", name);
    }
    let req = if let Some(b) = body {
        builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(b.to_string()))
            .unwrap()
    } else {
        builder.body(Body::empty()).unwrap()
    };
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let parsed = serde_json::from_slice::<Value>(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()));
    (status, parsed)
}

fn agent_fixture() -> (Arc<AppState>, String) {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let token = store
        .issue_token(
            &postbox_core::Principal::Agent {
                id: "worker".into(),
            },
            "test",
            1,
        )
        .unwrap();
    (AppState::new(store), token)
}

#[tokio::test]
async fn registered_peers_can_claim_the_initial_target_and_receive_their_handoff() {
    use serde_json::json;

    let (state, token) = agent_fixture();
    let app = router(state);
    let first = "first@local";
    let next = "next@local";
    for peer in [first, next] {
        let (status, _) = json_request(
            &app,
            "POST",
            "/api/peers/register",
            Some(&token),
            Some(peer),
            None,
            Some(json!({ "peer": peer })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }
    let (status, created) = json_request(
        &app,
        "POST",
        "/api/threads",
        Some(&token),
        Some(first),
        None,
        Some(json!({
            "slug": "team", "title": "Team", "target": {"agent": first},
            "subscribers": [[first, "wake"], [next, "wake"]]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let endpoint = format!("/api/threads/{}/command", created["id"].as_str().unwrap());
    let (status, claimed) = json_request(
        &app,
        "POST",
        &endpoint,
        Some(&token),
        Some(first),
        None,
        Some(json!({ "action": "claim" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{claimed}");
    let (status, handed) = json_request(
        &app,
        "POST",
        &endpoint,
        Some(&token),
        Some(first),
        None,
        Some(json!({ "action": "handoff", "next_target": "any" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        handed["deliveries"],
        json!([{ "agent": "worker::next@local", "kind": "wake" }])
    );
    let wait = format!(
        "/api/wait?peer={next}&since={}&timeout_ms=1",
        claimed["event_seq"]
    );
    let (status, result) =
        json_request(&app, "GET", &wait, Some(&token), Some(next), None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(result["event"]["seq"], handed["event_seq"]);
}

async fn publish_pair(app: &axum::Router, agent: &str, tid: &str) -> Vec<String> {
    use serde_json::json;
    let mut forms = Vec::new();
    for title in ["First", "Second"] {
        let input = json!({
            "title": title, "kind": "form", "thread_id": tid,
            "payload": { "fields": [{ "id": "ok", "label": "Proceed?", "type": "confirm" }] }
        });
        let (status, result) = json_request(
            app,
            "POST",
            "/api/artifacts",
            Some(agent),
            None,
            None,
            Some(input),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{result}");
        forms.push(result["artifact"]["id"].as_str().unwrap().to_owned());
    }
    forms
}

#[tokio::test]
async fn replay_of_a_previous_form_does_not_confirm_delivery_of_the_next_form() {
    use postbox_store::DeliveryStage;

    let (state, token) = agent_fixture();
    let thread = state
        .store
        .lock()
        .unwrap()
        .create_thread("forms", "Forms", Store::target_any(), [], 1)
        .unwrap();
    let human = state.store.lock().unwrap()
        .issue_token(&postbox_core::Principal::Human { id: "owner".into() }, "test", 1).unwrap();
    let app = router(state.clone());
    let forms = publish_pair(&app, &token, &thread.id).await;
    for id in &forms {
        let path = format!("/api/artifacts/{id}/answers");
        let body = serde_json::json!({"server_rev": 0, "artifact_rev": 1, "answers": {"ok": true}});
        let (status, result) = json_request(&app, "POST", &path, Some(&human), None, None, Some(body)).await;
        assert_eq!(status, StatusCode::OK, "{result}");
    }
    for (id, stage) in forms.iter().zip([DeliveryStage::Sent, DeliveryStage::Delivered]) {
        let wait = format!("/api/wait?artifact_id={id}&since=0&timeout_ms=1");
        let (status, result) =
            json_request(&app, "GET", &wait, Some(&token), None, None, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(result["event"]["artifact_id"], *id);
        let current = state
            .store
            .lock()
            .unwrap()
            .get_delivery(&thread.id)
            .unwrap()
            .unwrap();
        assert_eq!(current.artifact_id, forms[1]);
        assert_eq!(current.stage, stage);
    }
}

#[tokio::test]
async fn answering_an_older_form_keeps_the_current_request_pending() {
    use postbox_core::{Command, Principal};
    use postbox_store::DeliveryStage;
    use serde_json::json;

    let (state, agent) = agent_fixture();
    let (tid, human) = {
        let mut store = state.store.lock().unwrap();
        let writer = Principal::Agent {
            id: "worker".into(),
        };
        let user = Principal::Human { id: "owner".into() };
        let tid = store
            .create_thread("review", "Review", Store::target_any(), [], 1)
            .unwrap()
            .id;
        store
            .apply_command(
                &tid,
                &Command::AgentClaim {
                    agent: "worker".into(),
                },
                &writer,
                2,
            )
            .unwrap();
        store
            .apply_command(
                &tid,
                &Command::AgentAskHuman {
                    agent: "worker".into(),
                },
                &writer,
                3,
            )
            .unwrap();
        (tid, store.issue_token(&user, "test", 1).unwrap())
    };
    let app = router(state.clone());
    let forms = publish_pair(&app, &agent, &tid).await;
    for (index, id) in forms.iter().enumerate() {
        let answer = json!({"expected_rev": 0, "answers": {"ok": true}});
        let path = format!("/api/artifacts/{id}/answers");
        let (status, result) =
            json_request(&app, "POST", &path, Some(&human), None, None, Some(answer)).await;
        assert_eq!(status, StatusCode::OK, "{result}");
        let thread = state.store.lock().unwrap().get_thread(&tid).unwrap();
        assert_eq!(thread.record.approval.pending, index == 0);
        let current = thread.delivery.unwrap();
        assert_eq!(current.artifact_id, forms[1]);
        assert_eq!(
            current.stage,
            [DeliveryStage::WaitingHuman, DeliveryStage::Sent][index]
        );
        let wait = format!("/api/wait?artifact_id={id}&since=0&timeout_ms=1");
        let (status, event) =
            json_request(&app, "GET", &wait, Some(&agent), None, None, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(event["event"]["seq"], result["event_seq"]);
        assert_eq!(event["event"]["answers"], json!({"ok": true}));
    }
}

fn insert_pre_v04_answered_form(
    conn: &Connection,
    thread_id: &str,
    artifact_id: &str,
    payload_json: &str,
    answers_json: &str,
    answer_at: u64,
    agent_reply: Option<(&str, u64)>,
) {
    let mut rec = ThreadRecord::new(std::iter::empty());
    rec.state = ThreadState::Inbox;
    rec.approval.pending = true;
    rec.approval.approved_by = None;
    rec.clock = 100;
    let state_json = serde_json::to_string(&rec).unwrap();
    conn.execute(
        "INSERT INTO threads(id, slug, title, state_json, phase, created_at, updated_at)
         VALUES(?1, ?1, ?2, ?3, 'inbox', 100, 100)",
        params![thread_id, format!("Thread {thread_id}"), state_json],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO artifacts(id, slug, title, kind, private, current_rev, server_rev, thread_id, author, via, created_at, updated_at)
         VALUES(?1, ?1, 'Approval Form', 'form', 1, 1, 1, ?2, 'agent-1', 'agent', 100, ?3)",
        params![artifact_id, thread_id, answer_at as i64],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO artifact_revisions(artifact_id, rev, title, body_text, payload_json, rendered_html, content_hash, author, via, created_at, private)
         VALUES(?1, 1, 'Approval Form', '', ?2, NULL, 'hash', 'agent-1', 'agent', 100, 1)",
        params![artifact_id, payload_json],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO artifact_form_answers(artifact_id, artifact_rev, server_rev, via, principal_id, answers_json, created_at)
         VALUES(?1, 1, 1, 'human', 'owner', ?2, ?3)",
        params![artifact_id, answers_json, answer_at as i64],
    )
    .unwrap();
    if let Some((author, reply_at)) = agent_reply {
        conn.execute(
            "INSERT INTO messages(id, thread_id, via, author, kind, body, created_at)
             VALUES(?1, ?2, 'agent', ?3, 'comment', 'Continuing after approval', ?4)",
            params![format!("msg-{thread_id}"), thread_id, author, reply_at as i64],
        )
        .unwrap();
    }
}

#[tokio::test]
async fn pre_v04_answered_forms_backfill_on_open_and_are_idempotent() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("postbox-legacy.db");

    // Initialize empty DB and issue a human token, then close and inject legacy pre-v0.4.0 rows.
    let human_tok = {
        let mut store = Store::open(&db_path, Config::default()).unwrap();
        let (_, tok) = store
            .issue_scoped_token("human", "owner", "owner-browser", 100)
            .unwrap();
        tok
    };

    {
        let conn = Connection::open(&db_path).unwrap();
        // 1. Answered form without agent follow-up -> sent + approved + waiting_agent.
        insert_pre_v04_answered_form(
            &conn,
            "legacy-sent",
            "form-sent",
            r#"{"fields":[{"type":"confirm","id":"ship","label":"Ship release?","required":true}]}"#,
            r#"{"ship":true}"#,
            1000,
            None,
        );
        // 2. Answered form with subsequent agent reply -> picked_up + agent handle + approved + waiting_agent.
        insert_pre_v04_answered_form(
            &conn,
            "legacy-picked",
            "form-picked",
            r#"{"fields":[{"type":"text","id":"notes","label":"Notes"}]}"#,
            r#"{"notes":"proceed"}"#,
            1100,
            Some(("host::pi-crucible-soak-w1-p2-a1b2@dev", 1120)),
        );
        // 3. Answered form with confirm=false -> NOT approved, remains pending/inbox, delivery row at sent.
        insert_pre_v04_answered_form(
            &conn,
            "legacy-denied",
            "form-denied",
            r#"{"fields":[{"type":"confirm","id":"deploy","label":"Deploy?"}]}"#,
            r#"{"deploy":false}"#,
            1200,
            None,
        );
    }

    // Reopen Store via HTTP AppState -> automatic backfill executes.
    let store = Store::open(&db_path, Config::default()).unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    let (st, threads) = json_request(
        &app,
        "GET",
        "/api/threads",
        Some(&human_tok),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let list = threads.as_array().unwrap();

    let sent = list.iter().find(|t| t["id"] == "legacy-sent").unwrap();
    assert_eq!(sent["record"]["approval"]["pending"], false);
    // Legacy answers close the stale gate but never grant consent.
    assert!(sent["record"]["approval"]["approved_by"].is_null());
    assert_eq!(sent["record"]["state"]["phase"], "waiting_agent");
    assert_eq!(sent["delivery"]["stage"], "sent");

    let picked = list.iter().find(|t| t["id"] == "legacy-picked").unwrap();
    assert_eq!(picked["record"]["approval"]["pending"], false);
    assert!(picked["record"]["approval"]["approved_by"].is_null());
    assert_eq!(picked["record"]["state"]["phase"], "waiting_agent");
    assert_eq!(picked["delivery"]["stage"], "picked_up");
    assert_eq!(picked["delivery"]["picked_up_by_handle"], "crucible-soak");

    let denied = list.iter().find(|t| t["id"] == "legacy-denied").unwrap();
    assert_eq!(denied["record"]["approval"]["pending"], true);
    assert!(denied["record"]["approval"]["approved_by"].is_null());
    assert_eq!(denied["record"]["state"]["phase"], "inbox");
    assert_eq!(denied["delivery"]["stage"], "sent");

    // Reopen DB a second time -> strictly idempotent (zero changes).
    drop(app);
    drop(state);
    let conn = Connection::open(&db_path).unwrap();
    assert_eq!(backfill_answered_forms(&conn).unwrap(), 0);
    drop(conn);
    let reopened = Store::open(&db_path, Config::default()).unwrap();
    assert_eq!(
        reopened.get_thread("legacy-sent").unwrap().delivery.unwrap().stage,
        postbox_store::DeliveryStage::Sent
    );
    assert_eq!(
        reopened
            .get_thread("legacy-picked")
            .unwrap()
            .delivery
            .unwrap()
            .stage,
        postbox_store::DeliveryStage::PickedUp
    );
    assert_eq!(
        reopened
            .get_thread("legacy-denied")
            .unwrap()
            .record
            .approval
            .approved_by,
        None
    );
}

#[tokio::test]
async fn self_reported_agent_names_deduplicate_rename_in_place_and_reject_reserved() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "dev-host", "dev-host-token", 1000)
        .unwrap();
    let state = AppState::new(store);
    let mut hub_rx = state.subscribe_events();
    let app = router(Arc::clone(&state));

    let peer_1 = "sess-1@dev-host";
    let peer_2 = "sess-2@dev-host";

    // Two sessions registering with display_name "crucible-soak" get "crucible-soak" and "crucible-soak-2".
    let (st, reg1) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        Some(peer_1),
        None,
        Some(serde_json::json!({
            "peer": peer_1,
            "display_name": "crucible-soak",
            "cwd": "/work/crucible"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "reg1 failed: {reg1}");
    assert_eq!(reg1["handle"], "crucible-soak");

    let (st, reg2) = json_request(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent_tok),
        Some(peer_2),
        None,
        Some(serde_json::json!({
            "peer": peer_2,
            "display_name": "crucible-soak",
            "cwd": "/work/crucible"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "reg2 failed: {reg2}");
    assert_eq!(reg2["handle"], "crucible-soak-2");

    // Rename peer_1 via heartbeat to "crucible-bench": updates in place, emits `peer_updated`, no second peer.
    let (st, hb1) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent_tok),
        Some(peer_1),
        None,
        Some(serde_json::json!({
            "peer": peer_1,
            "display_name": "crucible-bench"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "hb1 failed: {hb1}");
    assert_eq!(hb1["handle"], "crucible-bench");

    let ev = hub_rx.try_recv().expect("expected peer_updated HubEvent");
    assert_eq!(ev.kind, "peer_updated");

    let (st, peers) = json_request(&app, "GET", "/api/peers", Some(&agent_tok), None, None, None).await;
    assert_eq!(st, StatusCode::OK);
    let peer_arr = peers.as_array().unwrap();
    assert_eq!(peer_arr.len(), 2, "rename must not create ghost peer: {peers}");
    let p1 = peer_arr.iter().find(|p| p["address"] == peer_1).unwrap();
    assert_eq!(p1["handle"], "crucible-bench");

    // Peer 2 heartbeating without display_name keeps "crucible-soak-2".
    let (st, hb2_keep) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent_tok),
        Some(peer_2),
        None,
        Some(serde_json::json!({ "peer": peer_2 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(hb2_keep["handle"], "crucible-soak-2");

    // Peer 2 heartbeating with display_name "crucible-soak" now cleanly takes "crucible-soak".
    let (st, hb2_take) = json_request(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent_tok),
        Some(peer_2),
        None,
        Some(serde_json::json!({
            "peer": peer_2,
            "display_name": "crucible-soak"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(hb2_take["handle"], "crucible-soak");

    // Attempting reserved names ("owner", "you") is rejected/ignored.
    for reserved in ["owner", "you", "admin"] {
        let (st, hb_bad) = json_request(
            &app,
            "POST",
            "/api/peers/heartbeat",
            Some(&agent_tok),
            Some(peer_1),
            None,
            Some(serde_json::json!({
                "peer": peer_1,
                "display_name": reserved
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(
            hb_bad["handle"], "crucible-bench",
            "reserved name `{reserved}` must be ignored"
        );
    }

    // Verify no ghost rows in SQLite `handles` table.
    let handle_count = state.store.lock().unwrap().list_handles().unwrap().len();
    // 1 token principal + 2 session peers = 3 rows total.
    assert_eq!(handle_count, 3);
}

#[tokio::test]
async fn x_postbox_name_header_honored_across_forum_commands_wait_and_delivery_ack() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "owner-browser", 1000)
        .unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "dev-host", "dev-host-token", 1001)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    let peer = "sess-hdr@dev-host";

    // /api/me honors X-Postbox-Name.
    let (st, me) = json_request(
        &app,
        "GET",
        "/api/me",
        Some(&agent_tok),
        Some(peer),
        Some("release-bot"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me["handle"], "release-bot");

    // Human creates thread + form artifact and answers it.
    let (st, thr) = json_request(
        &app,
        "POST",
        "/api/threads",
        Some(&human_tok),
        None,
        None,
        Some(serde_json::json!({
            "slug": "hdr-test",
            "title": "Header test",
            "initial_phase": "inbox",
            "body": "Waiting on human form."
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = thr["id"].as_str().unwrap().to_string();

    let (st, art) = json_request(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        Some(peer),
        None,
        Some(serde_json::json!({
            "title": "Confirm deploy",
            "kind": "form",
            "thread_id": tid,
            "private": true,
            "payload": {
                "fields": [
                    { "type": "confirm", "id": "ok", "label": "Approve?", "required": true }
                ]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "artifact publish failed: {art}");
    let aid = art["artifact"]["id"].as_str().unwrap().to_string();
    let pre_seq = art["event_seq"].as_u64().unwrap_or(0);

    let (st, ans) = json_request(
        &app,
        "POST",
        &format!("/api/artifacts/{aid}/answers"),
        Some(&human_tok),
        None,
        None,
        Some(serde_json::json!({
            "expected_rev": 0,
            "answers": { "ok": true }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "form answer failed: {ans}");

    // /api/wait with X-Postbox-Name assigns handle for a fresh session and stamps delivered_to_handle.
    let wait_peer = "pi-wait-1111@host";
    let (st, waited) = json_request(
        &app,
        "GET",
        &format!("/api/wait?thread_id={tid}&since={pre_seq}&timeout_ms=500"),
        Some(&agent_tok),
        Some(wait_peer),
        Some("wait-watcher"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "wait failed: {waited}");
    assert_eq!(waited["matched"], true);

    let (st, tl1) = json_request(
        &app,
        "GET",
        &format!("/api/threads/{tid}/timeline"),
        Some(&human_tok),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tl1["delivery"]["stage"], "delivered");
    assert_eq!(tl1["delivery"]["delivered_to_handle"], "wait-watcher");

    // Claim + handoff honors X-Postbox-Name for a fresh session and updates delivery picked_up_by_handle.
    let claim_peer = "pi-claim-2222@host";
    let (st, claimed) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&agent_tok),
        Some(claim_peer),
        Some("claim-worker"),
        Some(serde_json::json!({ "action": "claim" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "claim failed: {claimed}");

    let (st, tl2) = json_request(
        &app,
        "GET",
        &format!("/api/threads/{tid}/timeline"),
        Some(&human_tok),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tl2["delivery"]["stage"], "picked_up");
    assert_eq!(tl2["delivery"]["picked_up_by_handle"], "claim-worker");

    // Post message with X-Postbox-Name stamps the handle for a fresh session.
    let msg_peer = "pi-msg-3333@host";
    let (st, msg) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages"),
        Some(&agent_tok),
        Some(msg_peer),
        Some("msg-author"),
        Some(serde_json::json!({ "kind": "comment", "body": "Working on it." })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(msg["author_handle"], "msg-author");
    let mid = msg["id"].as_str().unwrap();

    // React with X-Postbox-Name stamps the handle for a fresh session.
    let react_peer = "pi-react-4444@host";
    let (st, react) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages/{mid}/reactions"),
        Some(&agent_tok),
        Some(react_peer),
        Some("react-author"),
        Some(serde_json::json!({ "emoji": "🚀" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(react["handle"], "react-author");

    // Mark read with X-Postbox-Name stamps the handle for a fresh session.
    let read_peer = "pi-read-5555@host";
    let (st, read_res) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/read"),
        Some(&agent_tok),
        Some(read_peer),
        Some("read-author"),
        Some(serde_json::json!({ "last_read_message_id": mid })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(read_res["handle"], "read-author");

    // Delivery ack honors X-Postbox-Name for a fresh session (and stores its handle).
    let ack_peer = "pi-ack-6666@host";
    let (st, ack_res) = json_request(
        &app,
        "POST",
        &format!("/api/threads/{tid}/delivery/ack"),
        Some(&agent_tok),
        Some(ack_peer),
        Some("ack-author"),
        Some(serde_json::json!({ "stage": "picked_up" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "ack failed: {ack_res}");

    let (st, me_after) = json_request(
        &app,
        "GET",
        "/api/me",
        Some(&agent_tok),
        Some(ack_peer),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me_after["handle"], "ack-author");

    // Original referenced publisher session remains immutable even if a new X-Postbox-Name is sent.
    let (st, me_orig) = json_request(
        &app,
        "GET",
        "/api/me",
        Some(&agent_tok),
        Some(peer),
        Some("attempt-rename"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me_orig["handle"], "release-bot");
}
