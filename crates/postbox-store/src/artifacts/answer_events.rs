//! Persistent references for replay after a hub restart or in-memory journal eviction.

use rusqlite::params;
use serde::{Deserialize, Serialize};

use super::StoredFormAnswer;
use crate::{Store, StoreError};

/// The effect of this answer on the gate, not the current thread status.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GateDecision {
    #[default]
    Unchanged,
    Answered,
    Declined,
    Approved,
    Withdrawn,
}

pub enum AnswerTarget<'a> {
    Artifact(&'a str),
    Thread(&'a str),
}

pub struct AnswerEvent {
    pub seq: u64,
    pub thread_id: Option<String>,
    pub gate_decision: GateDecision,
    pub answer: StoredFormAnswer,
}

impl Store {
    /// Index an existing answer and advance the cursor atomically. Never copy its private content.
    pub fn index_answer_event(
        &self, seq: u64, at: u64, artifact: &str, server_rev: u64, decision: GateDecision,
    ) -> Result<(), StoreError> {
        let tx = self.conn.unchecked_transaction()?;
        Self::insert_answer_event(&tx, seq, artifact, server_rev, decision)?;
        self.advance_event_seq(seq, at)?;
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn insert_answer_event(
        tx: &rusqlite::Transaction<'_>, seq: u64, artifact: &str, server_rev: u64, decision: GateDecision,
    ) -> Result<(), StoreError> {
        let inserted = tx.execute(
            "INSERT INTO form_answer_events(seq, answer_id, decision_json)
             SELECT ?1, id, ?2 FROM artifact_form_answers WHERE artifact_id = ?3 AND server_rev = ?4",
            params![seq, serde_json::to_string(&decision)?, artifact, server_rev],
        )?;
        if inserted != 1 {
            return Err(StoreError::InvalidInput("missing form answer for event".into()));
        }
        Ok(())
    }

    pub fn replay_answers(
        &self, target: AnswerTarget<'_>, since: u64, through: u64, limit: usize,
    ) -> Result<Vec<AnswerEvent>, StoreError> {
        let (column, id) = match target {
            AnswerTarget::Artifact(id) => ("a.id", id),
            AnswerTarget::Thread(id) => ("a.thread_id", id),
        };
        let mut stmt = self.conn.prepare(&format!(
            "SELECT e.seq, e.decision_json, a.thread_id, f.*
             FROM form_answer_events e JOIN artifact_form_answers f ON f.id = e.answer_id
             JOIN artifacts a ON a.id = f.artifact_id LEFT JOIN threads t ON t.id = a.thread_id
             WHERE {column} = ?1 AND e.seq > ?2 AND e.seq <= ?3
               AND a.trashed_at IS NULL AND t.trashed_at IS NULL
             ORDER BY e.seq ASC LIMIT ?4"
        ))?;
        let mut rows = stmt.query(params![id, since, through, limit])?;
        let mut events = Vec::new();
        while let Some(row) = rows.next()? {
            events.push(AnswerEvent {
                seq: row.get(0)?,
                gate_decision: serde_json::from_str(&row.get::<_, String>(1)?)?,
                thread_id: row.get(2)?,
                answer: StoredFormAnswer::from_row(row)?,
            });
        }
        Ok(events)
    }
}
