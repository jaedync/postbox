use postbox_artifacts::ArtifactError;
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use uuid::Uuid;

use crate::channels::{channel_of_thread, push_view, PushChoice};
use crate::delivery::{DeliveryStage, LIVE_FORM_ORDER};
use crate::{Store, StoredToken};

use super::types::{ArtifactRecord, ArtifactStoreError, StoredPushSubscription};

/// Maximum number of subscriptions that one request can reach.
const MAX_TARGETS: i64 = 10;

/// Posts that come so many seconds after their thread open it. The page of a channel shows them in full.
const OPENING_SECS: i64 = 5;

/// One reserved delivery: one subscription, and one version of a pending human request or one post.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushJob {
    pub subscription_id: String,
    pub thread_id: String,
    person: String,
    news: News,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum News {
    Request(PendingRequest),
    /// The id of a message or of a file, in a channel that sends each post to this person.
    Post(String),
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
    pub job: PushJob,
    pub endpoint: String,
    pub p256dh: String,
    pub auth_key: String,
    pub count: u16,
    /// The channel of a post. A request has none: it opens in the inbox.
    pub channel: Option<String>,
}

impl PushJob {
    pub fn is_post(&self) -> bool {
        matches!(self.news, News::Post(_))
    }
}

impl PushTarget {
    /// An ask can select a form, so the reservation, not the trigger, sets the retry policy.
    pub fn has_retries(&self) -> bool {
        !matches!(self.job.news, News::Request(PendingRequest::Approval(_)))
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

/// The newest post of a thread, or the post with this id, if it is of an agent, this person did not read it and wants
/// each post of its channel. A step of the work (kind `progress`) is not a post.
///
/// A page marks only the current file of a thread as read. So a file is also read when the person read the thread after
/// it came, or a later file of the thread.
fn unread_post(
    conn: &rusqlite::Connection,
    thread_id: &str,
    person: &str,
    id: Option<&str>,
) -> Result<Option<String>, ArtifactStoreError> {
    let (choice, seen_at) = push_view(conn, person, &channel_of_thread(conn, thread_id)?)?;
    if choice != PushChoice::All {
        return Ok(None);
    }
    let newest = conn
        .prepare_cached(
            "WITH posts AS (
                SELECT m.id, m.via, m.created_at AS at, m.rowid AS n, 0 AS file, EXISTS(
                    SELECT 1 FROM thread_reads r JOIN messages c ON c.id = r.last_read_message_id
                    WHERE r.thread_id = m.thread_id AND r.via = 'human'
                      AND (c.created_at, c.rowid) >= (m.created_at, m.rowid)) AS seen
                FROM messages m WHERE m.thread_id = ?1 AND m.kind != 'progress'
                UNION ALL
                SELECT a.id, a.via, a.created_at, a.rowid, 1,
                    EXISTS(SELECT 1 FROM artifact_reads r WHERE r.artifact_id = a.id AND r.principal_id = ?2)
                    OR EXISTS(SELECT 1 FROM artifact_form_answers f WHERE f.artifact_id = a.id AND f.via = 'human')
                    OR EXISTS(SELECT 1 FROM thread_reads r
                        WHERE r.thread_id = a.thread_id AND r.via = 'human' AND r.read_at > a.created_at)
                    OR EXISTS(SELECT 1 FROM artifact_reads r JOIN artifacts b ON b.id = r.artifact_id
                        WHERE r.principal_id = ?2 AND b.thread_id = a.thread_id AND b.trashed_at IS NULL
                          AND (b.created_at, b.rowid) > (a.created_at, a.rowid))
                FROM artifacts a WHERE a.thread_id = ?1 AND a.trashed_at IS NULL)
             SELECT p.id, p.via = 'agent' AND NOT p.seen AND NOT (p.at - t.created_at <= ?3 AND ?4 >= t.created_at)
             FROM posts p JOIN threads t ON t.id = ?1
             WHERE t.trashed_at IS NULL AND t.phase != 'snoozed' AND (?5 IS NULL OR p.id = ?5)
             ORDER BY p.at DESC, p.file DESC, p.n DESC LIMIT 1",
        )?
        .query_row(params![thread_id, person, OPENING_SECS, seen_at, id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    Ok(newest.and_then(|(id, unread): (String, bool)| unread.then_some(id)))
}

/// The devices of a person with a live login, the newest first.
fn live_subscriptions(tx: &rusqlite::Transaction<'_>, principal_id: &str) -> rusqlite::Result<Vec<String>> {
    let now = crate::current_unix_secs() as i64;
    let mut stmt = tx.prepare_cached(
        "SELECT s.id FROM push_subscriptions s
         JOIN tokens t ON t.id = s.token_id
         WHERE s.principal_id = ?1 AND s.via = 'human'
           AND t.via = 'human' AND t.revoked_at IS NULL
           AND (t.expires_at IS NULL OR t.expires_at > ?2)
           AND t.principal_id = s.principal_id
         ORDER BY s.created_at DESC, s.id DESC LIMIT ?3",
    )?;
    let rows = stmt.query_map(params![principal_id, now, MAX_TARGETS], |r| r.get(0))?;
    rows.collect()
}

fn clear_deliveries(tx: &rusqlite::Transaction<'_>, id: &str) -> rusqlite::Result<()> {
    // Only current form schemas cascade. Keep each ledger correct independently of FK settings.
    tx.execute("DELETE FROM push_posts WHERE subscription_id = ?1", [id])?;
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

    /// Release only the exhausted claim of a form or a post. Standalone approvals stay recorded.
    pub fn release_push(&mut self, job: &PushJob) -> Result<(), ArtifactStoreError> {
        match &job.news {
            News::Request(PendingRequest::Approval(_)) => {}
            News::Request(PendingRequest::Form { artifact_id, server_rev, approval_seq }) => {
                self.conn.execute(
                    "DELETE FROM push_form_deliveries
                     WHERE subscription_id = ?1 AND artifact_id = ?2 AND server_rev = ?3 AND approval_seq = ?4",
                    params![job.subscription_id, artifact_id, server_rev, approval_seq.unwrap_or(0)],
                )?;
            }
            News::Post(id) => {
                self.conn.execute(
                    "DELETE FROM push_posts WHERE subscription_id = ?1 AND thread_id = ?2 AND post_id = ?3",
                    params![job.subscription_id, job.thread_id, id],
                )?;
            }
        }
        Ok(())
    }

    /// Record the newest post of a thread for each device that has no other unread post of it.
    /// So a thread sends one push, and the next one after the person read it.
    pub fn reserve_post_pushes(
        &mut self,
        thread_id: &str,
        principal_id: &str,
    ) -> Result<Vec<PushJob>, ArtifactStoreError> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // A request has its own push.
        if pending_request(&tx, thread_id)?.is_some() {
            return Ok(Vec::new());
        }
        let Some(post) = unread_post(&tx, thread_id, principal_id, None)? else {
            return Ok(Vec::new());
        };
        let mut jobs = Vec::new();
        for id in live_subscriptions(&tx, principal_id)? {
            let last: Option<String> = tx
                .prepare_cached("SELECT post_id FROM push_posts WHERE subscription_id = ?1 AND thread_id = ?2")?
                .query_row(params![id, thread_id], |r| r.get(0))
                .optional()?;
            if let Some(last) = last
                && unread_post(&tx, thread_id, principal_id, Some(&last))?.is_some()
            {
                continue;
            }
            tx.execute(
                "INSERT INTO push_posts(subscription_id, thread_id, post_id) VALUES(?1, ?2, ?3)
                 ON CONFLICT(subscription_id, thread_id) DO UPDATE SET post_id = excluded.post_id",
                params![id, thread_id, post],
            )?;
            jobs.push(PushJob {
                subscription_id: id,
                thread_id: thread_id.to_string(),
                person: principal_id.to_string(),
                news: News::Post(post.clone()),
            });
        }
        tx.commit()?;
        Ok(jobs)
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
        if push_view(&tx, principal_id, &channel_of_thread(&tx, thread_id)?)?.0 == PushChoice::None {
            return Ok(Vec::new());
        }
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
        let mut jobs = Vec::new();
        for id in live_subscriptions(&tx, principal_id)? {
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
                    person: principal_id.to_string(),
                    news: News::Request(request.clone()),
                });
            }
        }
        tx.commit()?;
        Ok(jobs)
    }

    /// Return the delivery target only if the job is still current.
    ///
    /// The request must still be pending at the same version, or the post unread. The channel must still send it,
    /// and the subscription must still have a live human login token.
    pub fn push_target(&self, job: &PushJob) -> Result<Option<PushTarget>, ArtifactStoreError> {
        // Check the version, subscription and badge in one read snapshot.
        let snapshot = self.conn.unchecked_transaction()?;
        let channel = channel_of_thread(&snapshot, &job.thread_id)?;
        let current = match &job.news {
            News::Request(request) => {
                push_view(&snapshot, &job.person, &channel)?.0 != PushChoice::None
                    && pending_request(&snapshot, &job.thread_id)?.as_ref() == Some(request)
            }
            News::Post(id) => unread_post(&snapshot, &job.thread_id, &job.person, Some(id))?.is_some(),
        };
        if !current {
            return Ok(None);
        }
        let channel = matches!(job.news, News::Post(_)).then_some(channel);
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
                    channel: channel.clone(),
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
    use crate::channels::{person_key, ChannelViewChange};
    use postbox_core::{Config, Principal};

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
            store.conn.execute(
                "INSERT INTO push_posts VALUES (?1, 'thread', 'post')", [&sub.id],
            ).unwrap();
            if expire {
                let target = PushTarget {
                    job: PushJob {
                        subscription_id: sub.id,
                        thread_id: "thread".into(),
                        person: "owner".into(),
                        news: News::Request(PendingRequest::Approval(1)),
                    },
                    endpoint: sub.endpoint,
                    p256dh: sub.p256dh,
                    auth_key: sub.auth_key,
                    count: 1,
                    channel: None,
                };
                assert!(store.expire_push_subscription(&target).unwrap());
            } else {
                store.delete_push_subscription(&sub.id, &token).unwrap();
            }
            let rows: i64 = store.conn.query_row(
                "SELECT (SELECT count(*) FROM push_subscriptions)
                      + (SELECT count(*) FROM push_deliveries)
                      + (SELECT count(*) FROM push_form_deliveries)
                      + (SELECT count(*) FROM push_posts)",
                [], |r| r.get(0),
            ).unwrap();
            assert_eq!(rows, 0, "expire={expire}");
        }
    }

    /// One person with one device, and a channel.
    struct Reader {
        store: Store,
        thread: String,
        made: u64,
        now: u64,
    }

    impl Reader {
        fn new() -> Self {
            let mut store = Store::open_in_memory(Config::default()).unwrap();
            let (token, _) = store.issue_scoped_token("human", "owner", "web", 1).unwrap();
            store.upsert_push_subscription("https://example.org/push", "point", "auth", None, &token, 1).unwrap();
            store.create_channel("infra", "", 1).unwrap();
            let made = crate::current_unix_secs() - 10_000;
            let thread = store.create_thread("t", "Title", Store::target_any(), [], made).unwrap().id;
            store.place_thread(&thread, "infra", crate::channels::Mover::Agent, made).unwrap();
            Self { store, thread, made, now: made + 10 }
        }

        fn view(&mut self, change: ChannelViewChange) {
            self.store.change_channel_view(&person_key("owner"), "infra", &change, self.now).unwrap();
        }

        fn wants(&mut self, push: PushChoice) {
            self.view(ChannelViewChange { push: Some(push), ..Default::default() });
        }

        fn says(&mut self, author: &Principal, kind: &str) -> String {
            self.now += 1;
            self.store.append_message(&self.thread, author, kind, "Text", self.now).unwrap().id
        }

        fn agent_says(&mut self, kind: &str) -> String {
            self.says(&Principal::Agent { id: "worker".into() }, kind)
        }

        fn reads(&mut self) {
            self.now += 1;
            self.store.mark_thread_read(&self.thread, "owner", "human", None, self.now).unwrap();
        }

        fn posts(&mut self) -> Vec<PushJob> {
            self.store.reserve_post_pushes(&self.thread, "owner").unwrap()
        }

        fn ask(&mut self) {
            use postbox_core::Command::{AgentAskHuman, AgentClaim};
            let agent = Principal::Agent { id: "worker".into() };
            for command in [AgentClaim { agent: "worker".into() }, AgentAskHuman { agent: "worker".into() }] {
                self.store.apply_command(&self.thread, &command, &agent, self.now).unwrap();
            }
        }
    }

    #[test]
    fn a_channel_sends_its_posts_only_to_a_person_who_wants_them() {
        let mut r = Reader::new();
        r.agent_says("message");
        assert!(r.posts().is_empty(), "the rule without a choice");
        r.wants(PushChoice::None);
        assert!(r.posts().is_empty());
        r.wants(PushChoice::All);
        let jobs = r.posts();
        let target = r.store.push_target(&jobs[0]).unwrap().unwrap();
        assert_eq!((jobs.len(), target.channel.as_deref(), target.has_retries()), (1, Some("infra"), true));
        assert!(r.posts().is_empty(), "one time");
        r.wants(PushChoice::Questions);
        assert!(r.store.push_target(&jobs[0]).unwrap().is_none(), "the choice changed before the send");
        r.store.release_push(&jobs[0]).unwrap();
        r.wants(PushChoice::All);
        r.agent_says("message");
        let jobs = r.posts();
        assert_eq!(jobs.len(), 1, "nobody got the first one, so it does not hold back the next one");
        r.reads();
        assert!(r.store.push_target(&jobs[0]).unwrap().is_none(), "the person read it before the send");
        r.agent_says("progress");
        assert!(r.posts().is_empty(), "a step is not a post");
        r.says(&Principal::Human { id: "owner".into() }, "message");
        assert!(r.posts().is_empty(), "my own words");
        let post = r.agent_says("report");
        let jobs = r.posts();
        assert_eq!(jobs[0].news, News::Post(post));
        let target = r.store.push_target(&jobs[0]).unwrap().unwrap();
        r.store.release_push(&target.job).unwrap();
        assert_eq!(r.posts().len(), 1, "no device got it, so the next look tries again");
        r.ask();
        r.reads();
        r.agent_says("message");
        assert!(r.posts().is_empty(), "a question has its own push");
    }

    #[test]
    fn a_choice_of_no_push_also_stops_the_questions_of_the_channel() {
        let mut r = Reader::new();
        r.wants(PushChoice::None);
        r.ask();
        assert!(r.store.reserve_pushes(&r.thread, "owner").unwrap().is_empty());
        assert!(r.store.reset_push_choices(&person_key("owner")).unwrap());
        assert!(!r.store.reset_push_choices(&person_key("owner")).unwrap());
        let jobs = r.store.reserve_pushes(&r.thread, "owner").unwrap();
        let target = r.store.push_target(&jobs[0]).unwrap().unwrap();
        assert_eq!((jobs.len(), target.channel, target.count), (1, None, 1));
        r.wants(PushChoice::None);
        assert!(r.store.push_target(&jobs[0]).unwrap().is_none());
    }

    #[test]
    fn a_look_at_the_channel_reads_the_first_post_of_a_thread_and_not_its_replies() {
        let mut r = Reader::new();
        r.wants(PushChoice::All);
        r.now = r.made;
        r.agent_says("message");
        r.view(ChannelViewChange { seen_at: Some(r.made), ..Default::default() });
        assert!(r.posts().is_empty());
        r.now += 60;
        r.agent_says("message");
        assert_eq!(r.posts().len(), 1);
    }

    #[test]
    fn a_move_to_another_channel_does_not_make_a_seen_first_post_unread() {
        for moved in [false, true] {
            let mut r = Reader::new();
            r.wants(PushChoice::All);
            r.store.create_channel("ops", "", 1).unwrap();
            let all = ChannelViewChange { push: Some(PushChoice::All), ..Default::default() };
            r.store.change_channel_view(&person_key("owner"), "ops", &all, r.now).unwrap();
            r.now = r.made;
            r.agent_says("message");
            assert_eq!(r.posts().len(), 1, "the first post");
            r.now += 60;
            r.view(ChannelViewChange { seen_at: Some(r.made), ..Default::default() });
            if moved {
                r.store.place_thread(&r.thread, "ops", crate::channels::Mover::Person, r.now).unwrap();
            }
            r.now += 60;
            r.agent_says("message");
            assert_eq!(r.posts().len(), 1, "moved: {moved}. The person saw the first post, so the second one sends a push");
        }
    }

    #[test]
    fn a_new_file_is_a_post_until_the_person_opens_it() {
        use crate::artifacts::PublishArtifactInput;
        use postbox_artifacts::{scanner::PublishPolicy, ArtifactKind};
        let mut r = Reader::new();
        r.wants(PushChoice::All);
        let agent = Principal::Agent { id: "worker".into() };
        let publish = |r: &mut Reader| {
            r.now += 100;
            let input = PublishArtifactInput {
                artifact_id: None,
                slug: "report".into(),
                title: "Report".into(),
                kind: ArtifactKind::Markdown,
                body: Some("Words".into()),
                payload: None,
                thread_id: Some(r.thread.clone()),
                create_thread: false,
                thread_slug: None,
                initial_phase: Default::default(),
                policy: PublishPolicy::default(),
                custom_infra_patterns: vec![],
            };
            r.store.publish_artifact(input, &agent, r.now).unwrap().artifact.id
        };
        let first = publish(&mut r);
        assert_eq!(r.posts().len(), 1);
        publish(&mut r);
        assert!(r.posts().is_empty(), "the first file is unread");
        r.store.mark_artifact_read(&first, 1, &Principal::Human { id: "owner".into() }).unwrap();
        assert_eq!(r.posts().len(), 1, "the second file is new");
        // The page marks the thread and its current file, which is the last one.
        publish(&mut r);
        let last = publish(&mut r);
        for file_too in [true, false] {
            if file_too {
                r.store.mark_artifact_read(&last, 1, &Principal::Human { id: "owner".into() }).unwrap();
            } else {
                r.reads();
            }
            r.agent_says("message");
            assert_eq!(r.posts().len(), 1, "no earlier file holds a post back");
            publish(&mut r);
            publish(&mut r);
            assert!(r.posts().is_empty(), "the message is unread");
        }
        r.reads();
        publish(&mut r);
        assert_eq!(r.posts().len(), 1);
        r.store.conn.execute("UPDATE artifacts SET trashed_at = 5", []).unwrap();
        r.agent_says("message");
        assert_eq!(r.posts().len(), 1, "a file in the trash holds nothing back");
    }

    /// Each order of posts, steps, reads and looks. The device gets a post exactly when the newest post is an unread one
    /// of an agent and the last one that it got is read.
    #[test]
    fn a_thread_sends_one_push_until_the_person_reads_it() {
        let mut seed = 7_u32;
        let mut pick = |n: u32| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            (seed >> 16) % n
        };
        let mut sent = 0;
        for _ in 0..60 {
            let mut r = Reader::new();
            r.wants(PushChoice::All);
            let (mut posts, mut read, mut got, mut newest_is_mine) = (0, 0, 0, true);
            for step in 0..25 {
                match pick(6) {
                    0 | 1 => {
                        r.agent_says("message");
                        (posts, newest_is_mine) = (posts + 1, false);
                    }
                    2 => {
                        r.agent_says("progress");
                    }
                    3 => {
                        r.says(&Principal::Human { id: "owner".into() }, "message");
                        (read, newest_is_mine) = (posts, true);
                    }
                    4 => {
                        r.reads();
                        read = posts;
                    }
                    _ => {
                        let due = !newest_is_mine && posts > read && got <= read;
                        assert_eq!(r.posts().len(), usize::from(due), "step {step}");
                        if due {
                            got = posts;
                            sent += 1;
                        }
                    }
                }
            }
        }
        assert!(sent > 50, "{sent}");
    }
}
