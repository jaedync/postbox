//! Streamed uploads. Each upload runs in its own task: when a client goes away, the
//! task still finishes its last write before another upload of the same hash starts.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, Bytes};
use futures::StreamExt;
use postbox_store::artifacts::{ArtifactStoreError, BlobRecord};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use tokio::sync::MutexGuard;
use uuid::Uuid;

use super::{
    create_private_dir, file_len, remove_if_present, BlobError, BlobPin, BlobState, BlobStore, HashLock,
};
use crate::{now_secs, AppState};

/// A client that sends nothing for this time loses the hash lock.
const BODY_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
/// Hard ceiling on one upload request duration so trickled 1-byte chunks cannot hold a slot forever.
const MAX_UPLOAD_DURATION: Duration = Duration::from_secs(15 * 60);
/// Bound total time spent draining a refused request body.
const DRAIN_TOTAL_TIMEOUT: Duration = Duration::from_secs(10);
/// Wait for another upload of the same hash before the client must retry.
const LOCK_WAIT: Duration = Duration::from_secs(20);
/// Read at most this much of a refused part, so that the client can read the answer.
const DRAIN_LIMIT_BYTES: usize = 32 * 1024 * 1024;
/// Repeat the disk check after this many bytes of a body without a declared size.
const SPACE_CHECK_BYTES: u64 = 64 * 1024 * 1024;
pub(crate) const MAX_CONCURRENT_UPLOADS_ENV: &str = "POSTBOX_MAX_CONCURRENT_UPLOADS";
pub(crate) const DEFAULT_MAX_CONCURRENT_UPLOADS: usize = 16;
const MAX_CONCURRENT_UPLOADS_CAP: usize = 256;

pub(crate) fn upload_concurrency_limit() -> usize {
    match std::env::var(MAX_CONCURRENT_UPLOADS_ENV) {
        Ok(raw) => raw
            .trim()
            .parse::<usize>()
            .ok()
            .filter(|n| *n > 0)
            .map(|n| n.min(MAX_CONCURRENT_UPLOADS_CAP))
            .unwrap_or_else(|| {
                tracing::warn!(
                    "{MAX_CONCURRENT_UPLOADS_ENV} is not a positive integer; using {DEFAULT_MAX_CONCURRENT_UPLOADS}"
                );
                DEFAULT_MAX_CONCURRENT_UPLOADS
            }),
        Err(_) => DEFAULT_MAX_CONCURRENT_UPLOADS,
    }
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum UploadError {
    #[error(transparent)]
    Blob(#[from] BlobError),
    #[error("blob index failed: {0}")]
    Index(#[from] ArtifactStoreError),
    #[error("the store lock is poisoned")]
    Poisoned,
    /// The part does not start at the current end of the file.
    #[error("the hub has {offset} bytes of this file; continue at offset {offset}")]
    OffsetMismatch { offset: u64 },
    /// Another client sends the same file now.
    #[error("another upload of this file is active; continue at offset {offset} in a second")]
    Busy { offset: u64 },
    /// The hub's bounded concurrent upload limit is saturated.
    #[error("too many concurrent uploads; retry shortly")]
    TooManyUploads,
    #[error("the part goes past the declared size of {size} bytes")]
    PastEnd { size: u64 },
    #[error("the upload stopped early; ask for the offset and continue")]
    Interrupted,
    #[error("upload task failed: {0}")]
    Task(#[from] tokio::task::JoinError),
}

impl From<std::io::Error> for UploadError {
    fn from(e: std::io::Error) -> Self {
        Self::Blob(e.into())
    }
}

pub(super) struct Part {
    pub sha256: String,
    pub offset: u64,
    pub size: u64,
    pub waits_for_continue: bool,
}

impl AppState {
    fn index_blob<T>(
        &self,
        run: impl FnOnce(&postbox_store::Store) -> Result<T, ArtifactStoreError>,
    ) -> Result<T, UploadError> {
        let store = self.store.lock().map_err(|_| UploadError::Poisoned)?;
        Ok(run(&store)?)
    }
}

/// Verify the installed bytes before renewing the grace period or repairing the index.
pub(crate) async fn blob_state(
    state: &AppState,
    blobs: &Arc<BlobStore>,
    sha256: &str,
) -> Result<BlobState, UploadError> {
    inspect_blob_state(state, blobs, sha256, true).await
}

/// Resume probes synchronize with commits but never renew an indexed blob's grace period.
pub(super) async fn peek_blob_state(
    state: &AppState,
    blobs: &Arc<BlobStore>,
    sha256: &str,
) -> Result<BlobState, UploadError> {
    inspect_blob_state(state, blobs, sha256, false).await
}

async fn inspect_blob_state(
    state: &AppState,
    blobs: &Arc<BlobStore>,
    sha256: &str,
    touch_if_present: bool,
) -> Result<BlobState, UploadError> {
    let lock = blobs.hash_lock(sha256);
    let guard = lock.state.lock().await;
    blob_state_locked(state, blobs, sha256, &guard, touch_if_present).await
}

async fn blob_state_locked(
    state: &AppState,
    blobs: &Arc<BlobStore>,
    sha256: &str,
    _guard: &MutexGuard<'_, ()>,
    touch_if_present: bool,
) -> Result<BlobState, UploadError> {
    let record = state.index_blob(|store| store.blob(sha256))?;
    let blobs_c = Arc::clone(blobs);
    let sha_c = sha256.to_string();
    enum DiskProbe {
        Complete(u64),
        SelfHeal(BlobRecord),
        Partial(u64),
        Missing,
    }
    let probe = tokio::task::spawn_blocking(move || -> std::io::Result<DiskProbe> {
        if let Some(record) = record {
            if file_len(&blobs_c.path(&sha_c))? == Some(record.size) {
                return Ok(DiskProbe::Complete(record.size));
            }
            // IndexedMissingFile: do not touch the dead SQLite row.
            return Ok(match blobs_c.part_len(&sha_c)? {
                Some(offset) => DiskProbe::Partial(offset),
                None => DiskProbe::Missing,
            });
        }
        // InstalledUnindexed: verify disk bytes against sha256 and self-heal if valid.
        if let Some(verified) = blobs_c.verify_installed_file(&sha_c)? {
            return Ok(DiskProbe::SelfHeal(verified));
        }
        Ok(match blobs_c.part_len(&sha_c)? {
            Some(offset) => DiskProbe::Partial(offset),
            None => DiskProbe::Missing,
        })
    })
    .await??;

    match probe {
        DiskProbe::Complete(size) => {
            if touch_if_present {
                return match state.index_blob(|store| store.touch_blob(sha256, now_secs()))? {
                    Some(touched) => Ok(BlobState::Complete { size: touched.size }),
                    None => Ok(BlobState::Missing),
                };
            }
            Ok(BlobState::Complete { size })
        }
        DiskProbe::SelfHeal(verified) => {
            state.index_blob(|store| store.record_blob(sha256, verified, now_secs()))?;
            Ok(BlobState::Complete {
                size: verified.size,
            })
        }
        DiskProbe::Partial(offset) => Ok(BlobState::Partial { offset }),
        DiskProbe::Missing => Ok(BlobState::Missing),
    }
}

async fn lock_upload<'a>(
    blobs: &BlobStore,
    sha256: &str,
    lock: &'a HashLock,
) -> Result<MutexGuard<'a, ()>, UploadError> {
    match tokio::time::timeout(LOCK_WAIT, lock.upload.lock()).await {
        Ok(guard) => Ok(guard),
        Err(_) => Err(UploadError::Busy { offset: blobs.part_len(sha256)?.unwrap_or(0) }),
    }
}

enum AdmitDecision {
    AlreadyComplete(BlobState),
    AppendAtPart,
    /// Existing `.part` is longer than `part.size`. Never delete `.part` unless the incoming
    /// body at offset 0 cryptographically proves it is the complete preimage for `part.sha256`.
    VerifySmallerCandidate { existing_offset: u64 },
}

/// Check a part before its first byte while holding the per-hash lock.
async fn admit_part(
    state: &AppState,
    blobs: &Arc<BlobStore>,
    part: &Part,
) -> Result<AdmitDecision, UploadError> {
    blobs.ensure_size(part.size)?;
    let offset = match blob_state(state, blobs, &part.sha256).await? {
        done @ BlobState::Complete { .. } => return Ok(AdmitDecision::AlreadyComplete(done)),
        BlobState::Partial { offset } => offset,
        BlobState::Missing => 0,
    };
    if offset > part.size {
        if part.offset == 0 {
            blobs.ensure_space(part.size)?;
            return Ok(AdmitDecision::VerifySmallerCandidate {
                existing_offset: offset,
            });
        }
        return Err(UploadError::OffsetMismatch { offset });
    }
    if offset != part.offset {
        return Err(UploadError::OffsetMismatch { offset });
    }
    blobs.ensure_space(part.size - offset)?;
    Ok(AdmitDecision::AppendAtPart)
}

async fn drain(body: Body) {
    let mut stream = body.into_data_stream();
    let deadline = tokio::time::Instant::now() + DRAIN_TOTAL_TIMEOUT;
    let mut left = DRAIN_LIMIT_BYTES;
    while let Ok(Some(chunk)) = next_chunk(&mut stream, deadline).await {
        left = left.saturating_sub(chunk.len());
        if left == 0 {
            break;
        }
    }
}

/// Stream a smaller-size candidate at offset 0 into a private temp file and install it only if
/// its SHA-256 proves it is the true preimage of `part.sha256`, leaving any valid `.part` intact.
async fn verify_smaller_candidate(
    state: &AppState,
    blobs: &Arc<BlobStore>,
    part: &Part,
    existing_offset: u64,
    body: Body,
    deadline: tokio::time::Instant,
) -> Result<BlobState, UploadError> {
    create_private_dir(&blobs.tmp_dir())?;
    let (tmp, mut file) = TempFile::create(blobs).await?;
    let mut stream = body.into_data_stream();
    let mut sha = Sha256::new();
    let mut crc = crc32fast::Hasher::new();
    let mut written = 0u64;
    while let Some(chunk) = next_chunk(&mut stream, deadline).await? {
        if chunk.len() as u64 > part.size - written {
            return Err(UploadError::PastEnd { size: part.size });
        }
        sha.update(&chunk);
        crc.update(&chunk);
        file.write_all(&chunk).await?;
        written += chunk.len() as u64;
    }
    file.flush().await?;
    drop(file);
    if written < part.size {
        return Err(UploadError::OffsetMismatch {
            offset: existing_offset,
        });
    }
    let actual = format!("{:x}", sha.finalize());
    if actual != part.sha256 {
        return Err(UploadError::Blob(BlobError::HashMismatch {
            expected: part.sha256.clone(),
        }));
    }
    let record = BlobRecord {
        size: written,
        crc32: crc.finalize(),
    };
    let lock = blobs.hash_lock(&part.sha256);
    let _state = lock.state.lock().await;
    tmp.install(Arc::clone(blobs), part.sha256.clone()).await?;
    state.index_blob(|store| store.record_blob(&part.sha256, record, now_secs()))?;
    Ok(BlobState::Complete { size: record.size })
}

/// Append one part of a file. Returns the new state of the hash.
pub(super) async fn put_part(
    state: Arc<AppState>,
    blobs: Arc<BlobStore>,
    part: Part,
    body: Body,
) -> Result<BlobState, UploadError> {
    let permit = Arc::clone(&state.upload_limiter)
        .try_acquire_owned()
        .map_err(|_| UploadError::TooManyUploads)?;
    tokio::spawn(async move {
        let upload_permit = permit;
        let deadline = tokio::time::Instant::now() + MAX_UPLOAD_DURATION;
        let lock = blobs.hash_lock(&part.sha256);
        let admitted = match lock_upload(&blobs, &part.sha256, &lock).await {
            Ok(guard) => admit_part(&state, &blobs, &part)
                .await
                .map(|decision| (guard, decision)),
            Err(e) => Err(e),
        };
        let (_guard, decision) = match admitted {
            Ok((guard, AdmitDecision::AlreadyComplete(done))) => {
                // Release the per-hash lock and upload slot before draining an untrusted body.
                drop(guard);
                drop(upload_permit);
                if !part.waits_for_continue {
                    drain(body).await;
                }
                return Ok(done);
            }
            Ok((guard, decision)) => (guard, decision),
            Err(e) => {
                drop(upload_permit);
                if !part.waits_for_continue {
                    drain(body).await;
                }
                return Err(e);
            }
        };
        let _upload_permit = upload_permit;
        if let AdmitDecision::VerifySmallerCandidate { existing_offset } = decision {
            return verify_smaller_candidate(
                &state,
                &blobs,
                &part,
                existing_offset,
                body,
                deadline,
            )
            .await;
        }
        let end = append(&blobs, &part, body, deadline).await?;
        if end < part.size {
            return Ok(BlobState::Partial { offset: end });
        }
        let _state = lock.state.lock().await;
        let record = {
            let (blobs, sha256) = (Arc::clone(&blobs), part.sha256.clone());
            tokio::task::spawn_blocking(move || blobs.finish(&blobs.part_path(&sha256), &sha256))
                .await??
        };
        state.index_blob(|store| store.record_blob(&part.sha256, record, now_secs()))?;
        Ok(BlobState::Complete { size: record.size })
    })
    .await?
}

async fn next_chunk(
    stream: &mut axum::body::BodyDataStream,
    deadline: tokio::time::Instant,
) -> Result<Option<Bytes>, UploadError> {
    let now = tokio::time::Instant::now();
    let Some(remaining) = deadline.checked_duration_since(now) else {
        return Err(UploadError::Interrupted);
    };
    let wait = BODY_IDLE_TIMEOUT.min(remaining);
    if wait.is_zero() {
        return Err(UploadError::Interrupted);
    }
    match tokio::time::timeout(wait, stream.next()).await {
        Ok(None) => Ok(None),
        Ok(Some(Ok(chunk))) => Ok(Some(chunk)),
        Ok(Some(Err(_))) | Err(_) => Err(UploadError::Interrupted),
    }
}

/// Write the body after `part.offset`. Bytes of an interrupted part stay for the resume.
async fn append(
    blobs: &BlobStore,
    part: &Part,
    body: Body,
    deadline: tokio::time::Instant,
) -> Result<u64, UploadError> {
    create_private_dir(&blobs.tmp_dir())?;
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(blobs.part_path(&part.sha256))
        .await?;
    file.seek(std::io::SeekFrom::Start(part.offset)).await?;
    let mut stream = body.into_data_stream();
    let mut end = part.offset;
    let result = loop {
        match next_chunk(&mut stream, deadline).await {
            Ok(None) => break Ok(end),
            Ok(Some(chunk)) => {
                if chunk.len() as u64 > part.size - end {
                    file.flush().await?;
                    file.set_len(part.offset).await?;
                    break Err(UploadError::PastEnd { size: part.size });
                }
                file.write_all(&chunk).await?;
                end += chunk.len() as u64;
            }
            Err(e) => break Err(e),
        }
    };
    file.flush().await?;
    file.sync_data().await?;
    result
}

struct TempFile {
    path: PathBuf,
    _pin: BlobPin,
}

impl TempFile {
    async fn create(blobs: &BlobStore) -> Result<(Self, tokio::fs::File), UploadError> {
        let name = format!("{}.whole", Uuid::now_v7());
        let pin = blobs.pin(&name).await;
        let path = blobs.tmp_dir().join(name);
        let file = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .await?;
        Ok((Self { path, _pin: pin }, file))
    }

    /// Both whole-file paths supersede a partial only after a verified install.
    async fn install(self, blobs: Arc<BlobStore>, digest: String) -> Result<(), UploadError> {
        tokio::task::spawn_blocking(move || {
            blobs.install(&self.path, &digest)?;
            remove_if_present(&blobs.part_path(&digest))
        })
        .await??;
        Ok(())
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        if let Err(e) = remove_if_present(&self.path) {
            tracing::warn!(error = %e, "cannot remove a temporary blob file");
        }
    }
}

/// Store a whole body of unknown hash. Returns its hash and record.
pub(super) async fn ingest(
    state: Arc<AppState>,
    blobs: Arc<BlobStore>,
    declared: Option<u64>,
    body: Body,
) -> Result<(String, BlobRecord), UploadError> {
    blobs.ensure_size(declared.unwrap_or(0))?;
    let permit = Arc::clone(&state.upload_limiter)
        .try_acquire_owned()
        .map_err(|_| UploadError::TooManyUploads)?;
    tokio::spawn(async move {
        let _upload_permit = permit;
        let deadline = tokio::time::Instant::now() + MAX_UPLOAD_DURATION;
        create_private_dir(&blobs.tmp_dir())?;
        blobs.ensure_space(declared.unwrap_or(0))?;
        let (tmp, mut file) = TempFile::create(&blobs).await?;
        let mut stream = body.into_data_stream();
        let mut sha = Sha256::new();
        let mut crc = crc32fast::Hasher::new();
        let (mut size, mut next_check) = (0u64, SPACE_CHECK_BYTES);
        while let Some(chunk) = next_chunk(&mut stream, deadline).await? {
            size += chunk.len() as u64;
            blobs.ensure_size(size)?;
            if declared.is_none() && size >= next_check {
                blobs.ensure_space(SPACE_CHECK_BYTES)?;
                next_check += SPACE_CHECK_BYTES;
            }
            sha.update(&chunk);
            crc.update(&chunk);
            file.write_all(&chunk).await?;
        }
        file.flush().await?;
        drop(file);
        let sha256 = format!("{:x}", sha.finalize());
        let record = BlobRecord { size, crc32: crc.finalize() };
        let lock = blobs.hash_lock(&sha256);
        let _upload = lock_upload(&blobs, &sha256, &lock).await?;
        let guard = lock.state.lock().await;
        let current = blob_state_locked(&state, &blobs, &sha256, &guard, true).await?;
        if matches!(current, BlobState::Complete { .. }) {
            remove_if_present(&blobs.part_path(&sha256))?;
        } else {
            tmp.install(Arc::clone(&blobs), sha256.clone()).await?;
        }
        state.index_blob(|store| store.record_blob(&sha256, record, now_secs()))?;
        Ok((sha256, record))
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;
    use postbox_artifacts::content_hash_hex;
    use postbox_core::Config;
    use postbox_store::Store;

    #[tokio::test]
    async fn pb4_contended_peek_observes_the_finished_install() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
        let state = AppState::new(store);
        let blobs = state.blobs.as_ref().unwrap();
        let data = b"installed";
        let digest = content_hash_hex(data);
        let path = blobs.path(&digest);
        let lock = blobs.hash_lock(&digest);
        let guard = lock.state.lock().await;
        create_private_dir(path.parent().unwrap()).unwrap();
        std::fs::write(path, data).unwrap();

        // Force the first poll between rename and index insertion, without a timer.
        let probe = peek_blob_state(&state, blobs, &digest);
        tokio::pin!(probe);
        assert!(futures::poll!(&mut probe).is_pending());
        let record = BlobRecord { size: data.len() as u64, crc32: crc32fast::hash(data) };
        state.store.lock().unwrap().record_blob(&digest, record, 1).unwrap();
        drop(guard);
        assert_eq!(probe.await.unwrap(), BlobState::Complete { size: record.size });
        assert_eq!(state.store.lock().unwrap().unused_blobs(2).unwrap(), [digest.as_str()]);
    }
}
