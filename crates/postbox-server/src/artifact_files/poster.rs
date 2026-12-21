//! `PUT /api/artifacts/{id}/poster`: a still image that represents one revision.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::put;
use axum::{Json, Router};
use postbox_artifacts::bundle::{poster_mime, BundleFile, POSTER_PATH};
use serde::Deserialize;

use super::view::summary_view;
use crate::artifacts_api::{
    auth_principal, err_json, lock_store, map_artifact_err, map_view_err, notify_thread_changed, ApiError,
};
use crate::blobs::api::store_bytes;
use crate::{now_secs, AppState};

const MAX_POSTER_BYTES: usize = 4 * 1024 * 1024;

#[derive(Deserialize)]
struct PosterQuery {
    rev: Option<u64>,
}

async fn put_poster(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<PosterQuery>,
    headers: HeaderMap,
    body: Body,
) -> Result<Json<serde_json::Value>, ApiError> {
    let principal = auth_principal(&state, &headers)?;
    let bytes = axum::body::to_bytes(body, MAX_POSTER_BYTES).await.map_err(|_| {
        err_json(StatusCode::PAYLOAD_TOO_LARGE, "a poster can have at most 4 MB; send a smaller image")
    })?;
    let mime = poster_mime(&bytes).ok_or_else(|| {
        err_json(StatusCode::UNSUPPORTED_MEDIA_TYPE, "a poster must be a PNG, JPEG or WebP image")
    })?;
    let (sha256, size) = store_bytes(&state, bytes).await?;
    let poster = BundleFile { path: POSTER_PATH.into(), sha256, size, mime: mime.into() };
    let (rev, thread_id, view) = {
        let mut store = lock_store(&state)?;
        let (rev, thread_id) = store
            .set_poster(&id, query.rev, &poster, &principal, now_secs())
            .map_err(map_artifact_err)?;
        (rev, thread_id, summary_view(&state, &store, &id, rev).map_err(map_view_err)?)
    };
    if let Some(thread_id) = thread_id {
        notify_thread_changed(&state, thread_id, now_secs());
    }
    Ok(Json(serde_json::json!({
        "artifact_id": id,
        "rev": rev,
        "poster_url": view.and_then(|v| v.poster_url),
    })))
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new().route("/api/artifacts/{id}/poster", put(put_poster))
}
