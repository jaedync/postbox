//! Checks of the files in a publish: paths, stored bytes, secrets and search text.

use std::io::Read;
use std::path::Path;
use std::sync::Arc;

use axum::http::StatusCode;
use postbox_artifacts::bundle::{
    is_sha256_hex, looks_like_text, mime_for, validate_paths, viewer_for, BundleFile, Viewer,
};
use postbox_artifacts::scanner::{decide, FindingTier, PublishPolicy, PublishScanner, ScanDecision, ScanFinding};
use postbox_store::artifacts::{ArtifactStoreError, BundleInput};
use serde::Deserialize;

use crate::artifacts_api::{err_json, lock_store, map_artifact_err, ApiError};
use crate::blobs::api::blob_store;
use crate::blobs::BlobStore;
use crate::{now_secs, AppState};

/// The scanner reads this much of each text file.
const SCAN_BYTES: usize = 2 * 1024 * 1024;
const PROBE_BYTES: usize = 8 * 1024;
/// Search text of all files of one revision.
const SEARCH_BYTES: usize = 1024 * 1024;
/// More findings do not help the reader of a refusal.
const MAX_FINDINGS: usize = 200;

/// One item of `files` in `POST /api/artifacts`.
#[derive(Debug, Clone, Deserialize)]
pub struct FileRef {
    pub path: String,
    pub sha256: String,
}

struct Scan {
    findings: Vec<ScanFinding>,
    search_text: String,
}

/// Turn the file list of a request into a checked bundle.
pub async fn prepare(
    state: &Arc<AppState>,
    files: Vec<FileRef>,
    entry: Option<String>,
    policy: PublishPolicy,
    custom_infra_patterns: &[String],
) -> Result<BundleInput, ApiError> {
    if files.is_empty() {
        return Ok(BundleInput { entry, ..BundleInput::default() });
    }
    validate_paths(files.iter().map(|f| f.path.as_str())).map_err(|e| map_artifact_err(e.into()))?;
    if let Some(bad) = files.iter().find(|f| !is_sha256_hex(&f.sha256)) {
        return Err(err_json(
            StatusCode::BAD_REQUEST,
            format!("the sha256 of {:?} must be 64 lower-case hex characters", bad.path),
        ));
    }
    let blobs = Arc::clone(blob_store(state)?);
    let bundle = index_files(state, files)?;
    let scanner = PublishScanner::new(custom_infra_patterns).map_err(|e| map_artifact_err(e.into()))?;
    let (bundle, scan) = tokio::task::spawn_blocking(move || {
        let scan = scan_files(&blobs, &scanner, &bundle);
        (bundle, scan)
    })
    .await
    .map_err(|e| {
        tracing::error!(error = %e, "the file scan stopped");
        err_json(StatusCode::INTERNAL_SERVER_ERROR, "the hub cannot scan these files")
    })?;
    let scan = scan.map_err(map_artifact_err)?;
    match decide(scan.findings, policy) {
        ScanDecision::Allow { warnings } => {
            Ok(BundleInput { files: bundle, entry, search_text: scan.search_text, warnings })
        }
        ScanDecision::Refuse { findings } => Err(map_artifact_err(ArtifactStoreError::ScanRefused {
            secret_blocked: findings.iter().any(|f| f.tier == FindingTier::Secret),
            findings,
        })),
    }
}

/// Look up the sizes. The touch also protects the blobs from collection until the publish.
fn index_files(state: &AppState, files: Vec<FileRef>) -> Result<Vec<BundleFile>, ApiError> {
    let store = lock_store(state)?;
    let now = now_secs();
    let mut out = Vec::with_capacity(files.len());
    let mut missing: Vec<String> = Vec::new();
    for FileRef { path, sha256 } in files {
        match store.touch_blob(&sha256, now).map_err(map_artifact_err)? {
            Some(blob) => {
                out.push(BundleFile { mime: mime_for(&path).into(), path, sha256, size: blob.size });
            }
            None if missing.contains(&sha256) => {}
            None => missing.push(sha256),
        }
    }
    if missing.is_empty() {
        Ok(out)
    } else {
        Err(map_artifact_err(ArtifactStoreError::MissingBlobs(missing)))
    }
}

/// Text at the start of a file, or None for binary data.
fn read_text(path: &Path) -> std::io::Result<Option<String>> {
    let mut file = std::fs::File::open(path)?;
    let mut bytes = Vec::with_capacity(PROBE_BYTES);
    file.by_ref().take(PROBE_BYTES as u64).read_to_end(&mut bytes)?;
    if !looks_like_text(&bytes) {
        return Ok(None);
    }
    file.take((SCAN_BYTES - bytes.len()) as u64).read_to_end(&mut bytes)?;
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

fn scan_files(
    blobs: &BlobStore,
    scanner: &PublishScanner,
    files: &[BundleFile],
) -> Result<Scan, ArtifactStoreError> {
    let mut scan = Scan { findings: Vec::new(), search_text: String::new() };
    let mut seen = std::collections::HashSet::new();
    for file in files.iter().filter(|f| seen.insert(f.sha256.as_str())) {
        let text = match read_text(&blobs.path(&file.sha256)) {
            Ok(Some(text)) => text,
            Ok(None) => continue,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Err(ArtifactStoreError::MissingBlobs(vec![file.sha256.clone()]));
            }
            Err(e) => return Err(postbox_artifacts::ArtifactError::Io(e).into()),
        };
        let mut found = scanner.scan_file(&file.path, &text);
        // A secret must stay in the list, also after many weaker findings.
        found.sort_by_key(|f| f.tier != FindingTier::Secret);
        found.truncate(MAX_FINDINGS.saturating_sub(scan.findings.len()).max(1));
        scan.findings.extend(found);
        add_search_text(&mut scan.search_text, viewer_for(&file.path), &text);
    }
    Ok(scan)
}

fn add_search_text(out: &mut String, viewer: Viewer, text: &str) {
    let page;
    let text = match viewer {
        Viewer::Page => {
            page = visible_text(text);
            page.as_str()
        }
        Viewer::Markdown | Viewer::Text | Viewer::Table => text,
        _ => return,
    };
    let mut end = text.len().min(SEARCH_BYTES.saturating_sub(out.len() + 1));
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    if end > 0 {
        out.push('\n');
        out.push_str(&text[..end]);
    }
}

/// Words of a page without its tags, scripts and styles. This is for search, not for display.
fn visible_text(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len() / 2);
    let mut at = 0;
    while let Some(open) = lower[at..].find('<').map(|i| at + i) {
        out.push_str(&html[at..open]);
        out.push(' ');
        let raw_end = ["script", "style"]
            .iter()
            .find(|tag| lower[open + 1..].starts_with(**tag))
            .and_then(|tag| lower[open..].find(&format!("</{tag}")).map(|i| open + i));
        let from = raw_end.unwrap_or(open);
        at = lower[from..].find('>').map_or(html.len(), |i| from + i + 1);
    }
    out.push_str(&html[at..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_text_drops_markup_and_scripts() {
        let html = "<h1>Tide é table</h1><SCRIPT>let hidden = '<b>';</SCRIPT><p class=x>moon";
        let words: Vec<String> = visible_text(html).split_whitespace().map(str::to_string).collect();
        assert_eq!(words, ["Tide", "é", "table", "moon"]);
    }

    #[test]
    fn search_text_stops_at_the_cap_on_a_character() {
        let mut out = String::new();
        add_search_text(&mut out, Viewer::Text, &"é".repeat(SEARCH_BYTES));
        assert!(out.len() <= SEARCH_BYTES && out.len() > SEARCH_BYTES - 4);
        add_search_text(&mut out, Viewer::Text, "more");
        assert!(out.len() <= SEARCH_BYTES);
        let mut images = String::new();
        add_search_text(&mut images, Viewer::Image, "svg text");
        assert!(images.is_empty());
    }
}
