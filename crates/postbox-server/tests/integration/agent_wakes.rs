//! An agent wakes other agents by name with a post. The post is always saved, and the answer says who was not woken.
use serde_json::{Value, json};

use super::forum_notifications::{FIRST, Hub, SECOND};

const MIRA: &str = "mira@one";

async fn hub() -> Hub {
    let hub = Hub::memory().await;
    let me = json!({"peer":MIRA,"display_name":"Mira"});
    hub.call(&hub.agent, None, "/api/peers/register", Some(me), 200).await;
    for peer in [FIRST, SECOND] {
        listen(&hub, "/api/peers/heartbeat", json!({"peer":peer})).await;
    }
    hub
}

/// Register or refresh an agent that takes the posts of agents.
async fn listen(hub: &Hub, path: &str, mut me: Value) -> Value {
    for flag in ["forum_listening", "forum_receipts", "agent_wakes"] {
        me[flag] = json!(true);
    }
    hub.call(&hub.agent, None, path, Some(me), 200).await
}

async fn send(hub: &Hub, token: &str, peer: Option<&str>, body: Value, status: u16) -> Value {
    let path = format!("/api/threads/{}/messages", hub.thread);
    hub.call(token, peer, &path, Some(body), status).await
}

async fn wake(hub: &Hub, names: Value) -> Value {
    let body = json!({"kind":"message","body":"Please review.","wake":names});
    send(hub, &hub.agent, Some(MIRA), body, 201).await
}

fn woken(posted: &Value) -> Vec<&str> {
    let list = posted["notified"].as_array().map(Vec::as_slice).unwrap_or_default();
    list.iter().map(|n| n["notify_peer"].as_str().unwrap()).collect()
}

fn reasons(posted: &Value) -> Value {
    let list = posted["not_woken"].as_array().cloned().unwrap_or_default();
    list.iter().map(|n| json!([n["name"], n["reason"]])).collect()
}

async fn count(hub: &Hub) -> usize {
    let path = format!("/api/threads/{}/messages", hub.thread);
    let list = hub.call(&hub.human, None, &path, None, 200).await;
    list.as_array().or(list["messages"].as_array()).unwrap().len()
}

#[tokio::test]
async fn an_agent_wakes_another_agent_with_a_post() {
    let hub = hub().await;
    let posted = wake(&hub, json!([FIRST])).await;
    assert_eq!(woken(&posted), [FIRST]);
    assert_eq!(posted["via"], "agent");
    assert_eq!(reasons(&posted), json!([]));

    let event = hub.replay(FIRST, 0).await;
    assert_eq!(event["message_id"], posted["id"]);
    assert_eq!(event["via"], "agent", "a wake of an agent never looks like a person");
    assert_eq!(event["delivery_id"], posted["notified"][0]["delivery_id"]);
    let ids = json!([event["delivery_id"]]);
    assert_eq!(hub.pickup(FIRST, ids.clone()).await, ids);
    // Mail reads the list of the person who posts. The channels ask for the wakes of agents too.
    assert_eq!(hub.list().await, json!([]));
    let all = format!("/api/threads/{}/notifications?agents=true", hub.thread);
    let all = hub.call(&hub.human, None, &all, None, 200).await;
    assert_eq!(all.as_array().unwrap().len(), 1);
    assert_eq!(json!([all[0]["message_id"], all[0]["notify_peer"], all[0]["status"]]), json!([posted["id"], FIRST, "picked_up"]));
}

/// A program of an earlier version drops a reply that names an agent and does not come from a person. So the reply
/// itself comes first, without a name, and the wakes are more deliveries of it.
#[tokio::test]
async fn a_watcher_of_the_thread_gets_the_reply_one_time_without_a_delivery() {
    let hub = hub().await;
    let posted = wake(&hub, json!([FIRST, SECOND])).await;
    assert_eq!(woken(&posted), [FIRST, SECOND]);
    let watch = |since: &Value| {
        format!("/api/wait?thread_id={}&since={since}&replies_only=true&timeout_ms=1", hub.thread)
    };
    let first = hub.call(&hub.agent, None, &watch(&json!(0)), None, 200).await["event"].clone();
    assert_eq!((&first["message_id"], &first["seq"]), (&posted["id"], &posted["event_seq"]));
    assert!(first.get("delivery_id").is_none() && first.get("notify_peer").is_none());
    assert_eq!(first["notified"], json!([FIRST, SECOND]), "a watcher that is woken waits for its delivery");
    assert_eq!(hub.request(&hub.agent, None, &watch(&first["seq"]), None).await.0, 408);
    let event = hub.replay(SECOND, 0).await;
    assert_eq!((&event["rerouted"], &event["notified"]), (&json!(true), &json!([FIRST, SECOND])));
}

#[tokio::test]
async fn an_agent_is_found_by_its_address_name_handle_or_label() {
    let hub = hub().await;
    let otto = json!({"peer":"pi-dev-77@one","display_name":"Otto"});
    let otto = listen(&hub, "/api/peers/register", otto).await;
    let handle = otto["handle"].as_str().unwrap().to_string();
    for name in [handle.clone(), format!("@{handle}"), handle.to_uppercase(), "pi-dev-77".into(), " pi-dev-77@one ".into()] {
        assert_eq!(woken(&wake(&hub, json!([name])).await), ["pi-dev-77@one"], "{name}");
    }
    let both = wake(&hub, json!([handle, "pi-dev-77"])).await;
    assert_eq!(woken(&both), ["pi-dev-77@one"], "two names of one agent wake it once");
    assert_eq!(reasons(&both), json!([]));
    // A session gets a new label when its work gets a new name, and its handle stays.
    let renamed = json!({"peer":"pi-dev-77@one","display_name":"harness-review"});
    assert_eq!(listen(&hub, "/api/peers/register", renamed).await["handle"], handle);
    assert_eq!(woken(&wake(&hub, json!(["@Harness-Review"])).await), ["pi-dev-77@one"]);
    // An agent that nobody woke yet would get its new name as its handle.
    for name in ["Kim", "harness-review"] {
        listen(&hub, "/api/peers/register", json!({"peer":"pi-dev-78@one","display_name":name})).await;
        assert_eq!(woken(&wake(&hub, json!(["kim"])).await), ["pi-dev-78@one"]);
    }
    assert_eq!(reasons(&wake(&hub, json!(["harness-review"])).await), json!([["harness-review", "ambiguous"]]));
}

#[tokio::test]
async fn a_session_that_ended_does_not_hide_the_next_one_with_its_name() {
    let hub = hub().await;
    listen(&hub, "/api/peers/register", json!({"peer":"pi-dev-1@one","display_name":"Kim"})).await;
    assert_eq!(woken(&wake(&hub, json!(["kim"])).await), ["pi-dev-1@one"]);
    let gone = json!({"peer":"pi-dev-1@one"});
    hub.call(&hub.agent, Some("pi-dev-1@one"), "/api/peers/disconnect", Some(gone), 200).await;
    assert_eq!(reasons(&wake(&hub, json!(["kim"])).await), json!([["kim", "away"]]));
    listen(&hub, "/api/peers/register", json!({"peer":"pi-dev-2@one","display_name":"Kim"})).await;
    assert_eq!(woken(&wake(&hub, json!(["kim"])).await), ["pi-dev-2@one"]);
}

/// The same with the short name of the address in place of the label.
#[tokio::test]
async fn a_session_that_ended_on_another_machine_does_not_hide_the_one_that_runs() {
    let mut wrong = vec![];
    // The label of a session follows its work. With equal labels, the new session removes the old one.
    for (label, next) in [("Otto", ("otto@desk", "Otto")), ("Old work", ("otto@desk", "New work")), ("Old work", ("Otto@desk", "New work")), ("Old work", ("pi-9@desk", "Otto"))] {
        let hub = hub().await;
        listen(&hub, "/api/peers/register", json!({"peer":"otto@laptop","display_name":label})).await;
        hub.call(&hub.agent, Some("otto@laptop"), "/api/peers/disconnect", Some(json!({"peer":"otto@laptop"})), 200).await;
        listen(&hub, "/api/peers/register", json!({"peer":next.0,"display_name":next.1})).await;
        let posted = wake(&hub, json!(["otto"])).await;
        if woken(&posted) != [next.0] {
            wrong.push(format!("otto@laptop ({label}) ended, {} ({}) runs: {}", next.0, next.1, reasons(&posted)));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn many_tries_at_the_same_time_make_one_post() {
    let hub = std::sync::Arc::new(hub().await);
    let path = format!("/api/threads/{}/messages", hub.thread);
    let tries: Vec<_> = (0..24)
        .map(|_| {
            let (hub, path) = (hub.clone(), path.clone());
            tokio::spawn(async move {
                let body = json!({"kind":"message","body":"Please review.","wake":[FIRST],"key":"k1"});
                let (status, post) = hub.request(&hub.agent, Some(MIRA), &path, Some(body)).await;
                (status, post["id"].clone(), post["notified"].as_array().map(Vec::len))
            })
        })
        .collect();
    let mut all = Vec::new();
    for each in tries {
        all.push(each.await.unwrap());
    }
    assert_eq!(all.iter().filter(|(status, ..)| *status == 201).count(), 1, "{all:?}");
    assert!(all.iter().all(|(_, id, woken)| *id == all[0].1 && *woken == Some(1)), "{all:?}");
    assert_eq!(count(&hub).await, 1);
}

#[tokio::test]
async fn an_agent_with_a_short_name_does_not_wake_itself() {
    let hub = hub().await;
    listen(&hub, "/api/peers/heartbeat", json!({"peer":MIRA})).await;
    let body = json!({"kind":"message","body":"Please review.","wake":[MIRA, FIRST]});
    let posted = send(&hub, &hub.agent, Some("mira"), body, 201).await;
    assert_eq!((woken(&posted), reasons(&posted)), (vec![FIRST], json!([[MIRA, "yourself"]])));
}

#[tokio::test]
async fn the_post_stays_and_says_who_was_not_woken_and_why() {
    let hub = hub().await;
    let quiet = json!({"peer":"quiet@one"});
    hub.call(&hub.agent, None, "/api/peers/register", Some(quiet), 200).await;
    let posted = wake(&hub, json!(["nobody", "quiet", MIRA, "worker", FIRST])).await;
    assert_eq!(woken(&posted), [FIRST]);
    assert_eq!(
        reasons(&posted),
        json!([["nobody", "unknown"], ["quiet", "away"], [MIRA, "yourself"], ["worker", "ambiguous"]])
    );
    let none = wake(&hub, json!(["nobody"])).await;
    assert_eq!((woken(&none), count(&hub).await), (vec![], 2));
}

/// A program of an earlier version listens to people and drops the post of an agent. The hub must not say that it woke.
#[tokio::test]
async fn an_agent_that_takes_posts_of_people_only_is_away_for_agents() {
    let hub = hub().await;
    let old = json!({"peer":"old@one","forum_listening":true,"forum_receipts":true});
    hub.call(&hub.agent, None, "/api/peers/register", Some(old.clone()), 200).await;
    assert_eq!(reasons(&wake(&hub, json!(["old"])).await), json!([["old", "away"]]));
    let to = json!({"kind":"comment","body":"Hello","notify_peer":"old@one"});
    send(&hub, &hub.human, None, to, 201).await;
    listen(&hub, "/api/peers/heartbeat", json!({"peer":"old@one"})).await;
    assert_eq!(woken(&wake(&hub, json!(["old"])).await), ["old@one"]);
    // The next heartbeat without the word takes it back.
    hub.call(&hub.agent, None, "/api/peers/heartbeat", Some(old), 200).await;
    assert_eq!(reasons(&wake(&hub, json!(["old"])).await), json!([["old", "away"]]));
}

#[tokio::test]
async fn the_limit_of_the_thread_stops_wakes_until_a_person_posts() {
    let hub = hub().await;
    hub.state.store.lock().unwrap().set_agent_wakes_per_hour(3);
    assert_eq!(woken(&wake(&hub, json!([FIRST, SECOND])).await), [FIRST, SECOND]);
    let last = wake(&hub, json!([FIRST, SECOND])).await;
    assert_eq!((woken(&last), reasons(&last)), (vec![FIRST], json!([[SECOND, "limit"]])));
    assert_eq!(reasons(&wake(&hub, json!([FIRST])).await), json!([[FIRST, "limit"]]));
    assert_eq!(count(&hub).await, 3, "the posts stay");
    send(&hub, &hub.human, None, json!({"kind":"comment","body":"Go on."}), 201).await;
    assert_eq!(woken(&wake(&hub, json!([FIRST])).await), [FIRST]);
}

#[tokio::test]
async fn only_an_agent_wakes_by_name_and_only_a_person_notifies() {
    let hub = hub().await;
    let body = |field: &str, value: Value| {
        let mut body = json!({"kind":"message","body":"Hello"});
        body[field] = value;
        body
    };
    let me = Some(MIRA);
    send(&hub, &hub.human, None, body("wake", json!([FIRST])), 400).await;
    send(&hub, &hub.agent, me, body("notify_peers", json!([FIRST])), 403).await;
    send(&hub, &hub.agent, me, body("wake", json!([])), 400).await;
    send(&hub, &hub.agent, me, body("wake", json!([" "])), 400).await;
    let many: Vec<_> = (0..65).map(|i| format!("a{i}")).collect();
    send(&hub, &hub.agent, me, body("wake", json!(many)), 400).await;
    send(&hub, &hub.agent, me, body("wake", Value::Null), 422).await;
    let mut both = body("wake", json!([FIRST]));
    both["notify_peer"] = json!(SECOND);
    send(&hub, &hub.agent, me, both, 400).await;
    assert_eq!(count(&hub).await, 0);
}

/// A session of Claude Code, Codex or Antigravity cannot be woken from outside. It waits for its posts, and it listens
/// while it does.
#[tokio::test]
async fn a_session_listens_while_it_waits_for_its_posts() {
    let hub = std::sync::Arc::new(hub().await);
    let me = json!({"peer":"claude@one","display_name":"Claude"});
    hub.call(&hub.agent, None, "/api/peers/register", Some(me.clone()), 200).await;
    let listening = async |hub: &Hub| {
        let peers = hub.call(&hub.human, None, "/api/peers", None, 200).await;
        let mut peers = peers.as_array().unwrap().iter();
        peers.find(|p| p["address"] == "claude@one").unwrap()["forum_listening"].clone()
    };
    let wait = |hub: &std::sync::Arc<Hub>, query: &str| {
        let (hub, path) = (hub.clone(), format!("/api/wait?peer=claude@one&{query}"));
        tokio::spawn(async move { hub.request(&hub.agent, Some("claude@one"), &path, None).await })
    };
    let until = async |hub: &Hub, value: bool| {
        while listening(hub).await != value {
            tokio::task::yield_now().await;
        }
    };
    assert_eq!(reasons(&wake(&hub, json!(["claude"])).await), json!([["claude", "away"]]));

    // An older client waits for its messages, and it does not say that it takes posts.
    let old = wait(&hub, "timeout_ms=200");
    while !old.is_finished() {
        assert_eq!(listening(&hub).await, false);
        tokio::task::yield_now().await;
    }
    assert_eq!(old.await.unwrap().0, 408);

    let waits = wait(&hub, "listen=true&timeout_ms=60000");
    until(&hub, true).await;
    // The heartbeat of the program itself says nothing about posts, and it changes nothing.
    hub.call(&hub.agent, None, "/api/peers/heartbeat", Some(me), 200).await;
    assert_eq!(listening(&hub).await, true);
    let posted = wake(&hub, json!(["Claude"])).await;
    assert_eq!(woken(&posted), ["claude@one"]);
    let (status, body) = waits.await.unwrap();
    assert_eq!((status, &body["event"]["message_id"]), (200, &posted["id"]));
    until(&hub, false).await;
    let ids = json!([body["event"]["delivery_id"]]);
    assert_eq!(hub.pickup("claude@one", ids.clone()).await, ids);

    // Between two requests it still listens. The next request brings the post of that moment.
    let next = format!("listen=true&timeout_ms=1&since={}", body["event"]["seq"]);
    assert_eq!(wait(&hub, &next).await.unwrap().0, 408);
    assert_eq!(listening(&hub).await, true);
    let posted = wake(&hub, json!(["claude"])).await;
    assert_eq!(woken(&posted), ["claude@one"]);
    let (status, body) = wait(&hub, &next).await.unwrap();
    assert_eq!((status, &body["event"]["message_id"]), (200, &posted["id"]));

    // A client that closes its connection does not listen any more.
    let gone = wait(&hub, "listen=true&timeout_ms=60000");
    until(&hub, true).await;
    gone.abort();
    until(&hub, false).await;
}

/// After a start of the hub, the request that waits can come back before the address registers again.
#[tokio::test]
async fn an_agent_that_waits_first_and_registers_later_listens() {
    let hub = std::sync::Arc::new(hub().await);
    // The address belongs to the agent since an earlier start.
    hub.state.store.lock().unwrap().claim_peer_ownership("late@one", "worker", false, 1).unwrap();
    let wait = {
        let hub = hub.clone();
        tokio::spawn(async move { hub.request(&hub.agent, Some("late@one"), "/api/wait?peer=late@one&listen=true&timeout_ms=60000", None).await })
    };
    tokio::task::yield_now().await;
    hub.call(&hub.agent, None, "/api/peers/register", Some(json!({"peer":"late@one","display_name":"Late"})), 200).await;
    let mut posted = wake(&hub, json!(["late"])).await;
    while woken(&posted).is_empty() {
        assert!(!wait.is_finished(), "{:?}", wait.await);
        assert_eq!(reasons(&posted), json!([["late", "away"]]));
        tokio::task::yield_now().await;
        posted = wake(&hub, json!(["late"])).await;
    }
    assert_eq!(wait.await.unwrap().1["event"]["message_id"], posted["id"]);
}

/// The first answer got lost, so the agent sends its post again.
#[tokio::test]
async fn a_second_try_with_the_same_key_names_the_agents_that_the_first_one_woke() {
    let hub = hub().await;
    let body = json!({"kind":"message","body":"Please review.","wake":[FIRST, "nobody", "mira"],"key":"k1"});
    let first = send(&hub, &hub.agent, Some(MIRA), body.clone(), 201).await;
    // The agent goes away before the second try. It has the post.
    hub.call(&hub.agent, None, "/api/peers/heartbeat", Some(json!({"peer":FIRST,"forum_listening":false})), 200).await;
    let second = send(&hub, &hub.agent, Some(MIRA), body, 200).await;
    assert_eq!(woken(&first), [FIRST]);
    for field in ["id", "notified", "not_woken"] {
        assert_eq!(second[field], first[field], "{field}");
    }
    assert_eq!(count(&hub).await, 1);
}

#[tokio::test]
async fn nobody_else_can_listen_for_an_address() {
    let hub = hub().await;
    let quiet = json!({"peer":"quiet@one"});
    hub.call(&hub.agent, None, "/api/peers/register", Some(quiet), 200).await;
    let (_, other) = hub.state.store.lock().unwrap().issue_scoped_token("agent", "other", "pi", 1).unwrap();
    let path = "/api/wait?peer=quiet@one&listen=true&timeout_ms=1";
    assert_eq!(hub.request(&other, Some("quiet@one"), path, None).await.0, 403);
    // The person can look at the events of an agent and does not become the agent.
    assert_eq!(hub.request(&hub.human, None, path, None).await.0, 408);
    assert_eq!(reasons(&wake(&hub, json!(["quiet"])).await), json!([["quiet", "away"]]));
}
