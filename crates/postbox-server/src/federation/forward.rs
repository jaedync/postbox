use std::sync::Arc;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use postbox_core::{Principal, SubMode, Target, ThreadState};
use uuid::Uuid;

use crate::{now_secs, AppState, HubEvent};

use super::peers::{deliver_local_message, enqueue_local_message};
use super::relay::{ask_target, lookup_remote_target, recorded_ask};
use super::state::MAX_PENDING_REMOTE_REPLIES;
use super::types::{ForwardEnvelope, RelayMessage, RemoteReplyPhase, RemoteReplyRoute};
use super::validation::{
    lock_inner, require_federation_forward_caller, resolve_peer_effective_key,
    validate_endpoint_with, validate_identifier, validate_text_body, ForwardCaller,
};

pub(super) async fn federation_forward(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(envelope): Json<ForwardEnvelope>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, String)> {
    let caller = require_federation_forward_caller(&state, &headers)?;
    if let ForwardEnvelope::PeerSend { from, .. } | ForwardEnvelope::PeerAsk { from, .. } = &envelope {
        enforce_forward_sender(&state, &caller, from)?;
    }
    match envelope {
        ForwardEnvelope::PeerSend {
            correlation_id,
            from,
            to,
            text,
            thread_id,
        } => forward_peer_send(&state, correlation_id, from, to, text, thread_id).await,
        ForwardEnvelope::PeerAsk {
            correlation_id,
            from,
            to,
            text,
            reply_endpoint,
            reply_token,
        } => {
            let relay_machine = match &caller {
                ForwardCaller::Relay { machine } => Some(machine.as_str()),
                ForwardCaller::Human(_) => None,
            };
            forward_peer_ask(
                &state,
                relay_machine,
                correlation_id,
                from,
                to,
                text,
                reply_endpoint,
                reply_token,
            )
            .await
        }
        ForwardEnvelope::PeerReply {
            correlation_id,
            from,
            text,
        } => {
            let from = relayed_answer_sender(&state, &caller, &correlation_id, from)?;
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

/// PB-B01: Enforce that a `Relay` token can only forward messages from peers registered as
/// remote endpoints (`endpoint.is_some()`) on that relay's bound machine, and never local peers
/// or arbitrary unregistered strings.
fn enforce_forward_sender(
    state: &AppState,
    caller: &ForwardCaller,
    from: &str,
) -> Result<(), (StatusCode, String)> {
    let ForwardCaller::Relay { machine } = caller else {
        return Ok(());
    };
    let from = from.trim();
    if from.is_empty() {
        return Err((StatusCode::BAD_REQUEST, "from must not be empty".into()));
    }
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
    Ok(())
}

/// Another hub answers only an ask that this hub sent to a remote peer belonging to that relay's
/// bound machine. Returns the full name of the sender.
fn relayed_answer_sender(
    state: &AppState,
    caller: &ForwardCaller,
    correlation_id: &str,
    from: String,
) -> Result<String, (StatusCode, String)> {
    let remote = match ask_target(state, correlation_id)? {
        Some(target) if lookup_remote_target(state, &target)?.is_some() => Some(target),
        _ => None,
    };
    match caller {
        ForwardCaller::Human(_) => {
            if let Some(asked) = remote.as_ref()
                && asked.split_once('@').is_some_and(|(name, _)| name == from.trim())
            {
                return Ok(asked.clone());
            }
            Ok(from)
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
    validate_text_body(&text, "text")?;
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
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, String)> {
    validate_text_body(&text, "text")?;
    let validated_reply_endpoint = match reply_endpoint.as_deref() {
        Some(ep) if !ep.trim().is_empty() => {
            Some(validate_endpoint_with(ep, state.federation.allows_local_federation())?)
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
        inner.pending_remote_replies.insert(
            correlation_id.clone(),
            RemoteReplyRoute {
                reply_to_peer: from.clone(),
                asked_peer: to.clone(),
                reply_endpoint: safe_endpoint,
                reply_token: safe_token,
                created_at: now,
                phase: RemoteReplyPhase::Pending,
            },
        );
        expired
    };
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
    let mut broker = state.broker.lock().await;
    let event = enqueue_local_message(state, &mut broker, msg)?;
    state.event_journal.publish(event, now);
    drop(broker);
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
    validate_text_body(&text, "text")?;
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
    state: &AppState,
    principal: &Principal,
    source_machine: String,
    slug: String,
    title: String,
    target: Option<Target>,
    body: String,
    subscribers: Vec<(String, SubMode)>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, String)> {
    let valid_source = validate_identifier(&source_machine, "source_machine")?;
    let valid_slug = validate_identifier(&slug, "slug")?;
    validate_text_body(&title, "title")?;
    validate_text_body(&body, "body")?;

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
            .create_thread(&valid_slug, &title, init, subscribers, now)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        // Message author is always server-stamped from the authenticated bearer token.
        store
            .append_message(&created.id, principal, "federation_handoff", &body, now)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        created
    };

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
            "source_machine": valid_source,
            "thread_id": summary.id,
            "slug": summary.slug,
            "phase": "waiting_agent",
        })),
    ))
}
