//! Closed, monotonic delivery state machine per answer and SQLite persistence.
//!
//! Lifecycle: `WaitingHuman` -> `Sent` -> `Delivered` -> `PickedUp`
//! enforced through a single pure transition function [`transition_delivery`].

use std::collections::{BTreeMap, HashMap};

use postbox_core::{Target, ThreadRecord, ThreadState};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::{Store, StoreError};

// Both the gate check and the inbox must select the same form. An edit to an older
// form, including a late answer, changes updated_at but not the decision scope.
pub(crate) const LIVE_FORM_ORDER: &str =
    "AND kind = 'form' AND trashed_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1";

pub const FORM_DELIVERIES_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS form_deliveries (
    thread_id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL,
    server_rev INTEGER NOT NULL DEFAULT 0,
    stage TEXT NOT NULL,
    answered_at INTEGER,
    delivered_at INTEGER,
    delivered_to TEXT,
    delivered_to_handle TEXT,
    picked_up_at INTEGER,
    picked_up_by TEXT,
    picked_up_by_handle TEXT,
    updated_at INTEGER NOT NULL
);
-- A rollback binary still reads one row per thread from form_deliveries.
CREATE TABLE IF NOT EXISTS form_delivery_receipts (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    server_rev INTEGER NOT NULL,
    stage TEXT NOT NULL,
    answered_at INTEGER,
    delivered_at INTEGER,
    delivered_to TEXT,
    delivered_to_handle TEXT,
    picked_up_at INTEGER,
    picked_up_by TEXT,
    picked_up_by_handle TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, artifact_id)
);
-- Decision scope of the current human approval gate of a thread.
-- answer_floor: MAX(artifact_form_answers.id) when the gate opened (agent_ask_human).
-- approved_artifact_id/rev: the form version whose answer gave consent, if any.
CREATE TABLE IF NOT EXISTS approval_scopes (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    answer_floor INTEGER NOT NULL,
    approved_artifact_id TEXT,
    approved_artifact_rev INTEGER
);
"#;

/// Open a new decision scope for `thread_id` (call in the same transaction as
/// `AgentAskHuman`). Answers recorded before this point cannot decide the new gate.
pub(crate) fn open_approval_scope(conn: &Connection, thread_id: &str) -> Result<(), StoreError> {
    conn.execute(
        "INSERT INTO approval_scopes(thread_id, answer_floor, approved_artifact_id, approved_artifact_rev)
         VALUES(?1, (SELECT COALESCE(MAX(id), 0) FROM artifact_form_answers), NULL, NULL)
         ON CONFLICT(thread_id) DO UPDATE SET
            answer_floor = excluded.answer_floor,
            approved_artifact_id = NULL,
            approved_artifact_rev = NULL",
        params![thread_id],
    )?;
    Ok(())
}

/// Closed monotonic delivery lifecycle for a thread's interactive form.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryStage {
    WaitingHuman,
    Sent,
    Delivered,
    PickedUp,
}

impl DeliveryStage {
    pub fn as_str(self) -> &'static str {
        match self {
            DeliveryStage::WaitingHuman => "waiting_human",
            DeliveryStage::Sent => "sent",
            DeliveryStage::Delivered => "delivered",
            DeliveryStage::PickedUp => "picked_up",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "waiting_human" => Some(DeliveryStage::WaitingHuman),
            "sent" => Some(DeliveryStage::Sent),
            "delivered" => Some(DeliveryStage::Delivered),
            "picked_up" => Some(DeliveryStage::PickedUp),
            _ => None,
        }
    }

    pub fn rank(self) -> u8 {
        match self {
            DeliveryStage::WaitingHuman => 0,
            DeliveryStage::Sent => 1,
            DeliveryStage::Delivered => 2,
            DeliveryStage::PickedUp => 3,
        }
    }
}

/// Complete durable delivery record stored in SQLite `form_deliveries`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeliveryRecord {
    pub thread_id: String,
    pub artifact_id: String,
    pub server_rev: u64,
    pub stage: DeliveryStage,
    pub answered_at: Option<u64>,
    pub delivered_at: Option<u64>,
    pub delivered_to: Option<String>,
    pub delivered_to_handle: Option<String>,
    pub picked_up_at: Option<u64>,
    pub picked_up_by: Option<String>,
    pub picked_up_by_handle: Option<String>,
    pub updated_at: u64,
}

impl DeliveryRecord {
    pub fn to_view(&self) -> DeliveryView {
        DeliveryView {
            stage: self.stage,
            artifact_id: self.artifact_id.clone(),
            server_rev: self.server_rev,
            updated_at: self.updated_at,
            delivered_to_handle: self.delivered_to_handle.clone(),
            picked_up_by_handle: self.picked_up_by_handle.clone(),
        }
    }
}

/// Public API view embedded on `ThreadSummary` and `/api/threads/{id}/timeline`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeliveryView {
    pub stage: DeliveryStage,
    pub artifact_id: String,
    #[serde(default)]
    pub server_rev: u64,
    pub updated_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered_to_handle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picked_up_by_handle: Option<String>,
}

/// A versioned acknowledgment cannot fall back to targeting a whole thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeliveryTarget {
    Current,
    Artifact(String),
    Answer {
        artifact_id: String,
        server_rev: u64,
    },
}

impl DeliveryTarget {
    fn matches(&self, rec: &DeliveryRecord) -> bool {
        match self {
            Self::Current => true,
            Self::Artifact(id) => *id == rec.artifact_id,
            Self::Answer {
                artifact_id,
                server_rev,
            } => *artifact_id == rec.artifact_id && *server_rev == rec.server_rev,
        }
    }
}

/// Closed event set accepted by [`transition_delivery`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeliveryTransitionEvent {
    FormCreated {
        thread_id: String,
        artifact_id: String,
        server_rev: u64,
        at: u64,
    },
    HumanSubmitted {
        thread_id: String,
        artifact_id: String,
        server_rev: u64,
        at: u64,
    },
    AgentDelivered {
        target: DeliveryTarget,
        principal_id: String,
        handle: String,
        at: u64,
    },
    AgentPickedUp {
        target: DeliveryTarget,
        principal_id: String,
        handle: String,
        at: u64,
    },
}

/// A publish or answer advances `server_rev` and starts a fresh lifecycle.
/// The store selects the live form before it sends either event. Within one
/// version, the stage is monotonic and a pickup locks its provenance.
pub fn transition_delivery(
    current: Option<DeliveryRecord>,
    event: DeliveryTransitionEvent,
) -> Option<DeliveryRecord> {
    use DeliveryTransitionEvent::*;
    let (thread_id, artifact_id, server_rev, at, stage) = match event {
        FormCreated {
            thread_id,
            artifact_id,
            server_rev,
            at,
        } => (
            thread_id,
            artifact_id,
            server_rev,
            at,
            DeliveryStage::WaitingHuman,
        ),
        HumanSubmitted {
            thread_id,
            artifact_id,
            server_rev,
            at,
        } => (thread_id, artifact_id, server_rev, at, DeliveryStage::Sent),
        AgentDelivered {
            target,
            principal_id,
            handle,
            at,
        } => {
            let mut rec = current?;
            if target.matches(&rec) && rec.stage == DeliveryStage::Sent {
                rec.stage = DeliveryStage::Delivered;
                rec.delivered_at = Some(at);
                rec.delivered_to = Some(principal_id);
                rec.delivered_to_handle = Some(handle);
                rec.updated_at = at.max(rec.updated_at);
            }
            return Some(rec);
        }
        AgentPickedUp {
            target,
            principal_id,
            handle,
            at,
        } => {
            let mut rec = current?;
            if target.matches(&rec)
                && matches!(rec.stage, DeliveryStage::Sent | DeliveryStage::Delivered)
            {
                rec.stage = DeliveryStage::PickedUp;
                rec.picked_up_at = Some(at);
                rec.picked_up_by = Some(principal_id);
                rec.picked_up_by_handle = Some(handle);
                rec.updated_at = at.max(rec.updated_at);
            }
            return Some(rec);
        }
    };
    if let Some(rec) = &current
        && rec.artifact_id == artifact_id
        && rec.server_rev >= server_rev
    {
        return current;
    }
    Some(DeliveryRecord {
        thread_id,
        artifact_id,
        server_rev,
        stage,
        answered_at: (stage == DeliveryStage::Sent).then_some(at),
        delivered_at: None,
        delivered_to: None,
        delivered_to_handle: None,
        picked_up_at: None,
        picked_up_by: None,
        picked_up_by_handle: None,
        updated_at: current.map_or(at, |rec| at.max(rec.updated_at)),
    })
}

// Old databases can have delivery rows for purged parents. Leave those rows in
// place for rollback. An older binary can also advance a receipt during rollback.
const RECEIPT_SOURCE: &str = "FROM form_deliveries d
    WHERE EXISTS (SELECT 1 FROM threads WHERE id = d.thread_id)
      AND EXISTS (SELECT 1 FROM artifacts WHERE id = d.artifact_id)";
const NEEDS_RECEIPT: &str = "NOT EXISTS (
    SELECT 1 FROM form_delivery_receipts r
    WHERE r.thread_id = d.thread_id AND r.artifact_id = d.artifact_id
      AND (r.server_rev > d.server_rev OR (r.server_rev = d.server_rev AND (
        r.stage = d.stage OR r.stage = 'picked_up' OR d.stage = 'waiting_human'
        OR (r.stage = 'delivered' AND d.stage = 'sent'))))
)";

fn copy_receipts(conn: &Connection, thread_id: Option<&str>) -> rusqlite::Result<()> {
    if thread_id.is_none() {
        // An old binary can record a direct pickup after a switch. Keep the
        // earlier delivery to another agent on that exact answer.
        conn.execute(
            "UPDATE form_deliveries AS d SET delivered_at = r.delivered_at,
                delivered_to = r.delivered_to, delivered_to_handle = r.delivered_to_handle,
                updated_at = MAX(d.updated_at, r.updated_at)
             FROM form_delivery_receipts r
             WHERE d.thread_id = r.thread_id AND d.artifact_id = r.artifact_id
               AND d.server_rev = r.server_rev AND d.stage = 'picked_up' AND r.stage = 'delivered'",
            [],
        )?;
    }
    // Legacy ALTER TABLE migrations placed server_rev last. Never rely on column order.
    const COLUMNS: &str = "thread_id, artifact_id, server_rev, stage, answered_at, delivered_at,
        delivered_to, delivered_to_handle, picked_up_at, picked_up_by, picked_up_by_handle, updated_at";
    let filter = if thread_id.is_some() { "d.thread_id = ?1" } else { NEEDS_RECEIPT };
    conn.prepare_cached(&format!(
        "INSERT OR REPLACE INTO form_delivery_receipts ({COLUMNS})
         SELECT {COLUMNS} {RECEIPT_SOURCE} AND {filter}"
    ))?.execute(rusqlite::params_from_iter(thread_id))?;
    Ok(())
}

pub fn init_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(FORM_DELIVERIES_SCHEMA)?;
    let versioned = |c: &Connection| -> rusqlite::Result<bool> {
        c.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('form_deliveries') WHERE name = 'server_rev')",
            [],
            |row| row.get(0),
        )
    };
    // A previous binary can switch the live form without projecting its receipt.
    // Restrict repair to existing rows so the rollback table keeps its row count.
    let stale = format!(
        "SELECT d.thread_id FROM form_deliveries d JOIN threads t ON t.id = d.thread_id
         JOIN artifacts a ON a.id = (SELECT id FROM artifacts WHERE thread_id = d.thread_id {LIVE_FORM_ORDER})
         LEFT JOIN form_delivery_receipts r ON r.thread_id = d.thread_id AND r.artifact_id = a.id
         WHERE d.artifact_id != a.id OR d.server_rev != a.server_rev
            OR (d.stage, d.delivered_at, d.delivered_to, d.delivered_to_handle,
                d.picked_up_at, d.picked_up_by, d.picked_up_by_handle, d.updated_at)
               IS NOT (r.stage, r.delivered_at, r.delivered_to, r.delivered_to_handle,
                       r.picked_up_at, r.picked_up_by, r.picked_up_by_handle, r.updated_at)"
    );
    if versioned(conn)? && !conn.query_row(
        &format!("SELECT EXISTS(SELECT 1 {RECEIPT_SOURCE} AND {NEEDS_RECEIPT}) OR EXISTS({stale})"),
        [], |row| row.get::<_, bool>(0),
    )? {
        return Ok(());
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    if !versioned(&tx)? {
        // Old rows could retain the first pickup across edits. Only carry it
        // forward when exactly one answer could have received that pickup.
        tx.execute_batch(
            "ALTER TABLE form_deliveries ADD COLUMN server_rev INTEGER NOT NULL DEFAULT 0;
             UPDATE form_deliveries AS d SET server_rev = (
                 SELECT fa.server_rev FROM artifact_form_answers fa WHERE fa.artifact_id = d.artifact_id
             ) WHERE d.answered_at IS NOT NULL AND 1 = (
                 SELECT COUNT(*) FROM artifact_form_answers fa WHERE fa.artifact_id = d.artifact_id
             );",
        )?;
    }
    copy_receipts(&tx, None)?;
    let changed = tx.prepare(&stale)?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for tid in changed {
        sync_live_row(&tx, &tid)?;
    }
    tx.commit()?;
    Ok(())
}

/// What a submitted form says about consent for a gated action.
///
/// Only `confirm` fields carry consent. Choice, text and other fields are answers, whatever
/// their text says ("Yes", "Deploy", "ok"): the server never guesses consent from strings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FormConsent {
    /// All required fields have answers, and at least one confirm exists, all JSON `true`.
    Approved,
    /// At least one confirm field is JSON `false`.
    Declined,
    /// An incomplete answer, no confirm field, or a missing or non-boolean confirm.
    NoConsent,
}

/// Consent needs a complete answer and explicit `true` on every confirm field.
/// An explicit decline takes precedence even on an incomplete form.
pub fn form_consent(
    payload: &serde_json::Value,
    answers: &BTreeMap<String, serde_json::Value>,
) -> FormConsent {
    let Some(fields) = payload.get("fields").and_then(|v| v.as_array()) else {
        return FormConsent::NoConsent;
    };
    let mut confirms = 0usize;
    let mut all_true = true;
    for field in fields {
        let ftype = field
            .get("type")
            .or_else(|| field.get("kind"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let value = field.get("id").and_then(|v| v.as_str()).and_then(|id| answers.get(id));
        if field.get("required").and_then(|v| v.as_bool()) == Some(true)
            && postbox_artifacts::form::is_unanswered(value)
        {
            all_true = false;
        }
        if ftype != "confirm" {
            continue;
        }
        confirms += 1;
        match value {
            Some(serde_json::Value::Bool(false)) => return FormConsent::Declined,
            Some(serde_json::Value::Bool(true)) => {}
            _ => all_true = false,
        }
    }
    if confirms > 0 && all_true {
        FormConsent::Approved
    } else {
        FormConsent::NoConsent
    }
}

fn form_has_rejected_confirm(
    payload: &serde_json::Value,
    answers: &BTreeMap<String, serde_json::Value>,
) -> bool {
    let Some(fields) = payload.get("fields").and_then(|v| v.as_array()) else {
        return false;
    };
    for field in fields {
        let ftype = field
            .get("type")
            .or_else(|| field.get("kind"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if ftype != "confirm" {
            continue;
        }
        let Some(fid) = field.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        if matches!(answers.get(fid), Some(serde_json::Value::Bool(false))) {
            return true;
        }
    }
    false
}

/// Idempotent migration for pre-v0.4.0 threads with human-answered form artifacts.
///
/// Clears stale `approval.pending` (unless any `confirm` field is `false`) without granting
/// consent (`approved_by` is never stamped), moves
/// legacy `inbox` threads to `waiting_agent`, and backfills missing `form_deliveries`
/// rows (`picked_up` if an agent replied at/after the answer timestamp, otherwise `sent`).
/// Returns the number of threads modified (`0` when already migrated).
pub fn backfill_answered_forms(conn: &Connection) -> Result<usize, StoreError> {
    struct Candidate {
        thread_id: String,
        record: ThreadRecord,
        current_phase: String,
    }

    // A live delivery owns its approval state. Only the existence check can precede the lock.
    const CANDIDATES: &str = "FROM threads t
        JOIN artifacts a ON a.thread_id = t.id AND a.kind = 'form' AND a.trashed_at IS NULL
        JOIN artifact_form_answers fa ON fa.artifact_id = a.id AND fa.via = 'human'
        WHERE t.trashed_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM form_deliveries fd WHERE fd.thread_id = t.id)";
    let pending: bool = conn.query_row(
        &format!("SELECT EXISTS(SELECT 1 {CANDIDATES})"), [], |row| row.get(0),
    )?;
    if !pending {
        return Ok(0);
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    let candidates: Vec<Candidate> = {
        let mut stmt = tx.prepare(&format!(
            "SELECT DISTINCT t.id, t.state_json, t.phase {CANDIDATES} ORDER BY t.id ASC",
        ))?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;

        let mut out = Vec::new();
        for row in rows {
            let (thread_id, state_json, current_phase) = row?;
            let Ok(record) = serde_json::from_str::<ThreadRecord>(&state_json) else {
                continue;
            };
            out.push(Candidate {
                thread_id,
                record,
                current_phase,
            });
        }
        out
    };

    let mut modified = 0;
    for mut cand in candidates {
        let latest_answer: Option<(String, String, i64, u64)> = tx
            .query_row(
                &format!("SELECT a.id, fa.answers_json, fa.created_at, a.server_rev
                 FROM (SELECT id, current_rev, server_rev FROM artifacts WHERE thread_id = ?1 {LIVE_FORM_ORDER}) a
                 JOIN artifact_form_answers fa ON fa.artifact_id = a.id
                   AND fa.artifact_rev = a.current_rev AND fa.server_rev = a.server_rev
                   AND fa.via = 'human'"),
                params![cand.thread_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let Some((artifact_id, answers_json, fa_created_at_raw, server_rev)) = latest_answer else {
            continue;
        };
        let fa_created_at = fa_created_at_raw.max(0) as u64;

        // The audit clock cannot order an answer and a new request in the same second.
        let asked_after_answer: bool = tx
            .query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM audit
                    WHERE thread_id = ?1
                      AND action = 'command'
                      AND detail LIKE '%\"agent_ask_human\"%'
                      AND at >= ?2
                 )",
                params![cand.thread_id, fa_created_at_raw],
                |r| r.get(0),
            )?;

        let payload_raw: Option<String> = tx
            .query_row(
                "SELECT payload_json
                 FROM artifact_revisions
                 WHERE artifact_id = ?1
                 ORDER BY rev DESC
                 LIMIT 1",
                params![artifact_id],
                |r| r.get(0),
            )
            .optional()?;

        // Fail closed on missing or malformed form payload/answers JSON so we never auto-approve
        // when a `confirm: false` rejection cannot be verified.
        let parsed_payload = payload_raw
            .as_deref()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok());
        let parsed_answers =
            serde_json::from_str::<BTreeMap<String, serde_json::Value>>(&answers_json).ok();
        let can_close_gate = match (parsed_payload, parsed_answers) {
            (Some(payload), Some(answers)) => {
                !asked_after_answer && !form_has_rejected_confirm(&payload, &answers)
            }
            _ => false,
        };

        // A legacy answer closes the stale gate but is never consent: the backfill cannot
        // prove that the answer was bound to the current form revision.
        let thread_update = if can_close_gate {
            let mut changed = false;
            if cand.record.approval.pending {
                cand.record.approval.pending = false;
                changed = true;
            }
            if matches!(cand.record.state, ThreadState::Inbox) {
                cand.record.state = ThreadState::WaitingAgent {
                    target: Target::Any,
                };
                changed = true;
            }
            let next_phase = crate::phase_label(&cand.record.state);
            if changed || cand.current_phase != next_phase {
                Some((serde_json::to_string(&cand.record)?, next_phase))
            } else {
                None
            }
        } else {
            None
        };

        let agent_reply: Option<(String, u64)> = tx
            .query_row(
                "SELECT author, created_at
                 FROM messages
                 WHERE thread_id = ?1 AND via = 'agent' AND created_at >= ?2
                 ORDER BY created_at ASC, rowid ASC LIMIT 1",
                params![cand.thread_id, fa_created_at_raw],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((next_json, next_phase)) = thread_update {
            tx.execute(
                "UPDATE threads SET state_json = ?1, phase = ?2 WHERE id = ?3",
                params![next_json, next_phase, cand.thread_id],
            )?;
        }
        let mut rec = transition_delivery(
            None,
            DeliveryTransitionEvent::HumanSubmitted {
                thread_id: cand.thread_id,
                artifact_id,
                server_rev,
                at: fa_created_at,
            },
        );
        if let Some((author, at)) = agent_reply {
            let handle = crate::forum::ensure_handle_on_conn(&tx, &author, "agent", at)?;
            rec = transition_delivery(
                rec,
                DeliveryTransitionEvent::AgentPickedUp {
                    target: DeliveryTarget::Current,
                    principal_id: author,
                    handle,
                    at,
                },
            );
        }
        upsert_record(&tx, &rec.expect("HumanSubmitted creates a delivery"))?;
        modified += 1;
    }
    tx.commit()?;
    Ok(modified)
}

/// Called inside the publish/answer transaction, after the new version is stored.
/// An edit to a superseded form does not change the live form's delivery.
pub(crate) fn sync_form_delivery_on_conn(
    conn: &Connection,
    thread_id: &str,
    artifact_id: &str,
) -> rusqlite::Result<()> {
    if let Some(rec) = load_record(conn, thread_id)?
        && rec.artifact_id == artifact_id
    {
        upsert_record(conn, &rec)?;
    }
    Ok(())
}

/// A visibility change can select a different form without a publish or answer.
/// If no form remains live, keep the last row for rollback and legacy backfill.
pub(crate) fn sync_after_form_visibility_change(
    conn: &Connection,
    artifact_id: &str,
) -> rusqlite::Result<()> {
    let thread_id: Option<String> = conn.query_row(
        "SELECT thread_id FROM artifacts WHERE id = ?1 AND kind = 'form'",
        [artifact_id], |r| r.get(0),
    ).optional()?.flatten();
    if let Some(tid) = thread_id {
        sync_live_row(conn, &tid)?;
    }
    Ok(())
}

pub(crate) fn sync_live_row(conn: &Connection, tid: &str) -> rusqlite::Result<()> {
    if let Some(rec) = load_record(conn, tid)? {
        upsert_record(conn, &rec)?;
    }
    Ok(())
}

/// True when the newest form of the thread waits for a person.
pub(crate) fn form_waits(conn: &Connection, thread_id: &str) -> rusqlite::Result<bool> {
    Ok(load_record(conn, thread_id)?.is_some_and(|form| form.stage == DeliveryStage::WaitingHuman))
}

/// Only an exact match can supply delivery provenance. For a new version
/// or an unversioned legacy row, derive the stage from the stored answer.
fn load_record(conn: &Connection, thread_id: &str) -> rusqlite::Result<Option<DeliveryRecord>> {
    conn.prepare_cached(&format!(
        "SELECT a.id, a.server_rev, d.stage, d.answered_at, d.delivered_at,
                    d.delivered_to, d.delivered_to_handle, d.picked_up_at, d.picked_up_by,
                    d.picked_up_by_handle, d.updated_at, a.updated_at, fa.created_at
             FROM (SELECT id, current_rev, server_rev, updated_at FROM artifacts
                   WHERE thread_id = ?1 {LIVE_FORM_ORDER}) a
             LEFT JOIN form_delivery_receipts d ON d.thread_id = ?1
                AND d.artifact_id = a.id AND d.server_rev = a.server_rev
             LEFT JOIN artifact_form_answers fa ON fa.artifact_id = a.id
                AND fa.artifact_rev = a.current_rev AND fa.server_rev = a.server_rev
                AND fa.via = 'human'"
    ))?
    .query_row(params![thread_id], |r| {
        let thread_id = thread_id.to_owned();
        let artifact_id = r.get(0)?;
        let server_rev = r.get(1)?;
        let Some(stage_raw) = r.get::<_, Option<String>>(2)? else {
            let event = match r.get(12)? {
                Some(at) => DeliveryTransitionEvent::HumanSubmitted {
                    thread_id,
                    artifact_id,
                    server_rev,
                    at,
                },
                None => DeliveryTransitionEvent::FormCreated {
                    thread_id,
                    artifact_id,
                    server_rev,
                    at: r.get(11)?,
                },
            };
            return Ok(transition_delivery(None, event).expect("a form starts a delivery"));
        };
        let stage = DeliveryStage::parse(&stage_raw).ok_or(rusqlite::Error::InvalidQuery)?;
        Ok(DeliveryRecord {
            thread_id,
            artifact_id,
            server_rev,
            stage,
            answered_at: r.get::<_, Option<i64>>(3)?.map(|v| v.max(0) as u64),
            delivered_at: r.get::<_, Option<i64>>(4)?.map(|v| v.max(0) as u64),
            delivered_to: r.get(5)?,
            delivered_to_handle: r.get(6)?,
            picked_up_at: r.get::<_, Option<i64>>(7)?.map(|v| v.max(0) as u64),
            picked_up_by: r.get(8)?,
            picked_up_by_handle: r.get(9)?,
            updated_at: r.get::<_, i64>(10)?.max(0) as u64,
        })
    })
    .optional()
}

fn upsert_record(conn: &Connection, rec: &DeliveryRecord) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO form_deliveries(
            thread_id, artifact_id, stage, answered_at, delivered_at,
            delivered_to, delivered_to_handle, picked_up_at, picked_up_by,
            picked_up_by_handle, updated_at, server_rev
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
         ON CONFLICT(thread_id) DO UPDATE SET
            artifact_id = excluded.artifact_id,
            server_rev = excluded.server_rev,
            stage = excluded.stage,
            answered_at = excluded.answered_at,
            delivered_at = excluded.delivered_at,
            delivered_to = excluded.delivered_to,
            delivered_to_handle = excluded.delivered_to_handle,
            picked_up_at = excluded.picked_up_at,
            picked_up_by = excluded.picked_up_by,
            picked_up_by_handle = excluded.picked_up_by_handle,
            updated_at = excluded.updated_at",
        params![
            rec.thread_id,
            rec.artifact_id,
            rec.stage.as_str(),
            rec.answered_at.map(|v| v as i64),
            rec.delivered_at.map(|v| v as i64),
            rec.delivered_to,
            rec.delivered_to_handle,
            rec.picked_up_at.map(|v| v as i64),
            rec.picked_up_by,
            rec.picked_up_by_handle,
            rec.updated_at as i64,
            rec.server_rev,
        ],
    )?;
    copy_receipts(conn, Some(&rec.thread_id))
}

impl Store {
    /// Fetch the current form delivery view for `thread_id`, if any.
    pub fn get_delivery(&self, thread_id: &str) -> Result<Option<DeliveryView>, StoreError> {
        Ok(load_record(&self.conn, thread_id)?.map(|rec| rec.to_view()))
    }

    /// True when the stored answer `answer_id` to form version (`artifact_id`, `artifact_rev`)
    /// may decide the current gate of `thread_id`:
    /// - the form is the newest live form of the thread, and
    /// - no human answer to the same form version was recorded before the gate opened.
    ///
    /// A gate without a recorded scope (opened before this table existed) is handled
    /// conservatively: any earlier answer to the same form version disqualifies it.
    pub fn answer_in_gate_scope(
        &self,
        thread_id: &str,
        artifact_id: &str,
        artifact_rev: u64,
        answer_id: i64,
    ) -> Result<bool, StoreError> {
        if self.latest_live_form_id(thread_id)?.as_deref() != Some(artifact_id) {
            return Ok(false);
        }
        let floor: Option<i64> = self
            .conn
            .query_row(
                "SELECT answer_floor FROM approval_scopes WHERE thread_id = ?1",
                params![thread_id],
                |r| r.get(0),
            )
            .optional()?;
        let floor = floor.unwrap_or(answer_id - 1);
        let earlier: bool = self.conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM artifact_form_answers
                WHERE artifact_id = ?1 AND artifact_rev = ?2 AND id < ?3 AND id <= ?4
             )",
            params![artifact_id, artifact_rev as i64, answer_id, floor],
            |r| r.get::<_, i64>(0),
        )? != 0;
        Ok(!earlier)
    }

    /// Record which form version gave consent for the current gate of `thread_id`.
    pub fn record_approval_scope(
        &mut self,
        thread_id: &str,
        artifact_id: &str,
        artifact_rev: u64,
    ) -> Result<(), StoreError> {
        self.conn.execute(
            "INSERT INTO approval_scopes(thread_id, answer_floor, approved_artifact_id, approved_artifact_rev)
             VALUES(?1, 0, ?2, ?3)
             ON CONFLICT(thread_id) DO UPDATE SET
                approved_artifact_id = excluded.approved_artifact_id,
                approved_artifact_rev = excluded.approved_artifact_rev",
            params![thread_id, artifact_id, artifact_rev as i64],
        )?;
        Ok(())
    }

    /// The form version whose answer gave the current consent of `thread_id`, if any.
    pub fn approval_scope(&self, thread_id: &str) -> Result<Option<(String, u64)>, StoreError> {
        let row: Option<(Option<String>, Option<i64>)> = self
            .conn
            .query_row(
                "SELECT approved_artifact_id, approved_artifact_rev FROM approval_scopes WHERE thread_id = ?1",
                params![thread_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        Ok(match row {
            Some((Some(id), Some(rev))) => Some((id, rev.max(0) as u64)),
            _ => None,
        })
    }

    /// Id of the newest live (not trashed) form artifact linked to `thread_id`.
    pub fn latest_live_form_id(&self, thread_id: &str) -> Result<Option<String>, StoreError> {
        Ok(self
            .conn
            .query_row(
                &format!("SELECT id FROM artifacts WHERE thread_id = ?1 {LIVE_FORM_ORDER}"),
                params![thread_id],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Advance a `Sent` form delivery to `Delivered`. Returns `Some(view)` only if stage advanced.
    pub fn mark_delivery_delivered(
        &mut self,
        thread_id: &str,
        artifact_id: &str,
        server_rev: u64,
        principal_id: &str,
        handle: &str,
        now: u64,
    ) -> Result<Option<DeliveryView>, StoreError> {
        self.mark_if_current(
            thread_id,
            DeliveryTransitionEvent::AgentDelivered {
                target: DeliveryTarget::Answer {
                    artifact_id: artifact_id.to_owned(),
                    server_rev,
                },
                principal_id: principal_id.to_owned(),
                handle: handle.to_owned(),
                at: now,
            },
        )
    }

    /// Advance a `Sent` or `Delivered` form delivery to `PickedUp`. Returns `Some(view)` only if stage advanced.
    pub fn mark_delivery_picked_up(
        &mut self,
        thread_id: &str,
        principal_id: &str,
        handle: &str,
        now: u64,
    ) -> Result<Option<DeliveryView>, StoreError> {
        self.mark_if_current(
            thread_id,
            DeliveryTransitionEvent::AgentPickedUp {
                target: DeliveryTarget::Current,
                principal_id: principal_id.to_owned(),
                handle: handle.to_owned(),
                at: now,
            },
        )
    }

    fn mark_if_current(
        &mut self,
        thread_id: &str,
        event: DeliveryTransitionEvent,
    ) -> Result<Option<DeliveryView>, StoreError> {
        let tx = self.begin_write()?;
        let Some(current) = load_record(&tx, thread_id)? else {
            return Ok(None);
        };
        let prev_stage = current.stage;
        let next = transition_delivery(Some(current), event)
            .expect("agent event on Some record returns Some");
        if next.stage == prev_stage {
            return Ok(None);
        }
        upsert_record(&tx, &next)?;
        tx.commit()?;
        Ok(Some(next.to_view()))
    }

    /// Explicitly acknowledge delivery (`Delivered` or `PickedUp`) for a thread monotonically.
    /// Returns `(current_view, stage_changed)`.
    pub fn ack_delivery(
        &mut self,
        thread_id: &str,
        stage: DeliveryStage,
        target: DeliveryTarget,
        principal_id: &str,
        handle: &str,
        now: u64,
    ) -> Result<(DeliveryView, bool), StoreError> {
        if !matches!(stage, DeliveryStage::Delivered | DeliveryStage::PickedUp) {
            return Err(StoreError::InvalidInput(
                "ack stage must be `delivered` or `picked_up`".into(),
            ));
        }

        let tx = self.begin_write()?;
        let thread_exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM threads WHERE id = ?1 AND trashed_at IS NULL",
                params![thread_id],
                |r| r.get(0),
            )
            .optional()?;
        if thread_exists.is_none() {
            return Err(StoreError::ThreadNotFound(thread_id.to_string()));
        }

        let Some(current) = load_record(&tx, thread_id)? else {
            if matches!(target, DeliveryTarget::Answer { .. }) {
                return Err(StoreError::StaleDelivery);
            }
            return Err(StoreError::InvalidInput(format!(
                "thread `{thread_id}` has no human-answered form delivery record"
            )));
        };
        if !target.matches(&current) {
            return Err(StoreError::StaleDelivery);
        }
        if current.stage == DeliveryStage::WaitingHuman {
            return Err(StoreError::InvalidInput(format!(
                "form on thread `{thread_id}` has not been answered by a human yet"
            )));
        }

        let prev_stage = current.stage;
        let event = match stage {
            DeliveryStage::Delivered => DeliveryTransitionEvent::AgentDelivered {
                target,
                principal_id: principal_id.to_string(),
                handle: handle.to_string(),
                at: now,
            },
            DeliveryStage::PickedUp => DeliveryTransitionEvent::AgentPickedUp {
                target,
                principal_id: principal_id.to_string(),
                handle: handle.to_string(),
                at: now,
            },
            _ => unreachable!(),
        };
        let next = transition_delivery(Some(current), event)
            .expect("agent delivery event on Some record returns Some");
        let changed = next.stage != prev_stage;
        upsert_record(&tx, &next)?;
        tx.commit()?;
        Ok((next.to_view(), changed))
    }
}

/// Batch-load the current live form delivery view for many threads in one `json_each(?1)` query,
/// eliminating N+1 `get_delivery` lookups during `list_threads`.
pub(crate) fn load_deliveries_batch(
    conn: &Connection,
    thread_ids: &[&str],
) -> Result<HashMap<String, DeliveryView>, StoreError> {
    if thread_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let ids_json = serde_json::to_string(thread_ids)?;
    let mut stmt = conn.prepare_cached(
        "WITH wanted AS (
             SELECT DISTINCT value AS thread_id FROM json_each(?1)
         ),
         live_forms AS (
             SELECT a.thread_id, a.id, a.current_rev, a.server_rev, a.updated_at,
                    ROW_NUMBER() OVER (
                        PARTITION BY a.thread_id
                        ORDER BY a.created_at DESC, a.rowid DESC
                    ) AS rn
             FROM artifacts a
             JOIN wanted w ON w.thread_id = a.thread_id
             WHERE a.kind = 'form' AND a.trashed_at IS NULL
         )
         SELECT lf.thread_id, lf.id, lf.server_rev, d.stage, d.answered_at, d.delivered_at,
                d.delivered_to, d.delivered_to_handle, d.picked_up_at, d.picked_up_by,
                d.picked_up_by_handle, d.updated_at, lf.updated_at,
                (SELECT fa.created_at
                 FROM artifact_form_answers fa
                 WHERE fa.artifact_id = lf.id
                   AND fa.artifact_rev = lf.current_rev
                   AND fa.server_rev = lf.server_rev
                   AND fa.via = 'human'
                 LIMIT 1)
         FROM live_forms lf
         LEFT JOIN form_delivery_receipts d
           ON d.thread_id = lf.thread_id
          AND d.artifact_id = lf.id
          AND d.server_rev = lf.server_rev
         WHERE lf.rn = 1",
    )?;
    let rows = stmt.query_map(params![ids_json], |r| {
        let thread_id: String = r.get(0)?;
        let artifact_id: String = r.get(1)?;
        let server_rev: u64 = r.get(2)?;
        let rec = if let Some(stage_raw) = r.get::<_, Option<String>>(3)? {
            let stage = DeliveryStage::parse(&stage_raw).ok_or(rusqlite::Error::InvalidQuery)?;
            DeliveryRecord {
                thread_id: thread_id.clone(),
                artifact_id,
                server_rev,
                stage,
                answered_at: r.get::<_, Option<i64>>(4)?.map(|v| v.max(0) as u64),
                delivered_at: r.get::<_, Option<i64>>(5)?.map(|v| v.max(0) as u64),
                delivered_to: r.get(6)?,
                delivered_to_handle: r.get(7)?,
                picked_up_at: r.get::<_, Option<i64>>(8)?.map(|v| v.max(0) as u64),
                picked_up_by: r.get(9)?,
                picked_up_by_handle: r.get(10)?,
                updated_at: r.get::<_, i64>(11)?.max(0) as u64,
            }
        } else {
            let event = match r.get::<_, Option<u64>>(13)? {
                Some(at) => DeliveryTransitionEvent::HumanSubmitted {
                    thread_id: thread_id.clone(),
                    artifact_id,
                    server_rev,
                    at,
                },
                None => DeliveryTransitionEvent::FormCreated {
                    thread_id: thread_id.clone(),
                    artifact_id,
                    server_rev,
                    at: r.get(12)?,
                },
            };
            transition_delivery(None, event).expect("a form starts a delivery")
        };
        Ok((thread_id, rec.to_view()))
    })?;
    let mut out = HashMap::new();
    for row in rows {
        let (tid, view) = row?;
        out.insert(tid, view);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::{rngs::StdRng, Rng, SeedableRng};

    #[test]
    fn form_consent_needs_explicit_true_on_every_confirm_field() {
        let ans = |v: serde_json::Value| -> BTreeMap<String, serde_json::Value> {
            serde_json::from_value(v).unwrap()
        };
        let choice = serde_json::json!({"fields":[{"type":"choice","id":"d","options":["Yes","No"]}]});
        let two = serde_json::json!({"fields":[{"type":"confirm","id":"a"},{"kind":"confirm","id":"b"}]});
        assert_eq!(form_consent(&choice, &ans(serde_json::json!({"d":"Yes"}))), FormConsent::NoConsent);
        assert_eq!(form_consent(&choice, &ans(serde_json::json!({"d":true}))), FormConsent::NoConsent);
        assert_eq!(form_consent(&two, &ans(serde_json::json!({"a":true,"b":true}))), FormConsent::Approved);
        assert_eq!(form_consent(&two, &ans(serde_json::json!({"a":true}))), FormConsent::NoConsent);
        assert_eq!(form_consent(&two, &ans(serde_json::json!({"a":true,"b":"true"}))), FormConsent::NoConsent);
        assert_eq!(form_consent(&two, &ans(serde_json::json!({"a":true,"b":false}))), FormConsent::Declined);
        assert_eq!(form_consent(&serde_json::Value::Null, &ans(serde_json::json!({"a":true}))), FormConsent::NoConsent);
        let mixed = serde_json::json!({"fields":[
            {"type":"text","id":"reason","required":true}, {"type":"confirm","id":"go"}
        ]});
        for missing in [serde_json::json!({"go":true}), serde_json::json!({"go":true,"reason":" "})] {
            assert_eq!(form_consent(&mixed, &ans(missing)), FormConsent::NoConsent);
        }
        assert_eq!(form_consent(&mixed, &ans(serde_json::json!({"go":false}))), FormConsent::Declined);
    }

    #[test]
    fn randomized_monotonic_delivery_property_fuzz() {
        let mut rng = StdRng::seed_from_u64(0x504F_5354_424F_5804);
        let agents = [
            ("agent-a", "amber-falcon"),
            ("agent-b", "cedar-heron"),
            ("agent-c", "slate-wren"),
        ];

        for seq in 0..2000u64 {
            let mut state: Option<DeliveryRecord> = None;
            let mut saw_human_submit = false;
            let mut locked_pickup: Option<(String, String)> = None;
            let mut clock = 1000u64;

            for _step in 0..24 {
                clock += rng.random_range(0..10);
                let prev_rank = state.as_ref().map(|r| r.stage.rank());
                let (pid, handle) = agents[rng.random_range(0..agents.len())];
                let ev = match rng.random_range(0..4) {
                    0 => DeliveryTransitionEvent::FormCreated {
                        thread_id: format!("t-{seq}"),
                        artifact_id: format!("a-{seq}"),
                        server_rev: 0,
                        at: clock,
                    },
                    1 => {
                        saw_human_submit = true;
                        DeliveryTransitionEvent::HumanSubmitted {
                            thread_id: format!("t-{seq}"),
                            artifact_id: format!("a-{seq}"),
                            server_rev: 1,
                            at: clock,
                        }
                    }
                    2 => DeliveryTransitionEvent::AgentDelivered {
                        target: DeliveryTarget::Current,
                        principal_id: pid.into(),
                        handle: handle.into(),
                        at: clock,
                    },
                    _ => DeliveryTransitionEvent::AgentPickedUp {
                        target: DeliveryTarget::Current,
                        principal_id: pid.into(),
                        handle: handle.into(),
                        at: clock,
                    },
                };

                state = transition_delivery(state, ev);
                let next_rank = state.as_ref().map(|r| r.stage.rank());

                if let (Some(pr), Some(nr)) = (prev_rank, next_rank) {
                    assert!(nr >= pr, "delivery stage regressed from {pr} to {nr}");
                }
                if let Some(ref rec) = state {
                    if !saw_human_submit {
                        assert_eq!(
                            rec.stage,
                            DeliveryStage::WaitingHuman,
                            "cannot leave WaitingHuman before HumanSubmitted"
                        );
                    }
                    if rec.stage == DeliveryStage::PickedUp {
                        let current_pickup = (
                            rec.picked_up_by.clone().expect("picked_up_by required"),
                            rec.picked_up_by_handle
                                .clone()
                                .expect("picked_up_by_handle required"),
                        );
                        if let Some(ref locked) = locked_pickup {
                            assert_eq!(
                                &current_pickup, locked,
                                "PickedUp provenance must remain immutable"
                            );
                        } else {
                            locked_pickup = Some(current_pickup);
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn shuffled_edits_replays_and_pickups_are_bound_to_the_current_answer() {
        use rand::seq::SliceRandom;
        use DeliveryTransitionEvent::*;
        let mut rng = StdRng::seed_from_u64(0xD311_7E42);
        let mut events = Vec::new();
        for rev in 1..=6 {
            events.push(if rev % 3 == 0 {
                FormCreated {
                    thread_id: "t".into(),
                    artifact_id: "a".into(),
                    server_rev: rev,
                    at: 1,
                }
            } else {
                HumanSubmitted {
                    thread_id: "t".into(),
                    artifact_id: "a".into(),
                    server_rev: rev,
                    at: 1,
                }
            });
            for id in ["a", "other"] {
                let target = DeliveryTarget::Answer {
                    artifact_id: id.into(),
                    server_rev: rev,
                };
                let worker = format!("{id}-{rev}");
                events.push(AgentDelivered {
                    target: target.clone(),
                    principal_id: worker.clone(),
                    handle: worker.clone(),
                    at: 1,
                });
                events.push(AgentPickedUp {
                    target,
                    principal_id: worker.clone(),
                    handle: worker,
                    at: 1,
                });
            }
        }
        for _ in 0..1000 {
            events.shuffle(&mut rng);
            let mut state: Option<DeliveryRecord> = None;
            for event in &events {
                let old = state.clone();
                state = transition_delivery(state, event.clone());
                match event {
                    FormCreated { server_rev, .. } | HumanSubmitted { server_rev, .. } => {
                        if old.as_ref().is_some_and(|r| r.server_rev >= *server_rev) {
                            assert_eq!(state, old);
                        } else {
                            let rec = state.as_ref().unwrap();
                            assert_eq!(rec.server_rev, *server_rev);
                            assert_eq!(
                                rec.stage,
                                if server_rev % 3 == 0 {
                                    DeliveryStage::WaitingHuman
                                } else {
                                    DeliveryStage::Sent
                                }
                            );
                            assert!(rec.picked_up_by.is_none() && rec.delivered_to.is_none());
                        }
                    }
                    AgentPickedUp { handle, .. } | AgentDelivered { handle, .. } => {
                        let matches = old.as_ref().is_some_and(|r| {
                            r.stage != DeliveryStage::WaitingHuman
                                && *handle == format!("a-{}", r.server_rev)
                        });
                        if !matches {
                            assert_eq!(state, old);
                        } else {
                            let min_stage = if matches!(event, AgentPickedUp { .. }) {
                                DeliveryStage::PickedUp
                            } else {
                                DeliveryStage::Delivered
                            };
                            assert_eq!(
                                state.as_ref().unwrap().stage,
                                old.unwrap().stage.max(min_stage)
                            );
                        }
                    }
                }
            }
        }
    }

    fn seed_legacy_answered_form(
        conn: &Connection,
        thread_id: &str,
        artifact_id: &str,
        payload_json: &str,
        answers_json: &str,
        answer_at: u64,
        agent_reply: Option<(&str, u64)>,
    ) {
        let mut rec = ThreadRecord::new(std::iter::empty());
        rec.state = ThreadState::Inbox;
        rec.approval.pending = true;
        rec.approval.approved_by = None;
        rec.clock = 100;
        let state_json = serde_json::to_string(&rec).unwrap();
        conn.execute(
            "INSERT INTO threads(id, slug, title, state_json, phase, created_at, updated_at)
             VALUES(?1, ?1, 'Legacy Form Thread', ?2, 'inbox', 100, 100)",
            params![thread_id, state_json],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO artifacts(id, slug, title, kind, private, current_rev, server_rev, thread_id, author, via, created_at, updated_at)
             VALUES(?1, ?1, 'Legacy Form', 'form', 1, 1, 1, ?2, 'agent-1', 'agent', 100, ?3)",
            params![artifact_id, thread_id, answer_at as i64],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO artifact_revisions(artifact_id, rev, title, body_text, payload_json, rendered_html, content_hash, author, via, created_at, private)
             VALUES(?1, 1, 'Legacy Form', '', ?2, NULL, 'hash', 'agent-1', 'agent', 100, 1)",
            params![artifact_id, payload_json],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO artifact_form_answers(artifact_id, artifact_rev, server_rev, via, principal_id, answers_json, created_at)
             VALUES(?1, 1, 1, 'human', 'owner', ?2, ?3)",
            params![artifact_id, answers_json, answer_at as i64],
        )
        .unwrap();
        if let Some((author, reply_at)) = agent_reply {
            conn.execute(
                "INSERT INTO messages(id, thread_id, via, author, kind, body, created_at)
                 VALUES(?1, ?2, 'agent', ?3, 'comment', 'Picked this up', ?4)",
                params![format!("msg-{thread_id}"), thread_id, author, reply_at as i64],
            )
            .unwrap();
        }
    }

    fn add_second_form(conn: &Connection) {
        conn.execute_batch(
            "INSERT INTO artifacts(id, slug, title, kind, private, current_rev, server_rev, thread_id, author, via, created_at, updated_at)
             VALUES('b', 'b', 'New form', 'form', 1, 1, 0, 't', 'owner', 'human', 110, 110);
             INSERT INTO artifact_revisions(artifact_id, rev, title, body_text, payload_json, content_hash, author, via, created_at, private)
             VALUES('b', 1, 'New form', '', '{}', 'hash', 'owner', 'human', 110, 1);",
        ).unwrap();
        sync_form_delivery_on_conn(conn, "t", "b").unwrap();
    }

    #[test]
    fn receipt_reconciliation_old_pickup_preserves_first_delivery_and_owner() {
        for prior_pickup in [false, true] {
            let mut store = Store::open_in_memory(postbox_core::Config::default()).unwrap();
            seed_legacy_answered_form(&store.conn, "t", "a", "{}", "{}", 100, None);
            store.mark_delivery_delivered("t", "a", 1, "alice", "reader", 101).unwrap();
            if prior_pickup {
                store.mark_delivery_picked_up("t", "bob", "worker", 102).unwrap();
            }
            let conn = &store.conn;
            add_second_form(conn);
            // A rollback binary reconstructs A from its answer, then records a direct pickup.
            conn.execute_batch(
                "UPDATE artifacts SET trashed_at = 111 WHERE id = 'b';
                 UPDATE form_deliveries SET artifact_id='a', server_rev=1, stage='picked_up',
                    answered_at=100, picked_up_by='carol', picked_up_by_handle='other',
                    picked_up_at=112, updated_at=112 WHERE thread_id='t';",
            ).unwrap();
            init_schema(conn).unwrap();
            let rec = load_record(conn, "t").unwrap().unwrap();
            assert_eq!(rec.delivered_to.as_deref(), Some("alice"));
            assert_eq!(rec.delivered_to_handle.as_deref(), Some("reader"));
            assert_eq!(rec.delivered_at, Some(101));
            let owner = if prior_pickup { "bob" } else { "carol" };
            assert_eq!(rec.picked_up_by.as_deref(), Some(owner));
            let row: (String, String) = conn.query_row(
                "SELECT delivered_to, picked_up_by FROM form_deliveries WHERE thread_id='t'",
                [], |r| Ok((r.get(0)?, r.get(1)?)),
            ).unwrap();
            assert_eq!(row, ("alice".to_owned(), owner.to_owned()));
        }
    }

    #[test]
    fn receipt_reconciliation_direct_purge_projects_the_remaining_form() {
        let mut store = Store::open_in_memory(postbox_core::Config::default()).unwrap();
        seed_legacy_answered_form(&store.conn, "t", "a", "{}", "{}", 100, None);
        store.mark_delivery_picked_up("t", "bob", "worker", 101).unwrap();
        let row = legacy_row(&store.conn);
        add_second_form(&store.conn);
        store.purge_artifact("b", true, "owner", 112).unwrap();
        assert_eq!(legacy_row(&store.conn), row);
    }

    #[test]
    fn receipt_regression_rollback_switch_reconciles_the_live_row_on_upgrade() {
        let store = Store::open_in_memory(postbox_core::Config::default()).unwrap();
        let conn = &store.conn;
        seed_legacy_answered_form(conn, "t", "a", "{}", "{}", 100, None);
        sync_form_delivery_on_conn(conn, "t", "a").unwrap();
        let first = legacy_row(conn);
        add_second_form(conn);
        // A rollback binary changes visibility without synchronizing the live row.
        conn.execute_batch("UPDATE artifacts SET trashed_at = 111 WHERE id = 'b';").unwrap();
        init_schema(conn).unwrap();
        assert_eq!(legacy_row(conn), first);
        conn.execute_batch("UPDATE form_deliveries SET stage='picked_up', picked_up_by='worker',
            picked_up_by_handle='reader', picked_up_at=112, updated_at=112 WHERE thread_id='t';").unwrap();
        init_schema(conn).unwrap();
        let after = load_record(conn, "t").unwrap().unwrap();
        assert_eq!(after.picked_up_by.as_deref(), Some("worker"));
        assert_eq!(after.stage, DeliveryStage::PickedUp);
    }

    #[test]
    fn receipt_regression_inactive_form_still_reserves_its_agent_handle() {
        let mut store = Store::open_in_memory(postbox_core::Config::default()).unwrap();
        seed_legacy_answered_form(&store.conn, "t", "a", "{}", "{}", 100, None);
        let pid = "tok::reader-1111@host-a";
        let handle = store.upsert_agent_handle(pid, None, 101).unwrap();
        store.mark_delivery_delivered("t", "a", 1, pid, &handle, 102).unwrap();
        add_second_form(&store.conn);
        assert!(!crate::forum::is_handle_unreferenced_on_conn(&store.conn, pid, &handle).unwrap());
        assert_eq!(store.prune_unreferenced_ephemeral_handles(&Default::default(), 1, 200).unwrap(), 0);
        store.trash_artifact("b", "owner", 201, 3600).unwrap();
        let restored = load_record(&store.conn, "t").unwrap().unwrap();
        assert_eq!(restored.stage, DeliveryStage::Delivered);
        assert_eq!(restored.delivered_to_handle, Some(handle));
    }

    fn legacy_row(conn: &Connection) -> String {
        conn.query_row(
            "SELECT json_array(thread_id, artifact_id, server_rev, stage, answered_at, delivered_at,
                    delivered_to, delivered_to_handle, picked_up_at, picked_up_by, picked_up_by_handle, updated_at)
             FROM form_deliveries WHERE thread_id = 't'",
            [],
            |r| r.get(0),
        ).unwrap()
    }

    #[test]
    fn receipt_regression_switch_preserves_delivery_and_pickup_through_restart() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("switch.db");
        let mut store = Store::open(&db, postbox_core::Config::default()).unwrap();
        seed_legacy_answered_form(&store.conn, "t", "a", "{}", "{}", 100, None);
        store.mark_delivery_delivered("t", "a", 1, "first", "reader", 101).unwrap();
        store.mark_delivery_picked_up("t", "second", "worker", 102).unwrap();
        let first = load_record(&store.conn, "t").unwrap().unwrap();
        let row = legacy_row(&store.conn);
        add_second_form(&store.conn);
        let second = legacy_row(&store.conn);
        assert_ne!(row, second);
        drop(store);
        let mut store = Store::open(&db, postbox_core::Config::default()).unwrap();
        store.trash_artifact("b", "owner", 111, 3600).unwrap();
        assert_eq!(load_record(&store.conn, "t").unwrap(), Some(first));
        assert_eq!(legacy_row(&store.conn), row);
        store.restore_artifact("b", "owner", 112).unwrap();
        assert_eq!(legacy_row(&store.conn), second);
        assert_eq!(store.conn.query_row("SELECT COUNT(*) FROM form_deliveries", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
    }

    #[test]
    fn receipt_regression_migrates_legacy_rows_once_without_changing_the_rollback_table() {
        let store = Store::open_in_memory(postbox_core::Config::default()).unwrap();
        let conn = &store.conn;
        seed_legacy_answered_form(conn, "t", "a", "{}", "{}", 100, None);
        conn.execute_batch(
            "DROP TABLE IF EXISTS form_delivery_receipts;
             INSERT INTO form_deliveries(thread_id, artifact_id, server_rev, stage, answered_at,
                 delivered_at, delivered_to, delivered_to_handle, picked_up_at, picked_up_by, picked_up_by_handle, updated_at)
             VALUES('t', 'a', 1, 'picked_up', 100, 101, 'first', 'reader', 102, 'second', 'worker', 102);",
        ).unwrap();
        let row = legacy_row(conn);
        for _ in 0..2 {
            init_schema(conn).unwrap();
            let columns: String = conn.query_row(
                "SELECT group_concat(name || ':' || pk, ',' ORDER BY cid) FROM pragma_table_info('form_deliveries')",
                [], |r| r.get(0),
            ).unwrap();
            assert_eq!(columns, "thread_id:1,artifact_id:0,server_rev:0,stage:0,answered_at:0,delivered_at:0,delivered_to:0,delivered_to_handle:0,picked_up_at:0,picked_up_by:0,picked_up_by_handle:0,updated_at:0");
            assert_eq!(legacy_row(conn), row);
            let (count, receipt): (i64, String) = conn.query_row(
                "SELECT COUNT(*), json_array(thread_id, artifact_id, server_rev, stage, answered_at, delivered_at,
                    delivered_to, delivered_to_handle, picked_up_at, picked_up_by, picked_up_by_handle, updated_at)
                 FROM form_delivery_receipts", [], |r| Ok((r.get(0)?, r.get(1)?)),
            ).unwrap();
            assert_eq!(count, 1);
            assert_eq!(receipt, row);
        }
    }

    #[test]
    fn receipt_regression_legacy_reask_at_the_answer_second_stays_pending() {
        let store = Store::open_in_memory(postbox_core::Config::default()).unwrap();
        seed_legacy_answered_form(&store.conn, "t", "a",
            r#"{"fields":[{"type":"confirm","id":"go","label":"Go?"}]}"#, r#"{"go":true}"#, 100, None);
        store.conn.execute_batch(
            r#"INSERT INTO audit(at, thread_id, via, actor, action, detail)
               VALUES(100, 't', 'agent', 'worker', 'command', '{"cmd":"agent_ask_human"}')"#,
        ).unwrap();
        assert_eq!(backfill_answered_forms(&store.conn).unwrap(), 1);
        let record = store.get_thread("t").unwrap().record;
        assert!(record.approval.pending);
        assert_eq!(record.approval.approved_by, None);
        assert_eq!(record.state, ThreadState::Inbox);
    }

    #[test]
    fn only_a_live_form_can_receive_an_acknowledgment() {
        let mut store = Store::open_in_memory(postbox_core::Config::default()).unwrap();
        seed_legacy_answered_form(&store.conn, "t", "a", "{}", "{}", 100, None);
        sync_form_delivery_on_conn(&store.conn, "t", "a").unwrap();
        store.trash_artifact("a", "owner", 101, 3600).unwrap();
        assert!(store.get_delivery("t").unwrap().is_none());
        assert!(store
            .mark_delivery_delivered("t", "a", 1, "worker", "worker", 102)
            .unwrap()
            .is_none());
        store.restore_artifact("a", "owner", 103).unwrap();
        assert_eq!(
            store.get_delivery("t").unwrap().unwrap().stage,
            DeliveryStage::Sent
        );
    }

    #[test]
    fn unversioned_pickup_migrates_only_when_the_answer_is_unambiguous() {
        let store = Store::open_in_memory(postbox_core::Config::default()).unwrap();
        let conn = &store.conn;
        conn.execute_batch("ALTER TABLE form_deliveries DROP COLUMN server_rev")
            .unwrap();
        for id in ["single", "edited", "republished"] {
            seed_legacy_answered_form(conn, id, id, "{}", "{}", 100, None);
            conn.execute(
                "INSERT INTO form_deliveries(thread_id, artifact_id, stage, answered_at,
                    picked_up_by_handle, updated_at) VALUES(?1, ?1, 'picked_up', 100, 'worker', 100)",
                [id],
            ).unwrap();
        }
        conn.execute_batch(
            "UPDATE artifacts SET server_rev = 2 WHERE id IN ('edited', 'republished');
             UPDATE artifacts SET current_rev = 2 WHERE id = 'republished';
             INSERT INTO artifact_form_answers(artifact_id, artifact_rev, server_rev, via, principal_id, answers_json, created_at)
             VALUES('edited', 1, 2, 'human', 'owner', '{}', 100);",
        ).unwrap();
        for _ in 0..2 {
            init_schema(conn).unwrap();
            let single = store.get_delivery("single").unwrap().unwrap();
            assert_eq!(
                (single.stage, single.server_rev),
                (DeliveryStage::PickedUp, 1)
            );
            assert_eq!(single.picked_up_by_handle.as_deref(), Some("worker"));
            for (id, stage) in [
                ("edited", DeliveryStage::Sent),
                ("republished", DeliveryStage::WaitingHuman),
            ] {
                let view = store.get_delivery(id).unwrap().unwrap();
                assert_eq!((view.stage, view.server_rev), (stage, 2));
                assert!(view.picked_up_by_handle.is_none());
            }
        }
    }

    #[test]
    fn backfill_answered_forms_handles_sent_picked_up_rejected_confirm_and_idempotency() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("legacy_backfill.db");

        // Initialize schema, then insert pre-v0.4.0 rows directly (no `form_deliveries` rows).
        {
            let store = Store::open(&db_path, postbox_core::Config::default()).unwrap();
            let conn = &store.conn;

            // 1. Answered form with no agent reply -> approval cleared, waiting_agent, stage = sent.
            seed_legacy_answered_form(
                conn,
                "thr-sent",
                "art-sent",
                r#"{"fields":[{"type":"confirm","id":"go","label":"Proceed?","required":true}]}"#,
                r#"{"go":true}"#,
                500,
                None,
            );

            // 2. Answered form with subsequent agent reply -> approval cleared, waiting_agent, stage = picked_up.
            seed_legacy_answered_form(
                conn,
                "thr-picked",
                "art-picked",
                r#"{"fields":[{"type":"text","id":"note","label":"Note"}]}"#,
                r#"{"note":"looks good"}"#,
                600,
                Some(("agent-server::crucible-soak@devhost", 615)),
            );

            // 3. Answered form with confirm = false -> NOT approved, stays inbox, delivery backfilled as sent.
            seed_legacy_answered_form(
                conn,
                "thr-rejected",
                "art-rejected",
                r#"{"fields":[{"kind":"confirm","id":"ship","label":"Ship?"}]}"#,
                r#"{"ship":false}"#,
                700,
                None,
            );
        }

        // Reopen triggers automatic backfill migration.
        let store = Store::open(&db_path, postbox_core::Config::default()).unwrap();

        let t_sent = store.get_thread("thr-sent").unwrap();
        assert!(!t_sent.record.approval.pending);
        // Backfill closes the stale gate but never grants consent.
        assert_eq!(t_sent.record.approval.approved_by, None);
        assert_eq!(
            t_sent.record.state,
            ThreadState::WaitingAgent { target: Target::Any }
        );
        let d_sent = t_sent.delivery.expect("sent delivery backfilled");
        assert_eq!(d_sent.stage, DeliveryStage::Sent);
        assert_eq!(d_sent.updated_at, 500);

        let t_picked = store.get_thread("thr-picked").unwrap();
        assert!(!t_picked.record.approval.pending);
        assert_eq!(t_picked.record.approval.approved_by, None);
        assert_eq!(
            t_picked.record.state,
            ThreadState::WaitingAgent { target: Target::Any }
        );
        let d_picked = t_picked.delivery.expect("picked_up delivery backfilled");
        assert_eq!(d_picked.stage, DeliveryStage::PickedUp);
        assert_eq!(d_picked.updated_at, 615);
        assert_eq!(
            d_picked.picked_up_by_handle.as_deref(),
            Some("crucible-soak")
        );

        let t_rej = store.get_thread("thr-rejected").unwrap();
        assert!(t_rej.record.approval.pending);
        assert_eq!(t_rej.record.approval.approved_by, None);
        assert_eq!(t_rej.record.state, ThreadState::Inbox);
        let d_rej = t_rej.delivery.expect("rejected form delivery backfilled");
        assert_eq!(d_rej.stage, DeliveryStage::Sent);

        // Second run is 100% idempotent (zero changes).
        assert_eq!(backfill_answered_forms(&store.conn).unwrap(), 0);
        drop(store);
        let reopened = Store::open(&db_path, postbox_core::Config::default()).unwrap();
        assert_eq!(backfill_answered_forms(&reopened.conn).unwrap(), 0);
    }

    #[test]
    fn delivery_init_schema_and_backfill_are_concurrent_safe_under_begin_immediate() {
        use crate::tests::{assert_in_immediate, trace_migration};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.db");
        let store = Store::open(&path, postbox_core::Config::default()).unwrap();
        store.conn.execute_batch("ALTER TABLE form_deliveries DROP COLUMN server_rev").unwrap();
        seed_legacy_answered_form(&store.conn, "t", "a", "{}", "{}", 500, Some(("worker", 510)));
        let start = std::sync::Barrier::new(2);
        let results = std::thread::scope(|scope| {
            let workers = [0, 1].map(|_| scope.spawn(|| {
                let conn = Connection::open(&path).unwrap();
                start.wait();
                let init = trace_migration(&conn, || init_schema(&conn).unwrap());
                let mut count = 0;
                let backfill = trace_migration(&conn, || count = backfill_answered_forms(&conn).unwrap());
                (init, backfill, count)
            }));
            workers.map(|w| w.join().unwrap())
        });
        assert_eq!(results.iter().map(|r| r.2).sum::<usize>(), 1);
        for (init, backfill, count) in results {
            if init.iter().any(|s| s.starts_with("ALTER TABLE FORM_DELIVERIES")) {
                assert_in_immediate(&init, "ALTER TABLE FORM_DELIVERIES");
                let start = init.iter().position(|s| s == "BEGIN IMMEDIATE").unwrap();
                assert_in_immediate(&init[start..], "SELECT EXISTS(SELECT 1 FROM PRAGMA_TABLE_INFO");
            }
            if count == 1 {
                for query in ["SELECT DISTINCT T.ID", "SELECT A.ID, FA.ANSWERS_JSON", "SELECT PAYLOAD_JSON",
                              "SELECT AUTHOR, CREATED_AT", "UPDATE THREADS", "INSERT INTO FORM_DELIVERIES"] {
                    assert_in_immediate(&backfill, query);
                }
            }
        }
        let delivery = store.get_delivery("t").unwrap().unwrap();
        assert_eq!((delivery.stage, delivery.server_rev), (DeliveryStage::PickedUp, 1));
        let sql = trace_migration(&store.conn, || {
            init_schema(&store.conn).unwrap();
            assert_eq!(backfill_answered_forms(&store.conn).unwrap(), 0);
        });
        assert!(!sql.iter().any(|s| s.starts_with("BEGIN")));
    }

    #[test]
    fn r1_l1_init_schema_and_backfill_use_begin_immediate_transactions() {
        use std::cell::RefCell;

        thread_local! {
            static BEGINS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
        }
        fn trace_begin(ev: rusqlite::trace::TraceEvent<'_>) {
            if let rusqlite::trace::TraceEvent::Stmt(_, sql) = ev {
                let upper = sql.trim().to_ascii_uppercase();
                if upper.starts_with("BEGIN") {
                    BEGINS.with(|b| b.borrow_mut().push(upper));
                }
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("l1_begin_immediate.db");
        {
            let store = Store::open(&db_path, postbox_core::Config::default()).unwrap();
            // Drop and recreate form_deliveries WITHOUT `server_rev` to trigger legacy migration in init_schema.
            store
                .conn
                .execute_batch(
                    "DROP TABLE form_deliveries;
                     CREATE TABLE form_deliveries (
                         thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
                         artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
                         stage TEXT NOT NULL,
                         answered_at INTEGER,
                         delivered_at INTEGER,
                         delivered_to TEXT,
                         delivered_to_handle TEXT,
                         picked_up_at INTEGER,
                         picked_up_by TEXT,
                         picked_up_by_handle TEXT,
                         updated_at INTEGER NOT NULL
                     );",
                )
                .unwrap();
            seed_legacy_answered_form(
                &store.conn,
                "thr-l1",
                "art-l1",
                r#"{"fields":[{"type":"confirm","id":"go","label":"Go?","required":true}]}"#,
                r#"{"go":true}"#,
                500,
                None,
            );
        }

        let conn = rusqlite::Connection::open(&db_path).unwrap();
        BEGINS.with(|b| b.borrow_mut().clear());
        conn.trace_v2(
            rusqlite::trace::TraceEventCodes::SQLITE_TRACE_STMT,
            Some(trace_begin),
        );

        init_schema(&conn).unwrap();
        let init_begins = BEGINS.with(|b| std::mem::take(&mut *b.borrow_mut()));
        assert!(
            init_begins.iter().any(|s| s.starts_with("BEGIN IMMEDIATE")),
            "L1: delivery::init_schema must use BEGIN IMMEDIATE, saw: {init_begins:?}"
        );
        assert!(
            !init_begins.iter().any(|s| s == "BEGIN" || s.starts_with("BEGIN DEFERRED")),
            "L1: delivery::init_schema must not use DEFERRED transaction, saw: {init_begins:?}"
        );

        assert_eq!(backfill_answered_forms(&conn).unwrap(), 1);
        let backfill_begins = BEGINS.with(|b| std::mem::take(&mut *b.borrow_mut()));
        assert!(
            backfill_begins
                .iter()
                .any(|s| s.starts_with("BEGIN IMMEDIATE")),
            "L1: delivery::backfill_answered_forms must use BEGIN IMMEDIATE, saw: {backfill_begins:?}"
        );
        assert!(
            !backfill_begins
                .iter()
                .any(|s| s == "BEGIN" || s.starts_with("BEGIN DEFERRED")),
            "L1: delivery::backfill_answered_forms must not use DEFERRED transaction, saw: {backfill_begins:?}"
        );
    }

    #[test]
    fn backfill_never_auto_approves_new_forms_pending_ask_human_or_malformed_json() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("backfill-safety.db");

        {
            let store = Store::open(&db_path, postbox_core::Config::default()).unwrap();
            let conn = &store.conn;

            // Case 1 (Critical #1): Thread has answered Form A, then Form B (`waiting_human`)
            // and `approval.pending = true` on restart -> MUST remain pending in Inbox.
            seed_legacy_answered_form(
                conn,
                "thr-second-form",
                "art-form-a",
                r#"{"fields":[{"type":"confirm","id":"ok","label":"OK?"}]}"#,
                r#"{"ok":true}"#,
                1000,
                None,
            );
            // Simulate Form B published with `form_deliveries` set to `waiting_human`.
            conn.execute(
                "INSERT INTO artifacts(id, slug, title, kind, private, current_rev, server_rev, thread_id, author, via, created_at, updated_at)
                 VALUES('art-form-b', 'form-b', 'Form B', 'form', 1, 1, 1, 'thr-second-form', 'agent-1', 'agent', 1100, 1100)",
                [],
            )
            .unwrap();
            sync_form_delivery_on_conn(conn, "thr-second-form", "art-form-b").unwrap();

            // Case 2 (High #2): Malformed payload_json with confirm:false answer -> MUST fail closed!
            seed_legacy_answered_form(
                conn,
                "thr-malformed",
                "art-malformed",
                "{bad json",
                r#"{"ship":false}"#,
                1200,
                None,
            );

            // Case 3 (Critical #1 variant): Legacy thread with no form_deliveries row,
            // answered at t=1300, then agent issued `agent_ask_human` at t=1400 -> MUST stay pending!
            seed_legacy_answered_form(
                conn,
                "thr-reasked",
                "art-reasked",
                r#"{"fields":[{"type":"confirm","id":"ok","label":"OK?"}]}"#,
                r#"{"ok":true}"#,
                1300,
                None,
            );
            conn.execute(
                "INSERT INTO audit(at, thread_id, via, actor, action, detail)
                 VALUES(1400, 'thr-reasked', 'agent', 'worker', 'command', '{\"cmd\":\"agent_ask_human\"}')",
                [],
            )
            .unwrap();
        }

        let reopened = Store::open(&db_path, postbox_core::Config::default()).unwrap();

        let t_second = reopened.get_thread("thr-second-form").unwrap();
        assert!(
            t_second.record.approval.pending,
            "second unanswered form must stay pending across restart"
        );
        assert_eq!(t_second.record.approval.approved_by, None);
        assert_eq!(t_second.record.state, ThreadState::Inbox);
        assert_eq!(
            t_second.delivery.unwrap().stage,
            DeliveryStage::WaitingHuman
        );

        let t_bad = reopened.get_thread("thr-malformed").unwrap();
        assert!(
            t_bad.record.approval.pending,
            "malformed payload_json must fail closed and stay pending"
        );
        assert_eq!(t_bad.record.approval.approved_by, None);

        let t_reasked = reopened.get_thread("thr-reasked").unwrap();
        assert!(
            t_reasked.record.approval.pending,
            "subsequent agent_ask_human after old answer must stay pending"
        );
        assert_eq!(t_reasked.record.approval.approved_by, None);
    }
}
