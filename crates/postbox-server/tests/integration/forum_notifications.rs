//! End-to-end receipt, pickup, and compare-and-reroute tests against the real router.
use std::sync::Arc;

use axum::body::{Body, to_bytes};
use axum::http::Request;
use postbox_server::{AppState, ServerMode, router};
use postbox_store::Store;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

const BATCH: &str = "00000000-0000-4000-8000-000000000001";
const OTHER: &str = "00000000-0000-4000-8000-000000000002";
pub(super) const FIRST: &str = "worker@one";
pub(super) const SECOND: &str = "worker@two";

pub(super) struct Hub {
    pub(super) state: Arc<AppState>,
    app: axum::Router,
    pub(super) human: String,
    pub(super) agent: String,
    pub(super) thread: String,
}

impl Hub {
    async fn new(mut store: Store) -> Self {
        let (_, human) = store
            .issue_scoped_token("human", "owner", "web", 1)
            .unwrap();
        let (_, agent) = store
            .issue_scoped_token("agent", "worker", "pi", 1)
            .unwrap();
        let thread = store
            .create_thread("topic", "Topic", Store::target_any(), [], 1)
            .unwrap()
            .id;
        let state = AppState::new_with_config(store, ServerMode::Hub, None);
        let app = router(state.clone());
        let hub = Self {
            state,
            app,
            human,
            agent,
            thread,
        };
        for peer in [FIRST, SECOND] {
            hub.call(
                &hub.agent,
                None,
                "/api/peers/register",
                Some(json!({"peer":peer,"forum_listening":true,"forum_receipts":true})),
                200,
            )
            .await;
        }
        hub
    }

    pub(super) async fn memory() -> Self {
        Self::new(Store::open_in_memory(Default::default()).unwrap()).await
    }

    fn restart(mut self, path: &std::path::Path) -> Self {
        drop(self.app);
        drop(self.state);
        self.state = AppState::new_with_config(
            Store::open(path, Default::default()).unwrap(),
            ServerMode::Hub,
            None,
        );
        self.app = router(self.state.clone());
        self
    }

    fn path(&self, suffix: &str) -> String {
        format!("/api/threads/{}/notifications{suffix}", self.thread)
    }

    pub(super) async fn request(
        &self,
        token: &str,
        peer: Option<&str>,
        path: &str,
        body: Option<Value>,
    ) -> (u16, Value) {
        let mut req = Request::builder().uri(path);
        if !token.is_empty() {
            req = req.header("authorization", format!("Bearer {token}"));
        }
        if let Some(peer) = peer {
            req = req.header("x-postbox-peer", peer);
        }
        let req = match body {
            Some(value) => req
                .method("POST")
                .header("content-type", "application/json")
                .body(Body::from(value.to_string())),
            None => req.body(Body::empty()),
        }
        .unwrap();
        let response = self.app.clone().oneshot(req).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        (
            status.as_u16(),
            if status.is_success() {
                serde_json::from_slice(&bytes).unwrap()
            } else {
                Value::Null
            },
        )
    }

    pub(super) async fn call(
        &self,
        token: &str,
        peer: Option<&str>,
        path: &str,
        body: Option<Value>,
        expected: u16,
    ) -> Value {
        let (status, value) = self.request(token, peer, path, body).await;
        assert_eq!(status, expected, "{path}");
        value
    }

    async fn post(&self, text: &str) -> Value {
        let path = format!("/api/threads/{}/messages", self.thread);
        self.call(
            &self.human,
            None,
            &path,
            Some(json!({"kind":"comment", "body": text, "notify_peer":FIRST})),
            201,
        )
        .await
    }

    pub(super) async fn list(&self) -> Value {
        self.call(&self.human, None, &self.path(""), None, 200)
            .await
    }

    pub(super) async fn pickup(&self, peer: &str, ids: Value) -> Value {
        self.call(
            &self.agent,
            Some(peer),
            &self.path("/pickup"),
            Some(json!({"delivery_ids":ids,"batch_id":BATCH})),
            200,
        )
        .await["accepted"]
            .clone()
    }

    pub(super) async fn reroute(&self, ids: Value, peer: &str, status: u16) -> Value {
        self.call(
            &self.human,
            None,
            &self.path("/reroute"),
            Some(json!({"delivery_ids":ids,"notify_peer":peer})),
            status,
        )
        .await
    }

    pub(super) async fn replay(&self, peer: &str, after: u64) -> Value {
        let path = format!("/api/wait?peer={peer}&since={after}&replies_only=true&timeout_ms=1");
        self.call(&self.agent, Some(peer), &path, None, 200).await["event"].clone()
    }
}

#[tokio::test]
async fn trash_defers_pickup_without_forgetting_or_creating_an_acknowledgement() {
    let hub = Hub::memory().await;
    let won = hub.post("Lost response").await["delivery_id"].clone();
    let waiting = hub.post("Delayed request").await["delivery_id"].clone();
    assert_eq!(hub.pickup(FIRST, json!([won])).await, json!([won]));
    let before = hub.list().await;
    hub.state
        .store
        .lock()
        .unwrap()
        .trash_thread(&hub.thread, "owner", 100, 500)
        .unwrap();
    let retry = json!({"delivery_ids":[won,waiting],"batch_id":BATCH,"recover_for":FIRST});
    let delayed = json!({"delivery_ids":[waiting],"batch_id":BATCH});
    let endpoint = hub.path("/pickup");
    for (peer, body) in [(SECOND, retry.clone()), (FIRST, delayed)] {
        hub.call(&hub.agent, Some(peer), &endpoint, Some(body), 409)
            .await;
    }
    hub.state
        .store
        .lock()
        .unwrap()
        .restore_thread(&hub.thread, "owner", 101)
        .unwrap();
    let result = hub
        .call(&hub.agent, Some(SECOND), &endpoint, Some(retry), 200)
        .await;
    assert_eq!(result["accepted"], json!([won]));
    assert_eq!(hub.pickup(FIRST, json!([waiting])).await, json!([]));
    assert_eq!(hub.list().await, before);
}

#[tokio::test]
async fn only_the_winning_batch_can_recover_pickup_after_an_address_change() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("recover.db");
    let hub = Hub::new(Store::open(&path, Default::default()).unwrap()).await;
    let first = hub.post("One turn").await["delivery_id"].clone();
    let second = hub.post("Still waiting").await["delivery_id"].clone();
    let a = json!({"delivery_ids":[first],"batch_id":BATCH});
    let b = json!({"delivery_ids":[first],"batch_id":OTHER});
    let endpoint = hub.path("/pickup");
    let (left, right) = tokio::join!(
        hub.call(&hub.agent, Some(FIRST), &endpoint, Some(a), 200),
        hub.call(&hub.agent, Some(FIRST), &endpoint, Some(b), 200)
    );
    let (winner, loser) = if left["accepted"] == json!([first]) {
        assert_eq!(right["accepted"], json!([]));
        (BATCH, OTHER)
    } else {
        assert_eq!(left["accepted"], json!([]));
        assert_eq!(right["accepted"], json!([first]));
        (OTHER, BATCH)
    };
    let hub = hub.restart(&path);
    for (batch, expected) in [(loser, json!([])), (winner, json!([first]))] {
        let body = json!({"delivery_ids":[first,second],"batch_id":batch,"recover_for":FIRST});
        let got = hub
            .call(&hub.agent, Some(SECOND), &endpoint, Some(body), 200)
            .await;
        assert_eq!(got["accepted"], expected);
    }
    // Recovery beats a delayed original request. The old batch must never claim it later.
    assert_eq!(hub.pickup(FIRST, json!([second])).await, json!([]));
    assert_eq!(hub.list().await[0]["status"], "waiting");
    hub.call(
        &hub.agent,
        Some(FIRST),
        &endpoint,
        Some(json!({"delivery_ids":[second],"batch_id":""})),
        400,
    )
    .await;
    hub.call(
        &hub.agent,
        None,
        "/api/peers/register",
        Some(json!({"peer":SECOND,"forum_listening":true,"forum_receipts":true})),
        200,
    )
    .await;
    hub.reroute(json!([second]), SECOND, 200).await;
}

#[tokio::test]
async fn only_pickup_by_the_exact_recipient_confirms_a_waiting_post() {
    let hub = Hub::memory().await;
    let msg = hub.post("Check the draft").await;
    let id = &msg["delivery_id"];
    assert!(id.is_string(), "targeted POST must return a delivery ID");
    assert_eq!(
        Uuid::parse_str(id.as_str().unwrap())
            .unwrap()
            .get_version_num(),
        4
    );
    let event = hub.replay(FIRST, 0).await;
    assert_eq!(event["message_id"], msg["id"]);
    assert_eq!(event["delivery_id"], *id);
    assert!(event.get("rerouted").is_none());
    let waiting = json!([{"thread_id":hub.thread,"message_id":msg["id"],"delivery_id":id,"notify_peer":FIRST,"requested_at":msg["created_at"],"status":"waiting","picked_up_at":null}]);
    assert_eq!(hub.list().await, waiting);
    let mut updates = hub.state.subscribe_events();
    assert_eq!(hub.pickup(SECOND, json!([id])).await, json!([]));
    assert_eq!(hub.list().await, waiting);
    assert!(updates.is_empty());
    assert_eq!(hub.pickup(FIRST, json!([id])).await, json!([id]));
    let update = updates.try_recv().unwrap();
    assert_eq!(update.kind, "thread_updated");
    assert_eq!(update.thread_id, Some(hub.thread.clone()));
    let picked = hub.list().await;
    assert_eq!(picked[0]["status"], "picked_up");
    assert!(picked[0]["picked_up_at"].as_u64().unwrap() >= msg["created_at"].as_u64().unwrap());
    assert_eq!(hub.pickup(FIRST, json!([id])).await, json!([id]));
    assert!(updates.is_empty());
    assert_eq!(hub.list().await, picked);
    hub.reroute(json!([id]), SECOND, 409).await;
}

#[tokio::test]
async fn reroute_preserves_post_order_replay_and_purge_without_reposting() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("forum.db");
    let hub = Hub::new(Store::open(&path, Default::default()).unwrap()).await;
    let a = hub.post("First").await;
    let b = hub.post("Second").await;
    let old = json!([b["delivery_id"], a["delivery_id"]]);
    let before = hub.list().await;
    assert_eq!(before[0]["message_id"], b["id"]);
    let summary = || {
        serde_json::to_value(
            hub.state
                .store
                .lock()
                .unwrap()
                .get_thread(&hub.thread)
                .unwrap(),
        )
        .unwrap()
    };
    let original = summary();
    let mut updates = hub.state.subscribe_events();
    let fresh = hub.reroute(old.clone(), SECOND, 200).await;
    assert_eq!(updates.try_recv().unwrap().kind, "thread_updated");
    assert!(updates.is_empty());
    assert_eq!(hub.list().await, fresh);
    assert_eq!(summary(), original);
    assert_eq!(hub.state.event_journal.head_seq(), 4);
    for i in 0..2 {
        assert_eq!(fresh[i]["message_id"], before[i]["message_id"]);
        assert_ne!(fresh[i]["delivery_id"], before[i]["delivery_id"]);
        assert_eq!(fresh[i]["notify_peer"], SECOND);
        assert_eq!(fresh[i]["status"], "waiting");
    }
    assert_eq!(hub.pickup(FIRST, old.clone()).await, json!([]));
    hub.reroute(old.clone(), FIRST, 409).await;
    let hub = hub.restart(&path);
    assert_eq!(hub.list().await, fresh);
    for (i, msg) in [&a, &b].into_iter().enumerate() {
        let event = hub.replay(SECOND, 2 + i as u64).await;
        assert_eq!(event["rerouted"], true);
        assert_eq!(event["kind"], "thread_reply");
        assert_eq!(event["notify_peer"], SECOND);
        assert_eq!(event["message_id"], msg["id"]);
        assert_eq!(event["body"], msg["body"]);
        assert_eq!(event["actor_handle"], msg["author_handle"]);
        assert_eq!(event["delivery_id"], fresh[1 - i]["delivery_id"]);
    }
    let ids = json!([fresh[0]["delivery_id"], fresh[1]["delivery_id"]]);
    let mixed = json!([ids[0], old[1], ids[1]]);
    assert_eq!(hub.pickup(SECOND, mixed).await, ids);
    let picked = hub.list().await;
    let hub = hub.restart(&path);
    assert_eq!(hub.list().await, picked);
    assert_eq!(hub.pickup(SECOND, ids.clone()).await, ids);
    hub.state
        .store
        .lock()
        .unwrap()
        .purge_thread(&hub.thread, true, "owner", 100)
        .unwrap();
    let hub = hub.restart(&path);
    hub.call(&hub.human, None, &hub.path(""), None, 404).await;
    assert_eq!(hub.pickup(SECOND, ids).await, json!([]));
    assert!(
        hub.state
            .store
            .lock()
            .unwrap()
            .replay_window(10, 100_000)
            .unwrap()
            .is_empty()
    );
    let remaining: u64 = postbox_store::rusqlite::Connection::open(&path)
        .unwrap()
        .query_row("SELECT count(*) FROM forum_notifications", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(remaining, 0);
}

#[tokio::test]
async fn only_the_sender_can_list_or_reroute_and_no_agent_can_impersonate_the_owner() {
    let hub = Hub::memory().await;
    let (stranger, other_agent, other_thread) = {
        let mut store = hub.state.store.lock().unwrap();
        let (_, stranger) = store
            .issue_scoped_token("human", "stranger", "web", 1)
            .unwrap();
        let (_, other_agent) = store.issue_scoped_token("agent", "other", "pi", 1).unwrap();
        let thread = store
            .create_thread("other", "Other", Store::target_any(), [], 1)
            .unwrap();
        (stranger, other_agent, thread.id)
    };
    let msg = hub.post("Check permissions").await;
    let ids = json!([msg["delivery_id"]]);
    let pickup = json!({"delivery_ids":ids,"batch_id":BATCH});
    let reroute = json!({"delivery_ids":ids,"notify_peer":SECOND});
    for (token, status) in [("", 401), (hub.agent.as_str(), 403)] {
        hub.call(token, None, &hub.path(""), None, status).await;
        hub.call(
            token,
            None,
            &hub.path("/reroute"),
            Some(reroute.clone()),
            status,
        )
        .await;
    }
    assert_eq!(
        hub.call(&stranger, None, &hub.path(""), None, 200).await,
        json!([])
    );
    hub.call(
        &stranger,
        None,
        &hub.path("/reroute"),
        Some(reroute.clone()),
        409,
    )
    .await;
    let path = format!("/api/threads/{other_thread}/notifications");
    assert_eq!(
        hub.call(&hub.human, None, &path, None, 200).await,
        json!([])
    );
    hub.call(
        &hub.human,
        None,
        &format!("{path}/reroute"),
        Some(reroute),
        409,
    )
    .await;
    assert_eq!(
        hub.call(
            &hub.agent,
            Some(FIRST),
            &format!("{path}/pickup"),
            Some(pickup.clone()),
            200
        )
        .await,
        json!({"accepted":[]})
    );
    for (token, peer, status) in [
        ("", Some(FIRST), 401),
        (hub.human.as_str(), Some(FIRST), 403),
        (&other_agent, Some(FIRST), 403),
        (&hub.agent, None, 400),
        (&hub.agent, Some("worker"), 400),
    ] {
        hub.call(
            token,
            peer,
            &hub.path("/pickup"),
            Some(pickup.clone()),
            status,
        )
        .await;
    }
    for invalid in [json!([]), json!(["missing"]), json!([ids[0], ids[0]])] {
        hub.call(
            &hub.agent,
            Some(FIRST),
            &hub.path("/pickup"),
            Some(json!({"delivery_ids":invalid,"batch_id":BATCH})),
            400,
        )
        .await;
        hub.reroute(invalid, SECOND, 400).await;
    }
    assert_eq!(hub.list().await[0]["status"], "waiting");
    assert_eq!(hub.state.event_journal.head_seq(), 1);
}

#[tokio::test]
async fn reassigned_address_never_transfers_the_previous_principals_receipts() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("forum.db");
    let hub = Hub::new(Store::open(&path, Default::default()).unwrap()).await;
    let id = hub.post("Previous session").await["delivery_id"].clone();
    let hub = hub.restart(&path);
    let (_, replacement) = hub
        .state
        .store
        .lock()
        .unwrap()
        .issue_scoped_token("agent", "other", "pi", 2)
        .unwrap();
    // H1: A different agent cannot squat `FIRST` after restart while `worker` owns it.
    hub.call(
        &replacement,
        None,
        "/api/peers/register",
        Some(json!({"peer":FIRST,"forum_listening":true,"forum_receipts":true})),
        403,
    )
    .await;
    // Even after explicit administrative ownership transfer to `other`, old receipts
    // bound to `worker` must never transfer to the new principal.
    hub.state
        .store
        .lock()
        .unwrap()
        .claim_peer_ownership(FIRST, "other", true, 2)
        .unwrap();
    hub.call(
        &replacement,
        None,
        "/api/peers/register",
        Some(json!({"peer":FIRST,"forum_listening":true,"forum_receipts":true})),
        200,
    )
    .await;
    let new_id = hub.post("New session").await["delivery_id"].clone();
    let picked = hub
        .call(
            &replacement,
            Some(FIRST),
            &hub.path("/pickup"),
            Some(json!({"delivery_ids":[id,new_id],"batch_id":BATCH})),
            200,
        )
        .await;
    assert_eq!(picked, json!({"accepted":[new_id]}));
    assert_eq!(hub.list().await[1]["status"], "waiting");
}

#[tokio::test]
async fn stale_or_unavailable_reroutes_change_nothing_in_a_busy_thread() {
    let hub = Hub::memory().await;
    let mut ids = Vec::new();
    for i in 0..64 {
        ids.push(hub.post(&format!("Item {i}")).await["delivery_id"].clone());
    }
    hub.pickup(FIRST, json!([ids[63]])).await;
    let before = hub.list().await;
    hub.reroute(json!(ids), SECOND, 409).await;
    hub.reroute(json!([ids[0]]), "worker@missing", 409).await;
    assert_eq!(hub.list().await, before);
    assert_eq!(hub.state.event_journal.head_seq(), 64);
    let rerouted = hub.reroute(json!(&ids[0..63]), SECOND, 200).await;
    assert_eq!(rerouted.as_array().unwrap().len(), 63);
    assert_eq!(hub.pickup(FIRST, json!(ids)).await, json!([ids[63]]));
    assert_eq!(
        hub.state
            .store
            .lock()
            .unwrap()
            .list_messages(&hub.thread)
            .unwrap()
            .len(),
        64
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pickup_racing_a_reroute_has_exactly_one_winner() {
    let hub = Arc::new(Hub::memory().await);
    for i in 0..24 {
        let msg = hub.post(&format!("Race {i}")).await;
        let ids = json!([msg["delivery_id"]]);
        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let picker = tokio::spawn({
            let (hub, ids, barrier) = (hub.clone(), ids.clone(), barrier.clone());
            async move {
                barrier.wait().await;
                hub.pickup(FIRST, ids).await
            }
        });
        barrier.wait().await;
        let (status, rows) = hub
            .request(
                &hub.human,
                None,
                &hub.path("/reroute"),
                Some(json!({"delivery_ids":ids,"notify_peer":SECOND})),
            )
            .await;
        let accepted = picker.await.unwrap();
        let current = &hub.list().await[0];
        match status {
            200 => {
                assert_eq!(accepted, json!([]));
                assert_eq!(current, &rows[0]);
                assert_eq!(current["status"], "waiting");
            }
            409 => {
                assert_eq!(accepted, ids);
                assert_eq!(current["delivery_id"], ids[0]);
                assert_eq!(current["status"], "picked_up");
            }
            _ => panic!("unexpected reroute status {status}"),
        }
    }
}

#[tokio::test]
async fn database_failure_rolls_back_the_post_receipt_and_replay_together() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("forum.db");
    let hub = Hub::new(Store::open(&path, Default::default()).unwrap()).await;
    let db = postbox_store::rusqlite::Connection::open(&path).unwrap();
    db.execute_batch("CREATE TRIGGER fail_receipt BEFORE INSERT ON forum_notifications BEGIN SELECT RAISE(ABORT,'test'); END;").unwrap();
    let messages = format!("/api/threads/{}/messages", hub.thread);
    hub.call(
        &hub.human,
        None,
        &messages,
        Some(json!({"kind":"comment", "body":"Not saved", "notify_peer":FIRST})),
        500,
    )
    .await;
    assert!(
        hub.state
            .store
            .lock()
            .unwrap()
            .list_messages(&hub.thread)
            .unwrap()
            .is_empty()
    );
    assert_eq!(hub.state.event_journal.head_seq(), 0);
    db.execute_batch("DROP TRIGGER fail_receipt;").unwrap();
    let a = hub.post("A").await;
    let b = hub.post("B").await;
    let ids = json!([a["delivery_id"], b["delivery_id"]]);
    let before = hub.list().await;
    db.execute_batch("CREATE TRIGGER fail_replay BEFORE INSERT ON event_replay WHEN NEW.seq=4 BEGIN SELECT RAISE(ABORT,'test'); END;").unwrap();
    hub.reroute(ids.clone(), SECOND, 500).await;
    assert_eq!(hub.state.event_journal.head_seq(), 2);
    assert_eq!(hub.list().await, before);
    db.execute_batch("DROP TRIGGER fail_replay;").unwrap();
    hub.reroute(ids, SECOND, 200).await;
    assert_eq!(hub.state.event_journal.head_seq(), 4);
}

#[tokio::test]
async fn busy_or_ignored_write_never_acknowledges_an_uncommitted_pickup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("forum.db");
    let hub = Hub::new(Store::open(&path, Default::default()).unwrap()).await;
    let a = hub.post("Check A").await;
    let b = hub.post("Check B").await;
    let ids = json!([a["delivery_id"], b["delivery_id"]]);
    let waiting = hub.list().await;
    let db = postbox_store::rusqlite::Connection::open(&path).unwrap();
    let updates = hub.state.subscribe_events();
    // A competing WAL writer exercises real SQLITE_BUSY, not a mocked error.
    for before in [
        "BEGIN IMMEDIATE",
        "ROLLBACK; CREATE TRIGGER ignore_pickup BEFORE UPDATE ON forum_notifications WHEN OLD.rowid=2 BEGIN SELECT RAISE(IGNORE); END;",
    ] {
        db.execute_batch(before).unwrap();
        let (status, _) = hub
            .request(
                &hub.agent,
                Some(FIRST),
                &hub.path("/pickup"),
                Some(json!({"delivery_ids":ids,"batch_id":BATCH})),
            )
            .await;
        assert!(
            (500..600).contains(&status),
            "unexpected pickup status {status}"
        );
        assert!(updates.is_empty());
        assert_eq!(hub.list().await, waiting);
    }
    db.execute_batch("DROP TRIGGER ignore_pickup").unwrap();
    assert_eq!(hub.pickup(FIRST, ids.clone()).await, ids);
    assert_eq!(hub.list().await[0]["status"], "picked_up");
}

#[tokio::test]
async fn old_replies_replay_without_an_invented_delivery() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("forum.db");
    let hub = Hub::new(Store::open(&path, Default::default()).unwrap()).await;
    let old = json!({"seq":1,"at":1,"kind":"thread_reply","thread_id":hub.thread,"message_id":"legacy",
        "actor":"owner","via":"human","body":"Before receipts","message_kind":"comment","notify_peer":FIRST});
    hub.state
        .store
        .lock()
        .unwrap()
        .persist_replay_event(1, 1, &old.to_string(), 1)
        .unwrap();
    let hub = hub.restart(&path);
    assert_eq!(hub.replay(FIRST, 0).await, old);
    let plain = hub
        .call(
            &hub.human,
            None,
            &format!("/api/threads/{}/messages", hub.thread),
            Some(json!({"kind":"comment","body":"Plain"})),
            201,
        )
        .await;
    assert!(plain.get("delivery_id").is_none());
    assert_eq!(hub.list().await, json!([]));
}

#[tokio::test]
async fn all_three_step_pickup_and_reroute_traces_match_the_current_attempt() {
    let hub = Hub::memory().await;
    let mut head = 0;
    for trace in 0..64 {
        let msg = hub.post("Trace").await;
        head += 1;
        let mut id = msg["delivery_id"].clone();
        let mut stale = json!(Uuid::nil());
        let mut peer = FIRST;
        let mut picked = false;
        // Every three-command word over: each peer picks up, the sender
        // reroutes, or a delayed pickup races in from a previous attempt.
        for shift in [0, 2, 4] {
            match (trace >> shift) & 3 {
                which @ (0 | 1) => {
                    let caller = [FIRST, SECOND][which];
                    let accepted = hub.pickup(caller, json!([id])).await;
                    let assigned = caller == peer;
                    assert_eq!(accepted, if assigned { json!([id]) } else { json!([]) });
                    picked |= assigned;
                }
                2 if picked => {
                    hub.reroute(json!([id]), SECOND, 409).await;
                }
                2 => {
                    peer = if peer == FIRST { SECOND } else { FIRST };
                    let changed = hub.reroute(json!([id]), peer, 200).await;
                    head += 1;
                    stale = id;
                    id = changed[0]["delivery_id"].clone();
                    assert_ne!(stale, id);
                    assert_ne!(msg["delivery_id"], id);
                }
                _ => {
                    assert_eq!(hub.pickup(FIRST, json!([stale])).await, json!([]));
                    hub.reroute(json!([stale]), SECOND, 409).await;
                }
            }
        }
        let current = &hub.list().await[0];
        assert_eq!(current["message_id"], msg["id"], "trace {trace}");
        assert_eq!(current["delivery_id"], id);
        assert_eq!(current["notify_peer"], peer);
        assert_eq!(
            current["status"],
            if picked { "picked_up" } else { "waiting" }
        );
        assert_eq!(hub.state.event_journal.head_seq(), head);
    }
}
