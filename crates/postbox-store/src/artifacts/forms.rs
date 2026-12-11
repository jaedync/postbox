use std::collections::BTreeMap;

use postbox_artifacts::form::{check_server_rev, require_human_principal, FormSchema};
use postbox_artifacts::ArtifactKind;
use postbox_core::Principal;
use rusqlite::{params, OptionalExtension, TransactionBehavior};

use crate::Store;

use super::types::{ArtifactStoreError, FormAnswersEnvelope, StoredFormAnswer};

impl Store {
    /// Submit human-only form answers with optimistic `server_rev` concurrency
    /// and optional `expected_artifact_rev` binding.
    pub fn submit_form_answer(
        &mut self,
        artifact_id: &str,
        expected_rev: u64,
        expected_artifact_rev: Option<u64>,
        answers: BTreeMap<String, serde_json::Value>,
        principal: &Principal,
        now: u64,
    ) -> Result<StoredFormAnswer, ArtifactStoreError> {
        let human = require_human_principal(principal)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;

        let row: Option<(String, i64, i64, Option<String>)> = tx
            .query_row(
                "SELECT kind, current_rev, server_rev, thread_id FROM artifacts WHERE id = ?1",
                params![artifact_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let (kind, artifact_rev, current_server_rev, thread_id) =
            row.ok_or_else(|| ArtifactStoreError::NotFound(artifact_id.to_string()))?;
        if kind != ArtifactKind::Form.as_str() {
            return Err(ArtifactStoreError::WrongKind(
                artifact_id.to_string(),
                ArtifactKind::Form.as_str(),
                kind,
            ));
        }

        if let Some(exp_art_rev) = expected_artifact_rev
            && exp_art_rev != artifact_rev as u64
        {
            return Err(ArtifactStoreError::ArtifactRevConflict {
                expected: exp_art_rev,
                actual: artifact_rev as u64,
            });
        }
        let next_server_rev = check_server_rev(expected_rev, current_server_rev as u64)?;

        let payload_raw: String = tx.query_row(
            "SELECT payload_json FROM artifact_revisions WHERE artifact_id = ?1 AND rev = ?2",
            params![artifact_id, artifact_rev],
            |r| r.get(0),
        )?;
        let schema: FormSchema = serde_json::from_str(&payload_raw)?;
        schema.validate_answers(&answers)?;

        let answers_json = serde_json::to_string(&answers)?;

        tx.execute(
            "UPDATE artifacts SET server_rev = ?1, updated_at = ?2 WHERE id = ?3",
            params![next_server_rev as i64, now as i64, artifact_id],
        )?;
        tx.execute(
            "INSERT INTO artifact_form_answers(artifact_id, artifact_rev, server_rev, via, principal_id, answers_json, created_at)
             VALUES(?1,?2,?3,'human',?4,?5,?6)",
            params![
                artifact_id,
                artifact_rev,
                next_server_rev as i64,
                human.principal_id,
                answers_json,
                now as i64
            ],
        )?;
        let id = tx.last_insert_rowid();
        if let Some(tid) = thread_id {
            crate::delivery::sync_form_delivery_on_conn(&tx, &tid, artifact_id)?;
        }
        tx.commit()?;

        Ok(StoredFormAnswer {
            id,
            artifact_id: artifact_id.to_string(),
            artifact_rev: artifact_rev as u64,
            server_rev: next_server_rev,
            via: human.via,
            principal_id: human.principal_id,
            answers,
            created_at: now,
        })
    }

    pub fn list_form_answers(
        &self,
        artifact_id: &str,
        include_private: bool,
    ) -> Result<FormAnswersEnvelope, ArtifactStoreError> {
        let art = self.get_artifact(artifact_id, None)?.artifact;
        let sql = if include_private {
            "SELECT a.id, a.artifact_id, a.artifact_rev, a.server_rev, a.via, a.principal_id, a.answers_json, a.created_at
             FROM artifact_form_answers a WHERE a.artifact_id = ?1 ORDER BY a.id ASC"
        } else {
            "SELECT a.id, a.artifact_id, a.artifact_rev, a.server_rev, a.via, a.principal_id, a.answers_json, a.created_at
             FROM artifact_form_answers a
             JOIN artifact_revisions r ON r.artifact_id = a.artifact_id AND r.rev = a.artifact_rev
             WHERE a.artifact_id = ?1 AND r.private = 0 ORDER BY a.id ASC"
        };
        let mut stmt = self.conn.prepare(sql)?;
        let answers = stmt
            .query_map(params![artifact_id], |r| {
                let raw: String = r.get(6)?;
                let map: BTreeMap<String, serde_json::Value> =
                    serde_json::from_str(&raw).unwrap_or_default();
                Ok(StoredFormAnswer {
                    id: r.get(0)?,
                    artifact_id: r.get(1)?,
                    artifact_rev: r.get::<_, i64>(2)? as u64,
                    server_rev: r.get::<_, i64>(3)? as u64,
                    via: r.get(4)?,
                    principal_id: r.get(5)?,
                    answers: map,
                    created_at: r.get::<_, i64>(7)? as u64,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(FormAnswersEnvelope {
            artifact_id: artifact_id.to_string(),
            server_rev: art.server_rev,
            answers,
        })
    }
}
