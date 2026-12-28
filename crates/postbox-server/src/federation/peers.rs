use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use postbox_core::rpc::{PeerInfo, PeerMessage};
use postbox_core::Principal;
use serde::Deserialize;

use crate::events::ResponseEventKind;
use crate::{now_secs, AppState};

use super::auth::CachedAuth;
use super::history::{self, Observation};
use super::state::MAX_TOTAL_PEERS;
use super::types::{
    transition_peer_status, FederatedPeerRecord, PeerEvent, PeerStatus, PeerTransport, PeerView,
    RelayMessage,
};
use super::validation::{
    extract_peer_harness, extract_peer_model, lock_inner, lookup_durable_peer_owner,
    parse_peer_identity, principal_matches_peer, principal_owns_peer, require_relay_principal_with,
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
    let (went_offline, listening_owner) = if let Some(rec) = inner.peers.get_mut(address) {
        let off = rec.tick(now, PEER_STALE_AFTER_SECS, PEER_OFFLINE_AFTER_SECS);
        let owner = rec
            .forum_listening()
            .then(|| rec.owner_principal_id.clone());
        (off, owner)
    } else {
        (false, None)
    };
    if went_offline {
        inner.offline_epoch = inner.offline_epoch.wrapping_add(1);
    }
    if let Some(owner) = listening_owner {
        return Ok(owner);
    }
    Err((
        StatusCode::CONFLICT,
        "peer is not listening for forum replies".into(),
    ))
}

pub(super) fn prune_expired_offline_peers(
    inner: &mut super::state::FederationInner,
    now: u64,
) -> Vec<String> {
    let mut expired = Vec::new();
    let mut any_went_offline = false;
    for rec in inner.peers.values_mut() {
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
        let status = transition_peer_status(
            rec.status,
            PeerEvent::Tick {
                last_seen_at: rec.last_seen_at,
                stale_after: PEER_STALE_AFTER_SECS,
                offline_after: PEER_OFFLINE_AFTER_SECS,
            },
            now,
        );
        let key = resolve_effective_principal_key(&rec.owner_principal_id, Some(&rec.address));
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

/// Append all non-offline local Unix-socket broker peers to `active_principals` after ticking TTLs.
/// Caller must NOT hold `federation.inner` or `state.store`.
async fn append_active_broker_principals(
    state: &AppState,
    active: &mut HashSet<String>,
    now: u64,
) {
    let mut b = state.broker.lock().await;
    b.tick_peers(now, PEER_STALE_AFTER_SECS, PEER_OFFLINE_AFTER_SECS);
    for p in b.peers.values() {
        if crate::broker_peer_status(&p.status) != PeerStatus::Offline {
            let addr = if p.name.contains('@') {
                p.name.clone()
            } else {
                format!("{}@{}", p.name, p.machine)
            };
            active.insert(addr);
        }
    }
}

fn evict_oldest_offline_peer(inner: &mut super::state::FederationInner) -> Option<String> {
    let victim = inner
        .peers
        .values()
        .filter(|rec| rec.status == PeerStatus::Offline)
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
    endpoint: Option<String>,
    #[serde(default)]
    bearer_token: Option<String>,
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

/// Queue a relay message and build the same journal payload for local and
/// forwarded traffic. A send's correlation ID does not make it an ask.
pub(super) async fn deliver_local_message(
    state: &AppState,
    msg: RelayMessage,
) -> Result<ResponseEventKind, (StatusCode, String)> {
    let mut broker = state.broker.lock().await;
    enqueue_local_message(state, &mut broker, msg)
}

/// For asks, keep the broker guard until publication. A responder must not
/// poll either inbox before the pending ask is in the journal.
pub(super) fn enqueue_local_message(
    state: &AppState,
    b: &mut crate::LocalBroker,
    msg: RelayMessage,
) -> Result<ResponseEventKind, (StatusCode, String)> {
    let ask_id = (msg.kind == "ask").then(|| msg.correlation_id.clone());
    // Read the cached names only: the broker guard is held, so do not lock the store here.
    let (from_handle, from_label) = state.federation.lookup_peer_names(&msg.from);
    let event = ResponseEventKind::PeerMessage {
        message_id: msg.id.clone(),
        from: msg.from.clone(),
        from_handle: from_handle.map(Box::from),
        from_label: from_label.map(Box::from),
        to: msg.to.clone(),
        text: msg.text.clone(),
        thread_id: msg.thread_id.clone(),
        ask_id: ask_id.clone(),
    };
    let durable_to_owner = lookup_durable_peer_owner(state, &msg.to).ok().flatten();
    let mut inner = lock_inner(state)?;
    inner.push_inbox(msg.to.clone(), msg.clone());
    if let Some((short_name, msg_machine)) = msg.to.split_once('@')
        && let Some(bp) = b.peers.get(short_name)
        && bp.machine == msg_machine
    {
        let to_owner = inner
            .peers
            .get(&msg.to)
            .map(|r| r.owner_principal_id.as_str())
            .or(durable_to_owner.as_deref());
        let broker_owner = b.peer_owners.get(short_name).map(String::as_str);
        // Bridge qualified `name@machine` traffic into a short-name broker inbox ONLY when
        // the target address has no recorded owner (pure local Unix-socket peer) or matches
        // the broker peer's authenticated owner principal.
        if to_owner.is_none() || broker_owner == to_owner {
            b.push_inbox(
                short_name.to_string(),
                PeerMessage {
                    id: msg.id,
                    from: msg.from,
                    to: msg.to,
                    text: msg.text,
                    thread_id: msg.thread_id,
                    ask_id,
                    at: msg.at,
                },
            );
        }
    }
    Ok(event)
}

/// The socket inbox and the HTTP inbox can be aliases of the same message.
/// Both enqueue and drain take the broker lock first, with no await between
/// queue mutations. Message IDs preserve unrelated traffic on each alias.
pub(crate) async fn drain_inboxes(
    state: &AppState,
    peer: &str,
    transport: InboxTransport,
) -> Result<(Vec<RelayMessage>, Vec<PeerMessage>), (StatusCode, String)> {
    let mut broker = state.broker.lock().await;
    let mut inner = lock_inner(state)?;
    let relay: Vec<RelayMessage> = match transport {
        InboxTransport::Socket => Vec::new(),
        InboxTransport::Http => inner
            .inboxes
            .remove(peer)
            .map(Vec::from)
            .unwrap_or_default(),
    };
    if let Some((short, _)) = peer.split_once('@')
        && let Some(queue) = broker.inboxes.get_mut(short)
        && !relay.is_empty()
    {
        let taken: HashSet<_> = relay.iter().map(|m| &m.id).collect();
        queue.retain(|m| !taken.contains(&m.id));
    }
    let local: Vec<_> = broker
        .inboxes
        .remove(peer)
        .map(Vec::from)
        .unwrap_or_default();
    let mut bridged = HashMap::<&str, HashSet<&str>>::new();
    for msg in &local {
        if msg.to != peer {
            bridged.entry(&msg.to).or_default().insert(&msg.id);
        }
    }
    for (address, taken) in bridged {
        if let Some(queue) = inner.inboxes.get_mut(address) {
            queue.retain(|m| !taken.contains(m.id.as_str()));
        }
    }
    let now = now_secs();
    let expired_remote = inner.sweep_stale_remote_replies(now);
    drop(inner);
    drop(broker);
    state.liveness.record_remote_expired(&expired_remote, now);
    // A reply to an ask that ended gets 404, so the ask is no work for its target.
    let open = |ask_id: &str| !state.liveness.has_ended(ask_id);
    Ok((
        relay
            .into_iter()
            .filter(|m| m.kind != "ask" || open(&m.correlation_id))
            .collect(),
        local
            .into_iter()
            .filter(|m| m.ask_id.as_deref().is_none_or(open))
            .collect(),
    ))
}

pub(crate) enum InboxTransport {
    Socket,
    Http,
}

#[derive(serde::Serialize)]
pub(super) struct RegisteredPeer {
    #[serde(flatten)]
    peer: PeerView,
    event_seq: u64,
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
    // Older clients can wake on a reply but cannot confirm pickup.
    let forum_opt_in = !is_human && body.forum_listening && body.forum_receipts;
    let (address, name, machine) = parse_peer_identity(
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
            Some(validate_endpoint_with(
                ep,
                state.federation.allows_local_federation(),
            )?)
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
    let now = now_secs();
    let handle_key = resolve_effective_principal_key(&caller_id, Some(&address));
    let preferred_name = crate::extract_preferred_name(&headers, body.display_name.as_deref());
    let incoming_label = preferred_name.as_deref().and_then(postbox_store::sanitize_agent_label);
    // Snapshot active & explicitly offline peers under `federation.inner`, drop, then include live broker peers before locking `store`.
    let (mut active_principals, offline_principals) = {
        let inner = lock_inner(&state)?;
        if let Some(existing) = inner.peers.get(&address) {
            if !is_human && existing.owner_principal_id != caller_id {
                return Err((
                    StatusCode::FORBIDDEN,
                    format!("peer `{address}` is owned by another principal"),
                ));
            }
        } else if inner.peers.len() >= MAX_TOTAL_PEERS
            && !inner.peers.values().any(|rec| {
                transition_peer_status(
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
        let (mut active, mut offline) = collect_active_and_offline_principals(&inner, now);
        active.insert(handle_key.clone());
        offline.remove(&handle_key);
        (active, offline)
    };
    append_active_broker_principals(&state, &mut active_principals, now).await;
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
        // Lock in canonical `broker -> history -> inner` order so federation and broker update atomically.
        let mut b = state.broker.lock().await;
        let mut history = history::lock(&state)?;
        let mut inner = lock_inner(&state)?;
        evicted.extend(prune_expired_offline_peers(&mut inner, now));
        let (next_model, next_harness, next_label) = if let Some(existing) = inner.peers.get(&address) {
            if !is_human && existing.owner_principal_id != caller_id {
                return Err((
                    StatusCode::FORBIDDEN,
                    format!("peer `{address}` is owned by another principal"),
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
                || forum_opt_in
            {
                metadata_changed = true;
            }
            (incoming_model, incoming_harness, incoming_label)
        };
        let next_status = inner
            .peers
            .get(&address)
            .map(|p| transition_peer_status(p.status, PeerEvent::Heartbeat { now }, now))
            .unwrap_or(PeerStatus::Online);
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
            forum_opt_in,
            transport,
            endpoint,
            bearer_token: body.bearer_token,
            cwd: cwd.clone(),
            model: next_model,
            harness: next_harness,
            last_seen_at: now,
            last_handle_sync_epoch: sync_epoch,
            last_preferred_name: preferred_name.clone(),
            last_db_touch_at: now,
        };
        let view = rec.view(existing_last_activity);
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
        // Mirror local peer registration and evictions into LocalBroker atomically under both locks.
        for addr in &evicted {
            b.peers.remove(addr);
            b.peer_owners.remove(addr);
        }
        if transport == PeerTransport::LocalUnix {
            if !b.peers.contains_key(&address) && b.peers.len() >= crate::MAX_TOTAL_PEERS
                && let Some(victim) = b
                    .peers
                    .values()
                    .filter(|p| crate::broker_peer_status(&p.status) == PeerStatus::Offline)
                    .min_by_key(|p| p.last_seen_at)
                    .map(|p| p.id.clone())
            {
                b.peers.remove(&victim);
                b.peer_owners.remove(&victim);
            }
            if b.peers.contains_key(&address) || b.peers.len() < crate::MAX_TOTAL_PEERS {
                b.peers.insert(
                    address.clone(),
                    PeerInfo {
                        id: address.clone(),
                        name,
                        machine,
                        status: "online".into(),
                        cwd,
                        last_seen_at: now,
                    },
                );
                b.peer_owners.insert(address.clone(), owner_for_evict);
            }
        }
        drop(inner);
        drop(b);
        history.observe(
            &state,
            &[(address, assigned_handle)],
            Observation::Register,
            now,
        );
        view
    };

    if !evicted.is_empty() {
        append_active_broker_principals(&state, &mut post_evict_active, now).await;
        if let Ok(store) = state.store.lock()
            && let Err(e) = store.prune_unreferenced_ephemeral_handles(
                &post_evict_active,
                PEER_PRUNE_AFTER_SECS,
                now,
            )
        {
            tracing::warn!("ephemeral handle prune in register_peer failed: {e}");
        }
    }

    if handle_changed || metadata_changed {
        state.broadcast_peer_updated(now);
    }

    Ok(Json(RegisteredPeer { peer: view, event_seq }))
}

pub(super) async fn list_peers(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<PeerView>>, (StatusCode, String)> {
    let now = now_secs();
    let mut views_by_addr: HashMap<String, PeerView> = HashMap::new();
    let mut owners_by_addr: HashMap<String, String> = HashMap::new();

    // 1. Snapshot registered peers and local Unix-socket broker peers atomically in canonical
    // `broker -> federation.inner` lock order, ticking TTLs and pruning expired offline entries.
    let (expired_any, active_principals, broker_peers) = {
        let mut b = state.broker.lock().await;
        let mut inner = lock_inner(&state)?;
        let expired_fed = prune_expired_offline_peers(&mut inner, now);
        for addr in &expired_fed {
            b.peers.remove(addr);
            b.peer_owners.remove(addr);
        }
        let expired_broker = b.tick_and_prune_peers(
            now,
            PEER_STALE_AFTER_SECS,
            PEER_OFFLINE_AFTER_SECS,
            PEER_PRUNE_AFTER_SECS,
        );
        for rec in inner.peers.values() {
            if let Some(bp) = b.peers.get_mut(&rec.address) {
                bp.status = match rec.status {
                    PeerStatus::Offline => "offline".into(),
                    PeerStatus::Stale => "stale".into(),
                    PeerStatus::Online => {
                        if bp.status == "idle" {
                            "idle".into()
                        } else {
                            "online".into()
                        }
                    }
                };
            }
            owners_by_addr.insert(rec.address.clone(), rec.owner_principal_id.clone());
            views_by_addr.insert(rec.address.clone(), rec.view(None));
        }
        let expired_any = !expired_fed.is_empty() || !expired_broker.is_empty();
        let mut active = if expired_any {
            collect_active_principals(&inner, now)
        } else {
            HashSet::new()
        };
        if expired_any {
            for p in b.peers.values() {
                if crate::broker_peer_status(&p.status) != PeerStatus::Offline {
                    let addr = if p.name.contains('@') {
                        p.name.clone()
                    } else {
                        format!("{}@{}", p.name, p.machine)
                    };
                    active.insert(addr);
                }
            }
        }
        let broker_peers: Vec<PeerInfo> = b.peers.values().cloned().collect();
        (expired_any, active, broker_peers)
    };

    // 2. Query `handles.last_activity_at` (and ensure handles for broker-only peers) under `state.store` alone.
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
        for p in broker_peers {
            let addr = if p.name.contains('@') {
                p.name.clone()
            } else {
                format!("{}@{}", p.name, p.machine)
            };
            views_by_addr.entry(addr.clone()).or_insert_with(|| {
                let status = transition_peer_status(
                    crate::broker_peer_status(&p.status),
                    PeerEvent::Tick {
                        last_seen_at: p.last_seen_at,
                        stale_after: PEER_STALE_AFTER_SECS,
                        offline_after: PEER_OFFLINE_AFTER_SECS,
                    },
                    now,
                );
                let handle = store
                    .ensure_handle(&addr, "agent", now)
                    .unwrap_or_else(|_| postbox_store::candidate_agent_handle(&addr, 0));
                PeerView {
                    address: addr,
                    name: p.name,
                    machine: p.machine,
                    handle,
                    label: None,
                    status,
                    forum_listening: false,
                    transport: PeerTransport::LocalUnix,
                    endpoint: None,
                    cwd: p.cwd,
                    model: None,
                    harness: None,
                    last_seen_at: p.last_seen_at,
                    last_activity_at: None,
                }
            });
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
            if !is_human && rec.owner_principal_id != caller_id {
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
    let forum_opt_in = !is_human && parsed.forum_listening && parsed.forum_receipts;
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
        fast_handles: HashMap<String, String>,
        matched_targets: Vec<(String, String)>,
        active_principals: HashSet<String>,
        offline_principals: HashSet<String>,
    }

    // Fast-path steady-state heartbeats in memory when registration, display name, and offline
    // reclamation epoch are unchanged (skips broker lock, SQLite lock, WAL fsync, and 13 table scans).
    let insert_handle_key = resolve_effective_principal_key(&caller_id, Some(&insert_addr));
    let mut snapshot: HeartbeatSnapshot = {
        let inner = lock_inner(&state)?;
        let mut out = Vec::new();
        let mut fast_map = HashMap::new();
        let mut all_fast = true;
        let mut foreign_match = false;
        let mut unticked_offline_checked = false;
        let mut any_unticked_offline = false;
        let preferred_base = preferred_name
            .as_deref()
            .and_then(postbox_store::sanitize_agent_display_name);
        for rec in inner.peers.values() {
            if peer_matches_liveness_target(rec, &resolved, exact_qualified) {
                if !is_human && rec.owner_principal_id != caller_id {
                    foreign_match = true;
                    continue;
                }
                let eff = resolve_effective_principal_key(
                    &rec.owner_principal_id,
                    Some(&rec.address),
                );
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
                let peer_fast_ok = !rec.handle.is_empty()
                    && effective_status != PeerStatus::Offline
                    && rec.last_preferred_name == preferred_name
                    && now.saturating_sub(rec.last_db_touch_at) < HEARTBEAT_HANDLE_TOUCH_SECS
                    && (!is_numbered
                        || (rec.last_handle_sync_epoch == inner.offline_epoch
                            && !any_unticked_offline));
                if peer_fast_ok {
                    fast_map.insert(rec.address.clone(), rec.handle.clone());
                } else {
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
            HeartbeatSnapshot {
                can_fast_path: true,
                fast_handles: fast_map,
                matched_targets: out,
                active_principals: HashSet::new(),
                offline_principals: HashSet::new(),
            }
        } else {
            let (mut active, mut offline) = collect_active_and_offline_principals(&inner, now);
            active.insert(insert_handle_key.clone());
            offline.remove(&insert_handle_key);
            for (addr, owner) in &out {
                let eff = resolve_effective_principal_key(owner, Some(addr));
                offline.remove(&eff);
                active.insert(eff);
            }
            HeartbeatSnapshot {
                can_fast_path: false,
                fast_handles: HashMap::new(),
                matched_targets: out,
                active_principals: active,
                offline_principals: offline,
            }
        }
    };

    let matched_addrs: HashSet<String> = snapshot
        .matched_targets
        .iter()
        .map(|(addr, _)| addr.clone())
        .collect();

    let (resolved_handles, precomputed_handle, did_db_sync, insert_owner_for_new, claimed_insert_addr): (
        HashMap<String, String>,
        String,
        bool,
        String,
        bool,
    ) = if snapshot.can_fast_path {
        let fallback = snapshot
            .fast_handles
            .get(&insert_addr)
            .or_else(|| snapshot.fast_handles.values().next())
            .cloned()
            .unwrap_or_else(|| postbox_store::candidate_agent_handle(&insert_handle_key, 0));
        (snapshot.fast_handles, fallback, false, caller_id.clone(), false)
    } else {
        append_active_broker_principals(&state, &mut snapshot.active_principals, now).await;

        // Offload blocking SQLite handle upsert/reclaim (which may scan 13 tables and fsync WAL)
        // off Tokio async worker threads while `federation.inner` and `broker` are NOT held.
        let store_arc = Arc::clone(&state.store);
        let matched_targets = snapshot.matched_targets;
        let active_principals = snapshot.active_principals;
        let offline_principals = snapshot.offline_principals;
        let preferred_for_db = preferred_name.clone();
        let insert_addr_for_db = insert_addr.clone();
        let insert_key_for_db = insert_handle_key.clone();
        let caller_id_for_db = caller_id.clone();
        let (map, fallback, insert_owner, claimed_insert) = tokio::task::spawn_blocking(move || {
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
                        | postbox_store::ClaimPeerOutcome::AlreadyOwned => (caller_id_for_db.clone(), true),
                        postbox_store::ClaimPeerOutcome::OwnedByOther { .. } => {
                            return Err((
                                StatusCode::FORBIDDEN,
                                format!("peer `{insert_addr_for_db}` is owned by another principal"),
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
                let key = resolve_effective_principal_key(owner, Some(addr));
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
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("heartbeat sync task failed: {e}")))??;
        (map, fallback, true, insert_owner, claimed_insert)
    };

    let mut updated_addrs: Vec<String> = Vec::new();
    let mut handle_changed = false;
    let mut metadata_changed = false;
    let mut response_handle = precomputed_handle.clone();
    let mut response_model: Option<String> = incoming_model.clone();
    let mut response_harness: Option<String> = incoming_harness.clone();
    let mut response_label: Option<String> = incoming_label.clone();
    {
        // Lock in canonical `broker -> history -> inner` order so federation and broker update atomically.
        let mut b = state.broker.lock().await;
        let mut history = history::lock(&state)?;
        let mut inner = lock_inner(&state)?;
        if did_db_sync {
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
        }
        let sync_epoch = inner.offline_epoch;
        let mut updated = false;
        let mut foreign_match = false;
        for rec in inner.peers.values_mut() {
            if peer_matches_liveness_target(rec, &resolved, exact_qualified) {
                if !is_human && rec.owner_principal_id != caller_id {
                    foreign_match = true;
                    continue;
                }
                // Unlike display metadata, a capability never carries over to an older client.
                metadata_changed |= rec.forum_listing_changes(forum_opt_in);
                rec.forum_opt_in = forum_opt_in;
                rec.last_seen_at = now;
                rec.status = transition_peer_status(rec.status, PeerEvent::Heartbeat { now }, now);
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
                if did_db_sync && synced_this_peer {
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
            if !is_human && !exact_qualified && !claimed_insert_addr {
                return Err((
                    StatusCode::FORBIDDEN,
                    format!("peer `{insert_addr}` is owned by another principal"),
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
                || forum_opt_in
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
        let broker = &mut *b;
        for (key, info) in broker.peers.iter_mut() {
            if !is_human
                && broker
                    .peer_owners
                    .get(key)
                    .is_some_and(|owner| owner != &caller_id)
            {
                continue;
            }
            let matches = updated_addrs.contains(&info.id)
                || (!exact_qualified
                    && (info.id == resolved
                        || (!info.id.contains('@') && info.name == resolved)));
            if matches {
                info.last_seen_at = now;
                info.status = "online".into();
            }
        }
        let targets = history::targets(&inner, &updated_addrs);
        drop(inner);
        drop(b);
        history.observe(&state, &targets, Observation::Heartbeat, now);
    }

    if handle_changed || metadata_changed {
        state.broadcast_peer_updated(now);
    }

    let mut resp_obj = serde_json::json!({
        "status": "online",
        "forum_listening": forum_opt_in,
        "peer": resolved,
        "handle": response_handle,
        "last_seen_at": now,
    });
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

fn prepare_disconnect_insert(
    state: &AppState,
    resolved: &str,
    insert_addr: &str,
    caller_id: &str,
    is_human: bool,
    now: u64,
) -> Result<(String, String), (StatusCode, String)> {
    let exact_qualified = resolved.contains('@');
    let mut store = state
        .store
        .lock()
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
    let existing_owner = store
        .lookup_peer_owner(insert_addr)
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
            .claim_peer_ownership(insert_addr, caller_id, false, now)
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
        existing_owner.unwrap_or_else(|| caller_id.to_string())
    } else {
        caller_id.to_string()
    };
    let insert_handle_key = resolve_effective_principal_key(&insert_owner, Some(insert_addr));
    let handle = store
        .ensure_handle(&insert_handle_key, "agent", now)
        .unwrap_or_else(|_| postbox_store::candidate_agent_handle(&insert_handle_key, 0));
    Ok((handle, insert_owner))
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

    // Check `federation.inner` before any SQLite lock so full registries, foreign peers,
    // and disconnects of existing peers avoid unneeded or spurious SQLite writes.
    let mut insert_prep: Option<(String, String)> = {
        let has_owned_match = {
            let inner = lock_inner(&state)?;
            precheck_liveness_peers(&inner, &resolved, exact_qualified, &caller_id, is_human)?
        };
        if has_owned_match {
            None
        } else {
            Some(prepare_disconnect_insert(
                &state,
                &resolved,
                &insert_addr,
                &caller_id,
                is_human,
                now,
            )?)
        }
    };

    let mut updated_addrs: Vec<String> = Vec::new();
    let mut listener_removed = false;
    loop {
        // Lock in canonical `broker -> history -> inner` order so federation and broker update atomically.
        let mut b = state.broker.lock().await;
        let mut history = history::lock(&state)?;
        let mut inner = lock_inner(&state)?;
        let mut updated = false;
        let mut foreign_match = false;
        for rec in inner.peers.values_mut() {
            if peer_matches_liveness_target(rec, &resolved, exact_qualified) {
                if !is_human && rec.owner_principal_id != caller_id {
                    foreign_match = true;
                    continue;
                }
                rec.status = transition_peer_status(rec.status, PeerEvent::Disconnect, now);
                listener_removed |= rec.forum_opt_in;
                rec.forum_opt_in = false;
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
        if !updated {
            if inner.peers.len() >= MAX_TOTAL_PEERS {
                return Err((
                    StatusCode::TOO_MANY_REQUESTS,
                    format!("peer registry full (max {MAX_TOTAL_PEERS})"),
                ));
            }
            let Some((precomputed_handle, insert_owner_for_new)) = insert_prep.take() else {
                // Concurrent eviction removed the matched peer after the pre-check.
                // Release registry locks before locking SQLite, then retry once.
                drop(inner);
                drop(history);
                drop(b);
                insert_prep = Some(prepare_disconnect_insert(
                    &state,
                    &resolved,
                    &insert_addr,
                    &caller_id,
                    is_human,
                    now,
                )?);
                continue;
            };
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
                    forum_opt_in: false,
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
        }
        inner.offline_epoch = inner.offline_epoch.wrapping_add(1);
        let broker = &mut *b;
        for (key, info) in broker.peers.iter_mut() {
            if !is_human
                && broker
                    .peer_owners
                    .get(key)
                    .is_some_and(|owner| owner != &caller_id)
            {
                continue;
            }
            let matches = updated_addrs.contains(&info.id)
                || (!exact_qualified
                    && (info.id == resolved
                        || (!info.id.contains('@') && info.name == resolved)));
            if matches {
                info.status = "offline".into();
            }
        }
        let targets = history::targets(&inner, &updated_addrs);
        drop(inner);
        drop(b);
        history.observe(&state, &targets, Observation::Disconnect, now);
        break;
    }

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
