//! Replay the peer wait graph against the public engine and in-process HTTP router.
use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, BufReader};
use std::net::Ipv4Addr;
use std::sync::Arc;

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use axum::{Json, Router, routing::post};
use flate2::read::GzDecoder;
use futures::FutureExt;
use postbox_core::{Config, Principal};
use postbox_server::events::{ResponseEventKind, SubscriptionTarget};
use postbox_server::federation::{
    PEER_OFFLINE_AFTER_SECS, PEER_PRUNE_AFTER_SECS, PEER_STALE_AFTER_SECS, PeerEvent, PeerStatus,
    transition_peer_status,
};
use postbox_server::liveness::{
    AskEvent, AskFailureReason as Reason, AskLifecycle as Life, AskLifecycleError, AskResolution,
    FailedAskEvent, LivenessEngine, PeerPresenceSnapshot, RegisterAskError, WaitGraph,
    clamp_ask_timeout_ms, compute_deadline_secs, transition_ask_lifecycle,
};
use postbox_server::{AppState, router};
use postbox_store::Store;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tower::ServiceExt;

const B: &str = "b@node";

type Delivery = (Value, Option<oneshot::Sender<StatusCode>>);
type Flight = (oneshot::Sender<StatusCode>, JoinHandle<(StatusCode, Value)>);
type Wire = mpsc::UnboundedReceiver<Delivery>;
#[derive(Clone)]
struct Hub {
    state: Arc<AppState>,
    app: Router,
    a: String,
    owner: String,
    human: String,
}

impl Hub {
    fn new() -> Self {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let mut issue = |principal| store.issue_token(&principal, "model", 1).unwrap();
        let a = issue(Principal::Agent { id: "a".into() });
        let owner = issue(Principal::Agent { id: "owner".into() });
        let human = issue(Principal::Human {
            id: "operator".into(),
        });
        let state = AppState::new(store);
        Self {
            app: router(state.clone()),
            state,
            a,
            owner,
            human,
        }
    }

    async fn call(&self, op: &str, actor: &str, body: Value) -> (StatusCode, Value) {
        let (method, path) = match op {
            "forward" => ("POST", "/api/federation/forward".into()),
            "remove" => ("DELETE", format!("/api/peers/routes/{B}")),
            "wait" => ("GET", "/api/wait?ask_id=q&since=0&timeout_ms=100".into()),
            _ => ("POST", format!("/api/peers/{op}")),
        };
        let req = Request::builder()
            .method(method)
            .uri(path)
            .header("authorization", format!("Bearer {actor}"))
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let res = self.app.clone().oneshot(req).await.unwrap();
        let status = res.status();
        let bytes = to_bytes(res.into_body(), 65536).await.unwrap();
        let out = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes)));
        (status, out)
    }
    async fn request(&self, op: &str, actor: &str, body: Value, expected: StatusCode) -> Value {
        let (status, out) = self.call(op, actor, body).await;
        assert_eq!(status, expected, "{op}: {out}");
        out
    }

    async fn peer(&self, op: &str) -> Value {
        self.request(op, &self.owner, json!({"peer":B}), StatusCode::OK)
            .await
    }

    async fn ask(&self, to: &str, status: StatusCode) -> Value {
        self.request(
            "ask",
            &self.a,
            json!({"from":"a", "to":to, "text":"question",
            "correlation_id":"q", "wait":false, "timeout_ms":600000}),
            status,
        )
        .await
    }

    async fn ask_as(
        &self,
        actor: &str,
        from: &str,
        to: &str,
        id: &str,
        status: StatusCode,
    ) -> Value {
        self.request(
            "ask",
            actor,
            json!({"from":from, "to":to, "text":"question",
            "correlation_id":id, "wait":false, "timeout_ms":600000}),
            status,
        )
        .await
    }

    async fn reply(&self, who: &str, from: &str, status: StatusCode) -> Value {
        self.request(
            "reply",
            who,
            json!({"from":from, "correlation_id":"q", "text":"answer"}),
            status,
        )
        .await
    }

    // Only the transport sink is a fixture. Real route selection and serialization run in the hub.
    async fn remote(&self, inbound: bool) -> Wire {
        self.state.federation.set_allow_local_federation(true);
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let (tx, rx) = mpsc::unbounded_channel();
        let stop = tx.clone();
        let sink = Router::new().route(
            "/api/federation/forward",
            post(move |Json(msg): Json<Value>| async move {
                if inbound {
                    let (release, wait) = oneshot::channel();
                    tx.send((msg, Some(release))).unwrap();
                    wait.await.unwrap_or(StatusCode::SERVICE_UNAVAILABLE)
                } else {
                    tx.send((msg, None)).unwrap();
                    StatusCode::OK
                }
            }),
        );
        tokio::spawn(async move {
            axum::serve(listener, sink)
                .with_graceful_shutdown(async move { stop.closed().await })
                .await
                .unwrap();
        });
        self.request(
            "register",
            &self.human,
            json!({"peer": if inbound {"r@node"} else {B}, "endpoint": endpoint}),
            StatusCode::OK,
        )
        .await;
        rx
    }
}

#[tokio::test]
async fn unknown_target_at_sync() {
    let h = Hub::new();
    let result = h.ask(B, StatusCode::ACCEPTED).await;
    assert_eq!(result["to"], B);
    assert_eq!(h.state.liveness.active_wait_edges(), 1);
    assert!(matches!(
        h.state.liveness.get_lifecycle("q"),
        Some(Life::Pending { .. })
    ));
}

#[tokio::test]
async fn same_asker_cannot_reuse_terminal_id() {
    let h = Hub::new();
    h.peer("register").await;
    assert_eq!(h.ask("b", StatusCode::ACCEPTED).await["to"], B);
    h.reply(&h.a, "a", StatusCode::FORBIDDEN).await;
    h.reply(&h.owner, B, StatusCode::OK).await;
    let event = h.request("wait", &h.a, Value::Null, StatusCode::OK).await;
    assert_eq!(event["event"]["kind"], "ask_replied");
    assert!(matches!(
        h.state.liveness.get_lifecycle("q"),
        Some(Life::Replied { .. })
    ));
    let reused = h.ask("b", StatusCode::CONFLICT).await;
    assert_eq!(reused["code"], "duplicate_ask_id");
    assert!(matches!(
        h.state.liveness.get_lifecycle("q"),
        Some(Life::Replied { .. })
    ));
    assert_eq!(h.state.liveness.active_wait_edges(), 0);
}

#[tokio::test]
async fn removed_route_fails_pending_ask_immediately() {
    let h = Hub::new();
    let mut remote = h.remote(false).await;
    let cursor = h.state.event_journal.head_seq();
    h.ask("b", StatusCode::ACCEPTED).await;
    assert_eq!(remote.try_recv().unwrap().0["to"], B);
    let Some(Life::Pending {
        created_at,
        deadline_at,
        ..
    }) = h.state.liveness.get_lifecycle("q")
    else {
        panic!("missing ask")
    };
    assert_eq!(deadline_at - created_at, 600);
    h.request("remove", &h.human, Value::Null, StatusCode::OK)
        .await;
    assert!(matches!(
        h.state.liveness.get_lifecycle("q"),
        Some(Life::Failed {
            reason: Reason::PeerOffline,
            ..
        })
    ));
    assert_eq!(h.state.liveness.active_wait_edges(), 0);
    let mut sub = h.state.event_journal.subscribe(
        SubscriptionTarget::Ask { ask_id: "q".into() },
        Some(cursor),
    );
    let ev = sub.next_event().now_or_never().flatten().map(|e| e.event);
    assert!(matches!(
        ev,
        Some(ResponseEventKind::AskFailed { ref ask_id, ref target, ref reason, .. })
            if ask_id == "q" && target == B && reason == "peer_offline"
    ));
    assert!(h.state.sweep_liveness(created_at + 30).await.is_empty());
    assert!(h.state.sweep_liveness(deadline_at).await.is_empty());
}

#[tokio::test]
async fn unavailable_target_admission_leaves_no_edge() {
    let h = Hub::new();
    h.peer("register").await;
    h.peer("disconnect").await;
    assert_eq!(
        h.ask("b", StatusCode::SERVICE_UNAVAILABLE).await["code"],
        "peer_offline"
    );
    assert_eq!(h.state.liveness.active_wait_edges(), 0);
    assert!(matches!(
        h.state.liveness.get_lifecycle("q"),
        Some(Life::Failed {
            reason: Reason::PeerOffline,
            ..
        })
    ));
    let reverse = h
        .ask_as(&h.owner, B, "a", "q1", StatusCode::ACCEPTED)
        .await;
    assert_eq!(reverse["to"], "a");
    assert_eq!(h.state.liveness.active_wait_edges(), 1);
}

#[tokio::test]
async fn record_immediate_failure_does_not_overwrite_pending() {
    let h = Hub::new();
    h.peer("register").await;
    h.ask("b", StatusCode::ACCEPTED).await;
    let engine = &h.state.liveness;
    let Some(Life::Pending {
        created_at,
        deadline_at,
        ..
    }) = engine.get_lifecycle("q")
    else {
        panic!("missing ask")
    };
    assert!(!engine.record_immediate_failure("q".into(), Reason::Cancelled, created_at));
    assert!(matches!(
        engine.get_lifecycle("q"),
        Some(Life::Pending { .. })
    ));
    let swept = engine.sweep(deadline_at, &[]);
    assert_eq!(swept.len(), 1);
    assert_eq!(swept[0].reason, Reason::Timeout);
    assert_eq!(engine.active_wait_edges(), 0);
}

#[tokio::test]
async fn handle_age_uses_the_last_database_touch() {
    let h = Hub::new();
    let reg = h.peer("register").await;
    let base = reg["last_seen_at"].as_u64().unwrap();
    h.state.sweep_liveness(base + 60).await;
    let beat = h.peer("heartbeat").await;
    let seen = beat["last_seen_at"].as_u64().unwrap();
    // A fast heartbeat renews presence without touching SQLite. Drive
    // registry age 240 and database age 300 through their separate public APIs.
    let peers = h.state.snapshot_peer_presence(seen + 240).await;
    assert_eq!(peers[0].status, PeerStatus::Offline);
    let store = h.state.store.lock().unwrap();
    store
        .prune_unreferenced_ephemeral_handles(&Default::default(), 300, base + 300)
        .unwrap();
    assert_eq!(store.lookup_handle(KEY).unwrap(), None);
}

async fn forwarded_terminal(remote_status: StatusCode) {
    let h = Hub::new();
    h.peer("register").await;
    let mut wire = h.remote(true).await;
    let msg =
        json!({"kind":"peer_ask","correlation_id":"q","from":"r@node","to":B,"text":"question"});
    h.request("forward", &h.human, msg, StatusCode::OK).await;
    let respond = async {
        let (_, release) = wire.recv().await.unwrap();
        release.unwrap().send(remote_status).unwrap();
    };
    let code = if remote_status.is_success() {
        StatusCode::OK
    } else {
        StatusCode::BAD_GATEWAY
    };
    let call = h.reply(&h.owner, B, code);
    tokio::pin!(call);
    tokio::select! {
        response = &mut call => panic!("no wire reply: {response}"),
        () = respond => {call.await;}
    }
    let life = h.state.liveness.get_lifecycle("q").unwrap();
    if remote_status.is_success() {
        assert!(matches!(life, Life::Replied { reply, .. } if reply == "answer"));
    } else {
        assert!(matches!(
            life,
            Life::Failed {
                reason: Reason::Cancelled,
                ..
            }
        ));
    }
    assert_eq!(
        h.state.liveness.active_wait_edges(),
        0,
        "unmatched wait after remote completion"
    );
}

#[tokio::test]
async fn remote_completion_success() {
    forwarded_terminal(StatusCode::OK).await;
}

#[tokio::test]
async fn remote_completion_refusal() {
    forwarded_terminal(StatusCode::BAD_REQUEST).await;
}

const IDS: [&str; 4] = ["q", "q1", "q2", "q3"];
const KEY: &str = "owner::b@node";

fn num(v: &Value) -> u64 {
    v["#bigint"].as_str().unwrap().parse().unwrap()
}
fn tag(v: &Value) -> &str {
    v["tag"].as_str().unwrap()
}
fn pick<'a>(st: &'a Value, key: &str) -> &'a Value {
    let choice = &st["mbt::nondetPicks"][key];
    assert_eq!(tag(choice), "Some");
    &choice["value"]
}
fn entries(map: &Value) -> impl Iterator<Item = &Value> {
    map["#map"].as_array().unwrap().iter()
}
fn indexed(map: &Value, i: usize) -> &Value {
    &entries(map).find(|e| num(&e[0]) == i as u64).unwrap()[1]
}
fn ids(set: &Value) -> BTreeSet<usize> {
    set["#set"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| num(n) as usize)
        .collect()
}
fn endpoints(edge: &str) -> (&'static str, &'static str) {
    match edge {
        "AB" => ("a", B),
        "BA" => (B, "a"),
        "AA" => ("a", "a"),
        "BC" => (B, "c"),
        "CA" => ("c", "a"),
        _ => panic!("unknown pair {edge}"),
    }
}
fn pair(f: &str, i: usize) -> &'static str {
    match (f, i) {
        ("Self", _) => "AA",
        ("StaleGap" | "OfflineGap", 1) => "BA",
        (_, 2) => "BC",
        (_, 3) => "CA",
        _ => "AB",
    }
}
fn cycle(f: &str, i: usize) -> Vec<String> {
    let path = match pair(f, i) {
        "AA" => vec!["a", "a"],
        "BA" => vec![B, "a", B],
        "AB" => vec!["a", B, "c", "a"],
        "BC" => vec![B, "c", "a", B],
        "CA" => vec!["c", "a", B, "c"],
        _ => unreachable!(),
    };
    path.into_iter().map(String::from).collect()
}
fn expected(w: &Value, i: usize) -> Option<Life> {
    let a = indexed(&w["asks"], i);
    let f = tag(&w["fixture"]);
    let (from, to) = endpoints(pair(f, i));
    let at = num(&a["at"]);
    Some(match tag(&a["phase"]) {
        "Fresh" | "Evicted" => return None,
        "Pending" => Life::Pending {
            ask_id: IDS[i].into(),
            asker: from.into(),
            target: to.into(),
            created_at: at,
            deadline_at: num(&a["deadline"]),
        },
        "Replied" => Life::Replied {
            reply: a["reply"].as_str().unwrap().into(),
            at,
        },
        "Failed" => Life::Failed {
            at,
            reason: match tag(&a["reason"]) {
                "Timeout" => Reason::Timeout,
                "PeerStale" => Reason::PeerStale,
                "PeerOffline" => Reason::PeerOffline,
                "Cancelled" => Reason::Cancelled,
                "PeerNotFound" => Reason::PeerNotFound,
                "CycleDetected" => Reason::CycleDetected { cycle: cycle(f, i) },
                r => panic!("unknown failure {r}"),
            },
        },
        p => panic!("unknown phase {p}"),
    })
}

struct Step<'a> {
    op: &'a str,
    out: &'a str,
    i: usize,
    w: &'a Value,
}
impl<'a> Step<'a> {
    fn decode(st: &'a Value) -> Self {
        let op = st["mbt::actionTaken"].as_str().unwrap();
        let i = if matches!(op, "submit" | "duplicate" | "answer" | "cancel") {
            num(pick(st, "i")) as usize
        } else {
            0
        };
        let w = &st["s"];
        if op == "advance" {
            assert_eq!(num(pick(st, "t")), num(&w["now"]));
        }
        Self {
            op,
            out: tag(&st["result"]),
            i,
            w,
        }
    }
}

#[derive(Default)]
struct Engine {
    live: LivenessEngine,
    graph: WaitGraph,
    rx: BTreeMap<usize, oneshot::Receiver<AskResolution>>,
    notified: BTreeSet<usize>,
    padded: bool,
}

impl Engine {
    fn open(&mut self, f: &str, step: &Step<'_>, now: u64) {
        let i = step.i;
        let (from, to) = endpoints(pair(f, i));
        let id = IDS[i];
        let raw = match (f, i) {
            ("Timers", 0) => None,
            ("Graph", _) => Some(1001),
            _ => Some(600000),
        };
        let opened = self.live.register_ask(
            id.into(),
            from.into(),
            to.into(),
            now,
            clamp_ask_timeout_ms(raw),
        );
        match opened {
            Ok(rx) => {
                assert!(matches!(step.out, "Accepted" | "Forwarded"));
                assert!(self.rx.insert(i, rx).is_none());
                self.notified.remove(&i);
                self.graph
                    .add_edge(id.into(), from.into(), to.into())
                    .unwrap();
                // Defense-in-depth F5 guard: immediate failure writer never overwrites Pending.
                assert!(!self
                    .live
                    .record_immediate_failure(id.into(), Reason::Cancelled, now));
            }
            Err(RegisterAskError::DuplicateAskId) => assert_eq!(step.out, "DuplicateAskId"),
            Err(RegisterAskError::CycleDetected { cycle: path }) => {
                assert_eq!(step.out, "Cycle");
                assert_eq!(path, cycle(f, i));
                assert_eq!(
                    self.graph.add_edge(id.into(), from.into(), to.into()),
                    Err(path)
                );
            }
        }
    }

    fn resolve(&mut self, step: &Step, now: u64, presence: Option<PeerStatus>) {
        let i = step.i;
        let id = IDS[i];
        let (asker, target) = endpoints(pair(tag(&step.w["fixture"]), i));
        let current = self.live.get_lifecycle(id).unwrap();
        let event = match step.op {
            "answer" => AskEvent::Reply {
                reply: "answer".into(),
                at: now,
            },
            "cancel" => AskEvent::Fail {
                reason: Reason::Cancelled,
                at: now,
            },
            "verifyTarget" => AskEvent::Fail {
                reason: match presence.unwrap() {
                    PeerStatus::Offline => Reason::PeerOffline,
                    PeerStatus::Stale => Reason::PeerStale,
                    PeerStatus::Online => panic!("available target"),
                },
                at: now,
            },
            _ => unreachable!(),
        };
        let actual = match transition_ask_lifecycle(current, event.clone()) {
            Ok(after) => {
                assert_eq!(Some(after), expected(step.w, i));
                true
            }
            Err(AskLifecycleError::AlreadyTerminal) => false,
        };
        let applied = match event {
            AskEvent::Reply { reply, at } => self.live.complete_reply(id, target.into(), reply, at),
            AskEvent::Fail { reason, at } => {
                let failure = self.live.fail_ask(id, reason.clone(), at);
                assert_eq!(
                    failure,
                    actual.then(|| FailedAskEvent {
                        ask_id: id.into(),
                        asker: asker.into(),
                        target: target.into(),
                        reason
                    })
                );
                failure.is_some()
            }
        };
        assert_eq!(applied, actual);
        assert_eq!(
            step.out,
            match (step.op, applied) {
                ("verifyTarget", true) => "Refused",
                (_, true) => "Completed",
                ("cancel", false) => "FailRetry",
                _ => "AlreadyTerminal",
            }
        );
    }

    fn sweep(&self, w: &Value, presence: Option<PeerStatus>) {
        let peers = presence.map(|status| PeerPresenceSnapshot {
            address: B.into(),
            name: "b".into(),
            status,
        });
        let mut events = self.live.sweep(num(&w["now"]), peers.as_slice());
        // The engine visits a HashMap, so simultaneous failures have no specified order.
        events.sort_by(|a, b| a.ask_id.cmp(&b.ask_id));
        let mut failures = Vec::new();
        for &i in self.rx.keys() {
            if let Some(Life::Failed { reason, .. }) = expected(w, i) {
                failures.push(FailedAskEvent {
                    ask_id: IDS[i].into(),
                    asker: "a".into(),
                    target: B.into(),
                    reason,
                });
            }
        }
        assert_eq!(events, failures);
    }

    fn check(&mut self, w: &Value) {
        for (i, id) in IDS.iter().enumerate() {
            let actual = self.live.get_lifecycle(id);
            assert_eq!(actual, expected(w, i), "ask {id}");
            let Some(rx) = self.rx.get_mut(&i) else {
                continue;
            };
            let message = match actual.unwrap() {
                Life::Pending { .. } => {
                    assert_eq!(rx.try_recv(), Err(oneshot::error::TryRecvError::Empty));
                    continue;
                }
                Life::Replied { reply, .. } => AskResolution::Replied {
                    from: endpoints(pair(tag(&w["fixture"]), i)).1.into(),
                    text: reply,
                },
                Life::Failed { reason, .. } => AskResolution::Failed(reason),
            };
            assert_eq!(rx.try_recv().unwrap(), message);
            assert_eq!(rx.try_recv(), Err(oneshot::error::TryRecvError::Closed));
            self.rx.remove(&i);
            assert!(self.notified.insert(i));
            assert!(self.graph.remove_edge(id));
        }
        assert_eq!(self.notified, ids(&w["notified"]));
        assert_eq!(
            self.rx.keys().copied().collect::<BTreeSet<_>>(),
            ids(&w["waiters"])
        );
        assert_eq!(self.live.active_wait_edges(), self.graph.len());
        let mut edges = self.graph.clone();
        for (i, id) in IDS.iter().enumerate() {
            let p = tag(indexed(&w["edges"], i));
            assert_eq!(edges.remove_edge(id), p != "Empty");
            if p != "Empty" {
                assert_eq!(p, pair(tag(&w["fixture"]), i));
            }
        }
        assert!(edges.is_empty());
        self.check_counts(w);
        // Fill unused capacity behind the two oldest terminals. This exercises
        // the production FIFO, not a scaled copy of its eviction algorithm.
        if !self.padded
            && w["fixture"]["tag"] == "Graph"
            && w["history"].as_array().unwrap().len() == 2
        {
            for i in 2..4096 {
                assert!(self
                    .live
                    .record_immediate_failure(format!("pad{i}"), Reason::PeerNotFound, 0));
            }
            self.padded = true;
        }
    }

    fn check_counts(&self, w: &Value) {
        // has_edge is boolean. Drain a clone one ID at a time to observe exact multiplicities.
        for e in entries(&w["adj"]) {
            let p = tag(&e[0]);
            let (a, b) = endpoints(p);
            let mut remaining = num(&e[1]);
            let mut graph = self.graph.clone();
            for (i, id) in IDS.iter().enumerate() {
                assert_eq!(graph.has_edge(a, b), remaining > 0, "{p}");
                if tag(indexed(&w["edges"], i)) == p {
                    assert!(graph.remove_edge(id));
                    remaining = remaining.checked_sub(1).unwrap();
                }
            }
            assert_eq!(remaining, 0);
            assert!(!graph.has_edge(a, b));
        }
    }
}

struct Routes {
    h: Hub,
    base: u64,
    db_base: u64,
    handle: Option<String>,
    wire: Option<Wire>,
    flight: Option<Flight>,
}

impl Routes {
    async fn new(f: &str) -> Option<Self> {
        if !matches!(
            f,
            "Local"
                | "Remote"
                | "Inbound"
                | "Missing"
                | "Clash"
                | "OfflineGap"
                | "StaleGap"
                | "ReturnGap"
        ) {
            return None;
        }
        let h = Hub::new();
        let mut base = postbox_server::now_secs();
        let mut handle = None;
        if !matches!(f, "Missing" | "Remote") {
            let reg = h.peer("register").await;
            base = reg["last_seen_at"].as_u64().unwrap();
            handle = Some(reg["handle"].as_str().unwrap().to_owned());
        }
        let mut flight = None;
        let wire = match f {
            "Clash" => {
                h.request(
                    "register",
                    &h.owner,
                    json!({"peer":"b@other"}),
                    StatusCode::OK,
                )
                .await;
                None
            }
            "Remote" | "Inbound" => Some(h.remote(f == "Inbound").await),
            "ReturnGap" => {
                let mut rx = h.remote(true).await;
                let msg = json!({"kind":"peer_ask","correlation_id":"q","from":"r@node","to":B,"text":"question"});
                assert_eq!(
                    h.request("forward", &h.human, msg, StatusCode::OK).await["to"],
                    B
                );
                let h_reply = h.clone();
                let mut task = tokio::spawn(async move {
                    h_reply
                        .call(
                            "reply",
                            &h_reply.owner,
                            json!({"from":B,"correlation_id":"q","text":"answer"}),
                        )
                        .await
                });
                let (_msg, release) = tokio::select! {
                    res = &mut task => panic!("no outbound reply: {res:?}"),
                    received = rx.recv() => received.unwrap(),
                };
                flight = Some((release.unwrap(), task));
                Some(rx)
            }
            "OfflineGap" => {
                h.peer("disconnect").await;
                None
            }
            "StaleGap" => {
                base += 60;
                None
            }
            _ => None,
        };
        Some(Self {
            h,
            base,
            db_base: base,
            handle,
            wire,
            flight,
        })
    }

    async fn ask(&mut self, f: &str, step: &Step<'_>) {
        let status = match step.out {
            "Conflict" | "DuplicateAskId" => StatusCode::CONFLICT,
            "Refused" => StatusCode::SERVICE_UNAVAILABLE,
            "Forwarded" | "Accepted" => StatusCode::ACCEPTED,
            other => panic!("unexpected submission {other}"),
        };
        let res = if f == "OfflineGap" && step.i == 1 {
            self.h
                .ask_as(&self.h.owner, B, "a", IDS[1], status)
                .await
        } else {
            let target = if f == "Missing" { B } else { "b" };
            self.h.ask(target, status).await
        };
        match step.out {
            "Conflict" => assert_eq!(res["code"], "ambiguous_peer"),
            "DuplicateAskId" => assert_eq!(res["code"], "duplicate_ask_id"),
            "Refused" => assert_eq!(res["code"], "peer_offline"),
            _ => {
                let expected_to = if f == "OfflineGap" && step.i == 1 {
                    "a"
                } else {
                    B
                };
                assert_eq!(res["to"], expected_to);
                assert_eq!(res["timeout_ms"], 600000);
                let Some(Life::Pending { created_at, .. }) =
                    self.h.state.liveness.get_lifecycle(IDS[step.i])
                else {
                    panic!("missing pending request")
                };
                self.base = created_at;
                if let Some(wire) = &mut self.wire {
                    let (msg, _) = wire.try_recv().unwrap();
                    assert_eq!(msg["kind"], "peer_ask");
                    assert_eq!(msg["to"], B);
                    assert_eq!(msg["correlation_id"], "q");
                }
            }
        }
    }

    // Hold the HTTP response until Quint chooses success or a retryable failure.
    async fn inbound(&mut self, old: &Value, step: &Step<'_>) {
        let h = self.h.clone();
        let action = match (step.op, tag(&old["inbound"])) {
            ("receive", "NoRoute") => "Received",
            ("returnReply", "Waiting") => "InFlight",
            ("returnReply", "Sending") => "Busy",
            ("returnReply", "Delivered") => "AlreadyTerminal",
            ("retryReturn", "Sending") => "Retriable",
            ("finishReturn", "Sending") => "Returned",
            other => panic!("unexpected return step {other:?}"),
        };
        assert_eq!(action, step.out);
        match action {
            "Received" => {
                let msg = json!({"kind":"peer_ask","correlation_id":"q","from":"r@node","to":B,"text":"question"});
                assert_eq!(
                    h.request("forward", &h.human, msg, StatusCode::OK).await["to"],
                    B
                );
            }
            "InFlight" => {
                let mut task = tokio::spawn(async move {
                    h.call(
                        "reply",
                        &h.owner,
                        json!({"from":B,"correlation_id":"q","text":"answer"}),
                    )
                    .await
                });
                let (msg, release) = tokio::select! {
                    res = &mut task => panic!("no outbound reply: {res:?}"),
                    received = self.wire.as_mut().unwrap().recv() => received.unwrap(),
                };
                assert_eq!(
                    msg,
                    json!({"kind":"peer_reply","from":B,"correlation_id":"q","text":"answer"})
                );
                assert!(self.flight.replace((release.unwrap(), task)).is_none());
            }
            "Retriable" | "Returned" => {
                let ok = step.out == "Returned";
                let (send, task) = self.flight.take().unwrap();
                send.send(if ok {
                    StatusCode::OK
                } else {
                    StatusCode::SERVICE_UNAVAILABLE
                })
                .unwrap();
                let (status, res) = task.await.unwrap();
                assert_eq!(
                    status,
                    if ok {
                        StatusCode::OK
                    } else {
                        StatusCode::BAD_GATEWAY
                    }
                );
                if ok {
                    assert_eq!(res["status"], "forwarded");
                }
            }
            "Busy" => {
                h.reply(&h.owner, B, StatusCode::CONFLICT).await;
            }
            "AlreadyTerminal" => {
                h.reply(&h.owner, B, StatusCode::NOT_FOUND).await;
            }
            _ => panic!("unexpected inbound result"),
        }
        assert_eq!(self.flight.is_some(), tag(&step.w["inbound"]) == "Sending");
    }

    async fn apply(&mut self, f: &str, old: &Value, step: &Step<'_>) {
        let h = &self.h;
        if f == "StaleGap" {
            if step.op == "submit" && step.i == 0 {
                assert_eq!(
                    h.state.check_target_liveness(B, self.base).await,
                    Some(Reason::PeerStale)
                );
            }
            return;
        }
        if f == "Inbound" {
            return self.inbound(old, step).await;
        }
        if f == "ReturnGap" {
            match step.op {
                "submit" => self.ask(f, step).await,
                "recordReturn" => {
                    let (send, task) = self.flight.take().unwrap();
                    send.send(StatusCode::BAD_REQUEST).unwrap();
                    let (status, _) = task.await.unwrap();
                    assert_eq!(status, StatusCode::BAD_GATEWAY);
                }
                "inspect" => (),
                op => panic!("unexpected ReturnGap action {op}"),
            }
            return;
        }
        match step.op {
            "submit" | "reopen" | "duplicate" => self.ask(f, step).await,
            "wrongPeer" => {
                h.reply(&h.a, "a", StatusCode::FORBIDDEN).await;
            }
            "answer" => {
                let status = if step.out == "Completed" {
                    StatusCode::OK
                } else {
                    StatusCode::NOT_FOUND
                };
                if f == "Remote" {
                    let msg =
                        json!({"kind":"peer_reply","from":B,"correlation_id":"q","text":"answer"});
                    h.request("forward", &h.human, msg, status).await;
                } else {
                    h.reply(&h.owner, B, status).await;
                }
            }
            "removeRoute" => {
                h.request("remove", &h.human, Value::Null, StatusCode::OK)
                    .await;
            }
            "register" | "heartbeat" => {
                let reg = h.peer(step.op).await;
                self.base = reg["last_seen_at"].as_u64().unwrap() - num(&step.w["now"]);
                if step.op == "register"
                    || tag(&old["peer"]) == "Offline"
                    || num(&step.w["now"]) >= 300
                {
                    self.db_base = self.base;
                }
                self.handle = Some(reg["handle"].as_str().unwrap().to_owned());
            }
            "disconnect" => {
                h.peer("disconnect").await;
            }
            "advance" => {
                h.state
                    .sweep_liveness(self.base + num(&step.w["now"]))
                    .await;
            }
            "inspect" => (),
            op => panic!("unexpected router action {op}"),
        }
    }

    fn journal(&self, cursor: u64, old: &Value, w: &Value) {
        // Subscribe after dispatch. Buffered events must be readable immediately
        // and exactly once (events.rs:1111-1120,1895-1900,1960-1998).
        let mut sub = self
            .h
            .state
            .event_journal
            .subscribe(SubscriptionTarget::Ask { ask_id: "q".into() }, Some(cursor));
        let current = expected(w, 0);
        let event = sub
            .next_event()
            .now_or_never()
            .flatten()
            .map(|entry| entry.event);
        match (current != expected(old, 0), current, event) {
            (
                true,
                Some(Life::Failed { reason, .. }),
                Some(ResponseEventKind::AskFailed {
                    ask_id,
                    reason: code,
                    target,
                    ..
                }),
            ) => {
                assert_eq!(
                    (ask_id.as_str(), target.as_str(), code.as_str()),
                    ("q", B, reason.code())
                );
            }
            (
                true,
                Some(Life::Replied { reply, .. }),
                Some(ResponseEventKind::AskReplied {
                    ask_id,
                    from,
                    reply: body,
                    ..
                }),
            ) => {
                assert_eq!((ask_id.as_str(), from.as_str(), body), ("q", B, reply));
            }
            (false, _, None) | (true, Some(Life::Pending { .. }), None) => (),
            other => panic!("terminal event mismatch {other:?}"),
        }
        assert!(sub.next_event().now_or_never().is_none());
    }

    fn check_http_slot(&self, f: &str, w: &Value, slot: usize) {
        let app = &self.h.state;
        let id = IDS[slot];
        let (exp_from, exp_to) = endpoints(pair(f, slot));
        let actual = app.liveness.get_lifecycle(id);
        match (actual, expected(w, slot)) {
            (None, None) => (),
            (
                Some(Life::Pending {
                    ask_id,
                    asker,
                    target,
                    created_at,
                    deadline_at,
                }),
                Some(Life::Pending { .. }),
            ) => {
                assert_eq!(
                    (
                        ask_id.as_str(),
                        asker.as_str(),
                        target.as_str(),
                        deadline_at - created_at
                    ),
                    (id, exp_from, exp_to, 600)
                );
            }
            (Some(Life::Replied { reply, .. }), Some(Life::Replied { reply: text, .. })) => {
                assert_eq!(reply, text)
            }
            (Some(Life::Failed { reason, .. }), Some(Life::Failed { reason: wanted, .. })) => {
                assert_eq!(reason, wanted)
            }
            pair => panic!("HTTP lifecycle mismatch ({f} {id}): {pair:?}"),
        }
    }

    async fn check(&self, f: &str, w: &Value) {
        let app = &self.h.state;
        let now = self.base + num(&w["now"]);
        let peers = app.snapshot_peer_presence(now).await;
        let status = peers.iter().find(|p| p.address == B).map(|p| p.status);
        assert_presence(status, tag(&w["peer"]));
        if f == "Local" {
            let store = app.store.lock().unwrap();
            // HTTP uses real Unix time. A fast heartbeat updates seen but not
            // last_touched_at. Drive SQLite with its own translated clock when
            // the logical ages differ (peers.rs:972-980,1044-1051,1243-1247).
            if self.db_base > self.base && num(&w["now"]) >= PEER_PRUNE_AFTER_SECS {
                let mut active = std::collections::HashSet::new();
                if matches!(status, Some(PeerStatus::Online | PeerStatus::Stale)) {
                    active.insert(KEY.to_string());
                }
                store
                    .prune_unreferenced_ephemeral_handles(
                        &active,
                        PEER_PRUNE_AFTER_SECS,
                        self.db_base + num(&w["now"]),
                    )
                    .unwrap();
            }
            let handle = store.lookup_handle(KEY).unwrap();
            drop(store);
            let pinned = w["handle"].as_bool().unwrap();
            assert_eq!(handle.as_ref(), self.handle.as_ref().filter(|_| pinned));
            if status.is_some() && pinned {
                assert_eq!(Some(app.resolve_peer_handle(B, "agent", now)), handle);
            }
        }
        if f != "StaleGap" {
            // HTTP handlers use Unix time. Check durations and payloads here;
            // the engine replay also compares exact logical timestamps.
            assert_eq!(app.liveness.active_wait_edges(), ids(&w["waiters"]).len());
            self.check_http_slot(f, w, 0);
            if f == "OfflineGap" {
                self.check_http_slot(f, w, 1);
            }
        }
    }
}

fn assert_presence(actual: Option<PeerStatus>, label: &str) {
    assert_eq!(
        actual,
        match label {
            "Online" => Some(PeerStatus::Online),
            "Stale" => Some(PeerStatus::Stale),
            "Offline" => Some(PeerStatus::Offline),
            "Pruned" | "Unknown" => None,
            _ => panic!("bad presence {label}"),
        }
    );
}

// Feed the production tick result into the engine BEFORE pruning. The router
// fixture also checks the post-prune registry against the trace.
fn presence(old: &Value, step: &Step<'_>) -> Option<PeerStatus> {
    let now = num(&step.w["now"]);
    let phase = match tag(&old["peer"]) {
        "Online" => PeerStatus::Online,
        "Stale" => PeerStatus::Stale,
        "Offline" => PeerStatus::Offline,
        "Pruned" if step.out == "Revived" => PeerStatus::Offline,
        "Unknown" | "Pruned" => return None,
        other => panic!("unknown {other}"),
    };
    let event = match step.op {
        "disconnect" => PeerEvent::Disconnect,
        "register" | "heartbeat" => PeerEvent::Heartbeat { now },
        "advance" if tag(&old["fixture"]) != "Remote" => PeerEvent::Tick {
            last_seen_at: num(&old["seen"]),
            stale_after: PEER_STALE_AFTER_SECS,
            offline_after: PEER_OFFLINE_AFTER_SECS,
        },
        "removeRoute" => return None,
        _ => return Some(phase),
    };
    let status = transition_peer_status(phase, event, now);
    let pruned = status == PeerStatus::Offline && now - num(&old["seen"]) >= PEER_PRUNE_AFTER_SECS;
    assert_presence((!pruned).then_some(status), tag(&step.w["peer"]));
    Some(status)
}

fn run_engine(
    engine: &mut Engine,
    f: &str,
    old: &Value,
    step: &Step<'_>,
    peer: Option<PeerStatus>,
) {
    let now = num(&old["now"]);
    match step.op {
        "submit" | "duplicate" | "reopen" if f != "Clash" => {
            if f == "ReturnGap" && step.out == "DuplicateAskId" {
                // Reservation lives in federation.inner.pending_remote_replies, verified via Routes.
            } else if step.out == "Refused" {
                let reason = match peer {
                    Some(PeerStatus::Stale) => Reason::PeerStale,
                    _ => Reason::PeerOffline,
                };
                assert!(engine
                    .live
                    .record_immediate_failure(IDS[step.i].into(), reason, now));
            } else {
                engine.open(f, step, now);
            }
        }
        "answer" | "cancel" | "verifyTarget" => engine.resolve(step, now, peer),
        "advance" | "disconnect" => {
            assert_eq!(step.out, "Swept");
            engine.sweep(step.w, peer);
        }
        "submit" => assert_eq!(step.out, "Conflict"),
        "recordReturn" => {
            assert_eq!(step.out, "Recorded");
            assert!(engine
                .live
                .record_immediate_failure("q".into(), Reason::Cancelled, now));
            // Defense-in-depth F5 guard: writing a second immediate failure for a known ID is a no-op.
            assert!(!engine
                .live
                .record_immediate_failure("q".into(), Reason::Timeout, now));
        }
        "inspect" => assert_eq!(step.out, "Observed"),
        "wrongPeer" => assert_eq!(step.out, "Forbidden"),
        "heartbeat" | "register" => assert_eq!(step.out, "Revived"),
        "removeRoute" => {
            assert_eq!(step.out, "Removed");
            let failed = engine
                .live
                .fail_pending_asks_for_target(B, Reason::PeerOffline, now);
            assert_eq!(
                failed,
                vec![FailedAskEvent {
                    ask_id: "q".into(),
                    asker: "a".into(),
                    target: B.into(),
                    reason: Reason::PeerOffline,
                }]
            );
        }
        op => panic!("unknown action {op}"),
    }
    engine.check(step.w);
}

// Check the final transition, after comparing both endpoints with Rust. Never
// count a witness solely because its name occurs in the file.
fn witness(name: &str, old: &Value, step: &Step<'_>) -> bool {
    let f = tag(&old["fixture"]);
    let w = step.w;
    let pending = ids(&w["waiters"]);
    let reason = |i| tag(&indexed(&w["asks"], i)["reason"]);
    let ab = |s: &Value| {
        entries(&s["adj"])
            .find(|p| tag(&p[0]) == "AB")
            .map(|e| num(&e[1]))
            .unwrap()
    };
    match name {
        "witnessThreeHop" => {
            f == "Graph" && step.i == 3 && step.out == "Cycle" && pending.contains(&2) && ab(w) > 0
        }
        "witnessSelf" => f == "Self" && step.out == "Cycle",
        "witnessParallelDrop" => ab(old) == 2 && ab(w) == 1,
        "witnessHistory" => {
            !pending.is_disjoint(&ids(&old["waiters"]))
                && (0..4).any(|i| expected(old, i).is_some() && expected(w, i).is_none())
        }
        "witnessStaleRevival" => {
            tag(&old["peer"]) == "Stale" && step.out == "Revived" && reason(0) == "PeerStale"
        }
        "witnessWrongPeer" => step.op == "wrongPeer" && w == old && pending.contains(&0),
        "witnessTimeout" => {
            f == "Timers" && num(&w["now"]) == 30 && reason(0) == "Timeout" && step.out == "Swept"
        }
        "witnessCascade" => {
            step.out == "Swept" && reason(0) == "PeerOffline" && reason(1) == "PeerOffline"
        }
        "witnessLateReply" => {
            step.op == "answer" && step.out == "AlreadyTerminal" && reason(0) == "Timeout"
        }
        "witnessPrune" => f == "Local" && tag(&w["peer"]) == "Pruned" && w["handle"] == false,
        "witnessPinned" => {
            f == "Local"
                && tag(&w["peer"]) == "Pruned"
                && w["handle"] == true
                && w["traffic"] == true
                && reason(0) == "PeerStale"
        }
        "witnessOfflineCleanup" => {
            f == "Local" && tag(&w["peer"]) == "Offline" && w["handle"] == false
        }
        "witnessRetry" => step.op == "retryReturn" && step.out == "Retriable",
        "witnessForwardBusy" => step.op == "returnReply" && step.out == "Busy",
        "witnessForwardedReply" => step.op == "finishReturn" && step.out == "Returned",
        "witnessOffline" => f == "Local" && step.out == "Refused" && reason(0) == "PeerOffline",
        "witnessUnknown" => f == "Missing" && step.out == "Accepted",
        "witnessReturnReserved" => {
            f == "ReturnGap" && step.op == "submit" && step.out == "DuplicateAskId"
        }
        "witnessReturnRecorded" => {
            f == "ReturnGap"
                && step.op == "recordReturn"
                && step.out == "Recorded"
                && reason(0) == "Cancelled"
                && ab(w) == 0
                && pending.is_empty()
        }
        "witnessReuseRejected" => {
            f == "Local"
                && step.op == "reopen"
                && step.out == "DuplicateAskId"
                && matches!(expected(w, 0), Some(Life::Replied { .. }))
        }
        "witnessRemovedRouteFailed" => {
            f == "Remote"
                && step.op == "removeRoute"
                && step.out == "Removed"
                && tag(&w["peer"]) == "Pruned"
                && reason(0) == "PeerOffline"
                && ab(w) == 0
                && pending.is_empty()
        }
        "witnessReverseAllowed" => {
            f == "OfflineGap"
                && step.op == "submit"
                && step.i == 1
                && step.out == "Accepted"
                && reason(0) == "PeerOffline"
                && pending.contains(&1)
        }
        "witnessStaleRefused" => {
            f == "StaleGap"
                && step.op == "submit"
                && step.i == 1
                && step.out == "Accepted"
                && reason(0) == "PeerStale"
                && pending.contains(&1)
        }
        other => panic!("unknown witness {other}"),
    }
}

async fn replay(doc: &Value, actions: &mut BTreeSet<String>, trace: usize) -> usize {
    let states = doc["states"].as_array().unwrap();
    let f = tag(pick(&states[0], "fixture"));
    assert_eq!(tag(&states[0]["s"]["fixture"]), f);
    assert_eq!(states[0]["mbt::actionTaken"], "init");
    assert_eq!(tag(&states[0]["result"]), "Started");
    let mut engine = Engine::default();
    let mut routes = Routes::new(f).await;
    let mut old = &states[0]["s"];
    assert!(states.len() > 1);
    engine.check(old);
    if let Some(r) = &routes {
        r.check(f, old).await;
    }
    for (index, st) in states.iter().enumerate().skip(1) {
        let step = Step::decode(st);
        assert_eq!(tag(&step.w["fixture"]), f);
        if step.op != "advance" {
            assert_eq!(step.w["now"], old["now"], "trace {trace} step {index}");
        }
        actions.insert(step.op.to_string());
        let peer = presence(old, &step);
        if let Some(r) = &mut routes {
            let cursor = r.h.state.event_journal.head_seq();
            r.apply(f, old, &step).await;
            if matches!(f, "Local" | "Remote" | "Missing" | "OfflineGap") {
                r.journal(cursor, old, step.w);
            }
            r.check(f, step.w).await;
        }
        if f != "Inbound" {
            run_engine(&mut engine, f, old, &step, peer);
        }
        if index + 1 == states.len()
            && let Some(name) = doc["#meta"]["witness"].as_str()
        {
            assert!(
                witness(name, old, &step),
                "trace {trace}: did not reach {name}"
            );
        }
        old = step.w;
    }
    // A bounded trace may end during an in-flight forward. Release the real HTTP request.
    if let Some((release, task)) = routes.and_then(|r| r.flight) {
        release.send(StatusCode::OK).unwrap();
        assert_eq!(task.await.unwrap().0, StatusCode::OK);
    }
    states.len() - 1
}

#[tokio::test]
async fn replay_quint() {
    let manifest: Value =
        serde_json::from_str(include_str!("../../../formal/peer-wait-graph/fv.json")).unwrap();
    let cfg = &manifest["traces"];
    let data = include_bytes!("../../../formal/peer-wait-graph/traces.itf.jsonl.gz");
    let mut steps = 0;
    let mut count = 0;
    let mut actions = BTreeSet::new();
    let mut witnesses = BTreeSet::new();
    for line in BufReader::new(GzDecoder::new(&data[..])).lines() {
        let doc: Value = serde_json::from_str(&line.unwrap()).unwrap();
        assert_eq!(doc["#meta"]["check"], cfg["check"]);
        assert_eq!(doc["#meta"]["seed"], cfg["seed"]);
        assert_eq!(doc["#meta"]["source"], manifest["spec"]);
        if let Some(w) = doc["#meta"]["witness"].as_str() {
            assert!(witnesses.insert(w.to_string()));
        } else {
            assert_eq!(doc["#meta"]["index"], count);
        }
        steps += replay(&doc, &mut actions, count).await;
        count += 1;
    }
    assert_eq!(
        witnesses,
        cfg["witnesses"]
            .as_array()
            .unwrap()
            .iter()
            .map(|w| w.as_str().unwrap().to_owned())
            .collect()
    );
    assert_eq!(count, cfg["n"].as_u64().unwrap() as usize + witnesses.len());
    assert!(count >= 150 && steps > 1000);
    assert_eq!(actions.len(), 17, "{actions:?}");
    println!(
        "{count} traces, {steps} steps, {} actions, {} witnesses",
        actions.len(),
        witnesses.len()
    );
}

#[test]
fn deadline_boundaries() {
    assert_eq!(clamp_ask_timeout_ms(None), 30000);
    assert_eq!(clamp_ask_timeout_ms(Some(0)), 1);
    assert_eq!(clamp_ask_timeout_ms(Some(600000)), 600000);
    assert_eq!(clamp_ask_timeout_ms(Some(u64::MAX)), u64::MAX);
    for (ms, duration) in [
        (0, 1),
        (1, 1),
        (1000, 1),
        (1001, 2),
        (300001, 301),
        (600000, 600),
    ] {
        assert_eq!(compute_deadline_secs(47, ms), 47 + duration);
    }
    assert_eq!(compute_deadline_secs(u64::MAX - 1, 600000), u64::MAX);
}
