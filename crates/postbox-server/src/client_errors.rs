//! Errors of the pages, from the browser that had them:
//! - `POST /api/client-errors`: a page reports one error. The hub logs a new one
//! - `GET /api/client-errors?since=<unix>`: the errors since then, newest first, for the agent that looks after the hub
use std::sync::Arc;

use axum::extract::{DefaultBodyLimit, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::get;
use axum::{Json, Router};
use postbox_core::Principal;
use postbox_store::client_errors::{ClientError, NewClientError};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::federation::CachedAuth;
use crate::{map_store_err, now_secs, AppState};

type ApiError = (StatusCode, String);

const MAX_REPORT_BYTES: usize = 8 * 1024;

/// A page of a newer release can send more fields than this hub knows.
#[derive(Deserialize)]
struct Report {
    area: String,
    step: String,
    name: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    source: String,
    #[serde(default)]
    device: String,
    #[serde(default)]
    ui_version: String,
}

fn poisoned<T>(_: T) -> ApiError {
    (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into())
}

fn reader(state: &AppState, headers: &HeaderMap, auth: &CachedAuth) -> Result<String, ApiError> {
    let principal = state.authenticate_headers_with(headers, auth.0.as_ref()).map_err(|status| (status, "unauthorized".to_string()))?;
    match principal {
        Principal::Human { id } => Ok(format!("human:{id}")),
        Principal::Agent { id } => Ok(format!("agent:{id}")),
        Principal::Public => Err((StatusCode::UNAUTHORIZED, "token required".into())),
    }
}

async fn report(
    State(state): State<Arc<AppState>>,
    auth: CachedAuth,
    headers: HeaderMap,
    Json(body): Json<Report>,
) -> Result<StatusCode, ApiError> {
    let reader = reader(&state, &headers, &auth)?;
    let Report { area, step, name, message, source, device, ui_version } = body;
    let error = NewClientError { area, step, name, message, source, device, ui_version };
    let saved = state.store.lock().map_err(poisoned)?.record_client_error(&reader, &error, now_secs()).map_err(map_store_err)?;
    if saved.count == 1 {
        // `tracing` prints a field with the name `message` without quotes, so this text could look like other fields.
        let ClientError { reader, area, step, name, message: text, source, device, ui_version, .. } = saved;
        tracing::warn!(reader, area, step, name, text, source, device, ui_version, "a page reported an error");
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct Since {
    #[serde(default)]
    since: u64,
}

async fn list(
    State(state): State<Arc<AppState>>,
    auth: CachedAuth,
    headers: HeaderMap,
    Query(Since { since }): Query<Since>,
) -> Result<Json<Value>, ApiError> {
    reader(&state, &headers, &auth)?;
    let errors = state.store.lock().map_err(poisoned)?.list_client_errors(since).map_err(map_store_err)?;
    Ok(Json(json!({ "errors": errors })))
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new().route("/api/client-errors", get(list).post(report)).layer(DefaultBodyLimit::max(MAX_REPORT_BYTES))
}
