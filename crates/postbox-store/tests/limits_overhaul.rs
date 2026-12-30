//! RED->GREEN tests for PR B store default-limits overhaul:
//! - Unlimited `peer_traffic` retention by default, optional env/setter cap, never prune pending asks
//! - `ActivityFilter::offset` pagination (`has_more`, `next_offset`)
//! - Artifact list, thread attachment, and search offset pagination
//! - Form feedback limit raised to 64,000 characters
//! - SQLite `event_replay` metadata and streaming range visit helpers

use std::collections::BTreeMap;

use postbox_artifacts::{ArtifactError, ArtifactKind};
use postbox_core::{Config, Principal};
use postbox_store::artifacts::{
    ArtifactStoreError, InitialThreadPhase, PublishArtifactInput, SubmitAnswerInput,
    MAX_FORM_FEEDBACK_CHARS,
};
use postbox_store::{
    ActivityFilter, ActivityKind, ActivityStatus, NewActivity, Store, StoreError,
    ACTIVITY_PRUNE_THRESHOLD, MAX_PROTECTED_PENDING_ASKS,
};
use serde_json::json;

fn send_activity(i: u64) -> NewActivity {
    NewActivity {
        kind: ActivityKind::Send,
        correlation_id: None,
        from_peer: "alice@m1".into(),
        from_handle: "alice".into(),
        to_peer: Some("bob@m1".into()),
        to_handle: Some("bob".into()),
        thread_id: None,
        thread_title: None,
        body: format!("msg-{i:05}"),
        status: ActivityStatus::Sent,
        latency_ms: None,
        created_at: i,
    }
}

fn pending_ask_activity(i: u64) -> NewActivity {
    NewActivity {
        kind: ActivityKind::Ask,
        correlation_id: Some(format!("ask-{i:05}")),
        from_peer: "alice@m1".into(),
        from_handle: "alice".into(),
        to_peer: Some("bob@m1".into()),
        to_handle: Some("bob".into()),
        thread_id: None,
        thread_title: None,
        body: format!("question-{i:05}"),
        status: ActivityStatus::Pending,
        latency_ms: None,
        created_at: i,
    }
}

#[test]
fn peer_traffic_retention_is_unlimited_by_default_and_never_prunes_pending_asks() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    assert_eq!(store.activity_retention_cap(), None);

    let total_rows = (ACTIVITY_PRUNE_THRESHOLD + 50) as u64;
    store
        .with_immediate_tx(|s| -> Result<(), StoreError> {
            for i in 1..=total_rows {
                s.record_activity(send_activity(i))?;
            }
            Ok(())
        })
        .unwrap();

    // Paginate through the full feed and verify zero rows were pruned by default.
    let mut collected = 0usize;
    let mut offset = 0usize;
    loop {
        let feed = store
            .query_activity(ActivityFilter {
                limit: Some(500),
                offset: Some(offset),
                ..Default::default()
            })
            .unwrap();
        collected += feed.items.len();
        if feed.has_more {
            let next = feed.next_offset.expect("has_more must provide next_offset");
            assert_eq!(next, offset + feed.items.len());
            offset = next;
        } else {
            assert_eq!(feed.next_offset, None);
            break;
        }
    }
    assert_eq!(collected as u64, total_rows);

    // Enabling an explicit retention cap prunes only non-pending rows and NEVER prunes pending asks.
    let mut capped = Store::open_in_memory(Config::default()).unwrap();
    capped.set_activity_retention_cap(Some(25));
    let pending_count = (MAX_PROTECTED_PENDING_ASKS + 250) as u64;
    capped
        .with_immediate_tx(|s| -> Result<(), StoreError> {
            for i in 1..=pending_count {
                s.record_activity(pending_ask_activity(i))?;
            }
            for i in 1..=60u64 {
                s.record_activity(send_activity(100_000 + i))?;
            }
            Ok(())
        })
        .unwrap();

    let pending_asks = capped.list_ask_peers().unwrap();
    assert_eq!(
        pending_asks.len() as u64,
        pending_count,
        "pending asks must never be pruned even when retention cap is active"
    );
    let sends = capped
        .query_activity(ActivityFilter {
            kind: Some(ActivityKind::Send),
            limit: Some(500),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(sends.items.len(), 25);
    assert_eq!(sends.items.first().unwrap().body, "msg-100060");
    assert_eq!(sends.items.last().unwrap().body, "msg-100036");
}

#[test]
fn activity_query_offset_pagination_handles_boundaries_and_overflow() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    for i in 1..=7u64 {
        store.record_activity(send_activity(i)).unwrap();
    }

    let p1 = store
        .query_activity(ActivityFilter {
            limit: Some(3),
            offset: Some(0),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(p1.items.len(), 3);
    assert_eq!(p1.items[0].created_at, 7);
    assert_eq!(p1.items[2].created_at, 5);
    assert!(p1.has_more);
    assert_eq!(p1.next_offset, Some(3));

    let p2 = store
        .query_activity(ActivityFilter {
            limit: Some(3),
            offset: p1.next_offset,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(p2.items.len(), 3);
    assert_eq!(p2.items[0].created_at, 4);
    assert_eq!(p2.items[2].created_at, 2);
    assert!(p2.has_more);
    assert_eq!(p2.next_offset, Some(6));

    let p3 = store
        .query_activity(ActivityFilter {
            limit: Some(3),
            offset: p2.next_offset,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(p3.items.len(), 1);
    assert_eq!(p3.items[0].created_at, 1);
    assert!(!p3.has_more);
    assert_eq!(p3.next_offset, None);

    let past_end = store
        .query_activity(ActivityFilter {
            limit: Some(3),
            offset: Some(usize::MAX),
            ..Default::default()
        })
        .unwrap();
    assert!(past_end.items.is_empty());
    assert!(!past_end.has_more);
    assert_eq!(past_end.next_offset, None);
}

#[test]
fn artifacts_list_thread_and_search_pagination_are_deterministic() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = Principal::Human {
        id: "owner".into(),
    };
    let thread = store
        .create_thread("topic", "Topic", Store::target_any(), [], 1)
        .unwrap();

    // Publish 5 artifacts at the SAME timestamp to verify deterministic tie-breaking across pages.
    for i in 1..=5 {
        store
            .publish_artifact(
                PublishArtifactInput {
                    artifact_id: None,
                    slug: format!("note-{i}"),
                    title: format!("Needle Report {i}"),
                    kind: ArtifactKind::Markdown,
                    body: Some(format!("Body for needle item {i}")),
                    payload: None,
                    thread_id: Some(thread.id.clone()),
                    create_thread: false,
                    thread_slug: None,
                    initial_phase: InitialThreadPhase::Inbox,
                    policy: Default::default(),
                    custom_infra_patterns: Vec::new(),
                },
                &human,
                100,
            )
            .unwrap();
    }

    let (page1, more1) = store.list_artifacts_page(None, true, 2, 0).unwrap();
    let (page2, more2) = store.list_artifacts_page(None, true, 2, 2).unwrap();
    let (page3, more3) = store.list_artifacts_page(None, true, 2, 4).unwrap();
    assert_eq!((page1.len(), more1), (2, true));
    assert_eq!((page2.len(), more2), (2, true));
    assert_eq!((page3.len(), more3), (1, false));
    let mut ids: Vec<String> = page1
        .iter()
        .chain(&page2)
        .chain(&page3)
        .map(|a| a.id.clone())
        .collect();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), 5);

    let (t1, tmore1) = store
        .list_thread_artifacts_page(&thread.id, None, true, 3, 0)
        .unwrap();
    let (t2, tmore2) = store
        .list_thread_artifacts_page(&thread.id, None, true, 3, 3)
        .unwrap();
    assert_eq!((t1.len(), tmore1), (3, true));
    assert_eq!((t2.len(), tmore2), (2, false));

    let (s1, smore1) = store.search_artifacts_page("needle", true, 2, 0).unwrap();
    let (s2, smore2) = store.search_artifacts_page("needle", true, 2, 2).unwrap();
    let (s3, smore3) = store.search_artifacts_page("needle", true, 2, 4).unwrap();
    assert_eq!((s1.len(), smore1), (2, true));
    assert_eq!((s2.len(), smore2), (2, true));
    assert_eq!((s3.len(), smore3), (1, false));
}

#[test]
fn form_feedback_limit_allows_64000_chars_and_rejects_64001() {
    assert_eq!(MAX_FORM_FEEDBACK_CHARS, 64_000);
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = Principal::Human {
        id: "owner".into(),
    };
    let published = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "check".into(),
                title: "Check".into(),
                kind: ArtifactKind::Form,
                body: None,
                payload: Some(json!({
                    "fields": [{ "type": "confirm", "id": "ok", "label": "Ok", "required": true }]
                })),
                thread_id: None,
                create_thread: false,
                thread_slug: None,
                initial_phase: InitialThreadPhase::Inbox,
                policy: Default::default(),
                custom_infra_patterns: Vec::new(),
            },
            &human,
            10,
        )
        .unwrap();

    let mut answers = BTreeMap::new();
    answers.insert("ok".into(), json!(true));

    let over = "ą".repeat(MAX_FORM_FEEDBACK_CHARS + 1);
    let err = store
        .submit_form_response(
            &published.artifact.id,
            SubmitAnswerInput {
                expected_rev: 0,
                expected_artifact_rev: Some(1),
                answers: answers.clone(),
                feedback: over,
                allow_partial: false,
            },
            &human,
            11,
        )
        .unwrap_err();
    assert!(matches!(
        err,
        ArtifactStoreError::Artifact(ArtifactError::Validation(_))
    ));

    let exact = "ą".repeat(MAX_FORM_FEEDBACK_CHARS);
    let saved = store
        .submit_form_response(
            &published.artifact.id,
            SubmitAnswerInput {
                expected_rev: 0,
                expected_artifact_rev: Some(1),
                answers,
                feedback: exact.clone(),
                allow_partial: false,
            },
            &human,
            12,
        )
        .unwrap();
    assert_eq!(saved.feedback.as_deref(), Some(exact.as_str()));
}

#[test]
fn event_replay_metadata_and_streaming_range_visit_work() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    for seq in 1..=5u64 {
        let payload = format!(r#"{{"seq":{seq},"kind":"ask_replied"}}"#);
        assert!(store.persist_replay_event(seq, seq, &payload, 1).unwrap());
    }
    let meta = store.replay_metadata().unwrap();
    assert_eq!(meta.len(), 5);
    assert_eq!(meta[0].0, 1);
    assert_eq!(meta[4].0, 5);
    assert_eq!(meta[0].1, r#"{"seq":1,"kind":"ask_replied"}"#.len());

    let mut visited = Vec::new();
    store
        .replay_range_visit(1, 4, |json| {
            visited.push(json.to_string());
            visited.len() < 2
        })
        .unwrap();
    assert_eq!(visited.len(), 2);
    assert!(visited[0].contains(r#""seq":2"#));
    assert!(visited[1].contains(r#""seq":3"#));
}

#[test]
fn r1_m2_activity_retention_cap_clamps_extreme_values_without_i64_wrap() {
    use postbox_store::activity::parse_activity_retention_cap;

    let max_i64 = i64::MAX as usize;
    let over_i64 = (i64::MAX as u128 + 1).to_string();
    let max_usize = usize::MAX.to_string();

    assert_eq!(parse_activity_retention_cap(Some(&over_i64)), Some(max_i64));
    assert_eq!(parse_activity_retention_cap(Some(&max_usize)), Some(max_i64));
    assert_eq!(parse_activity_retention_cap(Some("invalid")), None);
    assert_eq!(parse_activity_retention_cap(Some("-5")), None);
    assert_eq!(parse_activity_retention_cap(Some("0")), None);
    assert_eq!(parse_activity_retention_cap(Some("unlimited")), None);

    // Direct extreme caps on Store must never wrap threshold/cap to a negative i64 in SQLite.
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    store.set_activity_retention_cap(Some(usize::MAX));
    for i in 1..=5u64 {
        store.record_activity(send_activity(i)).unwrap();
    }
    store.set_activity_retention_cap(Some(max_i64 - 1));
    store.record_activity(send_activity(6)).unwrap();

    let feed = store
        .query_activity(ActivityFilter {
            limit: Some(50),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(feed.items.len(), 6);
}
