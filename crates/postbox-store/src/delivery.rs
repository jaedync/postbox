//! Closed, monotonic form-delivery state machine and SQLite persistence.
//!
//! Lifecycle: `WaitingHuman` -> `Sent` -> `Delivered` -> `PickedUp`
//! enforced through a single pure transition function [`transition_delivery`].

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
}
