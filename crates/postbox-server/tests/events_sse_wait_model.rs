//! Replay Quint traces through the production router, reducers, guards and broadcasts.
use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, BufReader};
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, BodyDataStream, to_bytes};
use axum::http::Request;
use axum::response::Response;
use flate2::read::GzDecoder;
use futures::{FutureExt, StreamExt, future::BoxFuture};
use postbox_core::rpc::{RpcRequest, RpcResponse};
use postbox_server::events::{
    EventJournal, JournalStreamItem, JournalSubscription, MAX_ACTIVE_ASK_WATCHERS,
    MAX_REPLAY_BYTES, ResponseEventKind as Kind, SequencedEvent, SubscriptionTarget as Target,
    WaitSubscriptionEvent as Signal, WaitSubscriptionState as Phase, transition_wait_subscription,
};
use postbox_server::{AppState, router};
use postbox_store::Store;
use serde_json::{Value, json};
use tokio::time::timeout;
use tower::ServiceExt;

macro_rules! same {
    ($got:expr, $want:expr) => {
        assert_eq!($got, $want, "MISMATCH: {}", stringify!($got))
    };
}

type Wait = BoxFuture<'static, Response>;
const AGENT: usize = 3;
const ASK: [&str; 2] = ["q", "r"];
const CAP: usize = 2;
const GLOBAL: u64 = 3;
const PER: u64 = 2;

struct Hub {
    state: Arc<AppState>,
    app: axum::Router,
    tokens: Vec<String>,
}

impl Hub {
    fn new(journal: Option<EventJournal>) -> Self {
        let mut store = Store::open_in_memory(Default::default()).unwrap();
        let tokens = [
            ("human", "one"),
            ("human", "two"),
            ("human", "three"),
            ("agent", "a"),
            ("agent", "c"),
            ("read", "reader"),
        ]
        .into_iter()
        .map(|(scope, id)| store.issue_scoped_token(scope, id, "model", 1).unwrap().1)
        .collect();
        let mut state = AppState::new(store);
        if let Some(j) = journal {
            Arc::get_mut(&mut state).unwrap().event_journal = j;
        }
        state
            .event_journal
            .set_subscription_limits(GLOBAL as usize, PER as usize);
        state.event_journal.set_max_ask_watchers(1);
        Self {
            app: router(state.clone()),
            state,
            tokens,
        }
    }

    fn journal(&self) -> &EventJournal {
        &self.state.event_journal
    }

    fn get(&self, actor: usize, uri: &str, last: Option<&str>) -> Wait {
        let mut req = Request::builder()
            .uri(uri)
            .header("authorization", format!("Bearer {}", self.tokens[actor]));
        if let Some(v) = last {
            req = req.header("last-event-id", v);
        }
        let call = self.app.clone().oneshot(req.body(Body::empty()).unwrap());
        async move { call.await.unwrap() }.boxed()
    }

    // In-memory authentication and lease reads are synchronous (lib.rs:289-312,317-341).
    // A pending first poll therefore holds both guards. Dropping it cancels the HTTP wait.
    fn pending(&self, actor: usize, uri: &str) -> Wait {
        let mut wait = self.get(actor, uri, None);
        same!(wait.as_mut().now_or_never().map(|r| r.status()), None);
        wait
    }

    fn fill_owners(&self, count: usize) {
        for i in 0..count {
            drop(self.pending(AGENT, &format!("/api/wait?ask_id=old{i}")));
        }
        same!(self.journal().active_ask_watcher_count(), 0);
    }

    async fn reply(&self, id: &str) {
        let reply = self
            .state
            .handle_rpc(RpcRequest::Reply {
                ask_id: id.into(),
                from: "b".into(),
                text: "ok".into(),
            })
            .await;
        assert!(
            matches!(reply, RpcResponse::Ok { .. }),
            "MISMATCH: {reply:?}"
        );
    }
}

async fn json_body(r: Response, status: u16) -> Value {
    same!(r.status().as_u16(), status);
    serde_json::from_slice(&to_bytes(r.into_body(), 65536).await.unwrap()).unwrap()
}

fn reply_kind(id: &str) -> Kind {
    Kind::AskReplied {
        ask_id: id.into(),
        from: "b".into(),
        from_handle: None,
        from_label: None,
        reply: "ok".into(),
    }
}

#[test]
fn sequence_exhaustion_at_sync() {
    let journal = EventJournal::with_persistence(CAP, u64::MAX - 2, None);
    let mut live = journal.subscribe(Target::All, None);
    let last = journal.publish(reply_kind("q"), 1);
    same!(last.seq, u64::MAX - 1);
    same!(
        live.next_event().now_or_never().flatten(),
        Some(last.clone())
    );
    for at in 2..=3 {
        same!(journal.try_publish(reply_kind("r"), at), None);
        same!(journal.head_seq(), last.seq);
        same!(live.next_item().now_or_never(), None);
    }
    let mut replay = journal.subscribe(Target::All, Some(last.seq - 1));
    same!(replay.next_event().now_or_never().flatten(), Some(last));
    same!(replay.next_item().now_or_never(), None);
}

#[tokio::test]
async fn full_owner_table_at_sync() {
    let h = Hub::new(None);
    tokio::task::unconstrained(async { h.fill_owners(MAX_ACTIVE_ASK_WATCHERS) }).await;
    for uri in ["/api/wait?ask_id=r", "/api/events?ask_id=r"] {
        refused(&h, AGENT, uri, "ask_watcher_limit_exceeded").await;
        same!(h.journal().active_ask_watcher_count(), 0);
        same!(h.journal().has_ask_watcher_or_grace("r"), false);
        same!(h.journal().subscriber_count(), 0);
    }
    capacity(&h, [0, AGENT, 2], [0; 3]);

    // A reconnect can use the existing owner slot even when the table is full.
    let wait = h.pending(AGENT, "/api/wait?ask_id=old0");
    h.reply("old0").await;
    let body = json_body(wait.await, 200).await;
    same!(body["event"]["seq"], 1);
    same!(h.journal().head_seq(), 1);
    same!(h.journal().active_ask_watcher_count(), 0);
}

// The small model has equal broadcast and replay capacities. Production can recover
// a slow receiver from all 2048 entries even after it loses its 32 live slots.
#[test]
fn default_ring_recovers_before_reporting_loss() {
    use postbox_server::events::DEFAULT_RING_CAPACITY;
    let j = EventJournal::new();
    let mut slow = j.subscribe(Target::All, None);
    let mut later = j.subscribe(Target::All, None);
    for n in 1..=DEFAULT_RING_CAPACITY as u64 {
        j.publish(thread(true, false), n);
    }
    for n in 1..=DEFAULT_RING_CAPACITY as u64 {
        let JournalStreamItem::Event(ev) = next_item(&mut slow) else {
            panic!("recoverable lag")
        };
        same!(ev.seq, n);
    }
    j.publish(thread(true, false), DEFAULT_RING_CAPACITY as u64 + 1);
    same!(
        next_item(&mut later),
        JournalStreamItem::Lagged { missed: 1 }
    );
    same!(later.next_event().now_or_never().flatten().unwrap().seq, 2);
    same!(
        slow.next_event().now_or_never().flatten().unwrap().seq,
        j.head_seq()
    );
    same!(slow.next_item().now_or_never(), None);
}

#[tokio::test]
async fn default_registry_keeps_duplicate_until_last_drop() {
    let h = Hub::new(Some(EventJournal::new()));
    let j = h.journal();
    j.set_max_ask_watchers(MAX_ACTIVE_ASK_WATCHERS);
    let mut held: Vec<_> = (0..MAX_ACTIVE_ASK_WATCHERS)
        .map(|i| {
            j.subscribe(
                Target::Ask {
                    ask_id: format!("held{i}"),
                },
                None,
            )
        })
        .collect();
    let duplicate = h.pending(0, "/api/wait?ask_id=held0");
    drop(held.swap_remove(0));
    j.prune_expired_ask_watchers();
    same!(j.active_ask_watcher_count(), MAX_ACTIVE_ASK_WATCHERS);
    let denied = h.get(0, "/api/events?ask_id=extra", None).await;
    same!(
        json_body(denied, 429).await["code"],
        "ask_watcher_limit_exceeded"
    );
    drop(duplicate);
    let admitted = h.get(0, "/api/events?ask_id=extra", None).await;
    same!(admitted.status().as_u16(), 200);
    same!(j.has_ask_watcher("extra"), true);
    drop((admitted, held));
    released(j, 0).await;
    same!(j.active_ask_watcher_count(), 0);
    capacity(&h, [0, 1, 2], [0; 3]);
}

// Quint encodes integers and closed variants as tagged ITF objects.
fn num(v: &Value) -> u64 {
    v["#bigint"].as_str().unwrap().parse().unwrap()
}
fn tag(v: &Value) -> &str {
    v["tag"].as_str().unwrap()
}
fn list(v: &Value) -> Vec<u64> {
    v.as_array().unwrap().iter().map(num).collect()
}
fn tags(v: &Value) -> BTreeSet<&str> {
    v["#set"].as_array().unwrap().iter().map(tag).collect()
}
fn count(v: &Value, i: usize) -> u64 {
    num(&v["#map"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| num(&p[0]) == i as u64)
        .unwrap()[1])
}

struct Step<'a> {
    old: &'a Value,
    s: &'a Value,
    picks: &'a Value,
    op: &'a str,
    result: &'a str,
    emitted: Vec<u64>,
    lag: u64,
}

impl<'a> Step<'a> {
    fn decode(old: &'a Value, st: &'a Value) -> Self {
        let s = &st["s"];
        same!(tag(&old["fixture"]), tag(&s["fixture"]));
        same!(st["correct"], true);
        Self {
            old,
            s,
            picks: &st["mbt::nondetPicks"],
            op: st["mbt::actionTaken"].as_str().unwrap(),
            result: tag(&st["result"]),
            emitted: list(&st["emitted"]),
            lag: num(&st["lag"]),
        }
    }
    fn pick(&self, k: &str) -> &Value {
        same!(tag(&self.picks[k]), "Some");
        &self.picks[k]["value"]
    }
    fn fixture(&self) -> &str {
        tag(&self.s["fixture"])
    }
    fn phase(&self) -> &str {
        tag(&self.s["phase"])
    }
}

fn reducer_state(v: &Value) -> Phase {
    let target = Target::Thread {
        thread_id: "t".into(),
    };
    match tag(&v["phase"]) {
        "Subscribing" => Phase::Subscribing {
            target,
            since: Some(1),
        },
        "Replaying" => Phase::Replaying { target, cursor: 1 },
        "Waiting" => Phase::Waiting { target, cursor: 1 },
        "Matched" => Phase::Matched { seq: 2 },
        "TimedOut" => Phase::TimedOut { last_seq: 3 },
        "Closed" => Phase::Closed,
        other => panic!("bad phase {other}"),
    }
}

fn dispatch(st: &Step<'_>) {
    let signal = match tag(st.pick("e")) {
        "Subscribed" => Signal::Subscribed { initial_cursor: 1 },
        "Drained" => Signal::ReplayDrained,
        "Stale" => Signal::EventMatched { seq: 1 },
        "Fresh" => Signal::EventMatched { seq: 2 },
        "Timeout" => Signal::TimeoutElapsed { last_seq: 3 },
        "Cancel" => Signal::Cancel,
        other => panic!("bad signal {other}"),
    };
    same!(
        transition_wait_subscription(reducer_state(st.old), signal),
        reducer_state(st.s)
    );
}

fn thread(hit: bool, rerouted: bool) -> Kind {
    Kind::ThreadReply {
        thread_id: if hit { "t" } else { "u" }.into(),
        message_id: "m".into(),
        actor: "a".into(),
        actor_handle: None,
        via: "agent".into(),
        body: "text".into(),
        message_kind: "message".into(),
        notify_peer: rerouted.then(|| "a".into()),
        delivery_id: None,
        rerouted,
        notified: Box::default(),
    }
}

const KINDS: [&str; 10] = [
    "Form",
    "Review",
    "Reply",
    "Reroute",
    "Wake",
    "Digest",
    "Replied",
    "Failed",
    "Message",
    "Elsewhere",
];
fn sample(name: &str) -> Kind {
    // Use the wire schema for fields that do not affect routing.
    let data = match name {
        "Form" => {
            json!({"kind":"form_answered","artifact_id":"f","via":"human","principal_id":"one","server_rev":1,"answers":{}})
        }
        "Review" => {
            json!({"kind":"artifact_reviewed","artifact_id":"f","thread_id":"t","action":"seen","via":"agent","actor":"a","summary":"ok"})
        }
        "Reply" | "Elsewhere" | "Reroute" => return thread(name != "Elsewhere", name == "Reroute"),
        "Wake" | "Digest" => {
            json!({"kind":"thread_state_changed","phase":"open","thread_id":"t","deliveries":[{"agent":"a","kind":name.to_lowercase()}]})
        }
        "Replied" => json!({"kind":"ask_replied","ask_id":"q","from":"a","reply":"ok"}),
        "Failed" => {
            json!({"kind":"ask_failed","ask_id":"q","asker":"a","target":"b","reason":"timeout"})
        }
        "Message" => {
            json!({"kind":"peer_message","message_id":"m","from":"b","to":"a","text":"ok"})
        }
        _ => panic!("bad fixture {name}"),
    };
    serde_json::from_value(data).unwrap()
}

fn actor(role: &str) -> usize {
    match role {
        "Human" => 0,
        "Participant" => AGENT,
        "Other" => 4,
        "Reader" => 5,
        _ => panic!("bad role {role}"),
    }
}

fn target_query(t: &str) -> (Result<Target, String>, String) {
    let keys = ["thread_id", "artifact_id", "ask_id", "peer"];
    let raw = match t {
        "Every" => [None; 4],
        "Thread" => [Some(" t "), None, None, None],
        "Artifact" => [None, Some("f"), None, None],
        "Ask" => [None, None, Some("q"), None],
        "Peer" => [None, None, None, Some("a")],
        "Blank" => [None, None, None, Some(" ")],
        "Multiple" => [Some("t"), None, Some("q"), None],
        _ => panic!("bad target {t}"),
    };
    let query = keys
        .into_iter()
        .zip(raw)
        .filter_map(|(key, v)| v.map(|v| format!("&{key}={}", v.replace(' ', "+"))))
        .collect();
    let [a, b, c, d] = raw.map(|v| v.map(str::to_owned));
    (Target::from_query(a, b, c, d), query)
}

async fn query(h: &Hub, items: &[SequencedEvent], st: &Step<'_>) {
    let s = st.s;
    let (target, args) = target_query(tag(st.pick("t")));
    let status = num(&s["status"]) as u16;
    same!(target.is_err(), status == 400);
    let mut indices = Vec::new();
    if let Ok(t) = target {
        let matched = tags(&s["kindSet"]);
        let visible = tags(&s["visible"]);
        for (k, event) in KINDS.iter().zip(items) {
            same!(t.matches(event), matched.contains(k));
            if visible.contains(k) {
                indices.push(event.seq);
            }
        }
    }
    let uri = format!(
        "/api/events/replay?since=0&replies_only={}{args}",
        st.pick("replies")
    );
    let body = json_body(h.get(actor(tag(st.pick("r"))), &uri, None).await, status).await;
    if status == 200 {
        let actual: Vec<_> = body["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["seq"].as_u64().unwrap())
            .collect();
        same!(actual, indices);
        same!(body["last_seq"], items.len());
    }
}

// The event keeps owner c when the address changes to a.
fn recorded(h: &Hub) -> SequencedEvent {
    let claim = |who, at| {
        h.state
            .store
            .lock()
            .unwrap()
            .claim_peer_ownership("a", who, true, at)
            .unwrap()
    };
    claim("c", 1);
    let event = h.journal().publish(sample("Message"), 2);
    claim("a", 3);
    event
}

async fn recorded_query(h: &Hub, item: &SequencedEvent, st: &Step<'_>) {
    let role = tag(st.pick("ownerRole"));
    let r = h.get(actor(role), "/api/events/replay?since=0", None).await;
    let want = if tags(&st.s["visible"]).contains("Message") {
        json!([item])
    } else {
        json!([])
    };
    same!(json_body(r, 200).await["events"], want);
}

// The model uses one unit for a small publication. The Bytes fixture uses exact JSON lengths.
fn publish(j: &EventJournal, st: &Step<'_>) {
    let n = num(&st.s["head"]);
    let large = st.fixture() == "Bytes";
    let mut kind = thread(large || st.pick("hit").as_bool().unwrap(), false);
    if large {
        let weight = num(st.pick("weight")) as usize;
        let base = serde_json::to_vec(&SequencedEvent {
            seq: n,
            at: n,
            event: kind.clone(),
        })
        .unwrap()
        .len();
        let Kind::ThreadReply { body, .. } = &mut kind else {
            unreachable!()
        };
        *body = format!("{body}{}", "x".repeat(weight - base)).into();
    }
    let mut live = j.subscribe(Target::All, None);
    let event = j.publish(kind, n);
    same!(event.seq, n);
    // A single oversized event is live even when the retained window is empty.
    same!(
        live.next_event().now_or_never().flatten().map(|e| e.seq),
        Some(n)
    );
    let mut sub = j.subscribe(Target::All, Some(0));
    let mut actual = vec![];
    while let Some(Some(ev)) = sub.next_event().now_or_never() {
        actual.push(ev.seq);
        same!(ev.seq, ev.at);
    }
    same!(actual, list(&st.s["ring"]));
    same!(sub.last_seq(), n);
}

// next_item also discards stale IDs. Check the raw snapshot to distinguish a strict
// replay boundary from a duplicate that the stream happens to discard later.
fn caught_up(h: &Hub, n: u64) {
    let path = format!("/api/events/replay?since={n}");
    let response = h
        .get(0, &path, None)
        .now_or_never()
        .expect("synchronous in-memory snapshot");
    let body = json_body(response, 200)
        .now_or_never()
        .expect("buffered JSON");
    same!(body, json!({"events":[],"last_seq":n,"has_more":false}));
}

fn next_item(sub: &mut JournalSubscription) -> JournalStreamItem {
    sub.next_item()
        .now_or_never()
        .flatten()
        .expect("MISMATCH: missing journal item")
}

async fn frame(stream: &mut BodyDataStream) -> String {
    let chunk = timeout(Duration::from_secs(3), stream.next())
        .await
        .expect("SSE stalled")
        .expect("MISMATCH: unexpected EOF")
        .unwrap();
    String::from_utf8(chunk.to_vec()).unwrap()
}

async fn check_frame(stream: &mut BodyDataStream, kind: &str, id: Option<u64>, payload: Value) {
    let raw = frame(stream).await;
    let field = |k: &str| raw.lines().find_map(|line| line.strip_prefix(k));
    same!(field("event: "), Some(kind));
    same!(field("id: ").map(|s| s.parse::<u64>().unwrap()), id);
    same!(
        serde_json::from_str::<Value>(field("data: ").unwrap()).unwrap(),
        payload
    );
}

async fn resync(stream: &mut BodyDataStream, missed: u64) {
    check_frame(
        stream,
        "resync",
        None,
        json!({"kind":"resync","missed":missed}),
    )
    .await;
}

fn request_cursor(mode: u64, head: u64) -> (String, Option<&'static str>) {
    let since = match mode {
        0 => return (String::new(), None),
        1 | 5 => 0,
        2 => head,
        3 | 4 => head + 1,
        6 => head.saturating_sub(1),
        _ => panic!("invalid mode"),
    };
    let header = match mode {
        4 => Some("0"),
        5 => Some("invalid"),
        _ => None,
    };
    (format!("&since={since}"), header)
}

async fn check_wait(response: Response, st: &Step<'_>) {
    let n = num(&st.s["cursor"]);
    let matched = st.phase() == "Matched";
    let mut expected = if matched {
        same!(&st.emitted, &[n]);
        json!({"matched":true,"event":SequencedEvent{seq:n,at:n,event:thread(true,false)}})
    } else {
        json!({"matched":false,"timeout":true,"last_seq":n})
    };
    if st.s["reset"] == true {
        expected["cursor_reset"] = true.into();
    }
    let missed = num(&st.s["missed"]);
    if missed > 0 {
        expected["missed"] = missed.into();
    }
    same!(
        json_body(response, if matched { 200 } else { 408 }).await,
        expected
    );
}

enum Connection {
    Idle,
    Stream(BodyDataStream, JournalSubscription),
    Poll(Wait, JournalSubscription),
}

async fn attach(h: &Hub, st: &Step<'_>) -> Connection {
    let s = st.s;
    let mode = num(st.pick("m"));
    let (since, header) = request_cursor(mode, h.journal().head_seq());
    let target = Target::Thread {
        thread_id: "t".into(),
    };
    let mut sub = h
        .journal()
        .subscribe(target, (mode != 0).then(|| num(&s["requested"])));
    same!(sub.cursor_reset(), s["reset"]);
    if st.fixture() == "Stream" {
        let r = h
            .get(0, &format!("/api/events?thread_id=t{since}"), header)
            .await;
        same!(r.status().as_u16(), 200);
        same!(
            r.headers()["x-postbox-cursor"].to_str().unwrap(),
            num(&s["cursor"]).to_string()
        );
        let mut stream = r.into_body().into_data_stream();
        same!(frame(&mut stream).await.trim(), ": connected");
        if sub.cursor_reset() {
            let n = num(&s["initial"]);
            check_frame(
                &mut stream,
                "resync",
                Some(n),
                json!({"kind":"resync","reason":"cursor_reset","head_seq":n,"missed":0}),
            )
            .await;
        } else if st.lag > 0 {
            resync(&mut stream, st.lag).await;
        }
        same!(sub.last_seq(), num(&s["cursor"]));
        return Connection::Stream(stream, sub);
    }
    let ms = if st.fixture() == "Deadline" { 1 } else { 30000 };
    let mut f = h.get(
        0,
        &format!("/api/wait?thread_id=t&timeout_ms={ms}{since}"),
        header,
    );
    if st.phase() == "Matched" {
        let response = f.now_or_never().expect("MISMATCH: replay did not match");
        check_wait(response, st).await;
        same!(
            sub.next_event().now_or_never().flatten().map(|e| e.seq),
            Some(num(&s["cursor"]))
        );
        Connection::Idle
    } else {
        same!(f.as_mut().now_or_never().map(|r| r.status()), None);
        same!(sub.last_seq(), num(&s["cursor"]));
        Connection::Poll(f, sub)
    }
}

// No task runs between model publications on the current-thread executor. A hub frame
// follows all ready journal items in the biased select (events.rs:2934-3004).
async fn drain(
    h: &Hub,
    stream: &mut BodyDataStream,
    sub: &mut JournalSubscription,
    emitted: &[u64],
    pending: usize,
    lag: u64,
    cursor: u64,
) {
    h.state.broadcast_peer_activity(Some("t".into()), 99);
    for i in 0..=emitted.len() {
        if i == pending && lag > 0 {
            same!(next_item(sub), JournalStreamItem::Lagged { missed: lag });
            resync(stream, lag).await;
        }
        if let Some(&n) = emitted.get(i) {
            let ev = SequencedEvent {
                seq: n,
                at: n,
                event: thread(true, false),
            };
            check_frame(stream, "thread_reply", Some(n), json!(ev)).await;
            same!(next_item(sub), JournalStreamItem::Event(ev));
        }
    }
    same!(sub.next_item().now_or_never(), None);
    same!(sub.last_seq(), cursor);
    let barrier = frame(stream).await;
    assert!(
        barrier.contains("event: peer_activity\n"),
        "MISMATCH: {barrier}"
    );
}

async fn pump(h: &Hub, connection: &mut Connection, st: &Step<'_>) {
    match connection {
        Connection::Stream(stream, sub) => {
            let pending = list(&st.old["pending"]).len();
            drain(
                h,
                stream,
                sub,
                &st.emitted,
                pending,
                st.lag,
                num(&st.s["cursor"]),
            )
            .await;
        }
        Connection::Poll(wait, sub) => {
            if st.lag > 0 {
                same!(next_item(sub), JournalStreamItem::Lagged { missed: st.lag });
            }
            let event = sub.next_event().now_or_never().flatten();
            same!(event.map(|e| e.seq), st.emitted.first().copied());
            same!(sub.last_seq(), num(&st.s["cursor"]));
            let ready = wait.as_mut().now_or_never();
            same!(ready.is_some(), st.phase() == "Matched");
            if let Some(response) = ready {
                check_wait(response, st).await;
                *connection = Connection::Idle;
            }
        }
        Connection::Idle => panic!("pump without a subscription"),
    }
}

async fn released(j: &EventJournal, n: usize) {
    timeout(Duration::from_secs(3), async {
        while j.subscriber_count() > n {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("SSE cleanup stalled");
    same!(j.subscriber_count(), n);
}

// The limiter is private. Measure remaining capacity with unfiltered, pending waits.
// Probe each principal separately, then hold the probes together for the global cap.
fn capacity(h: &Hub, actors: [usize; 3], counts: [u64; 3]) {
    let free = GLOBAL - counts.iter().sum::<u64>();
    let mut held = vec![];
    for (actor, n) in actors.into_iter().zip(counts) {
        let mut own = vec![];
        for _ in 0..(PER - n).min(free) {
            own.push(h.pending(actor, "/api/wait"));
        }
        let refused = h.get(actor, "/api/wait", None).now_or_never();
        same!(refused.map(|r| r.status().as_u16()), Some(429));
    }
    for (actor, n) in actors.into_iter().zip(counts) {
        for _ in 0..(PER - n).min(free - held.len() as u64) {
            held.push(h.pending(actor, "/api/wait"));
        }
    }
    same!(held.len() as u64, free);
    for actor in actors {
        same!(
            h.get(actor, "/api/wait", None)
                .now_or_never()
                .map(|r| r.status().as_u16()),
            Some(429)
        );
    }
}

async fn reserve(h: &Hub, slots: &mut BTreeMap<u64, Wait>, st: &Step<'_>) {
    let id = num(st.pick("i"));
    let (actor, uri) = match id {
        0 | 1 => (0, "/api/wait?ask_id=q"),
        2 => (0, "/api/wait"),
        3 => (1, "/api/wait?ask_id=r"),
        4 => (2, "/api/wait"),
        5 => (1, "/api/wait"),
        _ => panic!("invalid id"),
    };
    if st.result == "Opened" {
        assert!(slots.insert(id, h.pending(actor, uri)).is_none());
    } else {
        let reason = match st.result {
            "QuotaFull" => "subscription_limit_exceeded",
            "RegistryFull" => "ask_watcher_limit_exceeded",
            _ => panic!("unexpected admission result"),
        };
        refused(h, actor, uri, reason).await;
    }
}

async fn refused(h: &Hub, actor: usize, uri: &str, reason: &str) {
    let r = h
        .get(actor, uri, None)
        .now_or_never()
        .expect("MISMATCH: accepted excess wait");
    same!(r.status().as_u16(), 429);
    same!(
        r.headers().get("retry-after").map(|v| v.to_str().unwrap()),
        Some("5")
    );
    same!(json_body(r, 429).await["code"], reason);
}

fn check_pool(h: &Hub, s: &Value, mirror: bool) {
    let pool = &s["pool"];
    let j = h.journal();
    let total = num(&pool["total"]) as usize;
    same!(j.subscriber_count(), total + usize::from(mirror));
    let refs = [0, 1].map(|i| count(&pool["refs"], i));
    same!(
        j.active_ask_watcher_count(),
        refs.iter().filter(|&&n| n > 0).count()
    );
    for (i, k) in ASK.iter().enumerate() {
        same!(j.has_ask_watcher(k), refs[i] > 0);
    }
    let counts = [0, 1, 2].map(|u| count(&pool["counts"], u));
    match tag(&s["fixture"]) {
        "Slots" | "Stream" | "Poll" | "Deadline" | "Grace" | "Expiry" => {
            capacity(h, [0, 1, 2], counts)
        }
        "Owners" => capacity(h, [0, AGENT, 2], counts),
        _ => {}
    }
}

struct Run {
    h: Hub,
    items: Vec<SequencedEvent>,
    connection: Connection,
    slots: BTreeMap<u64, Wait>,
    watcher: Option<Wait>,
}

impl Run {
    fn new(f: &str) -> Self {
        let journal = match f {
            "Recorded" => None,
            "Filters" => Some(EventJournal::new()),
            "Ceiling" => Some(EventJournal::with_persistence(CAP, u64::MAX - 2, None)),
            _ => Some(EventJournal::with_capacity(CAP)),
        };
        let h = Hub::new(journal);
        let items = match f {
            "Filters" => KINDS
                .iter()
                .map(|k| h.journal().publish(sample(k), 1))
                .collect(),
            "Recorded" => vec![recorded(&h)],
            "Owners" => {
                h.fill_owners(MAX_ACTIVE_ASK_WATCHERS - 1);
                Vec::new()
            }
            _ => Vec::new(),
        };
        Self {
            h,
            items,
            connection: Connection::Idle,
            slots: BTreeMap::new(),
            watcher: None,
        }
    }

    fn check(&self, s: &Value) {
        let f = tag(&s["fixture"]);
        let head = num(&s["head"]);
        let expected = if f == "Ceiling" {
            u64::MAX - (6 - head)
        } else {
            head
        };
        same!(self.h.journal().head_seq(), expected);
        check_pool(&self.h, s, !matches!(self.connection, Connection::Idle));
        if f == "Slots" {
            let ids: BTreeSet<_> = list(&s["pool"]["active"]["#set"]).into_iter().collect();
            same!(self.slots.keys().copied().collect::<BTreeSet<_>>(), ids);
        }
        if matches!(f, "Expiry" | "Grace" | "Owners") {
            let key = if f == "Owners" { "r" } else { "q" };
            let active = tag(&s["phase"]) == "Waiting";
            same!(
                self.h.journal().has_ask_watcher_or_grace(key),
                active || s["grace"] == true
            );
            same!(self.watcher.is_some(), active);
        }
    }

    async fn watch(&mut self, st: &Step<'_>) {
        let h = &self.h;
        match st.op {
            "watch" => self.watcher = Some(h.pending(0, "/api/wait?ask_id=q&timeout_ms=1")),
            "arm" => {
                let response = self.watcher.take().unwrap().await;
                same!(
                    json_body(response, 408).await,
                    json!({"matched":false,"timeout":true,"last_seq":0})
                );
            }
            "age" => {
                // events.rs:821-823 uses std::time::Instant, independent of Tokio's virtual clock.
                let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
                tokio::time::sleep_until(deadline).await;
                h.journal().prune_expired_ask_watchers();
            }
            "complete" => h.reply("q").await,
            "detach" => drop(h.pending(0, "/api/wait?ask_id=q")),
            "admit" => {
                let uri = "/api/wait?ask_id=r";
                match st.result {
                    "Rejected" => refused(h, AGENT, uri, "ask_watcher_limit_exceeded").await,
                    "Accepted" => self.watcher = Some(h.pending(AGENT, uri)),
                    other => panic!("bad admission result {other}"),
                }
            }
            "answer" => {
                same!(st.result, "Delivered");
                h.journal().publish(reply_kind("r"), 1);
                let response = self
                    .watcher
                    .take()
                    .unwrap()
                    .now_or_never()
                    .expect("MISMATCH: the wait missed the owner's reply");
                let body = json_body(response, 200).await;
                same!(body["matched"], true);
                same!(body["event"]["seq"], num(&st.s["cursor"]));
            }
            _ => panic!("bad watcher action"),
        }
        if matches!(st.op, "detach" | "admit") {
            let owners = list(&st.s["owners"]["#set"]);
            for (i, k) in ASK.iter().enumerate() {
                let path = format!("/api/events/replay?ask_id={k}");
                let status = h.get(4, &path, None).await.status().as_u16();
                same!(
                    status,
                    if owners.contains(&(i as u64)) {
                        403
                    } else {
                        200
                    }
                );
            }
        }
    }

    async fn apply(&mut self, st: &Step<'_>) {
        let h = &self.h;
        match st.op {
            "publish" => {
                publish(h.journal(), st);
                if st.fixture() != "Bytes" {
                    caught_up(h, num(&st.s["head"]));
                }
            }
            "publishLast" => {
                let id = h.journal().try_publish(reply_kind("q"), 1).map(|ev| ev.seq);
                let expected = match st.result {
                    "Sent" => Some(u64::MAX - (6 - list(&st.s["issued"]).last().unwrap())),
                    "Exhausted" => {
                        same!(st.s["issued"], st.old["issued"]);
                        None
                    }
                    other => panic!("bad publication result {other}"),
                };
                same!(id, expected);
            }
            "attach" => self.connection = attach(h, st).await,
            "pump" => pump(h, &mut self.connection, st).await,
            "expire" => {
                let Connection::Poll(wait, _) =
                    std::mem::replace(&mut self.connection, Connection::Idle)
                else {
                    panic!("expected wait")
                };
                check_wait(wait.await, st).await;
            }
            "disconnect" => {
                self.connection = Connection::Idle;
                released(h.journal(), 0).await;
            }
            "dispatch" => dispatch(st),
            "query" => query(h, &self.items, st).await,
            "recorded" => recorded_query(h, &self.items[0], st).await,
            "reserve" => reserve(h, &mut self.slots, st).await,
            "remove" => drop(self.slots.remove(&num(st.pick("j"))).unwrap()),
            "prune" => h.journal().prune_expired_ask_watchers(),
            "watch" | "arm" | "complete" | "age" | "detach" | "admit" | "answer" => {
                self.watch(st).await
            }
            "inspect" => same!(st.s, st.old),
            other => panic!("unknown action {other}"),
        }
        self.check(st.s);
    }

    async fn close(mut self, last: &Value) {
        let f = tag(&last["fixture"]);
        let h = self.h;
        // Header and gap witnesses stop at attach. Verify the queued events before closing.
        if let Connection::Stream(stream, sub) = &mut self.connection
            && list(&last["rx"]).is_empty()
        {
            let pending = list(&last["pending"]);
            drain(
                &h,
                stream,
                sub,
                &pending,
                pending.len(),
                0,
                num(&last["head"]),
            )
            .await;
        }
        drop((self.watcher, self.slots, self.connection));
        released(h.journal(), 0).await;
        same!(h.journal().active_ask_watcher_count(), 0);
        if !matches!(f, "Machine" | "Ceiling" | "Bytes" | "Filters" | "Recorded") {
            capacity(&h, [0, if f == "Owners" { AGENT } else { 1 }, 2], [0; 3]);
        }
    }
}

fn witness(name: &str, st: &Step<'_>) -> bool {
    let s = st.s;
    let f = st.fixture();
    let r = st.result;
    let header = st.op == "attach" && num(&s["mode"]) == 4;
    let target = tag(&s["selected"]);
    let role = tag(&s["role"]);
    let only = s["only"].as_bool().unwrap();
    let refs = count(&s["pool"]["refs"], 0);
    let total = num(&s["pool"]["total"]);
    let half = (MAX_REPLAY_BYTES / 2) as u64;
    match name.strip_prefix("witness").unwrap() {
        "Ceiling" => r == "Exhausted" && list(&s["issued"]) == [5],
        "FullOwner" => r == "Rejected" && list(&s["owners"]["#set"]) == [0],
        "OwnerSuccess" => r == "Delivered",
        "Oversize" => list(&s["sizes"]) == [half, half, half + 1, 2 * half + 1],
        "Overflow" => {
            f == "Stream" && r == "Attached" && st.lag > 0 && list(&s["pending"]).len() == 2
        }
        "Header" => f == "Stream" && header && list(&s["pending"]) == [1, 2],
        "Reset" => f == "Stream" && r == "Attached" && s["reset"] == true && num(&s["initial"]) > 0,
        "WaitReset" => r == "Expired" && s["reset"] == true,
        "WaitTimeout" => r == "Expired" && s["reset"] == false && num(&s["head"]) > 0,
        "Replay" => f == "Poll" && r == "Attached" && st.emitted.len() == 1 && st.lag > 0,
        "WaitLive" => r == "Pumped" && st.phase() == "Matched" && s["reset"] == true,
        "WaitLag" => r == "Pumped" && st.phase() == "Matched" && st.lag > 0,
        "StreamLag" => r == "Pumped" && st.emitted.len() == 2 && st.lag > 0,
        "Handoff" => r == "Pumped" && st.emitted.len() == 3 && num(&s["initial"]) > 0,
        "Cancel" => f == "Poll" && r == "Dropped",
        "Double" => r == "Opened" && refs == 2,
        "Registry" => r == "RegistryFull",
        "Per" => r == "QuotaFull" && total == PER,
        "Global" => r == "QuotaFull" && total == GLOBAL,
        "Grace" => r == "Completed",
        "Expiry" => r == "Elapsed",
        "Prune" => r == "Pruned" && refs > 0,
        "Remove" => {
            r == "SharedDrop"
                && refs == 1
                && count(&st.old["pool"]["refs"], 0) == 2
                && num(st.pick("j")) < 2
        }
        "Waiting" => f == "Machine" && st.phase() == "Waiting",
        "StreamReplay" => {
            f == "Stream" && r == "Pumped" && num(&s["initial"]) == 2 && st.emitted == [1, 2]
        }
        "Terminal" => f == "Machine" && st.phase() == "Matched",
        "TimedOut" | "Closed" => {
            f == "Machine" && st.phase() == name.strip_prefix("witness").unwrap()
        }
        "Peer" => target == "Peer" && role == "Participant" && !only,
        "Ask" => target == "Ask" && role == "Human",
        "Reader" | "Other" => f == "Filters" && target == "Every" && name.ends_with(role),
        "Only" => target == "Every" && role == "Human" && only,
        "Thread" => target == "Thread" && !only,
        "Artifact" => target == "Artifact" && role == "Human",
        "Multiple" | "Blank" => name.ends_with(target),
        "Recorded" => f == "Recorded" && role == "Other",
        _ => false,
    }
}

async fn replay(doc: &Value, trace: usize) {
    let states = doc["states"].as_array().unwrap();
    let initial = &states[0]["s"];
    let f = tag(&initial["fixture"]);
    same!(states[0]["mbt::actionTaken"], "init");
    same!(tag(&states[0]["result"]), "Start");
    let mut run = Run::new(f);
    run.check(initial);
    for (i, pair) in states.windows(2).enumerate() {
        let st = Step::decode(&pair[0]["s"], &pair[1]);
        if let Err(err) = std::panic::AssertUnwindSafe(run.apply(&st))
            .catch_unwind()
            .await
        {
            eprintln!(
                "trace {trace}, step {}, fixture {f}, action {}",
                i + 1,
                st.op
            );
            std::panic::resume_unwind(err);
        }
        if i + 2 == states.len()
            && let Some(w) = doc["#meta"]["witness"].as_str()
        {
            assert!(witness(w, &st), "trace {trace}: missing {w}");
        }
    }
    run.close(&states.last().unwrap()["s"]).await;
}

#[tokio::test]
async fn replay_quint() {
    let manifest: Value =
        serde_json::from_str(include_str!("../../../formal/events-sse-wait/fv.json")).unwrap();
    let cfg = &manifest["traces"];
    let bytes = include_bytes!("../../../formal/events-sse-wait/traces.itf.jsonl.gz");
    let mut actions = BTreeSet::new();
    let mut witnesses = BTreeSet::new();
    let mut steps = 0;
    let mut random = 0;
    let mut walks = vec![];
    let mut expiry = vec![];
    for (i, line) in BufReader::new(GzDecoder::new(&bytes[..]))
        .lines()
        .enumerate()
    {
        let doc: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let meta = &doc["#meta"];
        same!(meta["source"], manifest["spec"]);
        same!(meta["check"], cfg["check"]);
        same!(meta["seed"], cfg["seed"]);
        if let Some(w) = meta["witness"].as_str() {
            assert!(witnesses.insert(w.to_owned()));
        } else {
            same!(meta["index"], random);
            random += 1;
        }
        let states = doc["states"].as_array().unwrap();
        assert!(states.len() > 1);
        steps += states.len() - 1;
        for st in &states[1..] {
            actions.insert(st["mbt::actionTaken"].as_str().unwrap().to_owned());
        }
        if tag(&states[0]["s"]["fixture"]) == "Expiry" {
            expiry.push((i, doc));
        } else {
            walks.push((i, doc));
        }
    }
    same!(
        witnesses,
        cfg["witnesses"]
            .as_array()
            .unwrap()
            .iter()
            .map(|w| w.as_str().unwrap().to_owned())
            .collect::<BTreeSet<_>>()
    );
    same!(cfg["n"], random);
    assert!(random >= 200 && steps > 1000);
    same!(actions.len(), 20);
    // Real grace deadlines run alongside the other traces. Keep the first poll independent
    // of Tokio's cooperative budget, including during the 2048 owner registrations.
    let timers = futures::future::join_all(expiry.iter().map(|(i, doc)| replay(doc, *i)));
    let others = async {
        for (i, doc) in walks {
            replay(&doc, i).await;
        }
    };
    tokio::task::unconstrained(async {
        futures::join!(timers, others);
    })
    .await;
    println!(
        "{random} random walks, {} witnesses, {steps} steps, {} actions",
        witnesses.len(),
        actions.len()
    );
}
