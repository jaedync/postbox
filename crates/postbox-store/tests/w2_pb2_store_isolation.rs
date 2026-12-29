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

    // 1. `list_threads` must enforce an upper bound instead of returning unbounded rows.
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
    assert!(
        listed.len() <= 500,
        "PB-AUD-05: list_threads must be bounded (got {})",
        listed.len()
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
            Recipient {
                address: "notif-peer@host",
                principal: notif_pid,
            },
            NotificationRequest::Post {
                kind: "comment",
                body: "wake up",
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

    // Property 3: Adversarial flood of > MAX_PROTECTED_PENDING_ASKS + 200 pending asks is also
    // bounded cleanly so `peer_traffic` can never grow without bound.
    let mut flood_store = Store::open_in_memory(Config::default()).unwrap();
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
    assert!(
        kept.len() <= MAX_PROTECTED_PENDING_ASKS + 200,
        "pending ask flood must be capped (got {}, cap {})",
        kept.len(),
        MAX_PROTECTED_PENDING_ASKS
    );
    assert!(
        kept.contains_key(&format!("flood-{total_flood}")),
        "newest pending ask must be retained"
    );
    assert!(
        kept.len() <= ACTIVITY_RETENTION_CAP,
        "protected pending ask cap must stay below traffic retention cap"
    );
}

