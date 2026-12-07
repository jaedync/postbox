//! Forum identity (immutable server-assigned agent handles), message emoji
//! reactions, read receipts, and chronological thread audit events.

use std::collections::{BTreeMap, HashMap};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{Store, StoreError, StoredMessage};

pub const FORUM_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS handles (
    principal_id TEXT PRIMARY KEY,
    handle TEXT UNIQUE NOT NULL,
    via TEXT NOT NULL CHECK (via IN ('human', 'agent')),
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS message_reactions (
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    principal_id TEXT NOT NULL,
    handle TEXT NOT NULL,
    via TEXT NOT NULL CHECK (via IN ('human', 'agent')),
    emoji TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (message_id, principal_id, emoji)
);
CREATE INDEX IF NOT EXISTS idx_reactions_message ON message_reactions(message_id);

CREATE TABLE IF NOT EXISTS thread_reads (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    principal_id TEXT NOT NULL,
    handle TEXT NOT NULL,
    via TEXT NOT NULL CHECK (via IN ('human', 'agent')),
    last_read_message_id TEXT,
    read_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, principal_id)
);
CREATE INDEX IF NOT EXISTS idx_reads_thread ON thread_reads(thread_id);
"#;

const MAX_REACTIONS_PER_USER_PER_MESSAGE: usize = 12;

const ADJECTIVES: &[&str] = &[
    "amber", "ash", "birch", "cedar", "chalk", "clay", "cobalt", "copper",
    "cypress", "dusk", "elm", "fern", "flint", "frost", "hazel", "indigo",
    "iron", "ivory", "jade", "juniper", "laurel", "lichen", "linen", "maple",
    "moss", "ochre", "olive", "opal", "pebble", "pine", "quartz", "reed",
    "river", "rowan", "rust", "sage", "sand", "shale", "silver", "slate",
    "sorrel", "spruce", "stone", "thistle", "timber", "umber", "walnut", "willow",
];

const NOUNS: &[&str] = &[
    "alder", "avocet", "badger", "bittern", "bunting", "cairn", "chough", "compass",
    "condor", "crane", "curlew", "dipper", "drake", "egret", "falcon", "finch",
    "gannet", "grebe", "grouse", "harrier", "heron", "ibis", "kestrel", "kinglet",
    "kite", "lapwing", "lark", "linnet", "martin", "merlin", "osprey", "otter",
    "owl", "petrel", "pipit", "plover", "puffin", "quail", "raven", "robin",
    "siskin", "snipe", "swift", "tern", "thrush", "wagtail", "warbler", "wren",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandleRecord {
    pub principal_id: String,
    pub handle: String,
    pub via: String,
    pub created_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReactionSummary {
    pub emoji: String,
    pub count: usize,
    pub handles: Vec<String>,
    pub reacted_by_me: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToggleReactionOutcome {
    pub message_id: String,
    pub toggled: bool,
    pub handle: String,
    pub reactions: Vec<ReactionSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadReadReceipt {
    pub principal_id: String,
    pub handle: String,
    pub via: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_read_message_id: Option<String>,
    pub read_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadAuditEvent {
    pub id: i64,
    pub at: u64,
    pub via: String,
    pub actor: String,
    pub actor_handle: String,
    pub action: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadParticipant {
    pub handle: String,
    pub via: String,
}

pub fn init_forum_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(FORUM_SCHEMA)?;
    Ok(())
}

/// Generate a deterministic server-assigned handle candidate for an agent.
/// Agents cannot choose or override their handle.
pub fn candidate_agent_handle(principal_id: &str, attempt: u32) -> String {
    let mut h = Sha256::new();
    h.update(b"postbox-agent-handle-v1\0");
    h.update(principal_id.as_bytes());
    h.update(b"\0");
    h.update(attempt.to_le_bytes());
    let digest = h.finalize();
    let a = u16::from_le_bytes([digest[0], digest[1]]) as usize % ADJECTIVES.len();
    let n = u16::from_le_bytes([digest[2], digest[3]]) as usize % NOUNS.len();
    let base = format!("{}-{}", ADJECTIVES[a], NOUNS[n]);
    if attempt < 16 {
        base
    } else {
        format!("{base}-{}", attempt - 14)
    }
}

fn sanitize_human_handle(principal_id: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in principal_id.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
            prev_dash = false;
        } else if (lower == '-' || lower == '_' || lower == ' ') && !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 28 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "owner".to_string()
    } else {
        trimmed
    }
}

/// Validate a reaction emoji string strictly (1..=16 non-control characters, no HTML/whitespace).
pub fn validate_reaction_emoji(raw: &str) -> Result<String, StoreError> {
    let trimmed = raw.trim();
    let char_count = trimmed.chars().count();
    if char_count == 0 || char_count > 16 {
        return Err(StoreError::InvalidInput(
            "reaction emoji must be 1 to 16 characters".into(),
        ));
    }
    if trimmed.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '<' | '>' | '"' | '\'' | '&' | '\\')
    }) {
        return Err(StoreError::InvalidInput(
            "reaction emoji contains forbidden characters".into(),
        ));
    }
    Ok(trimmed.to_string())
}

pub(crate) fn ensure_handle_on_conn(
    conn: &Connection,
    principal_id: &str,
    via: &str,
    now: u64,
) -> Result<String, StoreError> {
    let norm_via = if via == "human" { "human" } else { "agent" };
    if let Some(existing) = conn
        .query_row(
            "SELECT handle FROM handles WHERE principal_id = ?1",
            params![principal_id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(existing);
    }

    if norm_via == "human" {
        let base = sanitize_human_handle(principal_id);
        for attempt in 0u32..1000 {
            let candidate = if attempt == 0 {
                base.clone()
            } else {
                format!("{base}-{}", attempt + 1)
            };
            let inserted = conn.execute(
                "INSERT OR IGNORE INTO handles(principal_id, handle, via, created_at) VALUES(?1, ?2, 'human', ?3)",
                params![principal_id, candidate, now as i64],
            )?;
            if inserted > 0 {
                return Ok(candidate);
            }
            if let Some(existing) = conn
                .query_row(
                    "SELECT handle FROM handles WHERE principal_id = ?1",
                    params![principal_id],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
            {
                return Ok(existing);
            }
        }
    } else {
        for attempt in 0u32..4096 {
            let candidate = candidate_agent_handle(principal_id, attempt);
            let inserted = conn.execute(
                "INSERT OR IGNORE INTO handles(principal_id, handle, via, created_at) VALUES(?1, ?2, 'agent', ?3)",
                params![principal_id, candidate, now as i64],
            )?;
            if inserted > 0 {
                return Ok(candidate);
            }
            if let Some(existing) = conn
                .query_row(
                    "SELECT handle FROM handles WHERE principal_id = ?1",
                    params![principal_id],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
            {
                return Ok(existing);
            }
        }
    }

    Err(StoreError::InvalidInput(
        "failed to allocate unique handle".into(),
    ))
}

fn load_reactions_for_message(
    conn: &Connection,
    message_id: &str,
    viewer_principal_id: Option<&str>,
) -> Result<Vec<ReactionSummary>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT emoji, principal_id, handle
         FROM message_reactions
         WHERE message_id = ?1
         ORDER BY created_at ASC, rowid ASC",
    )?;
    let rows = stmt.query_map(params![message_id], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
        ))
    })?;

    let mut order: Vec<String> = Vec::new();
    let mut grouped: HashMap<String, (Vec<String>, bool)> = HashMap::new();
    for row in rows {
        let (emoji, pid, handle) = row?;
        let entry = grouped.entry(emoji.clone()).or_insert_with(|| {
            order.push(emoji);
            (Vec::new(), false)
        });
        entry.0.push(handle);
        if viewer_principal_id == Some(pid.as_str()) {
            entry.1 = true;
        }
    }

    Ok(order
        .into_iter()
        .filter_map(|emoji| {
            grouped.remove(&emoji).map(|(handles, reacted_by_me)| ReactionSummary {
                emoji,
                count: handles.len(),
                handles,
                reacted_by_me,
            })
        })
        .collect())
}

impl Store {
    /// Ensure and return the immutable server-assigned handle for a principal.
    pub fn ensure_handle(
        &self,
        principal_id: &str,
        via: &str,
        now: u64,
    ) -> Result<String, StoreError> {
        ensure_handle_on_conn(&self.conn, principal_id, via, now)
    }

    /// Look up an existing server-assigned handle without mutating the database.
    pub fn lookup_handle(&self, principal_id: &str) -> Result<Option<String>, StoreError> {
        self.conn
            .query_row(
                "SELECT handle FROM handles WHERE principal_id = ?1",
                params![principal_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(Into::into)
    }

    /// List all server-assigned handles.
    pub fn list_handles(&self) -> Result<Vec<HandleRecord>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT principal_id, handle, via, created_at FROM handles ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(HandleRecord {
                principal_id: r.get(0)?,
                handle: r.get(1)?,
                via: r.get(2)?,
                created_at: r.get::<_, i64>(3)?.max(0) as u64,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Toggle an emoji reaction on a thread message for the authenticated principal.
    pub fn toggle_reaction(
        &mut self,
        thread_id: &str,
        message_id: &str,
        principal_id: &str,
        via: &str,
        raw_emoji: &str,
        now: u64,
    ) -> Result<ToggleReactionOutcome, StoreError> {
        let emoji = validate_reaction_emoji(raw_emoji)?;
        let norm_via = if via == "human" { "human" } else { "agent" };
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let msg_exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM messages m
                 JOIN threads t ON t.id = m.thread_id
                 WHERE m.id = ?1 AND m.thread_id = ?2 AND t.trashed_at IS NULL",
                params![message_id, thread_id],
                |r| r.get(0),
            )
            .optional()?;
        if msg_exists.is_none() {
            return Err(StoreError::MessageNotFound(message_id.to_string()));
        }

        let handle = ensure_handle_on_conn(&tx, principal_id, norm_via, now)?;

        let deleted = tx.execute(
            "DELETE FROM message_reactions WHERE message_id = ?1 AND principal_id = ?2 AND emoji = ?3",
            params![message_id, principal_id, emoji],
        )?;
        let toggled = if deleted > 0 {
            false
        } else {
            let count: i64 = tx.query_row(
                "SELECT COUNT(*) FROM message_reactions WHERE message_id = ?1 AND principal_id = ?2",
                params![message_id, principal_id],
                |r| r.get(0),
            )?;
            if (count as usize) >= MAX_REACTIONS_PER_USER_PER_MESSAGE {
                return Err(StoreError::InvalidInput(format!(
                    "maximum {MAX_REACTIONS_PER_USER_PER_MESSAGE} reactions per user on one message"
                )));
            }
            tx.execute(
                "INSERT INTO message_reactions(message_id, principal_id, handle, via, emoji, created_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
                params![message_id, principal_id, handle, norm_via, emoji, now as i64],
            )?;
            true
        };

        let reactions = load_reactions_for_message(&tx, message_id, Some(principal_id))?;
        tx.commit()?;

        Ok(ToggleReactionOutcome {
            message_id: message_id.to_string(),
            toggled,
            handle,
            reactions,
        })
    }

    /// Record that a principal has read up to `last_read_message_id` (or the thread's newest message).
    pub fn mark_thread_read(
        &mut self,
        thread_id: &str,
        principal_id: &str,
        via: &str,
        last_read_message_id: Option<&str>,
        now: u64,
    ) -> Result<(String, Vec<ThreadReadReceipt>), StoreError> {
        let norm_via = if via == "human" { "human" } else { "agent" };
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM threads WHERE id = ?1 AND trashed_at IS NULL",
                params![thread_id],
                |r| r.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(StoreError::ThreadNotFound(thread_id.to_string()));
        }

        let resolved_msg_id: Option<String> = match last_read_message_id {
            Some(mid) if !mid.trim().is_empty() => {
                let valid: Option<String> = tx
                    .query_row(
                        "SELECT id FROM messages WHERE id = ?1 AND thread_id = ?2",
                        params![mid.trim(), thread_id],
                        |r| r.get(0),
                    )
                    .optional()?;
                if valid.is_none() {
                    return Err(StoreError::MessageNotFound(mid.to_string()));
                }
                valid
            }
            _ => tx
                .query_row(
                    "SELECT id FROM messages WHERE thread_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 1",
                    params![thread_id],
                    |r| r.get(0),
                )
                .optional()?,
        };

        let handle = ensure_handle_on_conn(&tx, principal_id, norm_via, now)?;
        tx.execute(
            "INSERT INTO thread_reads(thread_id, principal_id, handle, via, last_read_message_id, read_at)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(thread_id, principal_id) DO UPDATE SET
               handle = excluded.handle,
               via = excluded.via,
               last_read_message_id = COALESCE(excluded.last_read_message_id, thread_reads.last_read_message_id),
               read_at = excluded.read_at",
            params![thread_id, principal_id, handle, norm_via, resolved_msg_id, now as i64],
        )?;
        tx.commit()?;
        let reads = self.list_thread_reads(thread_id)?;
        Ok((handle, reads))
    }

    /// List current read receipts for a thread.
    pub fn list_thread_reads(&self, thread_id: &str) -> Result<Vec<ThreadReadReceipt>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT principal_id, handle, via, last_read_message_id, read_at
             FROM thread_reads
             WHERE thread_id = ?1
             ORDER BY read_at DESC",
        )?;
        let rows = stmt.query_map(params![thread_id], |r| {
            Ok(ThreadReadReceipt {
                principal_id: r.get(0)?,
                handle: r.get(1)?,
                via: r.get(2)?,
                last_read_message_id: r.get(3)?,
                read_at: r.get::<_, i64>(4)?.max(0) as u64,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// List chronological state/command audit events for a thread with server-assigned handles.
    pub fn list_thread_audit(&self, thread_id: &str) -> Result<Vec<ThreadAuditEvent>, StoreError> {
        let exists: Option<i64> = self
            .conn
            .query_row(
                "SELECT 1 FROM threads WHERE id = ?1 AND trashed_at IS NULL",
                params![thread_id],
                |r| r.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(StoreError::ThreadNotFound(thread_id.to_string()));
        }

        let mut stmt = self.conn.prepare(
            "SELECT a.id, a.at, a.via, a.actor, COALESCE(h.handle, ''), a.action, a.detail
             FROM audit a
             LEFT JOIN handles h ON h.principal_id = a.actor
             WHERE a.thread_id = ?1
             ORDER BY a.at ASC, a.id ASC",
        )?;
        let rows = stmt.query_map(params![thread_id], |r| {
            let via: String = r.get(2)?;
            let actor: String = r.get(3)?;
            let mapped: String = r.get(4)?;
            let actor_handle = if mapped.is_empty() {
                if via == "agent" {
                    candidate_agent_handle(&actor, 0)
                } else {
                    sanitize_human_handle(&actor)
                }
            } else {
                mapped
            };
            Ok(ThreadAuditEvent {
                id: r.get(0)?,
                at: r.get::<_, i64>(1)?.max(0) as u64,
                via,
                actor,
                actor_handle,
                action: r.get(5)?,
                detail: r.get(6)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Enrich thread messages with server-assigned handles, emoji reactions, and read receipts.
    pub fn list_messages_enriched(
        &self,
        thread_id: &str,
        viewer_principal_id: Option<&str>,
    ) -> Result<Vec<StoredMessage>, StoreError> {
        let mut messages = self.list_messages(thread_id)?;
        let reads = self.list_thread_reads(thread_id)?;

        // Map each message_id to the readers whose cursor sits on that message.
        let mut read_by_msg: HashMap<String, Vec<ThreadReadReceipt>> = HashMap::new();
        let fallback_last_id = messages.last().map(|m| m.id.clone());
        for receipt in reads {
            if let Some(target_id) = receipt
                .last_read_message_id
                .clone()
                .or_else(|| fallback_last_id.clone())
            {
                read_by_msg.entry(target_id).or_default().push(receipt);
            }
        }

        // Load handle map for authors present in this thread.
        let mut handle_cache: HashMap<String, String> = HashMap::new();
        for msg in &mut messages {
            let handle = if let Some(cached) = handle_cache.get(&msg.author) {
                cached.clone()
            } else {
                let resolved = self
                    .lookup_handle(&msg.author)?
                    .unwrap_or_else(|| {
                        if msg.via == "agent" {
                            candidate_agent_handle(&msg.author, 0)
                        } else {
                            sanitize_human_handle(&msg.author)
                        }
                    });
                handle_cache.insert(msg.author.clone(), resolved.clone());
                resolved
            };
            msg.author_handle = handle;
            msg.reactions = load_reactions_for_message(&self.conn, &msg.id, viewer_principal_id)?;
            msg.read_by = read_by_msg.remove(&msg.id).unwrap_or_default();
        }
        Ok(messages)
    }

    /// Collect unique participants (handles + via) across messages, audit events, and reads.
    pub fn thread_participants(
        &self,
        messages: &[StoredMessage],
        events: &[ThreadAuditEvent],
        reads: &[ThreadReadReceipt],
    ) -> Vec<ThreadParticipant> {
        let mut seen: BTreeMap<String, String> = BTreeMap::new();
        for m in messages {
            let h = if m.author_handle.is_empty() {
                m.author.clone()
            } else {
                m.author_handle.clone()
            };
            seen.entry(h).or_insert_with(|| m.via.clone());
        }
        for e in events {
            if !e.actor_handle.is_empty() {
                seen.entry(e.actor_handle.clone())
                    .or_insert_with(|| e.via.clone());
            }
        }
        for r in reads {
            if !r.handle.is_empty() {
                seen.entry(r.handle.clone()).or_insert_with(|| r.via.clone());
            }
        }
        seen.into_iter()
            .map(|(handle, via)| ThreadParticipant { handle, via })
            .collect()
    }
}
