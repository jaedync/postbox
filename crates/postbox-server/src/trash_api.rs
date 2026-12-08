//! Human-only Safe Trash & 30-day restore endpoints plus admin status endpoint.

use std::sync::Arc;

use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use postbox_store::DEFAULT_TRASH_TTL_SECS;
use serde::Deserialize;

use crate::artifacts_api::map_artifact_err;
use crate::events::ResponseEventKind;
use crate::federation::require_human;
use crate::{map_store_err, now_secs, vapid_public_key_from_env, AppState, HubEvent};

type JsonErr = (StatusCode, Json<serde_json::Value>);

fn wrap_err((status, msg): (StatusCode, String)) -> JsonErr {
    (status, Json(serde_json::json!({ "error": msg })))
}

#[derive(Deserialize)]
pub(crate) struct PurgeQuery {
    now: Option<String>,
}

fn is_truthy_now(val: Option<&str>) -> bool {
    matches!(
        val.map(str::trim).map(str::to_ascii_lowercase).as_deref(),
        Some("1" | "true" | "yes")
    )
}

fn emit_thread_updated(state: &AppState, thread_id: &str, phase: &str, actor: &str, at: u64) {
    state.event_journal.publish(
        ResponseEventKind::ThreadStateChanged {
            thread_id: thread_id.to_string(),
            phase: phase.to_string(),
            actor: Some(actor.to_string()),
            deliveries: Vec::new(),
        },
        at,
    );
    let _ = state.events.send(HubEvent {
        kind: "thread_updated".into(),
        thread_id: Some(thread_id.to_string()),
        phase: Some(phase.to_string()),
        actor_handle: None,
        deliveries: Vec::new(),
        at,
    });
}

/// `GET /api/trash` (human-only): list trashed threads and artifacts.
async fn list_trash(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, JsonErr> {
    let _human = require_human(&state, &headers).map_err(wrap_err)?;
    let listing = {
        let store = state
            .store
            .lock()
            .map_err(|_| wrap_err((StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into())))?;
        store.list_trash().map_err(map_store_err).map_err(wrap_err)?
    };
    Ok(Json(serde_json::to_value(listing).unwrap_or_default()))
}

/// `POST /api/threads/{id}/trash` (human-only): soft-delete a thread for 30 days.
async fn trash_thread(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, JsonErr> {
    let actor = require_human(&state, &headers).map_err(wrap_err)?;
    let at = now_secs();
    let receipt = {
        let mut store = state
            .store
            .lock()
            .map_err(|_| wrap_err((StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into())))?;
        store
            .trash_thread(&id, &actor, at, DEFAULT_TRASH_TTL_SECS)
            .map_err(map_store_err)
            .map_err(wrap_err)?
    };
    emit_thread_updated(&state, &receipt.id, "trashed", &actor, at);
    Ok(Json(serde_json::json!({
        "ok": true,
        "id": receipt.id,
        "trashed_at": receipt.trashed_at,
        "purge_at": receipt.purge_at,
        "trashed_by": receipt.trashed_by,
    })))
}

/// `POST /api/threads/{id}/restore` (human-only): restore a trashed thread.
async fn restore_thread(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, JsonErr> {
    let actor = require_human(&state, &headers).map_err(wrap_err)?;
    let at = now_secs();
    let summary = {
        let mut store = state
            .store
            .lock()
            .map_err(|_| wrap_err((StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into())))?;
        store
            .restore_thread(&id, &actor, at)
            .map_err(map_store_err)
            .map_err(wrap_err)?
    };
    let phase = serde_json::to_value(&summary.record.state)
        .ok()
        .and_then(|v| v.get("phase").and_then(|p| p.as_str()).map(String::from))
        .unwrap_or_else(|| "restored".into());
    emit_thread_updated(&state, &summary.id, &phase, &actor, at);
    Ok(Json(serde_json::json!({
        "ok": true,
        "id": summary.id,
    })))
}

/// `DELETE /api/threads/{id}` (human-only): permanently purge a thread (requires `?now=1` or already trashed).
async fn purge_thread(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<PurgeQuery>,
) -> Result<Json<serde_json::Value>, JsonErr> {
    let actor = require_human(&state, &headers).map_err(wrap_err)?;
    let force = is_truthy_now(q.now.as_deref());
    let at = now_secs();
    {
        let mut store = state
            .store
            .lock()
            .map_err(|_| wrap_err((StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into())))?;
        store
            .purge_thread(&id, force, &actor, at)
            .map_err(map_store_err)
            .map_err(wrap_err)?;
    }
    emit_thread_updated(&state, &id, "purged", &actor, at);
    Ok(Json(serde_json::json!({
        "ok": true,
        "id": id,
        "purged": true,
    })))
}

/// `POST /api/artifacts/{id}/trash` (human-only): soft-delete an artifact for 30 days.
async fn trash_artifact(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, JsonErr> {
    let actor = require_human(&state, &headers).map_err(wrap_err)?;
    let at = now_secs();
    let receipt = {
        let mut store = state
            .store
            .lock()
            .map_err(|_| wrap_err((StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into())))?;
        store
            .trash_artifact(&id, &actor, at, DEFAULT_TRASH_TTL_SECS)
            .map_err(map_artifact_err)?
    };
    Ok(Json(serde_json::json!({
        "ok": true,
        "id": receipt.id,
        "trashed_at": receipt.trashed_at,
        "purge_at": receipt.purge_at,
        "trashed_by": receipt.trashed_by,
    })))
}

/// `POST /api/artifacts/{id}/restore` (human-only): restore a trashed artifact.
async fn restore_artifact(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, JsonErr> {
    let actor = require_human(&state, &headers).map_err(wrap_err)?;
    let at = now_secs();
    let rec = {
        let mut store = state
            .store
            .lock()
            .map_err(|_| wrap_err((StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into())))?;
        store
            .restore_artifact(&id, &actor, at)
            .map_err(map_artifact_err)?
    };
    Ok(Json(serde_json::json!({
        "ok": true,
        "id": rec.id,
    })))
}

/// `DELETE /api/artifacts/{id}` (human-only): permanently purge an artifact.
/// Requires prior trash unless `?now=1` is supplied, matching `DELETE /api/threads/{id}`.
pub(crate) async fn purge_artifact(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<PurgeQuery>,
) -> Result<Json<serde_json::Value>, JsonErr> {
    let actor = require_human(&state, &headers).map_err(wrap_err)?;
    let force = is_truthy_now(q.now.as_deref());
    let at = now_secs();
    {
        let mut store = state
            .store
            .lock()
            .map_err(|_| wrap_err((StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into())))?;
        store
            .purge_artifact(&id, force, &actor, at)
            .map_err(map_artifact_err)?;
    }
    Ok(Json(serde_json::json!({
        "ok": true,
        "id": id,
        "purged": true,
    })))
}

fn count_valid_paintings(dir: Option<&std::path::Path>) -> u64 {
    let Some(path) = dir else {
        return 0;
    };
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    let mut count = 0u64;
    for entry in entries.flatten() {
        let name = entry.file_name();
        if let Some(s) = name.to_str()
            && crate::web_assets::is_valid_painting_filename(s)
            && entry.file_type().map(|ft| ft.is_file()).unwrap_or(false)
        {
            count += 1;
        }
    }
    count
}

/// `GET /api/admin/status` (human-only): return runtime mode, version, uptime, storage, and feature counts.
async fn admin_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, JsonErr> {
    let _human = require_human(&state, &headers).map_err(wrap_err)?;
    let stats = {
        let store = state
            .store
            .lock()
            .map_err(|_| wrap_err((StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into())))?;
        store.admin_stats().map_err(map_store_err).map_err(wrap_err)?
    };
    let uptime_secs = now_secs().saturating_sub(state.started_at);
    let paintings_count = count_valid_paintings(state.paintings_dir.as_deref());
    let push_enabled = vapid_public_key_from_env().is_some();

    Ok(Json(serde_json::json!({
        "mode": state.mode,
        "version": env!("CARGO_PKG_VERSION"),
        "uptime_secs": uptime_secs,
        "db_bytes": stats.db_bytes,
        "threads_total": stats.threads_total,
        "artifacts_total": stats.artifacts_total,
        "trash_total": stats.trash_total,
        "paintings_count": paintings_count,
        "push_enabled": push_enabled,
    })))
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/trash", get(list_trash))
        .route("/api/threads/{id}/trash", post(trash_thread))
        .route("/api/threads/{id}/restore", post(restore_thread))
        .route("/api/threads/{id}", delete(purge_thread))
        .route("/api/artifacts/{id}/trash", post(trash_artifact))
        .route("/api/artifacts/{id}/restore", post(restore_artifact))
        .route("/api/admin/status", get(admin_status))
}
