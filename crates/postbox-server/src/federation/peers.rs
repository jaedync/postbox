use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use postbox_core::Principal;
use serde::Deserialize;

use crate::events::ResponseEventKind;
use crate::liveness::AskFailureReason;
use crate::{now_secs, AppState};

use super::addresses::{self, Hold, SessionClaim};
use super::auth::CachedAuth;
use super::history::{self, Observation};
use super::state::MAX_TOTAL_PEERS;
use super::types::{
    transition_peer_status, FederatedPeerRecord, ForumOptIn, ForumSender, PeerEvent, PeerStatus,
    PeerTransport, PeerView, RelayMessage, ResolvedPeer,
};
use super::validation::{
    extract_peer_harness, extract_peer_model, lock_inner, parse_peer_identity,
    principal_matches_peer, principal_owns_peer, require_human_with, require_relay_principal_with,
    resolve_effective_principal_key, validate_endpoint_with, validate_identifier,
};

pub const PEER_STALE_AFTER_SECS: u64 = 60;
pub const PEER_OFFLINE_AFTER_SECS: u64 = 180;
/// Offline peers older than this TTL are pruned automatically so transient sessions never exhaust MAX_TOTAL_PEERS.
pub const PEER_PRUNE_AFTER_SECS: u64 = 300;
/// Steady-state heartbeats skip SQLite handle touches within this interval when registration and display name are unchanged.
const HEARTBEAT_HANDLE_TOUCH_SECS: u64 = 300;

fn is_numbered_variant_for_peer(handle: &str, base: &str) -> bool {
    handle
        .strip_prefix(base)
        .and_then(|rest| rest.strip_prefix('-'))
        .is_some_and(|n| n.parse::<u32>().is_ok_and(|v| v >= 2))
}

/// Snapshot the owner and listening capability under the same registry lock.
pub(crate) fn require_forum_listener(
    state: &AppState,
    address: &str,
    sender: ForumSender,
    now: u64,
) -> Result<String, (StatusCode, String)> {
    let (wire, _, _) = parse_peer_identity(Some(address), None, None)?;
    if wire != address {
        return Err((
            StatusCode::BAD_REQUEST,
            "notify_peer must be an exact peer address".into(),
        ));
    }
    let mut inner = lock_inner(state)?;
    let went_offline = inner
        .peers
        .get_mut(address)
        .is_some_and(|rec| rec.tick(now, PEER_STALE_AFTER_SECS, PEER_OFFLINE_AFTER_SECS));
    if went_offline {
        inner.offline_epoch = inner.offline_epoch.wrapping_add(1);
    }
    if let Some(rec) = inner.peers.get(address)
        && inner.listens_to(rec, sender, now)
    {
        return Ok(rec.owner_principal_id.clone());
    }
    Err((
        StatusCode::CONFLICT,
        "peer is not listening for forum replies".into(),
    ))
}

/// The agent that a name in a post means.
pub(crate) enum NamedPeer {
    Found(String),
    Ambiguous,
    Unknown,
}

/// Find an agent by its address, its short name, its handle or else its label, with or without `@` before it.
pub(crate) fn find_named_peer(
    state: &AppState,
    name: &str,
) -> Result<NamedPeer, (StatusCode, String)> {
    let name = name.trim().trim_start_matches('@');
    let listed = find_listed_peer(state, name)?;
    if !matches!(listed, NamedPeer::Unknown) {
        return Ok(listed);
    }
    let normalized = super::validation::normalize_peer_ref(name);
    if normalized.contains('@') {
        let is_stored = super::validation::read_store(state, |store| Ok(store.lookup_peer_owner(&normalized)?.is_some()))?;
        return Ok(if is_stored { NamedPeer::Found(normalized) } else { NamedPeer::Unknown });
    }
    Ok(match super::validation::stored_addresses(state, &normalized)?.as_slice() {
        [] => NamedPeer::Unknown,
        [one] => NamedPeer::Found(one.canonical()),
        _ => NamedPeer::Ambiguous,
    })
}

fn find_listed_peer(state: &AppState, name: &str) -> Result<NamedPeer, (StatusCode, String)> {
    let inner = lock_inner(state)?;
    if let Some(peer) = inner.peers.get(&super::validation::normalize_peer_ref(name)) {
        return Ok(NamedPeer::Found(peer.address.clone()));
    }
    let is = |text: &str| text.eq_ignore_ascii_case(name);
    let names: [&dyn Fn(&FederatedPeerRecord) -> bool; 3] =
        [&|peer| is(&peer.name), &|peer| is(&peer.handle), &|peer| peer.label.as_deref().is_some_and(is)];
    // A session that ended keeps its names for some minutes. They must not hide the session that runs now.
    for ended_too in [false, true] {
        for has_name in names {
            let mut named = inner.peers.values().filter(|peer| (ended_too || peer.status != PeerStatus::Offline) && has_name(peer));
            match (named.next(), named.next()) {
                (Some(peer), None) => return Ok(NamedPeer::Found(peer.address.clone())),
                (Some(_), Some(_)) => return Ok(NamedPeer::Ambiguous),
                (None, _) => {}
            }
        }
    }
    Ok(NamedPeer::Unknown)
}

pub(super) fn prune_expired_offline_peers(
    inner: &mut super::state::FederationInner,
    now: u64,
) -> Vec<String> {
    let mut expired = Vec::new();
    let mut any_went_offline = false;
    for rec in inner.peers.values_mut() {
        if rec.transport == PeerTransport::RemoteHttp {
            rec.status = PeerStatus::Online;
            continue;
        }
        if rec.tick(now, PEER_STALE_AFTER_SECS, PEER_OFFLINE_AFTER_SECS) {
            any_went_offline = true;
        }
        if rec.status == PeerStatus::Offline
            && now.saturating_sub(rec.last_seen_at) >= PEER_PRUNE_AFTER_SECS
        {
            expired.push(rec.address.clone());
        }
    }
    for addr in &expired {
        inner.peers.remove(addr);
        if inner.inboxes.get(addr).is_some_and(|q| q.is_empty()) {
            inner.inboxes.remove(addr);
        }
    }
    if any_went_offline || !expired.is_empty() {
        inner.offline_epoch = inner.offline_epoch.wrapping_add(1);
    }
    expired
}

pub(super) fn collect_active_and_offline_principals(
    inner: &super::state::FederationInner,
    now: u64,
) -> (HashSet<String>, HashSet<String>) {
    let mut active = HashSet::new();
    let mut offline = HashSet::new();
    for rec in inner.peers.values() {
        let key = if rec.owner_principal_id.is_empty() {
            rec.address.clone()
        } else {
            resolve_effective_principal_key(&rec.owner_principal_id, Some(&rec.address))
        };
        if rec.transport == PeerTransport::RemoteHttp {
            active.insert(key);
            continue;
        }
        let status = transition_peer_status(
            rec.status,
            PeerEvent::Tick {
                last_seen_at: rec.last_seen_at,
                stale_after: PEER_STALE_AFTER_SECS,
                offline_after: PEER_OFFLINE_AFTER_SECS,
            },
            now,
        );
        if status == PeerStatus::Offline {
            offline.insert(key);
        } else {
            active.insert(key);
        }
    }
    (active, offline)
}

pub(super) fn collect_active_principals(
    inner: &super::state::FederationInner,
    now: u64,
) -> HashSet<String> {
    collect_active_and_offline_principals(inner, now).0
}

pub(super) fn evict_oldest_offline_peer(
    inner: &mut super::state::FederationInner,
) -> Option<String> {
    let victim = inner
        .peers
        .values()
        .filter(|rec| {
            rec.transport != PeerTransport::RemoteHttp && rec.status == PeerStatus::Offline
        })
        .min_by(|a, b| a.last_seen_at.cmp(&b.last_seen_at).then_with(|| a.address.cmp(&b.address)))
        .map(|rec| rec.address.clone())?;
    inner.peers.remove(&victim);
    if inner.inboxes.get(&victim).is_some_and(|q| q.is_empty()) {
        inner.inboxes.remove(&victim);
    }
    inner.offline_epoch = inner.offline_epoch.wrapping_add(1);
    Some(victim)
}

#[derive(Default, Deserialize)]
struct PeerLivenessBody {
    #[serde(default)]
    peer: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    machine: Option<String>,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    harness: Option<String>,
    #[serde(default)]
    forum_listening: bool,
    #[serde(default)]
    forum_receipts: bool,
    #[serde(default)]
    agent_wakes: bool,
}

#[derive(Deserialize)]
pub(super) struct PeerRegisterBody {
    #[serde(default)]
    peer: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    machine: Option<String>,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    harness: Option<String>,
    #[serde(default)]
    forum_listening: bool,
    #[serde(default)]
    forum_receipts: bool,
    #[serde(default)]
    agent_wakes: bool,
    #[serde(default)]
    endpoint: Option<String>,
    #[serde(default)]
    bearer_token: Option<String>,
    #[serde(flatten)]
    session: SessionClaim,
}

/// Resolve real `last_activity_at` for a peer from `handles.last_activity_at` without touching keepalive heartbeats.
pub fn resolve_peer_last_activity(
    owner_principal_id: Option<&str>,
    address: &str,
    activity_map: &HashMap<String, u64>,
) -> Option<u64> {
    let mut latest: Option<u64> = None;
    let mut consider = |key: &str| {
        if let Some(&ts) = activity_map.get(key) {
            latest = Some(latest.map_or(ts, |cur| cur.max(ts)));
        }
    };
    if let Some(owner) = owner_principal_id {
        let eff = resolve_effective_principal_key(owner, Some(address));
        consider(&eff);
        if principal_matches_peer(owner, address) {
            consider(owner);
        }
    }
    consider(address);
    latest
}

/// Queue a relay message into the unified inbox and build the journal event payload.
/// A send's correlation ID does not make it an ask.
pub(super) async fn deliver_local_message(
    state: &AppState,
    msg: RelayMessage,
) -> Result<ResponseEventKind, (StatusCode, String)> {
    let _gate = state.inbox_gate.lock().await;
    enqueue_local_message(state, msg)
}

/// Enqueue into the unified `FederationInner.inboxes` under canonical peer address.
/// For asks, the caller holds `state.inbox_gate` through journal publication so a responder
/// cannot poll the ask before the pending record is published.
pub(super) fn enqueue_local_message(
    state: &AppState,
    mut msg: RelayMessage,
) -> Result<ResponseEventKind, (StatusCode, String)> {
    let ask_id = (msg.kind == "ask").then(|| msg.correlation_id.clone());
    // Read the cached names only: caller may hold `inbox_gate`, so do not lock `store` here.
    let (from_handle, from_label) = state.federation.lookup_peer_names(&msg.from);
    let mut inner = lock_inner(state)?;
    let canonical_to = match inner.resolve_peer(&msg.to) {
        ResolvedPeer::Local(addr) | ResolvedPeer::Remote { address: addr, .. } => addr.canonical(),
        ResolvedPeer::Unknown(norm) => norm,
        ResolvedPeer::Ambiguous(cands) => {
            let list: Vec<String> = cands.into_iter().map(|a| a.canonical()).collect();
            return Err((
                StatusCode::CONFLICT,
                format!(
                    "peer `{}` is ambiguous ({}); specify a full peer address",
                    msg.to,
                    list.join(", ")
                ),
            ));
        }
    };
    msg.to = canonical_to.clone();
    let event = ResponseEventKind::PeerMessage {
        message_id: msg.id.clone(),
        from: msg.from.clone(),
        from_handle: from_handle.map(Box::from),
        from_label: from_label.map(Box::from),
        to: msg.to.clone(),
        text: msg.text.clone(),
        thread_id: msg.thread_id.clone(),
        ask_id,
    };
    inner.push_inbox(canonical_to, msg)?;
    Ok(event)
}

/// Closed caller identity for [`drain_peer_inbox`].
/// Unowned local Unix-socket RPC callers may only drain unowned peers; they cannot drain
/// inboxes belonging to authenticated HTTP-owned peers (H-R1-1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InboxCaller<'a> {
    Human,
    Agent(&'a str),
    UnownedLocalSocket,
}

/// Drain the unified peer inbox for `peer`, resolving a unique short name to its canonical
/// `name@machine` address (returning `409 Conflict` when ambiguous) and filtering ended asks.
pub(crate) async fn drain_peer_inbox(
    state: &AppState,
    peer: &str,
    caller: InboxCaller<'_>,
) -> Result<Vec<RelayMessage>, (StatusCode, String)> {
    let norm = super::validation::normalize_peer_ref(peer);
    // Check durable ownership before taking `federation.inner` when an unowned local socket polls.
    let durably_owned = if matches!(caller, InboxCaller::UnownedLocalSocket) {
        let store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        if norm.contains('@') {
            store
                .lookup_peer_owner(&norm)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
                .is_some()
        } else {
            !store
                .list_peer_owners_by_short_name(&norm)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
                .is_empty()
        }
    } else {
        false
    };
    let _gate = state.inbox_gate.lock().await;
    let mut inner = lock_inner(state)?;
    let mut drained: Vec<RelayMessage> = match inner.resolve_peer(&norm) {
        ResolvedPeer::Ambiguous(cands) => {
            let list: Vec<String> = cands.into_iter().map(|a| a.canonical()).collect();
            return Err((
                StatusCode::CONFLICT,
                format!(
                    "peer `{norm}` is ambiguous ({}); specify a full peer address",
                    list.join(", ")
                ),
            ));
        }
        ResolvedPeer::Local(addr) | ResolvedPeer::Remote { address: addr, .. } => {
            let canonical = addr.canonical();
            let owner = inner
                .peers
                .get(&canonical)
                .map(|p| p.owner_principal_id.as_str())
                .unwrap_or("");
            match caller {
                InboxCaller::UnownedLocalSocket if !owner.is_empty() || durably_owned => {
                    return Ok(Vec::new());
                }
                InboxCaller::Agent(id) if !owner.is_empty() && owner != id => {
                    return Err((
                        StatusCode::FORBIDDEN,
                        format!("agent `{id}` cannot poll inbox for `{canonical}`"),
                    ));
                }
                _ => {}
            }
            let mut msgs: Vec<RelayMessage> = inner
                .inboxes
                .remove(&canonical)
                .map(Vec::from)
                .unwrap_or_default();
            if norm != canonical
                && let Some(extra) = inner.inboxes.remove(&norm)
            {
                msgs.extend(extra);
            }
            msgs
        }
        ResolvedPeer::Unknown(key) => {
            if matches!(caller, InboxCaller::UnownedLocalSocket) && durably_owned {
                return Ok(Vec::new());
            }
            inner.inboxes.remove(&key).map(Vec::from).unwrap_or_default()
        }
    };
    let now = now_secs();
    let expired_remote = inner.sweep_stale_remote_replies(now);
    drop(inner);
    state.liveness.record_remote_expired(&expired_remote, now);
    // A reply to an ask that ended gets 404, so the ask is no work for its target.
    let open = |ask_id: &str| !state.liveness.has_ended(ask_id);
    drained.retain(|m| m.kind != "ask" || open(&m.correlation_id));
    Ok(drained)
}

#[derive(serde::Serialize)]
pub(super) struct RegisteredPeer {
    #[serde(flatten)]
    peer: PeerView,
    event_seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    hold: Option<Hold>,
}

/// The registry can take a registration for this address.
fn check_registration(
    state: &AppState,
    address: &str,
    caller: &str,
    is_human: bool,
    has_endpoint: bool,
) -> Result<(), (StatusCode, String)> {
    let now = now_secs();
    let inner = lock_inner(state)?;
    if let Some(existing) = inner.peers.get(address) {
        if !is_human
            && !existing.owner_principal_id.is_empty()
            && existing.owner_principal_id != caller
        {
            return Err((
                StatusCode::FORBIDDEN,
                format!("peer `{address}` is owned by another principal"),
            ));
        }
        if existing.transport == PeerTransport::RemoteHttp && !has_endpoint {
            return Err((
                StatusCode::CONFLICT,
                format!(
                    "peer `{address}` has a configured remote route; remove it via DELETE /api/peers/routes/{address} first"
                ),
            ));
        }
    } else if inner.peers.len() >= MAX_TOTAL_PEERS
        && !inner.peers.values().any(|rec| {
            rec.transport != PeerTransport::RemoteHttp
                && transition_peer_status(
                    rec.status,
                    PeerEvent::Tick {
                        last_seen_at: rec.last_seen_at,
                        stale_after: PEER_STALE_AFTER_SECS,
                        offline_after: PEER_OFFLINE_AFTER_SECS,
                    },
                    now,
                ) == PeerStatus::Offline
        })
    {
        return Err((
            StatusCode::TOO_MANY_REQUESTS,
            format!("peer registry full (max {MAX_TOTAL_PEERS})"),
        ));
    }
    Ok(())
}

pub(super) async fn register_peer(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    Json(body): Json<PeerRegisterBody>,
) -> Result<Json<RegisteredPeer>, (StatusCode, String)> {
    let principal = require_relay_principal_with(&state, &headers, cached.as_ref())?;
    let (is_human, caller_id) = match principal {
        Principal::Human { id } => (true, id),
        Principal::Agent { id } => (false, id),
        Principal::Public => {
            return Err((StatusCode::UNAUTHORIZED, "bearer token required".into()));
        }
    };
    let forum_opt_in = ForumOptIn::from_flags(
        !is_human && body.forum_listening, body.forum_receipts, body.agent_wakes,
    );
    let (mut address, mut name, mut machine) = parse_peer_identity(
        body.peer.as_deref(),
        body.name.as_deref(),
        body.machine.as_deref(),
    )?;
    let endpoint = match body.endpoint.as_deref() {
        Some(ep) if !ep.trim().is_empty() => {
            if !is_human {
                return Err((
                    StatusCode::FORBIDDEN,
                    "only human tokens may register remote peer endpoints".into(),
                ));
            }
            Some(validate_endpoint_with(ep, state.federation.allows_local_federation()).await?)
        }
        _ => None,
    };
    let transport = if endpoint.is_some() {
        PeerTransport::RemoteHttp
    } else {
        PeerTransport::LocalUnix
    };
    let cwd = body.cwd.unwrap_or_else(|| ".".to_string());
    let incoming_model = extract_peer_model(&headers, body.model.as_deref());
    let incoming_harness = extract_peer_harness(&headers, body.harness.as_deref());
    let preferred_name = crate::extract_preferred_name(&headers, body.display_name.as_deref());
    let incoming_label = preferred_name.as_deref().and_then(postbox_store::sanitize_agent_label);
    let check = |address: &str| check_registration(&state, address, &caller_id, is_human, endpoint.is_some());
    let (ownership_gate, hold) =
        addresses::admit(&state, &caller_id, is_human, &body.session, &address, check).await?;
    if let Some(hold) = &hold {
        (address, name, machine) = parse_peer_identity(Some(&hold.address), None, None)?;
    }
    let now = now_secs();
    let handle_key = resolve_effective_principal_key(&caller_id, Some(&address));
    // Snapshot active & explicitly offline peers under `federation.inner` before locking `store`.
    let (active_principals, offline_principals) = {
        let inner = lock_inner(&state)?;
        let (mut active, mut offline) = collect_active_and_offline_principals(&inner, now);
        active.insert(handle_key.clone());
        offline.remove(&handle_key);
        (active, offline)
    };
    let (assigned_handle, existing_last_activity) = {
        let mut store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        // Atomically enforce durable peer-address ownership BEFORE mutating handles or live registry.
        match store
            .claim_peer_ownership(&address, &caller_id, is_human, now)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        {
            postbox_store::ClaimPeerOutcome::Claimed
            | postbox_store::ClaimPeerOutcome::AlreadyOwned => {}
            postbox_store::ClaimPeerOutcome::OwnedByOther { .. } => {
                return Err((
                    StatusCode::FORBIDDEN,
                    format!("peer `{address}` is owned by another principal"),
                ));
            }
        }
        let h = store
            .upsert_agent_handle_reclaiming_with_offline(
                &handle_key,
                preferred_name.as_deref(),
                &active_principals,
                &offline_principals,
                now,
            )
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        if let Some(ref ep) = endpoint {
            let route = postbox_store::RemoteRouteRecord {
                address: address.clone(),
                name: name.clone(),
                machine: machine.clone(),
                endpoint: ep.clone(),
                bearer_token: body.bearer_token.clone(),
                owner_principal_id: caller_id.clone(),
                handle: h.clone(),
                cwd: cwd.clone(),
                created_at: now,
                updated_at: now,
            };
            store
                .upsert_remote_route(&route)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        }
        let activity_map = store.get_last_activity_map().unwrap_or_default();
        let last_act = resolve_peer_last_activity(Some(&caller_id), &address, &activity_map);
        (h, last_act)
    };

    let mut evicted: Vec<String> = Vec::new();
    let mut post_evict_active: HashSet<String> = HashSet::new();
    let mut handle_changed = false;
    let mut metadata_changed = false;
    // Start replay before peers can discover the new address and send to it.
    let event_seq = state.event_journal.head_seq();
    let view = {
        // Lock in canonical `history -> inner` order so directory and session history stay aligned.
        let mut history = history::lock(&state)?;
        let mut inner = lock_inner(&state)?;
        evicted.extend(prune_expired_offline_peers(&mut inner, now));
        let (next_model, next_harness, next_label) = if let Some(existing) = inner.peers.get(&address) {
            if !is_human
                && !existing.owner_principal_id.is_empty()
                && existing.owner_principal_id != caller_id
            {
                return Err((
                    StatusCode::FORBIDDEN,
                    format!("peer `{address}` is owned by another principal"),
                ));
            }
            if existing.transport == PeerTransport::RemoteHttp && endpoint.is_none() {
                return Err((
                    StatusCode::CONFLICT,
                    format!(
                        "peer `{address}` has a configured remote route; remove it via DELETE /api/peers/routes/{address} first"
                    ),
                ));
            }
            if existing.handle != assigned_handle {
                handle_changed = true;
            }
            let m = incoming_model.or_else(|| existing.model.clone());
            let h = incoming_harness.or_else(|| existing.harness.clone());
            let l = incoming_label.or_else(|| existing.label.clone());
            if existing.model != m
                || existing.harness != h
                || existing.label != l
                || existing.forum_listing_changes(forum_opt_in)
            {
                metadata_changed = true;
            }
            (m, h, l)
        } else {
            if inner.peers.len() >= MAX_TOTAL_PEERS {
                if let Some(victim) = evict_oldest_offline_peer(&mut inner) {
                    evicted.push(victim);
                } else {
                    return Err((
                        StatusCode::TOO_MANY_REQUESTS,
                        format!("peer registry full (max {MAX_TOTAL_PEERS})"),
                    ));
                }
            }
            if incoming_model.is_some()
                || incoming_harness.is_some()
                || incoming_label.is_some()
                || forum_opt_in != ForumOptIn::Nobody
            {
                metadata_changed = true;
            }
            (incoming_model, incoming_harness, incoming_label)
        };
        let next_bearer_token = body.bearer_token.or_else(|| {
            inner
                .peers
                .get(&address)
                .filter(|p| p.transport == PeerTransport::RemoteHttp)
                .and_then(|p| p.bearer_token.clone())
        });
        let next_status = if transport == PeerTransport::RemoteHttp {
            PeerStatus::Online
        } else {
            inner
                .peers
                .get(&address)
                .map(|p| transition_peer_status(p.status, PeerEvent::Heartbeat { now }, now))
                .unwrap_or(PeerStatus::Online)
        };
        let owner_for_evict = caller_id.clone();
        let sync_epoch = inner.offline_epoch;
        let rec = FederatedPeerRecord {
            address: address.clone(),
            name: name.clone(),
            machine: machine.clone(),
            handle: assigned_handle.clone(),
            label: next_label,
            owner_principal_id: caller_id,
            status: next_status,
            rpc_idle: false,
            forum_opt_in,
            transport,
            endpoint,
            bearer_token: next_bearer_token,
            cwd: cwd.clone(),
            model: next_model,
            harness: next_harness,
            last_seen_at: now,
            last_handle_sync_epoch: sync_epoch,
            last_preferred_name: preferred_name.clone(),
            last_db_touch_at: now,
        };
        let view = inner.peer_view(&rec, existing_last_activity, now);
        inner.peers.insert(address.clone(), rec);
        // Evict stale Offline ghosts owned by the same token whose reclaimed handle now belongs to this live peer.
        let duplicate_offline_addrs: Vec<String> = inner
            .peers
            .iter()
            .filter(|(addr, rec)| {
                *addr != &address
                    && rec.status == PeerStatus::Offline
                    && rec.owner_principal_id == owner_for_evict
                    && rec.handle == assigned_handle
                    && inner.inboxes.get(*addr).is_none_or(|q| q.is_empty())
            })
            .map(|(addr, _)| addr.clone())
            .collect();
        if !duplicate_offline_addrs.is_empty() || handle_changed {
            inner.offline_epoch = inner.offline_epoch.wrapping_add(1);
        }
        for ghost_addr in duplicate_offline_addrs {
            inner.peers.remove(&ghost_addr);
            if inner.inboxes.get(&ghost_addr).is_some_and(|q| q.is_empty()) {
                inner.inboxes.remove(&ghost_addr);
            }
            evicted.push(ghost_addr);
        }
        if !evicted.is_empty() {
            post_evict_active = collect_active_principals(&inner, now);
        }
        drop(inner);
        if transport != PeerTransport::RemoteHttp {
            history.observe(
                &state,
                &[(address, assigned_handle)],
                Observation::Register,
                now,
            );
        }
        view
    };
    drop(ownership_gate);

    if !evicted.is_empty()
        && let Ok(store) = state.store.lock()
        && let Err(e) = store.prune_unreferenced_ephemeral_handles(
            &post_evict_active,
            PEER_PRUNE_AFTER_SECS,
            now,
        )
    {
        tracing::warn!("ephemeral handle prune in register_peer failed: {e}");
    }

    if handle_changed || metadata_changed {
        state.broadcast_peer_updated(now);
    }

    Ok(Json(RegisteredPeer { peer: view, event_seq, hold }))
}

pub(super) async fn list_peers(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<PeerView>>, (StatusCode, String)> {
    let now = now_secs();
    let mut views_by_addr: HashMap<String, PeerView> = HashMap::new();
    let mut owners_by_addr: HashMap<String, String> = HashMap::new();

    // 1. Snapshot all peers from the unified registry, ticking TTLs and pruning expired offline entries.
    let (expired_any, active_principals) = {
        let mut inner = lock_inner(&state)?;
        let expired_fed = prune_expired_offline_peers(&mut inner, now);
        for rec in inner.peers.values() {
            if !rec.owner_principal_id.is_empty() {
                owners_by_addr.insert(rec.address.clone(), rec.owner_principal_id.clone());
            }
            views_by_addr.insert(rec.address.clone(), inner.peer_view(rec, None, now));
        }
        let expired_any = !expired_fed.is_empty();
        let active = if expired_any {
            collect_active_principals(&inner, now)
        } else {
            HashSet::new()
        };
        (expired_any, active)
    };

    // 2. Query `handles.last_activity_at` (and ensure handles for RPC-only peers) under `state.store` alone.
    let activity_map = {
        let store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        if expired_any
            && let Err(e) = store.prune_unreferenced_ephemeral_handles(
                &active_principals,
                PEER_PRUNE_AFTER_SECS,
                now,
            )
        {
            tracing::warn!("ephemeral handle prune in list_peers failed: {e}");
        }
        for view in views_by_addr.values_mut() {
            if view.handle.is_empty() {
                view.handle = store
                    .ensure_handle(&view.address, "agent", now)
                    .unwrap_or_else(|_| postbox_store::candidate_agent_handle(&view.address, 0));
            }
        }
        store.get_last_activity_map().unwrap_or_default()
    };

    for view in views_by_addr.values_mut() {
        let owner = owners_by_addr.get(&view.address).map(String::as_str);
        view.last_activity_at = resolve_peer_last_activity(owner, &view.address, &activity_map);
    }

    let mut list: Vec<PeerView> = views_by_addr.into_values().collect();
    list.sort_by(|a, b| a.address.cmp(&b.address));
    Ok(Json(list))
}

fn parse_optional_liveness_body(body: &Bytes) -> Result<PeerLivenessBody, (StatusCode, String)> {
    if body.is_empty() || body.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(PeerLivenessBody::default());
    }
    serde_json::from_slice(body)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("invalid JSON body: {e}")))
}

fn resolve_liveness_peer(
    state: &AppState,
    principal: &Principal,
    body: &PeerLivenessBody,
) -> Result<(String, String, String), (StatusCode, String)> {
    let (is_human, caller_id) = match principal {
        Principal::Human { id } => (true, id.as_str()),
        Principal::Agent { id } => (false, id.as_str()),
        Principal::Public => {
            return Err((StatusCode::UNAUTHORIZED, "bearer token required".into()));
        }
    };

    let target_raw = if let Some(ref peer) = body.peer
        && !peer.trim().is_empty()
    {
        peer.trim().to_string()
    } else if let Some(ref name) = body.name
        && !name.trim().is_empty()
    {
        let valid_n = validate_identifier(name, "name")?;
        if let Some(ref machine) = body.machine
            && !machine.trim().is_empty()
        {
            let valid_m = validate_identifier(machine, "machine")?;
            format!("{valid_n}@{valid_m}")
        } else {
            valid_n
        }
    } else {
        caller_id.to_string()
    };

    let (resolved, short_name, machine) = if let Some((n, m)) = target_raw.split_once('@') {
        let valid_n = validate_identifier(n, "peer name")?;
        let valid_m = validate_identifier(m, "peer machine")?;
        (format!("{valid_n}@{valid_m}"), valid_n, valid_m)
    } else {
        let valid_n = validate_identifier(&target_raw, "peer")?;
        (valid_n.clone(), valid_n, "local".to_string())
    };

    if !is_human {
        let owns_matching_live_peer = !resolved.contains('@')
            && lock_inner(state)?.peers.values().any(|rec| {
                (rec.name == resolved || rec.address == resolved)
                    && rec.owner_principal_id == caller_id
            });
        if !owns_matching_live_peer && !principal_owns_peer(state, caller_id, &resolved)? {
            return Err((
                StatusCode::FORBIDDEN,
                format!("agent `{caller_id}` cannot update liveness for peer `{resolved}`"),
            ));
        }
    }

    Ok((resolved, short_name, machine))
}

fn peer_matches_liveness_target(
    rec: &FederatedPeerRecord,
    resolved: &str,
    exact_qualified: bool,
) -> bool {
    if exact_qualified {
        rec.address == resolved
    } else {
        rec.address == resolved
            || rec.name == resolved
            || principal_matches_peer(resolved, &rec.address)
    }
}

/// Check `inner.peers` before any SQLite write so rejected 403 and 429 liveness calls do not
/// write to `peer_ownership` or `handles`. Return `true` when an owned peer matches.
pub(super) fn precheck_liveness_peers(
    inner: &super::state::FederationInner,
    resolved: &str,
    exact_qualified: bool,
    caller_id: &str,
    is_human: bool,
) -> Result<bool, (StatusCode, String)> {
    let mut matched_owned = false;
    let mut foreign_match = false;
    for rec in inner.peers.values() {
        if peer_matches_liveness_target(rec, resolved, exact_qualified) {
            if !is_human
                && !rec.owner_principal_id.is_empty()
                && rec.owner_principal_id != caller_id
            {
                foreign_match = true;
                continue;
            }
            matched_owned = true;
        }
    }
    if !matched_owned && foreign_match {
        return Err((
            StatusCode::FORBIDDEN,
            format!("peer `{resolved}` is owned by another principal"),
        ));
    }
    if !matched_owned && inner.peers.len() >= MAX_TOTAL_PEERS {
        return Err((
            StatusCode::TOO_MANY_REQUESTS,
            format!("peer registry full (max {MAX_TOTAL_PEERS})"),
        ));
    }
    Ok(matched_owned)
}

/// `POST /api/peers/heartbeat` (authenticated): refreshes `last_seen_at` and marks peer `Online`.
pub(super) async fn heartbeat_peer(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let principal = require_relay_principal_with(&state, &headers, cached.as_ref())?;
    let parsed = parse_optional_liveness_body(&body)?;
    let (resolved, short_name, machine) = resolve_liveness_peer(&state, &principal, &parsed)?;
    let (is_human, caller_id) = match &principal {
        Principal::Human { id } => (true, id.clone()),
        Principal::Agent { id } => (false, id.clone()),
        Principal::Public => return Err((StatusCode::UNAUTHORIZED, "bearer token required".into())),
    };
    let now = now_secs();
    let forum_opt_in = ForumOptIn::from_flags(
        !is_human && parsed.forum_listening, parsed.forum_receipts, parsed.agent_wakes,
    );
    let preferred_name = crate::extract_preferred_name(&headers, parsed.display_name.as_deref());
    let incoming_label = preferred_name.as_deref().and_then(postbox_store::sanitize_agent_label);
    let incoming_model = extract_peer_model(&headers, parsed.model.as_deref());
    let incoming_harness = extract_peer_harness(&headers, parsed.harness.as_deref());
    let insert_addr = if resolved.contains('@') {
        resolved.clone()
    } else {
        format!("{short_name}@{machine}")
    };
    let exact_qualified = resolved.contains('@');
    let is_work_left = addresses::beat(&state, &principal, &headers, &resolved)?;
    // A short-name heartbeat can update several machines. It must not
    // advertise a listener on behalf of any of them.
    if parsed.forum_listening && !exact_qualified {
        return Err((
            StatusCode::BAD_REQUEST,
            "forum_listening requires a full peer address".into(),
        ));
    }

    struct HeartbeatSnapshot {
        can_fast_path: bool,
        matched_targets: Vec<(String, String)>,
        active_principals: HashSet<String>,
        offline_principals: HashSet<String>,
    }

    let insert_handle_key = resolve_effective_principal_key(&caller_id, Some(&insert_addr));
    let snapshot_inner = |inner: &super::state::FederationInner| -> Result<HeartbeatSnapshot, (StatusCode, String)> {
        let mut out = Vec::new();
        let mut all_fast = true;
        let mut foreign_match = false;
        let mut unticked_offline_checked = false;
        let mut any_unticked_offline = false;
        let preferred_base = preferred_name
            .as_deref()
            .and_then(postbox_store::sanitize_agent_display_name);
        for rec in inner.peers.values() {
            if peer_matches_liveness_target(rec, &resolved, exact_qualified) {
                if !is_human
                    && !rec.owner_principal_id.is_empty()
                    && rec.owner_principal_id != caller_id
                {
                    foreign_match = true;
                    continue;
                }
                let effective_owner = if rec.owner_principal_id.is_empty() {
                    caller_id.as_str()
                } else {
                    rec.owner_principal_id.as_str()
                };
                let eff = resolve_effective_principal_key(effective_owner, Some(&rec.address));
                let desired_base = preferred_base
                    .clone()
                    .unwrap_or_else(|| postbox_store::candidate_agent_handle(&eff, 0));
                let effective_status = transition_peer_status(
                    rec.status,
                    PeerEvent::Tick {
                        last_seen_at: rec.last_seen_at,
                        stale_after: PEER_STALE_AFTER_SECS,
                        offline_after: PEER_OFFLINE_AFTER_SECS,
                    },
                    now,
                );
                let is_numbered = is_numbered_variant_for_peer(&rec.handle, &desired_base);
                if is_numbered && !unticked_offline_checked {
                    unticked_offline_checked = true;
                    any_unticked_offline = inner.peers.values().any(|other| {
                        other.address != rec.address
                            && other.transport != PeerTransport::RemoteHttp
                            && other.status != PeerStatus::Offline
                            && transition_peer_status(
                                other.status,
                                PeerEvent::Tick {
                                    last_seen_at: other.last_seen_at,
                                    stale_after: PEER_STALE_AFTER_SECS,
                                    offline_after: PEER_OFFLINE_AFTER_SECS,
                                },
                                now,
                            ) == PeerStatus::Offline
                    });
                }
                let peer_fast_ok = !rec.owner_principal_id.is_empty()
                    && !rec.handle.is_empty()
                    && effective_status != PeerStatus::Offline
                    && rec.last_preferred_name == preferred_name
                    && now.saturating_sub(rec.last_db_touch_at) < HEARTBEAT_HANDLE_TOUCH_SECS
                    && (!is_numbered
                        || (rec.last_handle_sync_epoch == inner.offline_epoch
                            && !any_unticked_offline));
                if !peer_fast_ok {
                    all_fast = false;
                }
                out.push((rec.address.clone(), rec.owner_principal_id.clone()));
            }
        }
        if out.is_empty() && foreign_match {
            return Err((
                StatusCode::FORBIDDEN,
                format!("peer `{resolved}` is owned by another principal"),
            ));
        }
        if out.is_empty() && inner.peers.len() >= MAX_TOTAL_PEERS {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                format!("peer registry full (max {MAX_TOTAL_PEERS})"),
            ));
        }
        if all_fast && !out.is_empty() {
            Ok(HeartbeatSnapshot {
                can_fast_path: true,
                matched_targets: out,
                active_principals: HashSet::new(),
                offline_principals: HashSet::new(),
            })
        } else {
            let (mut active, mut offline) = collect_active_and_offline_principals(inner, now);
            active.insert(insert_handle_key.clone());
            offline.remove(&insert_handle_key);
            for (addr, owner) in &out {
                let eff_owner = if owner.is_empty() {
                    caller_id.as_str()
                } else {
                    owner.as_str()
                };
                let eff = resolve_effective_principal_key(eff_owner, Some(addr));
                offline.remove(&eff);
                active.insert(eff);
            }
            Ok(HeartbeatSnapshot {
                can_fast_path: false,
                matched_targets: out,
                active_principals: active,
                offline_principals: offline,
            })
        }
    };

    // Fast-path steady-state heartbeats in memory when registration, display name, and offline
    // reclamation epoch are unchanged (skips ownership gate, SQLite lock, WAL fsync, and table scans).
    let fast_snapshot = {
        let inner = lock_inner(&state)?;
        snapshot_inner(&inner)?
    };

    let mut handle_changed = false;
    let mut metadata_changed = false;
    let mut response_handle = String::new();
    let mut response_model: Option<String> = incoming_model.clone();
    let mut response_harness: Option<String> = incoming_harness.clone();
    let mut response_label: Option<String> = incoming_label.clone();

    let mut fast_renew_targets: Option<Vec<(String, String)>> = None;
    if fast_snapshot.can_fast_path {
        let mut updated_addrs: Vec<String> = Vec::new();
        // Lock in canonical `history -> inner` order.
        let mut history = history::lock(&state)?;
        let mut inner = lock_inner(&state)?;
        let mut updated = false;
        let mut foreign_match = false;
        for rec in inner.peers.values_mut() {
            if peer_matches_liveness_target(rec, &resolved, exact_qualified) {
                if !is_human
                    && !rec.owner_principal_id.is_empty()
                    && rec.owner_principal_id != caller_id
                {
                    foreign_match = true;
                    continue;
                }
                if rec.owner_principal_id.is_empty() {
                    continue;
                }
                metadata_changed |= rec.forum_listing_changes(forum_opt_in);
                rec.forum_opt_in = forum_opt_in;
                rec.last_seen_at = now;
                rec.status = transition_peer_status(rec.status, PeerEvent::Heartbeat { now }, now);
                rec.rpc_idle = false;
                if let Some(new_cwd) = parsed
                    .cwd
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    rec.cwd = new_cwd.to_string();
                }
                if let Some(ref m) = incoming_model
                    && rec.model.as_deref() != Some(m.as_str())
                {
                    rec.model = Some(m.clone());
                    metadata_changed = true;
                }
                if let Some(ref h) = incoming_harness
                    && rec.harness.as_deref() != Some(h.as_str())
                {
                    rec.harness = Some(h.clone());
                    metadata_changed = true;
                }
                if let Some(ref l) = incoming_label
                    && rec.label.as_deref() != Some(l.as_str())
                {
                    rec.label = Some(l.clone());
                    metadata_changed = true;
                }
                response_label = rec.label.clone();
                response_model = rec.model.clone();
                response_harness = rec.harness.clone();
                response_handle = rec.handle.clone();
                updated_addrs.push(rec.address.clone());
                updated = true;
            }
        }
        if updated {
            if response_handle.is_empty() {
                response_handle = postbox_store::candidate_agent_handle(&insert_handle_key, 0);
            }
            let targets = history::targets(&inner, &updated_addrs);
            let renew_targets = collect_heartbeat_renew_targets(&inner, &updated_addrs);
            drop(inner);
            history.observe(&state, &targets, Observation::Heartbeat, now);
            fast_renew_targets = Some(renew_targets);
        } else if foreign_match {
            return Err((
                StatusCode::FORBIDDEN,
                format!("peer `{resolved}` is owned by another principal"),
            ));
        }
        // If the peer vanished between snapshot and lock (e.g., concurrent release/transfer),
        // release locks and fall through to the ownership-gated slow path.
    }

    let renew_targets = if let Some(targets) = fast_renew_targets {
        targets
    } else {
        let _ownership_gate = state.federation.lock_ownership().await;
        let snapshot = {
            let inner = lock_inner(&state)?;
            snapshot_inner(&inner)?
        };
        let matched_addrs: HashSet<String> = snapshot
            .matched_targets
            .iter()
            .map(|(addr, _)| addr.clone())
            .collect();

        // Offload blocking SQLite ownership claim and handle upsert off Tokio worker threads
        // while `peer_ownership_gate` serializes DB + in-memory ownership state.
        let store_arc = Arc::clone(&state.store);
        let matched_targets = snapshot.matched_targets;
        let active_principals = snapshot.active_principals;
        let offline_principals = snapshot.offline_principals;
        let preferred_for_db = preferred_name.clone();
        let insert_addr_for_db = insert_addr.clone();
        let insert_key_for_db = insert_handle_key.clone();
        let caller_id_for_db = caller_id.clone();
        let (resolved_handles, precomputed_handle, insert_owner_for_new, claimed_insert_addr) =
            tokio::task::spawn_blocking(move || {
                let mut store = store_arc
                    .lock()
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".to_string()))?;
                let (insert_owner, claimed_insert) = if matched_targets.is_empty() {
                    if !is_human {
                        match store
                            .claim_peer_ownership(&insert_addr_for_db, &caller_id_for_db, false, now)
                            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
                        {
                            postbox_store::ClaimPeerOutcome::Claimed
                            | postbox_store::ClaimPeerOutcome::AlreadyOwned => {
                                (caller_id_for_db.clone(), true)
                            }
                            postbox_store::ClaimPeerOutcome::OwnedByOther { .. } => {
                                return Err((
                                    StatusCode::FORBIDDEN,
                                    format!(
                                        "peer `{insert_addr_for_db}` is owned by another principal"
                                    ),
                                ));
                            }
                        }
                    } else {
                        let preserved = store
                            .lookup_peer_owner(&insert_addr_for_db)
                            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
                            .unwrap_or_else(|| caller_id_for_db.clone());
                        (preserved, false)
                    }
                } else {
                    (caller_id_for_db.clone(), false)
                };
                let mut map = HashMap::new();
                for (addr, owner) in &matched_targets {
                    let effective_owner = if owner.is_empty() {
                        if !is_human {
                            match store
                                .claim_peer_ownership(addr, &caller_id_for_db, false, now)
                                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
                            {
                                postbox_store::ClaimPeerOutcome::Claimed
                                | postbox_store::ClaimPeerOutcome::AlreadyOwned => {}
                                postbox_store::ClaimPeerOutcome::OwnedByOther { .. } => {
                                    return Err((
                                        StatusCode::FORBIDDEN,
                                        format!("peer `{addr}` is owned by another principal"),
                                    ));
                                }
                            }
                        }
                        caller_id_for_db.as_str()
                    } else {
                        owner.as_str()
                    };
                    let key = resolve_effective_principal_key(effective_owner, Some(addr));
                    let h = store
                        .upsert_agent_handle_reclaiming_with_offline(
                            &key,
                            preferred_for_db.as_deref(),
                            &active_principals,
                            &offline_principals,
                            now,
                        )
                        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
                    map.insert(addr.clone(), h);
                }
                let fallback = if let Some(existing) = map.get(&insert_addr_for_db) {
                    existing.clone()
                } else if matched_targets.is_empty() {
                    let effective_insert_key =
                        resolve_effective_principal_key(&insert_owner, Some(&insert_addr_for_db));
                    store
                        .upsert_agent_handle_reclaiming_with_offline(
                            &effective_insert_key,
                            preferred_for_db.as_deref(),
                            &active_principals,
                            &offline_principals,
                            now,
                        )
                        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
                } else {
                    map.values().next().cloned().unwrap_or_else(|| {
                        postbox_store::candidate_agent_handle(&insert_key_for_db, 0)
                    })
                };
                Ok::<(HashMap<String, String>, String, String, bool), (StatusCode, String)>((
                    map,
                    fallback,
                    insert_owner,
                    claimed_insert,
                ))
            })
            .await
            .map_err(|e| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("heartbeat sync task failed: {e}"),
                )
            })??;

        response_handle = precomputed_handle.clone();
        let mut updated_addrs: Vec<String> = Vec::new();
        // Lock in canonical `history -> inner` order.
        let mut history = history::lock(&state)?;
        let mut inner = lock_inner(&state)?;
        let mut newly_offline = false;
        for rec in inner.peers.values_mut() {
            if !matched_addrs.contains(&rec.address)
                && rec.status != PeerStatus::Offline
                && rec.tick(now, PEER_STALE_AFTER_SECS, PEER_OFFLINE_AFTER_SECS)
            {
                newly_offline = true;
            }
        }
        if newly_offline {
            inner.offline_epoch = inner.offline_epoch.wrapping_add(1);
        }
        let sync_epoch = inner.offline_epoch;
        let mut updated = false;
        let mut foreign_match = false;
        for rec in inner.peers.values_mut() {
            if peer_matches_liveness_target(rec, &resolved, exact_qualified) {
                if !is_human
                    && !rec.owner_principal_id.is_empty()
                    && rec.owner_principal_id != caller_id
                {
                    foreign_match = true;
                    continue;
                }
                if rec.owner_principal_id.is_empty() {
                    rec.owner_principal_id = caller_id.clone();
                }
                // Unlike display metadata, a capability never carries over to an older client.
                metadata_changed |= rec.forum_listing_changes(forum_opt_in);
                rec.forum_opt_in = forum_opt_in;
                rec.last_seen_at = now;
                rec.status = transition_peer_status(rec.status, PeerEvent::Heartbeat { now }, now);
                rec.rpc_idle = false;
                if let Some(new_cwd) = parsed
                    .cwd
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    rec.cwd = new_cwd.to_string();
                }
                if let Some(ref m) = incoming_model
                    && rec.model.as_deref() != Some(m.as_str())
                {
                    rec.model = Some(m.clone());
                    metadata_changed = true;
                }
                if let Some(ref h) = incoming_harness
                    && rec.harness.as_deref() != Some(h.as_str())
                {
                    rec.harness = Some(h.clone());
                    metadata_changed = true;
                }
                if let Some(ref l) = incoming_label
                    && rec.label.as_deref() != Some(l.as_str())
                {
                    rec.label = Some(l.clone());
                    metadata_changed = true;
                }
                response_label = rec.label.clone();
                response_model = rec.model.clone();
                response_harness = rec.harness.clone();
                let synced_this_peer = if let Some(new_h) = resolved_handles.get(&rec.address) {
                    if rec.handle != *new_h {
                        rec.handle = new_h.clone();
                        handle_changed = true;
                    }
                    response_handle = new_h.clone();
                    true
                } else {
                    response_handle = rec.handle.clone();
                    false
                };
                if synced_this_peer {
                    rec.last_handle_sync_epoch = sync_epoch;
                    rec.last_preferred_name = preferred_name.clone();
                    rec.last_db_touch_at = now;
                }
                updated_addrs.push(rec.address.clone());
                updated = true;
            }
        }
        if handle_changed {
            inner.offline_epoch = inner.offline_epoch.wrapping_add(1);
        }
        if !updated && foreign_match {
            return Err((
                StatusCode::FORBIDDEN,
                format!("peer `{resolved}` is owned by another principal"),
            ));
        }
        if !updated {
            let insert_authorized =
                is_human || claimed_insert_addr || matched_addrs.contains(&insert_addr);
            if !insert_authorized {
                return Err((
                    StatusCode::FORBIDDEN,
                    format!("peer `{insert_addr}` is owned by another principal"),
                ));
            }
            if inner
                .peers
                .get(&insert_addr)
                .is_some_and(|rec| rec.transport == PeerTransport::RemoteHttp)
            {
                return Err((
                    StatusCode::CONFLICT,
                    format!(
                        "peer `{insert_addr}` has a configured remote route; remove it via DELETE /api/peers/routes/{insert_addr} first"
                    ),
                ));
            }
            if inner.peers.len() >= MAX_TOTAL_PEERS {
                return Err((
                    StatusCode::TOO_MANY_REQUESTS,
                    format!("peer registry full (max {MAX_TOTAL_PEERS})"),
                ));
            }
            updated_addrs.push(insert_addr.clone());
            response_handle = precomputed_handle.clone();
            if incoming_model.is_some()
                || incoming_harness.is_some()
                || incoming_label.is_some()
                || forum_opt_in != ForumOptIn::Nobody
            {
                metadata_changed = true;
            }
            response_model = incoming_model.clone();
            response_harness = incoming_harness.clone();
            inner.peers.insert(
                insert_addr.clone(),
                FederatedPeerRecord {
                    address: insert_addr,
                    name: short_name.clone(),
                    machine: machine.clone(),
                    handle: precomputed_handle,
                    label: incoming_label,
                    owner_principal_id: insert_owner_for_new,
                    status: PeerStatus::Online,
                    rpc_idle: false,
                    forum_opt_in,
                    transport: PeerTransport::LocalUnix,
                    endpoint: None,
                    bearer_token: None,
                    cwd: parsed
                        .cwd
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(".")
                        .to_string(),
                    model: incoming_model,
                    harness: incoming_harness,
                    last_seen_at: now,
                    last_handle_sync_epoch: sync_epoch,
                    last_preferred_name: preferred_name.clone(),
                    last_db_touch_at: now,
                },
            );
        }
        let targets = history::targets(&inner, &updated_addrs);
        let renew_targets = collect_heartbeat_renew_targets(&inner, &updated_addrs);
        drop(inner);
        history.observe(&state, &targets, Observation::Heartbeat, now);
        renew_targets
    };
    let renewed_leases = auto_renew_peer_leases(
        &state,
        &renew_targets,
        &resolved,
        exact_qualified,
        now,
    )
    .await?;

    if handle_changed || metadata_changed {
        state.broadcast_peer_updated(now);
    }

    let mut resp_obj = serde_json::json!({
        "status": "online",
        "forum_listening": forum_opt_in != ForumOptIn::Nobody,
        "peer": resolved,
        "handle": response_handle,
        "last_seen_at": now,
        "renewed_leases": renewed_leases,
    });
    if is_work_left {
        resp_obj["work_left"] = true.into();
    }
    if let Some(m) = response_model {
        resp_obj["model"] = serde_json::Value::String(m);
    }
    if let Some(h) = response_harness {
        resp_obj["harness"] = serde_json::Value::String(h);
    }
    if let Some(l) = response_label {
        resp_obj["label"] = serde_json::Value::String(l);
    }
    Ok(Json(resp_obj))
}

async fn prepare_disconnect_insert(
    state: &AppState,
    resolved: &str,
    insert_addr: &str,
    caller_id: &str,
    is_human: bool,
    now: u64,
) -> Result<(String, String), (StatusCode, String)> {
    let store_arc = Arc::clone(&state.store);
    let resolved = resolved.to_string();
    let insert_addr = insert_addr.to_string();
    let caller_id = caller_id.to_string();
    tokio::task::spawn_blocking(move || {
        let exact_qualified = resolved.contains('@');
        let mut store = store_arc
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".to_string()))?;
        let existing_owner = store
            .lookup_peer_owner(&insert_addr)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        if !is_human
            && existing_owner
                .as_deref()
                .is_some_and(|owner| owner != caller_id)
        {
            return Err((
                StatusCode::FORBIDDEN,
                format!("peer `{resolved}` is owned by another principal"),
            ));
        }
        if !is_human && exact_qualified {
            match store
                .claim_peer_ownership(&insert_addr, &caller_id, false, now)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
            {
                postbox_store::ClaimPeerOutcome::Claimed
                | postbox_store::ClaimPeerOutcome::AlreadyOwned => {}
                postbox_store::ClaimPeerOutcome::OwnedByOther { .. } => {
                    return Err((
                        StatusCode::FORBIDDEN,
                        format!("peer `{insert_addr}` is owned by another principal"),
                    ));
                }
            }
        }
        let insert_owner = if is_human {
            existing_owner.unwrap_or_else(|| caller_id.clone())
        } else {
            caller_id
        };
        let insert_handle_key = resolve_effective_principal_key(&insert_owner, Some(&insert_addr));
        let handle = store
            .ensure_handle(&insert_handle_key, "agent", now)
            .unwrap_or_else(|_| postbox_store::candidate_agent_handle(&insert_handle_key, 0));
        Ok((handle, insert_owner))
    })
    .await
    .map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("disconnect prepare task failed: {e}"),
        )
    })?
}

/// `POST /api/peers/disconnect` (authenticated): marks caller's peer `Offline` immediately
/// and sweeps liveness so every agent waiting on this peer wakes up with `peer_offline`.
pub(super) async fn disconnect_peer(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let principal = require_relay_principal_with(&state, &headers, cached.as_ref())?;
    let parsed = parse_optional_liveness_body(&body)?;
    let (resolved, short_name, machine) = resolve_liveness_peer(&state, &principal, &parsed)?;
    let (is_human, caller_id) = match &principal {
        Principal::Human { id } => (true, id.clone()),
        Principal::Agent { id } => (false, id.clone()),
        Principal::Public => return Err((StatusCode::UNAUTHORIZED, "bearer token required".into())),
    };
    let now = now_secs();
    let insert_addr = if resolved.contains('@') {
        resolved.clone()
    } else {
        format!("{short_name}@{machine}")
    };
    let exact_qualified = resolved.contains('@');

    let listener_removed = {
        let _ownership_gate = state.federation.lock_ownership().await;
        addresses::release(&state, &principal, &headers, &resolved)?;
        // Check `federation.inner` before any SQLite lock so full registries, foreign peers,
        // remote-only routes, and disconnects of existing peers avoid unneeded or spurious SQLite writes.
        let mut insert_prep: Option<(String, String)> = {
            let (has_owned_match, has_local_match, has_remote_match) = {
                let inner = lock_inner(&state)?;
                let owned = precheck_liveness_peers(
                    &inner,
                    &resolved,
                    exact_qualified,
                    &caller_id,
                    is_human,
                )?;
                let mut local_match = false;
                let mut remote_match = false;
                for rec in inner.peers.values() {
                    if peer_matches_liveness_target(rec, &resolved, exact_qualified) {
                        if rec.transport == PeerTransport::RemoteHttp {
                            remote_match = true;
                        } else {
                            local_match = true;
                        }
                    }
                }
                (owned, local_match, remote_match)
            };
            if !has_local_match && has_remote_match {
                return Err((
                    StatusCode::CONFLICT,
                    format!(
                        "remote route `{resolved}` cannot be disconnected; remove via DELETE /api/peers/routes/<peer>"
                    ),
                ));
            }
            if has_owned_match {
                None
            } else {
                Some(
                    prepare_disconnect_insert(
                        &state,
                        &resolved,
                        &insert_addr,
                        &caller_id,
                        is_human,
                        now,
                    )
                    .await?,
                )
            }
        };

        enum DisconnectStep {
            Done { listener_removed: bool },
            NeedsInsertPrep,
        }
        loop {
            let step = {
                // Lock in canonical `history -> inner` order; guards stay strictly out of scope across `.await`.
                let mut history = history::lock(&state)?;
                let mut inner = lock_inner(&state)?;
                let mut updated_addrs: Vec<String> = Vec::new();
                let mut listener_removed = false;
                let mut updated = false;
                let mut foreign_match = false;
                let mut remote_match = false;
                for rec in inner.peers.values_mut() {
                    if peer_matches_liveness_target(rec, &resolved, exact_qualified) {
                        if rec.transport == PeerTransport::RemoteHttp {
                            if exact_qualified {
                                return Err((
                                    StatusCode::CONFLICT,
                                    format!(
                                        "remote route `{resolved}` cannot be disconnected; remove via DELETE /api/peers/routes/{resolved}"
                                    ),
                                ));
                            }
                            remote_match = true;
                            continue;
                        }
                        if !is_human
                            && !rec.owner_principal_id.is_empty()
                            && rec.owner_principal_id != caller_id
                        {
                            foreign_match = true;
                            continue;
                        }
                        rec.status = transition_peer_status(rec.status, PeerEvent::Disconnect, now);
                        rec.rpc_idle = false;
                        listener_removed |= rec.forum_opt_in != ForumOptIn::Nobody;
                        rec.forum_opt_in = ForumOptIn::Nobody;
                        updated_addrs.push(rec.address.clone());
                        updated = true;
                    }
                }
                if !updated && foreign_match {
                    return Err((
                        StatusCode::FORBIDDEN,
                        format!("peer `{resolved}` is owned by another principal"),
                    ));
                }
                if !updated && remote_match {
                    return Err((
                        StatusCode::CONFLICT,
                        format!(
                            "remote route `{resolved}` cannot be disconnected; remove via DELETE /api/peers/routes/<peer>"
                        ),
                    ));
                }
                if !updated {
                    if inner.peers.len() >= MAX_TOTAL_PEERS {
                        return Err((
                            StatusCode::TOO_MANY_REQUESTS,
                            format!("peer registry full (max {MAX_TOTAL_PEERS})"),
                        ));
                    }
                    if let Some((precomputed_handle, insert_owner_for_new)) = insert_prep.take() {
                        updated_addrs.push(insert_addr.clone());
                        inner.peers.insert(
                            insert_addr.clone(),
                            FederatedPeerRecord {
                                address: insert_addr.clone(),
                                name: short_name.clone(),
                                machine: machine.clone(),
                                handle: precomputed_handle,
                                label: None,
                                owner_principal_id: insert_owner_for_new,
                                status: PeerStatus::Offline,
                                rpc_idle: false,
                                forum_opt_in: ForumOptIn::Nobody,
                                transport: PeerTransport::LocalUnix,
                                endpoint: None,
                                bearer_token: None,
                                cwd: ".".to_string(),
                                model: None,
                                harness: None,
                                last_seen_at: now,
                                last_handle_sync_epoch: 0,
                                last_preferred_name: None,
                                last_db_touch_at: 0,
                            },
                        );
                        inner.offline_epoch = inner.offline_epoch.wrapping_add(1);
                        let targets = history::targets(&inner, &updated_addrs);
                        drop(inner);
                        history.observe(&state, &targets, Observation::Disconnect, now);
                        DisconnectStep::Done { listener_removed }
                    } else {
                        DisconnectStep::NeedsInsertPrep
                    }
                } else {
                    inner.offline_epoch = inner.offline_epoch.wrapping_add(1);
                    let targets = history::targets(&inner, &updated_addrs);
                    drop(inner);
                    history.observe(&state, &targets, Observation::Disconnect, now);
                    DisconnectStep::Done { listener_removed }
                }
            };
            match step {
                DisconnectStep::Done { listener_removed } => break listener_removed,
                DisconnectStep::NeedsInsertPrep => {
                    insert_prep = Some(
                        prepare_disconnect_insert(
                            &state,
                            &resolved,
                            &insert_addr,
                            &caller_id,
                            is_human,
                            now,
                        )
                        .await?,
                    );
                }
            }
        }
    };

    if listener_removed {
        state.broadcast_peer_updated(now);
    }
    let failed = state.sweep_liveness(now).await;
    Ok(Json(serde_json::json!({
        "status": "offline",
        "peer": resolved,
        "failed_asks": failed.len(),
        "at": now,
    })))
}

/// `DELETE /api/peers/routes/{peer}` (human-only): remove a durable `RemoteHttp` route from
/// SQLite and the in-memory registry, failing pending asks targeting that address immediately.
pub(super) async fn remove_remote_route(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    AxumPath(peer): AxumPath<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let _caller = require_human_with(&state, &headers, cached.as_ref())?;
    let (address, _, _) = parse_peer_identity(Some(&peer), None, None)?;
    let now = now_secs();
    let (removed_db, removed_mem, failed_asks) = {
        let _ownership_gate = state.federation.lock_ownership().await;
        let removed_db = {
            let mut store = state
                .store
                .lock()
                .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
            store
                .remove_remote_route(&address)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        };
        let mut inner = lock_inner(&state)?;
        let removed = if inner
            .peers
            .get(&address)
            .is_some_and(|rec| rec.transport == PeerTransport::RemoteHttp)
        {
            inner.peers.remove(&address);
            true
        } else {
            false
        };
        let failed = if removed_db || removed {
            state.liveness.fail_pending_asks_for_target(
                &address,
                AskFailureReason::PeerOffline,
                now,
            )
        } else {
            Vec::new()
        };
        (removed_db, removed, failed)
    };
    if !removed_db && !removed_mem {
        return Err((
            StatusCode::NOT_FOUND,
            format!("no remote route configured for `{address}`"),
        ));
    }
    for ev in &failed_asks {
        state.publish_ask_failed(
            ev.ask_id.clone(),
            ev.asker.clone(),
            ev.target.clone(),
            &ev.reason,
            now,
        );
    }
    state.broadcast_peer_updated(now);
    Ok(Json(serde_json::json!({
        "removed": true,
        "peer": address,
        "failed_asks": failed_asks.len(),
    })))
}

fn collect_heartbeat_renew_targets(
    inner: &super::state::FederationInner,
    updated_addrs: &[String],
) -> Vec<(String, String)> {
    updated_addrs
        .iter()
        .filter_map(|addr| {
            inner
                .peers
                .get(addr)
                .filter(|rec| !rec.owner_principal_id.is_empty())
                .map(|rec| (rec.address.clone(), rec.owner_principal_id.clone()))
        })
        .collect()
}

fn heartbeat_lease_owner_keys(
    targets: &[(String, String)],
    resolved: &str,
    exact_qualified: bool,
) -> HashSet<String> {
    let mut owners = HashSet::new();
    for (addr, owner_pid) in targets {
        if owner_pid.is_empty() {
            continue;
        }
        owners.insert(resolve_effective_principal_key(owner_pid, Some(addr)));
        if !exact_qualified {
            owners.insert(resolve_effective_principal_key(owner_pid, Some(resolved)));
        }
        if principal_matches_peer(owner_pid, addr) || resolved == owner_pid {
            owners.insert(owner_pid.clone());
        }
    }
    owners
}

async fn auto_renew_peer_leases(
    state: &Arc<AppState>,
    targets: &[(String, String)],
    resolved: &str,
    exact_qualified: bool,
    now: u64,
) -> Result<usize, (StatusCode, String)> {
    let owners = heartbeat_lease_owner_keys(targets, resolved, exact_qualified);
    if owners.is_empty() {
        return Ok(0);
    }
    if let Some(ref pool) = state.read_pool {
        let owners_read = owners.clone();
        let has_any = state
            .run_read(
                |msg| (StatusCode::INTERNAL_SERVER_ERROR, msg.into()),
                move |store| {
                    store
                        .has_renewable_leases(&owners_read, now)
                        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
                },
            )
            .await?;
        if !has_any {
            let _ = pool;
            return Ok(0);
        }
    }
    let store_arc = Arc::clone(&state.store);
    tokio::task::spawn_blocking(move || {
        let mut store = store_arc
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".to_string()))?;
        store
            .renew_active_leases(&owners, now)
            .map(|list| list.len())
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("lease renewal task failed: {e}")))?
}

#[derive(Deserialize)]
pub(super) struct PeerReleaseBody {
    #[serde(default)]
    peer: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    machine: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct PeerTransferBody {
    #[serde(default)]
    peer: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    machine: Option<String>,
    #[serde(alias = "owner_principal_id", alias = "new_owner")]
    principal_id: String,
}

fn validate_owner_principal(raw: &str) -> Result<String, (StatusCode, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 || trimmed.chars().any(char::is_control) {
        return Err((
            StatusCode::BAD_REQUEST,
            "principal_id must be 1..=128 non-control characters".into(),
        ));
    }
    Ok(trimmed.to_string())
}

/// `POST /api/peers/release` (human-only): release durable and in-memory ownership of a local peer
/// address, purge any queued inbox messages for the previous owner, and fail pending asks to it.
pub(super) async fn release_peer(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    Json(body): Json<PeerReleaseBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let _caller = require_human_with(&state, &headers, cached.as_ref())?;
    let (address, _, _) = parse_peer_identity(
        body.peer.as_deref(),
        body.name.as_deref(),
        body.machine.as_deref(),
    )?;
    let now = now_secs();
    let (db_outcome, removed_mem, mem_owner, failed_asks) = {
        let _ownership_gate = state.federation.lock_ownership().await;
        {
            let inner = lock_inner(&state)?;
            if inner
                .peers
                .get(&address)
                .is_some_and(|rec| rec.transport == PeerTransport::RemoteHttp)
            {
                return Err((
                    StatusCode::CONFLICT,
                    format!(
                        "remote route `{address}` cannot be released; remove via DELETE /api/peers/routes/{address}"
                    ),
                ));
            }
        }
        let store_arc = Arc::clone(&state.store);
        let addr_for_db = address.clone();
        let db_outcome = tokio::task::spawn_blocking(move || {
            let mut store = store_arc
                .lock()
                .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".to_string()))?;
            if store
                .get_remote_route(&addr_for_db)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
                .is_some()
            {
                return Err((
                    StatusCode::CONFLICT,
                    format!(
                        "remote route `{addr_for_db}` cannot be released; remove via DELETE /api/peers/routes/{addr_for_db}"
                    ),
                ));
            }
            store
                .release_peer_ownership(&addr_for_db)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("peer release task failed: {e}")))??;

        addresses::forget(&state, &address)?;
        let db_released = matches!(db_outcome, postbox_store::ReleasePeerOutcome::Released { .. });
        let _inbox_gate = state.inbox_gate.lock().await;
        let mut history = history::lock(&state)?;
        let mut inner = lock_inner(&state)?;
        if inner
            .peers
            .get(&address)
            .is_some_and(|rec| rec.transport == PeerTransport::RemoteHttp)
        {
            return Err((
                StatusCode::CONFLICT,
                format!(
                    "remote route `{address}` cannot be released; remove via DELETE /api/peers/routes/{address}"
                ),
            ));
        }
        let removed = inner.peers.remove(&address);
        let (removed_mem, mem_owner, hist_target) = match removed {
            Some(rec) => {
                inner.offline_epoch = inner.offline_epoch.wrapping_add(1);
                let owner = (!rec.owner_principal_id.is_empty()).then_some(rec.owner_principal_id);
                let target = (rec.status != PeerStatus::Offline).then_some((rec.address, rec.handle));
                (true, owner, target)
            }
            None => (false, None, None),
        };
        let failed = if removed_mem || db_released {
            inner.inboxes.remove(&address);
            state.liveness.fail_pending_asks_for_target(
                &address,
                AskFailureReason::PeerOffline,
                now,
            )
        } else {
            Vec::new()
        };
        drop(inner);
        if let Some(target) = hist_target {
            history.observe(&state, &[target], Observation::Disconnect, now);
        }
        (db_outcome, removed_mem, mem_owner, failed)
    };

    let previous_owner = match db_outcome {
        postbox_store::ReleasePeerOutcome::Released { previous_owner, .. } => Some(previous_owner),
        postbox_store::ReleasePeerOutcome::NotOwned { .. } => mem_owner,
    };
    if previous_owner.is_none() && !removed_mem {
        return Err((
            StatusCode::NOT_FOUND,
            format!("no peer ownership found for `{address}`"),
        ));
    }
    for ev in &failed_asks {
        state.publish_ask_failed(
            ev.ask_id.clone(),
            ev.asker.clone(),
            ev.target.clone(),
            &ev.reason,
            now,
        );
    }
    state.broadcast_peer_updated(now);
    Ok(Json(serde_json::json!({
        "released": true,
        "peer": address,
        "previous_owner": previous_owner,
        "failed_asks": failed_asks.len(),
    })))
}

/// `POST /api/peers/transfer` (human-only): transfer durable and in-memory ownership of a local
/// peer address to `principal_id`. When ownership changes, tears down the prior owner's live peer
/// record, records disconnect history, purges queued inbox messages, and fails pending asks.
pub(super) async fn transfer_peer(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    Json(body): Json<PeerTransferBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let _caller = require_human_with(&state, &headers, cached.as_ref())?;
    let (address, _, _) = parse_peer_identity(
        body.peer.as_deref(),
        body.name.as_deref(),
        body.machine.as_deref(),
    )?;
    let new_owner = validate_owner_principal(&body.principal_id)?;
    let now = now_secs();
    let (address, db_previous, new_owner, mem_previous, torn_down, failed_asks) = {
        let _ownership_gate = state.federation.lock_ownership().await;
        {
            let inner = lock_inner(&state)?;
            if inner
                .peers
                .get(&address)
                .is_some_and(|rec| rec.transport == PeerTransport::RemoteHttp)
            {
                return Err((
                    StatusCode::CONFLICT,
                    format!(
                        "remote route `{address}` cannot be transferred; remove via DELETE /api/peers/routes/{address}"
                    ),
                ));
            }
        }
        let store_arc = Arc::clone(&state.store);
        let addr_for_db = address.clone();
        let owner_for_db = new_owner.clone();
        let postbox_store::TransferPeerOutcome::Transferred {
            address,
            previous_owner: db_previous,
            new_owner,
        } = tokio::task::spawn_blocking(move || {
            let mut store = store_arc
                .lock()
                .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".to_string()))?;
            if store
                .get_remote_route(&addr_for_db)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
                .is_some()
            {
                return Err((
                    StatusCode::CONFLICT,
                    format!(
                        "remote route `{addr_for_db}` cannot be transferred; remove via DELETE /api/peers/routes/{addr_for_db}"
                    ),
                ));
            }
            store
                .transfer_peer_ownership(&addr_for_db, &owner_for_db, now)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("peer transfer task failed: {e}")))??;

        let _inbox_gate = state.inbox_gate.lock().await;
        let mut history = history::lock(&state)?;
        let mut inner = lock_inner(&state)?;
        if inner
            .peers
            .get(&address)
            .is_some_and(|rec| rec.transport == PeerTransport::RemoteHttp)
        {
            return Err((
                StatusCode::CONFLICT,
                format!(
                    "remote route `{address}` cannot be transferred; remove via DELETE /api/peers/routes/{address}"
                ),
            ));
        }
        let mem_prev = inner.peers.get(&address).and_then(|rec| {
            (!rec.owner_principal_id.is_empty()).then(|| rec.owner_principal_id.clone())
        });
        let owner_changed = db_previous.as_deref() != Some(new_owner.as_str())
            || mem_prev.as_deref().is_some_and(|cur| cur != new_owner.as_str());
        let (torn_down, hist_target, failed_asks) = if owner_changed {
            addresses::forget(&state, &address)?;
            let removed = inner.peers.remove(&address);
            inner.inboxes.remove(&address);
            let (removed_mem, hist_target) = match removed {
                Some(rec) => {
                    inner.offline_epoch = inner.offline_epoch.wrapping_add(1);
                    let target =
                        (rec.status != PeerStatus::Offline).then_some((rec.address, rec.handle));
                    (true, target)
                }
                None => (false, None),
            };
            let failed = state.liveness.fail_pending_asks_for_target(
                &address,
                AskFailureReason::PeerOffline,
                now,
            );
            (removed_mem, hist_target, failed)
        } else {
            (false, None, Vec::new())
        };
        drop(inner);
        if let Some(target) = hist_target {
            history.observe(&state, &[target], Observation::Disconnect, now);
        }
        (address, db_previous, new_owner, mem_prev, torn_down, failed_asks)
    };
    for ev in &failed_asks {
        state.publish_ask_failed(
            ev.ask_id.clone(),
            ev.asker.clone(),
            ev.target.clone(),
            &ev.reason,
            now,
        );
    }
    if torn_down {
        state.broadcast_peer_updated(now);
    }
    let previous_owner = db_previous.or(mem_previous);
    Ok(Json(serde_json::json!({
        "transferred": true,
        "peer": address,
        "previous_owner": previous_owner,
        "owner_principal_id": new_owner,
        "failed_asks": failed_asks.len(),
    })))
}
