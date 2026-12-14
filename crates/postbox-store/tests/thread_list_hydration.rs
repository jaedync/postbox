//! Thread list hydration: linked artifact metadata and participants on `list_threads`.
use std::collections::BTreeMap;

use postbox_artifacts::scanner::PublishPolicy;
use postbox_artifacts::ArtifactKind;
use postbox_core::{Command, Config, Principal, ThreadState};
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
    let json = serde_json::to_value(&row).unwrap();
    for key in ["artifact_kind", "artifact_rev", "artifact_server_rev", "participants"] {
        assert!(json.get(key).is_none(), "{key} must be omitted when empty");
    }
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
}

#[test]
fn authors_claimers_and_readers_become_participants_and_owner_stays_state_based() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = Principal::Human { id: "owner".into() };
    let worker = Principal::Agent { id: "worker-1@host-a".into() };
    let t = store.create_thread("w", "Work", Store::target_any(), std::iter::empty(), 10).unwrap();
    store.append_message(&t.id, &human, "comment", "please run", 11).unwrap();
    store.apply_command(&t.id, &Command::AgentClaim { agent: "worker-1@host-a".into() }, &worker, 12).unwrap();
    let row = find(&store, &t.id).unwrap();
    let hs = handles(&row);
    assert!(hs.iter().any(|h| h.ends_with(":human")), "{hs:?}");
    assert!(hs.contains(&"worker-1:agent".to_string()), "silent claimer missing: {hs:?}");
    assert_eq!(row.owner_handle.as_deref(), Some("worker-1"));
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
