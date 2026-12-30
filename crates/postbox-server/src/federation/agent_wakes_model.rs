//! Replay the `Hub` traces of `formal/agent-wakes` against the names, the limit and the listeners of the hub.
//! `pi/test/forum_wake.test.mjs` replays the `Session` traces.
use std::io::{BufRead, BufReader};
use std::sync::Arc;

use axum::body::Body;
use axum::http::Request;
use flate2::read::GzDecoder;
use postbox_core::{Config, Principal};
use postbox_store::Store;
use serde_json::{Value, json};
use tower::ServiceExt;

use super::post_watches::End;
use super::validation::lock_inner;
use crate::notifications::Wakes;
use crate::{AppState, now_secs};

const TRACES: &str =
    concat!(env!("CARGO_MANIFEST_DIR"), "/../../formal/agent-wakes/traces.itf.jsonl.gz");
const OWNER: &str = "agents";
const AGENTS: [&str; 3] = ["mira", "otto", "kim"];

fn num(v: &Value) -> u64 {
    v["#bigint"].as_str().map_or_else(|| v.as_u64().unwrap(), |n| n.parse().unwrap())
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap()
}

fn list(v: &Value) -> &[Value] {
    v.as_array().unwrap()
}

/// The value of a map of the model for one key.
fn of<'a>(map: &'a Value, key: &str) -> &'a Value {
    &list(&map["#map"]).iter().find(|pair| pair[0] == key).unwrap()[1]
}

struct Hub {
    state: Arc<AppState>,
    thread: String,
    start: u64,
    posts: Vec<Value>,
}

impl Hub {
    async fn new() -> Self {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        store.set_agent_wakes_per_hour(1);
        let agent = Principal::Agent { id: OWNER.into() };
        let token = store.issue_token(&agent, "model", 1).unwrap();
        let start = now_secs();
        let thread = store.create_thread("model", "Model", Store::target_any(), [], start).unwrap().id;
        let state = AppState::new(store);
        for name in AGENTS {
            let me = json!({"peer":format!("{name}@one"),"display_name":name,"forum_receipts":true,"agent_wakes":false});
            let request = Request::post("/api/peers/register")
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(Body::from(me.to_string()))
                .unwrap();
            let answer = crate::router(Arc::clone(&state)).oneshot(request).await.unwrap();
            assert!(answer.status().is_success());
        }
        // "kim" waits all the time.
        lock_inner(&state).unwrap().post_watches.open("kim@one", OWNER, start);
        Self { state, thread, start, posts: Vec::new() }
    }

    /// One tick of the model is ten seconds.
    fn at(&self, tick: u64) -> u64 {
        self.start + tick * 10
    }

    fn listens(&self, name: &str, now: u64) -> bool {
        lock_inner(&self.state).unwrap().post_watches.listens(&format!("{name}@one"), OWNER, now)
    }

    fn post(&mut self, author: &str, names: Vec<String>, now: u64) {
        // The heartbeat of an agent is not a part of this model.
        for peer in lock_inner(&self.state).unwrap().peers.values_mut() {
            peer.last_seen_at = now;
        }
        let person = author == "owner";
        let principal = if person {
            Principal::Human { id: "owner".into() }
        } else {
            Principal::Agent { id: OWNER.into() }
        };
        let caller = format!("{author}@one");
        let mut wakes = if person {
            Wakes::default()
        } else {
            Wakes::resolve(&self.state, &principal, Some(&caller), names, now).unwrap()
        };
        let thread = self.thread.clone();
        let (notified, events) = self
            .state
            .event_journal
            .commit_with_events(now, |store| {
                let msg = store.append_message(&thread, &principal, "message", "Look", now)?;
                let mut kinds = Vec::new();
                let notified = wakes.deliver(store, &msg, now, &mut kinds)?;
                Ok::<_, postbox_store::StoreError>((notified, kinds))
            })
            .unwrap()
            .unwrap();
        let events: Vec<Value> =
            events.iter().map(|event| serde_json::to_value(event).unwrap()).collect();
        for (at, event) in events.iter().enumerate() {
            assert_eq!(event["seq"].as_u64().unwrap(), events[0]["seq"].as_u64().unwrap() + at as u64);
        }
        self.posts.push(json!({
            "woken": serde_json::to_value(notified).unwrap(),
            "refused": serde_json::to_value(&wakes.not_woken).unwrap(),
            "events": events,
        }));
    }

    fn step(&mut self, old: &Value, new: &Value) {
        let now = self.at(num(&new["now"]));
        if list(&new["posts"]).len() > list(&old["posts"]).len() {
            let post = list(&new["posts"]).last().unwrap();
            let names = list(&post["names"]).iter().map(|name| text(name).to_string()).collect();
            return self.post(text(&post["author"]), names, now);
        }
        let (before, after) = (num(of(&old["waits"], "otto")), num(of(&new["waits"], "otto")));
        let mut inner = lock_inner(&self.state).unwrap();
        if after > before {
            inner.post_watches.open("otto@one", OWNER, now);
        } else if after < before {
            let timed_out = new["mbt::nondetPicks"]["timedOut"]["value"] == true;
            let end = if timed_out { End::TimedOut } else { End::Stopped };
            inner.post_watches.close("otto@one", OWNER, end, now);
        }
    }

    fn compare(&self, model: &Value, at: &str) {
        let now = self.at(num(&model["now"]));
        for name in AGENTS {
            let watch = of(&model["watch"], name);
            let (still, later) = match text(&watch["tag"]) {
                "Open" => (true, true),
                "Between" => (now < self.at(num(&watch["value"])), false),
                "Gone" => (false, false),
                other => panic!("{at}: {other}"),
            };
            assert_eq!(self.listens(name, now), still, "{at}: {name} listens");
            assert_eq!(self.listens(name, now + 9_999), later, "{at}: {name} has an open request");
        }
        let posts = list(&model["posts"]);
        assert_eq!(self.posts.len(), posts.len(), "{at}");
        let Some((mine, post)) = self.posts.last().zip(posts.last()) else { return };
        let woken: Vec<String> =
            list(&post["woken"]).iter().map(|name| format!("{}@one", text(name))).collect();
        let real: Vec<&str> =
            list(&mine["woken"]).iter().map(|entry| text(&entry["notify_peer"])).collect();
        assert_eq!(real, woken, "{at}: woken");
        let refused: Vec<(String, String)> = list(&post["refused"])
            .iter()
            .map(|entry| (text(&entry["name"]).into(), text(&entry["reason"]["tag"]).to_lowercase()))
            .collect();
        let real: Vec<(String, String)> = list(&mine["refused"])
            .iter()
            .map(|entry| (text(&entry["name"]).into(), text(&entry["reason"]).into()))
            .collect();
        assert_eq!(real, refused, "{at}: not woken");
        // eventsOf in the model: the reply itself, and then one more event for each woken agent.
        let events = list(&mine["events"]);
        assert_eq!(events.len(), 1 + woken.len(), "{at}: events");
        for (place, event) in events.iter().enumerate() {
            let to = place.checked_sub(1).map_or(Value::Null, |delivery| json!(woken[delivery]));
            assert_eq!(event["notify_peer"], to, "{at}: event {place}");
            assert_eq!(event["rerouted"] == true, place > 0, "{at}: event {place}");
        }
    }
}

#[tokio::test]
async fn the_hub_agrees_with_the_model_of_agent_wakes() {
    let file = std::fs::File::open(TRACES).expect("formal/agent-wakes has traces");
    let (mut traces, mut steps, mut woken, mut limited) = (0, 0, 0, 0);
    for (number, line) in BufReader::new(GzDecoder::new(file)).lines().enumerate() {
        let trace: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let states = list(&trace["states"]);
        if states[0]["fixture"]["tag"] != "Hub" {
            continue;
        }
        let mut hub = Hub::new().await;
        traces += 1;
        for (step, pair) in states.windows(2).enumerate() {
            hub.step(&pair[0], &pair[1]);
            hub.compare(&pair[1], &format!("trace {number} step {step}"));
            steps += 1;
        }
        for post in &hub.posts {
            woken += list(&post["woken"]).len();
            limited += list(&post["refused"]).iter().filter(|r| r["reason"] == "limit").count();
        }
    }
    println!("{traces} traces, {steps} steps, {woken} wakes, {limited} above the limit");
    assert!(traces >= 100 && woken >= 50 && limited >= 20, "{traces} {woken} {limited}");
}
