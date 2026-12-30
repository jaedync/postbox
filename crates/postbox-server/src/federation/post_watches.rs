//! Which agents wait for their posts now. An agent without a listener of its own opens `GET /api/wait` with
//! `listen=true`. The open request is the proof that it listens. No heartbeat has to say so, and a client that stops
//! is out of the list at once.
use std::collections::HashMap;
use std::sync::Arc;

use super::history::{self, Observation};
use super::peers::PEER_OFFLINE_AFTER_SECS;
use super::types::{PeerEvent, PeerStatus, transition_peer_status};
use super::validation::lock_inner;
use crate::{AppState, now_secs};

/// The time that a client has to open its next request after one ends without an event.
const NEXT_REQUEST_SECS: u64 = 10;

/// One agent that waits. No entry means that it does not listen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Watch {
    /// So many requests are open.
    Open(u32),
    /// The last request timed out. The agent listens until this time.
    Between(u64),
}

/// How a request ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum End {
    /// Without an event. The client asks again.
    TimedOut,
    /// With an event, an error or a closed connection.
    Stopped,
}

/// The agents that wait, by address and owner of the address.
#[derive(Default)]
pub(super) struct PostWatches(HashMap<(String, String), Watch>);

impl PostWatches {
    pub(super) fn listens(&self, address: &str, owner: &str, now: u64) -> bool {
        match self.0.get(&(address.to_string(), owner.to_string())) {
            Some(Watch::Open(_)) => true,
            Some(Watch::Between(until)) => now < *until,
            None => false,
        }
    }

    /// Return whether the agent starts to listen with this request.
    pub(super) fn open(&mut self, address: &str, owner: &str, now: u64) -> bool {
        let starts = !self.listens(address, owner, now);
        let watch = self
            .0
            .entry((address.to_string(), owner.to_string()))
            .or_insert(Watch::Between(0));
        *watch = match *watch {
            Watch::Open(count) => Watch::Open(count.saturating_add(1)),
            Watch::Between(_) => Watch::Open(1),
        };
        starts
    }

    /// Return whether the agent stops listening now.
    pub(super) fn close(&mut self, address: &str, owner: &str, end: End, now: u64) -> bool {
        let key = (address.to_string(), owner.to_string());
        let next = match (self.0.get(&key), end) {
            (Some(Watch::Open(count)), _) if *count > 1 => Watch::Open(count - 1),
            (Some(Watch::Open(_)), End::TimedOut) => Watch::Between(now + NEXT_REQUEST_SECS),
            (Some(Watch::Open(_)), End::Stopped) => return self.0.remove(&key).is_some(),
            (Some(Watch::Between(_)) | None, _) => return false,
        };
        self.0.insert(key, next);
        false
    }

    /// Remove the agents that did not come back. Return whether there was one.
    pub(super) fn sweep(&mut self, now: u64) -> bool {
        let before = self.0.len();
        self.0.retain(|_, watch| match watch {
            Watch::Open(_) => true,
            Watch::Between(until) => now < *until,
        });
        self.0.len() != before
    }
}

/// One open request of an agent that waits for its posts.
pub(crate) struct PostWatch {
    state: Arc<AppState>,
    address: String,
    owner: String,
    end: End,
}

impl PostWatch {
    /// Only the owner of an address can listen for it. After a start of the hub, the request can come before the address
    /// registers again. It counts then for the owner of the request, and for no other owner.
    pub(crate) fn open(state: &Arc<AppState>, address: &str, owner: &str) -> Option<Self> {
        let now = now_secs();
        keep_online(state, address, owner, now);
        let starts = {
            let mut inner = lock_inner(state).ok()?;
            if inner.peers.get(address).is_some_and(|peer| peer.owner_principal_id != owner) {
                return None;
            }
            inner.post_watches.open(address, owner, now)
        };
        if starts {
            state.broadcast_peer_updated(now);
        }
        Some(Self {
            state: Arc::clone(state),
            address: address.to_string(),
            owner: owner.to_string(),
            end: End::Stopped,
        })
    }

    pub(crate) fn time_out(mut self) {
        keep_online(&self.state, &self.address, &self.owner, now_secs());
        self.end = End::TimedOut;
    }
}

/// A client that only waits sends no heartbeat, and its requests are as good as one. An agent that is offline stays so
/// until it registers again: another agent can have its handle by then.
fn keep_online(state: &AppState, address: &str, owner: &str, now: u64) {
    // Lock in canonical `history -> inner` order.
    let (Ok(mut history), Ok(mut inner)) = (history::lock(state), lock_inner(state)) else {
        return tracing::warn!("an open request did not keep its agent online: lock poisoned");
    };
    let Some(peer) = inner.peers.get_mut(address).filter(|peer| peer.owner_principal_id == owner) else {
        return;
    };
    let quiet = now.saturating_sub(peer.last_seen_at);
    if peer.status == PeerStatus::Offline || quiet >= PEER_OFFLINE_AFTER_SECS {
        return;
    }
    peer.last_seen_at = now;
    peer.status = transition_peer_status(peer.status, PeerEvent::Heartbeat { now }, now);
    let targets = history::targets(&inner, &[address.to_string()]);
    drop(inner);
    history.observe(state, &targets, Observation::Heartbeat, now);
}

impl Drop for PostWatch {
    fn drop(&mut self) {
        let now = now_secs();
        let stops = lock_inner(&self.state).is_ok_and(|mut inner| {
            inner.post_watches.close(&self.address, &self.owner, self.end, now)
        });
        if stops {
            self.state.broadcast_peer_updated(now);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::{Rng, SeedableRng, rngs::StdRng};

    const ME: (&str, &str) = ("mira@one", "agents");

    #[test]
    fn an_agent_listens_while_it_waits_and_for_a_moment_between_two_requests() {
        let mut watches = PostWatches::default();
        let listens = |w: &PostWatches, now| w.listens(ME.0, ME.1, now);
        assert!(!listens(&watches, 0));
        assert!(watches.open(ME.0, ME.1, 100));
        assert!(listens(&watches, 100_000), "an open request has no end of its own");
        assert!(!watches.listens(ME.0, "another owner", 100));
        assert!(!watches.close(ME.0, ME.1, End::TimedOut, 125));
        assert!(listens(&watches, 134) && !listens(&watches, 135));
        assert!(!watches.open(ME.0, ME.1, 126), "it listened all the time");
        assert!(watches.close(ME.0, ME.1, End::Stopped, 130));
        assert!(!listens(&watches, 130), "a client that got its post has gone");
    }

    #[test]
    fn a_sweep_removes_only_an_agent_that_did_not_come_back() {
        let mut watches = PostWatches::default();
        watches.open("open@one", ME.1, 100);
        watches.open(ME.0, ME.1, 100);
        watches.close(ME.0, ME.1, End::TimedOut, 100);
        assert!(!watches.sweep(109));
        assert!(watches.sweep(110));
        assert!(!watches.sweep(110));
        assert!(watches.listens("open@one", ME.1, 110));
        assert!(watches.open(ME.0, ME.1, 111), "it starts again");
    }

    /// A hub with the agent `ME`, which registered now.
    async fn registered() -> Arc<AppState> {
        use axum::{Json, http::HeaderMap};

        let mut store = postbox_store::Store::open_in_memory(Default::default()).unwrap();
        let (_, token) = store.issue_scoped_token("agent", ME.1, "one", 1).unwrap();
        let state = AppState::new(store);
        let mut headers = HeaderMap::new();
        headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
        let me = serde_json::from_value(serde_json::json!({ "peer": ME.0 })).unwrap();
        let me = super::super::peers::register_peer(axum::extract::State(state.clone()), super::super::CachedAuth(None), headers, Json(me));
        assert!(me.await.is_ok());
        state
    }

    /// The program of the agent sends no heartbeat, for example because only `postbox watch` runs.
    #[tokio::test]
    async fn an_agent_that_only_waits_stays_online_until_it_is_offline_one_time() {
        use crate::federation::{ForumSender, peers::PEER_STALE_AFTER_SECS, require_forum_listener};

        let state = registered().await;
        // Time that passes since the agent was seen.
        let passes = |secs: u64| {
            let mut inner = state.federation.inner.lock().unwrap();
            inner.peers.get_mut(ME.0).unwrap().last_seen_at -= secs;
        };
        let listens = || require_forum_listener(&state, ME.0, ForumSender::Agent, now_secs()).is_ok();
        for _ in 0..5 {
            let request = PostWatch::open(&state, ME.0, ME.1).unwrap();
            passes(PEER_STALE_AFTER_SECS + 30);
            assert!(listens(), "a long request is open");
            request.time_out();
            assert!(listens());
            passes(9);
        }
        passes(PEER_OFFLINE_AFTER_SECS);
        assert!(!listens());
        let _request = PostWatch::open(&state, ME.0, ME.1).unwrap();
        assert!(!listens(), "it has to register again");
    }

    /// The hub allows one request of 300 seconds. An agent without a heartbeat is offline after 180.
    #[tokio::test]
    async fn an_agent_with_one_long_request_is_not_offline() {
        use crate::federation::{ForumSender, peers::{PEER_OFFLINE_AFTER_SECS, PEER_STALE_AFTER_SECS}, require_forum_listener};

        let state = registered().await;
        let listens = || require_forum_listener(&state, ME.0, ForumSender::Agent, now_secs()).is_ok();
        let request = PostWatch::open(&state, ME.0, ME.1).unwrap();
        assert!(listens());
        // The hub looks at its agents some times each minute.
        for _ in 0..4 {
            state.federation.inner.lock().unwrap().peers.get_mut(ME.0).unwrap().last_seen_at -= PEER_STALE_AFTER_SECS + 1;
            state.federation.tick_and_snapshot_peers(now_secs(), PEER_STALE_AFTER_SECS, PEER_OFFLINE_AFTER_SECS);
        }
        state.federation.inner.lock().unwrap().peers.get_mut(ME.0).unwrap().last_seen_at -= PEER_STALE_AFTER_SECS - 1;
        let while_open = listens();
        request.time_out();
        let _next = PostWatch::open(&state, ME.0, ME.1).unwrap();
        assert_eq!((while_open, listens()), (true, true), "(while the request is open, with the next request)");
    }

    #[tokio::test]
    async fn the_history_of_an_agent_ends_after_its_last_request_and_not_before() {
        let state = registered().await;
        let request = PostWatch::open(&state, ME.0, ME.1).unwrap();
        let history = || {
            let row = state.store.lock().unwrap().session_history(postbox_store::session_history::SessionLookup::Peer(ME.0));
            row.unwrap().unwrap()
        };
        let now = now_secs();
        for passed in [70, 140, 210, 280] {
            state.snapshot_peer_presence(now + passed).await;
        }
        assert!(history().active(), "{:?}", history().events);
        drop(request);
        state.snapshot_peer_presence(now + 280 + PEER_OFFLINE_AFTER_SECS).await;
        assert!(!history().active(), "{:?}", history().events);
    }

    /// Requests that overlap and end in any order, against a plain list of them.
    #[test]
    fn any_order_of_requests_agrees_with_the_list_of_open_ones() {
        for seed in 0..300 {
            let mut rng = StdRng::seed_from_u64(seed);
            let mut watches = PostWatches::default();
            let (mut open, mut until, mut now) = (0, 0, 1000);
            for step in 0..80 {
                now += rng.random_range(0..8);
                let before = open > 0 || now < until;
                let changed = match rng.random_range(0..4) {
                    0 | 1 if open < 4 => {
                        open += 1;
                        watches.open(ME.0, ME.1, now)
                    }
                    2 if open > 0 => {
                        open -= 1;
                        until = if open == 0 { now + NEXT_REQUEST_SECS } else { until };
                        watches.close(ME.0, ME.1, End::TimedOut, now)
                    }
                    3 if open > 0 => {
                        open -= 1;
                        until = 0;
                        watches.close(ME.0, ME.1, End::Stopped, now)
                    }
                    _ => watches.sweep(now) && false,
                };
                let after = open > 0 || now < until;
                assert_eq!(watches.listens(ME.0, ME.1, now), after, "seed {seed} step {step}");
                assert_eq!(changed, before != after, "seed {seed} step {step}: tell the browsers of each change");
            }
        }
    }
}
