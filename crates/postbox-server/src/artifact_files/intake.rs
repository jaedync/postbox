//! Checks of the files in a publish: paths, stored bytes, secrets and search text.

use std::io::Read;
use std::path::Path;
use std::sync::Arc;

use axum::http::StatusCode;
use postbox_artifacts::bundle::{
    is_sha256_hex, mime_for, validate_paths, viewer_for, BundleFile, Viewer,
};
use postbox_artifacts::scanner::{
    decide, FileScan, FindingTier, PublishPolicy, PublishScanner, ScanDecision, ScanFinding,
};
use postbox_store::artifacts::{ArtifactStoreError, BundleInput};
use serde::Deserialize;

use crate::artifacts_api::{err_json, map_artifact_err, ApiError};
use crate::blobs::api::blob_store;
use crate::blobs::upload::blob_state;
use crate::blobs::{BlobState, BlobStore};
use crate::AppState;

/// Chunk size for streaming file scans past 2 MiB with overlap (PB-B06).
const SCAN_CHUNK_BYTES: usize = 2 * 1024 * 1024;
/// Overlap retained across adjacent scan chunks so secrets spanning chunk boundaries are caught.
const SCAN_OVERLAP_BYTES: usize = 4 * 1024;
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
    let bundle = index_files(state, &blobs, files).await?;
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

/// Verify disk presence, self-heal any unindexed installed blob, and renew grace periods
/// only for blobs actually present on disk.
async fn index_files(
    state: &AppState,
    blobs: &Arc<BlobStore>,
    files: Vec<FileRef>,
) -> Result<Vec<BundleFile>, ApiError> {
    let mut out = Vec::with_capacity(files.len());
    let mut missing: Vec<String> = Vec::new();
    let mut verified_sizes: std::collections::HashMap<String, u64> = std::collections::HashMap::new();
    for FileRef { path, sha256 } in files {
        if let Some(&size) = verified_sizes.get(&sha256) {
            out.push(BundleFile { mime: mime_for(&path).into(), path, sha256, size });
            continue;
        }
        if missing.contains(&sha256) {
            continue;
        }
        match blob_state(state, blobs, &sha256).await {
            Ok(BlobState::Complete { size }) => {
                verified_sizes.insert(sha256.clone(), size);
                out.push(BundleFile { mime: mime_for(&path).into(), path, sha256, size });
            }
            Ok(BlobState::Missing | BlobState::Partial { .. })
            | Err(crate::blobs::upload::UploadError::Busy { .. }) => {
                missing.push(sha256);
            }
            Err(e) => {
                tracing::error!(error = %e, "blob verification failed during publish intake");
                return Err(err_json(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "the hub cannot verify the uploaded files; see its log",
                ));
            }
        }
    }
    if missing.is_empty() {
        Ok(out)
    } else {
        Err(map_artifact_err(ArtifactStoreError::MissingBlobs(missing)))
    }
}

fn read_chunk(file: &mut std::fs::File, max_bytes: usize) -> std::io::Result<Vec<u8>> {
    let mut buf = vec![0u8; max_bytes];
    let mut filled = 0;
    while filled < max_bytes {
        match file.read(&mut buf[filled..])? {
            0 => break,
            n => filled += n,
        }
    }
    buf.truncate(filled);
    Ok(buf)
}

fn scan_file_streaming(
    path: &Path,
    logical_path: &str,
    scanner: &PublishScanner,
) -> std::io::Result<FileScan> {
    let mut file = std::fs::File::open(path)?;
    let first = read_chunk(&mut file, SCAN_CHUNK_BYTES)?;
    let initial_encoding = postbox_artifacts::encoding::detect(&first);
    let initial = scanner.scan_file(logical_path, &first);
    if first.len() < SCAN_CHUNK_BYTES {
        return Ok(initial);
    }

    let utf16_bom: Option<[u8; 2]> = match initial_encoding {
        postbox_artifacts::encoding::Encoding::Utf16Le => Some([0xFF, 0xFE]),
        postbox_artifacts::encoding::Encoding::Utf16Be => Some([0xFE, 0xFF]),
        _ => None,
    };

    let mut findings = initial.findings;
    let search_text = initial.text;
    let mut seen: std::collections::HashSet<(usize, String, String)> = findings
        .iter()
        .map(|f| (f.line, f.rule.clone(), f.snippet.clone()))
        .collect();

    // Continue streaming in overlapping chunks so secrets placed past 2 MiB are always caught.
    let mut line_offset = first.iter().filter(|&&b| b == b'\n').count();
    let overlap_start = first.len().saturating_sub(SCAN_OVERLAP_BYTES);
    // Keep overlap even-aligned in case of UTF-16 streams.
    let overlap_start = overlap_start - (overlap_start % 2);
    let mut carry = first[overlap_start..].to_vec();
    let mut carry_lines = carry.iter().filter(|&&b| b == b'\n').count();

    loop {
        let next = read_chunk(&mut file, SCAN_CHUNK_BYTES)?;
        if next.is_empty() {
            break;
        }
        let mut window = Vec::with_capacity(
            utf16_bom.map_or(0, |b| b.len()) + carry.len() + next.len(),
        );
        // M1: Preserve UTF-16 endianness across chunk boundaries when chunk 2+ has no BOM.
        if let Some(bom) = utf16_bom {
            window.extend_from_slice(&bom);
        }
        window.extend_from_slice(&carry);
        window.extend_from_slice(&next);
        let base_line = line_offset.saturating_sub(carry_lines);
        let chunk_scan = scanner.scan_file(logical_path, &window);
        for mut finding in chunk_scan.findings {
            finding.line = finding.line.saturating_add(base_line);
            let key = (finding.line, finding.rule.clone(), finding.snippet.clone());
            if seen.insert(key) {
                findings.push(finding);
            }
        }
        line_offset = line_offset.saturating_add(next.iter().filter(|&&b| b == b'\n').count());
        let data_len = carry.len() + next.len();
        let next_overlap_start = data_len.saturating_sub(SCAN_OVERLAP_BYTES);
        let next_overlap_start = next_overlap_start - (next_overlap_start % 2);
        let bom_len = utf16_bom.map_or(0, |b| b.len());
        carry = window[bom_len + next_overlap_start..].to_vec();
        carry_lines = carry.iter().filter(|&&b| b == b'\n').count();
        if findings.len() >= MAX_FINDINGS * 2
            && findings.iter().any(|f| f.tier == FindingTier::Secret)
        {
            break;
        }
    }

    Ok(FileScan {
        findings,
        text: search_text,
    })
}

fn scan_files(
    blobs: &BlobStore,
    scanner: &PublishScanner,
    files: &[BundleFile],
) -> Result<Scan, ArtifactStoreError> {
    let mut scan = Scan { findings: Vec::new(), search_text: String::new() };
    let mut seen = std::collections::HashSet::new();
    for file in files.iter().filter(|f| seen.insert(f.sha256.as_str())) {
        let FileScan { findings: mut found, text } =
            match scan_file_streaming(&blobs.path(&file.sha256), &file.path, scanner) {
                Ok(res) => res,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    return Err(ArtifactStoreError::MissingBlobs(vec![file.sha256.clone()]));
                }
                Err(e) => return Err(postbox_artifacts::ArtifactError::Io(e).into()),
            };
        // A secret must stay in the list, also after many weaker findings.
        found.sort_by_key(|f| f.tier != FindingTier::Secret);
        found.truncate(MAX_FINDINGS.saturating_sub(scan.findings.len()).max(1));
        scan.findings.extend(found);
        if let Some(text) = text {
            add_search_text(&mut scan.search_text, viewer_for(&file.path), &text);
        }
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
