//! Deletion of blobs that no revision uses.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use postbox_artifacts::bundle::is_sha256_hex;

use super::{remove_if_present, BlobStore};
use crate::{now_secs, AppState};

/// An unused blob stays for this time, so that an upload can finish its publish.
pub const BLOB_GRACE_SECS: u64 = 24 * 60 * 60;
const FIRST_PASS_DELAY: Duration = Duration::from_secs(5 * 60);
const PASS_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct GcReport {
    /// Index rows removed together with their file.
    pub blobs: usize,
    /// Files without an index row, and stale temporary files.
    pub stray_files: usize,
}

/// Run a pass after a purge and once a day, for the life of the process.
pub fn spawn_blob_gc(state: &Arc<AppState>) {
    let Some(blobs) = state.blobs.clone() else {
        return;
    };
    let state = Arc::clone(state);
    tokio::spawn(async move {
        let start = tokio::time::Instant::now() + FIRST_PASS_DELAY;
        let mut daily = tokio::time::interval_at(start, PASS_INTERVAL);
        loop {
            tokio::select! {
                _ = daily.tick() => {}
                _ = blobs.gc_request.notified() => {}
            }
            let pass_state = Arc::clone(&state);
            match tokio::task::spawn_blocking(move || collect_blobs(&pass_state, now_secs())).await {
                Ok(Ok(report)) if report != GcReport::default() => {
                    tracing::info!(blobs = report.blobs, stray = report.stray_files, "deleted unused blobs");
                }
                Ok(Ok(_)) => {}
                Ok(Err(error)) => tracing::error!(%error, "blob garbage collection failed"),
                Err(error) => tracing::error!(%error, "blob garbage collection stopped"),
            }
        }
    });
}

/// One full pass. Blocking: call it from a blocking thread.
pub fn collect_blobs(
    state: &AppState,
    now: u64,
) -> Result<GcReport, Box<dyn std::error::Error + Send + Sync>> {
    let Some(blobs) = &state.blobs else {
        return Ok(GcReport::default());
    };
    let cutoff = now.saturating_sub(BLOB_GRACE_SECS);
    let mut report = GcReport::default();
    let unused = lock(state)?.unused_blobs(cutoff)?;
    for sha256 in unused {
        let hash_lock = blobs.hash_lock(&sha256);
        // An upload or a publish can win here; then the row is in use and stays.
        let _guard = hash_lock.blocking_lock();
        let deleted = lock(state)?.delete_unused_blob(&sha256, cutoff)?;
        if deleted {
            remove_if_present(&blobs.path(&sha256))?;
            report.blobs += 1;
        }
    }
    report.stray_files = remove_stray_files(state, blobs, cutoff)?;
    Ok(report)
}

fn lock(
    state: &AppState,
) -> Result<std::sync::MutexGuard<'_, postbox_store::Store>, Box<dyn std::error::Error + Send + Sync>> {
    state.store.lock().map_err(|_| "the store lock is poisoned".into())
}

/// A crash between the rename and the index row leaves a file that nothing knows.
fn remove_stray_files(
    state: &AppState,
    blobs: &BlobStore,
    cutoff: u64,
) -> Result<usize, Box<dyn std::error::Error + Send + Sync>> {
    let mut removed = 0;
    for folder in list_dir(blobs.root())? {
        if !folder.is_dir() {
            continue;
        }
        for path in list_dir(&folder)? {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_string();
            let sha256 = name.strip_suffix(".part").unwrap_or(&name);
            let is_blob = is_sha256_hex(sha256);
            if !is_blob && !name.ends_with(".whole") {
                continue;
            }
            let hash_lock = blobs.hash_lock(sha256);
            let _guard = hash_lock.blocking_lock();
            if !older_than(&path, cutoff)? {
                continue;
            }
            let indexed =
                is_blob && path == blobs.path(sha256) && lock(state)?.blob(sha256)?.is_some();
            if !indexed {
                remove_if_present(&path)?;
                removed += 1;
            }
        }
    }
    Ok(removed)
}

fn list_dir(path: &Path) -> std::io::Result<Vec<PathBuf>> {
    match std::fs::read_dir(path) {
        Ok(entries) => entries.map(|e| e.map(|e| e.path())).collect(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

fn older_than(path: &Path, cutoff: u64) -> std::io::Result<bool> {
    match std::fs::metadata(path) {
        Ok(meta) => {
            let modified = meta.modified()?.duration_since(UNIX_EPOCH).unwrap_or_default();
            Ok(modified.as_secs() < cutoff)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}
