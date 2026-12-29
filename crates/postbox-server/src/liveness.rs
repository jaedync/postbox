//! Closed-state agent ask liveness engine and wait-graph deadlock detector.
//!
//! Every ask lifecycle uses a closed enum ([`AskLifecycle`], [`AskFailureReason`])
//! governed by a single pure transition function ([`transition_ask_lifecycle`]).

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use std::time::Instant;

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::oneshot;

use crate::events::ResponseEventKind;
use crate::federation::{
    PeerStatus, PEER_OFFLINE_AFTER_SECS, PEER_PRUNE_AFTER_SECS, PEER_STALE_AFTER_SECS,
};
use crate::AppState;

/// Default hard server deadline for an agent ask (30 seconds).
pub const DEFAULT_ASK_TIMEOUT_MS: u64 = 30_000;
/// Maximum hard server deadline for an agent ask (5 minutes, never infinite).
pub const MAX_ASK_TIMEOUT_MS: u64 = 300_000;
/// Periodic interval for sweeping dead unreferenced ephemeral handles when no peer expires.
pub const HANDLE_SWEEP_INTERVAL_SECS: u64 = 60;
/// Maximum retained terminal ask records in memory to keep hub usage bounded.
const MAX_TERMINAL_ASK_HISTORY: usize = 4096;

/// Closed failure taxonomy for terminal failed asks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AskFailureReason {
    Timeout,
    PeerOffline,
    PeerStale,
    PeerNotFound,
    CycleDetected { cycle: Vec<String> },
    Cancelled,
}

impl AskFailureReason {
    /// Stable machine-readable reason code emitted in `AskFailed` events and API errors.
    pub fn code(&self) -> &'static str {
        match self {
            AskFailureReason::Timeout => "timeout",
            AskFailureReason::PeerOffline => "peer_offline",
            AskFailureReason::PeerStale => "peer_stale",
            AskFailureReason::PeerNotFound => "peer_not_found",
            AskFailureReason::CycleDetected { .. } => "cycle_detected",
            AskFailureReason::Cancelled => "cancelled",
        }
    }

    /// Cycle node path when this failure was caused by a wait-graph cycle.
    pub fn cycle(&self) -> Option<Vec<String>> {
        match self {
            AskFailureReason::CycleDetected { cycle } => Some(cycle.clone()),
            _ => None,
        }
    }

    /// Concise human-readable description of the failure.
    pub fn describe(&self, ask_id: &str, target: &str) -> String {
        match self {
            AskFailureReason::Timeout => {
                format!("ask `{ask_id}` to `{target}` reached its server deadline")
            }
            AskFailureReason::PeerOffline => {
                format!("target peer `{target}` went offline while ask `{ask_id}` was pending")
            }
            AskFailureReason::PeerStale => {
                format!("target peer `{target}` heartbeat expired (stale) while ask `{ask_id}` was pending")
            }
            AskFailureReason::PeerNotFound => {
                format!("target peer `{target}` was not found for ask `{ask_id}`")
            }
            AskFailureReason::CycleDetected { cycle } => {
                format!("wait cycle detected: {}", cycle.join(" -> "))
            }
            AskFailureReason::Cancelled => {
                format!("ask `{ask_id}` to `{target}` was cancelled")
            }
        }
    }
}

/// Closed lifecycle state for an agent-to-agent `ask`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum AskLifecycle {
    Pending {
        ask_id: String,
        asker: String,
        target: String,
        created_at: u64,
        deadline_at: u64,
    },
    Replied {
        reply: String,
        at: u64,
    },
    Failed {
        reason: AskFailureReason,
        at: u64,
    },
}

/// Closed event set accepted by [`transition_ask_lifecycle`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AskEvent {
    Reply { reply: String, at: u64 },
    Fail { reason: AskFailureReason, at: u64 },
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum AskLifecycleError {
    #[error("ask is already in a terminal state")]
    AlreadyTerminal,
}

/// Single pure transition function for [`AskLifecycle`].
pub fn transition_ask_lifecycle(
    current: AskLifecycle,
    event: AskEvent,
) -> Result<AskLifecycle, AskLifecycleError> {
    match (current, event) {
        (AskLifecycle::Pending { .. }, AskEvent::Reply { reply, at }) => {
            Ok(AskLifecycle::Replied { reply, at })
        }
        (AskLifecycle::Pending { .. }, AskEvent::Fail { reason, at }) => {
            Ok(AskLifecycle::Failed { reason, at })
        }
        (AskLifecycle::Replied { .. } | AskLifecycle::Failed { .. }, _) => {
            Err(AskLifecycleError::AlreadyTerminal)
        }
    }
}

/// Directed wait graph tracking active `asker -> target` edges for all `Pending` asks.
#[derive(Debug, Default, Clone)]
pub struct WaitGraph {
    edges_by_ask: HashMap<String, (String, String)>,
    adj: BTreeMap<String, BTreeMap<String, usize>>,
}

impl WaitGraph {
    pub fn new() -> Self {
        Self::default()
    }

    /// Number of active pending wait edges.
    pub fn len(&self) -> usize {
        self.edges_by_ask.len()
    }

    pub fn is_empty(&self) -> bool {
        self.edges_by_ask.is_empty()
    }

    /// Return true when at least one active wait edge `asker -> target` exists.
    pub fn has_edge(&self, asker: &str, target: &str) -> bool {
        self.adj
            .get(asker)
            .and_then(|targets| targets.get(target))
            .is_some_and(|count| *count > 0)
    }

    /// Return `Some(cycle)` if adding `asker -> target` would introduce a cycle.
    ///
    /// For existing edges `a -> b`, `b -> c`, checking `c -> a` returns
    /// `Some(["c", "a", "b", "c"])`. Checking self-edge `a -> a` returns `Some(["a", "a"])`.
    pub fn detect_cycle(&self, asker: &str, target: &str) -> Option<Vec<String>> {
        let from = asker.trim();
        let to = target.trim();
        if from.is_empty() || to.is_empty() {
            return None;
        }
        if from == to {
            return Some(vec![from.to_string(), to.to_string()]);
        }

        // BFS from `to` searching for `from` over active directed edges.
        let mut queue: VecDeque<String> = VecDeque::new();
        let mut parent: HashMap<String, String> = HashMap::new();
        let mut visited: HashSet<String> = HashSet::new();

        queue.push_back(to.to_string());
        visited.insert(to.to_string());

        while let Some(node) = queue.pop_front() {
            if let Some(neighbors) = self.adj.get(&node) {
                for next in neighbors.keys() {
                    if next == from {
                        // Reconstruct path: [from, to, ..., node, from].
                        let mut forward = vec![from.to_string()];
                        let mut cur = node.clone();
                        let mut mid = vec![cur.clone()];
                        while let Some(prev) = parent.get(&cur) {
                            mid.push(prev.clone());
                            cur = prev.clone();
                        }
                        mid.reverse();
                        forward.extend(mid);
                        forward.push(from.to_string());
                        return Some(forward);
                    }
                    if visited.insert(next.clone()) {
                        parent.insert(next.clone(), node.clone());
                        queue.push_back(next.clone());
                    }
                }
            }
        }
        None
    }

    /// Insert a new wait edge after checking it does not form a cycle.
    pub fn add_edge(
        &mut self,
        ask_id: String,
        asker: String,
        target: String,
    ) -> Result<(), Vec<String>> {
        if let Some(cycle) = self.detect_cycle(&asker, &target) {
            return Err(cycle);
        }
        self.edges_by_ask
            .insert(ask_id, (asker.clone(), target.clone()));
        *self.adj.entry(asker).or_default().entry(target).or_insert(0) += 1;
        Ok(())
    }

    /// Remove the wait edge associated with `ask_id`, if present.
    pub fn remove_edge(&mut self, ask_id: &str) -> bool {
        let Some((asker, target)) = self.edges_by_ask.remove(ask_id) else {
            return false;
        };
        if let Some(targets) = self.adj.get_mut(&asker) {
            if let Some(count) = targets.get_mut(&target) {
                if *count <= 1 {
                    targets.remove(&target);
                } else {
                    *count -= 1;
                }
            }
            if targets.is_empty() {
                self.adj.remove(&asker);
            }
        }
        true
    }
}

/// Terminal outcome delivered to an in-flight ask waiter over its oneshot channel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AskResolution {
    Replied { from: String, text: String },
    Failed(AskFailureReason),
}

/// Details of an ask that transitioned to `Failed` so the server can emit `AskFailed`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FailedAskEvent {
    pub ask_id: String,
    pub asker: String,
    pub target: String,
    pub reason: AskFailureReason,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RegisterAskError {
    DuplicateAskId,
    CycleDetected { cycle: Vec<String> },
}

/// Snapshot of a peer's presence used by [`LivenessEngine::sweep`].
#[derive(Debug, Clone)]
pub struct PeerPresenceSnapshot {
    pub address: String,
    pub name: String,
    pub status: PeerStatus,
}

struct AskRecord {
    lifecycle: AskLifecycle,
    asker: Option<String>,
    target: Option<String>,
    responder: Option<oneshot::Sender<AskResolution>>,
    started_at: Instant,
}

struct LivenessInner {
    asks: HashMap<String, AskRecord>,
    terminal_order: VecDeque<String>,
    wait_graph: WaitGraph,
}

impl LivenessInner {
    fn new() -> Self {
        Self {
            asks: HashMap::new(),
            terminal_order: VecDeque::new(),
            wait_graph: WaitGraph::new(),
        }
    }

    fn record_terminal(&mut self, ask_id: &str) {
        self.terminal_order.push_back(ask_id.to_string());
        while self.terminal_order.len() > MAX_TERMINAL_ASK_HISTORY {
            if let Some(oldest) = self.terminal_order.pop_front()
                && let Some(rec) = self.asks.get(&oldest)
                && !matches!(rec.lifecycle, AskLifecycle::Pending { .. })
            {
                self.asks.remove(&oldest);
            }
        }
    }
}

/// Thread-safe server-side liveness engine attached to [`crate::AppState`].
pub struct LivenessEngine {
    inner: Mutex<LivenessInner>,
}

impl Default for LivenessEngine {
    fn default() -> Self {
        Self::new()
    }
}

/// Clamp ask timeouts to a bounded server-enforced window (`1..=300_000` ms).
pub fn clamp_ask_timeout_ms(raw: Option<u64>) -> u64 {
    raw.unwrap_or(DEFAULT_ASK_TIMEOUT_MS)
        .clamp(1, MAX_ASK_TIMEOUT_MS)
}

/// Compute server-enforced Unix-second deadline from `created_at` and `timeout_ms`.
pub fn compute_deadline_secs(created_at: u64, timeout_ms: u64) -> u64 {
    let clamped = timeout_ms.clamp(1, MAX_ASK_TIMEOUT_MS);
    let secs = clamped.div_ceil(1000).max(1);
    created_at.saturating_add(secs)
}

impl LivenessEngine {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(LivenessInner::new()),
        }
    }

    /// Register a new pending ask after checking duplicate IDs and wait-graph cycles.
    pub fn register_ask(
        &self,
        ask_id: String,
        asker: String,
        target: String,
        created_at: u64,
        timeout_ms: u64,
    ) -> Result<oneshot::Receiver<AskResolution>, RegisterAskError> {
        let mut inner = self.inner.lock().expect("liveness mutex poisoned");
        if inner.asks.contains_key(&ask_id) {
            return Err(RegisterAskError::DuplicateAskId);
        }

        if let Err(cycle) = inner
            .wait_graph
            .add_edge(ask_id.clone(), asker.clone(), target.clone())
        {
            inner.asks.insert(
                ask_id.clone(),
                AskRecord {
                    lifecycle: AskLifecycle::Failed {
                        reason: AskFailureReason::CycleDetected {
                            cycle: cycle.clone(),
                        },
                        at: created_at,
                    },
                    asker: Some(asker),
                    target: Some(target),
                    responder: None,
                    started_at: Instant::now(),
                },
            );
            inner.record_terminal(&ask_id);
            return Err(RegisterAskError::CycleDetected { cycle });
        }

        let deadline_at = compute_deadline_secs(created_at, timeout_ms);
        let (tx, rx) = oneshot::channel();
        inner.asks.insert(
            ask_id.clone(),
            AskRecord {
                asker: Some(asker.clone()),
                target: Some(target.clone()),
                lifecycle: AskLifecycle::Pending {
                    ask_id,
                    asker,
                    target,
                    created_at,
                    deadline_at,
                },
                responder: Some(tx),
                started_at: Instant::now(),
            },
        );
        Ok(rx)
    }

    /// Record a terminal `Replied` outcome for an inbound remote ask whose reply was forwarded.
    /// Returns `false` without mutating state if `ask_id` already exists in `asks`.
    pub(crate) fn record_remote_replied(&self, ask_id: &str, reply: &str, at: u64) -> bool {
        let mut inner = self.inner.lock().expect("liveness mutex poisoned");
        if inner.asks.contains_key(ask_id) {
            return false;
        }
        inner.asks.insert(
            ask_id.to_owned(),
            AskRecord {
                lifecycle: AskLifecycle::Replied {
                    reply: reply.to_owned(),
                    at,
                },
                asker: None,
                target: None,
                responder: None,
                started_at: Instant::now(),
            },
        );
        inner.record_terminal(ask_id);
        true
    }

    /// Mark expired inbound remote asks as terminal `Timeout` so `has_ended` suppresses
    /// stale inbox delivery and prevents accidental ID reuse.
    pub(crate) fn record_remote_expired(&self, expired_ids: &[String], at: u64) {
        if expired_ids.is_empty() {
            return;
        }
        let mut inner = self.inner.lock().expect("liveness mutex poisoned");
        for ask_id in expired_ids {
            if !inner.asks.contains_key(ask_id) {
                inner.asks.insert(
                    ask_id.clone(),
                    AskRecord {
                        lifecycle: AskLifecycle::Failed {
                            reason: AskFailureReason::Timeout,
                            at,
                        },
                        asker: None,
                        target: None,
                        responder: None,
                        started_at: Instant::now(),
                    },
                );
                inner.record_terminal(ask_id);
            }
        }
    }

    fn record_immediate_failure_inner(
        &self,
        ask_id: String,
        asker: Option<String>,
        target: Option<String>,
        reason: AskFailureReason,
        at: u64,
    ) -> bool {
        let mut inner = self.inner.lock().expect("liveness mutex poisoned");
        if inner.asks.contains_key(&ask_id) {
            return false;
        }
        inner.asks.insert(
            ask_id.clone(),
            AskRecord {
                lifecycle: AskLifecycle::Failed { reason, at },
                asker,
                target,
                responder: None,
                started_at: Instant::now(),
            },
        );
        inner.record_terminal(&ask_id);
        true
    }

    /// Record a terminal failure for an ask that was rejected before becoming `Pending`
    /// (e.g., target already offline/stale at submission time or refused inbound remote reply).
    /// Returns `false` without mutating state if `ask_id` already exists in `asks`.
    pub fn record_immediate_failure(
        &self,
        ask_id: String,
        reason: AskFailureReason,
        at: u64,
    ) -> bool {
        self.record_immediate_failure_inner(ask_id, None, None, reason, at)
    }

    /// Record a terminal failure with known `(asker, target)` for an ask rejected before
    /// becoming `Pending`. Returns `false` without mutating state if `ask_id` already exists.
    pub(crate) fn record_immediate_failure_for_peers(
        &self,
        ask_id: String,
        asker: String,
        target: String,
        reason: AskFailureReason,
        at: u64,
    ) -> bool {
        self.record_immediate_failure_inner(ask_id, Some(asker), Some(target), reason, at)
    }

    /// Return `(asker, target)` for a tracked ask (pending or recently terminal), if known.
    pub(crate) fn ask_peers(&self, ask_id: &str) -> Option<(String, String)> {
        let inner = self.inner.lock().expect("liveness mutex poisoned");
        let rec = inner.asks.get(ask_id)?;
        match (&rec.asker, &rec.target) {
            (Some(a), Some(t)) => Some((a.clone(), t.clone())),
            _ => match &rec.lifecycle {
                AskLifecycle::Pending { asker, target, .. } => {
                    Some((asker.clone(), target.clone()))
                }
                _ => None,
            },
        }
    }

    /// Snapshot all known `(ask_id -> (asker, target))` mappings without nested locking.
    pub(crate) fn snapshot_ask_peers(&self) -> HashMap<String, (String, String)> {
        let inner = self.inner.lock().expect("liveness mutex poisoned");
        let mut out = HashMap::new();
        for (ask_id, rec) in &inner.asks {
            if let (Some(a), Some(t)) = (&rec.asker, &rec.target) {
                out.insert(ask_id.clone(), (a.clone(), t.clone()));
            } else if let AskLifecycle::Pending { asker, target, .. } = &rec.lifecycle {
                out.insert(ask_id.clone(), (asker.clone(), target.clone()));
            }
        }
        out
    }

    /// The peer that a pending ask waits for.
    pub(crate) fn pending_target(&self, ask_id: &str) -> Option<String> {
        let inner = self.inner.lock().expect("liveness mutex poisoned");
        match &inner.asks.get(ask_id)?.lifecycle {
            AskLifecycle::Pending { target, .. } => Some(target.clone()),
            _ => None,
        }
    }

    /// True after a known ask got its reply or failed. An unknown ask is not ended.
    pub(crate) fn has_ended(&self, ask_id: &str) -> bool {
        let inner = self.inner.lock().expect("liveness mutex poisoned");
        inner
            .asks
            .get(ask_id)
            .is_some_and(|ask| !matches!(ask.lifecycle, AskLifecycle::Pending { .. }))
    }

    /// Complete a pending ask with a reply, returning elapsed milliseconds when `ask_id` was `Pending`.
    pub fn complete_reply_with_latency(
        &self,
        ask_id: &str,
        from: String,
        text: String,
        at: u64,
    ) -> Option<u64> {
        let mut inner = self.inner.lock().expect("liveness mutex poisoned");
        let rec = inner.asks.get_mut(ask_id)?;
        if !matches!(rec.lifecycle, AskLifecycle::Pending { .. }) {
            return None;
        }
        let latency_ms = rec.started_at.elapsed().as_millis() as u64;
        let current = rec.lifecycle.clone();
        let next = transition_ask_lifecycle(
            current,
            AskEvent::Reply {
                reply: text.clone(),
                at,
            },
        )
        .ok()?;
        rec.lifecycle = next;
        let tx = rec.responder.take();
        inner.wait_graph.remove_edge(ask_id);
        inner.record_terminal(ask_id);
        drop(inner);

        if let Some(sender) = tx {
            let _ = sender.send(AskResolution::Replied { from, text });
        }
        Some(latency_ms)
    }

    /// Claim a watcher-only reply once, without reopening a known ask. This
    /// fallback has no pending waiter or wait-graph edge. A second HTTP or
    /// socket reply must see the terminal record even before publication.
    pub(crate) fn claim_watched_reply(&self, ask_id: &str, reply: &str, at: u64) -> bool {
        let mut inner = self.inner.lock().expect("liveness mutex poisoned");
        if inner.asks.contains_key(ask_id) {
            return false;
        }
        inner.asks.insert(
            ask_id.to_owned(),
            AskRecord {
                lifecycle: AskLifecycle::Replied { reply: reply.to_owned(), at },
                asker: None,
                target: None,
                responder: None,
                started_at: Instant::now(),
            },
        );
        inner.record_terminal(ask_id);
        true
    }

    /// Complete a pending ask with a reply, removing its wait-graph edge and waking the waiter.
    /// Returns `true` if `ask_id` was `Pending` and transitioned to `Replied`.
    pub fn complete_reply(&self, ask_id: &str, from: String, text: String, at: u64) -> bool {
        self.complete_reply_with_latency(ask_id, from, text, at)
            .is_some()
    }

    /// Transition a single pending ask to `Failed(reason)`, removing its edge and waking any waiter.
    /// Returns `Some(FailedAskEvent)` iff the ask was still `Pending` (idempotent).
    pub fn fail_ask(
        &self,
        ask_id: &str,
        reason: AskFailureReason,
        at: u64,
    ) -> Option<FailedAskEvent> {
        let mut inner = self.inner.lock().expect("liveness mutex poisoned");
        let rec = inner.asks.get_mut(ask_id)?;
        let (asker, target) = match &rec.lifecycle {
            AskLifecycle::Pending { asker, target, .. } => (asker.clone(), target.clone()),
            _ => return None,
        };
        let next = transition_ask_lifecycle(
            rec.lifecycle.clone(),
            AskEvent::Fail {
                reason: reason.clone(),
                at,
            },
        )
        .ok()?;
        rec.lifecycle = next;
        let tx = rec.responder.take();
        inner.wait_graph.remove_edge(ask_id);
        inner.record_terminal(ask_id);
        drop(inner);

        if let Some(sender) = tx {
            let _ = sender.send(AskResolution::Failed(reason.clone()));
        }
        Some(FailedAskEvent {
            ask_id: ask_id.to_string(),
            asker,
            target,
            reason,
        })
    }

    /// Fail all `Pending` asks whose canonical target matches `target_address`,
    /// removing their wait-graph edges, recording terminal history, and waking waiters.
    pub fn fail_pending_asks_for_target(
        &self,
        target_address: &str,
        reason: AskFailureReason,
        at: u64,
    ) -> Vec<FailedAskEvent> {
        let target_address = target_address.trim();
        if target_address.is_empty() {
            return Vec::new();
        }
        let mut inner = self.inner.lock().expect("liveness mutex poisoned");
        let to_fail: Vec<(String, String, String)> = inner
            .asks
            .values()
            .filter_map(|rec| {
                let AskLifecycle::Pending {
                    ask_id,
                    asker,
                    target,
                    ..
                } = &rec.lifecycle
                else {
                    return None;
                };
                if target == target_address {
                    Some((ask_id.clone(), asker.clone(), target.clone()))
                } else {
                    None
                }
            })
            .collect();

        let mut waiters: Vec<oneshot::Sender<AskResolution>> = Vec::with_capacity(to_fail.len());
        let mut failed_events: Vec<FailedAskEvent> = Vec::with_capacity(to_fail.len());

        for (ask_id, asker, target) in to_fail {
            if let Some(rec) = inner.asks.get_mut(&ask_id)
                && let Ok(next) = transition_ask_lifecycle(
                    rec.lifecycle.clone(),
                    AskEvent::Fail {
                        reason: reason.clone(),
                        at,
                    },
                )
            {
                rec.lifecycle = next;
                if let Some(tx) = rec.responder.take() {
                    waiters.push(tx);
                }
                inner.wait_graph.remove_edge(&ask_id);
                inner.record_terminal(&ask_id);
                failed_events.push(FailedAskEvent {
                    ask_id,
                    asker,
                    target,
                    reason: reason.clone(),
                });
            }
        }
        drop(inner);

        for tx in waiters {
            let _ = tx.send(AskResolution::Failed(reason.clone()));
        }

        failed_events
    }

    /// Sweep all `Pending` asks against `now` (Unix seconds) and current peer presence.
    ///
    /// 1. If `now >= deadline_at` -> fails with [`AskFailureReason::Timeout`].
    /// 2. If target peer is [`PeerStatus::Offline`] or [`PeerStatus::Stale`] -> fails immediately.
    pub fn sweep(&self, now: u64, peers: &[PeerPresenceSnapshot]) -> Vec<FailedAskEvent> {
        let mut inner = self.inner.lock().expect("liveness mutex poisoned");
        let to_fail: Vec<(String, String, String, AskFailureReason)> = inner
            .asks
            .values()
            .filter_map(|rec| {
                let AskLifecycle::Pending {
                    ask_id,
                    asker,
                    target,
                    deadline_at,
                    ..
                } = &rec.lifecycle
                else {
                    return None;
                };
                if now >= *deadline_at {
                    return Some((
                        ask_id.clone(),
                        asker.clone(),
                        target.clone(),
                        AskFailureReason::Timeout,
                    ));
                }
                match resolve_peer_status(target, peers) {
                    Some(PeerStatus::Offline) => Some((
                        ask_id.clone(),
                        asker.clone(),
                        target.clone(),
                        AskFailureReason::PeerOffline,
                    )),
                    Some(PeerStatus::Stale) => Some((
                        ask_id.clone(),
                        asker.clone(),
                        target.clone(),
                        AskFailureReason::PeerStale,
                    )),
                    Some(PeerStatus::Online) | None => None,
                }
            })
            .collect();

        let mut waiters: Vec<(oneshot::Sender<AskResolution>, AskFailureReason)> = Vec::new();
        let mut failed_events: Vec<FailedAskEvent> = Vec::with_capacity(to_fail.len());

        for (ask_id, asker, target, reason) in to_fail {
            if let Some(rec) = inner.asks.get_mut(&ask_id)
                && let Ok(next) = transition_ask_lifecycle(
                    rec.lifecycle.clone(),
                    AskEvent::Fail {
                        reason: reason.clone(),
                        at: now,
                    },
                )
            {
                rec.lifecycle = next;
                if let Some(tx) = rec.responder.take() {
                    waiters.push((tx, reason.clone()));
                }
                inner.wait_graph.remove_edge(&ask_id);
                inner.record_terminal(&ask_id);
                failed_events.push(FailedAskEvent {
                    ask_id,
                    asker,
                    target,
                    reason,
                });
            }
        }
        drop(inner);

        for (tx, reason) in waiters {
            let _ = tx.send(AskResolution::Failed(reason));
        }

        failed_events
    }

    /// Inspect the current lifecycle state of an ask (for diagnostics and tests).
    pub fn get_lifecycle(&self, ask_id: &str) -> Option<AskLifecycle> {
        self.inner
            .lock()
            .ok()
            .and_then(|inner| inner.asks.get(ask_id).map(|r| r.lifecycle.clone()))
    }

    /// Current number of active directed edges in the wait graph.
    pub fn active_wait_edges(&self) -> usize {
        self.inner
            .lock()
            .map(|inner| inner.wait_graph.len())
            .unwrap_or(0)
    }

    #[cfg(test)]
    pub(crate) fn lock_for_test(&self) -> LivenessTestGuard<'_> {
        LivenessTestGuard(self.inner.lock().expect("liveness mutex poisoned"))
    }
}

#[cfg(test)]
pub(crate) struct LivenessTestGuard<'a>(#[allow(dead_code)] std::sync::MutexGuard<'a, LivenessInner>);

/// Resolve the effective presence status of `target` across all matching peer snapshots.
/// If any matching record is `Online`, returns `Some(Online)`; else prefers `Offline` over `Stale`.
pub fn resolve_peer_status(target: &str, peers: &[PeerPresenceSnapshot]) -> Option<PeerStatus> {
    let t = target.trim();
    if t.is_empty() {
        return None;
    }
    let mut best: Option<PeerStatus> = None;
    for p in peers {
        let matched = p.address == t
            || p.name == t
            || crate::federation::principal_matches_peer(t, &p.address);
        if !matched {
            continue;
        }
        match (best, p.status) {
            (_, PeerStatus::Online) => return Some(PeerStatus::Online),
            (None, s) => best = Some(s),
            (Some(PeerStatus::Stale), PeerStatus::Offline) => best = Some(PeerStatus::Offline),
            _ => {}
        }
    }
    best
}

impl AppState {
    /// Claim a watcher-only reply (including within a `/api/wait` reconnect grace window)
    /// while consulting SQLite `peer_traffic` so evicted terminal asks can never reopen.
    pub(crate) fn try_claim_watched_reply(&self, ask_id: &str, reply: &str, at: u64) -> bool {
        if !self.event_journal.has_ask_watcher_or_grace(ask_id) {
            return false;
        }
        let is_terminal = match self.store.lock() {
            Ok(store) => match store.is_ask_terminal(ask_id) {
                Ok(t) => t,
                Err(_) => return false,
            },
            Err(_) => return false,
        };
        if is_terminal {
            self.event_journal.clear_ask_watcher_grace(ask_id);
            return false;
        }
        if self.liveness.claim_watched_reply(ask_id, reply, at) {
            self.event_journal.clear_ask_watcher_grace(ask_id);
            true
        } else {
            false
        }
    }

    /// Snapshot peer presence from the unified peer registry, ticking heartbeat TTLs against `now`.
    pub async fn snapshot_peer_presence(&self, now: u64) -> Vec<PeerPresenceSnapshot> {
        let (snapshots, listener_expired, expired_remote_asks) = self
            .federation
            .tick_and_snapshot_peers(now, PEER_STALE_AFTER_SECS, PEER_OFFLINE_AFTER_SECS);
        self.liveness
            .record_remote_expired(&expired_remote_asks, now);
        crate::federation::history::sweep(self, now);
        if listener_expired {
            self.broadcast_peer_updated(now);
        }
        snapshots
    }

    /// Check whether a target peer is already `Offline` or `Stale` at `now`.
    pub async fn check_target_liveness(
        &self,
        target: &str,
        now: u64,
    ) -> Option<AskFailureReason> {
        let peers = self.snapshot_peer_presence(now).await;
        match resolve_peer_status(target, &peers) {
            Some(PeerStatus::Offline) => Some(AskFailureReason::PeerOffline),
            Some(PeerStatus::Stale) => Some(AskFailureReason::PeerStale),
            _ => None,
        }
    }

    /// Publish an [`ResponseEventKind::AskFailed`] event into the monotonic event journal,
    /// persist the failure in `peer_traffic`, and broadcast a live `peer_activity` event.
    pub fn publish_ask_failed(
        &self,
        ask_id: String,
        asker: String,
        target: String,
        reason: &AskFailureReason,
        at: u64,
    ) {
        let reason_code = reason.code().to_string();
        let asker_handle = self.resolve_peer_handle(&asker, "agent", at);
        let target_handle = self.resolve_peer_handle(&target, "agent", at);
        if let Ok(mut store) = self.store.lock() {
            let _ = store.fail_ask_activity_with_fallback(
                &ask_id,
                &reason_code,
                at,
                Some((&asker, &asker_handle, &target, &target_handle)),
            );
        }
        self.event_journal.publish(
            ResponseEventKind::AskFailed {
                ask_id,
                asker,
                target,
                reason: reason_code,
                cycle: reason.cycle(),
            },
            at,
        );
        self.broadcast_peer_activity(None, at);
    }

    /// Prune expired offline peers and sweep stale unreferenced ephemeral agent handles.
    /// Runs on every eviction or once per [`HANDLE_SWEEP_INTERVAL_SECS`] without nesting locks.
    pub async fn sweep_ephemeral_handles(&self, now: u64) -> usize {
        let (expired_fed, active_principals) = self
            .federation
            .prune_expired_peers_and_snapshot_active(now);
        let expired_any = !expired_fed.is_empty();
        let last_sweep = self.last_handle_sweep_at.load(Ordering::Relaxed);
        let interval_due = now.saturating_sub(last_sweep) >= HANDLE_SWEEP_INTERVAL_SECS;
        if !expired_any && !interval_due {
            return 0;
        }

        self.last_handle_sweep_at.fetch_max(now, Ordering::Relaxed);

        let store_mutex = std::sync::Arc::clone(&self.store);
        match tokio::task::spawn_blocking(move || {
            let Ok(store) = store_mutex.lock() else {
                return Ok(0);
            };
            store.prune_unreferenced_ephemeral_handles(
                &active_principals,
                PEER_PRUNE_AFTER_SECS,
                now,
            )
        })
        .await
        {
            Ok(Ok(pruned)) => {
                if pruned > 0 {
                    tracing::info!(
                        pruned,
                        "periodic sweep pruned unreferenced ephemeral agent handles"
                    );
                }
                pruned
            }
            Ok(Err(e)) => {
                tracing::warn!("periodic ephemeral handle prune failed: {e}");
                0
            }
            Err(e) => {
                tracing::warn!("periodic ephemeral handle prune task failed: {e}");
                0
            }
        }
    }

    /// Sweep all pending asks for hard deadline expiry and offline/stale targets,
    /// then prune expired offline peers and unreferenced ephemeral handles.
    /// Callable from the 1-second background loop, from `/api/peers/disconnect`, and in tests.
    pub async fn sweep_liveness(&self, now: u64) -> Vec<FailedAskEvent> {
        let peers = self.snapshot_peer_presence(now).await;
        let failed = self.liveness.sweep(now, &peers);
        for ev in &failed {
            self.publish_ask_failed(
                ev.ask_id.clone(),
                ev.asker.clone(),
                ev.target.clone(),
                &ev.reason,
                now,
            );
        }
        let _ = self.sweep_ephemeral_handles(now).await;
        self.follow_stored_password().await;
        failed
    }
}
