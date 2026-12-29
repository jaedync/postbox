//! Checks of the files in a publish: paths, stored bytes, secrets and search text.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use axum::http::StatusCode;
use axum::Json;
use postbox_artifacts::bundle::{
    is_sha256_hex, mime_for, validate_paths, viewer_for, BundleFile, Viewer,
};
use postbox_artifacts::encoding::Encoding;
use postbox_artifacts::scanner::{
    decide, is_text_typed_path, FileScan, FindingTier, PublishPolicy, PublishScanner, ScanDecision,
    ScanFinding, SCANNER_RULE_VERSION,
};
use postbox_store::artifacts::{ArtifactStoreError, BundleInput};
use serde::Deserialize;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::artifacts_api::{err_json, map_artifact_err, ApiError};
use crate::blobs::api::blob_store;
use crate::blobs::upload::blob_state;
use crate::blobs::{BlobPin, BlobState, BlobStore};
use crate::AppState;

/// Chunk size for streaming file scans past 2 MiB with overlap (PB-B06).
const SCAN_CHUNK_BYTES: usize = 2 * 1024 * 1024;
/// Overlap retained across adjacent scan chunks so secrets spanning chunk boundaries are caught.
const SCAN_OVERLAP_BYTES: usize = 4 * 1024;
/// Search text of all files of one revision.
const SEARCH_BYTES: usize = 1024 * 1024;
/// More findings do not help the reader of a refusal.
const MAX_FINDINGS: usize = 200;
/// Maximum concurrent disk-streaming file scans per hub instance (H4).
pub const DEFAULT_MAX_CONCURRENT_SCANS: usize = 4;
/// Maximum time a publish waits for a scan concurrency permit before returning HTTP 429 (H4).
pub const DEFAULT_SCAN_WAIT_TIMEOUT: Duration = Duration::from_secs(10);
/// Default total unique blob byte budget scanned in one publish request (2 GiB, H4).
pub const DEFAULT_MAX_BUNDLE_SCAN_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Environment variable overriding the per-publish unique blob scan byte budget.
pub const MAX_BUNDLE_SCAN_BYTES_ENV: &str = "POSTBOX_MAX_BUNDLE_SCAN_BYTES";
/// Maximum entries kept in the bounded in-memory built-in file scan LRU cache (H4).
pub const MAX_SCAN_CACHE_ENTRIES: usize = 4_096;
/// Maximum total estimated bytes held across cached `FileScan` entries (32 MiB, H4).
pub const MAX_SCAN_CACHE_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ScanCacheKey {
    sha256: String,
    text_typed: bool,
    rule_version: u32,
}

struct CachedScanEntry {
    scan: FileScan,
    size_bytes: usize,
    last_used: u64,
}

struct ScanResultCache {
    tick: u64,
    total_bytes: usize,
    max_entries: usize,
    max_bytes: usize,
    entries: HashMap<ScanCacheKey, CachedScanEntry>,
    lru: BTreeMap<u64, ScanCacheKey>,
}

impl ScanResultCache {
    fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            tick: 0,
            total_bytes: 0,
            max_entries,
            max_bytes,
            entries: HashMap::new(),
            lru: BTreeMap::new(),
        }
    }

    fn get(&mut self, key: &ScanCacheKey) -> Option<FileScan> {
        let entry = self.entries.get_mut(key)?;
        self.lru.remove(&entry.last_used);
        self.tick = self.tick.saturating_add(1);
        entry.last_used = self.tick;
        self.lru.insert(self.tick, key.clone());
        Some(entry.scan.clone())
    }

    fn insert(&mut self, key: ScanCacheKey, mut scan: FileScan) {
        // Never retain one artifact's file path inside the shared content-addressed scan cache.
        for finding in &mut scan.findings {
            finding.file = None;
        }
        // L-1: Cap cached search text to SEARCH_BYTES on a UTF-8 char boundary and shrink capacity
        // so large text files do not consume the 32 MiB cache in a handful of entries.
        if let Some(ref mut text) = scan.text
            && text.len() > SEARCH_BYTES
        {
            let mut end = SEARCH_BYTES;
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            *text = text[..end].to_string();
        }
        let size_bytes = estimated_scan_bytes(&scan);
        if size_bytes > self.max_bytes || self.max_entries == 0 {
            return;
        }
        if let Some(old) = self.entries.remove(&key) {
            self.lru.remove(&old.last_used);
            self.total_bytes = self.total_bytes.saturating_sub(old.size_bytes);
        }
        while self.entries.len() >= self.max_entries
            || self.total_bytes.saturating_add(size_bytes) > self.max_bytes
        {
            let Some((_, oldest_key)) = self.lru.pop_first() else {
                break;
            };
            if let Some(evicted) = self.entries.remove(&oldest_key) {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.size_bytes);
            }
        }
        self.tick = self.tick.saturating_add(1);
        let tick = self.tick;
        self.lru.insert(tick, key.clone());
        self.entries.insert(
            key,
            CachedScanEntry {
                scan,
                size_bytes,
                last_used: tick,
            },
        );
        self.total_bytes = self.total_bytes.saturating_add(size_bytes);
    }
}

fn estimated_scan_bytes(scan: &FileScan) -> usize {
    let text_bytes = scan.text.as_ref().map_or(0, String::len);
    let findings_bytes: usize = scan
        .findings
        .iter()
        .map(|f| f.rule.len() + f.snippet.len() + 64)
        .sum();
    text_bytes + findings_bytes + 128
}

/// Per-hub file scan concurrency limiter, per-bundle byte budget, and bounded LRU scan cache (H4).
pub struct FileScanLimiter {
    semaphore: Arc<Semaphore>,
    wait_timeout_ms: AtomicU64,
    max_bundle_scan_bytes: AtomicU64,
    cache: Mutex<ScanResultCache>,
    disk_scans: AtomicU64,
    cache_hits: AtomicU64,
}

impl FileScanLimiter {
    fn from_env() -> Self {
        let max_bundle_scan_bytes = match std::env::var(MAX_BUNDLE_SCAN_BYTES_ENV) {
            Ok(raw) => raw.trim().parse().ok().filter(|n| *n > 0).unwrap_or_else(|| {
                tracing::warn!("{MAX_BUNDLE_SCAN_BYTES_ENV} is not a positive number; using 2 GiB");
                DEFAULT_MAX_BUNDLE_SCAN_BYTES
            }),
            Err(_) => DEFAULT_MAX_BUNDLE_SCAN_BYTES,
        };
        Self {
            semaphore: Arc::new(Semaphore::new(DEFAULT_MAX_CONCURRENT_SCANS)),
            wait_timeout_ms: AtomicU64::new(DEFAULT_SCAN_WAIT_TIMEOUT.as_millis() as u64),
            max_bundle_scan_bytes: AtomicU64::new(max_bundle_scan_bytes),
            cache: Mutex::new(ScanResultCache::new(
                MAX_SCAN_CACHE_ENTRIES,
                MAX_SCAN_CACHE_BYTES,
            )),
            disk_scans: AtomicU64::new(0),
            cache_hits: AtomicU64::new(0),
        }
    }

    pub fn max_bundle_scan_bytes(&self) -> u64 {
        self.max_bundle_scan_bytes.load(Ordering::Relaxed)
    }

    pub fn set_max_bundle_scan_bytes(&self, bytes: u64) {
        self.max_bundle_scan_bytes.store(bytes, Ordering::Relaxed);
    }

    pub fn set_wait_timeout(&self, timeout: Duration) {
        self.wait_timeout_ms
            .store(timeout.as_millis() as u64, Ordering::Relaxed);
    }

    pub fn try_acquire_owned_permit(&self) -> Option<OwnedSemaphorePermit> {
        Arc::clone(&self.semaphore).try_acquire_owned().ok()
    }

    pub fn disk_scans(&self) -> u64 {
        self.disk_scans.load(Ordering::Relaxed)
    }

    pub fn cache_hits(&self) -> u64 {
        self.cache_hits.load(Ordering::Relaxed)
    }

    async fn acquire_permit(&self) -> Option<OwnedSemaphorePermit> {
        let wait = Duration::from_millis(self.wait_timeout_ms.load(Ordering::Relaxed));
        match tokio::time::timeout(wait, Arc::clone(&self.semaphore).acquire_owned()).await {
            Ok(Ok(permit)) => Some(permit),
            Ok(Err(_)) | Err(_) => None,
        }
    }

    fn get_cached(&self, sha256: &str, text_typed: bool, rule_version: u32) -> Option<FileScan> {
        let key = ScanCacheKey {
            sha256: sha256.to_string(),
            text_typed,
            rule_version,
        };
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let hit = cache.get(&key);
        if hit.is_some() {
            self.cache_hits.fetch_add(1, Ordering::Relaxed);
        }
        hit
    }

    fn put_cached(&self, sha256: &str, text_typed: bool, rule_version: u32, scan: &FileScan) {
        let key = ScanCacheKey {
            sha256: sha256.to_string(),
            text_typed,
            rule_version,
        };
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        cache.insert(key, scan.clone());
    }

    fn record_disk_scan(&self) {
        self.disk_scans.fetch_add(1, Ordering::Relaxed);
    }
}

type LimiterMap = HashMap<usize, (Weak<BlobStore>, Arc<FileScanLimiter>)>;

/// Return the isolated [`FileScanLimiter`] bound to one [`BlobStore`] instance.
pub fn limiter_for(blobs: &Arc<BlobStore>) -> Arc<FileScanLimiter> {
    static LIMITERS: OnceLock<Mutex<LimiterMap>> = OnceLock::new();
    let map_lock = LIMITERS.get_or_init(|| Mutex::new(HashMap::new()));
    let ptr = Arc::as_ptr(blobs) as usize;
    let mut map = map_lock.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((weak, limiter)) = map.get(&ptr)
        && weak.upgrade().is_some_and(|existing| Arc::ptr_eq(&existing, blobs))
    {
        return Arc::clone(limiter);
    }
    map.retain(|_, (weak, _)| weak.strong_count() > 0);
    let limiter = Arc::new(FileScanLimiter::from_env());
    map.insert(ptr, (Arc::downgrade(blobs), Arc::clone(&limiter)));
    limiter
}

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

/// Compile `PublishScanner` on the blocking pool outside `state.store` mutex so H3 regex
/// limits return HTTP 400 early and custom patterns are cached before `store.publish_from`.
async fn compile_scanner_async(
    custom_infra_patterns: &[String],
) -> Result<Arc<PublishScanner>, ApiError> {
    if custom_infra_patterns.is_empty() {
        return Ok(Arc::new(PublishScanner::builtin()));
    }
    let patterns = custom_infra_patterns.to_vec();
    tokio::task::spawn_blocking(move || PublishScanner::new(&patterns))
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "custom scanner compilation stopped");
            err_json(
                StatusCode::INTERNAL_SERVER_ERROR,
                "the hub cannot compile scanner patterns",
            )
        })?
        .map_err(|e| map_artifact_err(e.into()))
        .map(Arc::new)
}

/// Keep the returned pins until the revision transaction finishes, including on cancellation.
pub async fn prepare(
    state: &Arc<AppState>,
    files: Vec<FileRef>,
    entry: Option<String>,
    policy: PublishPolicy,
    custom_infra_patterns: &[String],
) -> Result<(BundleInput, Vec<BlobPin>), ApiError> {
    let scanner = compile_scanner_async(custom_infra_patterns).await?;
    if files.is_empty() {
        let bundle = BundleInput { entry, scanner: Some(scanner), ..BundleInput::default() };
        return Ok((bundle, Vec::new()));
    }
    validate_paths(files.iter().map(|f| f.path.as_str())).map_err(|e| map_artifact_err(e.into()))?;
    if let Some(bad) = files.iter().find(|f| !is_sha256_hex(&f.sha256)) {
        return Err(err_json(
            StatusCode::BAD_REQUEST,
            format!("the sha256 of {:?} must be 64 lower-case hex characters", bad.path),
        ));
    }
    let blobs = Arc::clone(blob_store(state)?);
    let (bundle, pins) = index_files(state, &blobs, files).await?;
    let limiter = limiter_for(&blobs);
    let scan = scan_bundle_files(&blobs, &limiter, &scanner, &bundle).await?;
    match decide(scan.findings, policy) {
        ScanDecision::Allow { warnings } => Ok((
            BundleInput {
                files: bundle,
                entry,
                search_text: scan.search_text,
                warnings,
                scanner: Some(scanner),
            },
            pins,
        )),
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
) -> Result<(Vec<BundleFile>, Vec<BlobPin>), ApiError> {
    let mut out = Vec::with_capacity(files.len());
    let mut pins = Vec::new();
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
        // Pin before the probe so a positive result stays valid throughout scanning.
        let pin = blobs.pin(&sha256).await;
        match blob_state(state, blobs, &sha256).await {
            Ok(BlobState::Complete { size }) => {
                pins.push(pin);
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
        Ok((out, pins))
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

/// Align a streaming overlap start offset to preserve multi-byte character framing:
/// - `Encoding::Utf8` (M7): advance past up to 3 UTF-8 continuation bytes (`10xxxxxx`) to the next
///   character boundary so chunk 2+ never begins with invalid continuation bytes.
/// - `Encoding::Utf16Le | Encoding::Utf16Be`: align down to an even 2-byte code-unit offset.
fn align_overlap_start(buf: &[u8], raw_start: usize, initial_encoding: Encoding) -> usize {
    let start = raw_start.min(buf.len());
    match initial_encoding {
        Encoding::Utf8 => {
            let mut idx = start;
            let limit = (idx + 3).min(buf.len());
            while idx < limit && (buf[idx] & 0b1100_0000) == 0b1000_0000 {
                idx += 1;
            }
            idx
        }
        Encoding::Utf16Le | Encoding::Utf16Be => start - (start % 2),
        Encoding::SingleByte | Encoding::Binary => start,
    }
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

    let mut findings = Vec::with_capacity(initial.findings.len().min(MAX_FINDINGS * 2));
    let mut secret_count = 0usize;
    let mut infra_count = 0usize;
    let mut seen: HashSet<(bool, usize, String, String)> = HashSet::new();
    for finding in initial.findings {
        let is_secret = finding.tier == FindingTier::Secret;
        if (is_secret && secret_count >= MAX_FINDINGS)
            || (!is_secret && infra_count >= MAX_FINDINGS)
        {
            continue;
        }
        let key = (is_secret, finding.line, finding.rule.clone(), finding.snippet.clone());
        if seen.insert(key) {
            if is_secret {
                secret_count += 1;
            } else {
                infra_count += 1;
            }
            findings.push(finding);
        }
    }
    let search_text = initial.text;

    // Continue streaming in overlapping chunks so secrets placed past 2 MiB are always caught.
    let mut line_offset = first.iter().filter(|&&b| b == b'\n').count();
    let overlap_start = align_overlap_start(
        &first,
        first.len().saturating_sub(SCAN_OVERLAP_BYTES),
        initial_encoding,
    );
    let mut carry = first[overlap_start..].to_vec();
    let mut carry_lines = carry.iter().filter(|&&b| b == b'\n').count();

    while secret_count < MAX_FINDINGS {
        let next = read_chunk(&mut file, SCAN_CHUNK_BYTES)?;
        if next.is_empty() {
            break;
        }
        let mut window = Vec::with_capacity(carry.len() + next.len());
        window.extend_from_slice(&carry);
        window.extend_from_slice(&next);
        let base_line = line_offset.saturating_sub(carry_lines);
        // Pass initial_encoding directly so chunk 2+ never relies on synthetic BOM prepending
        // and never downgrades to Binary on chunk-boundary NUL/BOM bytes.
        let chunk_scan = scanner.scan_file_chunk(logical_path, &window, initial_encoding);
        // H-1: Cap retained PrivateInfra and Secret findings independently across chunks so
        // PrivateInfra warnings never grow unboundedly and never mask a later Secret.
        for mut finding in chunk_scan.findings {
            let is_secret = finding.tier == FindingTier::Secret;
            if (is_secret && secret_count >= MAX_FINDINGS)
                || (!is_secret && infra_count >= MAX_FINDINGS)
            {
                continue;
            }
            finding.line = finding.line.saturating_add(base_line);
            let key = (is_secret, finding.line, finding.rule.clone(), finding.snippet.clone());
            if seen.insert(key) {
                if is_secret {
                    secret_count += 1;
                } else {
                    infra_count += 1;
                }
                findings.push(finding);
            }
        }
        line_offset = line_offset.saturating_add(next.iter().filter(|&&b| b == b'\n').count());
        let next_overlap_start = align_overlap_start(
            &window,
            window.len().saturating_sub(SCAN_OVERLAP_BYTES),
            initial_encoding,
        );
        carry = window[next_overlap_start..].to_vec();
        carry_lines = carry.iter().filter(|&&b| b == b'\n').count();
    }

    Ok(FileScan {
        findings,
        text: search_text,
    })
}

/// Deduplicate bundle files by `sha256` while promoting any text-typed alias (H2 / PB-B06)
/// so a non-text path such as `a.bin` cannot mask a text-typed path such as `index.html`.
fn dedup_files_promoting_text(files: &[BundleFile]) -> Vec<&BundleFile> {
    let mut unique: Vec<&BundleFile> = Vec::new();
    let mut by_sha: HashMap<&str, usize> = HashMap::new();
    for file in files {
        if let Some(&idx) = by_sha.get(file.sha256.as_str()) {
            if !is_text_typed_path(&unique[idx].path) && is_text_typed_path(&file.path) {
                unique[idx] = file;
            }
        } else {
            let idx = unique.len();
            by_sha.insert(file.sha256.as_str(), idx);
            unique.push(file);
        }
    }
    unique
}

fn stamp_finding_file(mut scan: FileScan, logical_path: &str) -> FileScan {
    for finding in &mut scan.findings {
        finding.file = Some(logical_path.to_string());
    }
    scan
}

async fn scan_bundle_files(
    blobs: &Arc<BlobStore>,
    limiter: &Arc<FileScanLimiter>,
    scanner: &Arc<PublishScanner>,
    files: &[BundleFile],
) -> Result<Scan, ApiError> {
    let unique_files = dedup_files_promoting_text(files);
    let max_scan_bytes = limiter.max_bundle_scan_bytes();
    let total_scan_bytes = unique_files
        .iter()
        .try_fold(0u64, |acc, f| acc.checked_add(f.size))
        .unwrap_or(u64::MAX);
    if total_scan_bytes > max_scan_bytes {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(serde_json::json!({
                "error": format!(
                    "bundle unique file size ({total_scan_bytes} bytes) exceeds the per-publish scan budget ({max_scan_bytes} bytes)"
                ),
                "code": "scan_budget_exceeded",
                "total_scan_bytes": total_scan_bytes,
                "max_scan_bytes": max_scan_bytes,
            })),
        ));
    }

    let use_cache = !scanner.has_custom_infra();
    let mut results: Vec<Option<FileScan>> = vec![None; unique_files.len()];
    let mut uncached: Vec<(usize, String, String)> = Vec::new();
    for (idx, file) in unique_files.iter().enumerate() {
        let text_typed = is_text_typed_path(&file.path);
        if use_cache
            && let Some(cached) = limiter.get_cached(&file.sha256, text_typed, SCANNER_RULE_VERSION)
        {
            results[idx] = Some(stamp_finding_file(cached, &file.path));
            continue;
        }
        uncached.push((idx, file.sha256.clone(), file.path.clone()));
    }

    if !uncached.is_empty() {
        let permit = limiter.acquire_permit().await.ok_or_else(|| {
            (
                StatusCode::TOO_MANY_REQUESTS,
                Json(serde_json::json!({
                    "error": "the hub file scanner is busy; try publishing again shortly",
                    "code": "scan_busy",
                })),
            )
        })?;
        let blobs_c = Arc::clone(blobs);
        let scanner_c = Arc::clone(scanner);
        let limiter_c = Arc::clone(limiter);
        let scanned = tokio::task::spawn_blocking(move || -> Result<Vec<(usize, FileScan)>, ArtifactStoreError> {
            // Keep the owned permit alive until blocking disk I/O finishes, even if the HTTP client disconnects.
            let _permit = permit;
            let mut out = Vec::with_capacity(uncached.len());
            for (idx, sha256, logical_path) in uncached {
                limiter_c.record_disk_scan();
                let mut file_scan = match scan_file_streaming(&blobs_c.path(&sha256), &logical_path, &scanner_c) {
                    Ok(res) => res,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        return Err(ArtifactStoreError::MissingBlobs(vec![sha256]));
                    }
                    Err(e) => return Err(postbox_artifacts::ArtifactError::Io(e).into()),
                };
                // A secret must stay in the list, also after many weaker findings.
                file_scan.findings.sort_by_key(|f| f.tier != FindingTier::Secret);
                file_scan.findings.truncate(MAX_FINDINGS);
                if use_cache {
                    let text_typed = is_text_typed_path(&logical_path);
                    limiter_c.put_cached(&sha256, text_typed, SCANNER_RULE_VERSION, &file_scan);
                }
                out.push((idx, file_scan));
            }
            Ok(out)
        })
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "the file scan stopped");
            err_json(StatusCode::INTERNAL_SERVER_ERROR, "the hub cannot scan these files")
        })?
        .map_err(map_artifact_err)?;
        for (idx, file_scan) in scanned {
            results[idx] = Some(file_scan);
        }
    }

    let mut scan = Scan { findings: Vec::new(), search_text: String::new() };
    for (file, maybe_scan) in unique_files.iter().zip(results) {
        let Some(FileScan { findings: mut found, text }) = maybe_scan else {
            continue;
        };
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

    #[test]
    fn m7_streaming_scan_preserves_utf8_across_chunk_overlap_boundary() {
        let overlap_start = SCAN_CHUNK_BYTES - SCAN_OVERLAP_BYTES;
        let emoji = "😀".as_bytes(); // 4-byte UTF-8: [0xF0, 0x9F, 0x98, 0x80]
        assert_eq!(emoji.len(), 4);

        let mut content = Vec::with_capacity(SCAN_CHUNK_BYTES + 256);
        // Place the 4-byte emoji starting at `overlap_start - 1` so `overlap_start`
        // lands on continuation byte `0x9F`.
        content.resize(overlap_start - 1, b'a');
        content.extend_from_slice(emoji);
        // Include a valid UTF-8 ASCII control byte inside the chunk-2 probe window so a
        // mid-char split downgrades Encoding::Utf8 to Encoding::Binary.
        content.push(0x07);
        content.resize(SCAN_CHUNK_BYTES, b'b');
        content.extend_from_slice(b"\ndb_password = \"SuperSecretPast2MiB99\"\n");
        assert!(std::str::from_utf8(&content).is_ok());

        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("notes");
        std::fs::write(&file_path, &content).unwrap();

        let scanner = PublishScanner::new(&[]).unwrap();
        let scanned = scan_file_streaming(&file_path, "notes", &scanner).unwrap();
        assert!(
            scanned
                .findings
                .iter()
                .any(|f| f.tier == FindingTier::Secret && f.rule == "secret-assignment"),
            "chunk-2 secret assignment must be detected without UTF-8 downgrade: {:?}",
            scanned.findings
        );
    }

    #[test]
    fn align_overlap_start_respects_utf8_boundaries_and_utf16_even_alignment() {
        // 4-byte emoji at indices 1..5: [0xF0, 0x9F, 0x98, 0x80], then 'z' at index 5.
        let mut buf = vec![b'a'];
        buf.extend_from_slice("😀".as_bytes());
        buf.push(b'z');
        assert_eq!(align_overlap_start(&buf, 0, Encoding::Utf8), 0);
        assert_eq!(align_overlap_start(&buf, 1, Encoding::Utf8), 1);
        assert_eq!(align_overlap_start(&buf, 2, Encoding::Utf8), 5);
        assert_eq!(align_overlap_start(&buf, 3, Encoding::Utf8), 5);
        assert_eq!(align_overlap_start(&buf, 4, Encoding::Utf8), 5);
        assert_eq!(align_overlap_start(&buf, 5, Encoding::Utf8), 5);

        // Malformed long run of continuation bytes advances at most 3 bytes.
        let malformed = vec![0x80u8; 32];
        assert_eq!(align_overlap_start(&malformed, 10, Encoding::Utf8), 13);

        // UTF-16 stays even-aligned.
        assert_eq!(align_overlap_start(&buf, 3, Encoding::Utf16Le), 2);
        assert_eq!(align_overlap_start(&buf, 3, Encoding::Utf16Be), 2);
    }

    #[test]
    fn scan_result_cache_enforces_entry_and_byte_caps_with_lru_eviction() {
        let key = |id: &str| ScanCacheKey {
            sha256: id.to_string(),
            text_typed: true,
            rule_version: SCANNER_RULE_VERSION,
        };
        let make_scan = |text: &str| FileScan {
            findings: vec![ScanFinding {
                tier: FindingTier::PrivateInfra,
                rule: "outside-reference".into(),
                snippet: "10.0.0.1".into(),
                line: 1,
                file: Some("secret-name.txt".into()),
            }],
            text: Some(text.to_string()),
        };

        let mut cache = ScanResultCache::new(2, 10_000);
        cache.insert(key("a"), make_scan("alpha"));
        cache.insert(key("b"), make_scan("beta"));
        // Touch `a` so `b` becomes least recently used.
        let hit_a = cache.get(&key("a")).expect("a must be cached");
        assert_eq!(hit_a.findings[0].file, None, "cache must strip file path");
        cache.insert(key("c"), make_scan("gamma"));
        assert!(cache.get(&key("b")).is_none(), "b must be evicted as LRU");
        assert!(cache.get(&key("a")).is_some());
        assert!(cache.get(&key("c")).is_some());

        // Byte cap evicts older entries when total exceeds max_bytes.
        let mut small = ScanResultCache::new(10, 500);
        small.insert(key("k1"), make_scan(&"x".repeat(200)));
        small.insert(key("k2"), make_scan(&"y".repeat(200)));
        assert!(small.get(&key("k1")).is_none(), "byte cap must evict k1");
        assert!(small.get(&key("k2")).is_some());

        // L-1: Large search text (> SEARCH_BYTES) is truncated on a UTF-8 char boundary on insert.
        let mut l1_cache = ScanResultCache::new(10, MAX_SCAN_CACHE_BYTES);
        let big_utf8 = "é".repeat(SEARCH_BYTES); // 2 MiB of 2-byte UTF-8 chars
        l1_cache.insert(key("big"), make_scan(&big_utf8));
        let cached = l1_cache.get(&key("big")).expect("big entry must be cached");
        let cached_text = cached.text.expect("text must be present");
        assert!(
            cached_text.len() <= SEARCH_BYTES && cached_text.len() >= SEARCH_BYTES - 4,
            "cached text must be truncated to <= SEARCH_BYTES on a UTF-8 boundary, got {}",
            cached_text.len()
        );
        assert!(l1_cache.total_bytes <= SEARCH_BYTES + 1024);
    }

    #[test]
    fn h1_streaming_scan_caps_private_infra_across_chunks_without_masking_later_secret() {
        // Build a > 2 MiB file with 500 private-IP lines in chunk 1, 500 private-IP lines
        // in chunk 2, and a secret assignment past 2 MiB in chunk 2.
        let mut content = String::with_capacity(SCAN_CHUNK_BYTES + 32_768);
        for _ in 0..500 {
            content.push_str("host 192.168.1.50\n");
        }
        while content.len() < SCAN_CHUNK_BYTES {
            content.push_str("padding line of clean ascii text\n");
        }
        for _ in 0..500 {
            content.push_str("host 10.0.0.42\n");
        }
        content.push_str("db_password = \"SuperSecretInChunkTwo99\"\n");

        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("flood.txt");
        std::fs::write(&file_path, content.as_bytes()).unwrap();

        let scanner = PublishScanner::new(&[]).unwrap();
        let scanned = scan_file_streaming(&file_path, "flood.txt", &scanner).unwrap();
        let infra_count = scanned
            .findings
            .iter()
            .filter(|f| f.tier == FindingTier::PrivateInfra)
            .count();
        let secret_count = scanned
            .findings
            .iter()
            .filter(|f| f.tier == FindingTier::Secret)
            .count();
        assert!(
            infra_count <= MAX_FINDINGS,
            "streaming scan must cap PrivateInfra findings at {MAX_FINDINGS}, got {infra_count}"
        );
        assert_eq!(
            secret_count, 1,
            "PrivateInfra flood across chunks must never mask a Secret in chunk 2"
        );
    }

    #[test]
    fn f2_3_streaming_scan_catches_fake_bom_and_chunk_boundary_bypasses() {
        let scanner = PublishScanner::new(&[r"\bcorp-vault\.example\b".to_string()]).unwrap();
        let secret_val = format!("{}{}", "Sup3rS3cret", "Past2MiB");
        let dir = tempfile::tempdir().unwrap();

        // (a) Fake LE/BE BOM prefixed >2 MiB UTF-8 files: secret/IP/custom infra in chunk 2 AND straddling 2 MiB.
        for (label, bom) in [("le", [0xFFu8, 0xFE]), ("be", [0xFEu8, 0xFF])] {
            let straddle = format!("\ndb_password = \"{secret_val}\"\n");
            let mut content = Vec::with_capacity(SCAN_CHUNK_BYTES + 256);
            content.extend_from_slice(&bom);
            content.resize(SCAN_CHUNK_BYTES - straddle.len() / 2, b'a');
            content.extend_from_slice(straddle.as_bytes());
            content.extend_from_slice(b"192.168.1.10\ncorp-vault.example\n");

            let file_path = dir.path().join(format!("fake-{label}-straddle.txt"));
            std::fs::write(&file_path, &content).unwrap();
            let scanned = scan_file_streaming(&file_path, "notes", &scanner).unwrap();
            assert!(
                scanned
                    .findings
                    .iter()
                    .any(|f| f.tier == FindingTier::Secret && f.rule == "secret-assignment"),
                "{label} straddle: missing Secret: {:?}",
                scanned.findings
            );
            assert!(
                scanned
                    .findings
                    .iter()
                    .any(|f| f.tier == FindingTier::PrivateInfra && f.snippet == "192.168.1.10"),
                "{label} straddle: missing IP: {:?}",
                scanned.findings
            );
            assert!(
                scanned
                    .findings
                    .iter()
                    .any(|f| f.tier == FindingTier::PrivateInfra && f.snippet == "corp-vault.example"),
                "{label} straddle: missing custom infra: {:?}",
                scanned.findings
            );

            // Strictly in chunk 2 (past 2 MiB + 128 bytes).
            let mut chunk2_only = Vec::with_capacity(SCAN_CHUNK_BYTES + 512);
            chunk2_only.extend_from_slice(&bom);
            chunk2_only.resize(SCAN_CHUNK_BYTES + 128, b'a');
            chunk2_only.extend_from_slice(
                format!("\ndb_password = \"{secret_val}\"\n192.168.1.10\ncorp-vault.example\n")
                    .as_bytes(),
            );
            let chunk2_path = dir.path().join(format!("fake-{label}-chunk2.txt"));
            std::fs::write(&chunk2_path, &chunk2_only).unwrap();
            let scanned2 = scan_file_streaming(&chunk2_path, "notes", &scanner).unwrap();
            assert!(
                scanned2
                    .findings
                    .iter()
                    .any(|f| f.tier == FindingTier::Secret && f.rule == "secret-assignment"),
                "{label} chunk2: missing Secret: {:?}",
                scanned2.findings
            );
            assert!(
                scanned2
                    .findings
                    .iter()
                    .any(|f| f.tier == FindingTier::PrivateInfra && f.snippet == "192.168.1.10"),
                "{label} chunk2: missing IP: {:?}",
                scanned2.findings
            );
            assert!(
                scanned2
                    .findings
                    .iter()
                    .any(|f| f.tier == FindingTier::PrivateInfra && f.snippet == "corp-vault.example"),
                "{label} chunk2: missing custom infra: {:?}",
                scanned2.findings
            );
        }

        // (b) >2 MiB UTF-8 file on extensionless `notes` with [0xFF, 0xFE] or \x00 at overlap_start.
        let overlap_start = SCAN_CHUNK_BYTES - SCAN_OVERLAP_BYTES;
        for (label, marker) in [("bom_at_overlap", &[0xFFu8, 0xFE][..]), ("nul_at_overlap", &[0x00u8][..])] {
            let mut content = vec![b'a'; overlap_start];
            content.extend_from_slice(marker);
            content.resize(SCAN_CHUNK_BYTES + 64, b'b');
            content.extend_from_slice(
                format!("\ndb_password = \"{secret_val}\"\n192.168.1.10\n").as_bytes(),
            );
            let file_path = dir.path().join(format!("{label}.bin"));
            std::fs::write(&file_path, &content).unwrap();
            let scanned = scan_file_streaming(&file_path, "notes", &scanner).unwrap();
            assert!(
                scanned
                    .findings
                    .iter()
                    .any(|f| f.tier == FindingTier::Secret && f.rule == "secret-assignment"),
                "{label}: chunk-2 Secret bypassed scanner: {:?}",
                scanned.findings
            );
            assert!(
                scanned
                    .findings
                    .iter()
                    .any(|f| f.tier == FindingTier::PrivateInfra && f.snippet == "192.168.1.10"),
                "{label}: chunk-2 PrivateInfra bypassed scanner: {:?}",
                scanned.findings
            );
        }
    }
}
