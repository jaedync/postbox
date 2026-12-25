//! Wave 4A TDD tests for B18 (WAL RO connection pool + token revocation hooks)
//! and B19 (single-tx coalescing keeping PRAGMA synchronous = FULL + PRAGMA temp_store = MEMORY).

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;

use postbox_artifacts::scanner::PublishPolicy;
use postbox_artifacts::ArtifactKind;
use postbox_core::{Command, Config, Principal, ThreadState};
use postbox_store::artifacts::{PublishArtifactInput, SubmitAnswerInput};
use postbox_store::{ActivityKind, ActivityStatus, NewActivity, Store, StoreError, DEFAULT_READ_POOL_SIZE};
use serde_json::json;

#[test]
fn b18_b19_pragmas_preserve_full_sync_and_open_read_pool() {
    let mem = Store::open_in_memory(Config::default()).unwrap();
    assert!(
        mem.open_read_pool(DEFAULT_READ_POOL_SIZE).unwrap().is_none(),
        "in-memory stores must not open a file read pool"
    );

    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("pragmas.db");
    let mut writer = Store::open(&db, Config::default()).unwrap();

    // STRICT DURABILITY: PRAGMA synchronous MUST remain FULL (2), never NORMAL (1).
    let (sync_mode, temp_store): (i64, i64) = writer.pragma_synchronous_and_temp_store().unwrap();
    assert_eq!(sync_mode, 2, "PRAGMA synchronous must remain FULL (2)");
    assert_eq!(temp_store, 2, "PRAGMA temp_store must be MEMORY (2)");

    let pool = writer
        .open_read_pool(DEFAULT_READ_POOL_SIZE)
        .unwrap()
        .expect("file-backed store must open a WAL read pool");
    assert_eq!(pool.size(), DEFAULT_READ_POOL_SIZE);

    let t = writer
        .create_thread("wal-vis", "WAL Visibility", Store::target_any(), [], 100)
        .unwrap();

    // Checked-out RO connection sees the committed write immediately and enforces query_only = ON.
    let ro = pool.checkout();
    let (query_only, busy_timeout, ro_temp_store) = ro.pragma_read_only_settings().unwrap();
    assert_eq!(query_only, 1, "RO pool connection must set PRAGMA query_only = ON");
    assert_eq!(busy_timeout, 5000, "RO pool connection must set PRAGMA busy_timeout = 5000");
    assert_eq!(ro_temp_store, 2, "RO pool connection must set PRAGMA temp_store = MEMORY");
    assert_eq!(ro.get_thread(&t.id).unwrap().title, "WAL Visibility");
}

#[test]
fn b18_read_pool_serves_concurrent_readers_under_full_sync_writer() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("concurrent.db");
    let mut writer = Store::open(&db, Config::default()).unwrap();
    let human = Principal::Human { id: "owner".into() };
    let t = writer
        .create_thread("conc", "Concurrent WAL", Store::target_any(), [], 100)
        .unwrap();
    let tid = t.id.clone();

    let pool = Arc::new(
        writer
            .open_read_pool(6)
            .unwrap()
            .expect("file-backed store opens pool"),
    );

    let done = Arc::new(AtomicBool::new(false));
    let reads = Arc::new(AtomicUsize::new(0));
    let mut handles = Vec::new();
    for _ in 0..4 {
        let pool_c = Arc::clone(&pool);
        let done_c = Arc::clone(&done);
        let reads_c = Arc::clone(&reads);
        let tid_c = tid.clone();
        handles.push(thread::spawn(move || {
            let mut prev_count = 0u64;
            while !done_c.load(Ordering::Relaxed) {
                let ro = pool_c.checkout();
                let summary = ro.get_thread(&tid_c).expect("RO get_thread must succeed");
                assert!(
                    summary.message_count >= prev_count,
                    "message_count must be monotonic across WAL reads"
                );
                prev_count = summary.message_count;
                reads_c.fetch_add(1, Ordering::Relaxed);
            }
        }));
    }

    for i in 0..12u64 {
        writer
            .append_message(&tid, &human, "comment", &format!("msg {i}"), 200 + i)
            .unwrap();
    }
    done.store(true, Ordering::Relaxed);
    for h in handles {
        h.join().unwrap();
    }
    assert!(reads.load(Ordering::Relaxed) > 0);
    let ro = pool.checkout();
    assert_eq!(ro.get_thread(&tid).unwrap().message_count, 12);
}

#[test]
fn b19_with_immediate_tx_coalesces_writes_and_rolls_back_atomically() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = Principal::Human { id: "owner".into() };
    let agent = Principal::Agent { id: "worker".into() };

    let art = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "approve-form".into(),
                title: "Approve Form".into(),
                kind: ArtifactKind::Form,
                body: None,
                payload: Some(json!({
                    "fields": [{ "id": "ok", "type": "confirm", "label": "Approve?" }]
                })),
                thread_id: None,
                create_thread: true,
                thread_slug: None,
                initial_phase: Default::default(),
                policy: PublishPolicy::default(),
                custom_infra_patterns: vec![],
            },
            &agent,
            100,
        )
        .unwrap();
    let aid = art.artifact.id.clone();
    let tid = art.artifact.thread_id.clone().unwrap();
    store
        .apply_command(&tid, &Command::AgentClaim { agent: "worker".into() }, &agent, 101)
        .unwrap();
    store
        .apply_command(&tid, &Command::AgentAskHuman { agent: "worker".into() }, &agent, 102)
        .unwrap();

    // 1. Rollback test: if the outer closure fails after multiple writes, ALL writes roll back.
    let err_res: Result<(), StoreError> = store.with_immediate_tx(|s| {
        assert!(!s.is_autocommit(), "must be inside BEGIN IMMEDIATE transaction");
        let mut ans = BTreeMap::new();
        ans.insert("ok".into(), json!(true));
        s.submit_form_response(
            &aid,
            SubmitAnswerInput {
                expected_rev: 0,
                expected_artifact_rev: Some(1),
                answers: ans,
                feedback: String::new(),
                allow_partial: false,
            },
            &human,
            110,
        )
        .map_err(|e| StoreError::InvalidInput(e.to_string()))?;
        s.append_message(&tid, &human, "form_answer", "rolled back", 110)?;
        Err(StoreError::InvalidInput("abort outer tx".into()))
    });
    assert!(err_res.is_err());
    assert!(store.is_autocommit(), "rollback must restore autocommit");
    assert_eq!(store.list_form_answers(&aid, true).unwrap().answers.len(), 0);
    assert_eq!(store.list_messages(&tid).unwrap().len(), 0);

    // 2. Coalesced commit test: nested savepoint failure (InvalidState) does not abort outer tx.
    store
        .with_immediate_tx(|s| -> Result<(), StoreError> {
            assert!(!s.is_autocommit(), "outer BEGIN IMMEDIATE active");
            let mut ans = BTreeMap::new();
            ans.insert("ok".into(), json!(true));
            let stored = s
                .submit_form_response(
                    &aid,
                    SubmitAnswerInput {
                        expected_rev: 0,
                        expected_artifact_rev: Some(1),
                        answers: ans,
                        feedback: String::new(),
                        allow_partial: false,
                    },
                    &human,
                    120,
                )
                .map_err(|e| StoreError::InvalidInput(e.to_string()))?;
            // Deliberate InvalidState (AgentRenew by non-owner in Inbox) must roll back only its savepoint.
            let _ = s.apply_command(&tid, &Command::AgentRenew { agent: "other".into() }, &agent, 120);
            s.apply_command(
                &tid,
                &Command::HumanApprove { principal: human.clone() },
                &human,
                120,
            )?;
            s.record_approval_scope(&tid, &stored.artifact_id, stored.artifact_rev)?;
            s.apply_command(
                &tid,
                &Command::HumanHandoff {
                    principal: human.clone(),
                    next_target: postbox_core::Target::Any,
                },
                &human,
                120,
            )?;
            s.append_message(&tid, &human, "form_answer", "approved!", 120)?;
            s.record_activity(NewActivity {
                kind: ActivityKind::FormAnswered,
                correlation_id: Some(aid.clone()),
                from_peer: "owner".into(),
                from_handle: "you".into(),
                to_peer: None,
                to_handle: None,
                thread_id: Some(tid.clone()),
                thread_title: Some("Approve Form".into()),
                body: "approved!".into(),
                status: ActivityStatus::Sent,
                latency_ms: None,
                created_at: 120,
            })?;
            let ev_json = json!({
                "seq": 1,
                "at": 120,
                "kind": "thread_state_changed",
                "thread_id": tid,
                "phase": "waiting_agent",
                "deliveries": []
            })
            .to_string();
            assert!(s.persist_publication(1, 120, &ev_json, 1, None)?);
            assert!(!s.is_autocommit(), "still inside the single outer transaction");
            Ok(())
        })
        .unwrap();

    assert!(store.is_autocommit(), "commit must restore autocommit");
    assert_eq!(store.list_form_answers(&aid, true).unwrap().answers.len(), 1);
    assert_eq!(store.list_messages(&tid).unwrap().len(), 1);
    assert!(matches!(
        store.get_thread(&tid).unwrap().record.state,
        ThreadState::WaitingAgent { .. }
    ));
    assert_eq!(store.get_event_seq().unwrap(), 1);
}

#[test]
fn b18_token_revocation_hook_fires_on_all_revocation_paths() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_c = Arc::clone(&hits);
    store.on_token_revoked(move || {
        hits_c.fetch_add(1, Ordering::SeqCst);
    });

    let (t1, _s1) = store.issue_scoped_token("human", "owner", "tok1", 10).unwrap();
    let (_t2, s2) = store.issue_scoped_token("human", "owner", "tok2", 11).unwrap();
    let (_t3, _s3) = store.issue_scoped_token("human", "owner", "tok3", 12).unwrap();
    let (_t4, s4) = store.issue_scoped_token("human", "owner", "tok4", 13).unwrap();

    store.revoke_token(&t1.id, 20).unwrap();
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    assert!(store.revoke_token_by_secret(&s2, 21).unwrap());
    assert_eq!(hits.load(Ordering::SeqCst), 2);

    // Revoking unknown secret does not fire spurious invalidations.
    assert!(!store.revoke_token_by_secret("pbx_unknown", 22).unwrap());
    assert_eq!(hits.load(Ordering::SeqCst), 2);

    // Revoke other human tokens keeping s4 -> revokes t3 -> fires hook.
    assert_eq!(store.revoke_other_human_tokens("owner", Some(&s4), 23).unwrap(), 1);
    assert_eq!(hits.load(Ordering::SeqCst), 3);
}
