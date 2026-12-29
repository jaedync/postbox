//! Safe 30-day trash, restore, permanent purge, and expiration sweep for threads and artifacts.
//!
//! Uses an explicit closed lifecycle enum ([`TrashState`]) and a single pure
//! transition function ([`transition_trash_state`]).

use postbox_artifacts::ArtifactKind;
use postbox_core::ThreadRecord;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::artifacts::{ArtifactRecord, ArtifactStoreError};
use crate::{Store, StoreError, ThreadSummary};

/// Default trash retention window: 30 days in seconds.
pub const DEFAULT_TRASH_TTL_SECS: u64 = 2_592_000;

/// Closed lifecycle state for a trashable record (thread or artifact).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "trash_state", rename_all = "snake_case")]
pub enum TrashState {
    Active,
    Trashed {
        trashed_at: u64,
        purge_at: u64,
        trashed_by: String,
    },
    Purged,
}

/// Closed command set accepted by [`transition_trash_state`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrashCommand {
    Trash {
        actor: String,
        now: u64,
        ttl_secs: u64,
    },
    Restore,
    Purge {
        force: bool,
    },
    SweepExpired {
        now: u64,
    },
}

/// Errors produced by invalid [`TrashState`] transitions.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum TrashTransitionError {
    #[error("item is already in trash")]
    AlreadyTrashed,
    #[error("item is not in trash")]
    NotTrashed,
    #[error("item must be trashed first or purged with ?now=1")]
    MustBeTrashedOrForce,
    #[error("trashed item has not reached purge_at yet")]
    NotExpired,
    #[error("item has already been purged")]
    AlreadyPurged,
}

/// Single pure transition function for the trash lifecycle.
pub fn transition_trash_state(
    current: &TrashState,
    cmd: TrashCommand,
) -> Result<TrashState, TrashTransitionError> {
    match (current, cmd) {
        (TrashState::Purged, _) => Err(TrashTransitionError::AlreadyPurged),
        (
            TrashState::Active,
            TrashCommand::Trash {
                actor,
                now,
                ttl_secs,
            },
        ) => Ok(TrashState::Trashed {
            trashed_at: now,
            purge_at: now.saturating_add(ttl_secs),
            trashed_by: actor,
        }),
        (TrashState::Trashed { .. }, TrashCommand::Trash { .. }) => {
            Err(TrashTransitionError::AlreadyTrashed)
        }
        (TrashState::Trashed { .. }, TrashCommand::Restore) => Ok(TrashState::Active),
        (TrashState::Active, TrashCommand::Restore) => Err(TrashTransitionError::NotTrashed),
        (TrashState::Trashed { .. }, TrashCommand::Purge { .. }) => Ok(TrashState::Purged),
        (TrashState::Active, TrashCommand::Purge { force: true }) => Ok(TrashState::Purged),
        (TrashState::Active, TrashCommand::Purge { force: false }) => {
            Err(TrashTransitionError::MustBeTrashedOrForce)
        }
        (TrashState::Trashed { purge_at, .. }, TrashCommand::SweepExpired { now }) => {
            if *purge_at <= now {
                Ok(TrashState::Purged)
            } else {
                Err(TrashTransitionError::NotExpired)
            }
        }
        (TrashState::Active, TrashCommand::SweepExpired { .. }) => {
            Err(TrashTransitionError::NotTrashed)
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrashReceipt {
    pub id: String,
    pub trashed_at: u64,
    pub purge_at: u64,
    pub trashed_by: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrashedThread {
    pub id: String,
    pub slug: String,
    pub title: String,
    pub phase: String,
    pub record: ThreadRecord,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
    pub trashed_at: u64,
    pub purge_at: u64,
    pub trashed_by: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrashedArtifact {
    pub id: String,
    pub slug: String,
    pub title: String,
    pub kind: ArtifactKind,
    pub private: bool,
    pub current_rev: u64,
    pub server_rev: u64,
    pub thread_id: Option<String>,
    pub author: String,
    pub via: String,
    pub created_at: u64,
    pub updated_at: u64,
    pub trashed_at: u64,
    pub purge_at: u64,
    pub trashed_by: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TrashListing {
    pub threads: Vec<TrashedThread>,
    pub artifacts: Vec<TrashedArtifact>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrashSweepReport {
    pub purged_threads: Vec<String>,
    pub purged_artifacts: Vec<String>,
}

fn table_has_column(conn: &Connection, table: &str, column: &str) -> Result<bool, StoreError> {
    let pragma = format!("PRAGMA table_info({table})");
    let mut stmt = conn.prepare(&pragma)?;
    let cols = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(cols.iter().any(|name| name == column))
}

const TRASH_COLUMNS: [(&str, &str); 3] = [
    ("trashed_at", "INTEGER"),
    ("purge_at", "INTEGER"),
    ("trashed_by", "TEXT"),
];

fn has_index(conn: &Connection, name: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?1)",
        [name],
        |row| row.get(0),
    )
}

fn add_trash_columns(conn: &Connection, table: &str) -> Result<(), StoreError> {
    for (col, ty) in TRASH_COLUMNS {
        if !table_has_column(conn, table, col)? {
            conn.execute(&format!("ALTER TABLE {table} ADD COLUMN {col} {ty}"), [])?;
        }
    }
    Ok(())
}

/// Idempotent schema migration adding nullable trash metadata columns and partial indexes.
pub(crate) fn migrate(conn: &Connection) -> Result<(), StoreError> {
    let complete = |table: &str| -> Result<bool, StoreError> {
        for (column, _) in TRASH_COLUMNS {
            if !table_has_column(conn, table, column)? {
                return Ok(false);
            }
        }
        Ok(has_index(conn, &format!("idx_{table}_trashed"))?)
    };
    if complete("threads")? && complete("artifacts")? {
        return Ok(());
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    add_trash_columns(&tx, "threads")?;
    add_trash_columns(&tx, "artifacts")?;
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_threads_trashed ON threads(purge_at) WHERE trashed_at IS NOT NULL;
         CREATE INDEX IF NOT EXISTS idx_artifacts_trashed ON artifacts(purge_at) WHERE trashed_at IS NOT NULL;",
    )?;
    tx.commit()?;
    Ok(())
}

fn state_from_columns(
    trashed_at: Option<i64>,
    purge_at: Option<i64>,
    trashed_by: Option<String>,
) -> TrashState {
    match trashed_at {
        Some(t) => TrashState::Trashed {
            trashed_at: t.max(0) as u64,
            purge_at: purge_at.unwrap_or(t).max(0) as u64,
            trashed_by: trashed_by.unwrap_or_default(),
        },
        None => TrashState::Active,
    }
}

impl Store {
    /// Soft-delete a thread into trash with a scheduled `purge_at = now + ttl_secs`.
    pub fn trash_thread(
        &mut self,
        thread_id: &str,
        actor: &str,
        now: u64,
        ttl_secs: u64,
    ) -> Result<TrashReceipt, StoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(Option<i64>, Option<i64>, Option<String>)> = tx
            .query_row(
                "SELECT trashed_at, purge_at, trashed_by FROM threads WHERE id = ?1",
                params![thread_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let (t_at, p_at, t_by) =
            row.ok_or_else(|| StoreError::ThreadNotFound(thread_id.to_string()))?;

        let current = state_from_columns(t_at, p_at, t_by);
        let next = transition_trash_state(
            &current,
            TrashCommand::Trash {
                actor: actor.to_string(),
                now,
                ttl_secs,
            },
        )?;
        let TrashState::Trashed {
            trashed_at,
            purge_at,
            trashed_by,
        } = next
        else {
            unreachable!("trash transition always yields Trashed");
        };
        let trashed_at = trashed_at.min(i64::MAX as u64);
        let purge_at = purge_at.min(i64::MAX as u64);
        let now_i64 = now.min(i64::MAX as u64) as i64;

        tx.execute(
            "UPDATE threads SET trashed_at = ?1, purge_at = ?2, trashed_by = ?3, updated_at = ?4 WHERE id = ?5",
            params![
                trashed_at as i64,
                purge_at as i64,
                trashed_by,
                now_i64,
                thread_id
            ],
        )?;
        tx.execute(
            "INSERT INTO audit(at, thread_id, via, actor, action, detail) VALUES(?1,?2,'human',?3,'trash_thread',?4)",
            params![now_i64, thread_id, actor, format!("purge_at={purge_at}")],
        )?;
        tx.commit()?;

        Ok(TrashReceipt {
            id: thread_id.to_string(),
            trashed_at,
            purge_at,
            trashed_by,
        })
    }

    /// Restore a trashed thread back to active visibility.
    pub fn restore_thread(
        &mut self,
        thread_id: &str,
        actor: &str,
        now: u64,
    ) -> Result<ThreadSummary, StoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(Option<i64>, Option<i64>, Option<String>)> = tx
            .query_row(
                "SELECT trashed_at, purge_at, trashed_by FROM threads WHERE id = ?1",
                params![thread_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let (t_at, p_at, t_by) =
            row.ok_or_else(|| StoreError::ThreadNotFound(thread_id.to_string()))?;

        let current = state_from_columns(t_at, p_at, t_by);
        let _ = transition_trash_state(&current, TrashCommand::Restore)?;

        let now_i64 = now.min(i64::MAX as u64) as i64;
        tx.execute(
            "UPDATE threads SET trashed_at = NULL, purge_at = NULL, trashed_by = NULL, updated_at = ?1 WHERE id = ?2",
            params![now_i64, thread_id],
        )?;
        tx.execute(
            "INSERT INTO audit(at, thread_id, via, actor, action, detail) VALUES(?1,?2,'human',?3,'restore_thread','restored')",
            params![now_i64, thread_id, actor],
        )?;
        tx.commit()?;

        self.get_thread(thread_id)
    }

    /// Permanently delete a thread (and its FTS entries + cascaded messages/answers).
    /// Requires the thread to already be in trash unless `force` is true.
    pub fn purge_thread(
        &mut self,
        thread_id: &str,
        force: bool,
        actor: &str,
        now: u64,
    ) -> Result<(), StoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(Option<i64>, Option<i64>, Option<String>)> = tx
            .query_row(
                "SELECT trashed_at, purge_at, trashed_by FROM threads WHERE id = ?1",
                params![thread_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let (t_at, p_at, t_by) =
            row.ok_or_else(|| StoreError::ThreadNotFound(thread_id.to_string()))?;

        let current = state_from_columns(t_at, p_at, t_by);
        let _ = transition_trash_state(&current, TrashCommand::Purge { force })?;

        let now_i64 = now.min(i64::MAX as u64) as i64;
        purge_thread_rows(&tx, thread_id)?;
        tx.execute(
            "INSERT INTO audit(at, thread_id, via, actor, action, detail) VALUES(?1,?2,'human',?3,'purge_thread',?4)",
            params![now_i64, thread_id, actor, format!("force={force}")],
        )?;
        tx.commit()?;
        if let Some(notify) = &self.on_purge {
            notify(crate::ReplayPurge::Thread(thread_id));
        }
        Ok(())
    }

    /// Soft-delete an artifact into trash with a scheduled `purge_at = now + ttl_secs`.
    pub fn trash_artifact(
        &mut self,
        artifact_id: &str,
        actor: &str,
        now: u64,
        ttl_secs: u64,
    ) -> Result<TrashReceipt, ArtifactStoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(Option<i64>, Option<i64>, Option<String>)> = tx
            .query_row(
                "SELECT trashed_at, purge_at, trashed_by FROM artifacts WHERE id = ?1",
                params![artifact_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let (t_at, p_at, t_by) =
            row.ok_or_else(|| ArtifactStoreError::NotFound(artifact_id.to_string()))?;

        let current = state_from_columns(t_at, p_at, t_by);
        let next = transition_trash_state(
            &current,
            TrashCommand::Trash {
                actor: actor.to_string(),
                now,
                ttl_secs,
            },
        )?;
        let TrashState::Trashed {
            trashed_at,
            purge_at,
            trashed_by,
        } = next
        else {
            unreachable!("trash transition always yields Trashed");
        };
        let trashed_at = trashed_at.min(i64::MAX as u64);
        let purge_at = purge_at.min(i64::MAX as u64);
        let now_i64 = now.min(i64::MAX as u64) as i64;

        tx.execute(
            "UPDATE artifacts SET trashed_at = ?1, purge_at = ?2, trashed_by = ?3, updated_at = ?4 WHERE id = ?5",
            params![
                trashed_at as i64,
                purge_at as i64,
                trashed_by,
                now_i64,
                artifact_id
            ],
        )?;
        crate::delivery::sync_after_form_visibility_change(&tx, artifact_id)?;
        tx.execute(
            "INSERT INTO audit(at, thread_id, via, actor, action, detail) VALUES(?1,NULL,'human',?2,'trash_artifact',?3)",
            params![
                now_i64,
                actor,
                format!("artifact_id={artifact_id} purge_at={purge_at}")
            ],
        )?;
        tx.commit()?;

        Ok(TrashReceipt {
            id: artifact_id.to_string(),
            trashed_at,
            purge_at,
            trashed_by,
        })
    }

    /// Restore a trashed artifact back to active visibility.
    pub fn restore_artifact(
        &mut self,
        artifact_id: &str,
        actor: &str,
        now: u64,
    ) -> Result<ArtifactRecord, ArtifactStoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(Option<i64>, Option<i64>, Option<String>)> = tx
            .query_row(
                "SELECT trashed_at, purge_at, trashed_by FROM artifacts WHERE id = ?1",
                params![artifact_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let (t_at, p_at, t_by) =
            row.ok_or_else(|| ArtifactStoreError::NotFound(artifact_id.to_string()))?;

        let current = state_from_columns(t_at, p_at, t_by);
        let _ = transition_trash_state(&current, TrashCommand::Restore)?;

        let now_i64 = now.min(i64::MAX as u64) as i64;
        tx.execute(
            "UPDATE artifacts SET trashed_at = NULL, purge_at = NULL, trashed_by = NULL, updated_at = ?1 WHERE id = ?2",
            params![now_i64, artifact_id],
        )?;
        crate::delivery::sync_after_form_visibility_change(&tx, artifact_id)?;
        tx.execute(
            "INSERT INTO audit(at, thread_id, via, actor, action, detail) VALUES(?1,NULL,'human',?2,'restore_artifact',?3)",
            params![now_i64, actor, format!("artifact_id={artifact_id}")],
        )?;
        tx.commit()?;

        Ok(self.get_artifact(artifact_id, None)?.artifact)
    }

    /// Permanently delete an artifact (and its FTS entries + cascaded revisions/comments/answers).
    pub fn purge_artifact(
        &mut self,
        artifact_id: &str,
        force: bool,
        actor: &str,
        now: u64,
    ) -> Result<(), ArtifactStoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(Option<i64>, Option<i64>, Option<String>)> = tx
            .query_row(
                "SELECT trashed_at, purge_at, trashed_by FROM artifacts WHERE id = ?1",
                params![artifact_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let (t_at, p_at, t_by) =
            row.ok_or_else(|| ArtifactStoreError::NotFound(artifact_id.to_string()))?;

        let current = state_from_columns(t_at, p_at, t_by);
        let _ = transition_trash_state(&current, TrashCommand::Purge { force })?;

        delete_artifact_fts(&tx, artifact_id)?;
        let form_thread: Option<String> = tx.query_row(
            "DELETE FROM artifacts WHERE id = ?1 RETURNING CASE WHEN kind = 'form' THEN thread_id END",
            params![artifact_id], |r| r.get(0),
        )?;
        if let Some(tid) = form_thread {
            crate::delivery::sync_live_row(&tx, &tid)?;
        }
        let now_i64 = now.min(i64::MAX as u64) as i64;
        tx.execute(
            "INSERT INTO audit(at, thread_id, via, actor, action, detail) VALUES(?1,NULL,'human',?2,'purge_artifact',?3)",
            params![
                now_i64,
                actor,
                format!("artifact_id={artifact_id} force={force}")
            ],
        )?;
        tx.commit()?;
        if let Some(notify) = &self.on_purge {
            notify(crate::ReplayPurge::Artifact(artifact_id));
        }
        Ok(())
    }

    /// List all currently trashed threads and artifacts ordered by most recently trashed.
    pub fn list_trash(&self) -> Result<TrashListing, StoreError> {
        let mut threads = Vec::new();
        {
            let mut stmt = self.conn.prepare(
                "SELECT t.id, t.slug, t.title, t.phase, t.state_json,
                        (SELECT a.id FROM artifacts a WHERE a.thread_id = t.id ORDER BY a.updated_at DESC, a.id DESC LIMIT 1),
                        t.created_at, t.updated_at, t.trashed_at, t.purge_at, t.trashed_by
                 FROM threads t
                 WHERE t.trashed_at IS NOT NULL
                 ORDER BY t.trashed_at DESC, t.id DESC",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, Option<String>>(5)?,
                        r.get::<_, i64>(6)? as u64,
                        r.get::<_, i64>(7)? as u64,
                        r.get::<_, i64>(8)? as u64,
                        r.get::<_, Option<i64>>(9)?.unwrap_or(0).max(0) as u64,
                        r.get::<_, Option<String>>(10)?.unwrap_or_default(),
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            for (
                id,
                slug,
                title,
                phase,
                raw_state,
                artifact_id,
                created_at,
                updated_at,
                trashed_at,
                purge_at,
                trashed_by,
            ) in rows
            {
                threads.push(TrashedThread {
                    id,
                    slug,
                    title,
                    phase,
                    record: serde_json::from_str(&raw_state)?,
                    artifact_id,
                    created_at,
                    updated_at,
                    trashed_at,
                    purge_at,
                    trashed_by,
                });
            }
        }

        let mut artifacts = Vec::new();
        {
            let mut stmt = self.conn.prepare(&format!(
                "SELECT id, slug, title, {}, private, current_rev, server_rev, thread_id,
                        author, via, created_at, updated_at, trashed_at, purge_at, trashed_by
                 FROM artifacts
                 WHERE trashed_at IS NOT NULL
                 ORDER BY trashed_at DESC, id DESC",
                crate::artifacts::effective_kind_sql("artifacts")
            ))?;
            let rows = stmt
                .query_map([], |r| {
                    let kind_raw: String = r.get(3)?;
                    let kind = ArtifactKind::parse(&kind_raw)
                        .map_err(|_| rusqlite::Error::InvalidQuery)?;
                    Ok(TrashedArtifact {
                        id: r.get(0)?,
                        slug: r.get(1)?,
                        title: r.get(2)?,
                        kind,
                        private: r.get::<_, i64>(4)? != 0,
                        current_rev: r.get::<_, i64>(5)? as u64,
                        server_rev: r.get::<_, i64>(6)? as u64,
                        thread_id: r.get(7)?,
                        author: r.get(8)?,
                        via: r.get(9)?,
                        created_at: r.get::<_, i64>(10)? as u64,
                        updated_at: r.get::<_, i64>(11)? as u64,
                        trashed_at: r.get::<_, i64>(12)? as u64,
                        purge_at: r.get::<_, Option<i64>>(13)?.unwrap_or(0).max(0) as u64,
                        trashed_by: r.get::<_, Option<String>>(14)?.unwrap_or_default(),
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            artifacts.extend(rows);
        }

        Ok(TrashListing { threads, artifacts })
    }

    /// Permanently purge all trashed threads and artifacts whose `purge_at <= now`.
    pub fn sweep_expired_trash(&mut self, now: u64) -> Result<TrashSweepReport, StoreError> {
        let now_i64 = now.min(i64::MAX as u64) as i64;
        // Fast read-only gate using the partial trash indexes: avoid a 1s `BEGIN IMMEDIATE`
        // write lock when no trashed threads or artifacts are due for permanent purge.
        let has_expired: bool = self.conn.query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM threads
                 WHERE trashed_at IS NOT NULL AND purge_at IS NOT NULL AND purge_at <= ?1
             ) OR EXISTS(
                 SELECT 1 FROM artifacts
                 WHERE trashed_at IS NOT NULL AND purge_at IS NOT NULL AND purge_at <= ?1
             )",
            params![now_i64],
            |r| r.get(0),
        )?;
        if !has_expired {
            return Ok(TrashSweepReport::default());
        }

        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;

        let expired_threads: Vec<(String, i64, i64, Option<String>)> = {
            let mut stmt = tx.prepare(
                "SELECT id, trashed_at, purge_at, trashed_by
                 FROM threads
                 WHERE trashed_at IS NOT NULL AND purge_at IS NOT NULL AND purge_at <= ?1",
            )?;
            stmt.query_map(params![now_i64], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })?
            .collect::<Result<Vec<_>, _>>()?
        };

        let mut purged_threads = Vec::new();
        for (id, t_at, p_at, t_by) in expired_threads {
            let st = state_from_columns(Some(t_at), Some(p_at), t_by);
            if transition_trash_state(&st, TrashCommand::SweepExpired { now }).is_ok() {
                purge_thread_rows(&tx, &id)?;
                purged_threads.push(id);
            }
        }

        let expired_artifacts: Vec<(String, i64, i64, Option<String>)> = {
            let mut stmt = tx.prepare(
                "SELECT id, trashed_at, purge_at, trashed_by
                 FROM artifacts
                 WHERE trashed_at IS NOT NULL AND purge_at IS NOT NULL AND purge_at <= ?1",
            )?;
            stmt.query_map(params![now_i64], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })?
            .collect::<Result<Vec<_>, _>>()?
        };

        let mut purged_artifacts = Vec::new();
        for (id, t_at, p_at, t_by) in expired_artifacts {
            let st = state_from_columns(Some(t_at), Some(p_at), t_by);
            if transition_trash_state(&st, TrashCommand::SweepExpired { now }).is_ok() {
                delete_artifact_fts(&tx, &id)?;
                tx.execute("DELETE FROM artifacts WHERE id = ?1", params![id])?;
                purged_artifacts.push(id);
            }
        }

        tx.commit()?;
        if let Some(notify) = &self.on_purge {
            for id in &purged_threads {
                notify(crate::ReplayPurge::Thread(id));
            }
            for id in &purged_artifacts {
                notify(crate::ReplayPurge::Artifact(id));
            }
        }
        Ok(TrashSweepReport {
            purged_threads,
            purged_artifacts,
        })
    }
}

fn delete_artifact_fts(tx: &rusqlite::Transaction<'_>, artifact_id: &str) -> rusqlite::Result<()> {
    tx.execute(
        "DELETE FROM fts_artifacts WHERE rowid IN (
             SELECT fts_rowid FROM fts_artifact_revs WHERE artifact_id = ?1
         )",
        params![artifact_id],
    )?;
    Ok(())
}

// Artifacts outlive the thread. A stale link would suppress their next journal event.
fn purge_thread_rows(tx: &rusqlite::Transaction<'_>, id: &str) -> rusqlite::Result<()> {
    tx.execute("UPDATE artifacts SET thread_id = NULL WHERE thread_id = ?1", params![id])?;
    tx.execute("DELETE FROM approval_scopes WHERE thread_id = ?1", params![id])?;
    tx.execute(
        "DELETE FROM fts_search WHERE rowid IN (
             SELECT sp.hit FROM search_posts sp
             JOIN messages m ON m.id = sp.message_id
             WHERE m.thread_id = ?1
             UNION ALL
             SELECT st.hit FROM search_threads st
             WHERE st.thread_id = ?1
         )",
        params![id],
    )?;
    tx.execute("DELETE FROM threads WHERE id = ?1", params![id])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::artifacts::PublishArtifactInput;
    use postbox_artifacts::scanner::PublishPolicy;
    use postbox_core::{Config, Principal};

    #[test]
    fn trash_migrate_wraps_columns_and_indexes_in_begin_immediate() {
        use crate::tests::{assert_in_immediate, trace_migration};
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE threads(id); CREATE TABLE artifacts(id);").unwrap();
        let sql = trace_migration(&conn, || migrate(&conn).unwrap());
        for table in ["THREADS", "ARTIFACTS"] {
            for column in ["TRASHED_AT", "PURGE_AT", "TRASHED_BY"] {
                assert_in_immediate(&sql, &format!("ALTER TABLE {table} ADD COLUMN {column}"));
            }
            assert_in_immediate(&sql, &format!("CREATE INDEX IF NOT EXISTS IDX_{table}_TRASHED"));
        }
        assert_eq!(sql.iter().filter(|s| *s == "BEGIN IMMEDIATE").count(), 1);
        conn.execute_batch("DROP INDEX idx_threads_trashed").unwrap();
        let sql = trace_migration(&conn, || migrate(&conn).unwrap());
        assert_in_immediate(&sql, "CREATE INDEX IF NOT EXISTS IDX_THREADS_TRASHED");
        let sql = trace_migration(&conn, || migrate(&conn).unwrap());
        assert!(!sql.iter().any(|s| s.starts_with("BEGIN")));

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.db");
        let store = Store::open(&path, Config::default()).unwrap();
        store.conn.execute_batch(
            "ALTER TABLE threads DROP COLUMN trashed_by;
             ALTER TABLE artifacts DROP COLUMN trashed_by;
             DROP INDEX idx_artifacts_trashed;",
        ).unwrap();
        drop(store);
        let start = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    start.wait();
                    let store = Store::open(&path, Config::default()).unwrap();
                    for table in ["threads", "artifacts"] {
                        assert!(table_has_column(&store.conn, table, "trashed_by").unwrap());
                    }
                });
            }
        });
    }

    #[test]
    fn trash_state_machine_enforces_all_transitions() {
        let trashed = transition_trash_state(
            &TrashState::Active,
            TrashCommand::Trash {
                actor: "owner".into(),
                now: 100,
                ttl_secs: DEFAULT_TRASH_TTL_SECS,
            },
        )
        .unwrap();
        assert_eq!(
            trashed,
            TrashState::Trashed {
                trashed_at: 100,
                purge_at: 100 + DEFAULT_TRASH_TTL_SECS,
                trashed_by: "owner".into(),
            }
        );

        assert_eq!(
            transition_trash_state(
                &trashed,
                TrashCommand::Trash {
                    actor: "owner".into(),
                    now: 105,
                    ttl_secs: 60,
                }
            ),
            Err(TrashTransitionError::AlreadyTrashed)
        );
        assert_eq!(
            transition_trash_state(&TrashState::Active, TrashCommand::Restore),
            Err(TrashTransitionError::NotTrashed)
        );
        assert_eq!(
            transition_trash_state(&TrashState::Active, TrashCommand::Purge { force: false }),
            Err(TrashTransitionError::MustBeTrashedOrForce)
        );
        assert_eq!(
            transition_trash_state(&TrashState::Active, TrashCommand::Purge { force: true }),
            Ok(TrashState::Purged)
        );
        assert_eq!(
            transition_trash_state(&trashed, TrashCommand::SweepExpired { now: 100 + DEFAULT_TRASH_TTL_SECS - 1 }),
            Err(TrashTransitionError::NotExpired)
        );
        assert_eq!(
            transition_trash_state(&trashed, TrashCommand::SweepExpired { now: 100 + DEFAULT_TRASH_TTL_SECS }),
            Ok(TrashState::Purged)
        );
        assert_eq!(
            transition_trash_state(&trashed, TrashCommand::Restore),
            Ok(TrashState::Active)
        );
        assert_eq!(
            transition_trash_state(&TrashState::Purged, TrashCommand::Restore),
            Err(TrashTransitionError::AlreadyPurged)
        );
    }

    #[test]
    fn store_trash_restore_purge_search_exclusion_and_expiry_sweep() {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let human = Principal::Human { id: "owner".into() };

        // Create two threads and two artifacts.
        let t1 = store
            .create_thread("alpha", "Alpha needle thread", Store::target_any(), [], 100)
            .unwrap();
        let t2 = store
            .create_thread("beta", "Beta needle thread", Store::target_any(), [], 101)
            .unwrap();
        store
            .append_message(&t1.id, &human, "note", "uniquealpha keyword", 102)
            .unwrap();

        let a1 = store
            .publish_artifact(
                PublishArtifactInput {
                    artifact_id: None,
                    slug: "doc-one".into(),
                    title: "Doc One".into(),
                    kind: ArtifactKind::Markdown,
                    body: Some("uniqueartone body".into()),
                    payload: None,
                    thread_id: Some(t1.id.clone()),
                    create_thread: false,
                    thread_slug: None,
                    initial_phase: Default::default(),
                    policy: PublishPolicy::default(),
                    custom_infra_patterns: vec![],
                },
                &human,
                103,
            )
            .unwrap();
        let a2 = store
            .publish_artifact(
                PublishArtifactInput {
                    artifact_id: None,
                    slug: "doc-two".into(),
                    title: "Doc Two".into(),
                    kind: ArtifactKind::Markdown,
                    body: Some("uniquearttwo body".into()),
                    payload: None,
                    thread_id: Some(t1.id.clone()),
                    create_thread: false,
                    thread_slug: None,
                    initial_phase: Default::default(),
                    policy: PublishPolicy::default(),
                    custom_infra_patterns: vec![],
                },
                &human,
                104,
            )
            .unwrap();

        // Trash t1 and a1.
        let tr = store.trash_thread(&t1.id, "owner", 200, 100).unwrap();
        assert_eq!(tr.trashed_at, 200);
        assert_eq!(tr.purge_at, 300);

        let ar = store.trash_artifact(&a1.artifact.id, "owner", 200, 100).unwrap();
        assert_eq!(ar.trashed_at, 200);
        assert_eq!(ar.purge_at, 300);

        // Active queries MUST exclude trashed rows.
        let active_threads = store.list_threads(None).unwrap();
        assert_eq!(active_threads.len(), 1);
        assert_eq!(active_threads[0].id, t2.id);

        assert!(store.search("uniquealpha", 10).unwrap().is_empty());
        assert_eq!(store.search("needle", 10).unwrap().len(), 1);

        let active_artifacts = store.list_artifacts(None, true, 50).unwrap();
        assert_eq!(active_artifacts.len(), 1);
        assert_eq!(active_artifacts[0].id, a2.artifact.id);
        assert!(store
            .search_artifacts("uniqueartone", true, 10)
            .unwrap()
            .is_empty());

        // Trash listing contains both with full metadata.
        let trash = store.list_trash().unwrap();
        assert_eq!(trash.threads.len(), 1);
        assert_eq!(trash.threads[0].id, t1.id);
        assert_eq!(trash.threads[0].trashed_by, "owner");
        assert_eq!(trash.artifacts.len(), 1);
        assert_eq!(trash.artifacts[0].id, a1.artifact.id);

        // Restore t1 and a1 -> visible and searchable again.
        store.restore_thread(&t1.id, "owner", 210).unwrap();
        store.restore_artifact(&a1.artifact.id, "owner", 210).unwrap();
        assert_eq!(store.list_threads(None).unwrap().len(), 2);
        assert_eq!(store.search("uniquealpha", 10).unwrap().len(), 1);
        assert_eq!(store.list_artifacts(None, true, 50).unwrap().len(), 2);
        assert_eq!(
            store.search_artifacts("uniqueartone", true, 10).unwrap().len(),
            1
        );

        // Active thread cannot be purged without force.
        assert!(matches!(
            store.purge_thread(&t1.id, false, "owner", 220),
            Err(StoreError::Trash(TrashTransitionError::MustBeTrashedOrForce))
        ));

        // Trash t1 and a1 again with purge_at=350, verify sweep before/at 350.
        store.trash_thread(&t1.id, "owner", 250, 100).unwrap();
        store.trash_artifact(&a1.artifact.id, "owner", 250, 100).unwrap();
        let early = store.sweep_expired_trash(349).unwrap();
        assert!(early.purged_threads.is_empty());
        assert!(early.purged_artifacts.is_empty());
        assert_eq!(store.get_artifact(&a2.artifact.id, None).unwrap().artifact.thread_id.as_ref(), Some(&t1.id));

        let due = store.sweep_expired_trash(350).unwrap();
        assert_eq!(due.purged_threads, vec![t1.id.clone()]);
        assert!(store.get_artifact(&a2.artifact.id, None).unwrap().artifact.thread_id.is_none());
        assert_eq!(due.purged_artifacts, vec![a1.artifact.id.clone()]);
        assert!(store.list_trash().unwrap().threads.is_empty());
        assert!(store.list_trash().unwrap().artifacts.is_empty());
        assert!(matches!(
            store.restore_thread(&t1.id, "owner", 351),
            Err(StoreError::ThreadNotFound(_))
        ));

        // Force-purge active t2 works directly.
        store.purge_thread(&t2.id, true, "owner", 360).unwrap();
        assert!(store.list_threads(None).unwrap().is_empty());
    }

    #[test]
    fn trash_migration_is_idempotent_on_legacy_database() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("legacy.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE threads (
                    id TEXT PRIMARY KEY,
                    slug TEXT NOT NULL,
                    title TEXT NOT NULL,
                    state_json TEXT NOT NULL,
                    phase TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE TABLE artifacts (
                    id TEXT PRIMARY KEY,
                    slug TEXT NOT NULL,
                    title TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    private INTEGER NOT NULL DEFAULT 0,
                    current_rev INTEGER NOT NULL DEFAULT 1,
                    server_rev INTEGER NOT NULL DEFAULT 0,
                    thread_id TEXT,
                    author TEXT NOT NULL,
                    via TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );",
            )
            .unwrap();
        }
        // First open adds trash columns; second open is a no-op.
        let store1 = Store::open(&db_path, Config::default()).unwrap();
        assert_eq!(store1.list_trash().unwrap().threads.len(), 0);
        drop(store1);

        let store2 = Store::open(&db_path, Config::default()).unwrap();
        assert_eq!(store2.list_trash().unwrap().artifacts.len(), 0);
    }
}
