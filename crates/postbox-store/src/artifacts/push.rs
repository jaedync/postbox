use postbox_artifacts::ArtifactError;
use postbox_core::{ThreadRecord, ThreadState};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use uuid::Uuid;

use crate::{Store, StoredToken};

use super::types::{ArtifactStoreError, StoredPushSubscription};

/// Maximum number of subscriptions that one request can reach.
const MAX_TARGETS: i64 = 10;

/// One reserved delivery: one subscription and one version of a pending human request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushJob {
    pub subscription_id: String,
    pub thread_id: String,
    pub request_seq: i64,
}

/// Encryption material for one reserved delivery. Do not log these fields.
#[derive(Clone, PartialEq, Eq)]
pub struct PushTarget {
    pub endpoint: String,
    pub p256dh: String,
    pub auth_key: String,
}

impl std::fmt::Debug for PushTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PushTarget { .. }")
    }
}

fn require_live_human(token: &StoredToken) -> Result<(), ArtifactStoreError> {
    if token.scope != "human" || token.revoked_at.is_some() {
        return Err(ArtifactStoreError::Forbidden(
            "push subscriptions require a human login".into(),
        ));
    }
    Ok(())
}

/// Return the audit sequence of the pending human request, or `None` when no request is pending.
fn pending_request_seq(
    conn: &rusqlite::Connection,
    thread_id: &str,
) -> Result<Option<i64>, ArtifactStoreError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT state_json FROM threads WHERE id = ?1 AND trashed_at IS NULL",
            params![thread_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(raw) = raw else { return Ok(None) };
    let record: ThreadRecord = serde_json::from_str(&raw)?;
    if !(record.approval.pending && matches!(record.state, ThreadState::Inbox)) {
        return Ok(None);
    }
    let seq: Option<i64> = conn.query_row(
        "SELECT MAX(id) FROM audit
         WHERE thread_id = ?1 AND action = 'command' AND detail LIKE '{\"cmd\":\"agent_ask_human\"%'",
        params![thread_id],
        |r| r.get(0),
    )?;
    Ok(seq)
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
        require_live_human(token)?;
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
        require_live_human(token)?;
        let owner: Option<String> = self
            .conn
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
        self.expire_push_subscription(sub_id)?;
        Ok(())
    }

    /// Remove a subscription and its delivery records. Returns `true` when a row was removed.
    pub fn expire_push_subscription(&mut self, sub_id: &str) -> Result<bool, ArtifactStoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "DELETE FROM push_deliveries WHERE subscription_id = ?1",
            params![sub_id],
        )?;
        let removed = tx.execute(
            "DELETE FROM push_subscriptions WHERE id = ?1",
            params![sub_id],
        )?;
        tx.commit()?;
        Ok(removed > 0)
    }

    /// Record at most one delivery per subscription and pending request version.
    ///
    /// Returns only the jobs that this call reserved. A second call for the same
    /// request version returns no jobs. Records for older versions of the thread are removed.
    pub fn reserve_pushes(
        &mut self,
        thread_id: &str,
        principal_id: &str,
    ) -> Result<Vec<PushJob>, ArtifactStoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(seq) = pending_request_seq(&tx, thread_id)? else {
            return Ok(Vec::new());
        };
        tx.execute(
            "DELETE FROM push_deliveries WHERE thread_id = ?1 AND request_seq <> ?2",
            params![thread_id, seq],
        )?;
        let ids: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT s.id FROM push_subscriptions s
                 JOIN tokens t ON t.id = s.token_id
                 WHERE s.principal_id = ?1 AND s.via = 'human'
                   AND t.via = 'human' AND t.revoked_at IS NULL AND t.principal_id = s.principal_id
                 ORDER BY s.created_at DESC, s.id DESC LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![principal_id, MAX_TARGETS], |r| r.get(0))?;
            rows.collect::<Result<_, _>>()?
        };
        let mut jobs = Vec::new();
        for id in ids {
            let inserted = tx.execute(
                "INSERT OR IGNORE INTO push_deliveries(subscription_id, thread_id, request_seq)
                 VALUES(?1, ?2, ?3)",
                params![id, thread_id, seq],
            )?;
            if inserted == 1 {
                jobs.push(PushJob {
                    subscription_id: id,
                    thread_id: thread_id.to_string(),
                    request_seq: seq,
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
        if pending_request_seq(&self.conn, &job.thread_id)? != Some(job.request_seq) {
            return Ok(None);
        }
        let target = self
            .conn
            .query_row(
                "SELECT s.endpoint, s.p256dh, s.auth_key FROM push_subscriptions s
                 JOIN tokens t ON t.id = s.token_id
                 WHERE s.id = ?1 AND s.via = 'human'
                   AND t.via = 'human' AND t.revoked_at IS NULL AND t.principal_id = s.principal_id",
                params![job.subscription_id],
                |r| {
                    Ok(PushTarget {
                        endpoint: r.get(0)?,
                        p256dh: r.get(1)?,
                        auth_key: r.get(2)?,
                    })
                },
            )
            .optional()?;
        Ok(target)
    }
}
