//! Thread list hydration: linked artifact metadata, participants and contributors.
use std::collections::BTreeMap;

use postbox_artifacts::scanner::PublishPolicy;
use postbox_artifacts::ArtifactKind;
use postbox_core::{Command, Config, Principal, Target, ThreadState};
use postbox_store::artifacts::PublishArtifactInput;
use postbox_store::{Store, ThreadSummary};

fn form_input(artifact_id: Option<String>, label: &str) -> PublishArtifactInput {
    PublishArtifactInput {
        artifact_id,
        slug: "approve-run".into(),
        title: "Approve run".into(),
        kind: ArtifactKind::Form,
        body: None,
        payload: Some(serde_json::json!({
            "fields": [{ "id": "ok", "type": "confirm", "label": label }]
        })),
        thread_id: None,
        create_thread: true,
        thread_slug: Some("approve-run".into()),
        initial_phase: Default::default(),
        policy: PublishPolicy::default(),
        custom_infra_patterns: vec![],
    }
}

fn find(store: &Store, id: &str) -> Option<ThreadSummary> {
    store.list_threads(None).unwrap().into_iter().find(|t| t.id == id)
}

fn handles(t: &ThreadSummary) -> Vec<String> {
    t.participants.iter().map(|p| format!("{}:{}", p.handle, p.via)).collect()
}

fn answer() -> BTreeMap<String, serde_json::Value> {
    BTreeMap::from([("ok".to_string(), serde_json::json!(true))])
}

#[test]
fn new_thread_has_no_artifact_metadata_and_serializes_backward_compatible() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let t = store.create_thread("plain", "Plain", ThreadState::Inbox, std::iter::empty(), 10).unwrap();
    let row = find(&store, &t.id).unwrap();
    assert!(row.artifact_id.is_none() && row.artifact_kind.is_none());
    assert!(row.artifact_rev.is_none() && row.artifact_server_rev.is_none());
    assert!(row.participants.is_empty());
    assert!(t.contributors.is_empty());
    let json = serde_json::to_value(&row).unwrap();
    for key in ["artifact_kind", "artifact_rev", "artifact_server_rev", "participants", "contributors"] {
        assert!(json.get(key).is_none(), "{key} must be omitted when empty");
    }
    assert!(serde_json::from_value::<ThreadSummary>(json).unwrap().contributors.is_empty());
}

#[test]
fn silent_agent_form_lists_kind_revs_and_primary_sender_without_ownership() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent = Principal::Agent { id: "host-x::pi-silent-worker-a1b2@box".into() };
    store.upsert_agent_handle("host-x::pi-silent-worker-a1b2@box", Some("silent-worker"), 99).unwrap();
    let res = store.publish_artifact(form_input(None, "Go?"), &agent, 100).unwrap();
    let tid = res.artifact.thread_id.clone().expect("linked thread");
    let row = find(&store, &tid).unwrap();
    assert_eq!(row.artifact_id.as_deref(), Some(res.artifact.id.as_str()));
    assert_eq!(row.artifact_kind.as_deref(), Some("form"));
    assert_eq!(row.artifact_rev, Some(1));
    let art = store.get_artifact(&res.artifact.id, None).unwrap();
    assert_eq!(row.artifact_server_rev, Some(art.artifact.server_rev));
    assert_eq!(handles(&row), vec!["silent-worker:agent".to_string()]);
    assert!(serde_json::to_value(&row).unwrap().get("contributors").is_none());
    assert!(row.owner_handle.is_none(), "participation must not imply ownership");
    assert_eq!(row.message_count, 0);
}

#[test]
fn republish_and_answers_advance_revs_and_stale_answer_changes_nothing() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent = Principal::Agent { id: "agent-r".into() };
    let human = Principal::Human { id: "owner".into() };
    let res = store.publish_artifact(form_input(None, "Go?"), &agent, 100).unwrap();
    let tid = res.artifact.thread_id.clone().unwrap();
    let v1 = find(&store, &tid).unwrap();

    store.publish_artifact(form_input(Some(res.artifact.id.clone()), "Go now?"), &agent, 101).unwrap();
    let v2 = find(&store, &tid).unwrap();
    assert_eq!(v2.artifact_rev, Some(2));
    assert!(v2.artifact_server_rev.unwrap() > v1.artifact_server_rev.unwrap());

    let stale = v1.artifact_server_rev.unwrap();
    assert!(store.submit_form_answer(&res.artifact.id, stale, None, answer(), &human, 102).is_err());
    let after_stale = find(&store, &tid).unwrap();
    assert_eq!(after_stale.artifact_server_rev, v2.artifact_server_rev);

    let ok = store
        .submit_form_answer(&res.artifact.id, v2.artifact_server_rev.unwrap(), Some(2), answer(), &human, 103)
        .unwrap();
    let v3 = find(&store, &tid).unwrap();
    assert_eq!(v3.artifact_server_rev, Some(ok.server_rev));
    assert_eq!(v3.artifact_rev, Some(2));
    assert!(v3.contributors.is_empty(), "neither a publication nor a form answer is a post");
}

#[test]
fn automatic_ticks_are_not_human_participation_or_new_discussion() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent = Principal::Agent { id: "survey".into() };
    let clock = Principal::Human { id: "clock".into() };
    let thread = store.create_thread("work", "Survey", Store::target_any(), [], 1).unwrap();
    let id = &thread.id;
    store.apply_command(id, &Command::AgentClaim { agent: "survey".into() }, &agent, 2).unwrap();
    // Non-due sweep skips quiet ticks completely (zero clock audit rows).
    store.sweep_due(3).unwrap();
    let quiet_events = store.list_thread_audit(id).unwrap();
    assert!(!quiet_events.iter().any(|event| event.actor == "clock"));
    // Explicit/due clock tick audit entries still stay excluded from human participation.
    store.apply_command(id, &Command::Tick { now: 3 }, &clock, 3).unwrap();
    let events = store.list_thread_audit(id).unwrap();
    assert!(events.iter().any(|event| event.actor == "clock"));
    let summary = store.get_thread(id).unwrap();
    assert_eq!(summary.updated_at, 2);
    assert_eq!(summary.participants.len(), 1);
    assert_eq!(store.thread_participants(&[], &events, &[]), summary.participants);
    assert!(summary.contributors.is_empty());
}

#[test]
fn authors_claimers_and_readers_become_participants_and_owner_stays_state_based() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = Principal::Human { id: "owner".into() };
    let worker = Principal::Agent { id: "worker-1@host-a".into() };
    let t = store.create_thread("w", "Work", Store::target_any(), std::iter::empty(), 10).unwrap();
    store.append_message(&t.id, &human, "comment", "please run", 11).unwrap();
    store.apply_command(&t.id, &Command::AgentClaim { agent: "worker-1@host-a".into() }, &worker, 12).unwrap();
    store.mark_thread_read(&t.id, "reader", "agent", None, 13).unwrap();
    let row = find(&store, &t.id).unwrap();
    let hs = handles(&row);
    assert!(hs.iter().any(|h| h.ends_with(":human")), "{hs:?}");
    assert!(hs.contains(&"worker-1:agent".to_string()), "silent claimer missing: {hs:?}");
    assert!(hs.contains(&"reader:agent".to_string()), "silent reader missing: {hs:?}");
    assert_eq!(row.owner_handle.as_deref(), Some("worker-1"));
    assert_eq!(
        serde_json::to_value(&row.contributors).unwrap(),
        serde_json::json!([{"handle": "owner", "via": "human"}])
    );
    // Parity with the timeline participants of the same thread.
    let msgs = store.list_messages_enriched(&t.id, None).unwrap();
    let ev = store.list_thread_audit(&t.id).unwrap();
    let rd = store.list_thread_reads(&t.id).unwrap();
    for p in store.thread_participants(&msgs, &ev, &rd) {
        assert!(row.participants.contains(&p), "timeline participant {p:?} missing");
    }
    assert_eq!(store.get_thread(&t.id).unwrap().participants, row.participants);
}

#[test]
fn contributors_follow_latest_post_time_then_rowid_not_participant_order() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let target = Target::Agent("silent-target".into());
    let t = store.create_thread("order", "Order", ThreadState::WaitingAgent { target }, [], 10).unwrap();
    let human = Principal::Human { id: "owner".into() };
    let a = Principal::Agent { id: "worker-a".into() };
    let b = Principal::Agent { id: "worker-b".into() };
    store.upsert_agent_handle("worker-a", Some("editor"), 10).unwrap();
    store.append_message(&t.id, &b, "comment", "first", 11).unwrap();
    store.append_message(&t.id, &a, "comment", "second", 12).unwrap();
    store.append_message(&t.id, &human, "comment", "third", 12).unwrap();
    store.append_message(&t.id, &b, "comment", "fourth", 12).unwrap();
    // A backward clock step must not give the editor a newer tie-breaker for time 12.
    store.append_message(&t.id, &a, "comment", "late insert", 11).unwrap();

    let row = store.list_threads(Some("waiting_agent")).unwrap().pop().unwrap();
    assert_eq!(row.last_message_preview.as_deref(), Some("fourth"));
    assert_eq!(handles(&row), ["editor:agent", "owner:human", "worker-b:agent"]);
    let expected = serde_json::json!([
        {"handle": "worker-b", "via": "agent"},
        {"handle": "owner", "via": "human"},
        {"handle": "editor", "via": "agent"}
    ]);
    for summary in [row, store.get_thread(&t.id).unwrap(), find(&store, &t.id).unwrap()] {
        assert_eq!(serde_json::to_value(summary).unwrap()["contributors"], expected);
    }
}

#[test]
fn contributors_keep_distinct_posting_roles_without_changing_first_seen_participation() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let t = store.create_thread("roles", "Roles", ThreadState::Inbox, [], 10).unwrap();
    let human = Principal::Human { id: "editor".into() };
    let agent = Principal::Agent { id: "editor".into() };
    store.append_message(&t.id, &human, "comment", "first", 11).unwrap();
    store.append_message(&t.id, &agent, "comment", "second", 12).unwrap();
    let row = find(&store, &t.id).unwrap();
    assert_eq!(handles(&row), ["editor:human"]);
    assert_eq!(
        serde_json::to_value(row.contributors).unwrap(),
        serde_json::json!([
            {"handle": "editor", "via": "agent"},
            {"handle": "editor", "via": "human"}
        ])
    );
}

#[test]
fn trashed_artifact_falls_back_and_trashed_thread_is_hidden() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent = Principal::Agent { id: "agent-t".into() };
    let res = store.publish_artifact(form_input(None, "Go?"), &agent, 100).unwrap();
    let tid = res.artifact.thread_id.clone().unwrap();
    store.trash_artifact(&res.artifact.id, "owner", 101, 3600).unwrap();
    let row = find(&store, &tid).unwrap();
    assert!(row.artifact_id.is_none() && row.artifact_kind.is_none() && row.artifact_rev.is_none());
    store.trash_thread(&tid, "owner", 102, 3600).unwrap();
    assert!(find(&store, &tid).is_none());
}

#[test]
fn unregistered_agent_gets_fallback_handle_not_raw_principal_id() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let anon = Principal::Agent { id: "host-a::cc-bench-soak-a1b2@dev".into() };
    let t = store.create_thread("a", "Anon", ThreadState::Inbox, std::iter::empty(), 10).unwrap();
    store.append_message(&t.id, &anon, "comment", "hi", 11).unwrap();
    let row = find(&store, &t.id).unwrap();
    assert_eq!(handles(&row), vec!["bench-soak:agent".to_string()]);
    assert_eq!(row.contributors, row.participants);
    assert!(store.append_message(&t.id, &Principal::Public, "comment", "x", 12).is_err());
}

#[test]
fn many_threads_hydrate_consistently_with_get_thread() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let mut ids = Vec::new();
    for i in 0..120u64 {
        let agent = Principal::Agent { id: format!("agent-{}", i % 7) };
        if i % 3 == 0 {
            let mut input = form_input(None, "Go?");
            input.slug = format!("f-{i}");
            input.thread_slug = Some(format!("f-{i}"));
            ids.push(store.publish_artifact(input, &agent, 100 + i).unwrap().artifact.thread_id.unwrap());
        } else {
            let t = store.create_thread(&format!("t-{i}"), "T", ThreadState::Inbox, std::iter::empty(), 100 + i).unwrap();
            store.append_message(&t.id, &agent, "comment", &format!("m{i}"), 100 + i).unwrap();
            ids.push(t.id);
        }
    }
    let list = store.list_threads(None).unwrap();
    assert_eq!(list.len(), 120);
    for row in &list {
        let one = store.get_thread(&row.id).unwrap();
        assert_eq!(serde_json::to_value(&one).unwrap(), serde_json::to_value(row).unwrap());
    }
    assert_eq!(store.list_threads(Some("inbox")).unwrap().len(), 80);
}
