//! Upload routes: `/api/blobs/*` and `/api/drop/{filename}`.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use postbox_artifacts::bundle::{is_sha256_hex, validate_path, MAX_BUNDLE_FILES};
use serde::Deserialize;

use super::upload::{blob_state, peek_blob_state, ingest, put_part, Part, UploadError};
use super::{BlobError, BlobState, BlobStore};
use crate::artifacts_api::{err_json, map_artifact_err, publish, ApiError, PublishArtifactBody};
use crate::federation::{AuthContext, CachedAuth, TokenScope};
use crate::AppState;

const UPLOAD_RETRY_AFTER_SECS: &str = "2";

pub(crate) fn blob_store(state: &AppState) -> Result<&Arc<BlobStore>, ApiError> {
    state.blobs.as_ref().ok_or_else(|| {
        err_json(StatusCode::SERVICE_UNAVAILABLE, "this hub has no data folder, so it cannot store files")
    })
}

fn coded(status: StatusCode, code: &str, message: String, extra: serde_json::Value) -> ApiError {
    let mut body = serde_json::json!({ "error": message, "code": code });
    if let (Some(body), Some(extra)) = (body.as_object_mut(), extra.as_object()) {
        body.extend(extra.clone());
    }
    (status, Json(body))
}

fn map_upload_err(err: UploadError) -> ApiError {
    let message = err.to_string();
    let none = serde_json::json!({});
    match err {
        UploadError::OffsetMismatch { offset } => coded(
            StatusCode::CONFLICT, "offset_mismatch", message,
            serde_json::json!({ "offset": offset, "complete": false }),
        ),
        UploadError::Busy { offset } => coded(
            StatusCode::CONFLICT, "upload_busy", message,
            serde_json::json!({ "offset": offset, "complete": false }),
        ),
        UploadError::TooManyUploads => coded(
            StatusCode::SERVICE_UNAVAILABLE, "too_many_uploads", message, none,
        ),
        UploadError::PastEnd { .. } => coded(StatusCode::BAD_REQUEST, "past_end", message, none),
        UploadError::Interrupted => coded(StatusCode::BAD_REQUEST, "interrupted", message, none),
        UploadError::Blob(BlobError::TooLarge { max, .. }) => coded(
            StatusCode::PAYLOAD_TOO_LARGE, "file_too_large", message,
            serde_json::json!({ "max_file_bytes": max }),
        ),
        UploadError::Blob(BlobError::DiskFull) => coded(
            StatusCode::INSUFFICIENT_STORAGE, "disk_full",
            format!("{message}; purge old artifacts or add disk space, then send the file again"), none,
        ),
        UploadError::Blob(BlobError::HashMismatch { .. }) => {
            coded(StatusCode::UNPROCESSABLE_ENTITY, "hash_mismatch", message, none)
        }
        UploadError::Index(e) => map_artifact_err(e),
        UploadError::Blob(BlobError::Io(_)) | UploadError::Poisoned | UploadError::Task(_) => {
            tracing::error!(error = %message, "blob upload failed");
            err_json(StatusCode::INTERNAL_SERVER_ERROR, "the hub cannot store this file; see its log")
        }
    }
}

fn map_upload_response_err(err: UploadError) -> Response {
    let add_retry_after = matches!(err, UploadError::TooManyUploads);
    let mut resp = map_upload_err(err).into_response();
    if add_retry_after {
        resp.headers_mut().insert(
            header::RETRY_AFTER,
            axum::http::HeaderValue::from_static(UPLOAD_RETRY_AFTER_SECS),
        );
    }
    resp
}

fn state_json(sha256: &str, state: BlobState) -> Json<serde_json::Value> {
    let (size, offset, complete) = match state {
        BlobState::Missing => (None, 0, false),
        BlobState::Partial { offset } => (None, offset, false),
        BlobState::Complete { size } => (Some(size), size, true),
    };
    Json(serde_json::json!({ "sha256": sha256, "size": size, "offset": offset, "complete": complete }))
}

fn check_sha256(sha256: &str) -> Result<(), ApiError> {
    if is_sha256_hex(sha256) {
        return Ok(());
    }
    Err(err_json(StatusCode::BAD_REQUEST, "sha256 must be 64 lower-case hex characters"))
}

#[derive(Deserialize)]
struct CheckBody {
    sha256: Vec<String>,
}

async fn check_blobs(
    State(state): State<Arc<AppState>>,
    Json(body): Json<CheckBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let blobs = blob_store(&state)?;
    if body.sha256.len() > MAX_BUNDLE_FILES {
        return Err(err_json(
            StatusCode::BAD_REQUEST,
            format!("send at most {MAX_BUNDLE_FILES} hashes in one request"),
        ));
    }
    let mut missing: Vec<&String> = Vec::new();
    for sha256 in &body.sha256 {
        check_sha256(sha256)?;
        let found = blob_state(&state, blobs, sha256).await.map_err(map_upload_err)?;
        if !matches!(found, BlobState::Complete { .. }) && !missing.contains(&sha256) {
            missing.push(sha256);
        }
    }
    Ok(Json(serde_json::json!({ "missing": missing })))
}

async fn blob_status(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    AxumPath(sha256): AxumPath<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let auth = state
        .federation
        .resolve_auth_with(&state.store, &headers, cached.as_ref())
        .map_err(|status| err_json(status, "invalid or revoked token"))?;
    match auth {
        AuthContext::Scoped {
            scope: TokenScope::Human | TokenScope::Agent,
            ..
        } => {}
        AuthContext::Public => {
            return Err(err_json(StatusCode::UNAUTHORIZED, "authentication required"));
        }
        AuthContext::Scoped { .. } => {
            return Err(err_json(
                StatusCode::FORBIDDEN,
                "blob upload status requires human or agent scope",
            ));
        }
    }
    check_sha256(&sha256)?;
    let found = peek_blob_state(&state, blob_store(&state)?, &sha256).await.map_err(map_upload_err)?;
    Ok(state_json(&sha256, found))
}

#[derive(Deserialize)]
struct PartQuery {
    #[serde(default)]
    offset: u64,
    size: u64,
}

async fn put_blob(
    State(state): State<Arc<AppState>>,
    AxumPath(sha256): AxumPath<String>,
    Query(query): Query<PartQuery>,
    headers: HeaderMap,
    body: Body,
) -> Result<Json<serde_json::Value>, Response> {
    check_sha256(&sha256).map_err(IntoResponse::into_response)?;
    let blobs = Arc::clone(blob_store(&state).map_err(IntoResponse::into_response)?);
    let part = Part {
        sha256: sha256.clone(),
        offset: query.offset,
        size: query.size,
        // Without this header a client reads the answer only after its whole body.
        waits_for_continue: headers.contains_key(header::EXPECT),
    };
    put_part(state, blobs, part, body)
        .await
        .map(|done| state_json(&sha256, done))
        .map_err(map_upload_response_err)
}

#[derive(Deserialize)]
struct DropQuery {
    title: Option<String>,
    thread_id: Option<String>,
    artifact_id: Option<String>,
    create_thread: Option<bool>,
    private: Option<bool>,
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// Publish the request body as a one-file artifact: `curl -T model.glb .../api/drop/`.
async fn drop_file(
    State(state): State<Arc<AppState>>,
    AxumPath(filename): AxumPath<String>,
    Query(query): Query<DropQuery>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, Response> {
    if filename.contains('/') {
        return Err(
            err_json(StatusCode::BAD_REQUEST, "the file name must not contain \"/\"")
                .into_response(),
        );
    }
    validate_path(&filename)
        .map_err(|e| map_artifact_err(e.into()).into_response())?;
    let blobs = Arc::clone(blob_store(&state).map_err(IntoResponse::into_response)?);
    let declared = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok());
    let (sha256, _) = ingest(Arc::clone(&state), blobs, declared, body)
        .await
        .map_err(map_upload_response_err)?;
    let stem = filename.rsplit_once('.').map_or(filename.as_str(), |(stem, _)| stem);
    let title = non_empty(query.title).unwrap_or_else(|| {
        if stem.is_empty() { filename.clone() } else { stem.to_string() }
    });
    let thread_id = non_empty(query.thread_id);
    let artifact_id = non_empty(query.artifact_id);
    let create_thread = query.create_thread.unwrap_or(thread_id.is_none() && artifact_id.is_none());
    let request: PublishArtifactBody = serde_json::from_value(serde_json::json!({
        "kind": "files",
        "title": title,
        "files": [{ "path": filename, "sha256": sha256 }],
        "thread_id": thread_id,
        "artifact_id": artifact_id,
        "create_thread": create_thread,
        "initial_phase": "inbox",
        "private": query.private.unwrap_or(true),
    }))
    .map_err(|e| err_json(StatusCode::BAD_REQUEST, e.to_string()).into_response())?;
    Ok(publish(&state, &headers, request)
        .await
        .map_err(IntoResponse::into_response)?
        .into_response())
}

/// Store a small body, for example a poster. Returns its hash and size.
pub(crate) async fn store_bytes(
    state: &Arc<AppState>,
    bytes: axum::body::Bytes,
) -> Result<(String, u64), Response> {
    let blobs = Arc::clone(blob_store(state).map_err(IntoResponse::into_response)?);
    let size = bytes.len() as u64;
    let (sha256, record) = ingest(Arc::clone(state), blobs, Some(size), Body::from(bytes))
        .await
        .map_err(map_upload_response_err)?;
    Ok((sha256, record.size))
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/blobs/check", post(check_blobs))
        .route("/api/blobs/{sha256}", get(blob_status).put(put_blob))
        .route("/api/drop/{filename}", put(drop_file))
}
