//! A reply cursor never passes a reply that its reader did not get.

use crate::consent_semantics::req;
use axum::http::StatusCode;
use postbox_core::Config;
use postbox_server::events::{ResponseEventKind, DEFAULT_RING_CAPACITY, MAX_REPLAY_BYTES};
use postbox_server::{router, AppState};
use postbox_store::{rusqlite::Connection, Store};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

struct Hub {
    state: Arc<AppState>,
    db: Mutex<Connection>,
    human: String,
    agent: String,
    _dir: tempfile::TempDir,
}

impl Hub {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hub.sqlite");
        let mut store = Store::open(&path, Config::default()).unwrap();
        let (_, human) = store.issue_scoped_token("human", "owner", "test", 1).unwrap();
        let (_, agent) = store.issue_scoped_token("agent", "worker", "test", 2).unwrap();
        Self { state: AppState::new(store), db: Mutex::new(Connection::open(&path).unwrap()), human, agent, _dir: dir }
    }

    async fn call(&self, method: &str, path: &str, token: &str, body: Option<Value>) -> (StatusCode, Value) {
        req(&router(self.state.clone()), method, path, token, body).await
    }

    /// Publish a form on a new thread that the agent has claimed. Returns (thread, artifact).
    async fn claimed_form(&self) -> (String, String) {
        let body = json!({"kind":"form", "title":"Ship it?", "create_thread":true,
            "payload":{"fields":[{"type":"confirm", "id":"go", "label":"Proceed?"}]}});
        let (status, made) = self.call("POST", "/api/artifacts", &self.agent, Some(body)).await;
        assert_eq!(status, StatusCode::CREATED, "{made}");
        let tid = made["artifact"]["thread_id"].as_str().unwrap().to_owned();
        let (status, out) = self.command(&tid, "claim").await;
        assert_eq!(status, StatusCode::OK, "{out}");
        (tid, made["artifact"]["id"].as_str().unwrap().to_owned())
    }

    async fn command(&self, tid: &str, action: &str) -> (StatusCode, Value) {
        let path = format!("/api/threads/{tid}/command");
        self.call("POST", &path, &self.agent, Some(json!({"action":action}))).await
    }

    async fn thread(&self, tid: &str) -> Value {
        let (status, thread) = self.call("GET", &format!("/api/threads/{tid}"), &self.human, None).await;
        assert_eq!(status, StatusCode::OK, "{thread}");
        thread
    }

    async fn answer(&self, artifact: &str) -> (StatusCode, Value) {
        let body = json!({"server_rev":0, "artifact_rev":1, "answers":{"go":true}});
        self.call("POST", &format!("/api/artifacts/{artifact}/answers"), &self.human, Some(body)).await
    }
}

#[tokio::test]
async fn a_request_for_approval_and_its_event_commit_together() {
    let hub = Hub::new();
    let (tid, _) = hub.claimed_form().await;
    let (before, head) = (hub.thread(&tid).await, hub.state.event_journal.head_seq());
    assert_eq!(before["record"]["state"]["phase"], "working", "{before}");

    hub.db.lock().unwrap().execute_batch("CREATE TRIGGER fail_event BEFORE INSERT ON event_replay BEGIN SELECT RAISE(ABORT,'test'); END;").unwrap();
    let (status, out) = hub.command(&tid, "ask_human").await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{out}");
    assert_eq!(hub.thread(&tid).await["record"], before["record"], "a request without its event must not open");
    assert_eq!(hub.state.event_journal.head_seq(), head);

    hub.db.lock().unwrap().execute_batch("DROP TRIGGER fail_event;").unwrap();
    let (status, out) = hub.command(&tid, "ask_human").await;
    assert_eq!(status, StatusCode::OK, "{out}");
    assert_eq!(out["event_seq"], head + 1);
}

/// A wait or a replay that cannot read the older answers must not move the reader past them.
#[tokio::test]
async fn an_unreadable_history_is_a_retry_and_not_an_empty_page() {
    let hub = Hub::new();
    let (tid, artifact) = hub.claimed_form().await;
    let (status, answered) = hub.answer(&artifact).await;
    assert_eq!(status, StatusCode::OK, "{answered}");
    let seq = answered["event_seq"].as_u64().unwrap();
    for _ in 0..DEFAULT_RING_CAPACITY {
        hub.state.event_journal.publish(
            ResponseEventKind::AskReplied {
                ask_id: "other".into(), from: "peer".into(), from_handle: None, from_label: None, reply: "update".into(),
            },
            10,
        );
    }
    let since = seq - 1;
    let paths = [
        format!("/api/wait?artifact_id={artifact}&since={since}&timeout_ms=1"),
        format!("/api/events/replay?artifact_id={artifact}&since={since}"),
        format!("/api/events/replay?thread_id={tid}&since={since}&replies_only=true"),
    ];
    // Phase 1: Evicted from the RAM ring but retained in SQLite `event_replay`.
    // An unreadable `event_replay` table must return 503 and never advance the cursor.
    hub.db.lock().unwrap().execute_batch("ALTER TABLE event_replay RENAME TO event_replay_away;").unwrap();
    for path in paths.iter().chain([&format!("/api/events?artifact_id={artifact}&since={since}")]) {
        let (status, body) = hub.call("GET", path, &hub.agent, None).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{path}: {body}");
        assert!(body.get("last_seq").is_none(), "{path} gave a new cursor: {body}");
        assert!(!body.to_string().contains("event_replay"), "{path} shows database detail: {body}");
    }
    hub.db.lock().unwrap().execute_batch("ALTER TABLE event_replay_away RENAME TO event_replay;").unwrap();
    for path in &paths {
        let (status, body) = hub.call("GET", path, &hub.agent, None).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body}");
        let event = body.get("event").unwrap_or(&body["events"][0]);
        assert_eq!(event["seq"], seq, "{path}: {body}");
    }

    // Phase 2: Also evicted from SQLite `event_replay` -> falls back to `form_answer_events`.
    hub.state
        .event_journal
        .set_sqlite_replay_limits(DEFAULT_RING_CAPACITY, MAX_REPLAY_BYTES);
    hub.state.event_journal.publish(
        ResponseEventKind::AskReplied {
            ask_id: "other".into(), from: "peer".into(), from_handle: None, from_label: None, reply: "evict-sqlite".into(),
        },
        11,
    );
    hub.db.lock().unwrap().execute_batch("ALTER TABLE form_answer_events RENAME TO form_answer_events_away;").unwrap();
    for path in paths.iter().chain([&format!("/api/events?artifact_id={artifact}&since={since}")]) {
        let (status, body) = hub.call("GET", path, &hub.agent, None).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{path}: {body}");
        assert!(body.get("last_seq").is_none(), "{path} gave a new cursor: {body}");
        assert!(!body.to_string().contains("form_answer_events"), "{path} shows database detail: {body}");
    }
    hub.db.lock().unwrap().execute_batch("ALTER TABLE form_answer_events_away RENAME TO form_answer_events;").unwrap();
    for path in &paths {
        let (status, body) = hub.call("GET", path, &hub.agent, None).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body}");
        let event = body.get("event").unwrap_or(&body["events"][0]);
        assert_eq!(event["seq"], seq, "{path}: {body}");
    }
}
