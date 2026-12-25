use std::collections::HashMap;

use postbox_artifacts::diff::{transition_hunk_review, DiffDocument, HunkReviewState};
use postbox_artifacts::form::require_human_principal;
use postbox_artifacts::gallery::{
    transition_gallery_decision, GalleryAction, GalleryDecision, GalleryPayload,
};
use postbox_artifacts::ArtifactKind;
use postbox_core::Principal;
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};

use crate::Store;

use super::types::{
    ArtifactStoreError, ReviewHunkInput, StoredGalleryDecision, StoredHunkReview,
};

fn load_latest_payload_for_kind(
    tx: &Transaction<'_>,
    artifact_id: &str,
    expected_kind: ArtifactKind,
) -> Result<(u64, String), ArtifactStoreError> {
    let row: Option<(String, i64)> = tx
        .query_row(
            "SELECT kind, current_rev FROM artifacts WHERE id = ?1 AND trashed_at IS NULL",
            params![artifact_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let (kind, rev) = row.ok_or_else(|| ArtifactStoreError::NotFound(artifact_id.to_string()))?;
    if kind != expected_kind.as_str() {
        return Err(ArtifactStoreError::WrongKind(
            artifact_id.to_string(),
            expected_kind.as_str(),
            kind,
        ));
    }
    let payload_raw: String = tx.query_row(
        "SELECT payload_json FROM artifact_revisions WHERE artifact_id = ?1 AND rev = ?2",
        params![artifact_id, rev],
        |r| r.get(0),
    )?;
    Ok((rev as u64, payload_raw))
}

impl Store {
    /// Record a human-only diff hunk review (`accept | reject | reset`) bound to `current_rev`.
    pub fn review_diff_hunk(
        &mut self,
        input: ReviewHunkInput<'_>,
        principal: &Principal,
        now: u64,
    ) -> Result<StoredHunkReview, ArtifactStoreError> {
        let ReviewHunkInput {
            artifact_id,
            hunk_id,
            action,
            note,
            expected_artifact_rev,
        } = input;
        let human = require_human_principal(principal)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;

        let (current_rev, payload_raw) =
            load_latest_payload_for_kind(&tx, artifact_id, ArtifactKind::Diff)?;
        if let Some(expected) = expected_artifact_rev
            && expected != current_rev
        {
            return Err(ArtifactStoreError::ArtifactRevConflict {
                expected,
                actual: current_rev,
            });
        }
        let doc: DiffDocument = serde_json::from_str(&payload_raw)?;
        if !doc.contains_hunk(hunk_id) {
            return Err(ArtifactStoreError::TargetNotFound(
                hunk_id.to_string(),
                artifact_id.to_string(),
            ));
        }

        let cur_raw: Option<String> = tx
            .query_row(
                "SELECT state FROM artifact_hunk_reviews WHERE artifact_id = ?1 AND artifact_rev = ?2 AND hunk_id = ?3",
                params![artifact_id, current_rev as i64, hunk_id],
                |r| r.get(0),
            )
            .optional()?;
        let current_state = match cur_raw {
            Some(ref s) => HunkReviewState::parse(s)?,
            None => HunkReviewState::Pending,
        };
        let next_state = transition_hunk_review(current_state, action, principal)?;

        tx.execute(
            "INSERT INTO artifact_hunk_reviews(artifact_id, artifact_rev, hunk_id, state, note, via, principal_id, updated_at)
             VALUES(?1,?2,?3,?4,?5,'human',?6,?7)
             ON CONFLICT(artifact_id, artifact_rev, hunk_id) DO UPDATE SET
               state = excluded.state,
               note = excluded.note,
               principal_id = excluded.principal_id,
               updated_at = excluded.updated_at",
            params![
                artifact_id,
                current_rev as i64,
                hunk_id,
                next_state.as_str(),
                note,
                human.principal_id,
                now as i64
            ],
        )?;
        tx.commit()?;

        Ok(StoredHunkReview {
            artifact_id: artifact_id.to_string(),
            artifact_rev: current_rev,
            hunk_id: hunk_id.to_string(),
            state: next_state,
            note,
            via: human.via,
            principal_id: human.principal_id,
            updated_at: now,
        })
    }

    pub fn list_hunk_reviews(
        &self,
        artifact_id: &str,
        artifact_rev: u64,
    ) -> Result<HashMap<String, StoredHunkReview>, ArtifactStoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT artifact_id, artifact_rev, hunk_id, state, note, via, principal_id, updated_at
             FROM artifact_hunk_reviews WHERE artifact_id = ?1 AND artifact_rev = ?2",
        )?;
        let mut map = HashMap::new();
        let rows = stmt.query_map(params![artifact_id, artifact_rev as i64], |r| {
            let state_raw: String = r.get(3)?;
            let state =
                HunkReviewState::parse(&state_raw).map_err(|_| rusqlite::Error::InvalidQuery)?;
            Ok(StoredHunkReview {
                artifact_id: r.get(0)?,
                artifact_rev: r.get::<_, i64>(1)? as u64,
                hunk_id: r.get(2)?,
                state,
                note: r.get(4)?,
                via: r.get(5)?,
                principal_id: r.get(6)?,
                updated_at: r.get::<_, i64>(7)? as u64,
            })
        })?;
        for row in rows {
            let item = row?;
            map.insert(item.hunk_id.clone(), item);
        }
        Ok(map)
    }

    /// Record a human-only gallery item decision (`pick | remove | reset`) bound to `current_rev`.
    pub fn decide_gallery_item(
        &mut self,
        artifact_id: &str,
        item_id: &str,
        action: GalleryAction,
        expected_artifact_rev: Option<u64>,
        principal: &Principal,
        now: u64,
    ) -> Result<StoredGalleryDecision, ArtifactStoreError> {
        let human = require_human_principal(principal)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;

        let (current_rev, payload_raw) =
            load_latest_payload_for_kind(&tx, artifact_id, ArtifactKind::Gallery)?;
        if let Some(expected) = expected_artifact_rev
            && expected != current_rev
        {
            return Err(ArtifactStoreError::ArtifactRevConflict {
                expected,
                actual: current_rev,
            });
        }
        let gallery: GalleryPayload = serde_json::from_str(&payload_raw)?;
        if !gallery.contains_item(item_id) {
            return Err(ArtifactStoreError::TargetNotFound(
                item_id.to_string(),
                artifact_id.to_string(),
            ));
        }

        let cur_raw: Option<String> = tx
            .query_row(
                "SELECT decision FROM artifact_gallery_decisions WHERE artifact_id = ?1 AND artifact_rev = ?2 AND item_id = ?3",
                params![artifact_id, current_rev as i64, item_id],
                |r| r.get(0),
            )
            .optional()?;
        let current_decision = match cur_raw {
            Some(ref s) => GalleryDecision::parse(s)?,
            None => GalleryDecision::Unreviewed,
        };
        let next_decision = transition_gallery_decision(current_decision, action, principal)?;

        tx.execute(
            "INSERT INTO artifact_gallery_decisions(artifact_id, artifact_rev, item_id, decision, via, principal_id, updated_at)
             VALUES(?1,?2,?3,?4,'human',?5,?6)
             ON CONFLICT(artifact_id, artifact_rev, item_id) DO UPDATE SET
               decision = excluded.decision,
               principal_id = excluded.principal_id,
               updated_at = excluded.updated_at",
            params![
                artifact_id,
                current_rev as i64,
                item_id,
                next_decision.as_str(),
                human.principal_id,
                now as i64
            ],
        )?;
        tx.commit()?;

        Ok(StoredGalleryDecision {
            artifact_id: artifact_id.to_string(),
            artifact_rev: current_rev,
            item_id: item_id.to_string(),
            decision: next_decision,
            via: human.via,
            principal_id: human.principal_id,
            updated_at: now,
        })
    }

    pub fn list_gallery_decisions(
        &self,
        artifact_id: &str,
        artifact_rev: u64,
    ) -> Result<HashMap<String, StoredGalleryDecision>, ArtifactStoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT artifact_id, artifact_rev, item_id, decision, via, principal_id, updated_at
             FROM artifact_gallery_decisions WHERE artifact_id = ?1 AND artifact_rev = ?2",
        )?;
        let mut map = HashMap::new();
        let rows = stmt.query_map(params![artifact_id, artifact_rev as i64], |r| {
            let dec_raw: String = r.get(3)?;
            let decision =
                GalleryDecision::parse(&dec_raw).map_err(|_| rusqlite::Error::InvalidQuery)?;
            Ok(StoredGalleryDecision {
                artifact_id: r.get(0)?,
                artifact_rev: r.get::<_, i64>(1)? as u64,
                item_id: r.get(2)?,
                decision,
                via: r.get(4)?,
                principal_id: r.get(5)?,
                updated_at: r.get::<_, i64>(6)? as u64,
            })
        })?;
        for row in rows {
            let item = row?;
            map.insert(item.item_id.clone(), item);
        }
        Ok(map)
    }
}
