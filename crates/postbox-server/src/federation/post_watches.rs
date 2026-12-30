//! Which agents wait for their posts now. An agent without a listener of its own opens `GET /api/wait` with
//! `listen=true`. The open request is the proof that it listens. No heartbeat has to say so, and a client that stops
//! is out of the list at once.
use std::collections::HashMap;
use std::sync::Arc;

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
    /// Only the owner of a registered address can listen for it.
    pub(crate) fn open(state: &Arc<AppState>, address: &str, owner: &str) -> Option<Self> {
        let now = now_secs();
        let starts = {
            let mut inner = lock_inner(state).ok()?;
            if inner.peers.get(address)?.owner_principal_id != owner {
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
        self.end = End::TimedOut;
    }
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
