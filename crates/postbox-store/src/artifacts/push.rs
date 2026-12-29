use postbox_artifacts::ArtifactError;
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use uuid::Uuid;

use crate::delivery::{DeliveryStage, LIVE_FORM_ORDER};
use crate::{Store, StoredToken};

use super::types::{ArtifactRecord, ArtifactStoreError, StoredPushSubscription};

/// Maximum number of subscriptions that one request can reach.
const MAX_TARGETS: i64 = 10;

/// One reserved delivery: one subscription and one version of a pending human request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushJob {
    pub subscription_id: String,
    pub thread_id: String,
    request: PendingRequest,
}

/// A waiting form takes precedence over its gate. If the gate reopens without
/// a form edit, it is still a new request. Audit IDs, unlike clocks, are unique.
#[derive(Debug, Clone, PartialEq, Eq)]
enum PendingRequest {
    Approval(i64),
    Form {
        artifact_id: String,
        server_rev: u64,
        approval_seq: Option<i64>,
    },
}

/// Bind the job to the keys used for the actual send, not the earlier reservation.
/// Never log the endpoint or keys.
#[derive(Clone, PartialEq, Eq)]
pub struct PushTarget {
    job: PushJob,
    pub endpoint: String,
    pub p256dh: String,
    pub auth_key: String,
    pub count: u16,
}

impl PushTarget {
    /// An ask can select a form, so the reservation, not the trigger, sets the retry policy.
    pub fn is_form(&self) -> bool {
        matches!(self.job.request, PendingRequest::Form { .. })
    }
}

impl std::fmt::Debug for PushTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PushTarget { .. }")
    }
}

fn require_live_human_on_tx(
    tx: &rusqlite::Transaction<'_>,
    token: &StoredToken,
    now: u64,
) -> Result<(), ArtifactStoreError> {
    let live: i64 = tx.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM tokens
            WHERE id = ?1 AND scope = 'human' AND principal_id = ?2
              AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > ?3)
        )",
        params![token.id, token.principal_id, now as i64],
        |r| r.get(0),
    )?;
    if live == 0 {
        return Err(ArtifactStoreError::Forbidden(
            "push subscriptions require a live human login".into(),
        ));
    }
    Ok(())
}

/// Match web/src/state.js isRequest without loading messages or participants.
/// As in delivery::load_record, a missing or stale delivery row falls back to
/// the human answer for this exact version (for example after a restore).
fn requests_sql() -> String {
    let current_artifact = crate::current_artifact_id_sql();
    let waiting = DeliveryStage::WaitingHuman.as_str();
    format!(
        "SELECT t.id, json_extract(t.state_json, '$.approval.pending') AS pending,
                a.id AS form_id, a.server_rev
         FROM threads t
         LEFT JOIN artifacts a ON a.id = {current_artifact}
            AND a.id = (SELECT id FROM artifacts WHERE thread_id = t.id {LIVE_FORM_ORDER})
            AND COALESCE(
                (SELECT d.stage = '{waiting}' FROM form_deliveries d
                 WHERE d.thread_id = t.id AND d.artifact_id = a.id AND d.server_rev = a.server_rev),
                NOT EXISTS(SELECT 1 FROM artifact_form_answers fa
                           WHERE fa.artifact_id = a.id AND fa.artifact_rev = a.current_rev
                             AND fa.server_rev = a.server_rev AND fa.via = 'human'))
         WHERE t.trashed_at IS NULL AND t.phase NOT IN ('settled', 'snoozed')
           AND (t.phase = 'inbox' OR pending = 1)
           AND (pending = 1 OR a.id IS NOT NULL)"
    )
}

fn pending_request(
    conn: &rusqlite::Connection,
    thread_id: &str,
) -> Result<Option<PendingRequest>, ArtifactStoreError> {
    let sql = format!("{} AND t.id = ?1", requests_sql());
    let row = conn
        .prepare_cached(&sql)?
        .query_row([thread_id], |r| {
            Ok((
                r.get::<_, bool>("pending")?,
                r.get::<_, Option<String>>("form_id")?,
                r.get::<_, Option<u64>>("server_rev")?,
            ))
        })
        .optional()?;
    let Some((pending, form_id, server_rev)) = row else {
        return Ok(None);
    };
    let approval_seq = if pending {
        conn.query_row(
            "SELECT MAX(id) FROM audit
             WHERE thread_id = ?1 AND action = 'command' AND detail LIKE '{\"cmd\":\"agent_ask_human\"%'",
            params![thread_id],
            |r| r.get(0),
        )?
    } else {
        None
    };
    Ok(match (form_id, server_rev) {
        (Some(artifact_id), Some(server_rev)) => Some(PendingRequest::Form {
            artifact_id,
            server_rev,
            approval_seq,
        }),
        _ => approval_seq.map(PendingRequest::Approval),
    })
}

fn clear_deliveries(tx: &rusqlite::Transaction<'_>, id: &str) -> rusqlite::Result<()> {
    // Only current form schemas cascade. Keep both ledgers correct independently of FK settings.
    tx.execute("DELETE FROM push_form_deliveries WHERE subscription_id = ?1", [id])?;
    tx.execute("DELETE FROM push_deliveries WHERE subscription_id = ?1", [id])?;
    Ok(())
}

impl Store {
    /// Create or update a Web Push subscription bound to a live human login token.
    pub fn upsert_push_subscription(
        &mut self,
        endpoint: &str,
        p256dh: &str,
        auth_key: &str,
        user_agent: Option<&str>,
        token: &StoredToken,
        now: u64,
    ) -> Result<StoredPushSubscription, ArtifactStoreError> {
        if token.scope != "human"
            || token.revoked_at.is_some()
            || token.expires_at.is_some_and(|exp| now >= exp)
        {
            return Err(ArtifactStoreError::Forbidden(
                "push subscriptions require a human login".into(),
            ));
        }
        if !endpoint.starts_with("https://")
            || p256dh.trim().is_empty()
            || auth_key.trim().is_empty()
        {
            return Err(ArtifactError::Validation(
                "push subscription requires https:// endpoint, p256dh, and auth_key".into(),
            )
            .into());
        }
        let principal_id = token.principal_id.as_str();

        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        require_live_human_on_tx(&tx, token, now)?;
        let existing: Option<(String, String)> = tx
            .query_row(
                "SELECT id, principal_id FROM push_subscriptions WHERE endpoint = ?1",
                params![endpoint],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let id = match existing {
            Some((_, owner)) if owner != principal_id => {
                return Err(ArtifactStoreError::Forbidden(
                    "push endpoint belongs to another principal".into(),
                ))
            }
            Some((id, _)) => id,
            None => Uuid::now_v7().to_string(),
        };
        tx.execute(
            "INSERT INTO push_subscriptions(id, principal_id, via, endpoint, p256dh, auth_key, user_agent, created_at, token_id)
             VALUES(?1,?2,'human',?3,?4,?5,?6,?7,?8)
             ON CONFLICT(endpoint) DO UPDATE SET
               p256dh = excluded.p256dh,
               auth_key = excluded.auth_key,
               user_agent = excluded.user_agent,
               token_id = excluded.token_id",
            params![id, principal_id, endpoint, p256dh, auth_key, user_agent, now as i64, token.id],
        )?;
        tx.commit()?;

        Ok(StoredPushSubscription {
            id,
            principal_id: principal_id.to_string(),
            via: "human".to_string(),
            endpoint: endpoint.to_string(),
            p256dh: p256dh.to_string(),
            auth_key: auth_key.to_string(),
            user_agent: user_agent.map(String::from),
            created_at: now,
        })
    }

    /// Delete a subscription that the caller's human login owns.
    pub fn delete_push_subscription(
        &mut self,
        sub_id: &str,
        token: &StoredToken,
    ) -> Result<(), ArtifactStoreError> {
        let now = crate::current_unix_secs();
        if token.scope != "human"
            || token.revoked_at.is_some()
            || token.expires_at.is_some_and(|exp| now >= exp)
        {
            return Err(ArtifactStoreError::Forbidden(
                "push subscriptions require a human login".into(),
            ));
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        require_live_human_on_tx(&tx, token, now)?;
        let owner: Option<String> = tx
            .query_row(
                "SELECT principal_id FROM push_subscriptions WHERE id = ?1",
                params![sub_id],
                |r| r.get(0),
            )
            .optional()?;
        let owner =
            owner.ok_or_else(|| ArtifactStoreError::SubscriptionNotFound(sub_id.into()))?;
        if owner != token.principal_id {
            return Err(ArtifactStoreError::Forbidden(
                "cannot delete another principal's push subscription".into(),
            ));
        }
        clear_deliveries(&tx, sub_id)?;
        tx.execute("DELETE FROM push_subscriptions WHERE id = ?1", [sub_id])?;
        tx.commit()?;
        Ok(())
    }

    /// An endpoint keeps its ID on re-enrollment. A late rejection applies only to the sent keys.
    pub fn expire_push_subscription(&mut self, target: &PushTarget) -> Result<bool, ArtifactStoreError> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let id = &target.job.subscription_id;
        let removed = tx.execute(
            "DELETE FROM push_subscriptions WHERE id = ?1 AND p256dh = ?2 AND auth_key = ?3",
            params![id, target.p256dh, target.auth_key],
        )?;
        if removed != 0 {
            clear_deliveries(&tx, id)?;
        }
        tx.commit()?;
        Ok(removed != 0)
    }

    /// Release only the exhausted form claim. Standalone approvals stay recorded.
    pub fn release_push_form_delivery(&mut self, target: &PushTarget) -> Result<(), ArtifactStoreError> {
        let job = &target.job;
        if let PendingRequest::Form { artifact_id, server_rev, approval_seq } = &job.request {
            self.conn.execute(
                "DELETE FROM push_form_deliveries
                 WHERE subscription_id = ?1 AND artifact_id = ?2 AND server_rev = ?3 AND approval_seq = ?4",
                params![job.subscription_id, artifact_id, server_rev, approval_seq.unwrap_or(0)],
            )?;
        }
        Ok(())
    }

    /// Record at most one delivery per subscription and pending request version.
    ///
    /// Returns only the jobs that this call reserved. A second call for the same
    /// request version returns no jobs.
    pub fn reserve_pushes(
        &mut self,
        thread_id: &str,
        principal_id: &str,
    ) -> Result<Vec<PushJob>, ArtifactStoreError> {
        self.reserve_matching_pushes(thread_id, principal_id, None)
    }

    /// A superseded form edit must never reserve a push for a different request.
    pub fn reserve_form_pushes(
        &mut self,
        form: &ArtifactRecord,
        principal_id: &str,
    ) -> Result<Vec<PushJob>, ArtifactStoreError> {
        let Some(thread_id) = form.thread_id.as_deref() else {
            return Ok(Vec::new());
        };
        self.reserve_matching_pushes(thread_id, principal_id, Some(form))
    }

    fn reserve_matching_pushes(
        &mut self,
        thread_id: &str,
        principal_id: &str,
        published_form: Option<&ArtifactRecord>,
    ) -> Result<Vec<PushJob>, ArtifactStoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(request) = pending_request(&tx, thread_id)? else {
            return Ok(Vec::new());
        };
        match &request {
            PendingRequest::Approval(seq) => {
                if published_form.is_some() {
                    return Ok(Vec::new());
                }
                tx.execute(
                    "DELETE FROM push_deliveries WHERE thread_id = ?1 AND request_seq <> ?2",
                    params![thread_id, seq],
                )?;
            }
            PendingRequest::Form { artifact_id, server_rev, .. } => {
                if published_form.is_some_and(|f| f.id != *artifact_id || f.server_rev != *server_rev) {
                    return Ok(Vec::new());
                }
                // Do not discard other forms: trash and restore can make one current again.
                tx.execute(
                    "DELETE FROM push_form_deliveries WHERE artifact_id = ?1 AND server_rev < ?2",
                    params![artifact_id, server_rev],
                )?;
            }
        }
        let now = crate::current_unix_secs() as i64;
        let ids: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT s.id FROM push_subscriptions s
                 JOIN tokens t ON t.id = s.token_id
                 WHERE s.principal_id = ?1 AND s.via = 'human'
                   AND t.via = 'human' AND t.revoked_at IS NULL
                   AND (t.expires_at IS NULL OR t.expires_at > ?2)
                   AND t.principal_id = s.principal_id
                 ORDER BY s.created_at DESC, s.id DESC LIMIT ?3",
            )?;
            let rows = stmt.query_map(params![principal_id, now, MAX_TARGETS], |r| r.get(0))?;
            rows.collect::<Result<_, _>>()?
        };
        let mut jobs = Vec::new();
        for id in ids {
            let inserted = match &request {
                PendingRequest::Approval(seq) => tx.execute(
                    "INSERT OR IGNORE INTO push_deliveries(subscription_id, thread_id, request_seq)
                     VALUES(?1, ?2, ?3)",
                    params![id, thread_id, seq],
                )?,
                PendingRequest::Form { artifact_id, server_rev, approval_seq } => tx.execute(
                    "INSERT OR IGNORE INTO push_form_deliveries(subscription_id, artifact_id, server_rev, approval_seq)
                     VALUES(?1, ?2, ?3, ?4)",
                    params![id, artifact_id, server_rev, approval_seq.unwrap_or(0)],
                )?,
            };
            if inserted == 1 {
                jobs.push(PushJob {
                    subscription_id: id,
                    thread_id: thread_id.to_string(),
                    request: request.clone(),
                });
            }
        }
        tx.commit()?;
        Ok(jobs)
    }

    /// Return the delivery target only if the job is still current.
    ///
    /// The request must still be pending at the same version, and the subscription
    /// must still have a live human login token.
    pub fn push_target(&self, job: &PushJob) -> Result<Option<PushTarget>, ArtifactStoreError> {
        // Check the version, subscription and badge in one read snapshot.
        let snapshot = self.conn.unchecked_transaction()?;
        if pending_request(&snapshot, &job.thread_id)?.as_ref() != Some(&job.request) {
            return Ok(None);
        }
        let now = crate::current_unix_secs() as i64;
        let requests = requests_sql();
        let sql = format!(
            "SELECT s.endpoint, s.p256dh, s.auth_key, (SELECT COUNT(*) FROM ({requests} LIMIT 999))
             FROM push_subscriptions s JOIN tokens t ON t.id = s.token_id
             WHERE s.id = ?1 AND s.via = 'human'
               AND t.via = 'human' AND t.revoked_at IS NULL
               AND (t.expires_at IS NULL OR t.expires_at > ?2)
               AND t.principal_id = s.principal_id"
        );
        let target = snapshot
            .prepare_cached(&sql)?
            .query_row(params![job.subscription_id, now], |r| {
                Ok(PushTarget {
                    job: job.clone(),
                    endpoint: r.get(0)?,
                    p256dh: r.get(1)?,
                    auth_key: r.get(2)?,
                    count: r.get(3)?,
                })
            })
            .optional()?;
        snapshot.commit()?;
        Ok(target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use postbox_core::Config;

    #[test]
    fn pb4_remove_subscription_cleans_both_ledgers_without_fk_cascades() {
        for expire in [false, true] {
            let mut store = Store::open_in_memory(Config::default()).unwrap();
            let (token, _) = store.issue_scoped_token("human", "owner", "web", 1).unwrap();
            let sub = store.upsert_push_subscription(
                "https://example.org/push", "point", "auth", None, &token, 1,
            ).unwrap();
            // Current schemas cascade form rows. Exercise explicit cleanup independently.
            store.conn.pragma_update(None, "foreign_keys", false).unwrap();
            store.conn.execute(
                "INSERT INTO push_form_deliveries VALUES ('form', 1, 0, ?1)", [&sub.id],
            ).unwrap();
            store.conn.execute(
                "INSERT INTO push_deliveries VALUES (?1, 'thread', 1)", [&sub.id],
            ).unwrap();
            if expire {
                let target = PushTarget {
                    job: PushJob {
                        subscription_id: sub.id,
                        thread_id: "thread".into(),
                        request: PendingRequest::Approval(1),
                    },
                    endpoint: sub.endpoint,
                    p256dh: sub.p256dh,
                    auth_key: sub.auth_key,
                    count: 1,
                };
                assert!(store.expire_push_subscription(&target).unwrap());
            } else {
                store.delete_push_subscription(&sub.id, &token).unwrap();
            }
            let rows: i64 = store.conn.query_row(
                "SELECT (SELECT count(*) FROM push_subscriptions)
                      + (SELECT count(*) FROM push_deliveries)
                      + (SELECT count(*) FROM push_form_deliveries)",
                [], |r| r.get(0),
            ).unwrap();
            assert_eq!(rows, 0, "expire={expire}");
        }
    }
}
