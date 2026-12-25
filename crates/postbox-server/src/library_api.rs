//! `GET /api/library`: one list of every artifact for a signed-in caller, with its type,
//! the count of each type, and a short preview of the content.

use std::io::Read;
use std::sync::Arc;

use axum::extract::rejection::QueryRejection;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::get;
use axum::{Json, Router};
use postbox_artifacts::bundle::Viewer;
use postbox_artifacts::form::FormSchema;
use postbox_artifacts::preview::{self, PreviewBlock, FILE_BYTES};
use postbox_artifacts::structured::DashboardPayload;
use postbox_core::Principal;
use postbox_store::artifacts::{LibraryCursor, LibraryPage, LibraryQuery, LibraryType, PreviewSource};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::artifact_files::view::records_with_views;
use crate::artifacts_api::{
    auth_principal_with, err_json, map_artifact_err, map_view_err, ApiError,
};
use crate::blobs::BlobStore;
use crate::AppState;

const DEFAULT_LIMIT: usize = 60;
const MAX_LIMIT: usize = 100;
const MAX_Q_CHARS: usize = 200;

pub fn router() -> Router<Arc<AppState>> {
    Router::new().route("/api/library", get(library))
}

#[derive(Deserialize)]
struct LibraryParams {
    #[serde(rename = "type")]
    library_type: Option<String>,
    q: Option<String>,
    before: Option<String>,
    limit: Option<String>,
}

fn bad(message: &str) -> ApiError {
    err_json(StatusCode::BAD_REQUEST, message)
}

fn parse_query(params: LibraryParams) -> Result<LibraryQuery, ApiError> {
    let library_type = match params.library_type.as_deref() {
        Some(raw) => Some(LibraryType::parse(raw).ok_or_else(|| {
            bad("type must be one of: document, page, form, image, video, audio, model, data, diff, other")
        })?),
        None => None,
    };
    let words = match params.q.as_deref().map(str::trim) {
        Some(q) if (1..=MAX_Q_CHARS).contains(&q.chars().count()) => {
            q.split_whitespace().map(str::to_lowercase).collect()
        }
        Some(_) => return Err(bad("q must have 1 to 200 characters")),
        None => Vec::new(),
    };
    let before = match params.before.as_deref() {
        Some(raw) => Some(LibraryCursor::parse(raw).ok_or_else(|| bad("before must be the next value of a page"))?),
        None => None,
    };
    let limit = match params.limit.as_deref() {
        Some(raw) => raw
            .parse::<usize>()
            .ok()
            .filter(|n| (1..=MAX_LIMIT).contains(n))
            .ok_or_else(|| bad("limit must be a number from 1 to 100"))?,
        None => DEFAULT_LIMIT,
    };
    Ok(LibraryQuery { words, library_type, before, limit })
}

/// Counts of the types that have items, and of all items.
fn counts_json(page: &LibraryPage) -> Value {
    let mut counts = serde_json::Map::new();
    counts.insert("all".into(), page.all.into());
    for (library_type, count) in &page.counts {
        counts.insert(library_type.as_str().into(), (*count).into());
    }
    Value::Object(counts)
}

async fn library(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    params: Result<Query<LibraryParams>, QueryRejection>,
) -> Result<Json<Value>, ApiError> {
    // The previews show the content of private artifacts, so the list is for signed-in callers.
    if matches!(
        auth_principal_with(&state, &headers, cached.as_ref())?,
        Principal::Public
    ) {
        return Err(err_json(StatusCode::UNAUTHORIZED, "bearer token required"));
    }
    let Query(params) = params.map_err(|rejection| bad(&rejection.body_text()))?;
    let query = parse_query(params)?;
    let state_c = Arc::clone(&state);
    let (page, items, sources) = state
        .run_read(
            |msg| err_json(StatusCode::INTERNAL_SERVER_ERROR, msg),
            move |store| {
                let mut page = store.library(&query).map_err(map_artifact_err)?;
                let mut records = Vec::with_capacity(page.items.len());
                let mut sources = Vec::with_capacity(page.items.len());
                for item in std::mem::take(&mut page.items) {
                    sources.push((item.library_type, item.record.title.clone(), item.source));
                    records.push(item.record);
                }
                let items = records_with_views(&state_c, store, records).map_err(map_view_err)?;
                Ok((page, items, sources))
            },
        )
        .await?;
    // The previews read files and parse text, so they run after the RO connection is returned.
    let blobs = state.blobs.clone();
    let items = tokio::task::spawn_blocking(move || with_previews(items, sources, blobs.as_deref()))
        .await
        .map_err(|error| {
            tracing::error!(%error, "the library previews failed");
            err_json(StatusCode::INTERNAL_SERVER_ERROR, "the library previews failed; see the hub log")
        })?;
    Ok(Json(json!({
        "items": items,
        "counts": counts_json(&page),
        "next": page.next.map(|cursor| cursor.to_string()),
    })))
}

fn with_previews(
    mut items: Vec<Value>,
    sources: Vec<(LibraryType, String, PreviewSource)>,
    blobs: Option<&BlobStore>,
) -> Vec<Value> {
    for (item, (library_type, title, source)) in items.iter_mut().zip(sources) {
        item["type"] = json!(library_type);
        let blocks = build_preview(&title, source, blobs);
        if !blocks.is_empty() {
            item["preview"] = json!(blocks);
        }
    }
    items
}

fn build_preview(title: &str, source: PreviewSource, blobs: Option<&BlobStore>) -> Vec<PreviewBlock> {
    match source {
        PreviewSource::None => Vec::new(),
        PreviewSource::Markdown(head) => preview::markdown(&head, title),
        PreviewSource::Diff(head) => preview::diff_hunk(&head),
        PreviewSource::Form(raw) => match serde_json::from_str::<FormSchema>(&raw) {
            Ok(schema) => preview::form(&schema),
            Err(error) => {
                tracing::warn!(%error, "a stored form payload does not parse");
                Vec::new()
            }
        },
        PreviewSource::Dashboard(raw) => match serde_json::from_str::<DashboardPayload>(&raw) {
            Ok(payload) => preview::dashboard(&payload),
            Err(error) => {
                tracing::warn!(%error, "a stored dashboard payload does not parse");
                Vec::new()
            }
        },
        PreviewSource::File { sha256, viewer } => file_preview(title, &sha256, viewer, blobs),
    }
}

/// Preview of a stored entry file. It reads only the first bytes of the blob.
fn file_preview(title: &str, sha256: &str, viewer: Viewer, blobs: Option<&BlobStore>) -> Vec<PreviewBlock> {
    let Some(blobs) = blobs else {
        return Vec::new();
    };
    let mut head = Vec::with_capacity(FILE_BYTES);
    let read = std::fs::File::open(blobs.path(sha256))
        .and_then(|file| file.take(FILE_BYTES as u64).read_to_end(&mut head));
    if let Err(error) = read {
        tracing::warn!(%error, sha256, "cannot read a blob for a library preview");
        return Vec::new();
    }
    match viewer {
        Viewer::Markdown => preview::markdown(&head, title),
        Viewer::Table if is_tsv(&head) => preview::table_file(&head, '\t'),
        Viewer::Table => preview::table_file(&head, ','),
        _ => preview::text_file(&head),
    }
}

/// A TSV file has a tab in its first line and a CSV file has none, mostly.
fn is_tsv(head: &[u8]) -> bool {
    head.iter().take_while(|b| **b != b'\n').any(|b| *b == b'\t')
}
