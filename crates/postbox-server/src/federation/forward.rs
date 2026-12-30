use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock, Weak};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use postbox_core::{Principal, SubMode, Target, ThreadState};
use postbox_store::Store;
use uuid::Uuid;

use crate::{now_secs, AppState, HubEvent};

use super::http_client::{HEADER_FORWARD_NONCE, HEADER_FORWARD_TIMESTAMP};
use super::peers::{deliver_local_message, enqueue_local_message};
use super::relay::{ask_target, lookup_remote_target, recorded_ask};
use super::state::{MAX_PENDING_REMOTE_REPLIES, REMOTE_REPLY_TTL_SECS};
use super::types::{
    ForwardEnvelope, RelayMessage, RemoteReplyPhase, RemoteReplyRoute, ResolvedPeer,
};
use super::validation::{
    lock_inner, require_federation_forward_caller, resolve_peer_effective_key,
    validate_identifier, validate_reply_endpoint, validate_text_body, ForwardCaller,
};

const MAX_FORWARD_CLOCK_SKEW_SECS: u64 = 300;
const FORWARD_REPLAY_TTL_SECS: u64 = 2 * MAX_FORWARD_CLOCK_SKEW_SECS + 1;
const MAX_FORWARD_REPLAY_ENTRIES: usize = 8192;
const MAX_FORWARD_REPLAY_ENTRIES_PER_CALLER: usize = 1024;
const MAX_FORWARD_NONCE_LEN: usize = 128;
const MAX_FORWARD_CORRELATION_ID_LEN: usize = 128;

/// Unexpired replay tokens of one caller, each with its expiry. The weak pointer keeps the address
/// of the store in use, so a later store cannot take over the buckets of a dropped one.
struct CallerReplayBucket {
    store_alive: Weak<Mutex<Store>>,
    entries: HashMap<String, u64>,
}

/// Replay tokens by store address and caller. A full cache refuses new tokens and keeps each
/// unexpired one: an eviction would let a caller replay a request after a flood.
#[derive(Default)]
struct ForwardReplayCache {
    buckets: HashMap<(usize, String), CallerReplayBucket>,
}

impl ForwardReplayCache {
    fn sweep(&mut self, now: u64) {
        self.buckets.retain(|_, bucket| {
            bucket.entries.retain(|_, exp| *exp > now);
            bucket.store_alive.strong_count() > 0 && !bucket.entries.is_empty()
        });
    }

    fn claim(
        &mut self,
        state: &AppState,
        caller_key: &str,
        tokens: &[(&str, &'static str, u64)],
        now: u64,
    ) -> Result<(), (StatusCode, String)> {
        self.claim_with_limits(
            &state.store,
            caller_key,
            tokens,
            now,
            MAX_FORWARD_REPLAY_ENTRIES_PER_CALLER,
            MAX_FORWARD_REPLAY_ENTRIES,
        )
    }

    fn claim_with_limits(
        &mut self,
        store: &Arc<Mutex<Store>>,
        caller_key: &str,
        tokens: &[(&str, &'static str, u64)],
        now: u64,
        max_per_caller: usize,
        max_total: usize,
    ) -> Result<(), (StatusCode, String)> {
        if tokens.is_empty() {
            return Ok(());
        }
        self.sweep(now);
        let store_ptr = Arc::as_ptr(store) as usize;
        let key = (store_ptr, caller_key.to_string());
        let claimed = self.buckets.get(&key).map(|bucket| &bucket.entries);
        if let Some((_, conflict_msg, _)) = tokens
            .iter()
            .find(|(token, _, _)| claimed.is_some_and(|entries| entries.contains_key(*token)))
        {
            return Err((StatusCode::CONFLICT, (*conflict_msg).to_string()));
        }

        let new_count = tokens
            .iter()
            .map(|(token, _, _)| *token)
            .collect::<HashSet<_>>()
            .len();
        let caller_len = claimed.map_or(0, HashMap::len);
        if caller_len.saturating_add(new_count) > max_per_caller {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                "federation replay cache full for caller".into(),
            ));
        }
        let store_total: usize = self
            .buckets
            .iter()
            .filter(|((ptr, _), _)| *ptr == store_ptr)
            .map(|(_, bucket)| bucket.entries.len())
            .sum();
        if store_total.saturating_add(new_count) > max_total {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                "federation replay cache full".into(),
            ));
        }

        self.buckets
            .entry(key)
            .or_insert_with(|| CallerReplayBucket {
                store_alive: Arc::downgrade(store),
                entries: HashMap::new(),
            })
            .entries
            .extend(tokens.iter().map(|(token, _, exp)| ((*token).to_string(), *exp)));
        Ok(())
    }
}

fn replay_cache() -> &'static Mutex<ForwardReplayCache> {
    static CACHE: OnceLock<Mutex<ForwardReplayCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(ForwardReplayCache::default()))
}

fn single_header_str<'a>(
    headers: &'a HeaderMap,
    name: &str,
) -> Result<Option<&'a str>, (StatusCode, String)> {
    let mut vals = headers.get_all(name).iter();
    let Some(first) = vals.next() else {
        return Ok(None);
    };
    if vals.next().is_some() {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("duplicate `{name}` header"),
        ));
    }
    let s = first.to_str().map_err(|_| {
        (
            StatusCode::BAD_REQUEST,
            format!("invalid `{name}` header"),
        )
    })?;
    Ok(Some(s.trim()))
}

fn validate_replay_headers(
    headers: &HeaderMap,
    now: u64,
) -> Result<Option<(u64, String)>, (StatusCode, String)> {
    let ts_raw = single_header_str(headers, HEADER_FORWARD_TIMESTAMP)?;
    let nonce_raw = single_header_str(headers, HEADER_FORWARD_NONCE)?;

    match (ts_raw, nonce_raw) {
        (None, None) => Ok(None),
        (Some(_), None) => Err((
            StatusCode::BAD_REQUEST,
            "X-Postbox-Timestamp requires X-Postbox-Nonce".into(),
        )),
        (None, Some(_)) => Err((
            StatusCode::BAD_REQUEST,
            "X-Postbox-Nonce requires X-Postbox-Timestamp".into(),
        )),
        (Some(raw), Some(nonce)) => {
            let ts = raw.parse::<u64>().map_err(|_| {
                (
                    StatusCode::BAD_REQUEST,
                    "invalid X-Postbox-Timestamp header".into(),
                )
            })?;
            if now.abs_diff(ts) > MAX_FORWARD_CLOCK_SKEW_SECS {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "federation timestamp outside allowed replay window".into(),
                ));
            }
            if nonce.is_empty()
                || nonce.len() > MAX_FORWARD_NONCE_LEN
                || !nonce.bytes().all(|b| b.is_ascii_graphic())
            {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "invalid X-Postbox-Nonce header".into(),
                ));
            }
            Ok(Some((ts, nonce.to_string())))
        }
    }
}

fn caller_replay_key(caller: &ForwardCaller) -> String {
    match caller {
        ForwardCaller::Human(id) => format!("human:{id}"),
        ForwardCaller::Relay { machine } => format!("relay:{machine}"),
    }
}

fn nonce_replay_expires_at(ts: u64) -> u64 {
    ts.saturating_add(MAX_FORWARD_CLOCK_SKEW_SECS)
        .saturating_add(1)
}

fn record_replay_tokens(
    state: &AppState,
    caller: &ForwardCaller,
    replay_header: Option<(u64, &str)>,
    peer_send_corr: Option<&str>,
    now: u64,
) -> Result<(), (StatusCode, String)> {
    let mut keys: Vec<(String, &'static str, u64)> = Vec::new();
    if let Some((ts, n)) = replay_header {
        keys.push((
            format!("nonce:{n}"),
            "replayed federation request nonce",
            nonce_replay_expires_at(ts),
        ));
    }
    if let Some(corr) = peer_send_corr {
        keys.push((
            format!("send:{corr}"),
            "replayed peer_send correlation_id",
            now.saturating_add(FORWARD_REPLAY_TTL_SECS),
        ));
    }
    if keys.is_empty() {
        return Ok(());
    }
    let refs: Vec<(&str, &'static str, u64)> = keys
        .iter()
        .map(|(k, m, exp)| (k.as_str(), *m, *exp))
        .collect();
    let mut cache = replay_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.claim(state, &caller_replay_key(caller), &refs, now)
}

/// Trim a forwarded ask or message id. The replay guard and the reply route use it as a key, so
/// each `kind` must name one.
fn validate_forward_correlation_id(raw: &str, kind: &str) -> Result<String, (StatusCode, String)> {
    let id = raw.trim();
    if id.is_empty()
        || id.len() > MAX_FORWARD_CORRELATION_ID_LEN
        || id.chars().any(char::is_control)
    {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("{kind} correlation_id must be a non-empty identifier (1-128 chars)"),
        ));
    }
    Ok(id.to_string())
}

pub(super) async fn federation_forward(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(envelope): Json<ForwardEnvelope>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, String)> {
    let caller = require_federation_forward_caller(&state, &headers)?;
    let now = now_secs();
    let replay_header = validate_replay_headers(&headers, now)?;
    let replay_ref = replay_header
        .as_ref()
        .map(|(ts, nonce)| (*ts, nonce.as_str()));
    // Each arm checks the sender, the ids and the text before `record_replay_tokens`, so a request
    // that fails there does not use its nonce. The reply endpoint of an ask is checked after it,
    // because a replay must not start a DNS lookup.
    match envelope {
        ForwardEnvelope::PeerSend {
            correlation_id,
            from,
            to,
            text,
            thread_id,
        } => {
            let from = enforce_forward_sender(&state, &caller, &from)?;
            validate_text_body(&text, "text")?;
            let correlation_id = validate_forward_correlation_id(&correlation_id, "peer_send")?;
            record_replay_tokens(&state, &caller, replay_ref, Some(&correlation_id), now)?;
            forward_peer_send(&state, correlation_id, from, to, text, thread_id).await
        }
        ForwardEnvelope::PeerAsk {
            correlation_id,
            from,
            to,
            text,
            reply_endpoint,
            reply_token,
            timeout_ms,
        } => {
            let from = enforce_forward_sender(&state, &caller, &from)?;
            validate_text_body(&text, "text")?;
            let correlation_id = validate_forward_correlation_id(&correlation_id, "peer_ask")?;
            let relay_machine = match &caller {
                ForwardCaller::Relay { machine } => Some(machine.as_str()),
                ForwardCaller::Human(_) => None,
            };
            record_replay_tokens(&state, &caller, replay_ref, None, now)?;
            forward_peer_ask(
                &state,
                relay_machine,
                correlation_id,
                from,
                to,
                text,
                reply_endpoint,
                reply_token,
                timeout_ms,
            )
            .await
        }
        ForwardEnvelope::PeerReply {
            correlation_id,
            from,
            text,
        } => {
            let correlation_id = validate_forward_correlation_id(&correlation_id, "peer_reply")?;
            let from = relayed_answer_sender(&state, &caller, &correlation_id, &from)?;
            validate_text_body(&text, "text")?;
            record_replay_tokens(&state, &caller, replay_ref, None, now)?;
            forward_peer_reply(&state, correlation_id, from, text).await
        }
        ForwardEnvelope::ThreadHandoff {
            source_machine,
            slug,
            title,
            target,
            body,
            subscribers,
        } => {
            let principal = match &caller {
                ForwardCaller::Human(id) => Principal::Human { id: id.clone() },
                ForwardCaller::Relay { machine } => {
                    if source_machine.trim() != machine.as_str() {
                        return Err((
                            StatusCode::FORBIDDEN,
                            format!(
                                "relay for `{machine}` cannot hand off threads as `{source_machine}`"
                            ),
                        ));
                    }
                    Principal::Agent {
                        id: format!("relay@{machine}"),
                    }
                }
            };
            // A thread has no correlation_id to reject a copy, so only the nonce makes it run once.
            if replay_ref.is_none() {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "thread_handoff requires X-Postbox-Timestamp and X-Postbox-Nonce headers".into(),
                ));
            }
            let source_machine = validate_identifier(&source_machine, "source_machine")?;
            let slug = validate_identifier(&slug, "slug")?;
            validate_text_body(&title, "title")?;
            validate_text_body(&body, "body")?;
            record_replay_tokens(&state, &caller, replay_ref, None, now)?;
            forward_thread_handoff(
                &state,
                &principal,
                source_machine,
                slug,
                title,
                target,
                body,
                subscribers,
            )
        }
    }
}

fn trimmed_sender(from: &str) -> Result<&str, (StatusCode, String)> {
    let from = from.trim();
    if from.is_empty() {
        return Err((StatusCode::BAD_REQUEST, "from must not be empty".into()));
    }
    Ok(from)
}

/// PB-B01: Enforce that a `Relay` token can only forward messages from peers registered as
/// remote endpoints (`endpoint.is_some()`) on that relay's bound machine, and never local peers
/// or arbitrary unregistered strings. Returns the trimmed sender, which is the checked one.
fn enforce_forward_sender(
    state: &AppState,
    caller: &ForwardCaller,
    from: &str,
) -> Result<String, (StatusCode, String)> {
    let from = trimmed_sender(from)?;
    let ForwardCaller::Relay { machine } = caller else {
        return Ok(from.to_string());
    };
    let inner = lock_inner(state)?;
    // Reject if `from` matches any local peer on this hub.
    if inner.peers.values().any(|peer| {
        peer.endpoint.is_none()
            && (peer.address == from || (!from.contains('@') && peer.name == from))
    }) {
        return Err((
            StatusCode::FORBIDDEN,
            format!("relay `{machine}` cannot spoof local peer `{from}`"),
        ));
    }
    // Require `from` to be a registered remote peer belonging to `machine`.
    let authorized = inner
        .peers
        .get(from)
        .is_some_and(|peer| peer.endpoint.is_some() && peer.machine == *machine);
    if !authorized {
        return Err((
            StatusCode::FORBIDDEN,
            format!(
                "relay `{machine}` is not authorized to forward messages from `{from}`"
            ),
        ));
    }
    Ok(from.to_string())
}

/// Another hub answers only an ask that this hub sent to a remote peer belonging to that relay's
/// bound machine. Returns the full name of the sender.
fn relayed_answer_sender(
    state: &AppState,
    caller: &ForwardCaller,
    correlation_id: &str,
    from: &str,
) -> Result<String, (StatusCode, String)> {
    let remote = match ask_target(state, correlation_id)? {
        Some(target) if lookup_remote_target(state, &target)?.is_some() => Some(target),
        _ => None,
    };
    match caller {
        ForwardCaller::Human(_) => {
            let from = trimmed_sender(from)?;
            Ok(remote
                .filter(|asked| asked.split_once('@').is_some_and(|(name, _)| name == from))
                .unwrap_or_else(|| from.to_string()))
        }
        ForwardCaller::Relay { machine } => {
            let Some(asked) = remote else {
                return Err((
                    StatusCode::FORBIDDEN,
                    format!("relay `{machine}` cannot answer local or unknown ask `{correlation_id}`"),
                ));
            };
            let trimmed = from.trim();
            let matches_bound_remote = {
                let inner = lock_inner(state)?;
                inner.peers.get(&asked).is_some_and(|peer| {
                    peer.endpoint.is_some()
                        && peer.machine == *machine
                        && (trimmed == peer.address || trimmed == peer.name)
                })
            };
            if !matches_bound_remote {
                return Err((
                    StatusCode::FORBIDDEN,
                    format!(
                        "relay `{machine}` cannot answer ask `{correlation_id}` as `{trimmed}`"
                    ),
                ));
            }
            Ok(asked)
        }
    }
}

async fn forward_peer_send(
    state: &AppState,
    correlation_id: String,
    from: String,
    to: String,
    text: String,
    thread_id: Option<String>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, String)> {
    let msg = RelayMessage {
        id: Uuid::now_v7().to_string(),
        correlation_id: correlation_id.clone(),
        from,
        to: to.clone(),
        text,
        thread_id: thread_id.clone(),
        kind: "send".into(),
        at: now_secs(),
    };
    let at = msg.at;
    let event = deliver_local_message(state, msg).await?;
    state.event_journal.publish(event, at);
    let _ = state.events.send(HubEvent {
        kind: "federation_peer_send".into(),
        thread_id,
        phase: None,
        actor_handle: None,
        deliveries: Vec::new(),
        at: now_secs(),
    });
    Ok((
        StatusCode::OK,
        Json(serde_json::json!({
            "status": "accepted",
            "kind": "peer_send",
            "correlation_id": correlation_id,
            "to": to,
        })),
    ))
}

#[allow(clippy::too_many_arguments)]
async fn forward_peer_ask(
    state: &AppState,
    relay_machine: Option<&str>,
    correlation_id: String,
    from: String,
    to: String,
    text: String,
    reply_endpoint: Option<String>,
    reply_token: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, String)> {
    let validated_reply_endpoint = match reply_endpoint.as_deref() {
        Some(ep) if !ep.trim().is_empty() => {
            Some(validate_reply_endpoint(state, ep, relay_machine).await?)
        }
        _ => None,
    };
    // The inbox and the reply check know an ask by its id, so an id of this hub is not free.
    let recorded = recorded_ask(state, &correlation_id)?.is_some();
    let now = now_secs();
    let expired_remote = {
        let mut inner = lock_inner(state)?;
        let expired = inner.sweep_stale_remote_replies(now);
        if recorded
            || state.liveness.pending_target(&correlation_id).is_some()
            || state.liveness.has_ended(&correlation_id)
        {
            drop(inner);
            state.liveness.record_remote_expired(&expired, now);
            return Err((
                StatusCode::CONFLICT,
                format!("correlation_id `{correlation_id}` belongs to an ask of this hub"),
            ));
        }
        if inner.pending_remote_replies.contains_key(&correlation_id) {
            drop(inner);
            state.liveness.record_remote_expired(&expired, now);
            return Err((
                StatusCode::CONFLICT,
                format!("correlation_id `{correlation_id}` is already active"),
            ));
        }
        if inner.pending_remote_replies.len() >= MAX_PENDING_REMOTE_REPLIES {
            drop(inner);
            state.liveness.record_remote_expired(&expired, now);
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                "too many pending remote replies".into(),
            ));
        }
        let (safe_endpoint, safe_token) = if let Some(ep) = validated_reply_endpoint {
            // L1: For a Relay caller, reply_endpoint must match a registered peer belonging to
            // THAT relay's bound machine so one hub cannot redirect replies to another hub's credentials.
            let registered = inner.peers.values().find(|p| {
                p.endpoint.as_deref() == Some(ep.as_str())
                    && relay_machine.is_none_or(|m| p.machine == m)
            });
            match registered {
                Some(peer) => (Some(ep), peer.bearer_token.clone()),
                None if relay_machine.is_none() && state.federation.allows_local_federation() => {
                    (Some(ep), reply_token)
                }
                None => {
                    drop(inner);
                    state.liveness.record_remote_expired(&expired, now);
                    return Err((
                        StatusCode::FORBIDDEN,
                        "reply_endpoint must match a registered peer endpoint".into(),
                    ));
                }
            }
        } else {
            (None, None)
        };
        let resolved_to = match inner.resolve_peer(&to) {
            ResolvedPeer::Ambiguous(cands) => {
                drop(inner);
                state.liveness.record_remote_expired(&expired, now);
                let list: Vec<String> = cands.into_iter().map(|a| a.canonical()).collect();
                return Err((
                    StatusCode::CONFLICT,
                    format!(
                        "peer `{to}` is ambiguous ({}); specify a full peer address",
                        list.join(", ")
                    ),
                ));
            }
            ResolvedPeer::Local(addr) | ResolvedPeer::Remote { address: addr, .. } => {
                addr.canonical()
            }
            ResolvedPeer::Unknown(norm) => norm,
        };
        let ttl_secs = timeout_ms
            .map(|ms| crate::liveness::compute_deadline_secs(0, ms).max(REMOTE_REPLY_TTL_SECS))
            .unwrap_or(REMOTE_REPLY_TTL_SECS);
        inner.pending_remote_replies.insert(
            correlation_id.clone(),
            RemoteReplyRoute {
                reply_to_peer: from.clone(),
                asked_peer: resolved_to.clone(),
                reply_endpoint: safe_endpoint,
                reply_token: safe_token,
                created_at: now,
                ttl_secs,
                phase: RemoteReplyPhase::Pending,
            },
        );
        (expired, resolved_to)
    };
    let (expired_remote, to) = expired_remote;
    state.liveness.record_remote_expired(&expired_remote, now);
    let msg = RelayMessage {
        id: Uuid::now_v7().to_string(),
        correlation_id: correlation_id.clone(),
        from,
        to: to.clone(),
        text,
        thread_id: None,
        kind: "ask".into(),
        at: now,
    };
    let _gate = state.inbox_gate.lock().await;
    let event = match enqueue_local_message(state, msg) {
        Ok(event) => event,
        Err(err) => {
            if let Ok(mut inner) = lock_inner(state) {
                inner.pending_remote_replies.remove(&correlation_id);
            }
            return Err(err);
        }
    };
    state.event_journal.publish(event, now);
    drop(_gate);
    let _ = state.events.send(HubEvent {
        kind: "federation_peer_ask".into(),
        thread_id: None,
        phase: None,
        actor_handle: None,
        deliveries: Vec::new(),
        at: now_secs(),
    });
    Ok((
        StatusCode::OK,
        Json(serde_json::json!({
            "status": "accepted",
            "kind": "peer_ask",
            "correlation_id": correlation_id,
            "to": to,
        })),
    ))
}

async fn forward_peer_reply(
    state: &AppState,
    correlation_id: String,
    from: String,
    text: String,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, String)> {
    let at = now_secs();
    if let Some(latency_ms) =
        state
            .liveness
            .complete_reply_with_latency(&correlation_id, from.clone(), text.clone(), at)
    {
        let sender = resolve_peer_effective_key(state, &from).unwrap_or_else(|| from.clone());
        state.record_local_reply(&sender, &correlation_id, &from, &text, Some(latency_ms), at);
        let _ = state.events.send(HubEvent {
            kind: "federation_peer_reply".into(),
            thread_id: None,
            phase: None,
            actor_handle: None,
            deliveries: Vec::new(),
            at,
        });
        Ok((
            StatusCode::OK,
            Json(serde_json::json!({
                "status": "accepted",
                "kind": "peer_reply",
                "correlation_id": correlation_id,
            })),
        ))
    } else {
        Err((
            StatusCode::NOT_FOUND,
            format!("no local pending ask `{correlation_id}`"),
        ))
    }
}

#[allow(clippy::too_many_arguments)]
fn forward_thread_handoff(
    state: &Arc<AppState>,
    principal: &Principal,
    source_machine: String,
    slug: String,
    title: String,
    target: Option<Target>,
    body: String,
    subscribers: Vec<(String, SubMode)>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, String)> {
    let now = now_secs();
    let init = ThreadState::WaitingAgent {
        target: target.unwrap_or(Target::Any),
    };
    let summary = {
        let mut store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        let created = store
            .create_thread(&slug, &title, init, subscribers, now)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        // Message author is always server-stamped from the authenticated bearer token.
        store
            .append_message(&created.id, principal, "federation_handoff", &body, now)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        created
    };

    state.notify_post(principal, &summary.id);
    let _ = state.events.send(HubEvent {
        kind: "federation_thread_handoff".into(),
        thread_id: Some(summary.id.clone()),
        phase: Some("waiting_agent".into()),
        actor_handle: None,
        deliveries: Vec::new(),
        at: now,
    });

    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({
            "status": "accepted",
            "kind": "thread_handoff",
            "source_machine": source_machine,
            "thread_id": summary.id,
            "slug": summary.slug,
            "phase": "waiting_agent",
        })),
    ))
}

#[cfg(test)]
mod replay_tests {
    use super::*;
    use postbox_core::Config;

    fn new_store() -> Arc<Mutex<Store>> {
        Arc::new(Mutex::new(Store::open_in_memory(Config::default()).unwrap()))
    }

    fn status(claim: Result<(), (StatusCode, String)>) -> StatusCode {
        claim.map_or_else(|(status, _)| status, |()| StatusCode::OK)
    }

    #[test]
    fn r1_l1_replay_cache_covers_inclusive_clock_skew_boundary() {
        let store = Store::open_in_memory(Config::default()).unwrap();
        let state = AppState::new(store);
        let mut cache = ForwardReplayCache::default();

        // Request sent at `t0` carrying max future-skew timestamp `ts = t0 + 300`.
        let t0 = 1_700_000_000u64;
        let ts = t0 + MAX_FORWARD_CLOCK_SKEW_SECS;
        let mut hdrs = HeaderMap::new();
        hdrs.insert(HEADER_FORWARD_TIMESTAMP, ts.to_string().parse().unwrap());
        hdrs.insert(HEADER_FORWARD_NONCE, "boundary-nonce".parse().unwrap());

        let (parsed_ts, parsed_nonce) = validate_replay_headers(&hdrs, t0)
            .expect("valid header pair")
            .expect("header pair present");
        let nonce_exp = nonce_replay_expires_at(parsed_ts);
        let key = format!("nonce:{parsed_nonce}");
        cache
            .claim(&state, "relay:m9", &[(&key, "replayed", nonce_exp)], t0)
            .expect("initial claim succeeds");

        // At `boundary = ts + 300 = t0 + 600`, `validate_replay_headers` still accepts `ts`
        // (`abs_diff == 300 <= 300`). The replay cache must STILL reject the same nonce!
        let boundary = ts + MAX_FORWARD_CLOCK_SKEW_SECS;
        assert!(validate_replay_headers(&hdrs, boundary).is_ok());
        let err = cache
            .claim(
                &state,
                "relay:m9",
                &[(&key, "replayed", nonce_exp)],
                boundary,
            )
            .expect_err("L1: replay at inclusive skew boundary must still return 409");
        assert_eq!(err.0, StatusCode::CONFLICT);
        // One second later (`boundary + 1`), timestamp validation itself rejects the request.
        assert!(validate_replay_headers(&hdrs, boundary + 1).is_err());
    }

    #[test]
    fn s7_f3_flood_from_one_relay_cannot_evict_the_nonce_of_another_relay() {
        let state = AppState::new(Store::open_in_memory(Config::default()).unwrap());
        let mut cache = ForwardReplayCache::default();
        let t0 = 1_700_000_000u64;
        // The oldest expiry of the cache: an eviction by age takes this entry first.
        let victim = [("nonce:victim", "replayed", nonce_replay_expires_at(t0))];
        cache.claim(&state, "relay:m1", &victim, t0).unwrap();

        let far_expiry = nonce_replay_expires_at(t0 + MAX_FORWARD_CLOCK_SKEW_SECS);
        let refused = (0..MAX_FORWARD_REPLAY_ENTRIES)
            .filter_map(|n| {
                let nonce = format!("nonce:flood-{n}");
                cache
                    .claim(&state, "relay:m2", &[(&nonce, "replayed", far_expiry)], t0)
                    .err()
            })
            .map(|(status, _)| status)
            .collect::<Vec<_>>();

        let (status, _) = cache
            .claim(&state, "relay:m1", &victim, t0 + MAX_FORWARD_CLOCK_SKEW_SECS)
            .expect_err("a flood from m2 must not make the nonce of m1 usable again");
        assert_eq!(status, StatusCode::CONFLICT);
        cache
            .claim(&state, "relay:m1", &[("nonce:fresh", "replayed", far_expiry)], t0)
            .expect("m1 can still claim a fresh nonce");
        assert!(!refused.is_empty(), "the flood must reach the limit of m2");
        assert!(refused.iter().all(|status| *status == StatusCode::TOO_MANY_REQUESTS));
    }

    #[test]
    fn s7_f3_replay_limits_refuse_whole_claims_and_open_again_after_expiry() {
        let (store, other_store) = (new_store(), new_store());
        let mut cache = ForwardReplayCache::default();
        let mut claim = |store: &Arc<Mutex<Store>>, caller: &str, tokens: &[&str], now: u64| {
            let tokens = tokens.iter().map(|t| (*t, "replayed", 100)).collect::<Vec<_>>();
            status(cache.claim_with_limits(store, caller, &tokens, now, 3, 5))
        };
        const FULL: StatusCode = StatusCode::TOO_MANY_REQUESTS;

        assert_eq!(claim(&store, "m1", &["a", "b"], 1), StatusCode::OK);
        // Two tokens do not fit, and the refused claim must not keep one of them.
        assert_eq!(claim(&store, "m1", &["c", "d"], 1), FULL);
        assert_eq!(claim(&store, "m1", &["c"], 1), StatusCode::OK);
        assert_eq!(claim(&store, "m1", &["d"], 1), FULL);
        // A duplicate is a conflict also when the bucket is full.
        assert_eq!(claim(&store, "m1", &["d", "a"], 1), StatusCode::CONFLICT);

        // The limit of the store holds across callers, and each store has its own.
        assert_eq!(claim(&store, "m2", &["a", "b"], 1), StatusCode::OK);
        assert_eq!(claim(&store, "m3", &["a"], 1), FULL);
        assert_eq!(claim(&other_store, "m3", &["a"], 1), StatusCode::OK);

        assert_eq!(claim(&store, "m1", &["a"], 99), StatusCode::CONFLICT);
        assert_eq!(claim(&store, "m1", &["a", "b", "c"], 100), StatusCode::OK);
    }

    #[test]
    fn s7_f3_sweep_drops_the_buckets_of_a_dropped_store() {
        let (store, dropped) = (new_store(), new_store());
        let mut cache = ForwardReplayCache::default();
        for owner in [&store, &dropped] {
            cache
                .claim_with_limits(owner, "m1", &[("a", "replayed", 100)], 1, 3, 5)
                .unwrap();
        }
        drop(dropped);
        cache.sweep(1);
        assert_eq!(cache.buckets.len(), 1);
        cache.sweep(100);
        assert!(cache.buckets.is_empty());
    }

    /// Random claims against a plain list of the accepted tokens. An accepted token must stay
    /// refused until it expires, whatever the other callers do.
    #[test]
    fn s7_f3_property_no_order_of_claims_accepts_a_live_token_twice() {
        const PER_CALLER: usize = 4;
        const TOTAL: usize = 7;
        let mut seed: u64 = 0xf3_5eed_0000_0001;
        let mut next = |bound: u64| {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (seed >> 33) % bound
        };
        let stores = [new_store(), new_store()];
        let mut seen = HashMap::<StatusCode, usize>::new();
        for _ in 0..60 {
            let mut cache = ForwardReplayCache::default();
            let mut accepted: Vec<(usize, u64, String, u64)> = Vec::new();
            let mut now = 1_000;
            for _ in 0..80 {
                now += next(4);
                let (store, caller) = (next(2) as usize, next(3));
                let tokens = (0..=next(2))
                    .map(|_| (format!("t{}", next(8)), now + 1 + next(30)))
                    .collect::<HashMap<_, _>>();
                accepted.retain(|(_, _, _, exp)| *exp > now);

                let in_store = accepted.iter().filter(|(s, ..)| *s == store).count();
                let of_caller = |(s, c, ..): &&(usize, u64, String, u64)| *s == store && *c == caller;
                let in_bucket = accepted.iter().filter(of_caller).count();
                let expected = if accepted
                    .iter()
                    .filter(of_caller)
                    .any(|(_, _, token, _)| tokens.contains_key(token))
                {
                    StatusCode::CONFLICT
                } else if in_bucket + tokens.len() > PER_CALLER || in_store + tokens.len() > TOTAL {
                    StatusCode::TOO_MANY_REQUESTS
                } else {
                    StatusCode::OK
                };

                let refs = tokens
                    .iter()
                    .map(|(token, exp)| (token.as_str(), "replayed", *exp))
                    .collect::<Vec<_>>();
                let caller_key = format!("relay:m{caller}");
                let got = status(cache.claim_with_limits(
                    &stores[store],
                    &caller_key,
                    &refs,
                    now,
                    PER_CALLER,
                    TOTAL,
                ));
                assert_eq!(got, expected, "{caller_key} {tokens:?} at {now}: {accepted:?}");
                *seen.entry(got).or_default() += 1;
                if got == StatusCode::OK {
                    accepted.extend(tokens.into_iter().map(|(t, exp)| (store, caller, t, exp)));
                }
            }
        }
        assert_eq!(seen.len(), 3, "the run must reach each result: {seen:?}");
    }
}
