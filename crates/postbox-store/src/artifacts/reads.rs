use std::collections::HashMap;

use postbox_artifacts::form::require_human_principal;
use postbox_core::Principal;
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::Serialize;

use super::ArtifactStoreError;
use crate::{Store, StoreError, ThreadSummary};

#[derive(Debug, Serialize)]
pub struct ArtifactReadReceipt {
    pub artifact_id: String,
    pub artifact_rev: u64,
    pub via: String,
    pub principal_id: String,
}

impl Store {
    /// Personalize both list and single-thread summaries without loading report content.
    pub fn load_human_state(
        &self,
        viewer: &str,
        rows: &mut [ThreadSummary],
    ) -> Result<(), StoreError> {
        self.load_follows(viewer, rows)?;
        let mut stmt = self.conn.prepare_cached(
            "SELECT artifact_id, MAX(artifact_rev) FROM artifact_reads
             WHERE principal_id IN ('', ?1) GROUP BY artifact_id",
        )?;
        let markers = stmt
            .query_map([viewer], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?)))?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?;
        for row in rows {
            if let (Some(id), Some(rev)) = (&row.artifact_id, row.artifact_rev)
                && row.artifact_kind.as_deref() != Some("form")
            {
                row.artifact_unread = Some(markers.get(id).is_none_or(|seen| *seen < rev));
            }
        }
        Ok(())
    }

    /// Look up one standalone report without changing its read marker.
    pub fn artifact_unread_for(
        &self,
        viewer: &str,
        artifact_id: &str,
        rev: u64,
    ) -> Result<bool, ArtifactStoreError> {
        Ok(self.conn.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM artifact_reads
             WHERE principal_id IN ('', ?1) AND artifact_id = ?2 AND artifact_rev >= ?3)",
            params![viewer, artifact_id, rev],
            |r| r.get(0),
        )?)
    }

    /// Return a receipt and, only for a new read, the linked thread to refresh.
    /// Never advance a post cursor or approve a request when opening a report.
    pub fn mark_artifact_read(
        &mut self,
        artifact_id: &str,
        expected: u64,
        principal: &Principal,
    ) -> Result<(ArtifactReadReceipt, Option<String>), ArtifactStoreError> {
        let human = require_human_principal(principal)?;
        if human.principal_id.trim().is_empty() {
            return Err(ArtifactStoreError::Unauthorized);
        }
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (actual, thread_id) = tx
            .query_row(
                "SELECT current_rev, thread_id FROM artifacts
                 WHERE id = ?1 AND kind != 'form' AND trashed_at IS NULL",
                [artifact_id],
                |r| Ok((r.get::<_, u64>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .optional()?
            .ok_or_else(|| ArtifactStoreError::NotFound(artifact_id.into()))?;
        if actual != expected {
            return Err(ArtifactStoreError::ArtifactRevConflict { expected, actual });
        }
        let changed = tx.execute(
            "INSERT INTO artifact_reads(principal_id, artifact_id, artifact_rev) VALUES (?1, ?2, ?3)
             ON CONFLICT(principal_id, artifact_id) DO UPDATE SET artifact_rev = excluded.artifact_rev
             WHERE artifact_reads.artifact_rev < excluded.artifact_rev",
            params![human.principal_id, artifact_id, actual],
        )?;
        tx.commit()?;
        let receipt = ArtifactReadReceipt {
            artifact_id: artifact_id.into(),
            artifact_rev: actual,
            via: human.via,
            principal_id: human.principal_id,
        };
        Ok((receipt, thread_id.filter(|_| changed != 0)))
    }
}
