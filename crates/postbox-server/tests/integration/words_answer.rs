//! A person answers a question in words with a post. The question is then closed for each page and each push, it is not
//! consent, and the agent can claim the thread again. A form that still waits keeps its question.
use serde_json::{Value, json};

use super::forum_notifications::{FIRST, Hub, SECOND};

async fn command(hub: &Hub, action: &str, status: u16) {
    let path = format!("/api/threads/{}/command", hub.thread);
    hub.call(&hub.agent, None, &path, Some(json!({"action":action})), status).await;
}

async fn asked() -> Hub {
    let hub = Hub::memory().await;
    for action in ["claim", "ask_human"] {
        command(&hub, action, 200).await;
    }
    hub
}

async fn say(hub: &Hub, token: &str, more: Value) -> Value {
    let mut body = json!({"kind":"message","body":"Yes"});
    body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    hub.call(token, None, &format!("/api/threads/{}/messages", hub.thread), Some(body), 201).await
}

async fn listed(hub: &Hub) -> Value {
    let all = hub.call(&hub.human, None, "/api/threads", None, 200).await;
    all.as_array().unwrap().iter().find(|t| t["id"] == hub.thread).unwrap().clone()
}

/// The phase, whether the question waits, and who approved.
async fn gate(hub: &Hub) -> Value {
    let rec = &listed(hub).await["record"];
    json!([rec["state"]["phase"], rec["approval"]["pending"], rec["approval"]["approved_by"]])
}

/// The kinds of the events of the thread from this post on.
async fn events_since(hub: &Hub, posted: &Value) -> Vec<String> {
    let wait = |since: &Value| format!("/api/wait?thread_id={}&since={since}&timeout_ms=1", hub.thread);
    let mut seq = json!(posted["event_seq"].as_u64().unwrap() - 1);
    let mut kinds = Vec::new();
    while let (200, found) = hub.request(&hub.agent, None, &wait(&seq), None).await {
        seq = found["event"]["seq"].clone();
        kinds.push(found["event"]["kind"].as_str().unwrap().to_owned());
    }
    kinds
}

async fn form(hub: &Hub) -> String {
    let fields = json!([{"type":"text","id":"note","label":"Which one?","required":true}]);
    let form = json!({"slug":"form","title":"Form","kind":"form","thread_id":hub.thread,"payload":{"fields":fields}});
    let made = hub.call(&hub.agent, None, "/api/artifacts", Some(form), 201).await;
    made["artifact"]["id"].as_str().unwrap().into()
}

async fn fill(hub: &Hub, form: &str, server_rev: u64) {
    let answer = json!({"server_rev":server_rev,"artifact_rev":1,"answers":{"note":"The first"}});
    hub.call(&hub.human, None, &format!("/api/artifacts/{form}/answers"), Some(answer), 200).await;
}

#[tokio::test]
async fn a_reply_in_words_closes_the_question_and_is_not_consent() {
    // With no name, with one name and with several names.
    for to in [json!({}), json!({"notify_peer":FIRST}), json!({"notify_peers":[FIRST, SECOND]})] {
        let hub = asked().await;
        assert_eq!(gate(&hub).await, json!(["inbox", true, null]));
        let posted = say(&hub, &hub.human, to.clone()).await;
        assert_eq!(gate(&hub).await, json!(["waiting_agent", false, null]), "{to}");

        // An agent that watches the thread gets the reply, and no second event without a text.
        let kinds = events_since(&hub, &posted).await;
        assert!(!kinds.is_empty() && kinds.iter().all(|kind| kind == "thread_reply"), "{to}: {kinds:?}");

        // News of the agent is not a new question. The agent can claim the thread and ask again.
        say(&hub, &hub.agent, json!({"body":"Thanks. It is done."})).await;
        assert_eq!(gate(&hub).await[1], json!(false), "{to}");
        command(&hub, "claim", 200).await;
        command(&hub, "ask_human", 200).await;
        assert_eq!(gate(&hub).await, json!(["inbox", true, null]), "{to}");
    }
}

#[tokio::test]
async fn an_agent_with_a_wake_subscription_wakes_one_time_for_an_answer_in_words() {
    // The subscriber is the first agent. A post that names it wakes it already.
    for (to, changes) in [
        (json!({}), 1),
        (json!({"notify_peer":SECOND}), 1),
        (json!({"notify_peer":FIRST}), 0),
        (json!({"notify_peers":[FIRST, SECOND]}), 0),
    ] {
        let hub = asked().await;
        let subscribe = json!({"action":"set_subscription","agent":FIRST,"mode":"wake"});
        hub.call(&hub.agent, Some(FIRST), &format!("/api/threads/{}/command", hub.thread), Some(subscribe), 200).await;
        let posted = say(&hub, &hub.human, to.clone()).await;
        assert_eq!(gate(&hub).await, json!(["waiting_agent", false, null]), "{to}");
        let kinds = events_since(&hub, &posted).await;
        assert_eq!(kinds[0], "thread_reply", "{to}");
        assert_eq!(kinds.iter().filter(|kind| *kind == "thread_state_changed").count(), changes, "{to}: {kinds:?}");
    }
}

#[tokio::test]
async fn the_list_names_the_question_that_waits_for_words() {
    let hub = asked().await;
    let question = listed(&hub).await["question"].clone();
    assert!(question["id"].is_u64() && question["asked_at"].is_u64(), "{question}");
    say(&hub, &hub.agent, json!({"body":"News"})).await;
    assert_eq!(listed(&hub).await["question"], question, "news is not another question");
    let timeline = hub.call(&hub.human, None, &format!("/api/threads/{}/timeline", hub.thread), None, 200).await;
    assert_eq!(timeline["messages"][0]["author"], question["author"], "the page finds the texts of the agent that asks");

    // A form that waits is the question.
    let id = form(&hub).await;
    assert_eq!(listed(&hub).await["question"], Value::Null);
    fill(&hub, &id, 0).await;
    assert_eq!(listed(&hub).await["question"], Value::Null);
    for action in ["claim", "ask_human"] {
        command(&hub, action, 200).await;
    }
    let next = listed(&hub).await["question"].clone();
    assert!(next["id"].as_u64() > question["id"].as_u64(), "{next}");
    say(&hub, &hub.human, json!({})).await;
    assert_eq!(listed(&hub).await["question"], Value::Null);
}

#[tokio::test]
async fn a_post_of_an_agent_does_not_answer_a_question() {
    let hub = asked().await;
    say(&hub, &hub.agent, json!({})).await;
    assert_eq!(gate(&hub).await, json!(["inbox", true, null]));
}

#[tokio::test]
async fn a_form_that_waits_keeps_its_question_after_a_reply_in_words() {
    for to in [json!({}), json!({"notify_peer":FIRST})] {
        let hub = asked().await;
        let id = form(&hub).await;
        say(&hub, &hub.human, to).await;
        assert_eq!(gate(&hub).await, json!(["inbox", true, null]));
        fill(&hub, &id, 0).await;
        assert_eq!(gate(&hub).await, json!(["waiting_agent", false, null]));
    }
}

#[tokio::test]
async fn a_question_in_words_after_an_answered_form_waits_for_words() {
    let hub = asked().await;
    let id = form(&hub).await;
    fill(&hub, &id, 0).await;
    for action in ["claim", "ask_human"] {
        command(&hub, action, 200).await;
    }
    // A changed answer of the old form is not a reply to the new question.
    fill(&hub, &id, 1).await;
    assert_eq!(gate(&hub).await, json!(["inbox", true, null]));
    say(&hub, &hub.human, json!({})).await;
    assert_eq!(gate(&hub).await, json!(["waiting_agent", false, null]));
}

#[tokio::test]
async fn a_post_on_a_thread_without_a_question_changes_no_state() {
    let hub = Hub::memory().await;
    command(&hub, "claim", 200).await;
    say(&hub, &hub.human, json!({})).await;
    assert_eq!(gate(&hub).await, json!(["working", false, null]));
}
