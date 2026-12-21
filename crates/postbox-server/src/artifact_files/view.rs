//! The `view` object: which viewer to open, and the links to the files.

use postbox_artifacts::bundle::{encode_path, viewer_for, Viewer, INDEX_HTML, POSTER_PATH};
use postbox_artifacts::markdown::{render_markdown_with_files, MarkdownFiles};
use postbox_artifacts::ArtifactKind;
use postbox_store::artifacts::{ArtifactRecord, ArtifactWithRevision, RevisionFilesSummary};
use postbox_store::Store;
use serde::Serialize;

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

/// An HTML revision with a body serves that body as its index.html.
pub(super) fn has_inline_page(summary: &RevisionFilesSummary) -> bool {
    summary.kind == ArtifactKind::Html && summary.body_bytes > 0
}

fn has_view(summary: &RevisionFilesSummary) -> bool {
    match summary.kind {
        ArtifactKind::Html => has_inline_page(summary) || summary.file_count > 0,
        ArtifactKind::Files | ArtifactKind::Markdown => summary.file_count > 0,
        _ => false,
    }
}

fn pick_viewer(kind: ArtifactKind, entry: Option<&str>) -> Viewer {
    match kind {
        ArtifactKind::Html => Viewer::Page,
        ArtifactKind::Markdown => Viewer::Markdown,
        _ => entry.map_or(Viewer::Folder, viewer_for),
    }
}

/// View without the file list, for one item of a list.
pub fn summary_view(
    state: &AppState,
    store: &Store,
    artifact_id: &str,
    rev: u64,
) -> Result<Option<ArtifactView>, ViewError> {
    let Some(summary) = store.live_revision(artifact_id, rev)?.map(|live| live.summary) else {
        return Ok(None);
    };
    if !has_view(&summary) {
        return Ok(None);
    }
    let (cap, expires_at) = state.links.sign(artifact_id, rev, now_secs())?;
    let base_url = format!("/a/{cap}/");
    let inline = has_inline_page(&summary);
    let entry = if inline { Some(INDEX_HTML.to_string()) } else { summary.entry };
    // The version changes with the poster, because browsers keep these links for hours.
    let poster_url = summary
        .poster_sha256
        .map(|sha256| format!("{base_url}{POSTER_PATH}?v={}", &sha256[..8]));
    Ok(Some(ArtifactView {
        viewer: pick_viewer(summary.kind, entry.as_deref()),
        entry,
        base_url,
        expires_at,
        file_count: summary.file_count + u64::from(inline),
        total_bytes: summary.file_bytes + if inline { summary.body_bytes } else { 0 },
        poster_url,
        files: None,
    }))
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
    records
        .into_iter()
        .map(|record| {
            let view = if record.kind.is_document() {
                summary_view(state, store, &record.id, record.current_rev)?
            } else {
                None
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

/// Link to one file, for the `file_url` field of a publish answer.
pub fn file_url(view: &ArtifactView, path: &str) -> String {
    format!("{}{}", view.base_url, encode_path(path))
}
