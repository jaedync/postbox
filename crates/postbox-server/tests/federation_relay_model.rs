//! Replay federation traces through Axum, the real HTTP client and SQLite.
use flate2::read::GzDecoder;
use futures::FutureExt;
use postbox_server::events::SubscriptionTarget;
use postbox_server::liveness::{AskFailureReason as Reason, AskLifecycle as Life};
use std::io::{BufRead, BufReader};
use std::sync::Arc;
use tokio::task::JoinHandle;

#[path = "../../../formal/federation-relay/wire.rs"]
mod wire;
use wire::{Network, Receipt, Transfer};
#[path = "../../../formal/federation-relay/witness.rs"]
mod witness;

// Keep compiler failures and production panics distinct from failed observations.
macro_rules! same {
    ($left:expr,$right:expr) => {
        assert_eq!($left, $right, "MISMATCH: {}", stringify!($left))
    };
}

#[path = "../../../formal/federation-relay/observations.rs"]
mod observations;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::Request;
use postbox_core::{Config, Principal};
use postbox_server::{AppState, router};
use postbox_store::Store;
use serde_json::{Value, json};
use tower::ServiceExt;

#[path = "../../../formal/federation-relay/live_expiry.rs"]
mod live_expiry;

const REMOTE: &str = "b@east";
const LOCAL: &str = "a@west";
const FORWARD: &str = "/api/federation/forward";
type Response = (u16, Value);

#[derive(Clone)]
struct Hub {
    state: Arc<AppState>,
    app: Router,
    operator: String,
}

impl Hub {
    fn new() -> Self {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let operator = store
            .issue_token(
                &Principal::Human {
                    id: "operator".into(),
                },
                "model",
                1,
            )
            .unwrap();
        Self::open(store, operator)
    }

    fn open(store: Store, operator: String) -> Self {
        let state = AppState::new(store);
        state.federation.set_allow_local_federation(true);
        Self {
            app: router(state.clone()),
            state,
            operator,
        }
    }

    async fn call(&self, method: &str, path: &str, body: Value) -> Response {
        self.request(Request::builder().method(method).uri(path), body)
            .await
    }

    async fn request(&self, builder: axum::http::request::Builder, body: Value) -> Response {
        let req = builder
            .header("authorization", format!("Bearer {}", self.operator))
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let res = self.app.clone().oneshot(req).await.unwrap();
        let status = res.status().as_u16();
        let bytes = to_bytes(res.into_body(), 65536).await.unwrap();
        (
            status,
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))),
        )
    }

    fn reboot(self) -> Self {
        let store = self.state.store.clone();
        drop(self.app);
        drop(self.state);
        let db = Arc::into_inner(store)
            .expect("hub still active")
            .into_inner()
            .unwrap();
        Self::open(db, self.operator)
    }

    async fn post(&self, path: &str, body: Value) -> Response {
        self.call("POST", path, body).await
    }
}

fn incoming() -> Value {
    json!({"kind":"peer_ask", "correlation_id":"q", "from":REMOTE, "to":LOCAL, "text":"question"})
}

fn tag(v: &Value) -> &str {
    v["tag"].as_str().unwrap()
}
fn num(v: &Value) -> u64 {
    v["#bigint"].as_str().unwrap().parse().unwrap()
}

struct Step<'a> {
    op: &'a str,
    s: &'a Value,
    pre: &'a Value,
    arg: u64,
    http: u16,
    data: u64,
}

impl<'a> Step<'a> {
    fn read(st: &'a Value) -> Self {
        Self {
            op: tag(&st["op"]),
            s: &st["s"],
            pre: &st["pre"],
            arg: num(&st["arg"]),
            http: num(&st["http"]).try_into().unwrap(),
            data: num(&st["value"]),
        }
    }
    fn fixture(&self) -> &str {
        tag(&self.s["fixture"])
    }
    fn inbound(&self) -> bool {
        matches!(self.fixture(), "Return" | "Pinned")
    }
    fn outbound(&self) -> bool {
        matches!(self.fixture(), "OutAsk" | "Blocking")
    }
    fn waiting(&self) -> bool {
        tag(&self.s["life"]) == "Waiting"
    }
    fn check(&self, (status, body): Response) -> Value {
        assert_eq!(
            status,
            self.http,
            "MISMATCH: {} {}: {body}",
            self.fixture(),
            self.op
        );
        body
    }
}

struct Replay {
    hub: Hub,
    remote: Option<Hub>,
    net: Network,
    transfer: Transfer,
    attempts: u64,
    cursor: u64,
    queue_id: Option<String>,
    reloaded: bool,
    age: u64,
}

impl Replay {
    async fn start(st: &Step<'_>) -> Self {
        let mut r = Self {
            hub: Hub::new(),
            remote: (st.fixture() == "OutSend").then(Hub::new),
            net: Network::new().await,
            transfer: Transfer::Idle,
            attempts: 0,
            cursor: 0,
            queue_id: None,
            reloaded: false,
            age: 0,
        };
        let (status, reg) = r.register(st, "First").await;
        same!(status, 200);
        same!(reg["event_seq"], 0);
        let prime = if st.inbound() {
            r.incoming(st)
        } else {
            json!({"kind":"peer_send","from":LOCAL,"to":"other","text":"prime","correlation_id":"seed"})
        };
        same!(r.hub.post(FORWARD, prime).await.0, 200);
        if st.inbound() {
            r.capture(false).await;
        }
        r
    }

    fn incoming(&self, st: &Step<'_>) -> Value {
        let mut frame = incoming();
        if st.fixture() == "Pinned" {
            frame["reply_endpoint"] = json!(self.net.endpoint("First"));
        }
        frame
    }

    async fn register(&self, st: &Step<'_>, name: &str) -> Response {
        let mut msg = json!({"peer":REMOTE,"cwd":name});
        if st.fixture() != "Local" {
            msg["endpoint"] = json!(self.net.endpoint(name));
        }
        self.hub.post("/api/peers/register", msg).await
    }

    fn dispatch(&self, st: &Step<'_>) -> JoinHandle<Response> {
        let h = self.hub.clone();
        let op = if st.inbound() {
            "reply"
        } else if self.remote.is_some() {
            "send"
        } else {
            "ask"
        };
        let text = if st.inbound() { "answer" } else { "question" };
        let timeout = if st.outbound() { 3000 } else { 300001 };
        let body = json!({"from":LOCAL,"to":"b","text":text,"wait":st.fixture()=="Blocking",
            "timeout_ms":timeout, "correlation_id":"q"});
        tokio::spawn(async move { h.post(&format!("/api/peers/{op}"), body).await })
    }

    async fn begin(&mut self, st: &Step<'_>) {
        let mut task = self.dispatch(st);
        if st.http != 0 {
            let body = st.check(self.net.complete(task).await);
            match st.http {
                202 => {
                    self.pending(st, &body);
                    self.capture(false).await;
                }
                503 => same!(body["code"], "peer_offline"),
                404 => same!(body, "no pending ask for correlation_id `q`"),
                409 => same!(body, "reply for correlation_id `q` is already in flight"),
                502 => same!(body, "no reachable reply endpoint for peer `b@east`"),
                _ => panic!("unexpected begin status"),
            }
            return;
        }
        if st.outbound() {
            self.cursor = self.hub.state.event_journal.head_seq();
        }
        let post = self.net.intercept(&mut task).await;
        let expected = if st.inbound() {
            json!({"kind":"peer_reply","from":LOCAL,"text":"answer","correlation_id":"q"})
        } else if st.outbound() {
            json!({"kind":"peer_ask","from":LOCAL,"to":REMOTE,"text":"question","correlation_id":"q","reply_endpoint":null,"reply_token":null})
        } else {
            json!({"kind":"peer_send","from":LOCAL,"to":REMOTE,"text":"question","correlation_id":"q","thread_id":null})
        };
        same!(post.frame, expected);
        self.attempts += 1;
        same!(self.transfer.observation().0, "Idle");
        self.transfer = Transfer::Sending(task, post, Receipt::Unread);
    }

    fn pending(&mut self, st: &Step<'_>, body: &Value) {
        same!(
            *body,
            json!({"status":"pending","event_seq":st.data,"correlation_id":"q","ask_id":"q","to":REMOTE,"timeout_ms":if st.outbound() { 3000 } else { 300001 }})
        );
        self.cursor = body["event_seq"].as_u64().unwrap();
    }

    async fn receive(&mut self, st: &Step<'_>) {
        let Transfer::Sending(_, p, receipt) = &mut self.transfer else {
            panic!("missing POST")
        };
        let req = Request::post(FORWARD)
            .header("x-postbox-timestamp", &p.stamp)
            .header("x-postbox-nonce", &p.nonce);
        let body = st.check(
            self.remote
                .as_ref()
                .unwrap()
                .request(req, p.frame.clone())
                .await,
        );
        *receipt = if st.http == 200 {
            Receipt::Accepted
        } else {
            Receipt::Duplicate
        };
        if st.http == 200 {
            same!(
                body,
                json!({"status":"accepted","kind":"peer_send","to":REMOTE,"correlation_id":"q"})
            );
            self.capture(true).await;
        } else {
            same!(body, "replayed peer_send correlation_id");
        }
    }

    async fn finish(&mut self, st: &Step<'_>) {
        if st.op == "Finish" {
            self.transfer.release(st.arg);
        }
        if st.http == 0 {
            return;
        }
        let task = self.transfer.collect();
        let body = st.check(self.net.complete(task).await);
        match st.http {
            502 => {
                let label = if st.inbound() {
                    "reply"
                } else if st.outbound() {
                    "ask"
                } else {
                    "forward"
                };
                let message = format!("remote daemon rejected {label} with HTTP {}", st.arg);
                if st.outbound() {
                    same!(body["error"], message);
                } else {
                    same!(body, message);
                }
            }
            503 => same!(body["code"], "peer_offline"),
            504 => same!(body["code"], "timeout"),
            202 => self.pending(st, &body),
            200 if st.inbound() => same!(body, json!({"status":"forwarded","correlation_id":"q"})),
            200 if st.outbound() => same!(
                body,
                json!({"status":"replied","correlation_id":"q","from":REMOTE,"reply":"answer"})
            ),
            200 => same!(
                body,
                json!({"status":"forwarded","correlation_id":"q","to":REMOTE})
            ),
            _ => panic!("unexpected finish status"),
        }
    }

    async fn resolve(&self, st: &Step<'_>) {
        let mut body = json!({"correlation_id":"q", "from":REMOTE, "text":"answer"});
        let path = if st.outbound() {
            body["kind"] = json!("peer_reply");
            FORWARD
        } else {
            "/api/peers/reply"
        };
        let result = st.check(self.hub.post(path, body).await);
        if st.http == 200 {
            let expected = if st.outbound() {
                json!({"kind":"peer_reply","status":"accepted","correlation_id":"q"})
            } else {
                json!({"status":"delivered","correlation_id":"q"})
            };
            same!(result, expected);
        }
    }

    async fn sweep(&mut self, st: &Step<'_>) {
        let state = &self.hub.state;
        if st.inbound() {
            let mut sub = state
                .event_journal
                .subscribe(SubscriptionTarget::All, Some(0));
            let born = sub.next_event().now_or_never().unwrap().unwrap().at;
            self.age = st.arg;
            state.snapshot_peer_presence(born + self.age).await;
        } else {
            let Some(Life::Pending { deadline_at, .. }) = state.liveness.get_lifecycle("q") else {
                panic!("MISMATCH: missing deadline")
            };
            same!(st.arg, 3000);
            let failed = state.sweep_liveness(deadline_at).await;
            same!(failed.len() as u64, st.data);
            same!(failed[0].ask_id, "q");
            same!(failed[0].reason, Reason::Timeout);
        }
    }

    // The journal exposes the ID before the destructive drain (peers.rs:277-288).
    async fn capture(&mut self, send: bool) {
        let h = self.remote.as_ref().unwrap_or(&self.hub);
        let j = &h.state.event_journal;
        let mut sub = j.subscribe(SubscriptionTarget::All, Some(j.head_seq() - 1));
        let ev = sub.next_event().now_or_never().unwrap().unwrap();
        let body = serde_json::to_value(ev.event).unwrap();
        same!(body["kind"], "peer_message");
        same!(body["ask_id"], if send { Value::Null } else { json!("q") });
        same!(body["text"], "question");
        let id = body["message_id"].as_str().unwrap().to_owned();
        same!(self.queue_id.replace(id), None);
    }

    async fn drain(&mut self, st: &Step<'_>, count: u64) {
        let dest = if st.inbound() { LOCAL } else { REMOTE };
        let from = if st.inbound() { REMOTE } else { LOCAL };
        let h = self.remote.as_ref().unwrap_or(&self.hub);
        let (status, items) = h.post(&format!("/api/peers/inbox/{dest}"), json!({})).await;
        same!(status, 200);
        same!(items.as_array().unwrap().len() as u64, count);
        let id = self.queue_id.take();
        if count == 1 {
            let msg = &items[0];
            same!(msg["id"], id.unwrap());
            same!(
                msg["kind"],
                if self.remote.is_some() { "send" } else { "ask" }
            );
            same!(msg["from"], from);
            same!(msg["to"], dest);
            same!(msg["text"], "question");
            same!(msg["correlation_id"], "q");
        }
    }

    async fn step(&mut self, st: &Step<'_>) {
        match st.op {
            "Boot" => (),
            "Inspect" => same!(self.hub.state.event_journal.head_seq(), st.data),
            "Connect" => {
                let peer = st.check(self.register(st, "Second").await);
                same!(peer["event_seq"], st.data);
            }
            "Remove" => {
                let res = if st.fixture() == "Local" {
                    self.hub
                        .post("/api/peers/disconnect", json!({"peer":REMOTE}))
                        .await
                } else {
                    self.hub
                        .call(
                            "DELETE",
                            &format!("/api/peers/routes/{REMOTE}"),
                            Value::Null,
                        )
                        .await
                };
                let body = st.check(res);
                same!(body["failed_asks"], st.data);
                same!(body["peer"], REMOTE);
            }
            "Restart" => {
                let old = std::mem::replace(&mut self.hub, Hub::new());
                self.hub = old.reboot();
                self.reloaded = true;
            }
            "Begin" => self.begin(st).await,
            "Receive" => self.receive(st).await,
            "Finish" | "Collect" => self.finish(st).await,
            "Abort" => self.transfer.abort().await,
            "Sweep" => self.sweep(st).await,
            "Answer" => self.resolve(st).await,
            "Reserve" => {
                let msg = json!({"from":LOCAL,"to":"other","text":"conflict","correlation_id":"q","wait":false});
                let body = st.check(self.hub.post("/api/peers/ask", msg).await);
                same!(body["code"], "duplicate_ask_id");
            }
            "Reverse" => {
                let msg = json!({"from":REMOTE,"to":LOCAL,"text":"reverse","correlation_id":"r","wait":false});
                let body = st.check(self.hub.post("/api/peers/ask", msg).await);
                same!(body["code"], "wait_cycle_detected");
                same!(body["cycle"], json!([REMOTE, LOCAL, REMOTE]));
            }
            "RepeatAsk" => {
                st.check(self.hub.post(FORWARD, self.incoming(st)).await);
            }
            "Drain" => self.drain(st, st.data).await,
            op => panic!("unsupported operation {op}"),
        }
    }

    async fn close(mut self, st: &Step<'_>) {
        if !matches!(self.transfer, Transfer::Idle) {
            if tag(&st.s["job"]) == "WaitingRx" && !st.waiting() {
                let res = self.net.complete(self.transfer.collect()).await;
                same!(
                    res.0,
                    match tag(&st.s["life"]) {
                        "Replied" => 200,
                        "Offline" => 503,
                        "Timeout" => 504,
                        l => panic!("invalid terminal {l}"),
                    }
                );
            } else {
                self.transfer.abort().await;
            }
        }
        if !st.outbound() {
            let open = matches!(tag(&st.s["life"]), "Fresh" | "Waiting");
            self.drain(st, u64::from(open && self.queue_id.is_some()))
                .await;
        }
        // The active-ID check alone cannot distinguish Pending from InFlight.
        // Only Pending expires. Probe destructively after the last observation.
        if st.inbound() && tag(&st.s["route"]) != "Absent" {
            let state = &self.hub.state;
            let mut sub = state
                .event_journal
                .subscribe(SubscriptionTarget::All, Some(0));
            let born = sub.next_event().now_or_never().unwrap().unwrap().at;
            state
                .snapshot_peer_presence(born + postbox_server::federation::REMOTE_REPLY_TTL_SECS)
                .await;
            assert!(
                matches!(
                    state.liveness.get_lifecycle("q"),
                    Some(Life::Failed {
                        reason: Reason::Timeout,
                        ..
                    })
                ),
                "MISMATCH: return route did not expire after rollback"
            );
        }
        self.net.close().await;
    }
}

fn validate_step(step: &Step<'_>, raw: &Value) {
    let taken = raw["mbt::actionTaken"].as_str().unwrap();
    let picks = &raw["mbt::nondetPicks"];
    let op = match taken {
        "init" => {
            same!(tag(&picks["fixture"]["value"]), step.fixture());
            "Boot"
        }
        "beginReply" | "beginLocal" | "beginSend" | "beginAsk" => "Begin",
        "finishReply" | "finishAsk" | "finishSend" => {
            let pick = match taken {
                "finishReply" => "replyCode",
                "finishAsk" => "askCode",
                _ => "sendCode",
            };
            same!(num(&picks[pick]["value"]), step.arg);
            "Finish"
        }
        "reverseAsk" => "Reverse",
        s => s,
    };
    assert!(step.op.eq_ignore_ascii_case(op), "unknown action {taken}");
}

async fn replay(doc: &Value, index: usize) -> usize {
    let states = doc["states"].as_array().unwrap();
    let mut r = Replay::start(&Step::read(&states[0])).await;
    for (n, raw) in states.iter().enumerate() {
        let step = Step::read(raw);
        same!(step.pre, &states[n.saturating_sub(1)]["s"]);
        validate_step(&step, raw);
        let outcome = std::panic::AssertUnwindSafe(async {
            r.step(&step).await;
            r.check(&step).await;
        })
        .catch_unwind()
        .await;
        if let Err(error) = outcome {
            eprintln!(
                "trace {index}, step {n}, {} {} ({})",
                step.fixture(),
                step.op,
                step.arg
            );
            std::panic::resume_unwind(error);
        }
    }
    let end = Step::read(states.last().unwrap());
    if let Some(name) = doc["#meta"]["witness"].as_str() {
        assert!(
            witness::reached(name, &end),
            "trace {index}: missing {name}"
        );
    }
    r.close(&end).await;
    states.len() - 1
}

#[tokio::test]
async fn replay_quint() {
    let manifest: Value =
        serde_json::from_str(include_str!("../../../formal/federation-relay/fv.json")).unwrap();
    let cfg = &manifest["traces"];
    let bytes = include_bytes!("../../../formal/federation-relay/traces.itf.jsonl.gz");
    let docs = BufReader::new(GzDecoder::new(&bytes[..])).lines();
    let mut count = 0;
    let mut steps = 0;
    let mut witnesses = Vec::new();
    for line in docs {
        let doc: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let meta = &doc["#meta"];
        same!(meta["source"], manifest["spec"]);
        same!(meta["check"], cfg["check"]);
        same!(meta["seed"], cfg["seed"]);
        if let Some(w) = meta["witness"].as_str() {
            witnesses.push(w.to_owned());
        } else {
            same!(meta["index"], count);
        }
        steps += replay(&doc, count).await;
        count += 1;
    }
    same!(cfg["witnesses"], json!(witnesses));
    same!(cfg["n"], count - witnesses.len());
    assert!(count >= 200);
    println!(
        "{count} traces, {steps} transitions, {} witnesses",
        witnesses.len()
    );
}
