use postbox_artifacts::scanner::{FindingTier, PublishPolicy, PublishScanner, ScanDecision};
use postbox_artifacts::{AnchorKind, ArtifactError};
use postbox_core::Principal;
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use uuid::Uuid;

use crate::Store;

use super::types::{principal_identity, AddCommentInput, ArtifactStoreError, StoredComment};

const MAX_ANCHOR_TARGET_BYTES: usize = 512;

impl Store {
    /// Add an anchored inline comment and index it into FTS5.
    pub fn add_artifact_comment(
        &mut self,
        input: AddCommentInput<'_>,
        principal: &Principal,
        now: u64,
    ) -> Result<StoredComment, ArtifactStoreError> {
        let AddCommentInput {
            artifact_id,
            anchor_kind,
            anchor_target,
            body,
            allow_infra,
        } = input;
        let (author, via) = principal_identity(principal)?;
        if anchor_target.trim().is_empty() || body.trim().is_empty() {
            return Err(ArtifactError::Validation(
                "anchor_target and comment body must be non-empty".into(),
            )
            .into());
        }
        if anchor_target.len() > MAX_ANCHOR_TARGET_BYTES
            || anchor_target.chars().any(|c| c.is_control())
        {
            return Err(ArtifactError::Validation(format!(
                "anchor_target must be at most {MAX_ANCHOR_TARGET_BYTES} bytes with no control characters"
            ))
            .into());
        }

        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(String, i64, i64)> = tx
            .query_row(
                "SELECT title, current_rev, private FROM artifacts WHERE id = ?1 AND trashed_at IS NULL",
                params![artifact_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let (title, current_rev, private_int) =
            row.ok_or_else(|| ArtifactStoreError::NotFound(artifact_id.to_string()))?;

        let scanner = PublishScanner::new(&[])?;
        let policy = PublishPolicy {
            private: private_int != 0,
            allow_infra,
        };
        let scan_text = format!("{anchor_target}\n{body}");
        if let ScanDecision::Refuse { findings } = scanner.evaluate(&scan_text, policy) {
            let secret_blocked = findings.iter().any(|f| f.tier == FindingTier::Secret);
            return Err(ArtifactStoreError::ScanRefused {
                secret_blocked,
                findings,
            });
        }

        let id = Uuid::now_v7().to_string();
        tx.execute(
            "INSERT INTO artifact_comments(id, artifact_id, artifact_rev, anchor_kind, anchor_target, body, author, via, created_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![
                id,
                artifact_id,
                current_rev,
                anchor_kind.as_str(),
                anchor_target,
                body,
                author,
                via,
                now as i64
            ],
        )?;
        tx.execute(
            "INSERT INTO fts_artifacts(artifact_id, source_kind, title, body) VALUES(?1, 'comment', ?2, ?3)",
            params![artifact_id, title, body],
        )?;
        let fts_rowid = tx.last_insert_rowid();
        tx.execute(
            "INSERT INTO fts_artifact_revs(fts_rowid, artifact_id, artifact_rev) VALUES(?1, ?2, ?3)",
            params![fts_rowid, artifact_id, current_rev],
        )?;
        tx.commit()?;

        Ok(StoredComment {
            id,
            artifact_id: artifact_id.to_string(),
            artifact_rev: current_rev as u64,
            anchor_kind,
            anchor_target: anchor_target.to_string(),
            body: body.to_string(),
            author: author.to_string(),
            via: via.to_string(),
            created_at: now,
        })
    }

    pub fn list_artifact_comments(
        &self,
        artifact_id: &str,
        anchor_kind: Option<AnchorKind>,
        anchor_target: Option<&str>,
        include_private: bool,
    ) -> Result<Vec<StoredComment>, ArtifactStoreError> {
        let art = self.get_artifact(artifact_id, None)?.artifact;
        if !include_private && art.private {
            return Ok(Vec::new());
        }
        let sql = if include_private {
            "SELECT c.id, c.artifact_id, c.artifact_rev, c.anchor_kind, c.anchor_target, c.body, c.author, c.via, c.created_at
             FROM artifact_comments c WHERE c.artifact_id = ?1 ORDER BY c.created_at ASC"
        } else {
            "SELECT c.id, c.artifact_id, c.artifact_rev, c.anchor_kind, c.anchor_target, c.body, c.author, c.via, c.created_at
             FROM artifact_comments c
             JOIN artifact_revisions r ON r.artifact_id = c.artifact_id AND r.rev = c.artifact_rev
             WHERE c.artifact_id = ?1 AND r.private = 0 ORDER BY c.created_at ASC"
        };
        let mut stmt = self.conn.prepare_cached(sql)?;
        let all = stmt
            .query_map(params![artifact_id], |r| {
                let kind_raw: String = r.get(3)?;
                let kind =
                    AnchorKind::parse(&kind_raw).map_err(|_| rusqlite::Error::InvalidQuery)?;
                Ok(StoredComment {
                    id: r.get(0)?,
                    artifact_id: r.get(1)?,
                    artifact_rev: r.get::<_, i64>(2)? as u64,
                    anchor_kind: kind,
                    anchor_target: r.get(4)?,
                    body: r.get(5)?,
                    author: r.get(6)?,
                    via: r.get(7)?,
                    created_at: r.get::<_, i64>(8)? as u64,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(all
            .into_iter()
            .filter(|c| anchor_kind.is_none_or(|k| c.anchor_kind == k))
            .filter(|c| anchor_target.is_none_or(|t| c.anchor_target == t))
            .collect())
    }
}
