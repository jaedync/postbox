use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use postbox_core::rpc::{PeerMessage, RpcRequest, RpcResponse};
use postbox_core::Principal;
use serde::Deserialize;
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::{now_secs, AppState, HubEvent};

use super::http_client::http_request;
use super::peers::deliver_local_message;
use super::types::{ForwardEnvelope, PeerReplyPayload, RelayMessage};
use super::validation::{
    allow_local_federation, ensure_outbound_host_allowed, lock_inner, principal_matches_peer,
    require_relay_principal, validate_endpoint, validate_text_body,
};

const MAX_ASK_TIMEOUT_MS: u64 = 120_000;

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
}

fn default_ask_timeout_ms() -> u64 {
    30_000
}

#[derive(Deserialize)]
pub(super) struct PeerReplyBody {
    correlation_id: String,
    from: String,
    text: String,
}

struct RemoteTarget {
    endpoint: String,
    bearer_token: Option<String>,
}

fn lookup_remote_target(
    state: &AppState,
    peer_addr: &str,
) -> Result<Option<RemoteTarget>, (StatusCode, String)> {
    let inner = lock_inner(state)?;
    Ok(inner.peers.get(peer_addr).and_then(|p| {
        p.endpoint.as_ref().map(|endpoint| RemoteTarget {
            endpoint: endpoint.clone(),
            bearer_token: p.bearer_token.clone(),
        })
    }))
}

fn enforce_agent_identity(
    principal: &Principal,
    claimed: &str,
    field: &str,
) -> Result<(), (StatusCode, String)> {
    match principal {
        Principal::Human { .. } => Ok(()),
        Principal::Agent { id } => {
            if principal_matches_peer(id, claimed) {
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

async fn post_forward_envelope(
    endpoint: &str,
    token: Option<&str>,
    envelope: &ForwardEnvelope,
    action_label: &str,
) -> Result<(), (StatusCode, String)> {
    ensure_outbound_host_allowed(endpoint).await?;
    let payload = serde_json::to_value(envelope)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let resp = http_request(
        "POST",
        &format!("{endpoint}/api/federation/forward"),
        token,
        Some(payload),
        Duration::from_secs(5),
    )
    .await
    .map_err(|e| (StatusCode::BAD_GATEWAY, format!("remote {action_label} failed: {e}")))?;
    if resp.status >= 400 {
        // Never reflect remote response bodies in 502 errors (SSRF oracle defense, H6).
        return Err((
            StatusCode::BAD_GATEWAY,
            format!("remote daemon rejected {action_label} with HTTP {}", resp.status),
        ));
    }
    Ok(())
}

pub(super) async fn peer_send(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<PeerSendBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let principal = require_relay_principal(&state, &headers)?;
    enforce_agent_identity(&principal, &body.from, "from")?;
    validate_text_body(&body.text, "text")?;
    let correlation_id = body
        .correlation_id
        .unwrap_or_else(|| Uuid::now_v7().to_string());

    if let Some(target) = lookup_remote_target(&state, &body.to)? {
        let envelope = ForwardEnvelope::PeerSend {
            correlation_id: correlation_id.clone(),
            from: body.from,
            to: body.to.clone(),
            text: body.text,
            thread_id: body.thread_id,
        };
        post_forward_envelope(
            &target.endpoint,
            target.bearer_token.as_deref(),
            &envelope,
            "forward",
        )
        .await?;
        return Ok(Json(serde_json::json!({
            "status": "forwarded",
            "correlation_id": correlation_id,
            "to": body.to,
        })));
    }

    let msg = RelayMessage {
        id: Uuid::now_v7().to_string(),
        correlation_id: correlation_id.clone(),
        from: body.from,
        to: body.to.clone(),
        text: body.text,
        thread_id: body.thread_id.clone(),
        kind: "send".into(),
        at: now_secs(),
    };
    deliver_local_message(&state, msg).await?;
    let _ = state.events.send(HubEvent {
        kind: "peer_send".into(),
        thread_id: body.thread_id,
        phase: None,
        deliveries: Vec::new(),
        at: now_secs(),
    });
    Ok(Json(serde_json::json!({
        "status": "delivered",
        "correlation_id": correlation_id,
        "to": body.to,
    })))
}

pub(super) async fn peer_ask(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<PeerAskBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let principal = require_relay_principal(&state, &headers)?;
    enforce_agent_identity(&principal, &body.from, "from")?;
    validate_text_body(&body.text, "text")?;
    let reply_endpoint = match body.reply_endpoint.as_deref() {
        Some(ep) if !ep.trim().is_empty() => {
            let valid = validate_endpoint(ep)?;
            let registered_match = {
                let inner = lock_inner(&state)?;
                inner
                    .peers
                    .values()
                    .any(|p| p.endpoint.as_deref() == Some(valid.as_str()))
            };
            if !registered_match && !allow_local_federation() {
                return Err((
                    StatusCode::FORBIDDEN,
                    "reply_endpoint must match a registered peer endpoint".into(),
                ));
            }
            Some(valid)
        }
        _ => None,
    };
    let correlation_id = match body.correlation_id {
        Some(c) => {
            let trimmed = c.trim().to_string();
            if trimmed.is_empty() || trimmed.len() > 128 {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "correlation_id must be 1..=128 characters".into(),
                ));
            }
            trimmed
        }
        None => Uuid::now_v7().to_string(),
    };
    let timeout_ms = body.timeout_ms.clamp(1, MAX_ASK_TIMEOUT_MS);

    let (tx, rx) = oneshot::channel();
    {
        let mut pending = state.federation.pending_asks.lock().await;
        if pending.contains_key(&correlation_id) {
            return Err((
                StatusCode::CONFLICT,
                format!("correlation_id `{correlation_id}` is already active"),
            ));
        }
        pending.insert(correlation_id.clone(), tx);
    }

    if let Some(target) = lookup_remote_target(&state, &body.to)? {
        let envelope = ForwardEnvelope::PeerAsk {
            correlation_id: correlation_id.clone(),
            from: body.from,
            to: body.to,
            text: body.text,
            reply_endpoint,
            reply_token: None,
        };
        if let Err(err) = post_forward_envelope(
            &target.endpoint,
            target.bearer_token.as_deref(),
            &envelope,
            "ask",
        )
        .await
        {
            state.federation.pending_asks.lock().await.remove(&correlation_id);
            return Err(err);
        }
    } else {
        let msg = RelayMessage {
            id: Uuid::now_v7().to_string(),
            correlation_id: correlation_id.clone(),
            from: body.from,
            to: body.to,
            text: body.text,
            thread_id: None,
            kind: "ask".into(),
            at: now_secs(),
        };
        deliver_local_message(&state, msg).await?;
        let _ = state.events.send(HubEvent {
            kind: "peer_ask".into(),
            thread_id: None,
            phase: None,
            deliveries: Vec::new(),
            at: now_secs(),
        });
    }

    await_ask_reply(&state, &correlation_id, timeout_ms, rx).await
}

async fn await_ask_reply(
    state: &AppState,
    correlation_id: &str,
    timeout_ms: u64,
    rx: oneshot::Receiver<PeerReplyPayload>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
        Ok(Ok(reply)) => Ok(Json(serde_json::json!({
            "status": "replied",
            "correlation_id": correlation_id,
            "from": reply.from,
            "reply": reply.text,
        }))),
        Ok(Err(_)) => Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            "ask responder channel closed".into(),
        )),
        Err(_) => {
            state.federation.pending_asks.lock().await.remove(correlation_id);
            Err((
                StatusCode::GATEWAY_TIMEOUT,
                format!("ask `{correlation_id}` timed out after {timeout_ms} ms"),
            ))
        }
    }
}

pub(super) async fn peer_reply(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<PeerReplyBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let principal = require_relay_principal(&state, &headers)?;
    enforce_agent_identity(&principal, &body.from, "from")?;
    validate_text_body(&body.text, "text")?;

    // 1. Check local pending HTTP asks.
    if let Some(tx) = state
        .federation
        .pending_asks
        .lock()
        .await
        .remove(&body.correlation_id)
    {
        let _ = tx.send(PeerReplyPayload {
            from: body.from,
            text: body.text,
        });
        let _ = state.events.send(HubEvent {
            kind: "peer_reply".into(),
            thread_id: None,
            phase: None,
            deliveries: Vec::new(),
            at: now_secs(),
        });
        return Ok(Json(serde_json::json!({
            "status": "delivered",
            "correlation_id": body.correlation_id,
        })));
    }

    // 2. Check remote ask reply routes (originated from another daemon).
    if let Some(target) = resolve_remote_reply_route(&state, &body.correlation_id)? {
        let envelope = ForwardEnvelope::PeerReply {
            correlation_id: body.correlation_id.clone(),
            from: body.from,
            text: body.text,
        };
        post_forward_envelope(
            &target.endpoint,
            target.bearer_token.as_deref(),
            &envelope,
            "reply",
        )
        .await?;
        return Ok(Json(serde_json::json!({
            "status": "forwarded",
            "correlation_id": body.correlation_id,
        })));
    }

    // 3. Bridge reply to local Unix-socket broker asks if present.
    let rpc = state
        .handle_rpc(RpcRequest::Reply {
            ask_id: body.correlation_id.clone(),
            from: body.from,
            text: body.text,
        })
        .await;
    match rpc {
        RpcResponse::Ok { .. } => Ok(Json(serde_json::json!({
            "status": "delivered",
            "correlation_id": body.correlation_id,
        }))),
        RpcResponse::Err { .. } => Err((
            StatusCode::NOT_FOUND,
            format!("no pending ask for correlation_id `{}`", body.correlation_id),
        )),
    }
}

fn resolve_remote_reply_route(
    state: &AppState,
    correlation_id: &str,
) -> Result<Option<RemoteTarget>, (StatusCode, String)> {
    let mut inner = lock_inner(state)?;
    let Some(route) = inner.pending_remote_replies.remove(correlation_id) else {
        return Ok(None);
    };
    if let Some(endpoint) = route.reply_endpoint {
        return Ok(Some(RemoteTarget {
            endpoint,
            bearer_token: route.reply_token,
        }));
    }
    Ok(inner.peers.get(&route.reply_to_peer).and_then(|p| {
        p.endpoint.as_ref().map(|endpoint| RemoteTarget {
            endpoint: endpoint.clone(),
            bearer_token: p.bearer_token.clone(),
        })
    }))
}

pub(super) async fn peer_inbox(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(peer): AxumPath<String>,
) -> Result<Json<Vec<RelayMessage>>, (StatusCode, String)> {
    let principal = require_relay_principal(&state, &headers)?;
    enforce_agent_identity(&principal, &peer, "peer")?;

    let mut messages = {
        let mut inner = lock_inner(&state)?;
        inner.inboxes.remove(&peer).unwrap_or_default()
    };

    // Also drain any messages queued on the local Unix-socket broker for this peer.
    let unix_msgs: Vec<PeerMessage> = {
        let mut b = state.broker.lock().await;
        b.inboxes.remove(&peer).unwrap_or_default()
    };
    for m in unix_msgs {
        messages.push(RelayMessage {
            id: m.id.clone(),
            correlation_id: m.ask_id.clone().unwrap_or(m.id),
            from: m.from,
            to: m.to,
            text: m.text,
            thread_id: m.thread_id,
            kind: if m.ask_id.is_some() { "ask" } else { "send" }.into(),
            at: m.at,
        });
    }

    Ok(Json(messages))
}
