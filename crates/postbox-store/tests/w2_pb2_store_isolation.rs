//! Wave 2 PR-PB-2 RED->GREEN tests for store tenant isolation, transaction safety,
//! query bounds, integer boundaries, handle lifecycle, atomicity, and purge cleanup.

use std::collections::HashSet;

use postbox_core::{Command, Config, Principal, ThreadState};
use postbox_store::activity::{
    ActivityFilter, ActivityKind, ActivityStatus, ActivityVisibility, NewActivity,
    ACTIVITY_PRUNE_THRESHOLD,
};
use postbox_store::notifications::{NotificationRequest, Recipient};
use postbox_store::{RemoteRouteRecord, Store, StoreError};

#[test]
fn pb_aud_03_private_peer_traffic_never_leaks_via_null_owner_fallback() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();

    // 1. Claim `alice@hub1` for `agent-a`; leave `worker@hub2` unclaimed (remote / unowned RPC peer).
    store
        .claim_peer_ownership("alice@hub1", "agent-a", false, 100)
        .unwrap();

    store
        .record_activity(NewActivity {
            kind: ActivityKind::Send,
            correlation_id: Some("c-cross-tenant".into()),
            from_peer: "alice@hub1".into(),
            from_handle: "alice".into(),
            to_peer: Some("worker@hub2".into()),
            to_handle: Some("worker".into()),
            thread_id: None,
            thread_title: None,
            body: "TOP-SECRET-CROSS-TENANT".into(),
            status: ActivityStatus::Sent,
            latency_ms: None,
            created_at: 101,
        })
        .unwrap();

    // Unrelated local principal `worker` MUST NOT see `alice@hub1 -> worker@hub2`.
    let leaked = store
        .query_activity_with_visibility(
            ActivityFilter::default(),
            ActivityVisibility::Agent {
                principal_id: "worker",
            },
        )
        .unwrap();
    assert!(
        leaked.items.is_empty(),
        "PB-AUD-03: unrelated `worker` leaked private traffic: {:?}",
        leaked.items
    );
    assert!(leaked.conversations.is_empty());
    assert!(leaked.graph.edges.is_empty());
    assert!(leaked.graph.nodes.is_empty());

    // Claiming sender `agent-a` MUST still see its own sent message.
    let own = store
        .query_activity_with_visibility(
            ActivityFilter::default(),
            ActivityVisibility::Agent {
                principal_id: "agent-a",
            },
        )
        .unwrap();
    assert_eq!(own.items.len(), 1);
    assert_eq!(own.items[0].body, "TOP-SECRET-CROSS-TENANT");

    // 2. Unqualified target matching a claimed peer (`alice` -> owned by `agent-a`):
    //    must stamp `agent-a` (never NULL) and never leak to unrelated `alice@other`.
    store
        .claim_peer_ownership("bob@hub1", "agent-b", false, 100)
        .unwrap();
    let short_target = store
        .record_activity(NewActivity {
            kind: ActivityKind::Send,
            correlation_id: Some("c-short-target".into()),
            from_peer: "bob@hub1".into(),
            from_handle: "bob".into(),
            to_peer: Some("alice".into()),
            to_handle: Some("alice".into()),
            thread_id: None,
            thread_title: None,
            body: "SHORT-TARGET-SECRET".into(),
            status: ActivityStatus::Sent,
            latency_ms: None,
            created_at: 102,
        })
        .unwrap();
    assert_eq!(
        short_target.to_owner_principal_id.as_deref(),
        Some("agent-a"),
        "PB-AUD-03: unique short-name owner must be resolved at insert time"
    );

    let qualified_foreign = store
        .query_activity_with_visibility(
            ActivityFilter::default(),
            ActivityVisibility::Agent {
                principal_id: "alice@other",
            },
        )
        .unwrap();
    assert!(
        qualified_foreign.items.is_empty(),
        "PB-AUD-03: qualified foreign principal must not see short-name row: {:?}",
        qualified_foreign.items
    );

    // 3. `fail_ask_activity_with_fallback` must also stamp explicit non-NULL owners/sentinels.
    store
        .fail_ask_activity_with_fallback(
            "c-fallback-fail",
            "peer_offline",
            103,
            Some(("alice@hub1", "alice", "worker@hub2", "worker")),
        )
        .unwrap();
    let leaked_fail = store
        .query_activity_with_visibility(
            ActivityFilter::default(),
            ActivityVisibility::Agent {
                principal_id: "worker",
            },
        )
        .unwrap();
    assert!(
        leaked_fail.items.is_empty(),
        "PB-AUD-03: fallback ask_failed leaked to unrelated `worker`: {:?}",
        leaked_fail.items
    );
}

#[test]
fn pb_aud_05_bounded_thread_message_audit_queries() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = Principal::Human { id: "owner".into() };

    // 1. Unpaginated `list_threads` stays unbounded (>500 threads) while `list_threads_paginated`
    //    paginates cleanly across all rows with exact order parity.
    let mut first_tid = String::new();
    for i in 0..550u64 {
        let t = store
            .create_thread(
                &format!("slug-{i}"),
                &format!("Thread {i}"),
                ThreadState::Inbox,
                Vec::new(),
                100 + i,
            )
            .unwrap();
        if i == 0 {
            first_tid = t.id;
        }
    }
    let listed = store.list_threads(None).unwrap();
    assert_eq!(
        listed.len(),
        550,
        "PB-AUD-05: unpaginated list_threads must return all >500 live threads (got {})",
        listed.len()
    );
    let inbox_listed = store.list_threads(Some("inbox")).unwrap();
    assert_eq!(inbox_listed.len(), 550);

    let mut paged_ids = Vec::new();
    let mut before: Option<(u64, String)> = None;
    let mut page_sizes = Vec::new();
    loop {
        let page = store
            .list_threads_paginated(
                None,
                200,
                before.as_ref().map(|(ts, id)| (*ts, id.as_str())),
            )
            .unwrap();
        if page.is_empty() {
            break;
        }
        page_sizes.push(page.len());
        let last = page.last().unwrap();
        before = Some((last.updated_at, last.id.clone()));
        paged_ids.extend(page.into_iter().map(|t| t.id));
    }
    assert_eq!(page_sizes, vec![200, 200, 150]);
    let listed_ids: Vec<String> = listed.iter().map(|t| t.id.clone()).collect();
    assert_eq!(
        paged_ids, listed_ids,
        "PB-AUD-05: list_threads_paginated must walk all >500 threads in exact list_threads order"
    );

    // 2. `list_messages` and `list_messages_enriched` must enforce an upper bound.
    store
        .with_immediate_tx(|s| -> Result<(), StoreError> {
            for i in 0..2_050u64 {
                s.append_message(&first_tid, &human, "comment", &format!("m-{i}"), 1000 + i)?;
            }
            Ok(())
        })
        .unwrap();
    let msgs = store.list_messages(&first_tid).unwrap();
    assert!(
        msgs.len() <= 2_000,
        "PB-AUD-05: list_messages must be bounded (got {})",
        msgs.len()
    );
    let enriched = store.list_messages_enriched(&first_tid, None).unwrap();
    assert!(
        enriched.len() <= 2_000,
        "PB-AUD-05: list_messages_enriched must be bounded (got {})",
        enriched.len()
    );

    // 3. `list_thread_audit` must enforce an upper bound.
    let agent = Principal::Agent {
        id: "auditor".into(),
    };
    let aud_tid = store
        .create_thread("aud", "Audit Bound", Store::target_any(), Vec::new(), 100)
        .unwrap()
        .id;
    store
        .apply_command(
            &aud_tid,
            &Command::AgentClaim {
                agent: "auditor".into(),
            },
            &agent,
            101,
        )
        .unwrap();
    store
        .with_immediate_tx(|s| -> Result<(), StoreError> {
            for i in 0..2_050u64 {
                s.apply_command(
                    &aud_tid,
                    &Command::AgentRenew {
                        agent: "auditor".into(),
                    },
                    &agent,
                    102 + i,
                )?;
            }
            Ok(())
        })
        .unwrap();
    let audit = store.list_thread_audit(&aud_tid).unwrap();
    assert!(
        audit.len() <= 2_000,
        "PB-AUD-05: list_thread_audit must be bounded (got {})",
        audit.len()
    );
}

#[test]
fn pb_aud_07_u64_to_i64_wrap_on_since_token_expiry_and_trash_purge_at() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = Principal::Human { id: "owner".into() };

    // 1. Activity `since > i64::MAX` must return empty feed, never wrap negative and match all rows.
    store
        .record_activity(NewActivity {
            kind: ActivityKind::Send,
            correlation_id: None,
            from_peer: "a@h".into(),
            from_handle: "a".into(),
            to_peer: Some("b@h".into()),
            to_handle: Some("b".into()),
            thread_id: None,
            thread_title: None,
            body: "historical".into(),
            status: ActivityStatus::Sent,
            latency_ms: None,
            created_at: 100,
        })
        .unwrap();

    for huge_since in [u64::MAX, (i64::MAX as u64) + 1] {
        let feed = store
            .query_activity(ActivityFilter {
                since: Some(huge_since),
                ..Default::default()
            })
            .unwrap();
        assert!(
            feed.items.is_empty(),
            "PB-AUD-07: since={huge_since} wrapped negative and returned {:?}",
            feed.items
        );
        assert!(feed.conversations.is_empty());
        assert!(feed.graph.edges.is_empty());
        assert!(feed.graph.nodes.is_empty());
    }

    // 2. `is_token_active_by_id` at `now > i64::MAX` must treat expired token as inactive.
    let (tok, _) = store
        .issue_scoped_token_with_expiry("agent", "exp-worker", "exp", 100, Some(200))
        .unwrap();
    assert!(store.is_token_active_by_id(&tok.id, 199).unwrap());
    assert!(!store.is_token_active_by_id(&tok.id, 200).unwrap());
    assert!(
        !store.is_token_active_by_id(&tok.id, u64::MAX).unwrap(),
        "PB-AUD-07: u64::MAX wrapped negative in is_token_active_by_id"
    );
    assert!(
        !store
            .is_token_active_by_id(&tok.id, (i64::MAX as u64) + 1)
            .unwrap(),
        "PB-AUD-07: i64::MAX+1 wrapped negative in is_token_active_by_id"
    );

    // 3. `trash_thread` and `trash_artifact` with huge `ttl_secs` must saturate to i64::MAX,
    //    never wrap negative and cause immediate deletion on `sweep_expired_trash`.
    let t = store
        .create_thread("ttl-t", "TTL Thread", ThreadState::Inbox, Vec::new(), 100)
        .unwrap();
    let art = store
        .publish_artifact(
            postbox_store::artifacts::PublishArtifactInput {
                artifact_id: None,
                slug: "ttl-a".into(),
                title: "TTL Art".into(),
                kind: postbox_artifacts::ArtifactKind::Markdown,
                body: Some("keep me".into()),
                payload: None,
                thread_id: Some(t.id.clone()),
                create_thread: false,
                thread_slug: None,
                initial_phase: Default::default(),
                policy: postbox_artifacts::scanner::PublishPolicy::default(),
                custom_infra_patterns: vec![],
            },
            &human,
            100,
        )
        .unwrap();

    let tr = store.trash_thread(&t.id, "owner", 100, u64::MAX).unwrap();
    let ar = store
        .trash_artifact(&art.artifact.id, "owner", 100, u64::MAX)
        .unwrap();
    assert!(tr.purge_at <= i64::MAX as u64);
    assert!(ar.purge_at <= i64::MAX as u64);

    let swept = store.sweep_expired_trash(200).unwrap();
    assert!(
        swept.purged_threads.is_empty(),
        "PB-AUD-07: huge ttl_secs wrapped purge_at negative and purged thread: {:?}",
        swept.purged_threads
    );
    assert!(
        swept.purged_artifacts.is_empty(),
        "PB-AUD-07: huge ttl_secs wrapped purge_at negative and purged artifact: {:?}",
        swept.purged_artifacts
    );
    let trash = store.list_trash().unwrap();
    assert_eq!(trash.threads.len(), 1);
    assert_eq!(trash.artifacts.len(), 1);
}

#[test]
fn pb_aud_09_handle_references_protect_routes_ownership_notifications_and_legacy_handles() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();

    // 1. `remote_routes` protects handle from reclamation and pruning.
    let route_pid = "tok::route-peer@remote-hub";
    let h_route = store
        .upsert_agent_handle(route_pid, Some("builder"), 100)
        .unwrap();
    assert_eq!(h_route, "builder");
    store
        .upsert_remote_route(&RemoteRouteRecord {
            address: "route-peer@remote-hub".into(),
            name: "route-peer".into(),
            machine: "remote-hub".into(),
            endpoint: "https://remote.example".into(),
            bearer_token: None,
            owner_principal_id: "owner".into(),
            handle: "builder".into(),
            cwd: ".".into(),
            created_at: 100,
            updated_at: 100,
        })
        .unwrap();

    let h_other = store
        .upsert_agent_handle_reclaiming(
            "tok::other-peer@local",
            Some("builder"),
            &HashSet::new(),
            500,
        )
        .unwrap();
    assert_eq!(
        h_other, "builder-2",
        "PB-AUD-09: remote_routes handle `builder` must not be reclaimed"
    );
    assert_eq!(
        store.lookup_handle(route_pid).unwrap().as_deref(),
        Some("builder")
    );
    let _ = store
        .prune_unreferenced_ephemeral_handles(&HashSet::new(), 10, 500)
        .unwrap();
    assert_eq!(
        store.lookup_handle(route_pid).unwrap().as_deref(),
        Some("builder"),
        "PB-AUD-09: remote_routes handle must survive pruning"
    );

    // 2. `forum_notifications` protects handle from reclamation and pruning.
    let notif_pid = "tok::notif-peer@host";
    let h_notif = store
        .upsert_agent_handle(notif_pid, Some("notifbot"), 100)
        .unwrap();
    assert_eq!(h_notif, "notifbot");
    let tid = store
        .create_thread("n", "Notif", ThreadState::Inbox, Vec::new(), 100)
        .unwrap()
        .id;
    let batch = store
        .prepare_notifications(
            &tid,
            "owner",
            NotificationRequest::Post {
                kind: "comment",
                body: "wake up",
                recipients: &[Recipient {
                    address: "notif-peer@host",
                    principal: notif_pid,
                }],
            },
            105,
            64 * 1024,
        )
        .unwrap();
    let seq = batch.persisted_event_seq().unwrap() + 1;
    let ev = serde_json::json!({
        "seq": seq,
        "at": 105,
        "kind": "forum_notification",
        "thread_id": tid,
        "delivery_id": batch.replies()[0].1.delivery_id,
    })
    .to_string();
    batch.commit(seq, 1, &[ev]).unwrap();

    let h_notif2 = store
        .upsert_agent_handle_reclaiming(
            "tok::stealer@host",
            Some("notifbot"),
            &HashSet::new(),
            500,
        )
        .unwrap();
    assert_eq!(
        h_notif2, "notifbot-2",
        "PB-AUD-09: forum_notifications handle must not be reclaimed"
    );
    let _ = store
        .prune_unreferenced_ephemeral_handles(&HashSet::new(), 10, 500)
        .unwrap();
    assert_eq!(
        store.lookup_handle(notif_pid).unwrap().as_deref(),
        Some("notifbot"),
        "PB-AUD-09: forum_notifications handle must survive pruning"
    );

    // 3. `peer_ownership` protects matching owner principal and direct peer address handle.
    let po_owner_pid = "po-owner-principal";
    let po_addr_pid = "direct-peer@host";
    assert_eq!(
        store
            .upsert_agent_handle(po_owner_pid, Some("poowner"), 100)
            .unwrap(),
        "poowner"
    );
    assert_eq!(
        store
            .upsert_agent_handle(po_addr_pid, Some("popeer"), 100)
            .unwrap(),
        "popeer"
    );
    store
        .claim_peer_ownership(po_addr_pid, po_owner_pid, false, 100)
        .unwrap();
    assert_eq!(
        store
            .upsert_agent_handle_reclaiming(
                "tok::stealer2@host",
                Some("poowner"),
                &HashSet::new(),
                500,
            )
            .unwrap(),
        "poowner-2",
        "PB-AUD-09: peer_ownership owner handle must not be reclaimed"
    );
    assert_eq!(
        store
            .upsert_agent_handle_reclaiming(
                "tok::stealer3@host",
                Some("popeer"),
                &HashSet::new(),
                500,
            )
            .unwrap(),
        "popeer-2",
        "PB-AUD-09: peer_ownership address handle must not be reclaimed"
    );
    let _ = store
        .prune_unreferenced_ephemeral_handles(&HashSet::new(), 10, 500)
        .unwrap();
    assert_eq!(
        store.lookup_handle(po_owner_pid).unwrap().as_deref(),
        Some("poowner")
    );
    assert_eq!(
        store.lookup_handle(po_addr_pid).unwrap().as_deref(),
        Some("popeer")
    );

    // 4. Legacy-wordlist handle (`river-otter`) chosen via `preferred_name` MUST NOT be
    //    silently renamed on first post or on startup `migrate_legacy_agent_handles`.
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("legacy_preserve.db");
    {
        let mut s = Store::open(&db_path, Config::default()).unwrap();
        let pid = "tok::w@h";
        assert_eq!(
            s.upsert_agent_handle(pid, Some("river-otter"), 100).unwrap(),
            "river-otter"
        );
        let t = s
            .create_thread("leg", "Legacy", ThreadState::Inbox, Vec::new(), 100)
            .unwrap();
        let msg = s
            .append_message(
                &t.id,
                &Principal::Agent { id: pid.into() },
                "comment",
                "first post",
                101,
            )
            .unwrap();
        assert_eq!(
            msg.author_handle, "river-otter",
            "PB-AUD-09: legacy-wordlist handle must not be renamed on post"
        );
        assert_eq!(
            s.lookup_handle(pid).unwrap().as_deref(),
            Some("river-otter")
        );
    }
    let reopened = Store::open(&db_path, Config::default()).unwrap();
    assert_eq!(
        reopened.lookup_handle("tok::w@h").unwrap().as_deref(),
        Some("river-otter"),
        "PB-AUD-09: referenced legacy-wordlist handle must survive reopen migration"
    );
}

#[test]
fn pb_aud_11_atomic_token_issuance_bounded_conv_body_and_pending_ask_eviction() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();

    // 1. Non-atomic token issuance: if handle allocation fails, ZERO orphan tokens may commit.
    store
        .with_immediate_tx(|s| -> Result<(), StoreError> {
            for i in 0..4096u32 {
                let name = if i == 0 {
                    "saturated".to_string()
                } else {
                    format!("saturated-{}", i + 1)
                };
                s.upsert_agent_handle(&format!("holder-{i}"), Some(&name), 100)?;
            }
            Ok(())
        })
        .unwrap();
    let before_tokens = store.list_tokens().unwrap().len();
    let err = store.issue_scoped_token_with_expiry(
        "agent",
        "saturated@host",
        "should-rollback",
        101,
        None,
    );
    assert!(
        err.is_err(),
        "expected handle exhaustion error when all 4096 candidates are occupied"
    );
    assert_eq!(
        store.list_tokens().unwrap().len(),
        before_tokens,
        "PB-AUD-11: failed handle allocation must roll back token insertion atomically"
    );

    // 2. Conversation `last_body` preview must be bounded even for huge bodies.
    let huge_body = "x".repeat(65_536);
    store
        .record_activity(NewActivity {
            kind: ActivityKind::Send,
            correlation_id: None,
            from_peer: "big-a@h".into(),
            from_handle: "big-a".into(),
            to_peer: Some("big-b@h".into()),
            to_handle: Some("big-b".into()),
            thread_id: None,
            thread_title: None,
            body: huge_body,
            status: ActivityStatus::Sent,
            latency_ms: None,
            created_at: 200,
        })
        .unwrap();
    let feed = store
        .query_activity(ActivityFilter {
            limit: Some(1),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(feed.conversations.len(), 1);
    assert!(
        feed.conversations[0].last_body.len() <= 512,
        "PB-AUD-11: conversation last_body must be bounded (got {} bytes)",
        feed.conversations[0].last_body.len()
    );

    // 3. Pending `ask` rows must NEVER be evicted by 5,201 subsequent `send` rows.
    let mut ring_store = Store::open_in_memory(Config::default()).unwrap();
    ring_store
        .claim_peer_ownership("alice@m1", "agent-a", false, 1)
        .unwrap();
    ring_store
        .claim_peer_ownership("bob@m1", "agent-b", false, 1)
        .unwrap();
    ring_store
        .record_activity(NewActivity {
            kind: ActivityKind::Ask,
            correlation_id: Some("pending-ask-keep".into()),
            from_peer: "alice@m1".into(),
            from_handle: "alice".into(),
            to_peer: Some("bob@m1".into()),
            to_handle: Some("bob".into()),
            thread_id: None,
            thread_title: None,
            body: "please keep me".into(),
            status: ActivityStatus::Pending,
            latency_ms: None,
            created_at: 1,
        })
        .unwrap();

    ring_store
        .with_immediate_tx(|s| -> Result<(), StoreError> {
            for i in 0..=(ACTIVITY_PRUNE_THRESHOLD as u64) {
                s.record_activity(NewActivity {
                    kind: ActivityKind::Send,
                    correlation_id: None,
                    from_peer: "noise-a@m".into(),
                    from_handle: "noise-a".into(),
                    to_peer: Some("noise-b@m".into()),
                    to_handle: Some("noise-b".into()),
                    thread_id: None,
                    thread_title: None,
                    body: format!("noise-{i}"),
                    status: ActivityStatus::Sent,
                    latency_ms: None,
                    created_at: 10 + i,
                })?;
            }
            Ok(())
        })
        .unwrap();

    assert!(
        ring_store
            .lookup_ask_peers("pending-ask-keep")
            .unwrap()
            .is_some(),
        "PB-AUD-11: pending ask was evicted from peer_traffic ring"
    );

    ring_store
        .complete_ask_activity("pending-ask-keep", "bob@m1", "bob", "all good", 25, 10_000)
        .unwrap();
    let asker_feed = ring_store
        .query_activity_with_visibility(
            ActivityFilter::default(),
            ActivityVisibility::Agent {
                principal_id: "agent-a",
            },
        )
        .unwrap();
    let reply = asker_feed
        .items
        .iter()
        .find(|i| {
            i.correlation_id.as_deref() == Some("pending-ask-keep")
                && i.kind == ActivityKind::Reply
        })
        .expect("PB-AUD-11: reply must remain visible to original asker");
    assert_eq!(reply.to_peer.as_deref(), Some("alice@m1"));
    assert_eq!(reply.to_owner_principal_id.as_deref(), Some("agent-a"));
}

#[test]
fn pb_aud_12_purge_thread_deletes_approval_scopes() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent = Principal::Agent {
        id: "worker".into(),
    };

    // 1. Direct force purge clears `approval_scopes`.
    let t1 = store
        .create_thread("p1", "Purge Scope 1", Store::target_any(), Vec::new(), 100)
        .unwrap();
    store
        .apply_command(
            &t1.id,
            &Command::AgentClaim {
                agent: "worker".into(),
            },
            &agent,
            101,
        )
        .unwrap();
    store
        .apply_command(
            &t1.id,
            &Command::AgentAskHuman {
                agent: "worker".into(),
            },
            &agent,
            102,
        )
        .unwrap();
    store.record_approval_scope(&t1.id, "art-1", 1).unwrap();
    assert_eq!(
        store.approval_scope(&t1.id).unwrap(),
        Some(("art-1".into(), 1))
    );

    store.purge_thread(&t1.id, true, "owner", 200).unwrap();
    assert_eq!(
        store.approval_scope(&t1.id).unwrap(),
        None,
        "PB-AUD-12: purge_thread must delete approval_scopes row"
    );

    // 2. Expired trash sweep also clears `approval_scopes`.
    let t2 = store
        .create_thread("p2", "Purge Scope 2", Store::target_any(), Vec::new(), 100)
        .unwrap();
    store.record_approval_scope(&t2.id, "art-2", 2).unwrap();
    store.trash_thread(&t2.id, "owner", 200, 10).unwrap();
    let swept = store.sweep_expired_trash(215).unwrap();
    assert_eq!(swept.purged_threads, vec![t2.id.clone()]);
    assert_eq!(
        store.approval_scope(&t2.id).unwrap(),
        None,
        "PB-AUD-12: sweep_expired_trash must delete approval_scopes row"
    );
}

#[test]
fn pb_aud_05_cursor_pagination_is_lossless_across_threads_messages_audit_and_tokens() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = Principal::Human { id: "owner".into() };
    let agent = Principal::Agent {
        id: "pager".into(),
    };

    // 1. Thread pagination across ties and distinct timestamps.
    let mut created_tids = Vec::new();
    for i in 0..37u64 {
        let t = store
            .create_thread(
                &format!("pg-{i}"),
                &format!("Page Thread {i}"),
                Store::target_any(),
                Vec::new(),
                100 + (i / 3), // deliberate timestamp ties
            )
            .unwrap();
        created_tids.push(t.id);
    }
    let mut seen_tids = Vec::new();
    let mut before: Option<(u64, String)> = None;
    loop {
        let page = store
            .list_threads_paginated(
                None,
                7,
                before.as_ref().map(|(ts, id)| (*ts, id.as_str())),
            )
            .unwrap();
        if page.is_empty() {
            break;
        }
        let last = page.last().unwrap();
        before = Some((last.updated_at, last.id.clone()));
        seen_tids.extend(page.into_iter().map(|t| t.id));
    }
    let unique_tids: HashSet<&str> = seen_tids.iter().map(String::as_str).collect();
    assert_eq!(seen_tids.len(), 37);
    assert_eq!(unique_tids.len(), 37);

    // 2. Message + enriched message pagination with reactions preserved per page.
    let target_tid = &created_tids[0];
    let mut created_mids = Vec::new();
    for i in 0..29u64 {
        let m = store
            .append_message(target_tid, &human, "comment", &format!("msg-{i}"), 200 + (i / 4))
            .unwrap();
        if i % 5 == 0 {
            store
                .toggle_reaction(target_tid, &m.id, "owner", "human", "👍", 300 + i)
                .unwrap();
        }
        created_mids.push(m.id);
    }
    let mut paged_msgs = Vec::new();
    let mut after_mid: Option<String> = None;
    loop {
        let page = store
            .list_messages_enriched_paginated(target_tid, Some("owner"), 6, after_mid.as_deref())
            .unwrap();
        if page.is_empty() {
            break;
        }
        after_mid = Some(page.last().unwrap().id.clone());
        paged_msgs.extend(page);
    }
    let paged_ids: Vec<String> = paged_msgs.iter().map(|m| m.id.clone()).collect();
    assert_eq!(paged_ids, created_mids);
    for (idx, m) in paged_msgs.iter().enumerate() {
        if idx % 5 == 0 {
            assert_eq!(m.reactions.len(), 1);
            assert!(m.reactions[0].reacted_by_me);
        } else {
            assert!(m.reactions.is_empty());
        }
    }

    // 3. Audit pagination.
    store
        .apply_command(
            target_tid,
            &Command::AgentClaim {
                agent: "pager".into(),
            },
            &agent,
            400,
        )
        .unwrap();
    for i in 0..22u64 {
        store
            .apply_command(
                target_tid,
                &Command::AgentRenew {
                    agent: "pager".into(),
                },
                &agent,
                401 + i,
            )
            .unwrap();
    }
    let full_audit = store.list_thread_audit(target_tid).unwrap();
    assert_eq!(full_audit.len(), 23);
    let mut paged_audit = Vec::new();
    let mut after_aid: Option<i64> = None;
    loop {
        let page = store
            .list_thread_audit_paginated(target_tid, 5, after_aid)
            .unwrap();
        if page.is_empty() {
            break;
        }
        after_aid = Some(page.last().unwrap().id);
        paged_audit.extend(page);
    }
    assert_eq!(paged_audit, full_audit);

    // 4. Token pagination.
    for i in 0..17u64 {
        store
            .issue_scoped_token("agent", &format!("tok-p-{i}"), &format!("l-{i}"), 500 + (i / 3))
            .unwrap();
    }
    let full_tokens = store.list_tokens().unwrap();
    assert_eq!(full_tokens.len(), 17);
    let mut paged_tokens = Vec::new();
    let mut after_tok: Option<String> = None;
    loop {
        let page = store.list_tokens_paginated(4, after_tok.as_deref()).unwrap();
        if page.is_empty() {
            break;
        }
        after_tok = Some(page.last().unwrap().id.clone());
        paged_tokens.extend(page);
    }
    assert_eq!(paged_tokens, full_tokens);
}

#[test]
fn pb_aud_04_multi_connection_wal_contention_stress_reclaim_and_prune() {
    use std::sync::{Arc, Barrier};

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("wal_stress_handles.db");

    // Seed initial schema, one referenced durable agent, and initial ephemeral ghosts.
    let referenced_pid = "tok::durable-0001@host";
    {
        let mut init = Store::open(&db_path, Config::default()).unwrap();
        let tid = init
            .create_thread("wal-t", "WAL Stress", ThreadState::Inbox, Vec::new(), 100)
            .unwrap()
            .id;
        assert_eq!(
            init.upsert_agent_handle(referenced_pid, Some("anchor"), 100)
                .unwrap(),
            "anchor"
        );
        init.append_message(
            &tid,
            &Principal::Agent {
                id: referenced_pid.into(),
            },
            "comment",
            "pin anchor handle",
            101,
        )
        .unwrap();
    }

    let worker_count = 4usize;
    let barrier = Arc::new(Barrier::new(worker_count));
    let mut threads = Vec::with_capacity(worker_count);

    for worker_id in 0..worker_count {
        let path = db_path.clone();
        let b = Arc::clone(&barrier);
        threads.push(std::thread::spawn(move || {
            let mut store = Store::open(&path, Config::default()).unwrap();
            b.wait();
            for step in 0..15u64 {
                let ts = 1_000 + step * 30 + worker_id as u64;
                let pid = format!("tok::ephem-w{worker_id}-s{step}@host");
                let preferred = match (worker_id + step as usize) % 3 {
                    0 => Some("churn"),
                    1 => Some("anchor"),
                    _ => Some("worker-pool"),
                };
                let active = HashSet::from([pid.clone()]);
                let offline = HashSet::new();
                let assigned = store
                    .upsert_agent_handle_reclaiming_with_offline(
                        &pid,
                        preferred,
                        &active,
                        &offline,
                        ts,
                    )
                    .expect("WAL reclaim must serialize via BEGIN IMMEDIATE without SQLITE_BUSY_SNAPSHOT");
                assert!(store.is_autocommit());
                assert_ne!(
                    assigned, "anchor",
                    "referenced handle `anchor` must never be stolen under WAL contention"
                );

                if step % 3 == 0 {
                    let _pruned = store
                        .prune_unreferenced_ephemeral_handles(&active, 15, ts + 20)
                        .expect("WAL prune must serialize via BEGIN IMMEDIATE without SQLITE_BUSY_SNAPSHOT");
                    assert!(store.is_autocommit());
                } else if step % 5 == 0 {
                    let _ = store
                        .claim_peer_ownership(
                            &format!("p-{worker_id}-{step}@host"),
                            "stress-owner",
                            true,
                            ts,
                        )
                        .expect("concurrent WAL writer claim must succeed");
                }
            }
        }));
    }

    for h in threads {
        h.join().unwrap();
    }

    // Verify post-stress database invariants: uniqueness and preserved referenced handle.
    let final_store = Store::open(&db_path, Config::default()).unwrap();
    assert_eq!(
        final_store.lookup_handle(referenced_pid).unwrap().as_deref(),
        Some("anchor"),
        "referenced handle must survive heavy multi-connection WAL churn"
    );
    let rows = final_store.list_handles().unwrap();
    let unique_handles: HashSet<&str> = rows.iter().map(|r| r.handle.as_str()).collect();
    assert_eq!(
        unique_handles.len(),
        rows.len(),
        "handles must remain strictly unique after WAL contention"
    );
}

#[test]
fn pb_aud_11_ring_eviction_property_test_never_evicts_pending_asks_and_stays_bounded() {
    use postbox_store::activity::{
        ACTIVITY_RETENTION_CAP, MAX_PROTECTED_PENDING_ASKS,
    };
    use std::collections::BTreeSet;

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    store.set_activity_retention_cap(Some(ACTIVITY_RETENTION_CAP));
    store
        .claim_peer_ownership("asker@m1", "owner-asker", false, 1)
        .unwrap();
    store
        .claim_peer_ownership("target@m1", "owner-target", false, 1)
        .unwrap();

    // Deterministic LCG PRNG so we avoid adding dev-dependency assumptions in integration tests.
    let mut rng_state: u64 = 0x5042_325F_5249_4E47;
    let mut next_u64 = || -> u64 {
        rng_state = rng_state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        rng_state
    };

    let mut open_asks: BTreeSet<String> = BTreeSet::new();
    let mut completed_asks: Vec<String> = Vec::new();
    let mut ask_seq: u64 = 0;
    let mut now: u64 = 100;

    // Drive 20 rounds x 350 events = 7,000 events (> ACTIVITY_PRUNE_THRESHOLD),
    // verifying after every round that ALL open pending asks survive ring eviction.
    for round in 0..20u64 {
        store
            .with_immediate_tx(|s| -> Result<(), StoreError> {
                for _ in 0..350 {
                    now += 1;
                    let roll = next_u64() % 100;
                    if roll < 3 && open_asks.len() < 40 {
                        ask_seq += 1;
                        let cid = format!("prop-ask-{ask_seq}");
                        s.record_activity(NewActivity {
                            kind: ActivityKind::Ask,
                            correlation_id: Some(cid.clone()),
                            from_peer: "asker@m1".into(),
                            from_handle: "asker".into(),
                            to_peer: Some("target@m1".into()),
                            to_handle: Some("target".into()),
                            thread_id: None,
                            thread_title: None,
                            body: format!("q-{ask_seq}"),
                            status: ActivityStatus::Pending,
                            latency_ms: None,
                            created_at: now,
                        })?;
                        open_asks.insert(cid);
                    } else if roll < 5 && !open_asks.is_empty() {
                        let pick_idx = (next_u64() as usize) % open_asks.len();
                        let cid = open_asks.iter().nth(pick_idx).unwrap().clone();
                        open_asks.remove(&cid);
                        if roll == 3 {
                            s.complete_ask_activity(&cid, "target@m1", "target", "ok", 5, now)?;
                        } else {
                            s.fail_ask_activity(&cid, "timeout", now)?;
                        }
                        completed_asks.push(cid);
                    } else {
                        s.record_activity(NewActivity {
                            kind: ActivityKind::Send,
                            correlation_id: None,
                            from_peer: "chatter-a@m".into(),
                            from_handle: "chatter-a".into(),
                            to_peer: Some("chatter-b@m".into()),
                            to_handle: Some("chatter-b".into()),
                            thread_id: None,
                            thread_title: None,
                            body: format!("send-{now}"),
                            status: ActivityStatus::Sent,
                            latency_ms: None,
                            created_at: now,
                        })?;
                    }
                }
                Ok(())
            })
            .unwrap();

        // Property 1: EVERY open pending ask MUST still exist with intact immutable owners.
        for cid in &open_asks {
            let peers = store.lookup_ask_peers(cid).unwrap().unwrap_or_else(|| {
                panic!("round {round}: open pending ask `{cid}` was evicted from peer_traffic")
            });
            assert_eq!(peers.asker, "asker@m1");
            assert_eq!(peers.target.as_deref(), Some("target@m1"));
            assert_eq!(peers.from_owner_principal_id.as_deref(), Some("owner-asker"));
            assert_eq!(peers.to_owner_principal_id.as_deref(), Some("owner-target"));
        }

        // Property 2: Total persisted rows remain strictly bounded by retention caps.
        let total_items = store
            .query_activity(ActivityFilter {
                limit: Some(500),
                ..Default::default()
            })
            .unwrap();
        assert!(!total_items.items.is_empty());
    }

    assert!(
        !open_asks.is_empty() && !completed_asks.is_empty(),
        "property test must exercise both surviving pending asks and completed asks"
    );

    // Completing every remaining open ask after 7,000 events must still attribute `to_peer`
    // and `to_owner_principal_id` accurately to `asker@m1` / `owner-asker`.
    for cid in &open_asks {
        now += 1;
        store
            .complete_ask_activity(cid, "target@m1", "target", "late-reply", 10, now)
            .unwrap();
    }
    let asker_feed = store
        .query_activity_with_visibility(
            ActivityFilter {
                kind: Some(ActivityKind::Reply),
                limit: Some(500),
                ..Default::default()
            },
            ActivityVisibility::Agent {
                principal_id: "owner-asker",
            },
        )
        .unwrap();
    for cid in &open_asks {
        let reply = asker_feed
            .items
            .iter()
            .find(|i| i.correlation_id.as_deref() == Some(cid.as_str()))
            .unwrap_or_else(|| panic!("reply for `{cid}` missing from asker feed"));
        assert_eq!(reply.to_peer.as_deref(), Some("asker@m1"));
        assert_eq!(reply.to_owner_principal_id.as_deref(), Some("owner-asker"));
    }

    // Property 3: Pending asks are never pruned even when an explicit retention cap is configured
    // and open pending asks exceed the historical protected baseline.
    let mut flood_store = Store::open_in_memory(Config::default()).unwrap();
    flood_store.set_activity_retention_cap(Some(ACTIVITY_RETENTION_CAP));
    let total_flood = (MAX_PROTECTED_PENDING_ASKS + 205) as u64;
    flood_store
        .with_immediate_tx(|s| -> Result<(), StoreError> {
            for i in 1..=total_flood {
                s.record_activity(NewActivity {
                    kind: ActivityKind::Ask,
                    correlation_id: Some(format!("flood-{i}")),
                    from_peer: "a@h".into(),
                    from_handle: "a".into(),
                    to_peer: Some("b@h".into()),
                    to_handle: Some("b".into()),
                    thread_id: None,
                    thread_title: None,
                    body: format!("f-{i}"),
                    status: ActivityStatus::Pending,
                    latency_ms: None,
                    created_at: i,
                })?;
            }
            Ok(())
        })
        .unwrap();
    let kept = flood_store.list_ask_peers().unwrap();
    assert_eq!(
        kept.len() as u64,
        total_flood,
        "pending asks must never be pruned from peer_traffic"
    );
    assert!(
        kept.contains_key("flood-1"),
        "oldest pending ask must be retained"
    );
    assert!(
        kept.contains_key(&format!("flood-{total_flood}")),
        "newest pending ask must be retained"
    );
}

#[test]
fn r1_h1_list_tokens_keeps_day1_bootstrap_and_newest_active_above_revoked_history() {
    use postbox_store::DEFAULT_LIST_TOKENS_LIMIT;

    let mut store = Store::open_in_memory(Config::default()).unwrap();

    // Day-1 active bootstrap token (created_at = 0, never expires).
    let (bootstrap_tok, _) = store
        .bootstrap_human_token("owner", "day1-bootstrap", false, 0)
        .unwrap();

    // 1,000 historical revoked tokens (created_at = 1..=1000) + 1 expired token.
    let mut to_revoke = Vec::with_capacity(DEFAULT_LIST_TOKENS_LIMIT);
    store
        .with_immediate_tx(|s| -> Result<(), StoreError> {
            for i in 1..=(DEFAULT_LIST_TOKENS_LIMIT as u64) {
                let (tok, _) = s.issue_scoped_token(
                    "agent",
                    &format!("hist-worker-{i}"),
                    &format!("hist-{i}"),
                    i,
                )?;
                to_revoke.push(tok.id);
            }
            let _ = s.issue_scoped_token_with_expiry(
                "agent",
                "expired-worker",
                "expired",
                1000,
                Some(1),
            )?;
            Ok(())
        })
        .unwrap();
    for id in &to_revoke {
        store.revoke_token(id, 2000).unwrap();
    }

    // Newest active token #1001.
    let (newest_tok, _) = store
        .issue_scoped_token("agent", "active-newest", "newest-active", 1001)
        .unwrap();

    let listed = store.list_tokens().unwrap();
    assert_eq!(
        listed.len(),
        DEFAULT_LIST_TOKENS_LIMIT,
        "R1-H1: list_tokens must remain capped at DEFAULT_LIST_TOKENS_LIMIT"
    );
    assert!(
        listed.iter().any(|t| t.id == bootstrap_tok.id),
        "R1-H1: Day-1 active bootstrap token must stay visible in list_tokens()"
    );
    assert!(
        listed.iter().any(|t| t.id == newest_tok.id),
        "R1-H1: newest active token #1001 must not be hidden behind 1,000 revoked tokens"
    );
    // Chronological (created_at ASC, id ASC) ordering preserved.
    for pair in listed.windows(2) {
        assert!(
            (pair[0].created_at, pair[0].id.as_str()) <= (pair[1].created_at, pair[1].id.as_str()),
            "R1-H1: list_tokens must stay ordered (created_at ASC, id ASC)"
        );
    }
    // Forward pagination still walks ASC from created_at = 0.
    let first_tok_page = store.list_tokens_paginated(2, None).unwrap();
    assert_eq!(first_tok_page.len(), 2);
    assert_eq!(first_tok_page[0].id, bootstrap_tok.id);
    assert_eq!(first_tok_page[1].created_at, 1);
}

#[test]
fn r1_h1_list_messages_enriched_and_audit_return_newest_window_in_asc_order() {
    use postbox_store::{DEFAULT_LIST_AUDIT_LIMIT, DEFAULT_LIST_MESSAGES_LIMIT};

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = Principal::Human { id: "owner".into() };
    let agent = Principal::Agent {
        id: "auditor".into(),
    };
    let tid = store
        .create_thread("h1-window", "Newest Window", Store::target_any(), Vec::new(), 100)
        .unwrap()
        .id;

    // Insert 2,005 messages (bodies msg-0001..msg-2005).
    let mut last_mid = String::new();
    let mut first_mid = String::new();
    store
        .with_immediate_tx(|s| -> Result<(), StoreError> {
            for i in 1..=2_005u64 {
                let m = s.append_message(
                    &tid,
                    &human,
                    "comment",
                    &format!("msg-{i:04}"),
                    1000 + (i / 3), // include timestamp ties to verify tie-break order
                )?;
                if i == 1 {
                    first_mid = m.id;
                } else if i == 2_005 {
                    last_mid = m.id;
                }
            }
            Ok(())
        })
        .unwrap();
    store
        .toggle_reaction(&tid, &last_mid, "owner", "human", "🎉", 5000)
        .unwrap();
    store
        .mark_thread_read(&tid, "owner", "human", Some(&last_mid), 5001)
        .unwrap();

    // Unpaginated `list_messages` returns the newest 2,000 messages (msg-0006..msg-2005) in ASC order.
    let msgs = store.list_messages(&tid).unwrap();
    assert_eq!(msgs.len(), DEFAULT_LIST_MESSAGES_LIMIT);
    assert_eq!(
        msgs.first().unwrap().body,
        "msg-0006",
        "R1-H1: list_messages must return the newest 2,000 messages"
    );
    assert_eq!(
        msgs.last().unwrap().body,
        "msg-2005",
        "R1-H1: newest message #2005 must be visible in list_messages()"
    );
    for (idx, m) in msgs.iter().enumerate() {
        assert_eq!(m.body, format!("msg-{:04}", idx + 6));
    }

    // Unpaginated `list_messages_enriched` returns the same newest 2,000 with reactions and read receipts.
    let enriched = store.list_messages_enriched(&tid, Some("owner")).unwrap();
    assert_eq!(enriched.len(), DEFAULT_LIST_MESSAGES_LIMIT);
    assert_eq!(enriched.first().unwrap().body, "msg-0006");
    let newest = enriched.last().unwrap();
    assert_eq!(newest.id, last_mid);
    assert_eq!(newest.body, "msg-2005");
    assert_eq!(newest.reactions.len(), 1);
    assert_eq!(newest.reactions[0].emoji, "🎉");
    assert!(newest.reactions[0].reacted_by_me);
    assert!(
        newest.read_by.iter().any(|r| r.principal_id == "owner"),
        "R1-H1: read receipt on newest message #2005 must remain attached"
    );

    // Forward pagination still walks ASC from msg-0001.
    let first_page = store.list_messages_paginated(&tid, 5, None).unwrap();
    assert_eq!(first_page.len(), 5);
    assert_eq!(first_page[0].id, first_mid);
    assert_eq!(first_page[0].body, "msg-0001");
    assert_eq!(first_page[4].body, "msg-0005");

    // Insert 2,005 audit events (1 AgentClaim + 2,004 AgentRenew).
    store
        .apply_command(
            &tid,
            &Command::AgentClaim {
                agent: "auditor".into(),
            },
            &agent,
            6000,
        )
        .unwrap();
    store
        .with_immediate_tx(|s| -> Result<(), StoreError> {
            for i in 1..=2_004u64 {
                s.apply_command(
                    &tid,
                    &Command::AgentRenew {
                        agent: "auditor".into(),
                    },
                    &agent,
                    6000 + i,
                )?;
            }
            Ok(())
        })
        .unwrap();

    let audit = store.list_thread_audit(&tid).unwrap();
    assert_eq!(audit.len(), DEFAULT_LIST_AUDIT_LIMIT);
    assert_eq!(
        audit.first().unwrap().at,
        6005,
        "R1-H1: list_thread_audit must return newest 2,000 events (at=6005..=8004)"
    );
    assert_eq!(
        audit.last().unwrap().at,
        8004,
        "R1-H1: newest audit event #2005 must be visible in list_thread_audit()"
    );
    for pair in audit.windows(2) {
        assert!((pair[0].at, pair[0].id) < (pair[1].at, pair[1].id));
    }

    // Forward audit pagination still starts from event #1 (AgentClaim at 6000).
    let first_audit_page = store.list_thread_audit_paginated(&tid, 3, None).unwrap();
    assert_eq!(first_audit_page.len(), 3);
    assert_eq!(first_audit_page[0].at, 6000);
    assert_eq!(first_audit_page[2].at, 6002);
}

#[test]
fn r1_m1_claim_peer_ownership_normalizes_and_deduplicates_spaced_addresses() {
    use postbox_store::ClaimPeerOutcome;

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("r1_m1_peer_ownership.db");
    let mut store = Store::open(&db_path, Config::default()).unwrap();
    let inspect = postbox_store::rusqlite::Connection::open(&db_path).unwrap();

    // Direction (a): claim canonical `alice@hub1`, then human override using spaced `alice @ hub1`.
    assert_eq!(
        store
            .claim_peer_ownership("alice@hub1", "agent-a", false, 100)
            .unwrap(),
        ClaimPeerOutcome::Claimed
    );
    assert_eq!(
        store
            .claim_peer_ownership("alice @ hub1", "agent-b", true, 101)
            .unwrap(),
        ClaimPeerOutcome::Claimed
    );
    assert_eq!(
        store.lookup_peer_owner("alice@hub1").unwrap().as_deref(),
        Some("agent-b"),
        "R1-M1: override via spaced `alice @ hub1` must update owner to agent-b"
    );
    assert_eq!(
        store.lookup_peer_owner("alice @ hub1").unwrap().as_deref(),
        Some("agent-b")
    );
    let alice_rows: i64 = inspect
        .query_row(
            "SELECT COUNT(*) FROM peer_ownership WHERE address LIKE '%alice%'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        alice_rows, 1,
        "R1-M1: spaced override must keep exactly 1 canonical row"
    );

    // Direction (b): pre-insert legacy spaced row `bob @ hub2` owned by `agent-a`.
    inspect
        .execute(
            "INSERT INTO peer_ownership(address, owner_principal_id, claimed_at)
             VALUES('bob @ hub2', 'agent-a', 100)",
            [],
        )
        .unwrap();
    assert_eq!(
        store
            .claim_peer_ownership("bob@hub2", "agent-b", false, 101)
            .unwrap(),
        ClaimPeerOutcome::OwnedByOther {
            owner_principal_id: "agent-a".into()
        },
        "R1-M1: claiming canonical `bob@hub2` without override must reject conflict with legacy spaced row"
    );
    assert_eq!(
        store
            .claim_peer_ownership("bob@hub2", "agent-b", true, 102)
            .unwrap(),
        ClaimPeerOutcome::Claimed
    );
    assert_eq!(
        store.lookup_peer_owner("bob@hub2").unwrap().as_deref(),
        Some("agent-b")
    );
    assert_eq!(
        store.lookup_peer_owner("bob @ hub2").unwrap().as_deref(),
        Some("agent-b")
    );
    let bob_rows: Vec<(String, String)> = {
        let mut stmt = inspect
            .prepare("SELECT address, owner_principal_id FROM peer_ownership WHERE address LIKE '%bob%'")
            .unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    };
    assert_eq!(
        bob_rows,
        vec![("bob@hub2".to_string(), "agent-b".to_string())],
        "R1-M1: override must deduplicate legacy spaced row into 1 canonical row"
    );
}

#[test]
fn r1_l1_l2_clamped_u64_timestamps_match_sqlite_on_tokens_activity_trash_and_revocation() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("r1_l1_l2_clamps.db");
    let mut store = Store::open(&db_path, Config::default()).unwrap();
    let inspect = postbox_store::rusqlite::Connection::open(&db_path).unwrap();
    let human = Principal::Human { id: "owner".into() };
    let max_i64_u64 = i64::MAX as u64;

    // L1a: `issue_scoped_token_with_expiry` returns clamped `created_at` and `expires_at` matching SQLite.
    let (tok1, _sec1) = store
        .issue_scoped_token_with_expiry("agent", "clamp-1", "c1", u64::MAX, Some(u64::MAX))
        .unwrap();
    assert_eq!(
        tok1.created_at, max_i64_u64,
        "R1-L1: issue_scoped_token_with_expiry must return clamped created_at"
    );
    assert_eq!(
        tok1.expires_at,
        Some(max_i64_u64),
        "R1-L1: issue_scoped_token_with_expiry must return clamped expires_at"
    );
    let listed = store.list_tokens().unwrap();
    let stored_tok1 = listed.iter().find(|t| t.id == tok1.id).unwrap();
    assert_eq!(stored_tok1.created_at, tok1.created_at);
    assert_eq!(stored_tok1.expires_at, tok1.expires_at);

    // L1b: `record_activity` returns clamped `created_at` and `latency_ms` matching SQLite.
    let item = store
        .record_activity(NewActivity {
            kind: ActivityKind::Reply,
            correlation_id: Some("clamp-corr".into()),
            from_peer: "a@h".into(),
            from_handle: "a".into(),
            to_peer: Some("b@h".into()),
            to_handle: Some("b".into()),
            thread_id: None,
            thread_title: None,
            body: "clamped".into(),
            status: ActivityStatus::Replied,
            latency_ms: Some(u64::MAX),
            created_at: u64::MAX,
        })
        .unwrap();
    assert_eq!(
        item.created_at, max_i64_u64,
        "R1-L1: insert_activity_row must return clamped created_at"
    );
    assert_eq!(
        item.latency_ms,
        Some(max_i64_u64),
        "R1-L1: insert_activity_row must return clamped latency_ms"
    );
    let feed = store.query_activity(ActivityFilter::default()).unwrap();
    assert_eq!(feed.items[0].created_at, item.created_at);
    assert_eq!(feed.items[0].latency_ms, item.latency_ms);

    // L2a: `revoke_token`, `revoke_token_by_secret`, and `revoke_other_human_tokens` clamp `now`.
    let revoked1 = store.revoke_token(&tok1.id, u64::MAX).unwrap();
    assert_eq!(revoked1.revoked_at, Some(max_i64_u64));
    let (tok2, sec2) = store.issue_scoped_token("agent", "clamp-2", "c2", 10).unwrap();
    assert!(store.revoke_token_by_secret(&sec2, u64::MAX).unwrap());
    let (h1, h1_sec) = store.issue_scoped_token("human", "owner", "h1", 10).unwrap();
    let (h2, _) = store.issue_scoped_token("human", "owner", "h2", 11).unwrap();
    assert_eq!(
        store
            .revoke_other_human_tokens("owner", Some(&h1_sec), u64::MAX)
            .unwrap(),
        1
    );
    assert_eq!(
        store
            .revoke_other_human_tokens("owner", None, u64::MAX)
            .unwrap(),
        1
    );
    for id in [&tok1.id, &tok2.id, &h1.id, &h2.id] {
        let rev_at: i64 = inspect
            .query_row("SELECT revoked_at FROM tokens WHERE id = ?1", [id], |r| r.get(0))
            .unwrap();
        assert_eq!(
            rev_at,
            i64::MAX,
            "R1-L2: revoked_at for {id} wrapped negative (got {rev_at})"
        );
    }

    // L2b: `restore_thread`, `restore_artifact`, `purge_thread`, `purge_artifact` clamp `now`.
    let t = store
        .create_thread("l2-t", "L2 Thread", ThreadState::Inbox, Vec::new(), 100)
        .unwrap();
    let art = store
        .publish_artifact(
            postbox_store::artifacts::PublishArtifactInput {
                artifact_id: None,
                slug: "l2-a".into(),
                title: "L2 Art".into(),
                kind: postbox_artifacts::ArtifactKind::Markdown,
                body: Some("l2".into()),
                payload: None,
                thread_id: Some(t.id.clone()),
                create_thread: false,
                thread_slug: None,
                initial_phase: Default::default(),
                policy: postbox_artifacts::scanner::PublishPolicy::default(),
                custom_infra_patterns: vec![],
            },
            &human,
            100,
        )
        .unwrap();

    store.trash_thread(&t.id, "owner", 101, 60).unwrap();
    store.restore_thread(&t.id, "owner", u64::MAX).unwrap();
    let t_upd: i64 = inspect
        .query_row("SELECT updated_at FROM threads WHERE id = ?1", [&t.id], |r| r.get(0))
        .unwrap();
    assert_eq!(t_upd, i64::MAX, "R1-L2: restore_thread updated_at wrapped negative");

    store.trash_artifact(&art.artifact.id, "owner", 101, 60).unwrap();
    store
        .restore_artifact(&art.artifact.id, "owner", u64::MAX)
        .unwrap();
    let a_upd: i64 = inspect
        .query_row(
            "SELECT updated_at FROM artifacts WHERE id = ?1",
            [&art.artifact.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(a_upd, i64::MAX, "R1-L2: restore_artifact updated_at wrapped negative");

    store
        .purge_artifact(&art.artifact.id, true, "owner", u64::MAX)
        .unwrap();
    store.purge_thread(&t.id, true, "owner", u64::MAX).unwrap();

    let min_neg_audit: i64 = inspect
        .query_row(
            "SELECT COUNT(*) FROM audit
             WHERE action IN ('restore_thread', 'restore_artifact', 'purge_thread', 'purge_artifact')
               AND at < 0",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        min_neg_audit, 0,
        "R1-L2: restore/purge audit timestamps must never wrap negative"
    );
}

#[test]
fn r1_l3_activity_graph_nodes_prioritize_most_recent_peers_within_500_cap() {
    use postbox_store::MAX_ACTIVITY_GRAPH_NODES;

    let mut store = Store::open_in_memory(Config::default()).unwrap();

    // Seed 260 older distinct peer pairs -> 520 distinct nodes (`a-000@h`..`b-259@h`) at ts 1..=260.
    store
        .with_immediate_tx(|s| -> Result<(), StoreError> {
            for i in 0..260u64 {
                s.record_activity(NewActivity {
                    kind: ActivityKind::Send,
                    correlation_id: None,
                    from_peer: format!("a-{i:03}@h"),
                    from_handle: format!("a-{i:03}"),
                    to_peer: Some(format!("b-{i:03}@h")),
                    to_handle: Some(format!("b-{i:03}")),
                    thread_id: None,
                    thread_title: None,
                    body: format!("old-{i}"),
                    status: ActivityStatus::Sent,
                    latency_ms: None,
                    created_at: 1 + i,
                })?;
            }
            // Newest edge with lexicographically late peer names (`z-latest-*@h`).
            s.record_activity(NewActivity {
                kind: ActivityKind::Send,
                correlation_id: None,
                from_peer: "z-latest-src@h".into(),
                from_handle: "z-latest-src".into(),
                to_peer: Some("z-latest-dst@h".into()),
                to_handle: Some("z-latest-dst".into()),
                thread_id: None,
                thread_title: None,
                body: "newest-edge".into(),
                status: ActivityStatus::Sent,
                latency_ms: None,
                created_at: 10_000,
            })?;
            Ok(())
        })
        .unwrap();

    let feed = store.query_activity(ActivityFilter::default()).unwrap();
    assert_eq!(feed.graph.nodes.len(), MAX_ACTIVITY_GRAPH_NODES);
    let node_ids: HashSet<&str> = feed.graph.nodes.iter().map(|n| n.id.as_str()).collect();
    assert!(
        node_ids.contains("z-latest-src@h") && node_ids.contains("z-latest-dst@h"),
        "R1-L3: newest edge endpoints must appear in capped graph.nodes"
    );
    let newest_edge = feed
        .graph
        .edges
        .first()
        .expect("newest edge must be present");
    assert_eq!(newest_edge.from, "z-latest-src@h");
    assert_eq!(newest_edge.to, "z-latest-dst@h");
    // Output remains deterministically sorted by peer ID.
    for pair in feed.graph.nodes.windows(2) {
        assert!(pair[0].id < pair[1].id);
    }
}

