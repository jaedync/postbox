use postbox_core::{Config, Principal};
use postbox_store::Store;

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
