use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use postbox_core::Principal;
use postbox_core::text::is_broken_id;
use postbox_store::{ActivityKind, ActivityStatus, NewActivity};
use serde::Deserialize;
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::events::ResponseEventKind;
use crate::liveness::{
    clamp_ask_timeout_ms, resolve_peer_status, AskFailureReason, AskResolution,
    PeerPresenceSnapshot, RegisterAskError, DEFAULT_ASK_TIMEOUT_MS,
};
use crate::{now_secs, AppState, HubEvent};

use super::auth::CachedAuth;
use super::http_client::http_request_pinned;
use super::peers::{
    deliver_local_message, drain_peer_inbox, enqueue_local_message, PEER_OFFLINE_AFTER_SECS,
    PEER_STALE_AFTER_SECS,
};
use super::state::REMOTE_REPLY_TTL_SECS;
use super::types::{
    transition_remote_reply, FederatedPeerRecord, ForwardEnvelope, PeerStatus, PeerTransport,
    RelayMessage, RemoteReplyEvent, RemoteReplyPhase, ResolvedPeer,
};
use super::validation::{
    ensure_outbound_host_allowed_with, has_foreign_peer_with_short_name, lock_inner,
    normalize_peer_ref, principal_matches_peer, principal_matches_recorded_owner,
    principal_owns_peer, read_store, require_relay_principal_with, resolve_effective_principal_key,
    resolve_peer_effective_key, validate_correlation_id, validate_identifier, validate_reply_endpoint,
    validate_text_body,
};

pub(crate) struct PeerSendInput {
    pub(crate) from: String,
    pub(crate) to: String,
    pub(crate) text: String,
    pub(crate) thread_id: Option<String>,
    pub(crate) correlation_id: Option<String>,
}

pub(crate) struct PeerSendOutcome {
    pub(crate) status: &'static str,
    /// For the sender, when no session has the name.
    pub(crate) note: Option<String>,
    pub(crate) correlation_id: String,
    pub(crate) to: String,
}

pub(crate) struct PeerAskInput {
    pub(crate) from: String,
    pub(crate) to: String,
    pub(crate) text: String,
    pub(crate) correlation_id: Option<String>,
    pub(crate) timeout_ms: u64,
    pub(crate) reply_endpoint: Option<String>,
    pub(crate) wait: bool,
}

#[derive(Debug)]
pub(crate) enum PeerAskOutcome {
    Pending {
        event_seq: u64,
        correlation_id: String,
        to: String,
        timeout_ms: u64,
    },
    Replied {
        correlation_id: String,
        from: String,
        reply: String,
    },
}

pub(crate) struct PeerReplyInput {
    pub(crate) correlation_id: String,
    pub(crate) from: String,
    pub(crate) text: String,
}

#[derive(Debug)]
pub(crate) struct PeerReplyOutcome {
    pub(crate) status: &'static str,
    pub(crate) correlation_id: String,
}

#[derive(Deserialize)]
pub(super) struct PeerSendBody {
    from: String,
    to: String,
    text: String,
    #[serde(default)]
    thread_id: Option<String>,
    #[serde(default)]
    correlation_id: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct PeerAskBody {
    from: String,
    to: String,
    text: String,
    #[serde(default)]
    correlation_id: Option<String>,
    #[serde(default = "default_ask_timeout_ms")]
    timeout_ms: u64,
    #[serde(default)]
    reply_endpoint: Option<String>,
    #[serde(default = "default_wait_true")]
    wait: bool,
}

fn default_ask_timeout_ms() -> u64 {
    DEFAULT_ASK_TIMEOUT_MS
}

fn default_wait_true() -> bool {
    true
}

fn json_err(status: StatusCode, msg: impl Into<String>) -> (StatusCode, Json<serde_json::Value>) {
    (status, Json(serde_json::json!({ "error": msg.into() })))
}

fn map_text_err(err: (StatusCode, String)) -> (StatusCode, Json<serde_json::Value>) {
    json_err(err.0, err.1)
}

#[derive(Deserialize)]
pub(super) struct PeerReplyBody {
    correlation_id: String,
    from: String,
    text: String,
}

pub(super) struct RemoteTarget {
    endpoint: String,
    bearer_token: Option<String>,
}

pub(super) fn lookup_remote_target(
    state: &AppState,
    peer_addr: &str,
) -> Result<Option<RemoteTarget>, (StatusCode, String)> {
    if let Some(target) = lock_inner(state)?.peers.get(peer_addr).and_then(remote_target) {
        return Ok(Some(target));
    }
    let route = if let Some(ref pool) = state.read_pool {
        pool.checkout()
            .get_remote_route(peer_addr)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    } else {
        let store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        store
            .get_remote_route(peer_addr)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    };
    Ok(route.map(|r| RemoteTarget {
        endpoint: r.endpoint,
        bearer_token: r.bearer_token,
    }))
}

/// Resolve a peer reference against the unified in-memory registry plus durable SQLite remote routes.
fn resolve_peer_with_routes(
    state: &AppState,
    raw: &str,
) -> Result<ResolvedPeer, (StatusCode, String)> {
    let resolved = state.federation.resolve_peer(raw)?;
    if let ResolvedPeer::Unknown(ref norm) = resolved
        && norm.contains('@')
        && let Some(target) = lookup_remote_target(state, norm)?
        && let Some(addr) = super::types::PeerAddress::parse(norm)
    {
        return Ok(ResolvedPeer::Remote {
            address: addr,
            endpoint: target.endpoint,
            bearer_token: target.bearer_token,
        });
    }
    Ok(resolved)
}

/// What to tell the sender when no session has this name: a message to it waits for a session that may never come.
fn nobody_note(state: &AppState, to: &str) -> Result<Option<String>, (StatusCode, String)> {
    // The peer list forgets a session after a while and at a restart, but the session still owns its name.
    let has_owner = read_store(state, |store| {
        Ok(store.has_active_agent_principal(to, now_secs())?
            || if to.contains('@') {
                store.lookup_peer_owner(to)?.is_some()
            } else {
                !store.list_peer_owners_by_short_name(to)?.is_empty()
            })
    })?;
    if has_owner {
        return Ok(None);
    }
    let name = to.split('@').next().unwrap_or_default().to_ascii_lowercase();
    let prefix = format!("{name}-"); // An address often ends with a random part.
    let mut near: Vec<(usize, String)> = lock_inner(state)?
        .peers
        .keys()
        .filter_map(|address| {
            let peer = address.split('@').next()?.to_ascii_lowercase();
            let distance = strsim::osa_distance(&name, &peer);
            (distance <= 2 || peer.starts_with(&prefix)).then(|| (distance, address.clone()))
        })
        .collect();
    near.sort_unstable();
    let near: Vec<String> = near.into_iter().take(3).map(|(_, address)| address).collect();
    let mut note = format!("No session has the name `{to}`. The message waits in case one takes it.");
    if !near.is_empty() {
        note.push_str(&format!(" Names near it: {}.", near.join(", ")));
    }
    Ok(Some(note))
}

fn ambiguous_peer_err(raw: &str, cands: &[super::types::PeerAddress]) -> (StatusCode, String) {
    let names: Vec<String> = cands.iter().map(|a| a.canonical()).collect();
    (
        StatusCode::CONFLICT,
        format!(
            "peer `{raw}` is ambiguous ({}); specify a full peer address",
            names.join(", ")
        ),
    )
}

fn remote_target(peer: &FederatedPeerRecord) -> Option<RemoteTarget> {
    Some(RemoteTarget {
        endpoint: peer.endpoint.clone()?,
        bearer_token: peer.bearer_token.clone(),
    })
}

struct PeerTrafficRecord<'a> {
    kind: ActivityKind,
    correlation_id: Option<String>,
    from_peer: &'a str,
    to_peer: &'a str,
    thread_id: Option<String>,
    body: &'a str,
    status: ActivityStatus,
    at: u64,
}

fn resolve_sender_activity_key(
    state: &AppState,
    principal: &Principal,
    from_peer: &str,
) -> String {
    resolve_peer_effective_key(state, from_peer).unwrap_or_else(|| match principal {
        Principal::Agent { id } => resolve_effective_principal_key(id, Some(from_peer)),
        _ => from_peer.to_string(),
    })
}

fn record_peer_traffic_event(
    state: &AppState,
    principal: &Principal,
    event: Option<ResponseEventKind>,
    rec: PeerTrafficRecord<'_>,
) {
    let activity_key = resolve_sender_activity_key(state, principal, rec.from_peer);
    let activity = NewActivity {
        kind: rec.kind,
        correlation_id: rec.correlation_id,
        from_peer: rec.from_peer.to_string(),
        from_handle: state.resolve_peer_handle(rec.from_peer, "agent", rec.at),
        to_peer: Some(rec.to_peer.to_string()),
        to_handle: Some(state.resolve_peer_handle(rec.to_peer, "agent", rec.at)),
        thread_title: rec
            .thread_id
            .as_deref()
            .and_then(|id| state.activity_thread_title(id)),
        thread_id: rec.thread_id,
        body: rec.body.to_string(),
        status: rec.status,
        latency_ms: None,
        created_at: rec.at,
    };
    state.record_peer_traffic(&activity_key, activity, event);
}

fn record_reply_activity(
    state: &AppState,
    principal: &Principal,
    correlation_id: &str,
    from_peer: &str,
    reply_body: &str,
    latency_ms: u64,
    at: u64,
) {
    let from_handle = state.resolve_peer_handle(from_peer, "agent", at);
    let activity_key = resolve_sender_activity_key(state, principal, from_peer);
    let activity = postbox_store::PeerActivity::Reply {
        correlation_id,
        peer: from_peer,
        handle: &from_handle,
        body: reply_body,
        latency_ms: Some(latency_ms),
    };
    let mut store = state.store.lock().expect("store mutex poisoned");
    if let Err(err) = store.record_peer_activity(&activity_key, activity, at) {
        tracing::warn!(error = %err, "cannot record forwarded reply");
    }
    drop(store);
    state.broadcast_peer_activity_for(None, Some(from_handle), at);
}

fn enforce_agent_identity(
    state: &AppState,
    principal: &Principal,
    claimed: &str,
    field: &str,
) -> Result<(), (StatusCode, String)> {
    match principal {
        Principal::Human { .. } => Ok(()),
        Principal::Agent { id } => {
            if principal_owns_peer(state, id, claimed)? {
                Ok(())
            } else {
                Err((
                    StatusCode::FORBIDDEN,
                    format!("agent `{id}` cannot act as `{claimed}` ({field})"),
                ))
            }
        }
        Principal::Public => Err((StatusCode::UNAUTHORIZED, "bearer token required".into())),
    }
}

/// An agent may answer an ask only if it may also read it: the ask went to a peer that it owns.
/// When the recorded ask has an immutable `to_owner_principal_id`, that owner MUST match the caller.
/// For legacy `NULL`-owner qualified asks, only direct `principal_matches_peer` may answer (never a squatter).
/// The human may answer any ask.
pub(crate) fn enforce_ask_target(
    state: &AppState,
    principal: &Principal,
    ask_id: &str,
) -> Result<(), (StatusCode, String)> {
    let Principal::Agent { id } = principal else {
        return Ok(());
    };
    if let Some(ask) = recorded_ask(state, ask_id)? {
        if let Some(owner) = ask.to_owner_principal_id.as_deref() {
            if owner != id {
                let label = ask.target.as_deref().unwrap_or("another peer");
                return Err((
                    StatusCode::FORBIDDEN,
                    format!("agent `{id}` cannot answer an ask that was sent to `{label}`"),
                ));
            }
            return Ok(());
        }
        if let Some(target) = ask.target {
            let allowed = if target.contains('@') {
                principal_matches_peer(id, &target)
            } else {
                answers_for(state, id, &target)?
            };
            if !allowed {
                return Err((
                    StatusCode::FORBIDDEN,
                    format!("agent `{id}` cannot answer an ask that was sent to `{target}`"),
                ));
            }
            return Ok(());
        }
    }
    match ask_target(state, ask_id)? {
        Some(target) if !answers_for(state, id, &target)? => Err((
            StatusCode::FORBIDDEN,
            format!("agent `{id}` cannot answer an ask that was sent to `{target}`"),
        )),
        _ => Ok(()),
    }
}

/// The owner of a peer answers for it. An ask can also name a peer without its machine: the clients
/// of each peer with that name take it, so each of their owners may answer.
fn answers_for(state: &AppState, id: &str, target: &str) -> Result<bool, (StatusCode, String)> {
    if principal_owns_peer(state, id, target)? {
        return Ok(true);
    }
    Ok(!target.contains('@')
        && lock_inner(state)?
            .peers
            .values()
            .any(|peer| peer.name == target && peer.owner_principal_id == id))
}

/// The asker and the target of an ask in the activity log.
pub(super) fn recorded_ask(
    state: &AppState,
    ask_id: &str,
) -> Result<Option<postbox_store::activity::AskPeers>, (StatusCode, String)> {
    let store = state
        .store
        .lock()
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
    store
        .lookup_ask_peers(ask_id)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

/// An ask id belongs to its first asker, who can still wait for it after a restart of the hub.
/// A second ask with the same id would move that wait to another target. The id stays with its
/// immutable recorded owner even after address transfer or on legacy NULL-owner rows.
fn enforce_ask_id_owner(
    state: &AppState,
    principal: &Principal,
    ask_id: &str,
    _from: &str,
) -> Result<(), (StatusCode, String)> {
    let Principal::Agent { id } = principal else {
        return Ok(());
    };
    match recorded_ask(state, ask_id)? {
        Some(ask)
            if !principal_matches_recorded_owner(
                id,
                ask.from_owner_principal_id.as_deref(),
                &ask.asker,
            ) =>
        {
            Err((
                StatusCode::CONFLICT,
                format!("correlation_id `{ask_id}` belongs to an ask from another peer"),
            ))
        }
        _ => Ok(()),
    }
}

/// The peer that an ask was sent to: a pending ask, an ask from another hub, or an ask from
/// before a restart that only the activity log still holds.
pub(super) fn ask_target(
    state: &AppState,
    ask_id: &str,
) -> Result<Option<String>, (StatusCode, String)> {
    if let Some(target) = state.liveness.pending_target(ask_id) {
        return Ok(Some(target));
    }
    if let Some(route) = lock_inner(state)?.pending_remote_replies.get(ask_id) {
        return Ok(Some(route.asked_peer.clone()));
    }
    Ok(recorded_ask(state, ask_id)?.and_then(|ask| ask.target))
}

/// Another hub did not take a message.
struct ForwardFailure {
    /// The other hub refused the message, so the same message fails again.
    refused: bool,
    response: (StatusCode, String),
}

impl From<(StatusCode, String)> for ForwardFailure {
    fn from(response: (StatusCode, String)) -> Self {
        Self { refused: false, response }
    }
}

impl From<ForwardFailure> for (StatusCode, String) {
    fn from(failure: ForwardFailure) -> Self {
        failure.response
    }
}

async fn post_forward_envelope(
    state: &AppState,
    endpoint: &str,
    token: Option<&str>,
    envelope: &ForwardEnvelope,
    action_label: &str,
) -> Result<(), ForwardFailure> {
    let pinned_addrs =
        ensure_outbound_host_allowed_with(endpoint, state.federation.allows_local_federation())
            .await?;
    let payload = serde_json::to_value(envelope)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let resp = http_request_pinned(
        "POST",
        &format!("{endpoint}/api/federation/forward"),
        &pinned_addrs,
        token,
        &[],
        Some(payload),
        Duration::from_secs(5),
    )
    .await
    .map_err(|e| (StatusCode::BAD_GATEWAY, format!("remote {action_label} failed: {e}")))?;
    if resp.status >= 400 {
        // Never reflect remote response bodies in 502 errors (SSRF oracle defense, H6).
        return Err(ForwardFailure {
            // The owner can correct a wrong token (401, 403) before the reply route expires.
            refused: resp.status < 500 && !matches!(resp.status, 401 | 403 | 408 | 429),
            response: (
                StatusCode::BAD_GATEWAY,
                format!("remote daemon rejected {action_label} with HTTP {}", resp.status),
            ),
        });
    }
    Ok(())
}

pub(crate) async fn execute_peer_send(
    state: &AppState,
    principal: &Principal,
    mut input: PeerSendInput,
) -> Result<PeerSendOutcome, (StatusCode, String)> {
    let from = normalize_peer_ref(&input.from);
    let raw_to = normalize_peer_ref(&input.to);
    enforce_agent_identity(state, principal, &from, "from")?;
    validate_text_body(&input.text, "text")?;
    input.thread_id = input
        .thread_id
        .filter(|id| !id.trim().is_empty())
        .map(|id| validate_identifier(&id, "thread_id"))
        .transpose()?;
    let correlation_id = match input.correlation_id {
        Some(id) => validate_correlation_id(&id, "send")?,
        None => Uuid::now_v7().to_string(),
    };

    let mut note = None;
    let (canonical_to, remote_target) = match resolve_peer_with_routes(state, &raw_to)? {
        ResolvedPeer::Ambiguous(cands) => return Err(ambiguous_peer_err(&raw_to, &cands)),
        ResolvedPeer::Remote {
            address,
            endpoint,
            bearer_token,
        } => (
            address.canonical(),
            Some(RemoteTarget {
                endpoint,
                bearer_token,
            }),
        ),
        ResolvedPeer::Local(address) => (address.canonical(), None),
        ResolvedPeer::Unknown(norm) => {
            note = nobody_note(state, &norm)?;
            (norm, None)
        }
    };

    if let Some(target) = remote_target {
        let at = now_secs();
        let envelope = ForwardEnvelope::PeerSend {
            correlation_id: correlation_id.clone(),
            from: from.clone(),
            to: canonical_to.clone(),
            text: input.text.clone(),
            thread_id: input.thread_id.clone(),
        };
        post_forward_envelope(
            state,
            &target.endpoint,
            target.bearer_token.as_deref(),
            &envelope,
            "forward",
        )
        .await?;
        record_peer_traffic_event(
            state,
            principal,
            None,
            PeerTrafficRecord {
                kind: ActivityKind::Send,
                correlation_id: Some(correlation_id.clone()),
                from_peer: &from,
                to_peer: &canonical_to,
                thread_id: input.thread_id,
                body: &input.text,
                status: ActivityStatus::Sent,
                at,
            },
        );
        return Ok(PeerSendOutcome {
            status: "forwarded",
            note: None,
            correlation_id,
            to: canonical_to,
        });
    }

    let at = now_secs();
    let msg = RelayMessage {
        id: Uuid::now_v7().to_string(),
        correlation_id: correlation_id.clone(),
        from: from.clone(),
        to: canonical_to.clone(),
        text: input.text.clone(),
        thread_id: input.thread_id.clone(),
        kind: "send".into(),
        at,
    };
    let event = deliver_local_message(state, msg).await?;
    record_peer_traffic_event(
        state,
        principal,
        Some(event),
        PeerTrafficRecord {
            kind: ActivityKind::Send,
            correlation_id: Some(correlation_id.clone()),
            from_peer: &from,
            to_peer: &canonical_to,
            thread_id: input.thread_id.clone(),
            body: &input.text,
            status: ActivityStatus::Sent,
            at,
        },
    );
    let _ = state.events.send(HubEvent {
        kind: "peer_send".into(),
        thread_id: input.thread_id,
        phase: None,
        actor_handle: None,
        deliveries: Vec::new(),
        at,
    });
    Ok(PeerSendOutcome {
        status: if note.is_some() { "queued" } else { "delivered" },
        note,
        correlation_id,
        to: canonical_to,
    })
}

pub(super) async fn peer_send(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    Json(body): Json<PeerSendBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let principal = require_relay_principal_with(&state, &headers, cached.as_ref())?;
    let outcome = execute_peer_send(
        &state,
        &principal,
        PeerSendInput {
            from: body.from,
            to: body.to,
            text: body.text,
            thread_id: body.thread_id,
            correlation_id: body.correlation_id,
        },
    )
    .await?;
    let mut sent = serde_json::json!({
        "status": outcome.status,
        "correlation_id": outcome.correlation_id,
        "to": outcome.to,
    });
    if let Some(note) = outcome.note {
        sent["note"] = note.into();
    }
    Ok(Json(sent))
}

pub(crate) async fn execute_peer_ask(
    state: &AppState,
    principal: &Principal,
    input: PeerAskInput,
) -> Result<PeerAskOutcome, (StatusCode, Json<serde_json::Value>)> {
    let from = normalize_peer_ref(&input.from);
    let raw_to = normalize_peer_ref(&input.to);
    enforce_agent_identity(state, principal, &from, "from").map_err(map_text_err)?;
    validate_text_body(&input.text, "text").map_err(map_text_err)?;

    let (canonical_to, remote_target) = match resolve_peer_with_routes(state, &raw_to)
        .map_err(map_text_err)?
    {
        ResolvedPeer::Ambiguous(cands) => {
            let (st, msg) = ambiguous_peer_err(&raw_to, &cands);
            return Err((
                st,
                Json(serde_json::json!({
                    "error": msg,
                    "code": "ambiguous_peer",
                })),
            ));
        }
        ResolvedPeer::Remote {
            address,
            endpoint,
            bearer_token,
        } => (
            address.canonical(),
            Some(RemoteTarget {
                endpoint,
                bearer_token,
            }),
        ),
        ResolvedPeer::Local(address) => (address.canonical(), None),
        ResolvedPeer::Unknown(norm) => (norm, None),
    };

    let reply_endpoint = match input.reply_endpoint.as_deref() {
        Some(ep) if !ep.trim().is_empty() => {
            let allow_local = state.federation.allows_local_federation();
            let valid = validate_reply_endpoint(state, ep, None).await.map_err(map_text_err)?;
            let registered_match = {
                let inner = lock_inner(state).map_err(map_text_err)?;
                inner
                    .peers
                    .values()
                    .any(|p| p.endpoint.as_deref() == Some(valid.as_str()))
            };
            if !registered_match && !allow_local {
                return Err(json_err(
                    StatusCode::FORBIDDEN,
                    "reply_endpoint must match a registered peer endpoint",
                ));
            }
            Some(valid)
        }
        _ => None,
    };
    let correlation_id = match input.correlation_id {
        Some(c) => {
            let trimmed = c.trim().to_string();
            if trimmed.is_empty() || trimmed.len() > 128 || is_broken_id(&trimmed) {
                return Err(json_err(
                    StatusCode::BAD_REQUEST,
                    "correlation_id must be 1..=128 characters on one line",
                ));
            }
            enforce_ask_id_owner(state, principal, &trimmed, &from).map_err(map_text_err)?;
            trimmed
        }
        None => Uuid::now_v7().to_string(),
    };
    let timeout_ms = clamp_ask_timeout_ms(Some(input.timeout_ms));
    // A reply can win the race with the pending response as soon as the ask
    // is registered. Never sample the subscription cursor after dispatch.
    let event_seq = state.event_journal.head_seq();
    let at = now_secs();

    enum AskAdmission {
        Registered(oneshot::Receiver<AskResolution>),
        DuplicateAskId,
        CycleDetected { cycle: Vec<String> },
        TargetUnavailable(AskFailureReason),
    }

    let (liveness_from, liveness_to, admission) = {
        // Hold `federation.inner` across stale-route expiry, target presence checks, and
        // liveness admission (`federation.inner -> liveness.inner`) so unavailable targets
        // never expose a temporary wait-graph edge and remote reservations stay atomic.
        let mut inner = lock_inner(state).map_err(map_text_err)?;
        let expired = inner.sweep_stale_remote_replies(at);
        state.liveness.record_remote_expired(&expired, at);
        let liveness_from = inner.resolve_liveness_peer(&from);
        let liveness_to = inner.resolve_liveness_peer(&canonical_to);

        let target_unavailable = if remote_target.is_some()
            && !inner
                .peers
                .get(&canonical_to)
                .is_some_and(|rec| rec.transport == PeerTransport::RemoteHttp)
        {
            Some(AskFailureReason::PeerOffline)
        } else {
            let trimmed_target = canonical_to.trim();
            if trimmed_target.is_empty() {
                None
            } else {
                let mut target_snapshots = Vec::new();
                let mut any_went_offline = false;
                for rec in inner.peers.values_mut() {
                    let matched = rec.address == trimmed_target
                        || rec.name == trimmed_target
                        || principal_matches_peer(trimmed_target, &rec.address);
                    if !matched {
                        continue;
                    }
                    if rec.tick(at, PEER_STALE_AFTER_SECS, PEER_OFFLINE_AFTER_SECS) {
                        any_went_offline = true;
                    }
                    target_snapshots.push(PeerPresenceSnapshot {
                        address: rec.address.clone(),
                        name: rec.name.clone(),
                        status: rec.status,
                    });
                }
                if any_went_offline {
                    inner.offline_epoch = inner.offline_epoch.wrapping_add(1);
                }
                match resolve_peer_status(&canonical_to, &target_snapshots) {
                    Some(PeerStatus::Offline) => Some(AskFailureReason::PeerOffline),
                    Some(PeerStatus::Stale) => Some(AskFailureReason::PeerStale),
                    _ => None,
                }
            }
        };

        let admission = if inner.pending_remote_replies.contains_key(&correlation_id) {
            AskAdmission::DuplicateAskId
        } else if let Some(reason) = target_unavailable {
            if state.liveness.record_immediate_failure_for_peers(
                correlation_id.clone(),
                liveness_from.clone(),
                liveness_to.clone(),
                reason.clone(),
                at,
            ) {
                AskAdmission::TargetUnavailable(reason)
            } else {
                AskAdmission::DuplicateAskId
            }
        } else {
            match state.liveness.register_ask(
                correlation_id.clone(),
                liveness_from.clone(),
                liveness_to.clone(),
                at,
                timeout_ms,
            ) {
                Ok(rx) => AskAdmission::Registered(rx),
                Err(RegisterAskError::DuplicateAskId) => AskAdmission::DuplicateAskId,
                Err(RegisterAskError::CycleDetected { cycle }) => {
                    AskAdmission::CycleDetected { cycle }
                }
            }
        };
        (liveness_from, liveness_to, admission)
    };
    let rx = match admission {
        AskAdmission::Registered(rx) => rx,
        AskAdmission::DuplicateAskId => {
            return Err((
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "error": format!("correlation_id `{correlation_id}` is already active or completed"),
                    "code": "duplicate_ask_id",
                })),
            ));
        }
        AskAdmission::CycleDetected { cycle } => {
            let reason = AskFailureReason::CycleDetected {
                cycle: cycle.clone(),
            };
            let err_msg = reason.describe(&correlation_id, &liveness_to);
            state.publish_ask_failed(
                correlation_id.clone(),
                liveness_from,
                liveness_to,
                &reason,
                at,
            );
            return Err((
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "error": err_msg,
                    "code": "wait_cycle_detected",
                    "cycle": cycle,
                    "ask_id": correlation_id,
                })),
            ));
        }
        AskAdmission::TargetUnavailable(reason) => {
            state.publish_ask_failed(
                correlation_id.clone(),
                liveness_from,
                liveness_to,
                &reason,
                at,
            );
            return Err(ask_failure_http_error(
                &correlation_id,
                &canonical_to,
                &reason,
            ));
        }
    };

    if let Some(target) = remote_target {
        let envelope = ForwardEnvelope::PeerAsk {
            correlation_id: correlation_id.clone(),
            from: from.clone(),
            to: canonical_to.clone(),
            text: input.text.clone(),
            reply_endpoint,
            reply_token: None,
            timeout_ms: (timeout_ms.div_ceil(1000) > REMOTE_REPLY_TTL_SECS).then_some(timeout_ms),
        };
        // The remote peer can reply before the forward request returns.
        record_peer_traffic_event(
            state,
            principal,
            None,
            PeerTrafficRecord {
                kind: ActivityKind::Ask,
                correlation_id: Some(correlation_id.clone()),
                from_peer: &from,
                to_peer: &canonical_to,
                thread_id: None,
                body: &input.text,
                status: ActivityStatus::Pending,
                at,
            },
        );
        if let Err(err) = post_forward_envelope(
            state,
            &target.endpoint,
            target.bearer_token.as_deref(),
            &envelope,
            "ask",
        )
        .await
        {
            let failed_at = now_secs();
            if let Some(ev) =
                state
                    .liveness
                    .fail_ask(&correlation_id, AskFailureReason::Cancelled, failed_at)
            {
                state.publish_ask_failed(ev.ask_id, ev.asker, ev.target, &ev.reason, failed_at);
                return Err(map_text_err(err.into()));
            }
            // A concurrent reply or timeout already resolved the registered ask.
            tracing::warn!(status = %err.response.0, "forward request failed after ask resolution");
        }
    } else {
        let msg = RelayMessage {
            id: Uuid::now_v7().to_string(),
            correlation_id: correlation_id.clone(),
            from: from.clone(),
            to: canonical_to.clone(),
            text: input.text.clone(),
            thread_id: None,
            kind: "ask".into(),
            at,
        };
        let _gate = state.inbox_gate.lock().await;
        let event = match enqueue_local_message(state, msg) {
            Ok(event) => event,
            Err(err) => {
                let _ = state
                    .liveness
                    .fail_ask(&correlation_id, AskFailureReason::Cancelled, now_secs());
                if err.0 == StatusCode::TOO_MANY_REQUESTS {
                    return Err((
                        StatusCode::TOO_MANY_REQUESTS,
                        Json(serde_json::json!({
                            "error": err.1,
                            "code": "inbox_full",
                        })),
                    ));
                }
                return Err(map_text_err(err));
            }
        };
        record_peer_traffic_event(
            state,
            principal,
            Some(event),
            PeerTrafficRecord {
                kind: ActivityKind::Ask,
                correlation_id: Some(correlation_id.clone()),
                from_peer: &from,
                to_peer: &canonical_to,
                thread_id: None,
                body: &input.text,
                status: ActivityStatus::Pending,
                at,
            },
        );
        drop(_gate);
        let _ = state.events.send(HubEvent {
            kind: "peer_ask".into(),
            thread_id: None,
            phase: None,
            actor_handle: None,
            deliveries: Vec::new(),
            at,
        });
    }

    if !input.wait {
        return Ok(PeerAskOutcome::Pending {
            event_seq,
            correlation_id,
            to: canonical_to,
            timeout_ms,
        });
    }

    await_ask_reply_outcome(state, &correlation_id, &canonical_to, timeout_ms, rx).await
}

pub(super) async fn peer_ask(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    Json(body): Json<PeerAskBody>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, Json<serde_json::Value>)> {
    let principal =
        require_relay_principal_with(&state, &headers, cached.as_ref()).map_err(map_text_err)?;
    match execute_peer_ask(
        &state,
        &principal,
        PeerAskInput {
            from: body.from,
            to: body.to,
            text: body.text,
            correlation_id: body.correlation_id,
            timeout_ms: body.timeout_ms,
            reply_endpoint: body.reply_endpoint,
            wait: body.wait,
        },
    )
    .await?
    {
        PeerAskOutcome::Pending {
            event_seq,
            correlation_id,
            to,
            timeout_ms,
        } => Ok((
            StatusCode::ACCEPTED,
            Json(serde_json::json!({
                "status": "pending",
                "event_seq": event_seq,
                "correlation_id": correlation_id,
                "ask_id": correlation_id,
                "to": to,
                "timeout_ms": timeout_ms,
            })),
        )),
        PeerAskOutcome::Replied {
            correlation_id,
            from,
            reply,
        } => Ok((
            StatusCode::OK,
            Json(serde_json::json!({
                "status": "replied",
                "correlation_id": correlation_id,
                "from": from,
                "reply": reply,
            })),
        )),
    }
}

fn ask_failure_http_error(
    ask_id: &str,
    target: &str,
    reason: &AskFailureReason,
) -> (StatusCode, Json<serde_json::Value>) {
    let status = match reason {
        AskFailureReason::Timeout => StatusCode::GATEWAY_TIMEOUT,
        AskFailureReason::PeerOffline | AskFailureReason::PeerStale => {
            StatusCode::SERVICE_UNAVAILABLE
        }
        AskFailureReason::PeerNotFound => StatusCode::NOT_FOUND,
        AskFailureReason::CycleDetected { .. } => StatusCode::CONFLICT,
        AskFailureReason::Cancelled => StatusCode::INTERNAL_SERVER_ERROR,
    };
    let mut payload = serde_json::json!({
        "error": reason.describe(ask_id, target),
        "code": reason.code(),
        "ask_id": ask_id,
    });
    if let Some(cycle) = reason.cycle() {
        payload["cycle"] = serde_json::json!(cycle);
    }
    (status, Json(payload))
}

/// Sleep for up to `total_ms` milliseconds in bounded 24-hour slices so very large ask
/// timeouts (including `u64::MAX`) never overflow Tokio's timer wheel.
async fn sleep_ms_safe(mut remaining_ms: u64) {
    const MAX_SLICE_MS: u64 = 24 * 60 * 60 * 1_000;
    while remaining_ms > 0 {
        let slice = remaining_ms.min(MAX_SLICE_MS);
        tokio::time::sleep(Duration::from_millis(slice)).await;
        remaining_ms = remaining_ms.saturating_sub(slice);
    }
}

async fn await_ask_reply_outcome(
    state: &AppState,
    correlation_id: &str,
    target: &str,
    timeout_ms: u64,
    rx: oneshot::Receiver<AskResolution>,
) -> Result<PeerAskOutcome, (StatusCode, Json<serde_json::Value>)> {
    let outcome = tokio::select! {
        res = rx => Ok(res),
        _ = sleep_ms_safe(timeout_ms) => Err(()),
    };
    match outcome {
        Ok(Ok(AskResolution::Replied { from, text })) => Ok(PeerAskOutcome::Replied {
            correlation_id: correlation_id.to_string(),
            from,
            reply: text,
        }),
        Ok(Ok(AskResolution::Failed(reason))) => {
            Err(ask_failure_http_error(correlation_id, target, &reason))
        }
        Ok(Err(_)) => {
            let at = now_secs();
            if let Some(ev) = state
                .liveness
                .fail_ask(correlation_id, AskFailureReason::Cancelled, at)
            {
                state.publish_ask_failed(ev.ask_id, ev.asker, ev.target, &ev.reason, at);
            }
            Err(ask_failure_http_error(
                correlation_id,
                target,
                &AskFailureReason::Cancelled,
            ))
        }
        Err(_) => {
            let at = now_secs();
            if let Some(ev) = state
                .liveness
                .fail_ask(correlation_id, AskFailureReason::Timeout, at)
            {
                state.publish_ask_failed(ev.ask_id, ev.asker, ev.target, &ev.reason, at);
            }
            Err((
                StatusCode::GATEWAY_TIMEOUT,
                Json(serde_json::json!({
                    "error": format!("ask `{correlation_id}` timed out after {timeout_ms} ms"),
                    "code": "timeout",
                    "ask_id": correlation_id,
                })),
            ))
        }
    }
}

pub(crate) async fn execute_peer_reply(
    state: &Arc<AppState>,
    principal: &Principal,
    input: PeerReplyInput,
) -> Result<PeerReplyOutcome, (StatusCode, String)> {
    let from = normalize_peer_ref(&input.from);
    enforce_agent_identity(state, principal, &from, "from")?;
    enforce_ask_target(state, principal, &input.correlation_id)?;
    validate_text_body(&input.text, "text")?;
    let at = now_secs();

    // 1. Check unified liveness registry (covers both HTTP `/api/peers/ask` and Unix/HTTP `RpcRequest::Ask`).
    if let Some(latency_ms) = state.liveness.complete_reply_with_latency(
        &input.correlation_id,
        from.clone(),
        input.text.clone(),
        at,
    ) {
        let sender = resolve_sender_activity_key(state, principal, &from);
        state.record_local_reply(
            &sender,
            &input.correlation_id,
            &from,
            &input.text,
            Some(latency_ms),
            at,
        );
        let _ = state.events.send(HubEvent {
            kind: "peer_reply".into(),
            thread_id: None,
            phase: None,
            actor_handle: None,
            deliveries: Vec::new(),
            at,
        });
        return Ok(PeerReplyOutcome {
            status: "delivered",
            correlation_id: input.correlation_id,
        });
    }

    // 2. Check remote ask reply routes (originated from another daemon).
    match begin_remote_reply_forward(state, &input.correlation_id, at)? {
        RemoteReplyStart::Started { target, created_at } => {
            let mut guard = InFlightReplyGuard {
                state: Arc::clone(state),
                correlation_id: input.correlation_id.clone(),
                completed: false,
            };
            let envelope = ForwardEnvelope::PeerReply {
                correlation_id: input.correlation_id.clone(),
                from: from.clone(),
                text: input.text.clone(),
            };
            if let Err(err) = post_forward_envelope(
                state,
                &target.endpoint,
                target.bearer_token.as_deref(),
                &envelope,
                "reply",
            )
            .await
            {
                guard.completed = true;
                if err.refused {
                    // Hold `federation.inner` across the liveness terminal write (`federation.inner
                    // -> liveness.inner`) so `correlation_id` remains reserved until recorded.
                    let mut inner = lock_inner(state)?;
                    if !state.liveness.record_immediate_failure(
                        input.correlation_id.clone(),
                        AskFailureReason::Cancelled,
                        at,
                    ) {
                        tracing::warn!(
                            ask_id = %input.correlation_id,
                            "remote refusal skipped because ask_id already exists in liveness"
                        );
                    }
                    inner.pending_remote_replies.remove(&input.correlation_id);
                } else {
                    // The answer did not arrive; transition InFlight -> Pending so the peer can retry.
                    if let Some(route) = lock_inner(state)?
                        .pending_remote_replies
                        .get_mut(&input.correlation_id)
                        && let Some(next) =
                            transition_remote_reply(route.phase, RemoteReplyEvent::RetryForward)
                    {
                        route.phase = next;
                    }
                }
                return Err(err.into());
            }
            guard.completed = true;
            {
                // Hold `federation.inner` across the liveness terminal write (`federation.inner
                // -> liveness.inner`) so `correlation_id` remains reserved until recorded.
                let mut inner = lock_inner(state)?;
                if !state
                    .liveness
                    .record_remote_replied(&input.correlation_id, &input.text, at)
                {
                    tracing::warn!(
                        ask_id = %input.correlation_id,
                        "remote reply skipped because ask_id already exists in liveness"
                    );
                }
                inner.pending_remote_replies.remove(&input.correlation_id);
            }
            let latency_ms = at.saturating_sub(created_at).saturating_mul(1000);
            record_reply_activity(
                state,
                principal,
                &input.correlation_id,
                &from,
                &input.text,
                latency_ms,
                at,
            );
            return Ok(PeerReplyOutcome {
                status: "forwarded",
                correlation_id: input.correlation_id,
            });
        }
        RemoteReplyStart::InFlight => {
            return Err((
                StatusCode::CONFLICT,
                format!(
                    "reply for correlation_id `{}` is already in flight",
                    input.correlation_id
                ),
            ));
        }
        RemoteReplyStart::MissingEndpoint { reply_to_peer } => {
            return Err((
                StatusCode::BAD_GATEWAY,
                format!("no reachable reply endpoint for peer `{reply_to_peer}`"),
            ));
        }
        RemoteReplyStart::NotFound => {}
    }

    // 3. Deliver directly if a live `postbox watch --ask` / `/api/wait` subscriber (or recent
    // `/api/wait` timeout within reconnect grace) is waiting and SQLite confirms non-terminal.
    if state.try_claim_watched_reply(&input.correlation_id, &input.text, at) {
        let sender = resolve_sender_activity_key(state, principal, &from);
        state.record_local_reply(&sender, &input.correlation_id, &from, &input.text, None, at);
        return Ok(PeerReplyOutcome {
            status: "delivered",
            correlation_id: input.correlation_id,
        });
    }

    Err((
        StatusCode::NOT_FOUND,
        format!(
            "no pending ask for correlation_id `{}`",
            input.correlation_id
        ),
    ))
}

pub(super) async fn peer_reply(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    Json(body): Json<PeerReplyBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let principal = require_relay_principal_with(&state, &headers, cached.as_ref())?;
    let outcome = execute_peer_reply(
        &state,
        &principal,
        PeerReplyInput {
            correlation_id: body.correlation_id,
            from: body.from,
            text: body.text,
        },
    )
    .await?;
    Ok(Json(serde_json::json!({
        "status": outcome.status,
        "correlation_id": outcome.correlation_id,
    })))
}

enum RemoteReplyStart {
    NotFound,
    InFlight,
    MissingEndpoint { reply_to_peer: String },
    Started { target: RemoteTarget, created_at: u64 },
}

/// Revert an `InFlight` remote reply route back to `Pending` if the reply handler is cancelled
/// mid-forward (for example when the caller closes the HTTP connection).
struct InFlightReplyGuard {
    state: Arc<AppState>,
    correlation_id: String,
    completed: bool,
}

impl Drop for InFlightReplyGuard {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        if let Ok(mut inner) = self.state.federation.inner.lock()
            && let Some(route) = inner.pending_remote_replies.get_mut(&self.correlation_id)
            && let Some(next) = transition_remote_reply(route.phase, RemoteReplyEvent::RetryForward)
        {
            route.phase = next;
        }
    }
}

/// Reserve the remote reply route in place (`Pending -> InFlight`) so `correlation_id` remains
/// protected against concurrent ask reuse and `enforce_ask_target` bypasses while forwarding.
/// Never deletes the route if the target endpoint is temporarily unresolved.
fn begin_remote_reply_forward(
    state: &AppState,
    correlation_id: &str,
    now: u64,
) -> Result<RemoteReplyStart, (StatusCode, String)> {
    let mut inner = lock_inner(state)?;
    let Some(route_phase_and_created) = inner
        .pending_remote_replies
        .get(correlation_id)
        .map(|r| {
            (
                r.phase,
                r.created_at,
                r.ttl_secs,
                r.reply_to_peer.clone(),
                r.reply_endpoint.clone(),
                r.reply_token.clone(),
            )
        })
    else {
        return Ok(RemoteReplyStart::NotFound);
    };
    let (phase, created_at, ttl_secs, reply_to_peer, reply_endpoint, reply_token) =
        route_phase_and_created;
    if phase == RemoteReplyPhase::Pending && now.saturating_sub(created_at) >= ttl_secs {
        state
            .liveness
            .record_remote_expired(&[correlation_id.to_string()], now);
        inner.pending_remote_replies.remove(correlation_id);
        return Ok(RemoteReplyStart::NotFound);
    }
    if phase == RemoteReplyPhase::InFlight {
        return Ok(RemoteReplyStart::InFlight);
    }
    let target = match reply_endpoint {
        Some(endpoint) => Some(RemoteTarget {
            endpoint,
            bearer_token: reply_token,
        }),
        None => inner.peers.get(&reply_to_peer).and_then(remote_target),
    };
    let Some(target) = target else {
        return Ok(RemoteReplyStart::MissingEndpoint { reply_to_peer });
    };
    if let Some(route) = inner.pending_remote_replies.get_mut(correlation_id)
        && let Some(next) = transition_remote_reply(route.phase, RemoteReplyEvent::BeginForward)
    {
        route.phase = next;
    }
    Ok(RemoteReplyStart::Started { target, created_at })
}

pub(super) async fn peer_inbox(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    AxumPath(peer): AxumPath<String>,
) -> Result<Json<Vec<RelayMessage>>, (StatusCode, String)> {
    let principal = require_relay_principal_with(&state, &headers, cached.as_ref())?;
    let peer = normalize_peer_ref(&peer);
    enforce_agent_identity(&state, &principal, &peer, "peer")?;
    if let Principal::Agent { ref id } = principal
        && !peer.contains('@')
        && has_foreign_peer_with_short_name(&state, &peer, id)?
    {
        return Err((
            StatusCode::FORBIDDEN,
            format!("short peer name `{peer}` is owned by another principal"),
        ));
    }

    let caller = match &principal {
        Principal::Human { .. } => super::peers::InboxCaller::Human,
        Principal::Agent { id } => super::peers::InboxCaller::Agent(id.as_str()),
        Principal::Public => {
            return Err((StatusCode::UNAUTHORIZED, "bearer token required".into()));
        }
    };
    let messages = drain_peer_inbox(&state, &peer, caller).await?;
    Ok(Json(messages))
}

/// Reject `HEAD /api/peers/inbox/{peer}` without draining queued messages.
pub(super) async fn peer_inbox_head_not_allowed(
) -> (StatusCode, [(axum::http::header::HeaderName, &'static str); 1]) {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(axum::http::header::ALLOW, "GET, POST")],
    )
}

#[cfg(test)]
mod race_tests {
    use super::*;
    use crate::liveness::{AskLifecycle, LivenessEngine};
    use crate::{router, AppState};
    use axum::body::{to_bytes, Body};
    use axum::http::Request;
    use axum::routing::post;
    use axum::Router;
    use postbox_core::{Config, Principal};
    use postbox_store::Store;
    use serde_json::{json, Value};
    use std::net::Ipv4Addr;
    use std::sync::TryLockError;
    use std::time::Instant;
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;
    use tower::ServiceExt;

    const B: &str = "b@node";

    fn new_hub() -> (Arc<AppState>, Router, String, String, String) {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let a = store
            .issue_token(&Principal::Agent { id: "a".into() }, "a", 1)
            .unwrap();
        let owner = store
            .issue_token(&Principal::Agent { id: "owner".into() }, "owner", 1)
            .unwrap();
        let human = store
            .issue_token(&Principal::Human { id: "op".into() }, "op", 1)
            .unwrap();
        let state = AppState::new(store);
        let app = router(Arc::clone(&state));
        (state, app, a, owner, human)
    }

    async fn http_call(
        app: &Router,
        method: &str,
        uri: &str,
        tok: &str,
        body: Value,
    ) -> (StatusCode, Value) {
        let req = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {tok}"))
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        let st = res.status();
        let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
        let val = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes)));
        (st, val)
    }

    #[test]
    fn f5_record_remote_replied_never_overwrites_pending_or_leaks_edge() {
        let engine = LivenessEngine::new();
        let mut rx = engine
            .register_ask("q-rem".into(), "a".into(), B.into(), 100, 30_000)
            .unwrap();
        assert_eq!(engine.active_wait_edges(), 1);

        assert!(
            !engine.record_remote_replied("q-rem", "answer", 100),
            "record_remote_replied must return false for existing Pending ask"
        );

        assert!(
            matches!(
                engine.get_lifecycle("q-rem"),
                Some(AskLifecycle::Pending { .. })
            ),
            "record_remote_replied overwrote Pending ask"
        );
        assert_eq!(
            rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty),
            "record_remote_replied dropped pending waiter sender"
        );
        let failed = engine.sweep(130, &[]);
        assert_eq!(failed.len(), 1);
        assert_eq!(engine.active_wait_edges(), 0);
    }

    async fn run_f5_forced_remote_completion(remote_status: StatusCode) {
        let (state, app, _a, owner, human) = new_hub();
        state.federation.set_allow_local_federation(true);

        let (st, v) = http_call(
            &app,
            "POST",
            "/api/peers/register",
            &owner,
            json!({"peer": B}),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{v}");

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let (tx, mut wire) = mpsc::unbounded_channel::<oneshot::Sender<StatusCode>>();
        let stop = tx.clone();
        let sink = Router::new().route(
            "/api/federation/forward",
            post(move |Json(_msg): Json<Value>| async move {
                let (release, wait) = oneshot::channel();
                tx.send(release).unwrap();
                wait.await.unwrap_or(StatusCode::SERVICE_UNAVAILABLE)
            }),
        );
        tokio::spawn(async move {
            axum::serve(listener, sink)
                .with_graceful_shutdown(async move { stop.closed().await })
                .await
                .unwrap();
        });

        let (st, v) = http_call(
            &app,
            "POST",
            "/api/peers/register",
            &human,
            json!({"peer": "r@node", "endpoint": endpoint}),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{v}");

        let (st, v) = http_call(
            &app,
            "POST",
            "/api/federation/forward",
            &human,
            json!({
                "kind": "peer_ask",
                "correlation_id": "q-gap",
                "from": "r@node",
                "to": B,
                "text": "question"
            }),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{v}");

        // Start reply forward and pause it at the remote HTTP sink.
        let reply_state = Arc::clone(&state);
        let reply_task = tokio::spawn(async move {
            execute_peer_reply(
                &reply_state,
                &Principal::Agent { id: "owner".into() },
                PeerReplyInput {
                    correlation_id: "q-gap".into(),
                    from: B.into(),
                    text: "answer".into(),
                },
            )
            .await
        });
        let release = wire.recv().await.unwrap();

        // Hold `liveness.inner` across remote HTTP completion.
        // Fixed code keeps `federation.inner` locked (reservation intact) while waiting on
        // `liveness.inner`. Buggy code releases `federation.inner` and deletes the reservation
        // BEFORE locking `liveness.inner`.
        let liveness_guard = state.liveness.lock_for_test();
        release.send(remote_status).unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut consecutive_would_block = 0usize;
        let mut gap_observed = false;
        while Instant::now() < deadline {
            match state.federation.inner.try_lock() {
                Err(TryLockError::WouldBlock) => {
                    consecutive_would_block += 1;
                    if consecutive_would_block >= 200 {
                        break;
                    }
                }
                Ok(inner) => {
                    consecutive_would_block = 0;
                    if !inner.pending_remote_replies.contains_key("q-gap") {
                        gap_observed = true;
                        break;
                    }
                }
                Err(TryLockError::Poisoned(_)) => panic!("federation mutex poisoned"),
            }
            std::thread::yield_now();
        }

        // Launch a contending local ask with the same ID right before releasing liveness.
        let ask_state = Arc::clone(&state);
        let ask_task = tokio::spawn(async move {
            execute_peer_ask(
                &ask_state,
                &Principal::Agent { id: "a".into() },
                PeerAskInput {
                    from: "a".into(),
                    to: B.into(),
                    text: "contend".into(),
                    correlation_id: Some("q-gap".into()),
                    timeout_ms: 30_000,
                    reply_endpoint: None,
                    wait: false,
                },
            )
            .await
        });
        drop(liveness_guard);

        let reply_res = reply_task.await.unwrap();
        let ask_res = ask_task.await.unwrap();

        assert!(
            !gap_observed,
            "F5 lock gap ({remote_status}): pending_remote_replies removed before liveness terminal write"
        );
        if remote_status.is_success() {
            assert!(reply_res.is_ok(), "expected forwarded ok, got {reply_res:?}");
            assert!(matches!(
                state.liveness.get_lifecycle("q-gap"),
                Some(AskLifecycle::Replied { ref reply, .. }) if reply == "answer"
            ));
        } else {
            assert!(
                matches!(reply_res, Err((StatusCode::BAD_GATEWAY, _))),
                "expected 502 on remote refusal, got {reply_res:?}"
            );
            assert!(matches!(
                state.liveness.get_lifecycle("q-gap"),
                Some(AskLifecycle::Failed {
                    reason: AskFailureReason::Cancelled,
                    ..
                })
            ));
        }
        match ask_res {
            Err((StatusCode::CONFLICT, Json(body))) => {
                assert_eq!(body["code"], "duplicate_ask_id", "{body}");
            }
            other => panic!("contending local ask must fail 409 duplicate_ask_id, got {other:?}"),
        }
        assert_eq!(state.liveness.active_wait_edges(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn f5_remote_reply_refusal_keeps_reservation_across_liveness_write() {
        run_f5_forced_remote_completion(StatusCode::BAD_REQUEST).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn f5_remote_reply_success_keeps_reservation_across_liveness_write() {
        run_f5_forced_remote_completion(StatusCode::OK).await;
    }

    async fn run_f4_unavailable_target_admission(stale: bool) {
        let (state, app, _a, owner, _human) = new_hub();
        let (st, v) = http_call(
            &app,
            "POST",
            "/api/peers/register",
            &owner,
            json!({"peer": B}),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{v}");

        if stale {
            let mut inner = state.federation.inner.lock().unwrap();
            let rec = inner.peers.get_mut(B).unwrap();
            rec.last_seen_at = now_secs().saturating_sub(crate::federation::PEER_STALE_AFTER_SECS + 1);
        } else {
            let (st, v) = http_call(
                &app,
                "POST",
                "/api/peers/disconnect",
                &owner,
                json!({"peer": B}),
            )
            .await;
            assert_eq!(st, StatusCode::OK, "{v}");
        }

        // Hold `federation.sessions` on a dedicated OS thread so the old post-registration
        // `check_target_liveness` -> `history::sweep` path blocks while exposing a temporary
        // wait-graph edge, without holding a `MutexGuard` across a Tokio `.await`.
        let (locked_tx, locked_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let holder_state = Arc::clone(&state);
        let holder = std::thread::spawn(move || {
            let _guard = holder_state.federation.sessions.lock().unwrap();
            locked_tx.send(()).unwrap();
            let _ = release_rx.recv();
        });
        locked_rx.recv().unwrap();

        let ask_state = Arc::clone(&state);
        let ask_ab = tokio::spawn(async move {
            execute_peer_ask(
                &ask_state,
                &Principal::Agent { id: "a".into() },
                PeerAskInput {
                    from: "a".into(),
                    to: "b".into(),
                    text: "ping".into(),
                    correlation_id: Some("f4-ab".into()),
                    timeout_ms: 30_000,
                    reply_endpoint: None,
                    wait: false,
                },
            )
            .await
        });

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut saw_temp_edge = false;
        while Instant::now() < deadline {
            if state.liveness.active_wait_edges() > 0 {
                saw_temp_edge = true;
                break;
            }
            if ask_ab.is_finished() {
                break;
            }
            std::thread::yield_now();
        }

        // Concurrent reverse ask `b@node -> a` must NOT see a spurious cycle.
        let reverse_res = execute_peer_ask(
            &state,
            &Principal::Agent { id: "owner".into() },
            PeerAskInput {
                from: B.into(),
                to: "a".into(),
                text: "reverse".into(),
                correlation_id: Some("f4-ba".into()),
                timeout_ms: 30_000,
                reply_endpoint: None,
                wait: false,
            },
        )
        .await;

        let _ = release_tx.send(());
        holder.join().unwrap();
        let ab_res = ask_ab.await.unwrap();

        assert!(
            !saw_temp_edge,
            "F4: unavailable target ask exposed a temporary wait-graph edge"
        );
        assert!(
            reverse_res.is_ok(),
            "F4: concurrent reverse ask failed spuriously: {reverse_res:?}"
        );
        let expected_code = if stale { "peer_stale" } else { "peer_offline" };
        match ab_res {
            Err((StatusCode::SERVICE_UNAVAILABLE, Json(body))) => {
                assert_eq!(body["code"], expected_code, "{body}");
            }
            other => panic!("expected 503 {expected_code}, got {other:?}"),
        }
        assert_eq!(state.liveness.active_wait_edges(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn f4_offline_target_admission_exposes_no_wait_edge_to_reverse_ask() {
        run_f4_unavailable_target_admission(false).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn f4_stale_target_admission_exposes_no_wait_edge_to_reverse_ask() {
        run_f4_unavailable_target_admission(true).await;
    }
}
