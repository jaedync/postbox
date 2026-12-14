use postbox_core::{Config, Principal};
use postbox_store::Store;

#[test]
fn identical_posts_keep_distinct_links_through_upgrade_trash_and_purge() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("links.db");
    let mut store = Store::open(&path, Config::default()).unwrap();
    let writer = Principal::Agent { id: "writer".into() };
    let a = store.create_thread("a", "Index", Store::target_any(), [], 0).unwrap();
    let b = store.create_thread("b", "Other", Store::target_any(), [], 0).unwrap();
    let append = |store: &mut Store, tid: &str| {
        store.append_message(tid, &writer, "comment", "Identical", 10).unwrap().id
    };
    let first = append(&mut store, &a.id);
    let other = append(&mut store, &b.id);
    let last = append(&mut store, &a.id);
    // Simulate a pre-link database. Keep the original FTS row order, including title rows.
    drop(store);
    postbox_store::rusqlite::Connection::open(&path).unwrap()
        .execute_batch("DROP TABLE IF EXISTS search_posts").unwrap();
    let mut store = Store::open(&path, Config::default()).unwrap();
    let ids = |store: &Store| {
        store.search("identical", 8).unwrap().into_iter().map(|hit| {
            serde_json::to_value(&hit).unwrap()["message_id"].as_str().expect("message ID").to_owned()
        }).collect::<Vec<_>>()
    };
    assert_eq!(ids(&store), [&last, &other, &first].map(String::as_str));
    let title_hits = serde_json::to_value(store.search("Index", 8).unwrap()).unwrap();
    assert_eq!(title_hits[0]["message_id"], last);
    assert!(title_hits[2]["message_id"].is_null(), "title rows have no post");
    store.trash_thread(&a.id, "owner", 11, 100).unwrap();
    assert_eq!(ids(&store), [other.as_str()]);
    store.restore_thread(&a.id, "owner", 12).unwrap();
    assert_eq!(ids(&store), [&last, &other, &first].map(String::as_str));
    store.purge_thread(&a.id, true, "owner", 13).unwrap();
    let new_id = append(&mut store, &b.id);
    drop(store);
    let store = Store::open(&path, Config::default()).unwrap();
    assert_eq!(ids(&store), [new_id, other]);
}

#[test]
fn every_matching_topic_gets_its_newest_hit_before_any_topic_repeats() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let writer = Principal::Agent { id: "writer".into() };
    let mut ids = Vec::new();
    for i in 0..3 {
        let title = format!("Survey {i}");
        let topic = store.create_thread("guide", &title, Store::target_any(), [], 0).unwrap();
        for j in 0..48 {
            let body = format!("Sample number {j}");
            store.append_message(&topic.id, &writer, "comment", &body, j / 8).unwrap();
        }
        ids.push(topic.id);
    }
    for q in ["Survey", "Sample"] {
        let hits = store.search(q, 20).unwrap();
        assert_eq!(hits.len(), 20);
        for (i, hit) in hits.iter().enumerate() {
            assert_eq!(hit.thread_id, ids[2 - (i % 3)]);
            assert!(hit.snippet.ends_with(&(47 - i / 3).to_string()));
        }
    }
}
