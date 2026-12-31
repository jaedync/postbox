//! The hub before this version kept a question in words open after the reply of a person. The next start closes it.
use postbox_core::{Command, Config, Principal, ThreadState};
use postbox_store::{Store, ThreadSummary, workers::WorkerPost};

const ASKED: u64 = 100;

fn agent() -> Principal {
    Principal::Agent { id: "mira".into() }
}

/// A question that waits, and the posts that came after it. The store alone does not answer, as the hub did before.
fn after(posts: &[(&str, &str, u64)]) -> ThreadSummary {
    after_reminder(posts, None)
}

fn after_reminder(posts: &[(&str, &str, u64)], wake_at: Option<u64>) -> ThreadSummary {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("hub.db");
    let mut store = Store::open(&path, Config::default()).unwrap();
    let id = store.create_thread("topic", "Topic", Store::target_any(), [], 1).unwrap().id;
    for command in [Command::AgentClaim { agent: "mira".into() }, Command::AgentAskHuman { agent: "mira".into() }] {
        store.apply_command(&id, &command, &agent(), ASKED).unwrap();
    }
    for &(via, kind, at) in posts {
        let writer = if via == "human" { Principal::Human { id: "owner".into() } } else { agent() };
        store.append_message(&id, &writer, kind, "Text", at).unwrap();
    }
    if let Some(wake_at) = wake_at {
        let person = Principal::Human { id: "owner".into() };
        store.apply_command(&id, &Command::HumanSnooze { principal: person.clone(), wake_at }, &person, 103).unwrap();
    }
    let before = store.get_thread(&id).unwrap();
    assert!(before.record.approval.pending && before.question.is_some());
    drop(store);
    let after = Store::open(&path, Config::default()).unwrap().get_thread(&id).unwrap();
    assert_eq!(after.updated_at, before.updated_at, "the thread keeps its place in the list");
    after
}

#[test]
fn a_question_names_the_last_text_that_its_agent_wrote_before_it() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let id = store.create_thread("topic", "Topic", Store::target_any(), [], 1).unwrap().id;
    let other = Principal::Agent { id: "jon".into() };
    let person = Principal::Human { id: "owner".into() };
    let ask = |store: &mut Store, at| {
        store.answer_in_words(&id, &person, at).unwrap();
        for command in [Command::AgentClaim { agent: "mira".into() }, Command::AgentAskHuman { agent: "mira".into() }] {
            store.apply_command(&id, &command, &agent(), at).unwrap();
        }
        store.get_thread(&id).unwrap().question.unwrap()
    };
    assert_eq!(ask(&mut store, 90).text_id, None, "the agent wrote nothing");
    let say = |store: &mut Store, who: &Principal, kind, at| store.append_message(&id, who, kind, "Text", at).unwrap().id;
    say(&mut store, &agent(), "message", 99);
    let asked = say(&mut store, &agent(), "message", ASKED);
    say(&mut store, &agent(), "progress", ASKED);
    say(&mut store, &other, "message", ASKED);
    // A post of a worker has the agent as its author, and it is not the question.
    let found = store.append_message(&id, &agent(), "message", "Found 3 files", ASKED).unwrap();
    store.name_post(&found, &WorkerPost::parse(Some("scout"), None).unwrap()).unwrap();
    let question = ask(&mut store, ASKED + 1);
    assert_eq!(question.text_id.as_deref(), Some(asked.as_str()));
    // The clock has seconds, so this text has the time of the request.
    let later = say(&mut store, &agent(), "message", ASKED + 1);
    assert_eq!(store.get_thread(&id).unwrap().question.unwrap(), question);
    assert_eq!(store.list_threads(None).unwrap()[0].question, Some(question));
    let record = store.list_thread_audit(&id).unwrap().pop().unwrap().detail;
    assert!(record.starts_with(r#"{"cmd":"agent_ask_human""#), "{record}");
    assert_eq!(ask(&mut store, ASKED + 1).text_id, Some(later), "the next question names the text before it");
}

#[test]
fn a_question_that_a_person_answered_before_the_update_closes_at_the_start() {
    let thread = after(&[("human", "comment", 101), ("agent", "message", 102)]);
    assert!(!thread.record.approval.pending && thread.question.is_none());
    assert_eq!(thread.record.approval.approved_by, None);
    assert!(matches!(thread.record.state, ThreadState::WaitingAgent { .. }));
}

#[test]
fn a_reminder_that_a_person_set_after_the_answer_stays() {
    let thread = after_reminder(&[("human", "comment", 101)], Some(9000));
    assert!(!thread.record.approval.pending && thread.question.is_none());
    assert!(matches!(thread.record.state, ThreadState::Snoozed { wake_at: 9000, .. }), "{:?}", thread.record.state);
}

#[test]
fn a_question_without_an_answer_stays_open_at_the_start() {
    for posts in [
        &[][..],
        &[("agent", "message", 101)],
        &[("human", "comment", ASKED)], // The clock has seconds, so this post can be from before the question.
        &[("human", "form_answer", 101)], // The answer of an older form is not a reply to this question.
    ] {
        let thread = after(posts);
        assert!(thread.record.approval.pending && thread.question.is_some(), "{posts:?}");
    }
}
