//! Session observations are separate from presence, routing and the event journal.
//! Serialize the final directory changes and their history in the same order:
//! tracker -> directory, release directory, tracker -> store. Never await a lock here.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, MutexGuard};

use axum::Json;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use postbox_store::session_history::{
    Fact, MAX_EVENTS, SessionEvent, SessionHistory, SessionLookup,
};
use postbox_store::{Store, StoreError};
use serde::Deserialize;

use super::peers::{PEER_OFFLINE_AFTER_SECS, PEER_STALE_AFTER_SECS};
use super::state::MAX_TOTAL_PEERS;
use super::types::PeerStatus;
use super::validation::{lock_inner, parse_peer_identity, require_relay_principal, validate_identifier};
use crate::{AppState, map_store_err};

#[cfg(test)]
mod tests;

const CHECKPOINT_SECS: u64 = 60;

#[derive(Clone, Copy, Debug)]
pub(super) enum Observation {
    Register,
    Heartbeat,
    Disconnect,
    Tick,
    Restart,
}

/// The latest fact is the phase. Return true only when there is a new fact to save.
/// A late sweep must not skip the first threshold, even if the registry already pruned
/// the peer. A restart does not establish when a peer stopped sending heartbeats.
fn transition(row: &mut SessionHistory, observation: Observation, now: u64) -> bool {
    if matches!(observation, Observation::Restart) && !row.active() {
        return false;
    }
    let mut phase = row.events.front().map(|event| event.kind);
    let mut changed = false;
    let mut push = |kind, at| {
        row.events.push_front(SessionEvent { kind, at });
        row.events.truncate(MAX_EVENTS);
        changed = true;
    };
    if !matches!(observation, Observation::Restart)
        && let Some(at) = row.last_seen_at
    {
        let age = now.saturating_sub(at);
        if matches!(
            phase,
            Some(Fact::Registered | Fact::Returned | Fact::Heartbeat)
        ) && age >= PEER_STALE_AFTER_SECS
        {
            push(Fact::HeartbeatOverdue, at + PEER_STALE_AFTER_SECS);
            phase = Some(Fact::HeartbeatOverdue);
        }
        if phase == Some(Fact::HeartbeatOverdue) && age >= PEER_OFFLINE_AFTER_SECS {
            push(Fact::HeartbeatExpired, at + PEER_OFFLINE_AFTER_SECS);
            phase = Some(Fact::HeartbeatExpired);
        }
    }
    match observation {
        Observation::Register | Observation::Heartbeat => {
            row.last_seen_at = Some(now);
            match phase {
                None if matches!(observation, Observation::Register) => push(Fact::Registered, now),
                None => push(Fact::Heartbeat, now),
                Some(
                    Fact::HeartbeatOverdue
                    | Fact::HeartbeatExpired
                    | Fact::Disconnected
                    | Fact::HubRestarted,
                ) => push(Fact::Returned, now),
                Some(Fact::Registered | Fact::Heartbeat | Fact::Returned) => {}
            }
        }
        Observation::Disconnect if phase != Some(Fact::Disconnected) => {
            push(Fact::Disconnected, now)
        }
        Observation::Restart => push(Fact::HubRestarted, now),
        Observation::Disconnect | Observation::Tick => {}
    }
    changed
}

enum Checkpoint {
    Pending,
    Saved(u64),
}

struct OpenSession {
    history: SessionHistory,
    checkpoint: Checkpoint,
}

#[derive(Default)]
pub(super) struct Tracker {
    open: HashMap<String, OpenSession>,
}

type ApiError = (StatusCode, String);

pub(super) fn lock(state: &AppState) -> Result<MutexGuard<'_, Tracker>, ApiError> {
    state.federation.sessions.lock().map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "session lock poisoned".into(),
        )
    })
}

fn store(state: &AppState) -> Result<MutexGuard<'_, Store>, ApiError> {
    state.store.lock().map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "store lock poisoned".into(),
        )
    })
}

pub(super) fn targets(
    inner: &super::state::FederationInner,
    addresses: &[String],
) -> Vec<(String, String)> {
    addresses
        .iter()
        .map(|address| (address.clone(), inner.peers[address].handle.clone()))
        .collect()
}

/// A display name can also change on a forum post. Do not treat it as a heartbeat.
pub(crate) fn sync_handle(
    state: &AppState,
    peer: &str,
    owner: &str,
    handle: &str,
    at: u64,
) -> bool {
    let tracker = lock(state);
    if !state
        .federation
        .update_peer_handle_if_registered(peer, owner, handle)
    {
        return false;
    }
    match tracker {
        Ok(mut tracker) => tracker.observe(
            state,
            &[(peer.trim().to_owned(), handle.to_owned())],
            Observation::Tick,
            at,
        ),
        Err((_, error)) => tracing::warn!(%error, "session handle update failed"),
    }
    true
}

impl Tracker {
    /// A normal heartbeat changes one timestamp in memory. No SQLite reads or writes.
    pub(super) fn observe(
        &mut self,
        state: &AppState,
        targets: &[(String, String)],
        observation: Observation,
        now: u64,
    ) {
        if let Err((_, error)) = self.update(state, targets, observation, now) {
            // A diagnostics failure must never suppress the liveness sweep or broker updates.
            tracing::warn!(%error, "failed to record session history");
        }
    }

    fn update(
        &mut self,
        state: &AppState,
        targets: &[(String, String)],
        observation: Observation,
        now: u64,
    ) -> Result<(), ApiError> {
        // Registration can prune the directory before the background sweep. Reserve
        // capacity for the complete batch, including short-name updates, before edits.
        if self.open.len() + targets.len() > MAX_TOTAL_PEERS {
            let needed = |tracker: &Self| {
                targets
                    .iter()
                    .filter(|(peer, _)| !tracker.open.contains_key(peer))
                    .count()
            };
            if self.open.len() + needed(self) > MAX_TOTAL_PEERS {
                self.sweep(state, now)?;
                if self.open.len() + needed(self) > MAX_TOTAL_PEERS {
                    return Err((
                        StatusCode::SERVICE_UNAVAILABLE,
                        "session tracker full".into(),
                    ));
                }
            }
        }
        let mut writes = Vec::new();
        for (peer, handle) in targets {
            if let Some(session) = self.open.get_mut(peer) {
                let row = &mut session.history;
                let changed = transition(row, observation, now);
                if changed
                    || row.handle != *handle
                    || matches!(session.checkpoint, Checkpoint::Pending)
                {
                    row.handle.clone_from(handle);
                    writes.push(row.clone());
                }
            } else {
                let mut row = store(state)?
                    .session_history(SessionLookup::Peer(peer))
                    .map_err(map_store_err)?
                    .unwrap_or_else(|| SessionHistory {
                        peer: peer.clone(),
                        handle: handle.clone(),
                        last_seen_at: None,
                        events: VecDeque::new(),
                    });
                if transition(&mut row, observation, now) || row.handle != *handle {
                    row.handle.clone_from(handle);
                    writes.push(row);
                }
            }
        }
        self.persist(state, writes, Vec::new())
    }

    fn sweep(&mut self, state: &AppState, now: u64) -> Result<(), ApiError> {
        let mut writes = Vec::new();
        let mut checkpoints = Vec::new();
        for session in self.open.values_mut() {
            let row = &mut session.history;
            if transition(row, Observation::Tick, now)
                || matches!(session.checkpoint, Checkpoint::Pending)
            {
                writes.push(row.clone());
            } else if let (Some(at), Checkpoint::Saved(saved)) =
                (row.last_seen_at, &session.checkpoint)
                && at.saturating_sub(*saved) >= CHECKPOINT_SECS
            {
                checkpoints.push((row.peer.clone(), at));
            }
        }
        self.persist(state, writes, checkpoints)
    }

    fn persist(
        &mut self,
        state: &AppState,
        writes: Vec<SessionHistory>,
        checkpoints: Vec<(String, u64)>,
    ) -> Result<(), ApiError> {
        if writes.is_empty() && checkpoints.is_empty() {
            return Ok(());
        }
        let result = store(state)?
            .save_session_histories(&writes, &checkpoints)
            .map_err(map_store_err);
        for history in writes {
            if result.is_ok() && !history.active() {
                self.open.remove(&history.peer);
                continue;
            }
            // Keep failed transition writes for the next sweep, including disconnects.
            let checkpoint = match (&result, history.last_seen_at) {
                (Ok(_), Some(at)) => Checkpoint::Saved(at),
                _ => Checkpoint::Pending,
            };
            self.open.insert(
                history.peer.clone(),
                OpenSession {
                    history,
                    checkpoint,
                },
            );
        }
        result?;
        for (peer, at) in checkpoints {
            if let Some(session) = self.open.get_mut(&peer) {
                session.checkpoint = Checkpoint::Saved(at);
            }
        }
        Ok(())
    }
}

/// Run before any new registrations. Do not synthesize a disconnect or expiration.
pub(crate) fn restart(store: &mut Store, now: u64) -> Result<(), StoreError> {
    let mut rows = store.open_session_histories()?;
    for row in &mut rows {
        transition(row, Observation::Restart, now);
    }
    store.save_session_histories(&rows, &[])
}

pub(crate) fn sweep(state: &AppState, now: u64) {
    if let Err((_, error)) = sweep_due(state, now) {
        tracing::warn!(%error, "session history sweep failed");
    }
}

fn sweep_due(state: &AppState, now: u64) -> Result<(), ApiError> {
    let mut tracker = lock(state)?;
    {
        // An open request is as good as a heartbeat, here as in the list of agents.
        let inner = lock_inner(state)?;
        for (peer, session) in &mut tracker.open {
            if inner.peers.get(peer).is_some_and(|rec| rec.status != PeerStatus::Offline && inner.post_watches.listens(peer, &rec.owner_principal_id, now)) {
                session.history.last_seen_at = session.history.last_seen_at.max(Some(now));
            }
        }
    }
    tracker.sweep(state, now)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct HistoryQuery {
    peer: Option<String>,
    handle: Option<String>,
}

pub(super) async fn lookup(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<HistoryQuery>,
) -> Result<impl IntoResponse, ApiError> {
    require_relay_principal(&state, &headers)?;
    let lookup = match (query.peer.as_deref(), query.handle.as_deref()) {
        (Some(peer), None) if parse_peer_identity(Some(peer), None, None)?.0 == peer => {
            SessionLookup::Peer(peer)
        }
        (None, Some(handle)) if validate_identifier(handle, "handle")? == handle => {
            SessionLookup::Handle(handle)
        }
        _ => {
            return Err((
                StatusCode::BAD_REQUEST,
                "provide one exact peer address or handle".into(),
            ));
        }
    };
    let tracker = lock(&state)?;
    let mut history = store(&state)?
        .session_history(lookup)
        .map_err(map_store_err)?;
    if let Some(row) = &mut history
        && let Some(session) = tracker.open.get(&row.peer)
    {
        if matches!(session.checkpoint, Checkpoint::Pending) {
            return Err((
                StatusCode::SERVICE_UNAVAILABLE,
                "session history not saved".into(),
            ));
        }
        row.last_seen_at = session.history.last_seen_at;
    }
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(history),
    ))
}
