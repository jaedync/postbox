//! One current attempt per addressed post. A pickup confirms dispatch, not completion.
use postbox_core::{Principal, TransitionOutcome};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Serialize;

use crate::{Store, StoreError, StoredMessage};

/// One row for each agent that gets a post.
const TABLE: &str = "(
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    delivery_id TEXT UNIQUE NOT NULL,
    notify_peer TEXT NOT NULL,
    recipient_id TEXT NOT NULL,
    requested_at INTEGER NOT NULL,
    picked_up_at INTEGER CHECK (picked_up_at >= requested_at),
    PRIMARY KEY(message_id, notify_peer)
)";

/// An older hub had one row for each post. SQLite cannot change a primary key, so the rows move to a new table. The
/// foreign keys are off for that time: with them, the drop of the old table deletes the pickup results too.
fn migrate_one_row_per_post(conn: &Connection) -> Result<(), StoreError> {
    const KEYS: &str = "SELECT COUNT(*) FROM pragma_table_info('forum_notifications') WHERE pk > 0";
    let old = || conn.query_row(KEYS, [], |row| Ok(row.get::<_, i64>(0)? == 1));
    if !old()? {
        return Ok(());
    }
    conn.pragma_update(None, "foreign_keys", false)?;
    let moved = (|| -> Result<(), StoreError> {
        let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
        // Another process can have moved the rows while this one waited for the lock.
        if old()? {
            tx.execute_batch(&format!(
                "CREATE TABLE forum_notifications_new {TABLE};
                 INSERT INTO forum_notifications_new(rowid, message_id, delivery_id, notify_peer, recipient_id, requested_at, picked_up_at)
                    SELECT rowid, message_id, delivery_id, notify_peer, recipient_id, requested_at, picked_up_at FROM forum_notifications;
                 DROP TABLE forum_notifications;
                 ALTER TABLE forum_notifications_new RENAME TO forum_notifications;"
            ))?;
        }
        Ok(tx.commit()?)
    })();
    conn.pragma_update(None, "foreign_keys", true)?;
    moved
}

pub(crate) fn init_schema(conn: &Connection) -> Result<(), StoreError> {
    migrate_one_row_per_post(conn)?;
    conn.execute_batch(&format!(
        "CREATE TABLE IF NOT EXISTS forum_notifications {TABLE};
        CREATE TABLE IF NOT EXISTS forum_pickup_results (
            delivery_id TEXT NOT NULL REFERENCES forum_notifications(delivery_id) ON DELETE CASCADE,
            batch_id TEXT NOT NULL,
            accepted INTEGER NOT NULL CHECK(accepted IN (0,1)),
            PRIMARY KEY(delivery_id, batch_id)
        );"
    ))?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "status", content = "picked_up_at", rename_all = "snake_case")]
pub enum NotificationState {
    // The unit payload serializes as an explicit null on the wire.
    Waiting(()),
    PickedUp(u64),
}

impl From<Option<u64>> for NotificationState {
    fn from(at: Option<u64>) -> Self {
        at.map_or(Self::Waiting(()), Self::PickedUp)
    }
}

enum Change {
    Pickup(u64),
    Reroute,
}

fn transition(state: NotificationState, change: Change) -> Result<NotificationState, StoreError> {
    use NotificationState::*;
    match (state, change) {
        (Waiting(()), Change::Pickup(at)) => Ok(PickedUp(at)),
        (PickedUp(_), Change::Pickup(_)) | (Waiting(()), Change::Reroute) => Ok(state),
        (PickedUp(_), Change::Reroute) => Err(StoreError::StaleNotification),
    }
}

#[derive(Debug, Serialize)]
pub struct ForumNotification {
    pub thread_id: String,
    pub message_id: String,
    pub delivery_id: String,
    pub notify_peer: String,
    pub requested_at: u64,
    #[serde(flatten)]
    pub state: NotificationState,
}

#[derive(Clone, Copy)]
pub struct Recipient<'a> {
    pub address: &'a str,
    pub principal: &'a str,
}

pub enum NotificationRequest<'a> {
    Post {
        kind: &'a str,
        body: &'a str,
        recipients: &'a [Recipient<'a>],
    },
    Reroute {
        delivery_ids: &'a [String],
        recipient: Recipient<'a>,
    },
}

pub struct NotificationBatch<'a> {
    tx: Transaction<'a>,
    replies: Vec<(StoredMessage, ForumNotification)>,
    answered: Option<TransitionOutcome>,
}

impl NotificationBatch<'_> {
    pub fn replies(&self) -> &[(StoredMessage, ForumNotification)] {
        &self.replies
    }

    /// The new state of the thread when the post answered its question in words. Its event follows the replies.
    pub fn answered(&self) -> Option<&TransitionOutcome> {
        self.answered.as_ref()
    }

    /// Keep the event of the new state only for the subscribers that do not get the post. The post tells the others.
    pub fn tell_only(&mut self, needs_event: impl Fn(&str) -> bool) {
        if let Some(change) = &mut self.answered {
            change.deliveries.retain(|to| needs_event(&to.agent));
        }
        self.answered.take_if(|change| change.deliveries.is_empty());
    }

    /// Return the persisted journal sequence head observed inside this `IMMEDIATE` transaction.
    pub fn persisted_event_seq(&self) -> Result<u64, StoreError> {
        let seq: Option<i64> = self
            .tx
            .query_row(
                "SELECT last_seq FROM event_journal_meta WHERE id = 1",
                [],
                |r| r.get(0),
            )
            .optional()?;
        Ok(seq.unwrap_or(0).max(0) as u64)
    }

    /// Keep the post, its current attempt, and the entire replay batch atomic.
    /// The caller must hold the journal publication lock through live delivery.
    pub fn commit(
        self,
        first_seq: u64,
        keep_from: u64,
        replay: &[String],
    ) -> Result<Vec<(StoredMessage, ForumNotification)>, StoreError> {
        if keep_from > first_seq {
            return Err(StoreError::InvalidInput(
                "incomplete notification replay".into(),
            ));
        }
        let keep_froms = vec![keep_from; replay.len()];
        self.commit_with_keep_froms(first_seq, &keep_froms, replay)
    }

    /// Commit a notification batch with per-event SQLite `event_replay` retention floors.
    pub fn commit_with_keep_froms(
        self,
        first_seq: u64,
        keep_froms: &[u64],
        replay: &[String],
    ) -> Result<Vec<(StoredMessage, ForumNotification)>, StoreError> {
        let events = self.replies.len() + usize::from(self.answered.is_some());
        if replay.len() != events || keep_froms.len() != events {
            return Err(StoreError::InvalidInput(
                "incomplete notification replay".into(),
            ));
        }
        // All replies are of one post or of one reroute.
        let requested_at = self.replies.first().map_or(0, |(_, receipt)| receipt.requested_at);
        for (i, (json, &keep_from)) in replay.iter().zip(keep_froms).enumerate() {
            let seq = first_seq + i as u64;
            if keep_from > seq.saturating_add(1) {
                return Err(StoreError::InvalidInput(
                    "incomplete notification replay".into(),
                ));
            }
            if !Store::persist_publication_on_tx(
                &self.tx,
                seq,
                requested_at,
                json,
                keep_from,
                None,
                None,
            )? {
                return Err(StoreError::StaleNotification);
            }
        }
        self.tx.commit()?;
        Ok(self.replies)
    }
}

pub enum PickupMode<'a> {
    Claim(&'a str),
    Recover(&'a str),
}

pub struct PickupResult {
    pub accepted: Vec<String>,
    pub changed: bool,
}

impl Store {
    /// The agents that one post woke, in their order.
    pub fn deliveries_of(&self, msg: &StoredMessage) -> Result<Vec<ForumNotification>, StoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT delivery_id, notify_peer, requested_at, picked_up_at FROM forum_notifications WHERE message_id = ?1 ORDER BY rowid",
        )?;
        let rows = stmt.query_map([&msg.id], |row| {
            Ok(ForumNotification {
                thread_id: msg.thread_id.clone(),
                message_id: msg.id.clone(),
                delivery_id: row.get(0)?,
                notify_peer: row.get(1)?,
                requested_at: row.get(2)?,
                state: row.get::<_, Option<u64>>(3)?.into(),
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The deliveries of the posts of one person, and with `agents` also those of the posts of agents.
    pub fn forum_notifications(
        &self,
        thread: &str,
        sender: &str,
        agents: bool,
    ) -> Result<Vec<ForumNotification>, StoreError> {
        if !self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1 AND trashed_at IS NULL)",
            [thread],
            |row| row.get::<_, bool>(0),
        )? {
            return Err(StoreError::ThreadNotFound(thread.into()));
        }
        let mut stmt = self.conn.prepare_cached(
            "SELECT n.message_id, n.delivery_id, n.notify_peer, n.requested_at, n.picked_up_at
             FROM messages m JOIN forum_notifications n ON n.message_id=m.id
             WHERE m.thread_id=?1 AND ((m.via='human' AND m.author=?2) OR (?3 AND m.via='agent'))
             ORDER BY n.requested_at DESC, n.rowid DESC",
        )?;
        let rows = stmt.query_map(params![thread, sender, agents], |row| {
            Ok(ForumNotification {
                thread_id: thread.into(),
                message_id: row.get(0)?,
                delivery_id: row.get(1)?,
                notify_peer: row.get(2)?,
                requested_at: row.get(3)?,
                state: row.get::<_, Option<u64>>(4)?.into(),
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn pickup_notifications(
        &mut self,
        thread: &str,
        recipient: Recipient<'_>,
        ids: &[String],
        mode: PickupMode<'_>,
        now: u64,
    ) -> Result<PickupResult, StoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (batch, recover) = match mode {
            PickupMode::Claim(id) => (id, false),
            PickupMode::Recover(id) => (id, true),
        };
        let mut accepted = Vec::new();
        let mut changed = false;
        {
            let mut lookup = tx.prepare(
                "SELECT n.requested_at, n.picked_up_at, r.accepted, t.trashed_at IS NOT NULL
                 FROM forum_notifications n
                 LEFT JOIN forum_pickup_results r ON r.delivery_id=n.delivery_id AND r.batch_id=?5
                 JOIN messages m ON m.id=n.message_id JOIN threads t ON t.id=m.thread_id
                 WHERE n.delivery_id=?1 AND t.id=?2
                   AND n.notify_peer=?3 AND n.recipient_id=?4",
            )?;
            let mut update =
                tx.prepare("UPDATE forum_notifications SET picked_up_at=?1 WHERE delivery_id=?2")?;
            let mut record = tx.prepare(
                "INSERT INTO forum_pickup_results(delivery_id, batch_id, accepted) VALUES (?1, ?2, ?3)",
            )?;
            for id in ids {
                let result = lookup
                    .query_row(
                        params![id, thread, recipient.address, recipient.principal, batch],
                        |row| {
                            Ok((
                                row.get::<_, u64>(0)?,
                                row.get::<_, Option<u64>>(1)?,
                                row.get::<_, Option<bool>>(2)?,
                                row.get::<_, bool>(3)?,
                            ))
                        },
                    )
                    .optional()?;
                let Some((requested_at, at, saved, trashed)) = result else {
                    continue;
                };
                // Empty acceptance is final for Pi. Trash is reversible, unlike purge.
                if trashed {
                    return Err(crate::TrashTransitionError::AlreadyTrashed.into());
                }
                if let Some(won) = saved {
                    if won {
                        accepted.push(id.clone());
                    }
                    continue;
                }
                if at.is_some() {
                    // Another session at this address already owns the attempt.
                    continue;
                }
                // If recovery wins the race with a delayed request, keep that
                // request from confirming a turn that Pi has already discarded.
                if record.execute(params![id, batch, !recover])? != 1 {
                    return Err(rusqlite::Error::StatementChangedRows(0).into());
                }
                if recover {
                    continue;
                }
                let previous = NotificationState::from(at);
                let next = transition(previous, Change::Pickup(now.max(requested_at)))?;
                if next != previous
                    && let NotificationState::PickedUp(at) = next
                {
                    let count = update.execute(params![at, id])?;
                    if count != 1 {
                        return Err(rusqlite::Error::StatementChangedRows(count).into());
                    }
                    changed = true;
                }
                accepted.push(id.clone());
            }
        }
        tx.commit()?;
        Ok(PickupResult { accepted, changed })
    }

    pub fn prepare_notifications(
        &mut self,
        thread: &str,
        sender: &str,
        request: NotificationRequest<'_>,
        now: u64,
        max_bytes: usize,
    ) -> Result<NotificationBatch<'_>, StoreError> {
        let cfg = self.cfg;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut answered = None;
        let deliveries = match request {
            NotificationRequest::Post {
                kind,
                body,
                recipients,
            } => {
                let principal = Principal::Human { id: sender.into() };
                let msg = Self::append_message_on_tx(&tx, thread, &principal, kind, body, now)?;
                answered = Self::answer_in_words_on_tx(&tx, cfg, thread, &principal, now)?;
                recipients
                    .iter()
                    .map(|recipient| (msg.clone(), *recipient))
                    .collect::<Vec<_>>()
            }
            NotificationRequest::Reroute {
                delivery_ids,
                recipient,
            } => {
                let messages = take_waiting(&tx, thread, sender, delivery_ids, max_bytes)?;
                messages.into_iter().map(|msg| (msg, recipient)).collect()
            }
        };
        let replies = deliveries
            .into_iter()
            .map(|(msg, recipient)| {
                let receipt = insert_delivery(&tx, &msg, recipient, now)?;
                Ok((msg, receipt))
            })
            .collect::<Result<_, StoreError>>()?;
        Ok(NotificationBatch { tx, replies, answered })
    }
}

/// Add the delivery of a post to one agent. An agent that has the post does not get it again.
pub(crate) fn insert_delivery(
    tx: &Connection,
    msg: &StoredMessage,
    recipient: Recipient<'_>,
    now: u64,
) -> Result<ForumNotification, StoreError> {
    let has = tx
        .prepare_cached("SELECT EXISTS(SELECT 1 FROM forum_notifications WHERE message_id=?1 AND notify_peer=?2)")?
        .query_row(params![msg.id, recipient.address], |row| row.get(0))?;
    if has {
        return Err(StoreError::StaleNotification);
    }
    let delivery_id = uuid::Builder::from_random_bytes(rand::random())
        .into_uuid()
        .to_string();
    tx.prepare_cached(
        "INSERT INTO forum_notifications(message_id,delivery_id,notify_peer,recipient_id,requested_at)
         VALUES(?1,?2,?3,?4,?5)",
    )?
    .insert(params![msg.id, delivery_id, recipient.address, recipient.principal, now])?;
    Ok(ForumNotification {
        thread_id: msg.thread_id.clone(),
        message_id: msg.id.clone(),
        delivery_id,
        notify_peer: recipient.address.into(),
        requested_at: now,
        state: NotificationState::Waiting(()),
    })
}

/// Take the previous attempts inside the write transaction. A stale ID, a foreign
/// sender or a pickup rolls back the whole set. Never load the entire thread.
fn take_waiting(
    tx: &Transaction<'_>,
    thread: &str,
    sender: &str,
    ids: &[String],
    mut left: usize,
) -> Result<Vec<StoredMessage>, StoreError> {
    let mut lookup = tx.prepare(
        "SELECT m.rowid, m.id, m.kind, m.body, m.created_at, h.handle, n.picked_up_at
         FROM forum_notifications n JOIN messages m ON m.id=n.message_id
         JOIN threads t ON t.id=m.thread_id JOIN handles h ON h.principal_id=m.author
         WHERE n.delivery_id=?1 AND t.id=?2 AND t.trashed_at IS NULL
           AND m.via='human' AND m.author=?3",
    )?;
    let mut remove = tx.prepare("DELETE FROM forum_notifications WHERE delivery_id=?1")?;
    let mut rows = Vec::with_capacity(ids.len());
    for id in ids {
        let (rowid, msg, picked_up_at) = lookup
            .query_row(params![id, thread, sender], |row| {
                let msg = StoredMessage {
                    id: row.get(1)?,
                    thread_id: thread.into(),
                    via: "human".into(),
                    author: sender.into(),
                    author_handle: row.get(5)?,
                    kind: row.get(2)?,
                    body: row.get(3)?,
                    created_at: row.get(4)?,
                    reactions: Vec::new(),
                    read_by: Vec::new(),
                };
                Ok((row.get::<_, i64>(0)?, msg, row.get::<_, Option<u64>>(6)?))
            })
            .optional()?
            .ok_or(StoreError::StaleNotification)?;
        transition(picked_up_at.into(), Change::Reroute)?;
        left = left
            .checked_sub(msg.body.len() + msg.kind.len())
            .ok_or(StoreError::NotificationBatchTooLarge)?;
        let count = remove.execute([id])?;
        if count != 1 {
            return Err(rusqlite::Error::StatementChangedRows(count).into());
        }
        rows.push((rowid, msg));
    }
    rows.sort_unstable_by_key(|(rowid, msg)| (msg.created_at, *rowid));
    Ok(rows.into_iter().map(|(_, msg)| msg).collect())
}
