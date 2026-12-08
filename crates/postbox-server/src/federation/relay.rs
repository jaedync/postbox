use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use postbox_core::rpc::PeerMessage;
use postbox_core::Principal;
use postbox_store::{ActivityKind, ActivityStatus, NewActivity};
use serde::Deserialize;
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::events::ResponseEventKind;
use crate::liveness::{
    clamp_ask_timeout_ms, AskFailureReason, AskResolution, RegisterAskError,
    DEFAULT_ASK_TIMEOUT_MS,
};
use crate::{now_secs, AppState, HubEvent};

use super::http_client::http_request;
use super::peers::deliver_local_message;
use super::types::{ForwardEnvelope, RelayMessage};
use super::validation::{
    allow_local_federation, ensure_outbound_host_allowed, lock_inner, principal_owns_peer,
    require_relay_principal, resolve_effective_principal_key, resolve_peer_effective_key,
    validate_endpoint, validate_text_body,
};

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

struct RemoteTarget {
    endpoint: String,
    bearer_token: Option<String>,
    created_at: Option<u64>,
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
            created_at: None,
        })
    }))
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
    rec: PeerTrafficRecord<'_>,
) {
    let from_handle = state.resolve_peer_handle(rec.from_peer, "agent", rec.at);
    let to_handle = state.resolve_peer_handle(rec.to_peer, "agent", rec.at);
    let activity_key = resolve_sender_activity_key(state, principal, rec.from_peer);
    if let Ok(mut store) = state.store.lock() {
        let thread_title = rec
            .thread_id
            .as_deref()
            .and_then(|tid| store.get_thread(tid).ok().map(|t| t.title));
        let _ = store.record_activity(NewActivity {
            kind: rec.kind,
            correlation_id: rec.correlation_id,
            from_peer: rec.from_peer.to_string(),
            from_handle: from_handle.clone(),
            to_peer: Some(rec.to_peer.to_string()),
            to_handle: Some(to_handle),
            thread_id: rec.thread_id.clone(),
            thread_title,
            body: rec.body.to_string(),
            status: rec.status,
            latency_ms: None,
            created_at: rec.at,
        });
        let _ = store.record_principal_activity(&activity_key, rec.at);
    }
    state.broadcast_peer_activity_for(rec.thread_id, Some(from_handle), rec.at);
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
    if let Ok(mut store) = state.store.lock() {
        let _ = store.complete_ask_activity(
            correlation_id,
            from_peer,
            &from_handle,
            reply_body,
            latency_ms,
            at,
        );
        let _ = store.record_principal_activity(&activity_key, at);
    }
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
    enforce_agent_identity(&state, &principal, &body.from, "from")?;
    validate_text_body(&body.text, "text")?;
    let correlation_id = body
        .correlation_id
        .unwrap_or_else(|| Uuid::now_v7().to_string());

    if let Some(target) = lookup_remote_target(&state, &body.to)? {
        let at = now_secs();
        let envelope = ForwardEnvelope::PeerSend {
            correlation_id: correlation_id.clone(),
            from: body.from.clone(),
            to: body.to.clone(),
            text: body.text.clone(),
            thread_id: body.thread_id.clone(),
        };
        post_forward_envelope(
            &target.endpoint,
            target.bearer_token.as_deref(),
            &envelope,
            "forward",
        )
        .await?;
        record_peer_traffic_event(
            &state,
            &principal,
            PeerTrafficRecord {
                kind: ActivityKind::Send,
                correlation_id: Some(correlation_id.clone()),
                from_peer: &body.from,
                to_peer: &body.to,
                thread_id: body.thread_id,
                body: &body.text,
                status: ActivityStatus::Sent,
                at,
            },
        );
        return Ok(Json(serde_json::json!({
            "status": "forwarded",
            "correlation_id": correlation_id,
            "to": body.to,
        })));
    }

    let at = now_secs();
    let msg_id = Uuid::now_v7().to_string();
    let msg = RelayMessage {
        id: msg_id.clone(),
        correlation_id: correlation_id.clone(),
        from: body.from.clone(),
        to: body.to.clone(),
        text: body.text.clone(),
        thread_id: body.thread_id.clone(),
        kind: "send".into(),
        at,
    };
    deliver_local_message(&state, msg).await?;
    record_peer_traffic_event(
        &state,
        &principal,
        PeerTrafficRecord {
            kind: ActivityKind::Send,
            correlation_id: Some(correlation_id.clone()),
            from_peer: &body.from,
            to_peer: &body.to,
            thread_id: body.thread_id.clone(),
            body: &body.text,
            status: ActivityStatus::Sent,
            at,
        },
    );
    state.event_journal.publish(
        ResponseEventKind::PeerMessage {
            message_id: msg_id,
            from: body.from,
            to: body.to.clone(),
            text: body.text,
            thread_id: body.thread_id.clone(),
            ask_id: None,
        },
        at,
    );
    let _ = state.events.send(HubEvent {
        kind: "peer_send".into(),
        thread_id: body.thread_id,
        phase: None,
        actor_handle: None,
        deliveries: Vec::new(),
        at,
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
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, Json<serde_json::Value>)> {
    let principal = require_relay_principal(&state, &headers).map_err(map_text_err)?;
    enforce_agent_identity(&state, &principal, &body.from, "from").map_err(map_text_err)?;
    validate_text_body(&body.text, "text").map_err(map_text_err)?;
    let reply_endpoint = match body.reply_endpoint.as_deref() {
        Some(ep) if !ep.trim().is_empty() => {
            let valid = validate_endpoint(ep).map_err(map_text_err)?;
            let registered_match = {
                let inner = lock_inner(&state).map_err(map_text_err)?;
                inner
                    .peers
                    .values()
                    .any(|p| p.endpoint.as_deref() == Some(valid.as_str()))
            };
            if !registered_match && !allow_local_federation() {
                return Err(json_err(
                    StatusCode::FORBIDDEN,
                    "reply_endpoint must match a registered peer endpoint",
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
                return Err(json_err(
                    StatusCode::BAD_REQUEST,
                    "correlation_id must be 1..=128 characters",
                ));
            }
            trimmed
        }
        None => Uuid::now_v7().to_string(),
    };
    let timeout_ms = clamp_ask_timeout_ms(Some(body.timeout_ms));
    let at = now_secs();

    let rx = match state.liveness.register_ask(
        correlation_id.clone(),
        body.from.clone(),
        body.to.clone(),
        at,
        timeout_ms,
    ) {
        Ok(rx) => rx,
        Err(RegisterAskError::DuplicateAskId) => {
            return Err((
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "error": format!("correlation_id `{correlation_id}` is already active"),
                    "code": "duplicate_ask_id",
                })),
            ));
        }
        Err(RegisterAskError::CycleDetected { cycle }) => {
            let reason = AskFailureReason::CycleDetected {
                cycle: cycle.clone(),
            };
            let err_msg = reason.describe(&correlation_id, &body.to);
            state.publish_ask_failed(
                correlation_id.clone(),
                body.from.clone(),
                body.to.clone(),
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
    };

    if let Some(reason) = state.check_target_liveness(&body.to, at).await {
        if let Some(ev) = state.liveness.fail_ask(&correlation_id, reason.clone(), at) {
            state.publish_ask_failed(ev.ask_id, ev.asker, ev.target, &ev.reason, at);
        }
        return Err(ask_failure_http_error(&correlation_id, &body.to, &reason));
    }

    if let Some(target) = lookup_remote_target(&state, &body.to).map_err(map_text_err)? {
        let envelope = ForwardEnvelope::PeerAsk {
            correlation_id: correlation_id.clone(),
            from: body.from.clone(),
            to: body.to.clone(),
            text: body.text.clone(),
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
            let _ = state
                .liveness
                .fail_ask(&correlation_id, AskFailureReason::Cancelled, now_secs());
            return Err(map_text_err(err));
        }
        record_peer_traffic_event(
            &state,
            &principal,
            PeerTrafficRecord {
                kind: ActivityKind::Ask,
                correlation_id: Some(correlation_id.clone()),
                from_peer: &body.from,
                to_peer: &body.to,
                thread_id: None,
                body: &body.text,
                status: ActivityStatus::Pending,
                at,
            },
        );
    } else {
        let msg_id = Uuid::now_v7().to_string();
        let msg = RelayMessage {
            id: msg_id.clone(),
            correlation_id: correlation_id.clone(),
            from: body.from.clone(),
            to: body.to.clone(),
            text: body.text.clone(),
            thread_id: None,
            kind: "ask".into(),
            at,
        };
        if let Err(err) = deliver_local_message(&state, msg).await {
            let _ = state
                .liveness
                .fail_ask(&correlation_id, AskFailureReason::Cancelled, now_secs());
            return Err(map_text_err(err));
        }
        record_peer_traffic_event(
            &state,
            &principal,
            PeerTrafficRecord {
                kind: ActivityKind::Ask,
                correlation_id: Some(correlation_id.clone()),
                from_peer: &body.from,
                to_peer: &body.to,
                thread_id: None,
                body: &body.text,
                status: ActivityStatus::Pending,
                at,
            },
        );
        state.event_journal.publish(
            ResponseEventKind::PeerMessage {
                message_id: msg_id,
                from: body.from.clone(),
                to: body.to.clone(),
                text: body.text,
                thread_id: None,
                ask_id: Some(correlation_id.clone()),
            },
            at,
        );
        let _ = state.events.send(HubEvent {
            kind: "peer_ask".into(),
            thread_id: None,
            phase: None,
            actor_handle: None,
            deliveries: Vec::new(),
            at,
        });
    }

    if !body.wait {
        return Ok((
            StatusCode::ACCEPTED,
            Json(serde_json::json!({
                "status": "pending",
                "correlation_id": correlation_id,
                "ask_id": correlation_id,
                "to": body.to,
                "timeout_ms": timeout_ms,
            })),
        ));
    }

    await_ask_reply(&state, &correlation_id, &body.to, timeout_ms, rx).await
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

async fn await_ask_reply(
    state: &AppState,
    correlation_id: &str,
    target: &str,
    timeout_ms: u64,
    rx: oneshot::Receiver<AskResolution>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, Json<serde_json::Value>)> {
    match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
        Ok(Ok(AskResolution::Replied { from, text })) => Ok((
            StatusCode::OK,
            Json(serde_json::json!({
                "status": "replied",
                "correlation_id": correlation_id,
                "from": from,
                "reply": text,
            })),
        )),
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

pub(super) async fn peer_reply(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<PeerReplyBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let principal = require_relay_principal(&state, &headers)?;
    enforce_agent_identity(&state, &principal, &body.from, "from")?;
    validate_text_body(&body.text, "text")?;
    let at = now_secs();

    // 1. Check unified liveness registry (covers both HTTP `/api/peers/ask` and Unix/HTTP `RpcRequest::Ask`).
    if let Some(latency_ms) = state.liveness.complete_reply_with_latency(
        &body.correlation_id,
        body.from.clone(),
        body.text.clone(),
        at,
    ) {
        record_reply_activity(
            &state,
            &principal,
            &body.correlation_id,
            &body.from,
            &body.text,
            latency_ms,
            at,
        );
        state.event_journal.publish(
            ResponseEventKind::AskReplied {
                ask_id: body.correlation_id.clone(),
                from: body.from,
                reply: body.text,
            },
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
        return Ok(Json(serde_json::json!({
            "status": "delivered",
            "correlation_id": body.correlation_id,
        })));
    }

    // 2. Check remote ask reply routes (originated from another daemon).
    if let Some(target) = resolve_remote_reply_route(&state, &body.correlation_id)? {
        let envelope = ForwardEnvelope::PeerReply {
            correlation_id: body.correlation_id.clone(),
            from: body.from.clone(),
            text: body.text.clone(),
        };
        post_forward_envelope(
            &target.endpoint,
            target.bearer_token.as_deref(),
            &envelope,
            "reply",
        )
        .await?;
        let latency_ms = target
            .created_at
            .map(|c| at.saturating_sub(c).saturating_mul(1000))
            .unwrap_or(0);
        record_reply_activity(
            &state,
            &principal,
            &body.correlation_id,
            &body.from,
            &body.text,
            latency_ms,
            at,
        );
        return Ok(Json(serde_json::json!({
            "status": "forwarded",
            "correlation_id": body.correlation_id,
        })));
    }

    // 3. Deliver directly if a live `postbox watch --ask` / `/api/wait` subscriber is waiting.
    if state.event_journal.has_ask_watcher(&body.correlation_id) {
        let ask_created_at = state
            .store
            .lock()
            .ok()
            .and_then(|st| st.lookup_ask_created_at(&body.correlation_id).ok().flatten());
        let latency_ms = ask_created_at
            .map(|c| at.saturating_sub(c).saturating_mul(1000))
            .unwrap_or(0);
        record_reply_activity(
            &state,
            &principal,
            &body.correlation_id,
            &body.from,
            &body.text,
            latency_ms,
            at,
        );
        state.event_journal.publish(
            ResponseEventKind::AskReplied {
                ask_id: body.correlation_id.clone(),
                from: body.from,
                reply: body.text,
            },
            at,
        );
        return Ok(Json(serde_json::json!({
            "status": "delivered",
            "correlation_id": body.correlation_id,
        })));
    }

    Err((
        StatusCode::NOT_FOUND,
        format!("no pending ask for correlation_id `{}`", body.correlation_id),
    ))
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
            created_at: Some(route.created_at),
        }));
    }
    Ok(inner.peers.get(&route.reply_to_peer).and_then(|p| {
        p.endpoint.as_ref().map(|endpoint| RemoteTarget {
            endpoint: endpoint.clone(),
            bearer_token: p.bearer_token.clone(),
            created_at: Some(route.created_at),
        })
    }))
}

pub(super) async fn peer_inbox(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(peer): AxumPath<String>,
) -> Result<Json<Vec<RelayMessage>>, (StatusCode, String)> {
    let principal = require_relay_principal(&state, &headers)?;
    enforce_agent_identity(&state, &principal, &peer, "peer")?;

    let mut messages: Vec<RelayMessage> = {
        let mut inner = lock_inner(&state)?;
        inner
            .inboxes
            .remove(&peer)
            .map(Vec::from)
            .unwrap_or_default()
    };

    // Also drain any messages queued on the local Unix-socket broker for this peer.
    let unix_msgs: Vec<PeerMessage> = {
        let mut b = state.broker.lock().await;
        b.inboxes
            .remove(&peer)
            .map(Vec::from)
            .unwrap_or_default()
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
