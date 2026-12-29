//! Compare the public router, journal, wait graph and SQLite after each operation.
use super::{LOCAL, Life, REMOTE, Reason, Replay, Step, SubscriptionTarget, num, tag};
use futures::FutureExt;
use postbox_store::{ActivityFilter, ActivityKind, ActivityStatus};
use serde_json::{Value, json};

impl Replay {
    async fn directory(&self, st: &Step<'_>) {
        let link = tag(&st.s["link"]);
        let local = st.fixture() == "Local";
        let (status, peers) = self.hub.call("GET", "/api/peers", Value::Null).await;
        same!(status, 200);
        let peers = peers.as_array().unwrap();
        same!(peers.len(), usize::from(local || link != "Down"));
        let route = self
            .hub
            .state
            .store
            .lock()
            .unwrap()
            .get_remote_route(REMOTE)
            .unwrap();
        let endpoint = (!local && link != "Down").then(|| self.net.endpoint(link));
        same!(route.as_ref().map(|r| r.endpoint.as_str()), endpoint);
        if let Some(p) = peers.first() {
            same!(p["address"], REMOTE);
            same!(
                p["status"],
                if link == "Down" { "offline" } else { "online" }
            );
            same!(p["endpoint"].as_str(), endpoint);
            same!(
                p["transport"],
                if local { "local_unix" } else { "remote_http" }
            );
            same!(p["cwd"], if link == "Down" { "First" } else { link });
        }
    }

    fn lifecycle(&self, st: &Step<'_>) {
        let engine = &self.hub.state.liveness;
        let actual = match engine.get_lifecycle("q") {
            None => "Fresh",
            Some(Life::Pending {
                ask_id,
                asker,
                target,
                created_at,
                deadline_at,
            }) => {
                same!(ask_id, "q");
                same!(asker, LOCAL);
                same!(target, REMOTE);
                same!(
                    deadline_at - created_at,
                    if st.outbound() { 3 } else { 300 }
                );
                "Waiting"
            }
            Some(Life::Replied { reply, .. }) => {
                same!(reply, "answer");
                "Replied"
            }
            Some(Life::Failed { reason, .. }) => match reason {
                Reason::Timeout => "Timeout",
                Reason::Cancelled => "Cancelled",
                Reason::PeerOffline => "Offline",
                r => panic!("MISMATCH: unexpected reason {r:?}"),
            },
        };
        same!(actual, tag(&st.s["life"]));
        same!(engine.active_wait_edges(), usize::from(st.waiting()));
        let reverse = engine.get_lifecycle("r");
        same!(reverse.is_some(), st.s["reverse"]);
        if let Some(r) = reverse {
            assert!(
                matches!(
                    r,
                    Life::Failed {
                        reason: Reason::CycleDetected { .. },
                        ..
                    }
                ),
                "MISMATCH: reverse ask"
            );
        }
    }

    fn journal(&self, st: &Step<'_>) {
        let head = num(&st.s["head"]);
        let journal = &self.hub.state.event_journal;
        same!(journal.head_seq(), head);
        same!(
            self.hub
                .state
                .store
                .lock()
                .unwrap()
                .get_event_seq()
                .unwrap(),
            head
        );
        let dest = self
            .remote
            .as_ref()
            .map_or(0, |r| r.state.event_journal.head_seq());
        same!(dest, num(&st.s["remoteHead"]));
        let mut sub = journal.subscribe(SubscriptionTarget::All, Some(self.cursor));
        for i in self.cursor + 1..=head {
            let ev = sub
                .next_event()
                .now_or_never()
                .flatten()
                .expect("MISMATCH: missing event");
            same!(ev.seq, i);
            if i == 1 || (i == 2 && st.fixture() == "Local" && self.cursor != 0) {
                same!(ev.event.kind_name(), "peer_message");
            } else {
                let body = serde_json::to_value(ev.event).unwrap();
                match body["ask_id"].as_str() {
                    Some("r") => same!(body["reason"], "cycle_detected"),
                    Some("q") => match tag(&st.s["life"]) {
                        "Replied" => {
                            same!(body["kind"], "ask_replied");
                            same!(body["reply"], "answer");
                            same!(body["from"], REMOTE);
                        }
                        "Cancelled" => same!(body["reason"], "cancelled"),
                        "Timeout" => same!(body["reason"], "timeout"),
                        "Offline" => same!(body["reason"], "peer_offline"),
                        l => panic!("MISMATCH: terminal event for {l}"),
                    },
                    _ => panic!("MISMATCH: uncorrelated event"),
                }
            }
        }
        assert!(
            sub.next_event().now_or_never().is_none(),
            "MISMATCH: extra event"
        );
    }

    fn traffic(&self, st: &Step<'_>) {
        let db = self.hub.state.store.lock().unwrap();
        let rows = db.query_activity(ActivityFilter::default()).unwrap().items;
        let count = |kind| {
            rows.iter()
                .filter(|r| r.kind == kind && r.correlation_id.as_deref() == Some("q"))
                .count()
        };
        same!(count(ActivityKind::Send) as u64, num(&st.s["sent"]));
        let life = tag(&st.s["life"]);
        let failed = matches!(life, "Offline" | "Timeout" | "Cancelled");
        same!(
            count(ActivityKind::AskFailed),
            usize::from(!st.inbound() && failed)
        );
        same!(count(ActivityKind::Reply), usize::from(life == "Replied"));
        same!(
            count(ActivityKind::Ask),
            usize::from(
                (st.outbound() && self.attempts != 0)
                    || (st.fixture() == "Local" && self.cursor != 0)
            )
        );
        for r in rows
            .iter()
            .filter(|r| r.correlation_id.as_deref() == Some("q"))
        {
            if matches!(r.kind, ActivityKind::Send | ActivityKind::Ask) {
                same!(r.from_peer, LOCAL);
                same!(r.to_peer.as_deref(), Some(REMOTE));
                same!(r.body, "question");
                let expected = match (r.kind, life) {
                    (ActivityKind::Send, _) => ActivityStatus::Sent,
                    (_, "Replied") => ActivityStatus::Replied,
                    (_, "Waiting") => ActivityStatus::Pending,
                    _ => ActivityStatus::Failed,
                };
                same!(r.status, expected);
            } else if r.kind == ActivityKind::Reply {
                same!(r.body, "answer");
                same!(r.status, ActivityStatus::Replied);
                same!(r.from_peer, if st.inbound() { LOCAL } else { REMOTE });
            }
        }
    }

    pub(super) async fn check(&mut self, st: &Step<'_>) {
        self.directory(st).await;
        self.lifecycle(st);
        self.journal(st);
        self.traffic(st);
        same!(self.cursor, num(&st.s["cursor"]));
        same!(self.age, num(&st.s["age"]));
        same!(self.reloaded, st.s["restarted"]);
        same!(self.queue_id.is_some(), st.s["queued"]);
        same!(self.attempts, num(&st.s["attempts"]));
        let actual = self.transfer.observation();
        same!(actual, (tag(&st.s["job"]), tag(&st.s["wire"])));
        // Use the public duplicate check to observe the private return reservation.
        if st.inbound() {
            let route = tag(&st.s["route"]);
            let msg =
                json!({"from":LOCAL,"to":"other","text":"probe","correlation_id":"q","wait":false});
            let (status, body) = self.hub.post("/api/peers/ask", msg).await;
            same!(status, 409);
            same!(body["code"], "duplicate_ask_id");
            same!(route == "InFlight", actual.0 == "Posting");
            same!(
                route == "Absent",
                self.hub.state.liveness.get_lifecycle("q").is_some()
            );
            if route != "Pending" {
                let res = self.net.complete(self.dispatch(st)).await;
                same!(res.0, if route == "InFlight" { 409 } else { 404 });
            }
        }
    }
}
