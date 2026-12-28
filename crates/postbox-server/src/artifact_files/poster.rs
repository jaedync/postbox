//! `PUT /api/artifacts/{id}/poster`: a still image that represents one revision.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::put;
use axum::{Json, Router};
use postbox_artifacts::bundle::{poster_mime, BundleFile, POSTER_PATH};
use serde::Deserialize;

use super::view::summary_view;
use crate::artifacts_api::{
    auth_principal, err_json, lock_store, map_artifact_err, map_view_err, notify_thread_changed,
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
) -> Result<Json<serde_json::Value>, Response> {
    let principal = auth_principal(&state, &headers).map_err(IntoResponse::into_response)?;
    // M7: Verify artifact existence, revision existence, and ownership before reading or storing
    // poster bytes so unauthorized callers cannot leave orphan blobs in the blob store.
    {
        let id_check = id.clone();
        let rev_check = query.rev;
        let principal_check = principal.clone();
        state
            .run_read(
                |msg| err_json(StatusCode::INTERNAL_SERVER_ERROR, msg),
                move |store| {
                    store
                        .authorize_poster_target(&id_check, rev_check, &principal_check)
                        .map_err(map_artifact_err)
                },
            )
            .await
            .map_err(IntoResponse::into_response)?;
    }
    let bytes = axum::body::to_bytes(body, MAX_POSTER_BYTES)
        .await
        .map_err(|_| {
            err_json(
                StatusCode::PAYLOAD_TOO_LARGE,
                "a poster can have at most 4 MB; send a smaller image",
            )
            .into_response()
        })?;
    let mime = poster_mime(&bytes).ok_or_else(|| {
        err_json(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "a poster must be a PNG, JPEG or WebP image",
        )
        .into_response()
    })?;
    // M7: Strip APP1/EXIF/GPS/XMP metadata from JPEG posters fail-closed before storing bytes.
    let bytes = if mime == "image/jpeg" {
        let stripped = postbox_artifacts::exif::strip_jpeg_exif(&bytes).map_err(|e| {
            err_json(StatusCode::BAD_REQUEST, format!("invalid JPEG poster: {e}")).into_response()
        })?;
        axum::body::Bytes::from(stripped)
    } else {
        bytes
    };
    let (sha256, size) = store_bytes(&state, bytes).await?;
    let poster = BundleFile { path: POSTER_PATH.into(), sha256, size, mime: mime.into() };
    let (rev, thread_id, view) = {
        let mut store = lock_store(&state).map_err(IntoResponse::into_response)?;
        let (rev, thread_id) = store
            .set_poster(&id, query.rev, &poster, &principal, now_secs())
            .map_err(|e| map_artifact_err(e).into_response())?;
        let view = summary_view(&state, &store, &id, rev)
            .map_err(|e| map_view_err(e).into_response())?;
        (rev, thread_id, view)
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
