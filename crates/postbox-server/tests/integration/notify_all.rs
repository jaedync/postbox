//! A post of a person can wake several agents. It stays one message.
use serde_json::{Value, json};

use super::forum_notifications::{FIRST, Hub, SECOND};

async fn send(hub: &Hub, token: &str, body: Value, status: u16) -> Value {
    let path = format!("/api/threads/{}/messages", hub.thread);
    hub.call(token, None, &path, Some(body), status).await
}

async fn count(hub: &Hub) -> usize {
    let path = format!("/api/threads/{}/messages", hub.thread);
    let list = hub.call(&hub.human, None, &path, None, 200).await;
    list.as_array()
        .or(list["messages"].as_array())
        .unwrap()
        .len()
}

#[tokio::test]
async fn each_agent_that_listens_gets_one_delivery_of_the_same_post() {
    let hub = Hub::memory().await;
    let to =
        json!({"kind":"comment","body":"Who has time?","notify_peers":[FIRST,"gone@one",SECOND]});
    let posted = send(&hub, &hub.human, to, 201).await;
    assert_eq!(count(&hub).await, 1);
    let notified = posted["notified"].as_array().unwrap();
    let peers: Vec<_> = notified
        .iter()
        .map(|n| n["notify_peer"].as_str().unwrap())
        .collect();
    assert_eq!(peers, [FIRST, SECOND], "the agent that is away is left out");
    assert!(posted.get("delivery_id").is_none());

    let mut after = posted["event_seq"].as_u64().unwrap() - 1;
    for (i, peer) in [FIRST, SECOND].into_iter().enumerate() {
        let event = hub.replay(peer, 0).await;
        assert_eq!(event["message_id"], posted["id"]);
        assert_eq!(event["delivery_id"], notified[i]["delivery_id"]);
        assert_eq!(event["notified"], json!([FIRST, SECOND]));
        assert!(event["seq"].as_u64().unwrap() > after);
        after = event["seq"].as_u64().unwrap();
    }
    // A watcher of the thread hears of one new reply, not of two.
    let watch = format!(
        "/api/wait?thread_id={}&since=0&replies_only=true&timeout_ms=1",
        hub.thread
    );
    let first = hub.call(&hub.agent, None, &watch, None, 200).await["event"].clone();
    assert_eq!(first["message_id"], posted["id"]);
    let next = format!(
        "/api/wait?thread_id={}&since={}&replies_only=true&timeout_ms=1",
        hub.thread, first["seq"]
    );
    assert_eq!(hub.request(&hub.agent, None, &next, None).await.0, 408);

    let ids = json!([notified[0]["delivery_id"], notified[1]["delivery_id"]]);
    assert_eq!(
        hub.pickup(SECOND, ids).await,
        json!([notified[1]["delivery_id"]])
    );
    let list = hub.list().await;
    let status = |peer: &str| {
        list.as_array()
            .unwrap()
            .iter()
            .find(|n| n["notify_peer"] == peer)
            .unwrap()["status"]
            .clone()
    };
    assert_eq!(
        (status(FIRST), status(SECOND)),
        (json!("waiting"), json!("picked_up"))
    );
}

#[tokio::test]
async fn a_post_that_nobody_can_get_or_that_names_agents_wrongly_is_not_saved() {
    let hub = Hub::memory().await;
    let to = |peers: Value| json!({"kind":"comment","body":"Hello","notify_peers":peers});
    send(&hub, &hub.human, to(json!(["gone@one", "gone@two"])), 409).await;
    send(&hub, &hub.human, to(json!([])), 400).await;
    send(&hub, &hub.human, to(json!([FIRST, FIRST])), 400).await;
    send(&hub, &hub.human, to(json!([FIRST, "no address"])), 400).await;
    send(
        &hub,
        &hub.human,
        to(json!(
            (0..65).map(|i| format!("a{i}@one")).collect::<Vec<_>>()
        )),
        400,
    )
    .await;
    send(&hub, &hub.human, to(Value::Null), 422).await;
    send(
        &hub,
        &hub.human,
        json!({"kind":"comment","body":"Hello","notify_peer":FIRST,"notify_peers":[SECOND]}),
        400,
    )
    .await;
    send(&hub, &hub.agent, to(json!([FIRST, SECOND])), 403).await;
    assert_eq!(count(&hub).await, 0);
}

#[tokio::test]
async fn a_delivery_does_not_go_to_an_agent_that_has_the_post() {
    let hub = Hub::memory().await;
    let to = json!({"kind":"comment","body":"Who has time?","notify_peers":[FIRST,SECOND]});
    let posted = send(&hub, &hub.human, to, 201).await;
    let before = hub.list().await;
    hub.reroute(json!([posted["notified"][0]["delivery_id"]]), SECOND, 409)
        .await;
    assert_eq!(hub.list().await, before);
}
