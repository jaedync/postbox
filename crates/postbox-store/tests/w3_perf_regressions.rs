//! Wave 3 performance & correctness regression tests (B01, B02, B35, T9).

use std::collections::BTreeMap;

use postbox_artifacts::scanner::PublishPolicy;
use postbox_artifacts::ArtifactKind;
use postbox_core::{Command, Config, Principal, ThreadState};
use postbox_store::artifacts::PublishArtifactInput;
use postbox_store::{ActivityFilter, ActivityKind, ActivityStatus, NewActivity, Store};

#[test]
fn b01_sweep_due_skips_non_due_threads_and_emits_zero_quiet_audit_rows() {
    let mut store = Store::open_in_memory(Config {
        lease_ttl: 600,
        max_hops: Some(2),
        max_wakes_per_agent: Some(8),
    })
    .unwrap();
    let agent = Principal::Agent { id: "worker".into() };
    let human = Principal::Human { id: "owner".into() };

    let working = store
        .create_thread("work", "Working thread", Store::target_any(), [], 100)
        .unwrap();
    store
        .apply_command(
            &working.id,
            &Command::AgentClaim {
                agent: "worker".into(),
            },
            &agent,
            101,
        )
        .unwrap();

    let snoozed = store
        .create_thread("snz", "Snoozed thread", Store::target_any(), [], 100)
        .unwrap();
    store
        .apply_command(
            &snoozed.id,
            &Command::HumanSnooze {
                principal: human.clone(),
                wake_at: 800,
            },
            &human,
            102,
        )
        .unwrap();

    // Sweeping before lease_until (701) and wake_at (800) must change nothing and write zero clock audit rows.
    for tick in [105, 200, 500, 700] {
        let rep = store.sweep_due_detailed(tick).unwrap();
        assert!(rep.changed.is_empty(), "nothing due at {tick}");
        assert!(rep.errors.is_empty(), "no errors at {tick}");
    }
    let work_audit = store.list_thread_audit(&working.id).unwrap();
    assert!(
        !work_audit.iter().any(|e| e.actor == "clock"),
        "non-due working thread must not accumulate clock tick audit rows: {work_audit:?}"
    );
    let snz_audit = store.list_thread_audit(&snoozed.id).unwrap();
    assert!(
        !snz_audit.iter().any(|e| e.actor == "clock"),
        "non-due snoozed thread must not accumulate clock tick audit rows: {snz_audit:?}"
    );

    // At 701, only the working thread expires.
    let rep701 = store.sweep_due_detailed(701).unwrap();
    assert_eq!(rep701.changed, vec![working.id.clone()]);
    assert!(matches!(
        store.get_thread(&working.id).unwrap().record.state,
        ThreadState::WaitingAgent { .. }
    ));
    assert_eq!(store.get_thread_phase(&working.id).unwrap(), "waiting_agent");
    assert_eq!(store.get_thread_phase(&snoozed.id).unwrap(), "snoozed");

    // At 800, the snoozed thread wakes to inbox.
    let rep800 = store.sweep_due_detailed(800).unwrap();
    assert_eq!(rep800.changed, vec![snoozed.id.clone()]);
    assert_eq!(store.get_thread_phase(&snoozed.id).unwrap(), "inbox");
}

#[test]
fn b02_cascade_fk_indexes_exist_and_rowid_fts_purge_cleans_all_entries() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("b02.db");
    let mut store = Store::open(&db_path, Config::default()).unwrap();
    let human = Principal::Human { id: "owner".into() };

    let t = store
        .create_thread("purge-me", "PurgeTitleToken", Store::target_any(), [], 100)
        .unwrap();
    store
        .append_message(&t.id, &human, "note", "PurgeBodyToken", 101)
        .unwrap();
    let art = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "art-purge".into(),
                title: "ArtPurgeTitle".into(),
                kind: ArtifactKind::Markdown,
                body: Some("ArtPurgeBody".into()),
                payload: None,
                thread_id: Some(t.id.clone()),
                create_thread: false,
                thread_slug: None,
                initial_phase: Default::default(),
                policy: PublishPolicy::default(),
                custom_infra_patterns: vec![],
            },
            &human,
            102,
        )
        .unwrap();

    // Verify all 5 missing ON DELETE CASCADE FK indexes exist in sqlite_master.
    let conn = rusqlite::Connection::open(&db_path).unwrap();
    let indexes: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
            .unwrap();
        stmt.query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    };
    for expected in [
        "idx_threads_due",
        "idx_answers_thread",
        "idx_event_replay_thread",
        "idx_event_replay_artifact",
        "idx_artifact_reads_artifact",
        "idx_fts_artifact_revs_artifact",
    ] {
        assert!(
            indexes.iter().any(|n| n == expected),
            "missing required FK index `{expected}`; found: {indexes:?}"
        );
    }

    // Verify B01 sweeper query uses idx_threads_due (not idx_threads_phase) without needing ANALYZE.
    let plan: Vec<String> = {
        let mut stmt = conn
            .prepare(
                "EXPLAIN QUERY PLAN
                 SELECT id FROM threads
                  WHERE trashed_at IS NULL AND phase = 'working' AND next_due_at IS NOT NULL AND next_due_at <= 500
                 UNION ALL
                 SELECT id FROM threads
                  WHERE trashed_at IS NULL AND phase = 'snoozed' AND next_due_at IS NOT NULL AND next_due_at <= 500",
            )
            .unwrap();
        stmt.query_map([], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    };
    let due_hits = plan.iter().filter(|line| line.contains("idx_threads_due")).count();
    assert_eq!(
        due_hits, 2,
        "B01 sweeper query must seek idx_threads_due for both working and snoozed phases: {plan:?}"
    );

    assert!(!store.search("PurgeTitleToken", 10).unwrap().is_empty());
    assert_eq!(store.search("PurgeBodyToken", 10).unwrap().len(), 1);
    assert_eq!(
        store.search_artifacts("ArtPurgeBody", true, 10).unwrap().len(),
        1
    );

    store.purge_thread(&t.id, true, "owner", 110).unwrap();
    assert!(store.search("PurgeTitleToken", 10).unwrap().is_empty());
    assert!(store.search("PurgeBodyToken", 10).unwrap().is_empty());

    store
        .purge_artifact(&art.artifact.id, true, "owner", 111)
        .unwrap();
    assert!(store
        .search_artifacts("ArtPurgeBody", true, 10)
        .unwrap()
        .is_empty());
}

#[test]
fn b35_and_t9_meta_thread_title_batched_reactions_and_sql_activity_parity() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = Principal::Human { id: "owner".into() };

    let t = store
        .create_thread("fast", "Fast Title", Store::target_any(), [], 100)
        .unwrap();
    assert_eq!(
        store.get_thread_title(&t.id).unwrap().as_deref(),
        Some("Fast Title")
    );
    assert_eq!(store.get_thread_title("missing-id").unwrap(), None);

    // Batched reactions across multiple messages preserve exact order and viewer flag.
    let m1 = store
        .append_message(&t.id, &human, "comment", "first", 101)
        .unwrap();
    let m2 = store
        .append_message(&t.id, &human, "comment", "second", 102)
        .unwrap();
    store
        .toggle_reaction(&t.id, &m1.id, "owner", "human", "👍", 103)
        .unwrap();
    store
        .toggle_reaction(&t.id, &m1.id, "bot-1", "agent", "👍", 104)
        .unwrap();
    store
        .toggle_reaction(&t.id, &m1.id, "bot-1", "agent", "🎉", 105)
        .unwrap();
    store
        .toggle_reaction(&t.id, &m2.id, "bot-1", "agent", "🚀", 106)
        .unwrap();

    let enriched = store.list_messages_enriched(&t.id, Some("owner")).unwrap();
    assert_eq!(enriched.len(), 2);
    assert_eq!(enriched[0].reactions.len(), 2);
    assert_eq!(enriched[0].reactions[0].emoji, "👍");
    assert_eq!(enriched[0].reactions[0].count, 2);
    assert!(enriched[0].reactions[0].reacted_by_me);
    assert_eq!(enriched[0].reactions[1].emoji, "🎉");
    assert!(!enriched[0].reactions[1].reacted_by_me);
    assert_eq!(enriched[1].reactions.len(), 1);
    assert_eq!(enriched[1].reactions[0].emoji, "🚀");
    assert!(!enriched[1].reactions[0].reacted_by_me);

    // Artifact meta lookup matches full get_artifact without loading body/re-sanitizing HTML.
    let html_art = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "big-html".into(),
                title: "Big HTML".into(),
                kind: ArtifactKind::Html,
                body: Some("<h1>Hello</h1><script>alert(1)</script>".into()),
                payload: None,
                thread_id: Some(t.id.clone()),
                create_thread: false,
                thread_slug: None,
                initial_phase: Default::default(),
                policy: PublishPolicy {
                    private: true,
                    allow_infra: false,
                },
                custom_infra_patterns: vec![],
            },
            &human,
            107,
        )
        .unwrap();
    let meta = store.get_artifact_meta(&html_art.artifact.id).unwrap();
    assert_eq!(meta.artifact.id, html_art.artifact.id);
    assert_eq!(meta.artifact.thread_id.as_deref(), Some(t.id.as_str()));
    assert!(meta.artifact.private);
    assert!(meta.revision_private);

    // Activity SQL aggregation matches expected items, conversations, and graph.
    for i in 0..10u64 {
        store
            .record_activity(NewActivity {
                kind: if i % 3 == 0 {
                    ActivityKind::Ask
                } else {
                    ActivityKind::Send
                },
                correlation_id: Some(format!("c-{i}")),
                from_peer: if i % 2 == 0 { "a@h".into() } else { "b@h".into() },
                from_handle: if i == 9 {
                    String::new()
                } else if i % 2 == 0 {
                    "alpha".into()
                } else {
                    "beta".into()
                },
                to_peer: Some(if i % 2 == 0 { "b@h".into() } else { "a@h".into() }),
                to_handle: Some(if i % 2 == 0 { "beta".into() } else { "alpha".into() }),
                thread_id: Some(t.id.clone()),
                thread_title: Some("Fast Title".into()),
                body: format!("msg-{i}"),
                status: if i % 3 == 0 {
                    ActivityStatus::Pending
                } else {
                    ActivityStatus::Sent
                },
                latency_ms: None,
                created_at: 200 + i,
            })
            .unwrap();
    }
    let feed = store
        .query_activity(ActivityFilter {
            limit: Some(3),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(feed.items.len(), 3);
    assert_eq!(feed.items[0].body, "msg-9");
    assert_eq!(feed.conversations.len(), 1);
    assert_eq!(feed.conversations[0].message_count, 10);
    assert_eq!(feed.conversations[0].pending_asks, 4); // i = 0, 3, 6, 9
    assert_eq!(feed.conversations[0].last_body, "msg-9");
    assert_eq!(feed.conversations[0].handle_a, "alpha");
    assert_eq!(feed.conversations[0].handle_b, "beta");
    assert_eq!(feed.graph.nodes.len(), 2);
    assert_eq!(feed.graph.edges.len(), 2);
    let edge_map: BTreeMap<(&str, &str), u64> = feed
        .graph
        .edges
        .iter()
        .map(|e| ((e.from.as_str(), e.to.as_str()), e.count))
        .collect();
    assert_eq!(edge_map[&("a@h", "b@h")], 5);
    assert_eq!(edge_map[&("b@h", "a@h")], 5);

    // Trash thread -> get_thread_title returns None.
    store.trash_thread(&t.id, "owner", 300, 60).unwrap();
    assert_eq!(store.get_thread_title(&t.id).unwrap(), None);
}

#[test]
fn h3_concurrent_store_open_migrates_legacy_db_without_duplicate_column_error() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("legacy-concurrent.db");
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
            CREATE TABLE threads (
                id TEXT PRIMARY KEY,
                slug TEXT NOT NULL,
                title TEXT NOT NULL,
                state_json TEXT NOT NULL,
                phase TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE artifacts (
                id TEXT PRIMARY KEY,
                slug TEXT NOT NULL,
                title TEXT NOT NULL,
                kind TEXT NOT NULL,
                private INTEGER NOT NULL DEFAULT 0,
                current_rev INTEGER NOT NULL DEFAULT 1,
                server_rev INTEGER NOT NULL DEFAULT 0,
                thread_id TEXT,
                author TEXT NOT NULL,
                via TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );",
        )
        .unwrap();
    }

    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
    let mut handles = Vec::new();
    for _ in 0..2 {
        let p = db_path.clone();
        let b = std::sync::Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            Store::open(&p, Config::default()).expect("concurrent Store::open must migrate cleanly")
        }));
    }
    for h in handles {
        let s = h.join().unwrap();
        assert_eq!(s.list_threads(None).unwrap().len(), 0);
    }
}
