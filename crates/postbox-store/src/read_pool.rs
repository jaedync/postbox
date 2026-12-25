//! Bounded WAL read-only SQLite connection pool (`SQLITE_OPEN_READ_ONLY`, `query_only = ON`).
//!
//! Allows concurrent HTTP read handlers to run in parallel against SQLite WAL snapshots
//! without blocking on the single writer `Mutex<Store>`.

use std::ops::Deref;
use std::path::Path;
use std::sync::{Condvar, Mutex};

use postbox_core::Config;

use crate::artifacts::PosterLink;
use crate::{Store, StoreError};

/// Default bounded WAL read-only connection count (within the 4..=8 range).
pub const DEFAULT_READ_POOL_SIZE: usize = 6;

/// Bounded pool of `SQLITE_OPEN_READ_ONLY` [`Store`] connections sharing one WAL database.
pub struct StoreReadPool {
    idle: Mutex<Vec<Store>>,
    available: Condvar,
    size: usize,
}

impl StoreReadPool {
    /// Open `size` (clamped to `1..=16`) read-only WAL connections to `path`.
    pub(crate) fn open(
        path: &Path,
        cfg: Config,
        size: usize,
        poster_link: Option<PosterLink>,
    ) -> Result<Self, StoreError> {
        let count = size.clamp(1, 16);
        let mut conns = Vec::with_capacity(count);
        for _ in 0..count {
            let mut store = Store::open_read_only(path, cfg)?;
            if let Some(ref link) = poster_link {
                store.set_poster_link_arc(link.clone());
            }
            conns.push(store);
        }
        Ok(Self {
            idle: Mutex::new(conns),
            available: Condvar::new(),
            size: count,
        })
    }

    /// Configured number of read-only connections in this pool.
    pub fn size(&self) -> usize {
        self.size
    }

    /// Check out one read-only [`Store`], waiting until a connection is available.
    /// The connection is returned automatically when the returned guard drops.
    pub fn checkout(&self) -> ReadStoreGuard<'_> {
        let mut guard = self
            .idle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        loop {
            if let Some(store) = guard.pop() {
                return ReadStoreGuard {
                    pool: self,
                    store: Some(store),
                };
            }
            guard = self
                .available
                .wait(guard)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }

    fn return_conn(&self, store: Store) {
        let mut guard = self
            .idle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.push(store);
        drop(guard);
        self.available.notify_one();
    }
}

/// RAII lease for one read-only [`Store`] checked out from a [`StoreReadPool`].
pub struct ReadStoreGuard<'a> {
    pool: &'a StoreReadPool,
    store: Option<Store>,
}

impl Deref for ReadStoreGuard<'_> {
    type Target = Store;

    fn deref(&self) -> &Self::Target {
        self.store
            .as_ref()
            .expect("ReadStoreGuard holds Store until Drop")
    }
}

impl Drop for ReadStoreGuard<'_> {
    fn drop(&mut self) {
        if let Some(store) = self.store.take() {
            self.pool.return_conn(store);
        }
    }
}
