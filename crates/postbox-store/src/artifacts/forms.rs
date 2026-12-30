use std::collections::BTreeMap;

use postbox_artifacts::form::{check_server_rev, require_human_principal, FormSchema};
use postbox_artifacts::{ArtifactError, ArtifactKind};
use postbox_core::Principal;
use rusqlite::{params, OptionalExtension};

use crate::Store;

use super::types::{ArtifactStoreError, FormAnswersEnvelope, StoredFormAnswer, SubmitAnswerInput};

/// Maximum character length accepted for optional form response feedback.
pub const MAX_FORM_FEEDBACK_CHARS: usize = 64_000;

impl StoredFormAnswer {
    /// History and replay must decode the same immutable row, including legacy answers.
    pub(super) fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        fn json<T: serde::de::DeserializeOwned>(
            row: &rusqlite::Row<'_>,
            name: &str,
        ) -> rusqlite::Result<T> {
            let index = row.as_ref().column_index(name)?;
            serde_json::from_str(&row.get::<_, String>(index)?).map_err(|err| {
                rusqlite::Error::FromSqlConversionFailure(
                    index,
                    rusqlite::types::Type::Text,
                    Box::new(err),
                )
            })
        }
        Ok(Self {
            id: row.get("id")?,
            artifact_id: row.get("artifact_id")?,
            artifact_rev: row.get("artifact_rev")?,
            server_rev: row.get("server_rev")?,
            via: row.get("via")?,
            principal_id: row.get("principal_id")?,
            answers: json(row, "answers_json")?,
            feedback: row.get("feedback")?,
            unanswered: json(row, "unanswered_json")?,
            created_at: row.get("created_at")?,
        })
    }
}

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
        self.submit_form_response(
            artifact_id,
            SubmitAnswerInput {
                expected_rev,
                expected_artifact_rev,
                answers,
                feedback: String::new(),
                allow_partial: false,
            },
            principal,
            now,
        )
    }

    pub fn submit_form_response(
        &mut self,
        artifact_id: &str,
        input: SubmitAnswerInput,
        principal: &Principal,
        now: u64,
    ) -> Result<StoredFormAnswer, ArtifactStoreError> {
        let human = require_human_principal(principal)?;
        let SubmitAnswerInput {
            expected_rev,
            expected_artifact_rev,
            mut answers,
            feedback,
            allow_partial,
        } = input;
        let tx = self.begin_write()?;

        let row: Option<(String, i64, i64, Option<String>)> = tx
            .query_row(
                "SELECT kind, current_rev, server_rev, thread_id FROM artifacts WHERE id = ?1 AND trashed_at IS NULL",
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
        if allow_partial && expected_artifact_rev.is_none() {
            return Err(ArtifactError::Validation("allow_partial requires artifact_rev".into()).into());
        }
        if feedback.chars().count() > MAX_FORM_FEEDBACK_CHARS {
            return Err(ArtifactError::Validation(format!(
                "feedback exceeds {MAX_FORM_FEEDBACK_CHARS} characters"
            ))
            .into());
        }
        let feedback = (!feedback.trim().is_empty()).then_some(feedback);
        let unanswered = schema.validate_submission(&answers, allow_partial)?;
        for id in &unanswered {
            answers.remove(id);
        }
        let answers_json = serde_json::to_string(&answers)?;

        tx.execute(
            "UPDATE artifacts SET server_rev = ?1, updated_at = ?2 WHERE id = ?3",
            params![next_server_rev as i64, now as i64, artifact_id],
        )?;
        tx.execute(
            "INSERT INTO artifact_form_answers(artifact_id, artifact_rev, server_rev, via, principal_id,
                                               answers_json, created_at, feedback, unanswered_json)
             VALUES(?1,?2,?3,'human',?4,?5,?6,?7,?8)",
            params![
                artifact_id,
                artifact_rev,
                next_server_rev as i64,
                human.principal_id,
                answers_json,
                now as i64,
                feedback,
                serde_json::to_string(&unanswered)?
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
            feedback,
            unanswered,
            created_at: now,
        })
    }

    pub fn list_form_answers(
        &self,
        artifact_id: &str,
        include_private: bool,
    ) -> Result<FormAnswersEnvelope, ArtifactStoreError> {
        let art = self.get_artifact(artifact_id, None)?.artifact;
        if !include_private && art.private {
            return Ok(FormAnswersEnvelope {
                artifact_id: artifact_id.to_string(),
                server_rev: art.server_rev,
                answers: Vec::new(),
            });
        }
        let sql = if include_private {
            "SELECT a.* FROM artifact_form_answers a WHERE a.artifact_id = ?1 ORDER BY a.id ASC"
        } else {
            "SELECT a.* FROM artifact_form_answers a
             JOIN artifact_revisions r ON r.artifact_id = a.artifact_id AND r.rev = a.artifact_rev
             WHERE a.artifact_id = ?1 AND r.private = 0 ORDER BY a.id ASC"
        };
        let mut stmt = self.conn.prepare_cached(sql)?;
        let answers = stmt
            .query_map(params![artifact_id], StoredFormAnswer::from_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(FormAnswersEnvelope {
            artifact_id: artifact_id.to_string(),
            server_rev: art.server_rev,
            answers,
        })
    }
}
