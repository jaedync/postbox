//! Content-addressed blob files in `<data_dir>/blobs`. SQLite holds the index.
//!
//! Lock order: upload, hash state, then the store mutex. File I/O never runs under the store mutex.

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError, Weak};

use postbox_store::artifacts::BlobRecord;
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex as AsyncMutex, MutexGuard, Notify};

pub mod api;
pub mod gc;
pub(crate) mod upload;

pub const MAX_FILE_BYTES_ENV: &str = "POSTBOX_MAX_FILE_BYTES";
const DEFAULT_MAX_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Free space that an upload must leave: the smaller of these two.
const RESERVED_BYTES: u64 = 5 * 1024 * 1024 * 1024;
const RESERVED_DIVISOR: u64 = 10;
const COPY_BUFFER_BYTES: usize = 256 * 1024;
/// Dead hash locks stay in the map until it reaches this size.
const LOCK_SWEEP_LEN: usize = 1024;

/// Free and total bytes of the filesystem that holds the blobs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DiskSpace {
    pub free: u64,
    pub total: u64,
}

pub type DiskProbe = Arc<dyn Fn(&Path) -> io::Result<DiskSpace> + Send + Sync>;

/// Limits of the blob store. Tests replace the disk probe.
#[derive(Clone)]
pub struct BlobConfig {
    pub max_file_bytes: u64,
    pub disk: DiskProbe,
}

impl BlobConfig {
    pub fn from_env() -> Self {
        let max_file_bytes = match std::env::var(MAX_FILE_BYTES_ENV) {
            Ok(raw) => raw.trim().parse().ok().filter(|n| *n > 0).unwrap_or_else(|| {
                tracing::warn!("{MAX_FILE_BYTES_ENV} is not a positive number; using 2 GiB");
                DEFAULT_MAX_FILE_BYTES
            }),
            Err(_) => DEFAULT_MAX_FILE_BYTES,
        };
        Self { max_file_bytes, disk: Arc::new(statvfs_space) }
    }
}

fn statvfs_space(path: &Path) -> io::Result<DiskSpace> {
    let stat = rustix::fs::statvfs(path)?;
    Ok(DiskSpace {
        free: stat.f_bavail.saturating_mul(stat.f_frsize),
        total: stat.f_blocks.saturating_mul(stat.f_frsize),
    })
}

#[derive(Debug, thiserror::Error)]
pub enum BlobError {
    #[error("blob storage failed: {0}")]
    Io(#[source] io::Error),
    #[error("the file has {size} bytes; this hub accepts at most {max} bytes per file")]
    TooLarge { size: u64, max: u64 },
    #[error("the hub has not enough free disk space for this file")]
    DiskFull,
    #[error("the received bytes do not have the hash {expected}; send the file again")]
    HashMismatch { expected: String },
}

impl From<io::Error> for BlobError {
    /// The disk can also fill up after the space check.
    fn from(e: io::Error) -> Self {
        match e.kind() {
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => {
                tracing::warn!(error = %e, "refused a blob: the disk is full");
                Self::DiskFull
            }
            _ => Self::Io(e),
        }
    }
}

/// State of one hash on disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlobState {
    Missing,
    Partial { offset: u64 },
    Complete { size: u64 },
}

/// Only writers wait for a request body. Probes synchronize with install and GC instead.
#[derive(Default)]
struct HashLock {
    upload: AsyncMutex<()>,
    state: AsyncMutex<()>,
    pins: AtomicUsize,
}

impl HashLock {
    /// Skip active files instead of tying up the blocking pool behind network or disk I/O.
    fn try_collect(&self) -> Option<(MutexGuard<'_, ()>, MutexGuard<'_, ()>)> {
        let upload = self.upload.try_lock().ok()?;
        let state = self.state.try_lock().ok()?;
        (self.pins.load(Ordering::Acquire) == 0).then_some((upload, state))
    }
}

/// Keep a prepared digest or a temporary filename out of both GC passes.
#[must_use]
pub struct BlobPin(Arc<HashLock>);

impl Drop for BlobPin {
    fn drop(&mut self) {
        self.0.pins.fetch_sub(1, Ordering::Release);
    }
}

pub struct BlobStore {
    root: PathBuf,
    config: BlobConfig,
    locks: Mutex<HashMap<String, Weak<HashLock>>>,
    gc_request: Notify,
}

impl BlobStore {
    pub fn new(root: PathBuf, config: BlobConfig) -> Self {
        Self { root, config, locks: Mutex::new(HashMap::new()), gc_request: Notify::new() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn max_file_bytes(&self) -> u64 {
        self.config.max_file_bytes
    }

    fn tmp_dir(&self) -> PathBuf {
        self.root.join("tmp")
    }

    /// Path of a complete blob. `sha256` must be 64 lower-case hex characters.
    pub fn path(&self, sha256: &str) -> PathBuf {
        self.root.join(&sha256[..2]).join(sha256)
    }

    fn part_path(&self, sha256: &str) -> PathBuf {
        self.tmp_dir().join(format!("{sha256}.part"))
    }

    /// Register before validation or file creation, never between GC's check and unlink.
    pub(crate) async fn pin(&self, name: &str) -> BlobPin {
        let lock = self.hash_lock(name);
        let guard = lock.state.lock().await;
        lock.pins.fetch_add(1, Ordering::Relaxed);
        drop(guard);
        BlobPin(lock)
    }

    fn hash_lock(&self, name: &str) -> Arc<HashLock> {
        let mut locks = self.locks.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(lock) = locks.get(name).and_then(Weak::upgrade) {
            return lock;
        }
        if locks.len() >= LOCK_SWEEP_LEN {
            locks.retain(|_, lock| lock.strong_count() > 0);
        }
        let lock = Arc::new(HashLock::default());
        locks.insert(name.to_string(), Arc::downgrade(&lock));
        lock
    }

    /// Ask the background pass to run now, for example after a purge.
    pub fn request_gc(&self) {
        self.gc_request.notify_one();
    }

    fn ensure_space(&self, additional: u64) -> Result<(), BlobError> {
        // The probe needs the folder, and the first upload of a hub comes before it exists.
        create_private_dir(&self.root)?;
        let space = (self.config.disk)(&self.root)?;
        let reserved = RESERVED_BYTES.min(space.total / RESERVED_DIVISOR);
        if space.free.saturating_sub(additional) < reserved {
            tracing::warn!(free = space.free, additional, reserved, "refused a blob: low disk space");
            return Err(BlobError::DiskFull);
        }
        Ok(())
    }

    fn ensure_size(&self, size: u64) -> Result<(), BlobError> {
        let max = self.config.max_file_bytes;
        if size > max {
            return Err(BlobError::TooLarge { size, max });
        }
        Ok(())
    }

    fn part_len(&self, sha256: &str) -> io::Result<Option<u64>> {
        file_len(&self.part_path(sha256))
    }

    /// Verify an installed disk file whose SQLite index row is missing (`InstalledUnindexed`).
    /// Returns `Some(record)` only when the file exists and its SHA-256 matches `sha256`.
    pub(crate) fn verify_installed_file(&self, sha256: &str) -> io::Result<Option<BlobRecord>> {
        let path = self.path(sha256);
        if file_len(&path)?.is_none() {
            return Ok(None);
        }
        let (actual, record) = hash_file(&path)?;
        if actual == sha256 {
            Ok(Some(record))
        } else {
            Ok(None)
        }
    }

    /// Hash the temporary file, then move it to its final name. The caller holds the hash lock.
    fn finish(&self, tmp: &Path, sha256: &str) -> Result<BlobRecord, BlobError> {
        let (actual, record) = hash_file(tmp)?;
        if actual != sha256 {
            std::fs::remove_file(tmp)?;
            return Err(BlobError::HashMismatch { expected: sha256.to_string() });
        }
        self.install(tmp, sha256)?;
        Ok(record)
    }

    /// Make a verified temporary file durable under its hash.
    fn install(&self, tmp: &Path, sha256: &str) -> io::Result<()> {
        std::fs::File::open(tmp)?.sync_all()?;
        let target = self.path(sha256);
        let folder = self.root.join(&sha256[..2]);
        create_private_dir(&folder)?;
        std::fs::rename(tmp, &target)?;
        sync_dir(&folder)?;
        sync_dir(&self.root)
    }
}

fn file_len(path: &Path) -> io::Result<Option<u64>> {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => Ok(Some(meta.len())),
        Ok(_) => Ok(None),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn create_private_dir(path: &Path) -> io::Result<()> {
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(path)
}

fn sync_dir(path: &Path) -> io::Result<()> {
    std::fs::File::open(path)?.sync_all()
}

fn remove_if_present(path: &Path) -> io::Result<()> {
    match std::fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

fn hash_file(path: &Path) -> io::Result<(String, BlobRecord)> {
    let mut file = std::fs::File::open(path)?;
    let mut sha = Sha256::new();
    let mut crc = crc32fast::Hasher::new();
    let mut buffer = vec![0u8; COPY_BUFFER_BYTES];
    let mut size = 0u64;
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        sha.update(&buffer[..read]);
        crc.update(&buffer[..read]);
        size += read as u64;
    }
    Ok((format!("{:x}", sha.finalize()), BlobRecord { size, crc32: crc.finalize() }))
}

/// Write a small file with mode 0600 and make it durable.
pub(crate) fn write_private_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}
