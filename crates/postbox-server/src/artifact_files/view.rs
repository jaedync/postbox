//! The `view` object: which viewer to open, and the links to the files.

use postbox_artifacts::bundle::{viewer_for, Viewer, INDEX_HTML, POSTER_PATH};
use postbox_artifacts::markdown::{render_markdown_with_files, MarkdownFiles};
use postbox_artifacts::ArtifactKind;
use postbox_store::artifacts::{ArtifactRecord, ArtifactWithRevision, RevisionFilesSummary};
use postbox_store::Store;
use serde::Serialize;

use super::capability::LinkSigner;
use crate::{now_secs, AppState};

#[derive(Debug, Clone, Serialize)]
pub struct ViewFile {
    pub path: String,
    pub size: u64,
    pub mime: String,
    pub viewer: Viewer,
}

#[derive(Debug, Clone, Serialize)]
pub struct ArtifactView {
    pub viewer: Viewer,
    pub entry: Option<String>,
    pub base_url: String,
    pub expires_at: u64,
    pub file_count: u64,
    pub total_bytes: u64,
    pub poster_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<ViewFile>>,
}

#[derive(Debug, thiserror::Error)]
pub enum ViewError {
    #[error(transparent)]
    Store(#[from] postbox_store::artifacts::ArtifactStoreError),
    #[error("cannot sign an artifact link: {0}")]
    Key(#[from] std::io::Error),
}

/// Link to the poster. The version changes with the image, because browsers keep it for hours.
fn poster_url(base_url: &str, sha256: &str) -> String {
    format!("{base_url}{POSTER_PATH}?v={}", &sha256[..8])
}

/// Poster links for the thread lists that the store builds.
pub fn poster_link(links: &LinkSigner, artifact_id: &str, rev: u64, sha256: &str) -> Option<String> {
    match links.sign(artifact_id, rev, now_secs()) {
        Ok((cap, _)) => Some(poster_url(&format!("/a/{cap}/"), sha256)),
        Err(error) => {
            tracing::error!(%error, "cannot sign a poster link");
            None
        }
    }
}

fn build_view(
    state: &AppState,
    artifact_id: &str,
    rev: u64,
    summary: &RevisionFilesSummary,
) -> Result<Option<ArtifactView>, ViewError> {
    let Some(view) = summary.view() else {
        return Ok(None);
    };
    let (cap, expires_at) = state.links.sign(artifact_id, rev, now_secs())?;
    let base_url = format!("/a/{cap}/");
    Ok(Some(ArtifactView {
        viewer: view.viewer,
        entry: view.entry,
        poster_url: summary.poster_sha256.as_deref().map(|sha256| poster_url(&base_url, sha256)),
        base_url,
        expires_at,
        file_count: view.file_count,
        total_bytes: view.total_bytes,
        files: None,
    }))
}

/// View without the file list.
pub fn summary_view(
    state: &AppState,
    store: &Store,
    artifact_id: &str,
    rev: u64,
) -> Result<Option<ArtifactView>, ViewError> {
    match store.live_revision(artifact_id, rev)? {
        Some(live) => build_view(state, artifact_id, rev, &live.summary),
        None => Ok(None),
    }
}

/// Full view of one revision. It also gives Markdown its links to the files.
pub fn full_view(
    state: &AppState,
    store: &Store,
    fetched: &mut ArtifactWithRevision,
) -> Result<Option<ArtifactView>, ViewError> {
    let (id, rev) = (&fetched.artifact.id, fetched.revision.rev);
    let Some(mut view) = summary_view(state, store, id, rev)? else {
        return Ok(None);
    };
    let stored = store.revision_files(id, rev)?;
    if fetched.revision.kind == ArtifactKind::Markdown {
        let files = MarkdownFiles::new(&view.base_url, &stored);
        fetched.revision.rendered_html =
            Some(render_markdown_with_files(&fetched.revision.body_text, &files));
    }
    let mut files: Vec<ViewFile> = Vec::with_capacity(stored.len() + 1);
    if view.file_count > stored.len() as u64 {
        files.push(ViewFile {
            path: INDEX_HTML.into(),
            size: fetched.revision.body_text.len() as u64,
            mime: "text/html; charset=utf-8".into(),
            viewer: Viewer::Page,
        });
    }
    files.extend(stored.into_iter().map(|file| ViewFile {
        viewer: viewer_for(&file.path),
        path: file.path,
        size: file.size,
        mime: file.mime,
    }));
    view.files = Some(files);
    Ok(Some(view))
}

/// Artifact records with their `view`, for the list routes.
pub fn records_with_views(
    state: &AppState,
    store: &Store,
    records: Vec<ArtifactRecord>,
) -> Result<Vec<serde_json::Value>, ViewError> {
    let wanted: Vec<(&str, u64)> = records.iter().map(|r| (r.id.as_str(), r.current_rev)).collect();
    let mut summaries = store.revision_summaries(&wanted)?;
    records
        .into_iter()
        .map(|record| {
            let view = match summaries.remove(&(record.id.clone(), record.current_rev)) {
                Some(summary) => build_view(state, &record.id, record.current_rev, &summary)?,
                None => None,
            };
            let mut item = serde_json::to_value(record)
                .map_err(postbox_store::artifacts::ArtifactStoreError::from)?;
            if let Some(view) = view {
                item["view"] = serde_json::to_value(view)
                    .map_err(postbox_store::artifacts::ArtifactStoreError::from)?;
            }
            Ok(item)
        })
        .collect()
}
