use std::sync::Arc;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use postbox_core::{Principal, SubMode, Target, ThreadState};
use uuid::Uuid;

use crate::{now_secs, AppState, HubEvent};

use super::peers::{deliver_local_message, enqueue_local_message};
use super::relay::{ask_target, enforce_ask_target, lookup_remote_target, recorded_ask};
use super::state::MAX_PENDING_REMOTE_REPLIES;
use super::types::{ForwardEnvelope, RelayMessage, RemoteReplyPhase, RemoteReplyRoute};
use super::validation::{
    lock_inner, require_relay_principal, resolve_peer_effective_key, validate_endpoint_with,
    validate_identifier, validate_text_body,
};

pub(super) async fn federation_forward(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(envelope): Json<ForwardEnvelope>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, String)> {
    let principal = require_relay_principal(&state, &headers)?;
    if let ForwardEnvelope::PeerSend { from, .. } | ForwardEnvelope::PeerAsk { from, .. } = &envelope {
        enforce_foreign_sender(&state, &principal, from)?;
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
            forward_peer_ask(
                &state,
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
            let from = relayed_answer_sender(&state, &principal, &correlation_id, from)?;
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

/// Another hub speaks for its own peers. A peer that a different token registered on this hub
/// speaks for itself.
fn enforce_foreign_sender(
    state: &AppState,
    principal: &Principal,
    from: &str,
) -> Result<(), (StatusCode, String)> {
    let Principal::Agent { id } = principal else {
        return Ok(());
    };
    let from = from.trim();
    let inner = lock_inner(state)?;
    let mut owners = inner
        .peers
        .values()
        .filter(|peer| {
            peer.endpoint.is_none()
                && (peer.address == from || (!from.contains('@') && peer.name == from))
        })
        .map(|peer| peer.owner_principal_id == *id)
        .peekable();
    if owners.peek().is_some() && !owners.any(|own| own) {
        return Err((
            StatusCode::FORBIDDEN,
            format!("agent `{id}` cannot relay a message from `{from}`"),
        ));
    }
    Ok(())
}

/// Another hub answers only an ask that this hub sent to it. All other asks belong to a peer here.
/// Returns the full name of the sender: the other hub can name its peer without the machine, and a
/// peer of this hub can have the same short name.
fn relayed_answer_sender(
    state: &AppState,
    principal: &Principal,
    correlation_id: &str,
    from: String,
) -> Result<String, (StatusCode, String)> {
    let remote = match ask_target(state, correlation_id)? {
        Some(target) if lookup_remote_target(state, &target)?.is_some() => Some(target),
        _ => None,
    };
    if let Some(asked) = remote.as_ref()
        && asked.split_once('@').is_some_and(|(name, _)| name == from.trim())
    {
        return Ok(asked.clone());
    }
    enforce_foreign_sender(state, principal, &from)?;
    if remote.is_none() {
        enforce_ask_target(state, principal, correlation_id)?;
    }
    Ok(from)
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

async fn forward_peer_ask(
    state: &AppState,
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
            let registered = inner
                .peers
                .values()
                .find(|p| p.endpoint.as_deref() == Some(ep.as_str()));
            match registered {
                Some(peer) => (Some(ep), peer.bearer_token.clone()),
                None if state.federation.allows_local_federation() => (Some(ep), reply_token),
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
