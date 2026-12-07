//! Closed, monotonic form-delivery state machine and SQLite persistence.
//!
//! Lifecycle: `WaitingHuman` -> `Sent` -> `Delivered` -> `PickedUp`
//! enforced through a single pure transition function [`transition_delivery`].

use std::collections::BTreeMap;

use postbox_core::{Target, ThreadRecord, ThreadState};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};

use crate::{Store, StoreError};

pub const FORM_DELIVERIES_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS form_deliveries (
    thread_id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL,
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
"#;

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
    pub updated_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered_to_handle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picked_up_by_handle: Option<String>,
}

/// Closed event set accepted by [`transition_delivery`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeliveryTransitionEvent {
    FormCreated {
        thread_id: String,
        artifact_id: String,
        at: u64,
    },
    HumanSubmitted {
        thread_id: String,
        artifact_id: String,
        at: u64,
    },
    AgentDelivered {
        principal_id: String,
        handle: String,
        at: u64,
    },
    AgentPickedUp {
        principal_id: String,
        handle: String,
        at: u64,
    },
}

/// Single pure monotonic transition function for form delivery tracking.
///
/// Guarantees:
/// - Stages never regress (`WaitingHuman < Sent < Delivered < PickedUp`).
/// - `AgentDelivered` and `AgentPickedUp` cannot fire before `HumanSubmitted`.
/// - Once `PickedUp`, subsequent events never alter stage or pickup provenance.
pub fn transition_delivery(
    current: Option<DeliveryRecord>,
    event: DeliveryTransitionEvent,
) -> Option<DeliveryRecord> {
    match (current, event) {
        (
            None,
            DeliveryTransitionEvent::FormCreated {
                thread_id,
                artifact_id,
                at,
            },
        ) => Some(DeliveryRecord {
            thread_id,
            artifact_id,
            stage: DeliveryStage::WaitingHuman,
            answered_at: None,
            delivered_at: None,
            delivered_to: None,
            delivered_to_handle: None,
            picked_up_at: None,
            picked_up_by: None,
            picked_up_by_handle: None,
            updated_at: at,
        }),
        (
            Some(existing),
            DeliveryTransitionEvent::FormCreated {
                thread_id,
                artifact_id,
                at,
            },
        ) => {
            if existing.artifact_id != artifact_id {
                Some(DeliveryRecord {
                    thread_id,
                    artifact_id,
                    stage: DeliveryStage::WaitingHuman,
                    answered_at: None,
                    delivered_at: None,
                    delivered_to: None,
                    delivered_to_handle: None,
                    picked_up_at: None,
                    picked_up_by: None,
                    picked_up_by_handle: None,
                    updated_at: at.max(existing.updated_at),
                })
            } else {
                Some(existing)
            }
        }
        (
            None,
            DeliveryTransitionEvent::HumanSubmitted {
                thread_id,
                artifact_id,
                at,
            },
        ) => Some(DeliveryRecord {
            thread_id,
            artifact_id,
            stage: DeliveryStage::Sent,
            answered_at: Some(at),
            delivered_at: None,
            delivered_to: None,
            delivered_to_handle: None,
            picked_up_at: None,
            picked_up_by: None,
            picked_up_by_handle: None,
            updated_at: at,
        }),
        (
            Some(mut rec),
            DeliveryTransitionEvent::HumanSubmitted {
                thread_id,
                artifact_id,
                at,
            },
        ) => {
            if rec.artifact_id != artifact_id {
                Some(DeliveryRecord {
                    thread_id,
                    artifact_id,
                    stage: DeliveryStage::Sent,
                    answered_at: Some(at),
                    delivered_at: None,
                    delivered_to: None,
                    delivered_to_handle: None,
                    picked_up_at: None,
                    picked_up_by: None,
                    picked_up_by_handle: None,
                    updated_at: at.max(rec.updated_at),
                })
            } else {
                if rec.stage <= DeliveryStage::Sent {
                    rec.stage = DeliveryStage::Sent;
                    rec.answered_at = Some(at);
                    rec.updated_at = at.max(rec.updated_at);
                }
                Some(rec)
            }
        }
        (
            Some(mut rec),
            DeliveryTransitionEvent::AgentDelivered {
                principal_id,
                handle,
                at,
            },
        ) => {
            if rec.stage == DeliveryStage::Sent {
                rec.stage = DeliveryStage::Delivered;
                rec.delivered_at = Some(at);
                rec.delivered_to = Some(principal_id);
                rec.delivered_to_handle = Some(handle);
                rec.updated_at = at.max(rec.updated_at);
            }
            Some(rec)
        }
        (
            Some(mut rec),
            DeliveryTransitionEvent::AgentPickedUp {
                principal_id,
                handle,
                at,
            },
        ) => {
            if matches!(rec.stage, DeliveryStage::Sent | DeliveryStage::Delivered) {
                rec.stage = DeliveryStage::PickedUp;
                rec.picked_up_at = Some(at);
                rec.picked_up_by = Some(principal_id);
                rec.picked_up_by_handle = Some(handle);
                rec.updated_at = at.max(rec.updated_at);
            }
            Some(rec)
        }
        (None, DeliveryTransitionEvent::AgentDelivered { .. })
        | (None, DeliveryTransitionEvent::AgentPickedUp { .. }) => None,
    }
}

pub fn init_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(FORM_DELIVERIES_SCHEMA)?;
    Ok(())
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
/// Clears stale `approval.pending` (unless any `confirm` field is `false`), moves
/// legacy `inbox` threads to `waiting_agent`, and backfills missing `form_deliveries`
/// rows (`picked_up` if an agent replied at/after the answer timestamp, otherwise `sent`).
/// Returns the number of threads modified (`0` when already migrated).
pub fn backfill_answered_forms(conn: &Connection) -> Result<usize, StoreError> {
    struct Candidate {
        thread_id: String,
        record: ThreadRecord,
        current_phase: String,
    }

    // Only backfill truly unmigrated pre-v0.4.0 threads (those with NO `form_deliveries` row).
    // Once a thread participates in v0.4.0+ delivery tracking, its live state machine owns approvals.
    let candidates: Vec<Candidate> = {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT t.id, t.state_json, t.phase
             FROM threads t
             JOIN artifacts a ON a.thread_id = t.id
               AND a.kind = 'form'
               AND a.trashed_at IS NULL
             JOIN artifact_form_answers fa ON fa.artifact_id = a.id
               AND fa.via = 'human'
             WHERE t.trashed_at IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM form_deliveries fd WHERE fd.thread_id = t.id
               )
             ORDER BY t.id ASC",
        )?;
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

    if candidates.is_empty() {
        return Ok(0);
    }

    struct DeliveryBackfill {
        artifact_id: String,
        answered_at: u64,
        agent_reply: Option<(String, u64)>,
    }

    struct WorkItem {
        thread_id: String,
        thread_update: Option<(String, &'static str)>,
        delivery_insert: Option<DeliveryBackfill>,
    }

    let mut work_items = Vec::new();
    for mut cand in candidates {
        let latest_answer: Option<(String, String, i64)> = conn
            .query_row(
                "SELECT a.id, fa.answers_json, fa.created_at
                 FROM artifacts a
                 JOIN artifact_form_answers fa ON fa.artifact_id = a.id
                 WHERE a.thread_id = ?1
                   AND a.kind = 'form'
                   AND a.trashed_at IS NULL
                   AND fa.via = 'human'
                 ORDER BY fa.created_at DESC, fa.id DESC
                 LIMIT 1",
                params![cand.thread_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((artifact_id, answers_json, fa_created_at_raw)) = latest_answer else {
            continue;
        };
        let fa_created_at = fa_created_at_raw.max(0) as u64;

        // Verify no newer non-trashed form artifact was published after this answered form.
        let latest_form_id: Option<String> = conn
            .query_row(
                "SELECT id
                 FROM artifacts
                 WHERE thread_id = ?1
                   AND kind = 'form'
                   AND trashed_at IS NULL
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT 1",
                params![cand.thread_id],
                |r| r.get(0),
            )
            .optional()?;
        let is_latest_form = latest_form_id.as_deref() == Some(artifact_id.as_str());

        // Verify no `agent_ask_human` command was issued after this answer.
        let asked_after_answer: bool = conn
            .query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM audit
                    WHERE thread_id = ?1
                      AND action = 'command'
                      AND detail LIKE '%\"agent_ask_human\"%'
                      AND at > ?2
                 )",
                params![cand.thread_id, fa_created_at_raw],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0)
            != 0;

        let payload_raw: Option<String> = conn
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
        let can_approve = match (parsed_payload, parsed_answers) {
            (Some(payload), Some(answers)) => {
                is_latest_form && !asked_after_answer && !form_has_rejected_confirm(&payload, &answers)
            }
            _ => false,
        };

        let thread_update = if can_approve {
            let mut changed = false;
            if cand.record.approval.pending || cand.record.approval.approved_by.is_none() {
                cand.record.approval.pending = false;
                cand.record.approval.approved_by = Some("human".to_string());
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

        let delivery_insert = if is_latest_form {
            let earliest_agent_msg: Option<(String, i64)> = conn
                .query_row(
                    "SELECT author, created_at
                     FROM messages
                     WHERE thread_id = ?1
                       AND via = 'agent'
                       AND created_at >= ?2
                     ORDER BY created_at ASC, rowid ASC
                     LIMIT 1",
                    params![cand.thread_id, fa_created_at_raw],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let agent_reply =
                earliest_agent_msg.map(|(author, at)| (author, at.max(0) as u64));
            Some(DeliveryBackfill {
                artifact_id,
                answered_at: fa_created_at,
                agent_reply,
            })
        } else {
            None
        };

        if thread_update.is_some() || delivery_insert.is_some() {
            work_items.push(WorkItem {
                thread_id: cand.thread_id,
                thread_update,
                delivery_insert,
            });
        }
    }

    if work_items.is_empty() {
        return Ok(0);
    }

    let tx = conn.unchecked_transaction()?;
    let mut modified = 0usize;
    for item in work_items {
        if let Some((next_json, next_phase)) = item.thread_update {
            tx.execute(
                "UPDATE threads SET state_json = ?1, phase = ?2 WHERE id = ?3",
                params![next_json, next_phase, item.thread_id],
            )?;
        }
        if let Some(DeliveryBackfill {
            artifact_id,
            answered_at,
            agent_reply,
        }) = item.delivery_insert
        {
            let rec = match agent_reply {
                Some((author, msg_at)) => {
                    let handle =
                        crate::forum::ensure_handle_on_conn(&tx, &author, "agent", msg_at)?;
                    DeliveryRecord {
                        thread_id: item.thread_id.clone(),
                        artifact_id,
                        stage: DeliveryStage::PickedUp,
                        answered_at: Some(answered_at),
                        delivered_at: None,
                        delivered_to: None,
                        delivered_to_handle: None,
                        picked_up_at: Some(msg_at),
                        picked_up_by: Some(author),
                        picked_up_by_handle: Some(handle),
                        updated_at: msg_at,
                    }
                }
                None => DeliveryRecord {
                    thread_id: item.thread_id.clone(),
                    artifact_id,
                    stage: DeliveryStage::Sent,
                    answered_at: Some(answered_at),
                    delivered_at: None,
                    delivered_to: None,
                    delivered_to_handle: None,
                    picked_up_at: None,
                    picked_up_by: None,
                    picked_up_by_handle: None,
                    updated_at: answered_at,
                },
            };
            upsert_record(&tx, &rec)?;
        }
        modified += 1;
    }
    tx.commit()?;
    Ok(modified)
}

/// Initialize a `WaitingHuman` form delivery row inside an active transaction,
/// or reset it when a newer distinct form artifact is published to the same thread.
pub(crate) fn init_form_delivery_on_conn(
    conn: &Connection,
    thread_id: &str,
    artifact_id: &str,
    now: u64,
) -> Result<(), rusqlite::Error> {
    conn.execute(
        "INSERT INTO form_deliveries(
            thread_id, artifact_id, stage, answered_at, delivered_at,
            delivered_to, delivered_to_handle, picked_up_at, picked_up_by,
            picked_up_by_handle, updated_at
         ) VALUES (?1, ?2, ?3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?4)
         ON CONFLICT(thread_id) DO UPDATE SET
            artifact_id = excluded.artifact_id,
            stage = excluded.stage,
            answered_at = NULL,
            delivered_at = NULL,
            delivered_to = NULL,
            delivered_to_handle = NULL,
            picked_up_at = NULL,
            picked_up_by = NULL,
            picked_up_by_handle = NULL,
            updated_at = CASE WHEN excluded.updated_at > form_deliveries.updated_at
                              THEN excluded.updated_at
                              ELSE form_deliveries.updated_at END
         WHERE form_deliveries.artifact_id != excluded.artifact_id",
        params![
            thread_id,
            artifact_id,
            DeliveryStage::WaitingHuman.as_str(),
            now as i64
        ],
    )?;
    Ok(())
}

fn load_record(conn: &Connection, thread_id: &str) -> Result<Option<DeliveryRecord>, StoreError> {
    let row = conn
        .query_row(
            "SELECT thread_id, artifact_id, stage, answered_at, delivered_at,
                    delivered_to, delivered_to_handle, picked_up_at, picked_up_by,
                    picked_up_by_handle, updated_at
             FROM form_deliveries
             WHERE thread_id = ?1",
            params![thread_id],
            |r| {
                let stage_raw: String = r.get(2)?;
                let stage =
                    DeliveryStage::parse(&stage_raw).unwrap_or(DeliveryStage::WaitingHuman);
                Ok(DeliveryRecord {
                    thread_id: r.get(0)?,
                    artifact_id: r.get(1)?,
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
            },
        )
        .optional()?;
    Ok(row)
}

fn upsert_record(conn: &Connection, rec: &DeliveryRecord) -> Result<(), StoreError> {
    conn.execute(
        "INSERT INTO form_deliveries(
            thread_id, artifact_id, stage, answered_at, delivered_at,
            delivered_to, delivered_to_handle, picked_up_at, picked_up_by,
            picked_up_by_handle, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(thread_id) DO UPDATE SET
            artifact_id = excluded.artifact_id,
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
        ],
    )?;
    Ok(())
}

impl Store {
    /// Fetch the current form delivery view for `thread_id`, if any.
    pub fn get_delivery(&self, thread_id: &str) -> Result<Option<DeliveryView>, StoreError> {
        Ok(load_record(&self.conn, thread_id)?.map(|rec| rec.to_view()))
    }

    /// Initialize a `WaitingHuman` delivery record if none exists yet for `thread_id`.
    pub fn init_delivery_waiting_human(
        &mut self,
        thread_id: &str,
        artifact_id: &str,
        now: u64,
    ) -> Result<DeliveryView, StoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = load_record(&tx, thread_id)?;
        let next = transition_delivery(
            current,
            DeliveryTransitionEvent::FormCreated {
                thread_id: thread_id.to_string(),
                artifact_id: artifact_id.to_string(),
                at: now,
            },
        )
        .expect("FormCreated always produces a DeliveryRecord");
        upsert_record(&tx, &next)?;
        tx.commit()?;
        Ok(next.to_view())
    }

    /// Advance delivery to `Sent` when the human submits form answers (never regresses).
    pub fn mark_delivery_sent(
        &mut self,
        thread_id: &str,
        artifact_id: &str,
        now: u64,
    ) -> Result<DeliveryView, StoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = load_record(&tx, thread_id)?;
        let next = transition_delivery(
            current,
            DeliveryTransitionEvent::HumanSubmitted {
                thread_id: thread_id.to_string(),
                artifact_id: artifact_id.to_string(),
                at: now,
            },
        )
        .expect("HumanSubmitted always produces a DeliveryRecord");
        upsert_record(&tx, &next)?;
        tx.commit()?;
        Ok(next.to_view())
    }

    /// Advance a `Sent` form delivery to `Delivered`. Returns `Some(view)` only if stage advanced.
    pub fn mark_delivery_delivered(
        &mut self,
        thread_id: &str,
        principal_id: &str,
        handle: &str,
        now: u64,
    ) -> Result<Option<DeliveryView>, StoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(current) = load_record(&tx, thread_id)? else {
            return Ok(None);
        };
        let prev_stage = current.stage;
        let next = transition_delivery(
            Some(current),
            DeliveryTransitionEvent::AgentDelivered {
                principal_id: principal_id.to_string(),
                handle: handle.to_string(),
                at: now,
            },
        )
        .expect("AgentDelivered on Some record returns Some");
        if next.stage == prev_stage {
            return Ok(None);
        }
        upsert_record(&tx, &next)?;
        tx.commit()?;
        Ok(Some(next.to_view()))
    }

    /// Advance a `Sent` or `Delivered` form delivery to `PickedUp`. Returns `Some(view)` only if stage advanced.
    pub fn mark_delivery_picked_up(
        &mut self,
        thread_id: &str,
        principal_id: &str,
        handle: &str,
        now: u64,
    ) -> Result<Option<DeliveryView>, StoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(current) = load_record(&tx, thread_id)? else {
            return Ok(None);
        };
        let prev_stage = current.stage;
        let next = transition_delivery(
            Some(current),
            DeliveryTransitionEvent::AgentPickedUp {
                principal_id: principal_id.to_string(),
                handle: handle.to_string(),
                at: now,
            },
        )
        .expect("AgentPickedUp on Some record returns Some");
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
        artifact_id_hint: Option<&str>,
        principal_id: &str,
        handle: &str,
        now: u64,
    ) -> Result<(DeliveryView, bool), StoreError> {
        if !matches!(stage, DeliveryStage::Delivered | DeliveryStage::PickedUp) {
            return Err(StoreError::InvalidInput(
                "ack stage must be `delivered` or `picked_up`".into(),
            ));
        }

        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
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

        let normalized_hint = artifact_id_hint.map(str::trim).filter(|s| !s.is_empty());

        let current = match load_record(&tx, thread_id)? {
            Some(rec) => {
                if let Some(hint) = normalized_hint
                    && hint != rec.artifact_id
                {
                    return Err(StoreError::InvalidInput(format!(
                        "artifact `{hint}` does not match active form delivery for thread `{thread_id}`"
                    )));
                }
                if rec.stage == DeliveryStage::WaitingHuman {
                    return Err(StoreError::InvalidInput(format!(
                        "form on thread `{thread_id}` has not been answered by a human yet"
                    )));
                }
                rec
            }
            None => {
                // Only synthesize `Sent` for legacy pre-v0.4 threads when SQLite proves
                // a `via = 'human'` answer exists for a non-trashed `kind = 'form'` artifact on this thread.
                let verified_aid: Option<String> = match normalized_hint {
                    Some(aid) => tx
                        .query_row(
                            "SELECT a.id
                             FROM artifacts a
                             JOIN artifact_form_answers fa ON fa.artifact_id = a.id
                             WHERE a.thread_id = ?1
                               AND a.id = ?2
                               AND a.kind = 'form'
                               AND a.trashed_at IS NULL
                               AND fa.via = 'human'
                             ORDER BY fa.created_at DESC
                             LIMIT 1",
                            params![thread_id, aid],
                            |r| r.get(0),
                        )
                        .optional()?,
                    None => tx
                        .query_row(
                            "SELECT a.id
                             FROM artifacts a
                             JOIN artifact_form_answers fa ON fa.artifact_id = a.id
                             WHERE a.thread_id = ?1
                               AND a.kind = 'form'
                               AND a.trashed_at IS NULL
                               AND fa.via = 'human'
                             ORDER BY fa.created_at DESC
                             LIMIT 1",
                            params![thread_id],
                            |r| r.get(0),
                        )
                        .optional()?,
                };
                let aid = verified_aid.ok_or_else(|| {
                    StoreError::InvalidInput(format!(
                        "thread `{thread_id}` has no human-answered form delivery record"
                    ))
                })?;
                transition_delivery(
                    None,
                    DeliveryTransitionEvent::HumanSubmitted {
                        thread_id: thread_id.to_string(),
                        artifact_id: aid,
                        at: now,
                    },
                )
                .expect("HumanSubmitted produces a DeliveryRecord")
            }
        };

        let prev_stage = current.stage;
        let event = match stage {
            DeliveryStage::Delivered => DeliveryTransitionEvent::AgentDelivered {
                principal_id: principal_id.to_string(),
                handle: handle.to_string(),
                at: now,
            },
            DeliveryStage::PickedUp => DeliveryTransitionEvent::AgentPickedUp {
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

#[cfg(test)]
mod tests {
    use super::*;
    use rand::{rngs::StdRng, Rng, SeedableRng};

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
                        at: clock,
                    },
                    1 => {
                        saw_human_submit = true;
                        DeliveryTransitionEvent::HumanSubmitted {
                            thread_id: format!("t-{seq}"),
                            artifact_id: format!("a-{seq}"),
                            at: clock,
                        }
                    }
                    2 => DeliveryTransitionEvent::AgentDelivered {
                        principal_id: pid.into(),
                        handle: handle.into(),
                        at: clock,
                    },
                    _ => DeliveryTransitionEvent::AgentPickedUp {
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
        assert_eq!(t_sent.record.approval.approved_by.as_deref(), Some("human"));
        assert_eq!(
            t_sent.record.state,
            ThreadState::WaitingAgent { target: Target::Any }
        );
        let d_sent = t_sent.delivery.expect("sent delivery backfilled");
        assert_eq!(d_sent.stage, DeliveryStage::Sent);
        assert_eq!(d_sent.updated_at, 500);

        let t_picked = store.get_thread("thr-picked").unwrap();
        assert!(!t_picked.record.approval.pending);
        assert_eq!(
            t_picked.record.approval.approved_by.as_deref(),
            Some("human")
        );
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
            init_form_delivery_on_conn(conn, "thr-second-form", "art-form-b", 1100).unwrap();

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
