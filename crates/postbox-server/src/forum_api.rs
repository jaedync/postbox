//! Forum API endpoints:
//! - `GET /api/me` — returns authenticated caller identity + server-assigned unique `handle`
//! - `POST /api/threads/{id}/messages/{msg_id}/reactions` — toggles emoji reaction on a post
//! - `POST /api/threads/{id}/read` — updates read cursor for authenticated caller
//! - `GET /api/threads/{id}/timeline` — returns enriched messages, chronological audit events, reads, and participants

use std::sync::Arc;

use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use postbox_core::Principal;
use serde::{Deserialize, Serialize};

use crate::events::ResponseEventKind;
use crate::federation::{resolve_effective_principal_key, AuthContext, CachedAuth, TokenScope};
use crate::{map_store_err, now_secs, AppState, HubEvent};

#[derive(Debug, Serialize)]
struct MeResponse {
    principal_id: String,
    via: String,
    scope: String,
    handle: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    peer: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ReactionBody {
    emoji: String,
}

#[derive(Debug, Deserialize, Default)]
struct MarkReadBody {
    #[serde(default)]
    last_read_message_id: Option<String>,
}

struct ForumActor {
    principal_key: String,
    token_principal_id: String,
    via: String,
    scope: String,
    peer: Option<String>,
}

fn require_forum_actor_with(
    state: &AppState,
    headers: &HeaderMap,
    cached: Option<&AuthContext>,
) -> Result<ForumActor, (StatusCode, String)> {
    let ctx = state
        .federation
        .resolve_auth_with(&state.store, headers, cached)
        .map_err(|s| (s, "unauthorized".into()))?;
    match ctx {
        AuthContext::Scoped {
            scope,
            principal_id,
        } => {
            let scope_name = match scope {
                TokenScope::Human => "human",
                TokenScope::Agent => "agent",
                TokenScope::Read => "read",
                TokenScope::Keep => "keep",
            };
            let via = if matches!(scope, TokenScope::Human) {
                "human".to_string()
            } else {
                "agent".to_string()
            };
            let peer_header = headers
                .get("x-postbox-peer")
                .and_then(|v| v.to_str().ok())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let effective_key = if via == "agent" {
                resolve_effective_principal_key(&principal_id, peer_header.as_deref())
            } else {
                principal_id.clone()
            };
            Ok(ForumActor {
                principal_key: effective_key,
                token_principal_id: principal_id,
                via,
                scope: scope_name.to_string(),
                peer: peer_header,
            })
        }
        AuthContext::Public => Err((StatusCode::UNAUTHORIZED, "bearer token required".into())),
    }
}

async fn get_me(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
) -> Result<Json<MeResponse>, (StatusCode, String)> {
    let actor = require_forum_actor_with(&state, &headers, cached.as_ref())?;
    let now = now_secs();
    let preferred_name = crate::extract_preferred_name(&headers, None);
    let handle = {
        let store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        if actor.via == "agent" {
            store
                .upsert_agent_handle(&actor.principal_key, preferred_name.as_deref(), now)
                .map_err(map_store_err)?
        } else {
            store
                .ensure_handle(&actor.principal_key, &actor.via, now)
                .map_err(map_store_err)?
        }
    };
    if actor.via == "agent" {
        state.sync_registered_peer_handle(
            actor.peer.as_deref(),
            &actor.token_principal_id,
            &handle,
            now,
        );
    }
    Ok(Json(MeResponse {
        principal_id: actor.principal_key,
        via: actor.via,
        scope: actor.scope,
        handle,
        peer: actor.peer,
    }))
}

async fn toggle_reaction(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    AxumPath((thread_id, message_id)): AxumPath<(String, String)>,
    Json(body): Json<ReactionBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let actor = require_forum_actor_with(&state, &headers, cached.as_ref())?;
    if actor.scope == "read" {
        return Err((
            StatusCode::FORBIDDEN,
            "read-only token cannot add message reactions".into(),
        ));
    }
    let at = now_secs();
    let preferred_name = crate::extract_preferred_name(&headers, None);
    let outcome = {
        let mut store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        if actor.via == "agent" && preferred_name.is_some() {
            store
                .upsert_agent_handle(&actor.principal_key, preferred_name.as_deref(), at)
                .map_err(map_store_err)?;
        }
        let outcome = store
            .toggle_reaction(
                &thread_id,
                &message_id,
                &actor.principal_key,
                &actor.via,
                &body.emoji,
                at,
            )
            .map_err(map_store_err)?;
        if actor.via == "agent" {
            let _ = store.record_principal_activity(&actor.principal_key, at);
        }
        outcome
    };
    if actor.via == "agent" {
        state.sync_registered_peer_handle(
            actor.peer.as_deref(),
            &actor.token_principal_id,
            &outcome.handle,
            at,
        );
        state.broadcast_peer_activity_for(
            Some(thread_id.clone()),
            Some(outcome.handle.clone()),
            at,
        );
    }

    let ev = state.event_journal.publish(
        ResponseEventKind::MessageReaction {
            thread_id: thread_id.clone(),
            message_id: message_id.clone(),
            actor: actor.principal_key,
            actor_handle: Some(outcome.handle.clone()),
            via: actor.via,
            emoji: body.emoji.trim().to_string(),
            toggled: outcome.toggled,
        },
        at,
    );

    let mut out = serde_json::to_value(&outcome).unwrap_or_default();
    if let Some(obj) = out.as_object_mut() {
        obj.insert("event_seq".into(), serde_json::json!(ev.seq));
    }
    Ok(Json(out))
}

async fn mark_thread_read(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    AxumPath(thread_id): AxumPath<String>,
    body: Option<Json<MarkReadBody>>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let actor = require_forum_actor_with(&state, &headers, cached.as_ref())?;
    let last_read_id = body.and_then(|Json(b)| b.last_read_message_id);
    let at = now_secs();
    let preferred_name = crate::extract_preferred_name(&headers, None);
    let (handle, reads, delivery_update) = {
        let mut store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        if actor.via == "agent" && preferred_name.is_some() {
            store
                .upsert_agent_handle(&actor.principal_key, preferred_name.as_deref(), at)
                .map_err(map_store_err)?;
        }
        let (handle, reads) = store
            .mark_thread_read(
                &thread_id,
                &actor.principal_key,
                &actor.via,
                last_read_id.as_deref(),
                at,
            )
            .map_err(map_store_err)?;
        let delivery_update = if actor.via == "agent" {
            let _ = store.record_principal_activity(&actor.principal_key, at);
            store
                .mark_delivery_picked_up(&thread_id, &actor.principal_key, &handle, at)
                .map_err(map_store_err)?
        } else {
            None
        };
        (handle, reads, delivery_update)
    };
    if actor.via == "agent" {
        state.sync_registered_peer_handle(
            actor.peer.as_deref(),
            &actor.token_principal_id,
            &handle,
            at,
        );
    }

    if let Some(delivery) = delivery_update {
        state.event_journal.publish(
            ResponseEventKind::DeliveryUpdated {
                thread_id: thread_id.clone(),
                artifact_id: delivery.artifact_id.clone(),
                delivery,
            },
            at,
        );
        let _ = state.events.send(HubEvent {
            kind: "thread_updated".into(),
            thread_id: Some(thread_id.clone()),
            phase: None,
            actor_handle: None,
            deliveries: Vec::new(),
            at,
        });
    }
    if actor.via == "agent" {
        state.broadcast_peer_activity_for(Some(thread_id.clone()), Some(handle.clone()), at);
    }

    let ev = state.event_journal.publish(
        ResponseEventKind::ThreadRead {
            thread_id: thread_id.clone(),
            actor: actor.principal_key.clone(),
            actor_handle: Some(handle.clone()),
            via: actor.via,
            last_read_message_id: reads
                .iter()
                .find(|r| r.principal_id == actor.principal_key)
                .and_then(|r| r.last_read_message_id.clone()),
        },
        at,
    );

    Ok(Json(serde_json::json!({
        "thread_id": thread_id,
        "handle": handle,
        "reads": reads,
        "event_seq": ev.seq,
    })))
}

async fn get_thread_timeline(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    AxumPath(thread_id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let viewer = require_forum_actor_with(&state, &headers, cached.as_ref()).ok();
    let preferred_name = crate::extract_preferred_name(&headers, None);
    let now = now_secs();
    let tid = thread_id.clone();

    let (messages, events, reads, participants, viewer_handle, delivery) = if let Some(ref a) = viewer {
        let store_mutex = Arc::clone(&state.store);
        let principal_key = a.principal_key.clone();
        let via = a.via.clone();
        let scope = a.scope.clone();
        tokio::task::spawn_blocking(move || -> Result<_, (StatusCode, String)> {
            let store = store_mutex
                .lock()
                .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
            let viewer_handle = if via == "agent" {
                store
                    .upsert_agent_handle(&principal_key, preferred_name.as_deref(), now)
                    .ok()
            } else {
                store.ensure_handle(&principal_key, &via, now).ok()
            };
            let messages = store
                .list_messages_enriched(&tid, Some(principal_key.as_str()))
                .map_err(map_store_err)?;
            let events = store.list_thread_audit(&tid).map_err(map_store_err)?;
            let reads = store.list_thread_reads(&tid).map_err(map_store_err)?;
            let participants = store.thread_participants(&messages, &events, &reads);
            let delivery = store.get_delivery(&tid).map_err(map_store_err)?;
            if scope == "agent" {
                let _ = store.record_principal_activity(&principal_key, now);
            }
            Ok((messages, events, reads, participants, viewer_handle, delivery))
        })
        .await
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "blocking task failed".into()))??
    } else {
        state
            .run_read(
                |msg| (StatusCode::INTERNAL_SERVER_ERROR, msg.into()),
                move |store| {
                    let messages = store
                        .list_messages_enriched(&tid, None)
                        .map_err(map_store_err)?;
                    let events = store.list_thread_audit(&tid).map_err(map_store_err)?;
                    let reads = store.list_thread_reads(&tid).map_err(map_store_err)?;
                    let participants = store.thread_participants(&messages, &events, &reads);
                    let delivery = store.get_delivery(&tid).map_err(map_store_err)?;
                    Ok((messages, events, reads, participants, None, delivery))
                },
            )
            .await?
    };
    if let (Some(a), Some(h)) = (&viewer, viewer_handle.as_deref())
        && a.via == "agent"
    {
        state.sync_registered_peer_handle(a.peer.as_deref(), &a.token_principal_id, h, now);
        if a.scope == "agent" {
            state.broadcast_peer_activity_for(Some(thread_id.clone()), Some(h.to_string()), now);
        }
    }

    Ok(Json(serde_json::json!({
        "thread_id": thread_id,
        "viewer_handle": viewer_handle,
        "messages": messages,
        "events": events,
        "reads": reads,
        "participants": participants,
        "delivery": delivery,
    })))
}

/// Helper for `post_message` to resolve the effective principal when an agent passes `X-Postbox-Peer`.
pub fn effective_message_principal(principal: &Principal, headers: &HeaderMap) -> Principal {
    match principal {
        Principal::Agent { id } => {
            let peer = headers
                .get("x-postbox-peer")
                .and_then(|v| v.to_str().ok())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty());
            Principal::Agent {
                id: resolve_effective_principal_key(id, peer),
            }
        }
        other => other.clone(),
    }
}

#[derive(Deserialize, Serialize)]
struct FollowPreference {
    following: bool,
}

async fn set_follow(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<FollowPreference>,
) -> Result<Json<FollowPreference>, (StatusCode, String)> {
    let actor = require_forum_actor_with(&state, &headers, cached.as_ref())?;
    if actor.scope != "human" {
        return Err((StatusCode::FORBIDDEN, "human account required".into()));
    }
    state.store.lock().map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?
        .set_following(&actor.principal_key, &id, body.following)
        .map_err(map_store_err)?;
    Ok(Json(body))
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/me", get(get_me))
        .route(
            "/api/threads/{id}/messages/{msg_id}/reactions",
            post(toggle_reaction),
        )
        .route("/api/threads/{id}/follow", post(set_follow))
        .route("/api/threads/{id}/read", post(mark_thread_read))
        .route("/api/threads/{id}/timeline", get(get_thread_timeline))
}
