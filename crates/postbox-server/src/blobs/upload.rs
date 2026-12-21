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
use uuid::Uuid;

use super::{
    create_private_dir, file_len, remove_if_present, BlobError, BlobState, BlobStore, HashGuard,
};
use crate::{now_secs, AppState};

/// A client that sends nothing for this time loses the hash lock.
const BODY_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
/// Wait for another upload of the same hash before the client must retry.
const LOCK_WAIT: Duration = Duration::from_secs(20);
/// Read at most this much of a refused part, so that the client can read the answer.
const DRAIN_LIMIT_BYTES: usize = 32 * 1024 * 1024;
/// Repeat the disk check after this many bytes of a body without a declared size.
const SPACE_CHECK_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub(super) enum UploadError {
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

/// State of a hash. A complete blob gets a new grace period: the caller plans to use it.
pub(super) async fn blob_state(
    state: &AppState,
    blobs: &Arc<BlobStore>,
    sha256: &str,
) -> Result<BlobState, UploadError> {
    let record = state.index_blob(|store| store.touch_blob(sha256, now_secs()))?;
    state_on_disk(record, blobs, sha256).await
}

/// State of a hash for a reader. It does not keep an unused blob alive.
pub(super) async fn peek_blob_state(
    state: &AppState,
    blobs: &Arc<BlobStore>,
    sha256: &str,
) -> Result<BlobState, UploadError> {
    let record = state.index_blob(|store| store.blob(sha256))?;
    state_on_disk(record, blobs, sha256).await
}

async fn state_on_disk(
    record: Option<BlobRecord>,
    blobs: &Arc<BlobStore>,
    sha256: &str,
) -> Result<BlobState, UploadError> {
    let blobs = Arc::clone(blobs);
    let sha256 = sha256.to_string();
    let found = tokio::task::spawn_blocking(move || -> std::io::Result<BlobState> {
        if let Some(record) = record
            && file_len(&blobs.path(&sha256))? == Some(record.size)
        {
            return Ok(BlobState::Complete { size: record.size });
        }
        Ok(match blobs.part_len(&sha256)? {
            Some(offset) => BlobState::Partial { offset },
            None => BlobState::Missing,
        })
    })
    .await??;
    Ok(found)
}

async fn lock_hash(blobs: &Arc<BlobStore>, sha256: &str) -> Result<HashGuard, UploadError> {
    let lock = blobs.hash_lock(sha256);
    match tokio::time::timeout(LOCK_WAIT, lock.lock_owned()).await {
        Ok(guard) => Ok(HashGuard { _guard: guard }),
        Err(_) => Err(UploadError::Busy { offset: blobs.part_len(sha256)?.unwrap_or(0) }),
    }
}

/// Check a part before its first byte. `Some` means that the blob is already complete.
async fn admit_part(
    state: &AppState,
    blobs: &Arc<BlobStore>,
    part: &Part,
) -> Result<Option<BlobState>, UploadError> {
    blobs.ensure_size(part.size)?;
    let offset = match blob_state(state, blobs, &part.sha256).await? {
        done @ BlobState::Complete { .. } => return Ok(Some(done)),
        BlobState::Partial { offset } => offset,
        BlobState::Missing => 0,
    };
    // A longer temporary file belongs to a wrong upload under this hash.
    if offset > part.size {
        remove_if_present(&blobs.part_path(&part.sha256))?;
        return Err(UploadError::OffsetMismatch { offset: 0 });
    }
    if offset != part.offset {
        return Err(UploadError::OffsetMismatch { offset });
    }
    blobs.ensure_space(part.size - offset)?;
    Ok(None)
}

async fn drain(body: Body) {
    let mut stream = body.into_data_stream();
    let mut left = DRAIN_LIMIT_BYTES;
    while let Ok(Some(chunk)) = next_chunk(&mut stream).await {
        left = left.saturating_sub(chunk.len());
        if left == 0 {
            break;
        }
    }
}

/// Append one part of a file. Returns the new state of the hash.
pub(super) async fn put_part(
    state: Arc<AppState>,
    blobs: Arc<BlobStore>,
    part: Part,
    body: Body,
) -> Result<BlobState, UploadError> {
    tokio::spawn(async move {
        let admitted = match lock_hash(&blobs, &part.sha256).await {
            Ok(guard) => admit_part(&state, &blobs, &part).await.map(|done| (guard, done)),
            Err(e) => Err(e),
        };
        let _guard = match admitted {
            Ok((guard, None)) => guard,
            early => {
                let answer = early.map(|(_, done)| done);
                if !part.waits_for_continue {
                    drain(body).await;
                }
                return answer?.ok_or(UploadError::Interrupted);
            }
        };
        let end = append(&blobs, &part, body).await?;
        if end < part.size {
            return Ok(BlobState::Partial { offset: end });
        }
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
) -> Result<Option<Bytes>, UploadError> {
    match tokio::time::timeout(BODY_IDLE_TIMEOUT, stream.next()).await {
        Ok(None) => Ok(None),
        Ok(Some(Ok(chunk))) => Ok(Some(chunk)),
        Ok(Some(Err(_))) | Err(_) => Err(UploadError::Interrupted),
    }
}

/// Write the body after `part.offset`. Bytes of an interrupted part stay for the resume.
async fn append(blobs: &BlobStore, part: &Part, body: Body) -> Result<u64, UploadError> {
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
        match next_chunk(&mut stream).await {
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

/// Removes the temporary file of an upload without a known hash.
struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        if let Err(e) = remove_if_present(&self.0) {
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
    tokio::spawn(async move {
        create_private_dir(&blobs.tmp_dir())?;
        blobs.ensure_space(declared.unwrap_or(0))?;
        let tmp = TempFile(blobs.tmp_dir().join(format!("{}.whole", Uuid::now_v7())));
        let mut file = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp.0)
            .await?;
        let mut stream = body.into_data_stream();
        let mut sha = Sha256::new();
        let mut crc = crc32fast::Hasher::new();
        let (mut size, mut next_check) = (0u64, SPACE_CHECK_BYTES);
        while let Some(chunk) = next_chunk(&mut stream).await? {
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
        let _guard = lock_hash(&blobs, &sha256).await?;
        if !matches!(blob_state(&state, &blobs, &sha256).await?, BlobState::Complete { .. }) {
            let (blobs, name) = (Arc::clone(&blobs), sha256.clone());
            tokio::task::spawn_blocking(move || blobs.install(&tmp.0, &name)).await??;
        }
        state.index_blob(|store| store.record_blob(&sha256, record, now_secs()))?;
        Ok((sha256, record))
    })
    .await?
}
