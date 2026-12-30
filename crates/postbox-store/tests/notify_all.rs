//! One post can go to several agents. Each agent has its own delivery of it.
use postbox_core::Config;
use postbox_store::notifications::{NotificationRequest, PickupMode, Recipient};
use postbox_store::{Store, StoreError, rusqlite::Connection};

const A: Recipient<'static> = Recipient {
    address: "a@one",
    principal: "agents",
};
const B: Recipient<'static> = Recipient {
    address: "b@one",
    principal: "agents",
};

fn post(store: &mut Store, thread: &str, body: &str, recipients: &[Recipient<'_>]) -> Vec<String> {
    let request = NotificationRequest::Post {
        kind: "comment",
        body,
        recipients,
    };
    let batch = store
        .prepare_notifications(thread, "owner", request, 10, 64 * 1024)
        .unwrap();
    let ids = batch
        .replies()
        .iter()
        .map(|(_, receipt)| receipt.delivery_id.clone())
        .collect::<Vec<_>>();
    let first = batch.persisted_event_seq().unwrap() + 1;
    let replay = (0..ids.len() as u64).map(|i| format!("{{\"seq\":{}}}", first + i)).collect::<Vec<_>>();
    batch.commit(first, first, &replay).unwrap();
    ids
}

fn thread(store: &mut Store) -> String {
    store
        .create_thread("topic", "Topic", Store::target_any(), [], 1)
        .unwrap()
        .id
}

#[test]
fn a_post_to_two_agents_is_one_message_and_each_agent_picks_up_its_own_delivery() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let id = thread(&mut store);
    let ids = post(&mut store, &id, "Who has time?", &[A, B]);
    assert_eq!(store.list_messages(&id).unwrap().len(), 1);
    let batch = "00000000-0000-4000-8000-000000000001";
    let won = store
        .pickup_notifications(&id, B, &ids, PickupMode::Claim(batch), 20)
        .unwrap();
    assert_eq!(won.accepted, [ids[1].clone()]);
    let list = serde_json::to_value(store.forum_notifications(&id, "owner", false).unwrap()).unwrap();
    let state = |peer: &str| {
        list.as_array()
            .unwrap()
            .iter()
            .find(|row| row["notify_peer"] == peer)
            .unwrap()["status"]
            .clone()
    };
    assert_eq!(
        (state("a@one"), state("b@one")),
        ("waiting".into(), "picked_up".into())
    );
}

#[test]
fn a_delivery_does_not_move_to_an_agent_that_has_the_post() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let id = thread(&mut store);
    let ids = post(&mut store, &id, "Who has time?", &[A, B]);
    let request = NotificationRequest::Reroute {
        delivery_ids: &ids[..1],
        recipient: B,
    };
    let moved = store.prepare_notifications(&id, "owner", request, 11, 64 * 1024);
    assert!(matches!(moved.err(), Some(StoreError::StaleNotification)));
    assert_eq!(store.forum_notifications(&id, "owner", false).unwrap().len(), 2);
}

#[test]
fn the_deliveries_of_an_older_hub_stay_with_their_results() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("old.db");
    let mut store = Store::open(&path, Config::default()).unwrap();
    let id = thread(&mut store);
    let first = post(&mut store, &id, "First", &[A]);
    post(&mut store, &id, "Second", &[A]);
    store
        .pickup_notifications(
            &id,
            A,
            &first,
            PickupMode::Claim("00000000-0000-4000-8000-000000000001"),
            20,
        )
        .unwrap();
    let before = serde_json::to_value(store.forum_notifications(&id, "owner", false).unwrap()).unwrap();
    drop(store);
    // The table as the hub made it before a post could go to several agents.
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "PRAGMA foreign_keys = OFF; BEGIN;
         CREATE TABLE old (
            message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
            delivery_id TEXT UNIQUE NOT NULL, notify_peer TEXT NOT NULL, recipient_id TEXT NOT NULL,
            requested_at INTEGER NOT NULL, picked_up_at INTEGER CHECK (picked_up_at >= requested_at));
         INSERT INTO old SELECT * FROM forum_notifications ORDER BY rowid;
         DROP TABLE forum_notifications; ALTER TABLE old RENAME TO forum_notifications; COMMIT;",
    )
    .unwrap();
    drop(db);
    for _ in 0..2 {
        let store = Store::open(&path, Config::default()).unwrap();
        assert_eq!(
            serde_json::to_value(store.forum_notifications(&id, "owner", false).unwrap()).unwrap(),
            before
        );
    }
    let mut store = Store::open(&path, Config::default()).unwrap();
    post(&mut store, &id, "Third", &[A, B]);
    let db = Connection::open(&path).unwrap();
    let count = |sql: &str| db.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
    assert_eq!(count("SELECT COUNT(*) FROM forum_notifications"), 4);
    assert_eq!(count("SELECT COUNT(*) FROM forum_pickup_results"), 1);
    assert_eq!(count("SELECT COUNT(*) FROM pragma_foreign_key_check"), 0);
    assert_eq!(
        count(
            "SELECT COUNT(*) FROM pragma_foreign_key_list('forum_pickup_results') WHERE \"table\"='forum_notifications'"
        ),
        1
    );
}
