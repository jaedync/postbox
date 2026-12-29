//! A receipt identifies a position in a thread, not a time on the reader's clock.
use postbox_core::{Config, Principal, ThreadState};
use postbox_store::{Store, StoreError};
use rand::{Rng, SeedableRng, rngs::StdRng};

fn topic(store: &mut Store) -> String {
    store
        .create_thread("topic", "Topic", ThreadState::Inbox, [], 0)
        .unwrap()
        .id
}

fn post(store: &mut Store, thread: &str, at: u64) -> String {
    let author = Principal::Agent {
        id: "writer".into(),
    };
    store
        .append_message(thread, &author, "comment", "Post", at)
        .unwrap()
        .id
}

fn assert_unread(store: &Store, thread: &str, expected: bool) {
    assert_eq!(store.get_thread(thread).unwrap().unread_for_human, expected);
    for filter in [None, Some("inbox")] {
        let row = store
            .list_threads(filter)
            .unwrap()
            .into_iter()
            .find(|t| t.id == thread)
            .unwrap();
        assert_eq!(row.unread_for_human, expected);
    }
}

#[test]
fn late_read_of_first_post_does_not_cover_second_post() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let thread = topic(&mut store);
    let first = post(&mut store, &thread, 1);
    post(&mut store, &thread, 2);
    store
        .mark_thread_read(&thread, "owner", "human", Some(&first), 4)
        .unwrap();
    assert_unread(&store, &thread, true);
}

#[test]
fn a_step_of_the_work_is_not_news_and_its_result_is() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let thread = topic(&mut store);
    let author = Principal::Agent { id: "writer".into() };
    store.append_message(&thread, &author, "progress", "1/2 Build", 1).unwrap();
    assert_unread(&store, &thread, false);
    let result = post(&mut store, &thread, 2);
    assert_unread(&store, &thread, true);

    // The next step comes after the result. It must not hide the result, and it must not be the preview.
    let step = store.append_message(&thread, &author, "progress", "2/2 Test", 3).unwrap().id;
    assert_unread(&store, &thread, true);
    assert_eq!(store.get_thread(&thread).unwrap().last_message_preview.as_deref(), Some("Post"));
    store.mark_thread_read(&thread, "owner", "human", Some(&result), 4).unwrap();
    assert_unread(&store, &thread, false);
    store.mark_thread_read(&thread, "owner", "human", Some(&step), 5).unwrap();
    assert_unread(&store, &thread, false);
    post(&mut store, &thread, 6);
    assert_unread(&store, &thread, true);
}

#[test]
fn out_of_order_receipts_do_not_rewind_the_returned_or_stored_cursor() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    for second_at in [1, 2] {
        let thread = topic(&mut store);
        let first = post(&mut store, &thread, 1);
        let second = post(&mut store, &thread, second_at);
        store
            .mark_thread_read(&thread, "owner", "human", Some(&second), 3)
            .unwrap();
        let (_, reads) = store
            .mark_thread_read(&thread, "owner", "human", Some(&first), 4)
            .unwrap();
        let owner = reads.iter().find(|r| r.via == "human").unwrap();
        assert_eq!(owner.last_read_message_id.as_deref(), Some(second.as_str()));
        assert_eq!(owner.read_at, 3);
        let messages = store.list_messages_enriched(&thread, None).unwrap();
        assert!(!messages[0].read_by.contains(owner));
        assert!(messages[1].read_by.contains(owner));
        assert_unread(&store, &thread, false);
    }
}

#[test]
fn same_second_posts_follow_rowid_even_when_ids_and_read_times_go_backwards() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cursor.db");
    let mut store = Store::open(&path, Config::default()).unwrap();
    let thread = topic(&mut store);
    // Generated UUIDs often sort in insertion order. Force the opposite order here.
    postbox_store::rusqlite::Connection::open(&path)
        .unwrap()
        .execute(
            "INSERT INTO messages(id, thread_id, via, author, kind, body, created_at) VALUES
             ('z', ?1, 'agent', 'writer', 'comment', 'First', 2),
             ('a', ?1, 'agent', 'writer', 'comment', 'Second   post', 2)",
            [&thread],
        )
        .unwrap();
    store
        .mark_thread_read(&thread, "owner", "human", Some("z"), 4)
        .unwrap();
    let row = store.get_thread(&thread).unwrap();
    assert_eq!(row.last_message_preview.as_deref(), Some("Second post"));
    assert!(row.unread_for_human);
    let (_, reads) = store
        .mark_thread_read(&thread, "owner", "human", None, 3)
        .unwrap();
    assert_eq!(reads[0].last_read_message_id.as_deref(), Some("a"));
    assert_eq!(reads[0].read_at, 4);
    // A second human who reads only the first post must not reopen the shared inbox.
    store
        .mark_thread_read(&thread, "reader", "human", Some("z"), 5)
        .unwrap();
    assert_unread(&store, &thread, false);
}

#[test]
fn empty_topic_receipt_does_not_attach_to_a_future_post() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let thread = topic(&mut store);
    let (_, reads) = store
        .mark_thread_read(&thread, "owner", "human", None, 4)
        .unwrap();
    assert_eq!(reads.len(), 1);
    assert!(reads[0].last_read_message_id.is_none());
    assert_unread(&store, &thread, false);

    let first = post(&mut store, &thread, 4);
    let messages = store.list_messages_enriched(&thread, None).unwrap();
    assert!(!messages[0].read_by.contains(&reads[0]));
    assert_unread(&store, &thread, true);
    let (_, reads) = store
        .mark_thread_read(&thread, "owner", "human", Some(" "), 5)
        .unwrap();
    let owner = reads.iter().find(|r| r.via == "human").unwrap();
    assert_eq!(owner.last_read_message_id.as_deref(), Some(first.as_str()));
    assert_unread(&store, &thread, false);
}

#[test]
fn posting_with_an_older_clock_does_not_rewind_the_author() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let thread = topic(&mut store);
    let newest = post(&mut store, &thread, 5);
    post(&mut store, &thread, 2);
    let reads = store.list_thread_reads(&thread).unwrap();
    assert_eq!(
        reads[0].last_read_message_id.as_deref(),
        Some(newest.as_str())
    );

    let other = topic(&mut store);
    assert!(matches!(
        store.mark_thread_read(&other, "writer", "agent", Some(&newest), 6),
        Err(StoreError::MessageNotFound(_))
    ));
    assert!(store.list_thread_reads(&other).unwrap().is_empty());
}

#[test]
fn generated_histories_match_the_furthest_post_each_principal_saw() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    const ACTORS: [(&str, &str); 4] = [
        ("owner", "human"),
        ("reader", "human"),
        ("writer", "agent"),
        ("peer", "agent"),
    ];
    for seed in 0..24 {
        let mut rng = StdRng::seed_from_u64(seed);
        let thread = topic(&mut store);
        // Use insertion order to break ties independently of SQLite and the message IDs.
        let mut posts: Vec<(u64, String)> = vec![];
        let mut seen = [None; ACTORS.len()];
        let mut latest = None;
        for step in 0..24 {
            let actor = rng.random_range(0..ACTORS.len());
            let (id, via) = ACTORS[actor];
            let now = rng.random_range(1..=5);
            let target = if posts.is_empty() || rng.random_bool(0.4) {
                let author = match via {
                    "human" => Principal::Human { id: id.into() },
                    _ => Principal::Agent { id: id.into() },
                };
                let post = store
                    .append_message(&thread, &author, "comment", "Post", now)
                    .unwrap();
                let position = (now, posts.len());
                posts.push((now, post.id));
                latest = latest.max(Some(position));
                position
            } else {
                // The extra index asks the store to resolve the latest post.
                let index = rng.random_range(0..=posts.len());
                let explicit = posts.get(index);
                store
                    .mark_thread_read(&thread, id, via, explicit.map(|(_, id)| id.as_str()), now)
                    .unwrap();
                explicit
                    .map(|(at, _)| (*at, index))
                    .unwrap_or_else(|| latest.unwrap())
            };
            seen[actor] = seen[actor].max(Some(target));
            let receipts = store.list_thread_reads(&thread).unwrap();
            for (i, (pid, _)) in ACTORS.iter().enumerate() {
                let actual = receipts.iter().find(|r| r.principal_id == *pid);
                let expected = seen[i].map(|(_, index)| &posts[index].1);
                assert_eq!(
                    actual.and_then(|r| r.last_read_message_id.as_ref()),
                    expected,
                    "seed {seed}, step {step}, principal {pid}"
                );
            }
            let unread = !ACTORS
                .iter()
                .zip(seen)
                .any(|((_, via), cursor)| *via == "human" && cursor == latest);
            assert_eq!(
                store.get_thread(&thread).unwrap().unread_for_human,
                unread,
                "seed {seed}, step {step}"
            );
        }
    }
}
