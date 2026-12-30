//! Durable SQLite WAL + FTS5 storage engine for Postbox.
//!
//! All state transitions execute inside `BEGIN IMMEDIATE` transactions through
//! `postbox_core::machine::apply`, enforcing atomic CAS claims, human-authority
//! provenance (`via: human | agent | public`), and FTS5 search synchronization.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use postbox_core::{
    apply, Command, Config, Principal, SubMode, Target, ThreadRecord, ThreadState,
    TransitionError, TransitionOutcome,
};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

pub mod activity;
pub mod agent_wakes;
pub mod artifacts;
pub mod auth_settings;
pub mod channels;
pub mod client_errors;
pub mod delivery;
pub mod forum;
pub mod notifications;
pub mod profile_photos;
pub mod read_pool;
pub mod remote_routes;
pub mod session_history;
pub mod trash;
pub mod workers;

pub use read_pool::{ReadStoreGuard, StoreReadPool, DEFAULT_READ_POOL_SIZE};
pub use remote_routes::RemoteRouteRecord;
pub use rusqlite;
pub use activity::{
    canonical_pair, parse_pair_filter, transition_activity_status, ActiveLeaseSummary,
    ActivityFeed, ActivityFilter, ActivityGraph, ActivityGraphEdge, ActivityGraphNode,
    ActivityItem, ActivityKind, ActivityStatus, ActivityVisibility, ClaimPeerOutcome,
    ConversationSummary, NewActivity, PeerActivity, ReleasePeerOutcome, TransferPeerOutcome,
    ACTIVITY_PRUNE_THRESHOLD, ACTIVITY_RETENTION_CAP, ACTIVITY_RETENTION_CAP_ENV,
    DEFAULT_ACTIVITY_LIMIT, MAX_ACTIVITY_CONVERSATIONS, MAX_ACTIVITY_GRAPH_EDGES,
    MAX_ACTIVITY_GRAPH_NODES, MAX_ACTIVITY_LIMIT, MAX_CONVERSATION_BODY_BYTES,
    MAX_PROTECTED_PENDING_ASKS,
};
pub use auth_settings::{
    hash_password, pbkdf2_hmac_sha256, verify_password_against, verify_stored_hash, PasswordStatus,
    PBKDF2_ITERATIONS,
};
pub use delivery::{
    backfill_answered_forms, form_consent, transition_delivery, DeliveryRecord, DeliveryStage,
    DeliveryTarget, DeliveryTransitionEvent, DeliveryView, FormConsent,
};
pub use forum::{
    candidate_agent_handle, is_handle_unreferenced_on_conn, sanitize_agent_display_name,
    sanitize_agent_label, validate_reaction_emoji, HandleRecord, ReactionSummary, ThreadAuditEvent,
    ThreadParticipant, ThreadReadReceipt, ToggleReactionOutcome, DEFAULT_LIST_AUDIT_LIMIT,
    MAX_LAST_ACTIVITY_MAP_LIMIT, MAX_LIST_AUDIT_LIMIT,
};
pub use trash::{
    transition_trash_state, TrashCommand, TrashListing, TrashReceipt, TrashState, TrashSweepReport,
    TrashTransitionError, TrashedArtifact, TrashedThread, DEFAULT_TRASH_TTL_SECS,
};

/// Default lifetime (30 days) for browser session tokens (password login and LAN sessions).
pub const DEFAULT_SESSION_TTL_SECS: u64 = 30 * 24 * 60 * 60;
/// Default page limit for [`Store::list_threads_paginated`].
pub const DEFAULT_LIST_THREADS_LIMIT: usize = 500;
/// Maximum page limit for [`Store::list_threads_paginated`].
pub const MAX_LIST_THREADS_LIMIT: usize = 1_000;
/// Default page limit for [`Store::list_messages`] and [`Store::list_messages_enriched`].
pub const DEFAULT_LIST_MESSAGES_LIMIT: usize = 2_000;
/// Maximum page limit for [`Store::list_messages_paginated`] and [`Store::list_messages_enriched_paginated`].
pub const MAX_LIST_MESSAGES_LIMIT: usize = 5_000;
/// Default page limit for [`Store::list_tokens`].
pub const DEFAULT_LIST_TOKENS_LIMIT: usize = 1_000;
/// Maximum page limit for [`Store::list_tokens_paginated`].
pub const MAX_LIST_TOKENS_LIMIT: usize = 2_000;

pub(crate) fn current_unix_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

const SCHEMA: &str = r#"
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;

CREATE TABLE IF NOT EXISTS tokens (
    id TEXT PRIMARY KEY,
    hash TEXT UNIQUE NOT NULL,
    via TEXT NOT NULL CHECK (via IN ('human', 'agent')),
    principal_id TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'agent',
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    state_json TEXT NOT NULL,
    phase TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_phase ON threads(phase, updated_at DESC);

CREATE TABLE IF NOT EXISTS forum_follows (
    principal_id TEXT NOT NULL,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    PRIMARY KEY(principal_id, thread_id)
);
CREATE INDEX IF NOT EXISTS idx_forum_follows_thread ON forum_follows(thread_id);

CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    via TEXT NOT NULL CHECK (via IN ('human', 'agent', 'public')),
    author TEXT NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_messages_author ON messages(author);

CREATE TABLE IF NOT EXISTS answers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    via TEXT NOT NULL CHECK (via IN ('human', 'agent', 'public')),
    principal_id TEXT NOT NULL,
    data_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_answers_thread ON answers(thread_id);

CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    thread_id TEXT,
    via TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_thread ON audit(thread_id, at);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit(actor);

CREATE VIRTUAL TABLE IF NOT EXISTS fts_search USING fts5(
    thread_id UNINDEXED,
    title,
    body,
    tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS event_journal_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    updated_at INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO event_journal_meta (id, last_seq, updated_at) VALUES (1, 0, 0);

-- Deleting a thread or artifact also deletes its replay payload.
CREATE TABLE IF NOT EXISTS event_replay (
    seq INTEGER PRIMARY KEY CHECK (seq > 0),
    event_json TEXT NOT NULL CHECK (json_extract(event_json, '$.seq') IS seq),
    thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
    artifact_id TEXT REFERENCES artifacts(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_event_replay_thread ON event_replay(thread_id);
CREATE INDEX IF NOT EXISTS idx_event_replay_artifact ON event_replay(artifact_id);
CREATE INDEX IF NOT EXISTS idx_audit_thread_deletion ON audit(thread_id)
    WHERE action IN ('trash_thread', 'purge_thread');
"#;

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("sqlite error: {0}")]
    Sql(#[from] rusqlite::Error),
    #[error("serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("transition rejected: {0}")]
    Transition(#[from] TransitionError),
    #[error("thread `{0}` not found")]
    ThreadNotFound(String),
    #[error("message `{0}` not found")]
    MessageNotFound(String),
    #[error("channel `{0}` not found")]
    ChannelNotFound(String),
    #[error("channel `{0}` exists already")]
    ChannelExists(String),
    #[error("channel `{0}` is archived")]
    ChannelArchived(String),
    #[error("the thread is in channel `{0}` already, and only a person moves it")]
    ThreadPlaced(String),
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("the acknowledgment does not match the current form and answer")]
    StaleDelivery,
    #[error("a notification is no longer waiting for this sender and thread")]
    StaleNotification,
    #[error("notification batch exceeds the replay limit")]
    NotificationBatchTooLarge,
    #[error("token `{0}` not found")]
    TokenNotFound(String),
    #[error("token `{0}` is already revoked")]
    TokenAlreadyRevoked(String),
    #[error("an active human token already exists; pass --force to issue another")]
    HumanTokenAlreadyExists,
    #[error("invalid token scope `{0}`")]
    InvalidScope(String),
    #[error("invalid search query: {0}")]
    InvalidSearchQuery(String),
    #[error("invalid token")]
    Unauthorized,
    #[error("trash error: {0}")]
    Trash(#[from] TrashTransitionError),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdminStats {
    pub db_bytes: u64,
    pub threads_total: u64,
    pub artifacts_total: u64,
    pub trash_total: u64,
}

#[derive(Debug, Clone, Default)]
pub struct SweepReport {
    pub changed: Vec<String>,
    pub errors: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredToken {
    pub id: String,
    pub scope: String,
    pub principal_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
    pub label: String,
    pub created_at: u64,
    pub revoked_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThreadSummary {
    pub id: String,
    pub slug: String,
    pub title: String,
    pub record: ThreadRecord,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
    /// Kind of the linked artifact (`artifact_id`), for example `form`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_kind: Option<String>,
    /// Current immutable revision of the linked artifact.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_rev: Option<u64>,
    /// Current server revision of the linked artifact; form answers must send this value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_server_rev: Option<u64>,
    /// Viewer, poster and size of the current revision; null for an artifact without files.
    #[serde(default)]
    pub artifact_view: Option<artifacts::ThreadArtifactView>,
    /// Who published the linked artifact.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_author: Option<ThreadParticipant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_handle: Option<String>,
    /// One entry per handle, same rules as the timeline, plus live artifact authors.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub participants: Vec<ThreadParticipant>,
    /// Distinct message authors (`handle`, `via`), most recent post first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub contributors: Vec<ThreadParticipant>,
    #[serde(default)]
    pub message_count: u64,
    #[serde(default)]
    pub unread_for_human: bool,
    /// The signed-in human's report cursor is independent of the shared discussion cursor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_unread: Option<bool>,
    /// A personal view preference, never an agent wake subscription.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub following: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<DeliveryView>,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredMessage {
    pub id: String,
    pub thread_id: String,
    pub via: String,
    pub author: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub author_handle: String,
    pub kind: String,
    pub body: String,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reactions: Vec<ReactionSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub read_by: Vec<ThreadReadReceipt>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchHit {
    pub thread_id: String,
    /// The specific indexed post. A thread's title row has no message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    pub title: String,
    pub snippet: String,
}

enum SummaryScope<'a> {
    All,
    Phase(&'a str),
    Thread(&'a str),
}

#[derive(Default)]
struct SummaryPeople {
    first_via: BTreeMap<String, String>,
    last_post: HashMap<(String, String), String>,
}

impl SummaryPeople {
    fn into_lists(self) -> (Vec<ThreadParticipant>, Vec<ThreadParticipant>) {
        let participants = self
            .first_via
            .into_iter()
            .map(|(handle, via)| ThreadParticipant { handle, via })
            .collect();
        let mut posts: Vec<_> = self.last_post.into_iter().collect();
        posts.sort_unstable_by(|a, b| b.1.cmp(&a.1));
        let contributors = posts
            .into_iter()
            .map(|((handle, via), _)| ThreadParticipant { handle, via })
            .collect();
        (participants, contributors)
    }
}

struct SummaryRow {
    id: String,
    slug: String,
    title: String,
    state_json: String,
    artifact_id: Option<String>,
    artifact_kind: Option<String>,
    artifact_rev: Option<u64>,
    artifact_server_rev: Option<u64>,
    artifact_author: Option<ThreadParticipant>,
    message_count: u64,
    last_message_preview: Option<String>,
    unread_for_human: bool,
    created_at: u64,
    updated_at: u64,
}

fn message_preview(body: &str) -> Option<String> {
    let trimmed = body.split_whitespace().collect::<Vec<_>>().join(" ");
    let preview: String = trimmed.chars().take(140).collect();
    (!preview.is_empty()).then_some(preview)
}

/// A committed deletion that also invalidates the daemon's in-memory replay cache.
#[derive(Clone, Copy)]
pub enum ReplayPurge<'a> {
    Thread(&'a str),
    Artifact(&'a str),
}

type ReplayPurgeHandler = Box<dyn Fn(ReplayPurge<'_>) + Send>;
type TokenRevokedHandler = Arc<dyn Fn() + Send + Sync>;
type TokenRevokedIdsHandler = Arc<dyn Fn(&[String]) + Send + Sync>;

static NEXT_SAVEPOINT_ID: AtomicU64 = AtomicU64::new(1);

fn next_savepoint_name() -> String {
    let id = NEXT_SAVEPOINT_ID.fetch_add(1, Ordering::Relaxed);
    format!("postbox_sp_{id}")
}

/// Panic-safe RAII savepoint for nested writes inside an already-open `BEGIN IMMEDIATE` transaction.
pub(crate) struct NestedSavepoint<'a> {
    conn: &'a Connection,
    name: String,
    committed: bool,
}

impl<'a> NestedSavepoint<'a> {
    fn new(conn: &'a Connection) -> rusqlite::Result<Self> {
        let name = next_savepoint_name();
        conn.execute_batch(&format!("SAVEPOINT {name}"))?;
        Ok(Self {
            conn,
            name,
            committed: false,
        })
    }

    fn commit(mut self) -> rusqlite::Result<()> {
        self.conn
            .execute_batch(&format!("RELEASE SAVEPOINT {}", self.name))?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for NestedSavepoint<'_> {
    fn drop(&mut self) {
        if !self.committed {
            let _ = self.conn.execute_batch(&format!(
                "ROLLBACK TO SAVEPOINT {}; RELEASE SAVEPOINT {}",
                self.name, self.name
            ));
        }
    }
}

/// Unified write handle that opens `BEGIN IMMEDIATE` when standalone or a `SAVEPOINT`
/// when already executing inside [`Store::with_immediate_tx`].
pub(crate) enum WriteTx<'a> {
    Immediate(rusqlite::Transaction<'a>),
    Savepoint(rusqlite::Savepoint<'a>),
    Nested(NestedSavepoint<'a>),
}

impl Deref for WriteTx<'_> {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        match self {
            Self::Immediate(tx) => tx,
            Self::Savepoint(sp) => sp,
            Self::Nested(sp) => sp.conn,
        }
    }
}

impl WriteTx<'_> {
    pub(crate) fn commit(self) -> rusqlite::Result<()> {
        match self {
            Self::Immediate(tx) => tx.commit(),
            Self::Savepoint(sp) => sp.commit(),
            Self::Nested(sp) => sp.commit(),
        }
    }
}

struct ImmediateTxGuard<'a> {
    store: &'a mut Store,
    committed: bool,
}

impl Drop for ImmediateTxGuard<'_> {
    fn drop(&mut self) {
        if !self.committed {
            let _ = self.store.conn.execute_batch("ROLLBACK");
            self.store.in_tx = false;
        }
    }
}

struct NestedTxGuard<'a> {
    store: &'a mut Store,
    name: String,
    committed: bool,
}

impl Drop for NestedTxGuard<'_> {
    fn drop(&mut self) {
        if !self.committed {
            let _ = self.store.conn.execute_batch(&format!(
                "ROLLBACK TO SAVEPOINT {}; RELEASE SAVEPOINT {}",
                self.name, self.name
            ));
        }
    }
}

pub struct Store {
    conn: Connection,
    cfg: Config,
    in_tx: bool,
    activity_retention_cap: Option<usize>,
    agent_wakes_per_hour: u32,
    on_purge: Option<ReplayPurgeHandler>,
    on_token_revoked: Option<TokenRevokedHandler>,
    on_token_revoked_ids: Option<TokenRevokedIdsHandler>,
    poster_link: Option<artifacts::PosterLink>,
}

/// Stable phase name shared by the SQLite index and the response journal.
pub fn phase_label(state: &ThreadState) -> &'static str {
    match state {
        ThreadState::Inbox => "inbox",
        ThreadState::Working { .. } => "working",
        ThreadState::WaitingAgent { .. } => "waiting_agent",
        ThreadState::Snoozed { .. } => "snoozed",
        ThreadState::Settled => "settled",
    }
}

/// Next clock timestamp when a `Working` lease expires or a `Snoozed` thread wakes.
fn next_due_at(state: &ThreadState) -> Option<i64> {
    match state {
        ThreadState::Working { lease_until, .. } => {
            Some((*lease_until).min(i64::MAX as u64) as i64)
        }
        ThreadState::Snoozed { wake_at } => Some((*wake_at).min(i64::MAX as u64) as i64),
        _ => None,
    }
}

/// The current attachment in the web inbox and in push notifications.
/// A pending gate prefers the newest live form, even after a newer report.
fn current_artifact_id_sql() -> String {
    let live_form_order = delivery::LIVE_FORM_ORDER;
    format!(
        "COALESCE(
            CASE WHEN json_extract(t.state_json, '$.approval.pending') = 1 THEN
                (SELECT id FROM artifacts WHERE thread_id = t.id {live_form_order}) END,
            (SELECT a2.id FROM artifacts a2
             WHERE a2.thread_id = t.id AND a2.trashed_at IS NULL
             ORDER BY a2.updated_at DESC, a2.id DESC LIMIT 1))"
    )
}

pub(crate) fn insert_thread_on_tx(
    tx: &rusqlite::Transaction<'_>,
    slug: &str,
    title: &str,
    initial_state: ThreadState,
    subscribers: impl IntoIterator<Item = (String, SubMode)>,
    now: u64,
) -> Result<(String, ThreadRecord), StoreError> {
    let id = Uuid::now_v7().to_string();
    let mut rec = ThreadRecord::new(std::iter::empty());
    rec.state = initial_state;
    rec.clock = now;
    for (agent, mode) in subscribers {
        rec.subscriptions.insert(agent.clone(), mode);
        rec.wakes_sent.insert(agent.clone(), 0);
        rec.digests_sent.insert(agent, 0);
    }
    let state_json = serde_json::to_string(&rec)?;
    let phase = phase_label(&rec.state);
    let due_at = next_due_at(&rec.state);

    tx.execute(
        "INSERT INTO threads(id, slug, title, state_json, phase, created_at, updated_at, next_due_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![id, slug, title, state_json, phase, now as i64, now as i64, due_at],
    )?;
    tx.execute(
        "INSERT INTO fts_search(thread_id, title, body) VALUES(?1, ?2, '')",
        params![id, title],
    )?;
    tx.execute(
        "INSERT INTO search_threads(hit, thread_id) VALUES(last_insert_rowid(), ?1)",
        params![id],
    )?;
    Ok((id, rec))
}

pub(crate) fn is_fts5_query_error(err: &rusqlite::Error) -> bool {
    let msg = err.to_string().to_ascii_lowercase();
    msg.contains("fts5:")
        || msg.contains("expected integer, got")
        || msg.contains("unterminated string")
        || msg.contains("no such column")
        || msg.contains("unknown special query")
        || msg.contains("malformed match expression")
}

fn map_fts5_err(err: rusqlite::Error) -> StoreError {
    if is_fts5_query_error(&err) {
        StoreError::InvalidSearchQuery("invalid search query".into())
    } else {
        StoreError::Sql(err)
    }
}

fn hash_secret(secret: &str) -> String {
    let mut h = Sha256::new();
    h.update(secret.as_bytes());
    hex::encode(h.finalize())
}

fn generate_token_secret() -> String {
    let mut buf = [0u8; 16];
    let filled = std::fs::File::open("/dev/urandom")
        .and_then(|mut f| {
            use std::io::Read;
            f.read_exact(&mut buf)
        })
        .is_ok();
    if !filled {
        let mut h = Sha256::new();
        h.update(Uuid::now_v7().as_bytes());
        h.update(Uuid::now_v7().as_bytes());
        let digest = h.finalize();
        buf.copy_from_slice(&digest[..16]);
    }
    format!("pbx_{}", hex::encode(buf))
}

fn normalize_scope(scope: &str) -> Result<(&'static str, &'static str), StoreError> {
    match scope.trim().to_ascii_lowercase().as_str() {
        "human" => Ok(("human", "human")),
        "agent" => Ok(("agent", "agent")),
        "read" => Ok(("read", "agent")),
        "keep" => Ok(("keep", "agent")),
        "relay" => Ok(("relay", "agent")),
        other => Err(StoreError::InvalidScope(other.to_string())),
    }
}

// Older FTS rows have no message ID. Each thread inserted a title row first,
// then one row per post, in the same transaction and order as messages. Use
// insertion order, not timestamps, UUIDs or a match on possibly repeated text.
fn migrate_search_posts(conn: &Connection) -> Result<(), StoreError> {
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='search_posts')",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        tx.execute_batch(
            "CREATE TABLE search_posts (
                hit INTEGER PRIMARY KEY,
                message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE
             );
             WITH indexed AS (
                SELECT rowid AS hit, thread_id,
                       row_number() OVER (PARTITION BY thread_id ORDER BY rowid) - 1 AS ordinal,
                       count(*) OVER (PARTITION BY thread_id) - 1 AS total
                FROM fts_search
             ), posts AS (
                SELECT id AS message_id, thread_id,
                       row_number() OVER (PARTITION BY thread_id ORDER BY rowid) AS ordinal,
                       count(*) OVER (PARTITION BY thread_id) AS total
                FROM messages
             )
             INSERT INTO search_posts(hit, message_id)
             SELECT hit, message_id FROM indexed JOIN posts USING(thread_id, ordinal, total);",
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// Map thread title FTS5 rows by rowid so thread purge deletes FTS entries without a full scan.
fn migrate_search_threads(conn: &Connection) -> Result<(), StoreError> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='search_threads')",
        [],
        |row| row.get(0),
    )?;
    if exists {
        return Ok(());
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    let exists_in_tx: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='search_threads')",
        [],
        |row| row.get(0),
    )?;
    if !exists_in_tx {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS search_threads (
                hit INTEGER PRIMARY KEY,
                thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE
             );
             CREATE INDEX IF NOT EXISTS idx_search_threads_thread ON search_threads(thread_id);
             INSERT OR IGNORE INTO search_threads(hit, thread_id)
             SELECT f.rowid, f.thread_id
             FROM fts_search f
             JOIN threads t ON t.id = f.thread_id
             WHERE NOT EXISTS (SELECT 1 FROM search_posts sp WHERE sp.hit = f.rowid);",
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// Add indexed `next_due_at` column on `threads` so the 1s sweeper only visits due threads.
fn migrate_threads_next_due_at(conn: &Connection) -> Result<(), StoreError> {
    let table_has_next_due = |c: &Connection| -> Result<bool, StoreError> {
        let mut stmt = c.prepare("PRAGMA table_info(threads)")?;
        let cols: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(cols.iter().any(|c| c == "next_due_at"))
    };
    let has_idx = |c: &Connection| -> Result<bool, StoreError> {
        Ok(c.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='index' AND name='idx_threads_due')",
            [],
            |r| r.get(0),
        )?)
    };
    if table_has_next_due(conn)? && has_idx(conn)? {
        return Ok(());
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    if !table_has_next_due(&tx)? {
        tx.execute("ALTER TABLE threads ADD COLUMN next_due_at INTEGER", [])?;
        let due_rows: Vec<(String, String)> = {
            let mut s = tx.prepare(
                "SELECT id, state_json FROM threads WHERE phase IN ('working', 'snoozed')",
            )?;
            s.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?
        };
        let mut upd = tx.prepare("UPDATE threads SET next_due_at = ?1 WHERE id = ?2")?;
        for (id, raw) in due_rows {
            if let Ok(rec) = serde_json::from_str::<ThreadRecord>(&raw)
                && let Some(due) = next_due_at(&rec.state)
            {
                upd.execute(params![due, id])?;
            }
        }
    }
    if !has_idx(&tx)? {
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_threads_due ON threads(phase, next_due_at)
             WHERE trashed_at IS NULL AND next_due_at IS NOT NULL;",
        )?;
    }
    tx.commit()?;
    Ok(())
}

fn migrate_tokens(conn: &Connection) -> Result<(), StoreError> {
    let token_cols = |c: &Connection| -> rusqlite::Result<Vec<String>> {
        c.prepare("PRAGMA table_info(tokens)")?
            .query_map([], |r| r.get(1))?
            .collect()
    };
    let cols = token_cols(conn)?;
    if cols.iter().any(|c| c == "scope") && cols.iter().any(|c| c == "expires_at") {
        return Ok(());
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    let cols = token_cols(&tx)?;
    if !cols.iter().any(|c| c == "scope") {
        // A failed backfill must not leave human tokens with the new default scope.
        tx.execute("ALTER TABLE tokens ADD COLUMN scope TEXT NOT NULL DEFAULT 'agent'", [])?;
        tx.execute("UPDATE tokens SET scope = via WHERE via IN ('human', 'agent')", [])?;
    }
    if !cols.iter().any(|c| c == "expires_at") {
        tx.execute("ALTER TABLE tokens ADD COLUMN expires_at INTEGER", [])?;
    }
    tx.commit()?;
    Ok(())
}

impl Store {
    pub fn open(path: impl AsRef<Path>, cfg: Config) -> Result<Self, StoreError> {
        let conn = Connection::open(path)?;
        conn.execute_batch(SCHEMA)?;
        session_history::init_schema(&conn)?;
        migrate_search_posts(&conn)?;
        migrate_search_threads(&conn)?;
        migrate_tokens(&conn)?;
        artifacts::migrate(&conn)?;
        trash::migrate(&conn)?;
        artifacts::migrate_library_index(&conn)?;
        migrate_threads_next_due_at(&conn)?;
        forum::init_forum_schema(&conn)?;
        notifications::init_schema(&conn)?;
        channels::init_schema(&conn)?;
        client_errors::init_schema(&conn)?;
        workers::init_schema(&conn)?;
        delivery::init_schema(&conn)?;
        auth_settings::init_schema(&conn)?;
        delivery::backfill_answered_forms(&conn)?;
        activity::init_activity_schema(&conn)?;
        remote_routes::init_schema(&conn)?;
        forum::migrate_legacy_agent_handles(&conn)?;
        Ok(Self {
            conn,
            cfg,
            in_tx: false,
            activity_retention_cap: activity::env_activity_retention_cap(),
            agent_wakes_per_hour: agent_wakes::env_wakes_per_hour(),
            on_purge: None,
            on_token_revoked: None,
            on_token_revoked_ids: None,
            poster_link: None,
        })
    }

    /// Open a read-only WAL connection (`SQLITE_OPEN_READ_ONLY`, `query_only = ON`, `busy_timeout = 5000`).
    /// Never runs migrations or opens write transactions.
    pub fn open_read_only(path: impl AsRef<Path>, cfg: Config) -> Result<Self, StoreError> {
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(path, flags)?;
        conn.execute_batch(
            "PRAGMA busy_timeout = 5000;
             PRAGMA query_only = ON;
             PRAGMA temp_store = MEMORY;",
        )?;
        Ok(Self {
            conn,
            cfg,
            in_tx: false,
            activity_retention_cap: None,
            agent_wakes_per_hour: 0,
            on_purge: None,
            on_token_revoked: None,
            on_token_revoked_ids: None,
            poster_link: None,
        })
    }

    pub fn open_in_memory(cfg: Config) -> Result<Self, StoreError> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(SCHEMA)?;
        session_history::init_schema(&conn)?;
        migrate_search_posts(&conn)?;
        migrate_search_threads(&conn)?;
        migrate_tokens(&conn)?;
        artifacts::migrate(&conn)?;
        trash::migrate(&conn)?;
        artifacts::migrate_library_index(&conn)?;
        migrate_threads_next_due_at(&conn)?;
        forum::init_forum_schema(&conn)?;
        notifications::init_schema(&conn)?;
        channels::init_schema(&conn)?;
        client_errors::init_schema(&conn)?;
        workers::init_schema(&conn)?;
        delivery::init_schema(&conn)?;
        auth_settings::init_schema(&conn)?;
        delivery::backfill_answered_forms(&conn)?;
        activity::init_activity_schema(&conn)?;
        remote_routes::init_schema(&conn)?;
        forum::migrate_legacy_agent_handles(&conn)?;
        Ok(Self {
            conn,
            cfg,
            in_tx: false,
            activity_retention_cap: activity::env_activity_retention_cap(),
            agent_wakes_per_hour: agent_wakes::env_wakes_per_hour(),
            on_purge: None,
            on_token_revoked: None,
            on_token_revoked_ids: None,
            poster_link: None,
        })
    }

    /// Configured optional retention cap for non-pending rows in `peer_traffic` (`None` = unlimited).
    pub fn activity_retention_cap(&self) -> Option<usize> {
        self.activity_retention_cap
    }

    /// Override the optional retention cap for non-pending rows in `peer_traffic`.
    /// Pending asks are never pruned regardless of this cap.
    pub fn set_activity_retention_cap(&mut self, cap: Option<usize>) {
        self.activity_retention_cap = cap.filter(|&c| c > 0);
    }

    /// File path of the underlying SQLite database, or `None` for an in-memory store.
    pub fn db_path(&self) -> Option<PathBuf> {
        self.conn
            .path()
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
    }

    /// Open a bounded WAL read-only connection pool sharing this database file and poster signer.
    /// Returns `Ok(None)` for in-memory stores.
    pub fn open_read_pool(&self, size: usize) -> Result<Option<StoreReadPool>, StoreError> {
        let Some(path) = self.db_path() else {
            return Ok(None);
        };
        StoreReadPool::open(&path, self.cfg, size, self.poster_link.clone()).map(Some)
    }

    pub fn on_replay_purge(&mut self, handler: impl Fn(ReplayPurge<'_>) + Send + 'static) {
        self.on_purge = Some(Box::new(handler));
    }

    /// Register a callback invoked synchronously whenever any token is revoked.
    pub fn on_token_revoked(&mut self, handler: impl Fn() + Send + Sync + 'static) {
        self.on_token_revoked = Some(Arc::new(handler));
    }

    /// Register a callback receiving the revoked token IDs synchronously whenever tokens are revoked.
    pub fn on_token_revoked_ids(&mut self, handler: impl Fn(&[String]) + Send + Sync + 'static) {
        self.on_token_revoked_ids = Some(Arc::new(handler));
    }

    fn notify_token_revoked(&self, revoked_ids: &[String]) {
        if let Some(ref handler) = self.on_token_revoked {
            handler();
        }
        if let Some(ref handler) = self.on_token_revoked_ids {
            handler(revoked_ids);
        }
    }

    /// Return `true` when SQLite is in autocommit mode (no active transaction on this connection).
    pub fn is_autocommit(&self) -> bool {
        self.conn.is_autocommit()
    }

    /// Query `(PRAGMA synchronous, PRAGMA temp_store)` for durability and configuration verification.
    pub fn pragma_synchronous_and_temp_store(&self) -> Result<(i64, i64), StoreError> {
        let sync: i64 = self.conn.query_row("PRAGMA synchronous", [], |r| r.get(0))?;
        let temp: i64 = self.conn.query_row("PRAGMA temp_store", [], |r| r.get(0))?;
        Ok((sync, temp))
    }

    /// Query `(PRAGMA query_only, PRAGMA busy_timeout, PRAGMA temp_store)` on this connection.
    pub fn pragma_read_only_settings(&self) -> Result<(i64, i64, i64), StoreError> {
        let qo: i64 = self.conn.query_row("PRAGMA query_only", [], |r| r.get(0))?;
        let bt: i64 = self.conn.query_row("PRAGMA busy_timeout", [], |r| r.get(0))?;
        let ts: i64 = self.conn.query_row("PRAGMA temp_store", [], |r| r.get(0))?;
        Ok((qo, bt, ts))
    }

    /// Execute `f` inside one `BEGIN IMMEDIATE` transaction so multi-step handlers commit with a
    /// single WAL fsync while preserving `PRAGMA synchronous = FULL` durability.
    /// Nested calls join the enclosing transaction via a SQLite savepoint.
    pub fn with_immediate_tx<T, E>(
        &mut self,
        f: impl FnOnce(&mut Self) -> Result<T, E>,
    ) -> Result<T, E>
    where
        E: From<rusqlite::Error>,
    {
        if self.in_tx {
            let name = next_savepoint_name();
            self.conn.execute_batch(&format!("SAVEPOINT {name}"))?;
            let mut guard = NestedTxGuard {
                store: self,
                name,
                committed: false,
            };
            let result = f(guard.store);
            return match result {
                Ok(val) => {
                    guard
                        .store
                        .conn
                        .execute_batch(&format!("RELEASE SAVEPOINT {}", guard.name))?;
                    guard.committed = true;
                    Ok(val)
                }
                Err(err) => Err(err),
            };
        }
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        self.in_tx = true;
        let guard = ImmediateTxGuard {
            store: self,
            committed: false,
        };
        let result = f(guard.store);
        match result {
            Ok(val) => {
                guard.store.conn.execute_batch("COMMIT")?;
                let mut guard = guard;
                guard.committed = true;
                guard.store.in_tx = false;
                Ok(val)
            }
            Err(err) => Err(err),
        }
    }

    pub(crate) fn begin_write(&mut self) -> rusqlite::Result<WriteTx<'_>> {
        if self.in_tx {
            self.conn.savepoint().map(WriteTx::Savepoint)
        } else {
            self.conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map(WriteTx::Immediate)
        }
    }

    /// Acquire a panic-safe `BEGIN IMMEDIATE` transaction (or nested savepoint when already
    /// inside an active transaction) from `&self` so callers holding an immutable borrow still
    /// serialize writers cleanly under WAL mode.
    pub(crate) fn begin_write_unchecked(&self) -> rusqlite::Result<WriteTx<'_>> {
        if !self.in_tx && self.conn.is_autocommit() {
            rusqlite::Transaction::new_unchecked(
                &self.conn,
                rusqlite::TransactionBehavior::Immediate,
            )
            .map(WriteTx::Immediate)
        } else {
            NestedSavepoint::new(&self.conn).map(WriteTx::Nested)
        }
    }

    pub fn config(&self) -> Config {
        self.cfg
    }

    /// Return the persisted monotonic event journal sequence head (`0` before the first event).
    pub fn get_event_seq(&self) -> Result<u64, StoreError> {
        let seq: Option<i64> = self
            .conn
            .query_row(
                "SELECT last_seq FROM event_journal_meta WHERE id = 1",
                [],
                |r| r.get(0),
            )
            .optional()?;
        Ok(seq.unwrap_or(0).max(0) as u64)
    }

    /// Monotonically advance the persisted event journal sequence head (`last_seq = MAX(last_seq, seq)`).
    /// Never moves the stored counter backward even under out-of-order calls.
    pub fn advance_event_seq(&self, seq: u64, updated_at: u64) -> Result<u64, StoreError> {
        let seq_i64 = i64::try_from(seq)
            .map_err(|_| StoreError::InvalidInput("event_seq exceeds SQLite i64::MAX".into()))?;
        let at_i64 = updated_at.min(i64::MAX as u64) as i64;
        self.conn.execute(
            "INSERT INTO event_journal_meta (id, last_seq, updated_at)
             VALUES (1, ?1, ?2)
             ON CONFLICT(id) DO UPDATE SET
                 last_seq = MAX(event_journal_meta.last_seq, excluded.last_seq),
                 updated_at = MAX(event_journal_meta.updated_at, excluded.updated_at)",
            params![seq_i64, at_i64],
        )?;
        self.get_event_seq()
    }

    /// Commit the event, its inclusive replay floor and the head in one WAL transaction.
    /// `keep_from > seq` records only the head for an event larger than the replay budget.
    /// Return false when the linked object disappeared before publication. Never
    /// turn such an event into unlinked history that survives a permanent purge.
    pub fn persist_replay_event(
        &mut self,
        seq: u64,
        at: u64,
        event_json: &str,
        keep_from: u64,
    ) -> Result<bool, StoreError> {
        self.persist_publication(seq, at, event_json, keep_from, None)
    }

    /// Local traffic and its replay entry share a single durable commit.
    pub fn persist_publication(
        &mut self,
        seq: u64,
        at: u64,
        event_json: &str,
        keep_from: u64,
        traffic: Option<(&str, PeerActivity<'_>)>,
    ) -> Result<bool, StoreError> {
        let retention_cap = self.activity_retention_cap;
        let tx = self.begin_write()?;
        let visible = Self::persist_publication_on_tx(
            &tx,
            seq,
            at,
            event_json,
            keep_from,
            traffic,
            retention_cap,
        )?;
        tx.commit()?;
        Ok(visible)
    }

    fn persist_publication_on_tx(
        tx: &Connection,
        seq: u64,
        at: u64,
        event_json: &str,
        keep_from: u64,
        traffic: Option<(&str, PeerActivity<'_>)>,
        activity_retention_cap: Option<usize>,
    ) -> Result<bool, StoreError> {
        let advanced = tx.execute(
            "UPDATE event_journal_meta SET last_seq = ?1, updated_at = MAX(updated_at, ?2)
             WHERE id = 1 AND last_seq < ?1",
            params![seq, at],
        )?;
        if advanced != 1 {
            return Err(StoreError::InvalidInput("event sequence did not advance".into()));
        }
        // Peer messages can refer to a thread on another hub. Distinguish an
        // external ID from a deleted local ID using the durable audit trail.
        // The initial trash action also covers automatic expiry. The final
        // purge notification itself is metadata and follows the deletion.
        let (thread, artifact, visible, answer_rev): (Option<String>, Option<String>, bool, Option<u64>) = tx.query_row(
            "WITH ev AS (
                SELECT json_extract(?1, '$.thread_id') AS tid,
                       json_extract(?1, '$.artifact_id') AS aid,
                       json_extract(?1, '$.kind') AS kind,
                       json_extract(?1, '$.phase') AS phase
             )
             SELECT t.id, a.id, CASE
                WHEN ev.aid IS NOT NULL AND a.id IS NULL THEN 0
                WHEN ev.tid IS NULL OR t.id IS NOT NULL THEN 1
                WHEN ev.kind = 'thread_state_changed' AND ev.phase = 'purged' THEN 1
                WHEN ev.kind = 'peer_message' THEN NOT EXISTS(
                    SELECT 1 FROM audit WHERE thread_id = ev.tid
                      AND action IN ('trash_thread', 'purge_thread')
                )
                ELSE 0 END,
                CASE WHEN ev.kind = 'form_answered' THEN json_extract(?1, '$.server_rev') END
             FROM ev
             LEFT JOIN threads t ON t.id = ev.tid
             LEFT JOIN artifacts a ON a.id = ev.aid",
            params![event_json],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        if visible {
            // Keep the revision and decision replayable beyond the bounded journal.
            if let (Some(id), Some(rev)) = (artifact.as_deref(), answer_rev) {
                #[derive(serde::Deserialize)]
                struct AnswerDecision {
                    gate_decision: artifacts::GateDecision,
                }
                let answer: AnswerDecision = serde_json::from_str(event_json)?;
                Self::insert_answer_event(tx, seq, id, rev, answer.gate_decision)?;
            }
            if let Some((sender, activity)) = traffic {
                activity.insert(tx, sender, at, activity_retention_cap)?;
                forum::record_activity_on_conn(tx, sender, at)?;
            }
            tx.execute(
                "DELETE FROM event_replay WHERE seq < ?1",
                params![keep_from],
            )?;
            if seq >= keep_from {
                let count = tx.execute(
                    "INSERT INTO event_replay(seq, event_json, thread_id, artifact_id)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![seq, event_json, thread, artifact],
                )?;
                if count != 1 {
                    return Err(rusqlite::Error::StatementChangedRows(count).into());
                }
            }
        }
        Ok(visible)
    }

    /// Load the newest retained events within both budgets, oldest first.
    pub fn replay_window(
        &self,
        capacity: usize,
        max_bytes: usize,
    ) -> Result<Vec<String>, StoreError> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT event_json FROM event_replay ORDER BY seq DESC LIMIT ?1")?;
        let mut rows = stmt.query(params![capacity])?;
        let mut left = max_bytes;
        let mut events = Vec::new();
        while let Some(row) = rows.next()? {
            let event: String = row.get(0)?;
            let Some(remaining) = left.checked_sub(event.len()) else {
                break;
            };
            left = remaining;
            events.push(event);
        }
        events.reverse();
        Ok(events)
    }

    /// Load `(seq, byte_len)` metadata for all retained `event_replay` rows, oldest first,
    /// without transferring event JSON payloads across FFI.
    pub fn replay_metadata(&self) -> Result<Vec<(u64, usize)>, StoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT seq, length(CAST(event_json AS BLOB)) FROM event_replay ORDER BY seq ASC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                let seq = r.get::<_, i64>(0)?.max(0) as u64;
                let bytes = r.get::<_, i64>(1)?.max(0) as usize;
                Ok((seq, bytes))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Return the oldest retained sequence number in `event_replay`, or `None` when empty.
    pub fn replay_min_seq(&self) -> Result<Option<u64>, StoreError> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT MIN(seq) FROM event_replay")?;
        let min: Option<i64> = stmt.query_row([], |r| r.get(0))?;
        Ok(min.map(|v| v.max(0) as u64))
    }

    /// Stream persisted `event_replay` JSON rows strictly in `(after_seq, through_seq]` in ascending
    /// sequence order, stopping early when `visit` returns `false`.
    pub fn replay_range_visit<F>(
        &self,
        after_seq: u64,
        through_seq: u64,
        mut visit: F,
    ) -> Result<(), StoreError>
    where
        F: FnMut(&str) -> bool,
    {
        if through_seq <= after_seq {
            return Ok(());
        }
        let Ok(after_i64) = i64::try_from(after_seq) else {
            return Ok(());
        };
        let through_i64 = i64::try_from(through_seq).unwrap_or(i64::MAX);
        let mut stmt = self.conn.prepare_cached(
            "SELECT event_json FROM event_replay
             WHERE seq > ?1 AND seq <= ?2
             ORDER BY seq ASC",
        )?;
        let mut rows = stmt.query(params![after_i64, through_i64])?;
        while let Some(row) = rows.next()? {
            let json: String = row.get(0)?;
            if !visit(&json) {
                break;
            }
        }
        Ok(())
    }

    /// Issue a durable scoped bearer token (`human`, `agent`, `read`, `keep`, or `relay`) stored hashed in SQLite.
    pub fn issue_scoped_token(
        &mut self,
        scope: &str,
        principal_id: &str,
        label: &str,
        now: u64,
    ) -> Result<(StoredToken, String), StoreError> {
        self.issue_scoped_token_with_expiry(scope, principal_id, label, now, None)
    }

    /// Issue a durable scoped bearer token with an optional Unix timestamp expiry (`expires_at`).
    pub fn issue_scoped_token_with_expiry(
        &mut self,
        scope: &str,
        principal_id: &str,
        label: &str,
        now: u64,
        expires_at: Option<u64>,
    ) -> Result<(StoredToken, String), StoreError> {
        let (canonical_scope, via) = normalize_scope(scope)?;
        let raw_secret = generate_token_secret();
        let id = Uuid::now_v7().to_string();
        let hash = hash_secret(&raw_secret);
        let clamped_now = now.min(i64::MAX as u64);
        let clamped_expires_at = expires_at.map(|v| v.min(i64::MAX as u64));
        let exp_sql = clamped_expires_at.map(|v| v as i64);
        let now_i64 = clamped_now as i64;
        let tx = self.begin_write()?;
        tx.execute(
            "INSERT INTO tokens(id, hash, via, principal_id, scope, label, created_at, expires_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
            params![
                id,
                hash,
                via,
                principal_id,
                canonical_scope,
                label,
                now_i64,
                exp_sql
            ],
        )?;
        let handle = forum::ensure_handle_on_conn(&tx, principal_id, via, clamped_now)?;
        tx.commit()?;
        Ok((
            StoredToken {
                id,
                scope: canonical_scope.to_string(),
                principal_id: principal_id.to_string(),
                handle: Some(handle),
                label: label.to_string(),
                created_at: clamped_now,
                revoked_at: None,
                expires_at: clamped_expires_at,
            },
            raw_secret,
        ))
    }

    /// Issue a bearer token bound to a server-verified `Principal::Human` or `Principal::Agent`.
    pub fn issue_token(
        &mut self,
        principal: &Principal,
        label: &str,
        now: u64,
    ) -> Result<String, StoreError> {
        let (scope, pid) = match principal {
            Principal::Human { id } => ("human", id.as_str()),
            Principal::Agent { id } => ("agent", id.as_str()),
            Principal::Public => {
                return Err(StoreError::Transition(
                    TransitionError::HumanAuthorityRequired("public"),
                ))
            }
        };
        let (_meta, raw_secret) = self.issue_scoped_token(scope, pid, label, now)?;
        Ok(raw_secret)
    }

    /// Resolve a bearer token against an explicit clock timestamp `now`, failing closed if unknown,
    /// revoked, or expired (`expires_at <= now`). Pre-migration `NULL`-expiry rows remain valid.
    pub fn authenticate_scoped_at(
        &self,
        raw_token: &str,
        now: u64,
    ) -> Result<StoredToken, StoreError> {
        let hash = hash_secret(raw_token);
        let mut stmt = self.conn.prepare_cached(
            "SELECT t.id, CASE WHEN t.via = 'human' AND t.scope = 'agent' THEN 'human' ELSE t.scope END, t.principal_id, h.handle, t.label, t.created_at, t.revoked_at, t.expires_at
             FROM tokens t
             LEFT JOIN handles h ON h.principal_id = t.principal_id
             WHERE t.hash = ?1",
        )?;
        let row: Option<StoredToken> = stmt
            .query_row(params![hash], |r| {
                Ok(StoredToken {
                    id: r.get(0)?,
                    scope: r.get(1)?,
                    principal_id: r.get(2)?,
                    handle: r.get(3)?,
                    label: r.get(4)?,
                    created_at: r.get::<_, i64>(5)?.max(0) as u64,
                    revoked_at: r.get::<_, Option<i64>>(6)?.map(|v| v.max(0) as u64),
                    expires_at: r.get::<_, Option<i64>>(7)?.map(|v| v.max(0) as u64),
                })
            })
            .optional()?;
        match row {
            Some(tok)
                if tok.revoked_at.is_none()
                    && tok.expires_at.is_none_or(|exp| now < exp) =>
            {
                Ok(tok)
            }
            _ => Err(StoreError::Unauthorized),
        }
    }

    /// Resolve a bearer token into its durable scoped token record, failing closed if unknown,
    /// revoked, or expired against wall-clock time.
    pub fn authenticate_scoped(&self, raw_token: &str) -> Result<StoredToken, StoreError> {
        self.authenticate_scoped_at(raw_token, current_unix_secs())
    }

    /// Return true iff the token identified by `token_id` exists, is not revoked, and has not
    /// expired at `now`. Used by open `/api/events` and `/api/wait` streams to end immediately
    /// on revocation, expiry, or password rotation.
    pub fn is_token_active_by_id(&self, token_id: &str, now: u64) -> Result<bool, StoreError> {
        let trimmed = token_id.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        let row: Option<(Option<i64>, Option<i64>)> = self
            .conn
            .prepare_cached("SELECT revoked_at, expires_at FROM tokens WHERE id = ?1")?
            .query_row(params![trimmed], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        Ok(matches!(
            row,
            Some((None, exp)) if exp.is_none_or(|e| now < e.max(0) as u64)
        ))
    }

    /// Resolve a bearer token into its server-enforced `Principal`.
    pub fn authenticate(&self, raw_token: &str) -> Result<Principal, StoreError> {
        let tok = self.authenticate_scoped(raw_token)?;
        match tok.scope.as_str() {
            "human" => Ok(Principal::Human {
                id: tok.principal_id,
            }),
            "agent" | "read" | "keep" => Ok(Principal::Agent {
                id: tok.principal_id,
            }),
            _ => Err(StoreError::Unauthorized),
        }
    }

    /// List bounded token metadata stored in SQLite (never returns hashes or plaintext secrets).
    ///
    /// Prioritizes active (non-revoked, unexpired) tokens ahead of revoked/expired history so
    /// Day-1 bootstrap tokens and newly issued active tokens stay visible even after 1,000+
    /// revoked/expired rows, then orders the selected rows chronologically by `(created_at ASC, id ASC)`.
    pub fn list_tokens(&self) -> Result<Vec<StoredToken>, StoreError> {
        let now_i64 = current_unix_secs().min(i64::MAX as u64) as i64;
        let lim = DEFAULT_LIST_TOKENS_LIMIT as i64;
        let mut stmt = self.conn.prepare_cached(
            "SELECT t.id, CASE WHEN t.via = 'human' AND t.scope = 'agent' THEN 'human' ELSE t.scope END, t.principal_id, h.handle, t.label, t.created_at, t.revoked_at, t.expires_at
             FROM tokens t
             LEFT JOIN handles h ON h.principal_id = t.principal_id
             ORDER BY (t.revoked_at IS NOT NULL OR (t.expires_at IS NOT NULL AND t.expires_at <= ?1)) ASC,
                      t.created_at DESC,
                      t.id DESC
             LIMIT ?2",
        )?;
        let mut rows = stmt
            .query_map(params![now_i64, lim], |r| {
                Ok(StoredToken {
                    id: r.get(0)?,
                    scope: r.get(1)?,
                    principal_id: r.get(2)?,
                    handle: r.get(3)?,
                    label: r.get(4)?,
                    created_at: r.get::<_, i64>(5)?.max(0) as u64,
                    revoked_at: r.get::<_, Option<i64>>(6)?.map(|v| v.max(0) as u64),
                    expires_at: r.get::<_, Option<i64>>(7)?.map(|v| v.max(0) as u64),
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));
        Ok(rows)
    }

    /// List token metadata with explicit `limit` and `after_id` cursor.
    pub fn list_tokens_paginated(
        &self,
        limit: usize,
        after_id: Option<&str>,
    ) -> Result<Vec<StoredToken>, StoreError> {
        let lim = limit.clamp(1, MAX_LIST_TOKENS_LIMIT) as i64;
        let map_tok = |r: &rusqlite::Row<'_>| -> rusqlite::Result<StoredToken> {
            Ok(StoredToken {
                id: r.get(0)?,
                scope: r.get(1)?,
                principal_id: r.get(2)?,
                handle: r.get(3)?,
                label: r.get(4)?,
                created_at: r.get::<_, i64>(5)?.max(0) as u64,
                revoked_at: r.get::<_, Option<i64>>(6)?.map(|v| v.max(0) as u64),
                expires_at: r.get::<_, Option<i64>>(7)?.map(|v| v.max(0) as u64),
            })
        };
        if let Some(cid) = after_id.map(str::trim).filter(|s| !s.is_empty()) {
            let cursor_created: Option<i64> = self
                .conn
                .query_row(
                    "SELECT created_at FROM tokens WHERE id = ?1",
                    params![cid],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(c_at) = cursor_created else {
                return Ok(Vec::new());
            };
            let mut stmt = self.conn.prepare_cached(
                "SELECT t.id, CASE WHEN t.via = 'human' AND t.scope = 'agent' THEN 'human' ELSE t.scope END, t.principal_id, h.handle, t.label, t.created_at, t.revoked_at, t.expires_at
                 FROM tokens t
                 LEFT JOIN handles h ON h.principal_id = t.principal_id
                 WHERE t.created_at > ?1 OR (t.created_at = ?1 AND t.id > ?2)
                 ORDER BY t.created_at ASC, t.id ASC
                 LIMIT ?3",
            )?;
            let rows = stmt
                .query_map(params![c_at, cid, lim], map_tok)?
                .collect::<Result<Vec<_>, _>>()?;
            return Ok(rows);
        }
        let mut stmt = self.conn.prepare_cached(
            "SELECT t.id, CASE WHEN t.via = 'human' AND t.scope = 'agent' THEN 'human' ELSE t.scope END, t.principal_id, h.handle, t.label, t.created_at, t.revoked_at, t.expires_at
             FROM tokens t
             LEFT JOIN handles h ON h.principal_id = t.principal_id
             ORDER BY t.created_at ASC, t.id ASC
             LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![lim], map_tok)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Revoke an active token by ID in SQLite.
    pub fn revoke_token(&mut self, id: &str, now: u64) -> Result<StoredToken, StoreError> {
        let clamped_now = now.min(i64::MAX as u64);
        let now_i64 = clamped_now as i64;
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let existing: Option<StoredToken> = tx
            .query_row(
                "SELECT t.id, CASE WHEN t.via = 'human' AND t.scope = 'agent' THEN 'human' ELSE t.scope END, t.principal_id, h.handle, t.label, t.created_at, t.revoked_at, t.expires_at
                 FROM tokens t
                 LEFT JOIN handles h ON h.principal_id = t.principal_id
                 WHERE t.id = ?1",
                params![id],
                |r| {
                    Ok(StoredToken {
                        id: r.get(0)?,
                        scope: r.get(1)?,
                        principal_id: r.get(2)?,
                        handle: r.get(3)?,
                        label: r.get(4)?,
                        created_at: r.get::<_, i64>(5)?.max(0) as u64,
                        revoked_at: r.get::<_, Option<i64>>(6)?.map(|v| v.max(0) as u64),
                        expires_at: r.get::<_, Option<i64>>(7)?.map(|v| v.max(0) as u64),
                    })
                },
            )
            .optional()?;
        let mut tok = existing.ok_or_else(|| StoreError::TokenNotFound(id.to_string()))?;
        if tok.revoked_at.is_some() {
            return Err(StoreError::TokenAlreadyRevoked(id.to_string()));
        }
        tx.execute(
            "UPDATE tokens SET revoked_at = ?1 WHERE id = ?2 AND revoked_at IS NULL",
            params![now_i64, id],
        )?;
        tx.commit()?;
        self.notify_token_revoked(&[id.to_string()]);
        tok.revoked_at = Some(clamped_now);
        Ok(tok)
    }

    /// Revoke all other active `human` tokens across the hub except the caller's own token.
    pub fn revoke_other_human_tokens(
        &mut self,
        _principal_id: &str,
        keep_raw_token: Option<&str>,
        now: u64,
    ) -> Result<usize, StoreError> {
        let now_i64 = now.min(i64::MAX as u64) as i64;
        let keep_hash = keep_raw_token.map(hash_secret);
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let revoked_ids: Vec<String> = match keep_hash {
            Some(ref kh) => {
                let mut stmt = tx.prepare(
                    "SELECT id FROM tokens
                     WHERE (scope = 'human' OR via = 'human')
                       AND revoked_at IS NULL
                       AND hash != ?1",
                )?;
                let res: Vec<String> = stmt
                    .query_map(params![kh], |r| r.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                drop(stmt);
                res
            }
            None => {
                let mut stmt = tx.prepare(
                    "SELECT id FROM tokens
                     WHERE (scope = 'human' OR via = 'human')
                       AND revoked_at IS NULL",
                )?;
                let res: Vec<String> = stmt
                    .query_map([], |r| r.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                drop(stmt);
                res
            }
        };
        let changed = match keep_hash {
            Some(ref kh) => tx.execute(
                "UPDATE tokens
                 SET revoked_at = ?1
                 WHERE (scope = 'human' OR via = 'human')
                   AND revoked_at IS NULL
                   AND hash != ?2",
                params![now_i64, kh],
            )?,
            None => tx.execute(
                "UPDATE tokens
                 SET revoked_at = ?1
                 WHERE (scope = 'human' OR via = 'human')
                   AND revoked_at IS NULL",
                params![now_i64],
            )?,
        };
        tx.commit()?;
        if changed > 0 {
            self.notify_token_revoked(&revoked_ids);
        }
        Ok(changed)
    }

    /// Revoke an active token by its raw secret string. Returns `Ok(true)` if a token was revoked.
    pub fn revoke_token_by_secret(
        &mut self,
        raw_token: &str,
        now: u64,
    ) -> Result<bool, StoreError> {
        let trimmed = raw_token.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        let now_i64 = now.min(i64::MAX as u64) as i64;
        let hash = hash_secret(trimmed);
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let revoked_id: Option<String> = tx
            .query_row(
                "SELECT id FROM tokens WHERE hash = ?1 AND revoked_at IS NULL",
                params![hash],
                |r| r.get(0),
            )
            .optional()?;
        let changed = tx.execute(
            "UPDATE tokens SET revoked_at = ?1 WHERE hash = ?2 AND revoked_at IS NULL",
            params![now_i64, hash],
        )?;
        tx.commit()?;
        if changed > 0 {
            if let Some(id) = revoked_id {
                self.notify_token_revoked(&[id]);
            } else {
                self.notify_token_revoked(&[]);
            }
        }
        Ok(changed > 0)
    }

    /// Return true if at least one non-revoked, unexpired human token exists in SQLite.
    pub fn has_active_human_token(&self) -> Result<bool, StoreError> {
        let now = current_unix_secs().min(i64::MAX as u64) as i64;
        let exists: i64 = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM tokens
             WHERE (scope = 'human' OR via = 'human')
               AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > ?1))",
            params![now],
            |r| r.get(0),
        )?;
        Ok(exists != 0)
    }

    /// Return true if at least one active (non-revoked, unexpired) agent token exists for `principal_id`.
    pub fn has_active_agent_principal(
        &self,
        principal_id: &str,
        now: u64,
    ) -> Result<bool, StoreError> {
        let trimmed = principal_id.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        let now_i64 = now.min(i64::MAX as u64) as i64;
        let exists: i64 = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM tokens
             WHERE principal_id = ?1
               AND scope = 'agent'
               AND via != 'human'
               AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > ?2))",
            params![trimmed, now_i64],
            |r| r.get(0),
        )?;
        Ok(exists != 0)
    }

    /// Return true if any token for `principal_id` belongs to a human principal.
    pub fn has_human_principal(&self, principal_id: &str) -> Result<bool, StoreError> {
        let trimmed = principal_id.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        let exists: i64 = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM tokens
             WHERE principal_id = ?1
               AND (scope = 'human' OR via = 'human'))",
            params![trimmed],
            |r| r.get(0),
        )?;
        Ok(exists != 0)
    }

    /// Atomically issue the initial human bootstrap token, refusing if one already exists unless `force` is true.
    /// A LAN session is a browser that nobody signed in, so it does not count.
    pub fn bootstrap_human_token(
        &mut self,
        principal_id: &str,
        label: &str,
        force: bool,
        now: u64,
    ) -> Result<(StoredToken, String), StoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let clamped_now = now.min(i64::MAX as u64);
        let now_i64 = clamped_now as i64;
        if !force {
            let exists: i64 = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM tokens
                 WHERE (scope = 'human' OR via = 'human')
                   AND revoked_at IS NULL
                   AND (expires_at IS NULL OR expires_at > ?2)
                   AND label <> ?1)",
                params![auth_settings::LAN_SESSION_LABEL, now_i64],
                |r| r.get(0),
            )?;
            if exists != 0 {
                return Err(StoreError::HumanTokenAlreadyExists);
            }
        }
        let raw_secret = generate_token_secret();
        let id = Uuid::now_v7().to_string();
        let hash = hash_secret(&raw_secret);
        tx.execute(
            "INSERT INTO tokens(id, hash, via, principal_id, scope, label, created_at, expires_at) VALUES(?1,?2,'human',?3,'human',?4,?5,NULL)",
            params![id, hash, principal_id, label, now_i64],
        )?;
        let handle = forum::ensure_handle_on_conn(&tx, principal_id, "human", clamped_now)?;
        tx.commit()?;
        Ok((
            StoredToken {
                id,
                scope: "human".to_string(),
                principal_id: principal_id.to_string(),
                handle: Some(handle),
                label: label.to_string(),
                created_at: clamped_now,
                revoked_at: None,
                expires_at: None,
            },
            raw_secret,
        ))
    }

    /// Create a new thread in explicit initial state and index it in FTS5.
    pub fn create_thread(
        &mut self,
        slug: &str,
        title: &str,
        initial_state: ThreadState,
        subscribers: impl IntoIterator<Item = (String, SubMode)>,
        now: u64,
    ) -> Result<ThreadSummary, StoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let (id, rec) = insert_thread_on_tx(&tx, slug, title, initial_state, subscribers, now)?;
        tx.commit()?;

        Ok(ThreadSummary {
            id,
            slug: slug.to_string(),
            title: title.to_string(),
            record: rec,
            artifact_id: None,
            artifact_kind: None,
            artifact_rev: None,
            artifact_server_rev: None,
            artifact_view: None,
            artifact_author: None,
            owner_handle: None,
            participants: Vec::new(),
            contributors: Vec::new(),
            message_count: 0,
            unread_for_human: false,
            artifact_unread: None,
            following: false,
            last_message_preview: None,
            delivery: None,
            created_at: now,
            updated_at: now,
        })
    }

    /// Execute one state transition atomically under `BEGIN IMMEDIATE`.
    pub fn apply_command(
        &mut self,
        thread_id: &str,
        cmd: &Command,
        actor: &Principal,
        now: u64,
    ) -> Result<TransitionOutcome, StoreError> {
        let cfg = self.cfg;
        let tx = self.begin_write()?;
        let raw: Option<String> = tx
            .query_row(
                "SELECT state_json FROM threads WHERE id = ?1 AND trashed_at IS NULL",
                params![thread_id],
                |r| r.get(0),
            )
            .optional()?;
        let raw = raw.ok_or_else(|| StoreError::ThreadNotFound(thread_id.to_string()))?;
        let mut current: ThreadRecord = serde_json::from_str(&raw)?;

        // Always advance clock forward monotonically before applying command if `now > current.clock`.
        if now > current.clock && !matches!(cmd, Command::Tick { .. }) {
            current = apply(&current, &Command::Tick { now }, cfg)?.next;
        }

        Self::commit_command(tx, cfg, thread_id, current, cmd, actor, now)
    }

    /// The post of a person answers a question in words. As with the answer of a form, that is not consent, and the
    /// thread goes back to the agents. A form that still waits keeps its question. Returns the new state, or None
    /// when no question in words waits.
    pub fn answer_in_words(
        &mut self,
        thread_id: &str,
        person: &Principal,
        now: u64,
    ) -> Result<Option<TransitionOutcome>, StoreError> {
        let cfg = self.cfg;
        let tx = self.begin_write()?;
        let outcome = Self::answer_in_words_on_tx(&tx, cfg, thread_id, person, now)?;
        tx.commit()?;
        Ok(outcome)
    }

    pub(crate) fn answer_in_words_on_tx(
        tx: &Connection,
        cfg: Config,
        thread_id: &str,
        person: &Principal,
        now: u64,
    ) -> Result<Option<TransitionOutcome>, StoreError> {
        if !matches!(person, Principal::Human { .. }) {
            return Ok(None);
        }
        let raw: Option<String> = tx
            .query_row(
                "SELECT state_json FROM threads WHERE id = ?1 AND trashed_at IS NULL",
                params![thread_id],
                |r| r.get(0),
            )
            .optional()?;
        let raw = raw.ok_or_else(|| StoreError::ThreadNotFound(thread_id.to_string()))?;
        let mut current: ThreadRecord = serde_json::from_str(&raw)?;
        if !current.approval.pending || delivery::form_waits(tx, thread_id)? {
            return Ok(None);
        }
        if now > current.clock {
            current = apply(&current, &Command::Tick { now }, cfg)?.next;
        }
        let answer = Command::HumanAnswer { principal: person.clone() };
        let answered = Self::write_command(tx, cfg, thread_id, current, &answer, person, now)?;
        let back = Command::HumanHandoff { principal: person.clone(), next_target: Target::Any };
        match Self::write_command(tx, cfg, thread_id, answered.next.clone(), &back, person, now) {
            Ok(outcome) => Ok(Some(outcome)),
            // An agent works in the thread already.
            Err(StoreError::Transition(TransitionError::InvalidState)) => Ok(Some(answered)),
            Err(error) => Err(error),
        }
    }

    /// Only a matching withdrawal can change a hidden parent. Do not tick a
    /// hidden lease or expose the thread through the normal command path.
    pub fn revoke_trashed_form_approval(
        &mut self,
        thread_id: &str,
        answer: &artifacts::StoredFormAnswer,
        actor: &Principal,
        now: u64,
    ) -> Result<bool, StoreError> {
        let cfg = self.cfg;
        let tx = self.begin_write()?;
        let raw: Option<String> = tx.query_row(
            "SELECT t.state_json FROM threads t JOIN approval_scopes s ON s.thread_id = t.id
             WHERE t.id = ?1 AND t.trashed_at IS NOT NULL
               AND s.approved_artifact_id = ?2 AND s.approved_artifact_rev = ?3",
            params![thread_id, answer.artifact_id, answer.artifact_rev],
            |r| r.get(0),
        ).optional()?;
        let Some(raw) = raw else { return Ok(false) };
        let current: ThreadRecord = serde_json::from_str(&raw)?;
        if current.approval.pending || current.approval.approved_by.is_none() {
            return Ok(false);
        }
        let cmd = Command::HumanRevoke { principal: actor.clone() };
        Self::commit_command(tx, cfg, thread_id, current, &cmd, actor, now)?;
        Ok(true)
    }

    fn commit_command(
        tx: WriteTx<'_>,
        cfg: Config,
        thread_id: &str,
        current: ThreadRecord,
        cmd: &Command,
        actor: &Principal,
        now: u64,
    ) -> Result<TransitionOutcome, StoreError> {
        let outcome = Self::write_command(&tx, cfg, thread_id, current, cmd, actor, now)?;
        tx.commit()?;
        Ok(outcome)
    }

    fn write_command(
        tx: &Connection,
        cfg: Config,
        thread_id: &str,
        current: ThreadRecord,
        cmd: &Command,
        actor: &Principal,
        now: u64,
    ) -> Result<TransitionOutcome, StoreError> {
        let outcome = apply(&current, cmd, cfg)?;
        if matches!(cmd, Command::AgentAskHuman { .. }) {
            // A new gate gets a new decision scope (old answers cannot decide it).
            delivery::open_approval_scope(tx, thread_id)?;
        }
        let next_json = serde_json::to_string(&outcome.next)?;
        let next_phase = phase_label(&outcome.next.state);
        let next_due = next_due_at(&outcome.next.state);

        // Advancing an unchanged lease is not a new conversation. Expiration
        // and snooze completion still move the topic when the state changes.
        let quiet_tick = matches!(cmd, Command::Tick { .. }) && current.state == outcome.next.state;
        tx.execute(
            "UPDATE threads SET state_json = ?1, phase = ?2, next_due_at = ?6,
                 updated_at = CASE WHEN ?5 THEN updated_at ELSE ?3 END WHERE id = ?4",
            params![next_json, next_phase, now as i64, thread_id, quiet_tick, next_due],
        )?;
        let detail = serde_json::to_string(cmd)?;
        let actor_id = match actor {
            Principal::Human { id } | Principal::Agent { id } => id.as_str(),
            Principal::Public => "public",
        };
        tx.execute(
            "INSERT INTO audit(at, thread_id, via, actor, action, detail) VALUES(?1,?2,?3,?4,'command',?5)",
            params![now as i64, thread_id, actor.via_label(), actor_id, detail],
        )?;
        Ok(outcome)
    }

    /// Return true when any active non-trashed working thread held by `owners` can be extended
    /// at `now` (used on read-only WAL pool connections to avoid locking the writer on idle heartbeats).
    pub fn has_renewable_leases(
        &self,
        owners: &HashSet<String>,
        now: u64,
    ) -> Result<bool, StoreError> {
        if owners.is_empty() || self.cfg.lease_ttl == 0 {
            return Ok(false);
        }
        let now_i64 = now.min(i64::MAX as u64) as i64;
        let mut stmt = self.conn.prepare_cached(
            "SELECT state_json FROM threads
             WHERE trashed_at IS NULL
               AND phase = 'working'
               AND (next_due_at IS NULL OR next_due_at > ?1)",
        )?;
        let rows = stmt.query_map(params![now_i64], |r| r.get::<_, String>(0))?;
        for row in rows {
            let raw = row?;
            let Ok(rec) = serde_json::from_str::<ThreadRecord>(&raw) else {
                continue;
            };
            if let ThreadState::Working { owner, lease_until } = &rec.state
                && owners.contains(owner)
                && now >= rec.clock
                && now < *lease_until
                && now.saturating_add(self.cfg.lease_ttl) > *lease_until
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Extend every active non-trashed working lease held by `owners` through `postbox_core::apply`
    /// inside a single `BEGIN IMMEDIATE` transaction. Expired leases (`now >= lease_until`) are
    /// never renewed, and `updated_at` and `audit` remain untouched for keepalive heartbeats.
    pub fn renew_active_leases(
        &mut self,
        owners: &HashSet<String>,
        now: u64,
    ) -> Result<Vec<(String, u64)>, StoreError> {
        if owners.is_empty() || self.cfg.lease_ttl == 0 {
            return Ok(Vec::new());
        }
        let cfg = self.cfg;
        let now_i64 = now.min(i64::MAX as u64) as i64;
        let candidates: Vec<String> = {
            let mut stmt = self.conn.prepare_cached(
                "SELECT id, state_json FROM threads
                 WHERE trashed_at IS NULL
                   AND phase = 'working'
                   AND (next_due_at IS NULL OR next_due_at > ?1)",
            )?;
            let rows = stmt.query_map(params![now_i64], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            let mut ids = Vec::new();
            for row in rows {
                let (id, raw) = row?;
                let Ok(rec) = serde_json::from_str::<ThreadRecord>(&raw) else {
                    continue;
                };
                if let ThreadState::Working { owner, lease_until } = &rec.state
                    && owners.contains(owner)
                    && now >= rec.clock
                    && now < *lease_until
                    && now.saturating_add(cfg.lease_ttl) > *lease_until
                {
                    ids.push(id);
                }
            }
            ids
        };
        if candidates.is_empty() {
            return Ok(Vec::new());
        }

        let tx = self.begin_write()?;
        let mut renewed = Vec::new();
        for thread_id in candidates {
            let raw: Option<String> = tx
                .query_row(
                    "SELECT state_json FROM threads WHERE id = ?1 AND trashed_at IS NULL",
                    params![thread_id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(raw) = raw else {
                continue;
            };
            let Ok(mut current) = serde_json::from_str::<ThreadRecord>(&raw) else {
                continue;
            };
            let ThreadState::Working { owner, lease_until } = current.state.clone() else {
                continue;
            };
            if !owners.contains(&owner)
                || now < current.clock
                || now >= lease_until
                || now.saturating_add(cfg.lease_ttl) <= lease_until
            {
                continue;
            }
            if now > current.clock {
                let Ok(ticked) = apply(&current, &Command::Tick { now }, cfg) else {
                    continue;
                };
                current = ticked.next;
            }
            let Ok(outcome) = apply(&current, &Command::AgentRenew { agent: owner }, cfg) else {
                continue;
            };
            let ThreadState::Working {
                lease_until: new_lease_until,
                ..
            } = outcome.next.state
            else {
                continue;
            };
            let next_json = serde_json::to_string(&outcome.next)?;
            let next_phase = phase_label(&outcome.next.state);
            let next_due = next_due_at(&outcome.next.state);
            tx.execute(
                "UPDATE threads SET state_json = ?1, phase = ?2, next_due_at = ?3 WHERE id = ?4",
                params![next_json, next_phase, next_due, thread_id],
            )?;
            renewed.push((thread_id, new_lease_until));
        }
        tx.commit()?;
        Ok(renewed)
    }

    pub fn append_message(
        &mut self,
        thread_id: &str,
        principal: &Principal,
        kind: &str,
        body: &str,
        now: u64,
    ) -> Result<StoredMessage, StoreError> {
        let tx = self.begin_write()?;
        let message = Self::append_message_on_tx(&tx, thread_id, principal, kind, body, now)?;
        tx.commit()?;
        Ok(message)
    }

    fn append_message_on_tx(
        tx: &Connection,
        thread_id: &str,
        principal: &Principal,
        kind: &str,
        body: &str,
        now: u64,
    ) -> Result<StoredMessage, StoreError> {
        let author = match principal {
            Principal::Human { id } | Principal::Agent { id } => id.clone(),
            Principal::Public => return Err(StoreError::Unauthorized),
        };
        let id = Uuid::now_v7().to_string();
        let via = principal.via_label().to_string();
        let title: Option<String> = tx
            .query_row(
                "SELECT title FROM threads WHERE id = ?1 AND trashed_at IS NULL",
                params![thread_id],
                |r| r.get(0),
            )
            .optional()?;
        let title = title.ok_or_else(|| StoreError::ThreadNotFound(thread_id.to_string()))?;
        tx.execute(
            "INSERT INTO messages(id, thread_id, via, author, kind, body, created_at) VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![id, thread_id, via, author, kind, body, now as i64],
        )?;
        tx.execute(
            "UPDATE threads SET updated_at = ?1 WHERE id = ?2",
            params![now as i64, thread_id],
        )?;
        let author_handle =
            forum::record_thread_read_on_tx(tx, thread_id, &author, &via, Some(&id), now)?;
        tx.execute(
            "INSERT INTO fts_search(thread_id, title, body) VALUES(?1, ?2, ?3)",
            params![thread_id, title, body],
        )?;
        tx.execute(
            "INSERT INTO search_posts(hit, message_id) VALUES(last_insert_rowid(), ?1)",
            params![id],
        )?;
        Ok(StoredMessage {
            id,
            thread_id: thread_id.to_string(),
            via,
            author,
            author_handle,
            kind: kind.to_string(),
            body: body.to_string(),
            created_at: now,
            reactions: Vec::new(),
            read_by: Vec::new(),
        })
    }

    /// List the newest bounded chronological messages for a thread (oldest-to-newest within
    /// the latest [`DEFAULT_LIST_MESSAGES_LIMIT`] messages).
    pub fn list_messages(&self, thread_id: &str) -> Result<Vec<StoredMessage>, StoreError> {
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
        let lim = DEFAULT_LIST_MESSAGES_LIMIT as i64;
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, thread_id, via, author, kind, body, created_at
             FROM messages
             WHERE thread_id = ?1
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?2",
        )?;
        let mut out: Vec<StoredMessage> = stmt
            .query_map(params![thread_id, lim], |r| {
                Ok(StoredMessage {
                    id: r.get(0)?,
                    thread_id: r.get(1)?,
                    via: r.get(2)?,
                    author: r.get(3)?,
                    author_handle: String::new(),
                    kind: r.get(4)?,
                    body: r.get(5)?,
                    created_at: r.get::<_, i64>(6)?.max(0) as u64,
                    reactions: Vec::new(),
                    read_by: Vec::new(),
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        out.reverse();
        Ok(out)
    }

    /// List chronological messages for a thread with explicit `limit` and `after_id` cursor.
    pub fn list_messages_paginated(
        &self,
        thread_id: &str,
        limit: usize,
        after_id: Option<&str>,
    ) -> Result<Vec<StoredMessage>, StoreError> {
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
        let lim = limit.clamp(1, MAX_LIST_MESSAGES_LIMIT) as i64;
        let map_msg = |r: &rusqlite::Row<'_>| -> rusqlite::Result<StoredMessage> {
            Ok(StoredMessage {
                id: r.get(0)?,
                thread_id: r.get(1)?,
                via: r.get(2)?,
                author: r.get(3)?,
                author_handle: String::new(),
                kind: r.get(4)?,
                body: r.get(5)?,
                created_at: r.get::<_, i64>(6)?.max(0) as u64,
                reactions: Vec::new(),
                read_by: Vec::new(),
            })
        };
        let mut out = Vec::new();
        if let Some(cid) = after_id.map(str::trim).filter(|s| !s.is_empty()) {
            let cursor: Option<(i64, i64)> = self
                .conn
                .query_row(
                    "SELECT created_at, rowid FROM messages WHERE id = ?1 AND thread_id = ?2",
                    params![cid, thread_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((c_at, c_rid)) = cursor else {
                return Ok(out);
            };
            let mut stmt = self.conn.prepare_cached(
                "SELECT id, thread_id, via, author, kind, body, created_at
                 FROM messages
                 WHERE thread_id = ?1
                   AND (created_at > ?2 OR (created_at = ?2 AND rowid > ?3))
                 ORDER BY created_at ASC, rowid ASC
                 LIMIT ?4",
            )?;
            let rows = stmt.query_map(params![thread_id, c_at, c_rid, lim], map_msg)?;
            for row in rows {
                out.push(row?);
            }
            return Ok(out);
        }
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, thread_id, via, author, kind, body, created_at
             FROM messages
             WHERE thread_id = ?1
             ORDER BY created_at ASC, rowid ASC
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![thread_id, lim], map_msg)?;
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// List all live threads with linked artifact metadata, participants and contributors.
    ///
    /// One summary query, one scoped people query (`json_each`), one batched handle query
    /// (`json_each`), one batched delivery query (`json_each`), and one artifact-view query.
    /// Use [`Store::list_threads_paginated`] when callers need a bounded page.
    pub fn list_threads(&self, phase_filter: Option<&str>) -> Result<Vec<ThreadSummary>, StoreError> {
        match phase_filter {
            Some(p) => self.load_thread_summaries(SummaryScope::Phase(p), None, None),
            None => self.load_thread_summaries(SummaryScope::All, None, None),
        }
    }

    /// List live threads with explicit `limit` and `(updated_at, id)` descending cursor.
    pub fn list_threads_paginated(
        &self,
        phase_filter: Option<&str>,
        limit: usize,
        before: Option<(u64, &str)>,
    ) -> Result<Vec<ThreadSummary>, StoreError> {
        let lim = limit.clamp(1, MAX_LIST_THREADS_LIMIT);
        match phase_filter {
            Some(p) => self.load_thread_summaries(SummaryScope::Phase(p), Some(lim), before),
            None => self.load_thread_summaries(SummaryScope::All, Some(lim), before),
        }
    }

    pub fn set_following(&mut self, viewer: &str, thread_id: &str, following: bool) -> Result<(), StoreError> {
        let tx = self.conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let live: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1 AND trashed_at IS NULL)",
            [thread_id], |row| row.get(0),
        )?;
        if !live {
            return Err(StoreError::ThreadNotFound(thread_id.to_string()));
        }
        let sql = if following {
            "INSERT INTO forum_follows(principal_id,thread_id) VALUES(?1,?2) ON CONFLICT DO NOTHING"
        } else {
            "DELETE FROM forum_follows WHERE principal_id=?1 AND thread_id=?2"
        };
        tx.execute(sql, params![viewer,thread_id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn load_follows(&self, viewer: &str, rows: &mut [ThreadSummary]) -> Result<(), StoreError> {
        let mut stmt = self.conn.prepare_cached("SELECT thread_id FROM forum_follows WHERE principal_id=?1")?;
        let ids = stmt.query_map([viewer], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<std::collections::HashSet<_>>>()?;
        for row in rows {
            row.following = ids.contains(&row.id);
        }
        Ok(())
    }

    pub fn get_thread(&self, thread_id: &str) -> Result<ThreadSummary, StoreError> {
        self.load_thread_summaries(SummaryScope::Thread(thread_id), Some(1), None)?
            .pop()
            .ok_or_else(|| StoreError::ThreadNotFound(thread_id.to_string()))
    }

    /// Cheap primary-key lookup of a live thread's title without hydrating summaries or participants.
    pub fn get_thread_title(&self, thread_id: &str) -> Result<Option<String>, StoreError> {
        self.conn
            .query_row(
                "SELECT title FROM threads WHERE id = ?1 AND trashed_at IS NULL",
                params![thread_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(StoreError::from)
    }

    /// Cheap primary-key lookup of a live thread's phase without hydrating summaries or participants.
    pub fn get_thread_phase(&self, thread_id: &str) -> Result<String, StoreError> {
        self.conn
            .query_row(
                "SELECT phase FROM threads WHERE id = ?1 AND trashed_at IS NULL",
                params![thread_id],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| StoreError::ThreadNotFound(thread_id.to_string()))
    }

    fn load_thread_summaries(
        &self,
        scope: SummaryScope<'_>,
        limit: Option<usize>,
        before: Option<(u64, &str)>,
    ) -> Result<Vec<ThreadSummary>, StoreError> {
        use rusqlite::types::Value as SqlValue;
        let mut conditions = vec!["t.trashed_at IS NULL".to_string()];
        let mut binds: Vec<SqlValue> = Vec::new();
        match scope {
            SummaryScope::All => {}
            SummaryScope::Phase(p) => {
                binds.push(SqlValue::Text(p.to_string()));
                conditions.push(format!("t.phase = ?{}", binds.len()));
            }
            SummaryScope::Thread(id) => {
                binds.push(SqlValue::Text(id.to_string()));
                conditions.push(format!("t.id = ?{}", binds.len()));
            }
        }
        if let Some((cursor_updated_at, cursor_id)) = before {
            let trimmed_id = cursor_id.trim();
            if !trimmed_id.is_empty() {
                let p_at = binds.len() + 1;
                binds.push(SqlValue::Integer(
                    cursor_updated_at.min(i64::MAX as u64) as i64,
                ));
                let p_id = binds.len() + 1;
                binds.push(SqlValue::Text(trimmed_id.to_string()));
                conditions.push(format!(
                    "(t.updated_at < ?{p_at} OR (t.updated_at = ?{p_at} AND t.id < ?{p_id}))"
                ));
            }
        }
        let limit_clause = if let Some(lim) = limit {
            let lim_param = binds.len() + 1;
            binds.push(SqlValue::Integer(lim.max(1) as i64));
            format!("\n             LIMIT ?{lim_param}")
        } else {
            String::new()
        };
        let filter = conditions.join(" AND ");
        let current_artifact = current_artifact_id_sql();
        let artifact_kind = artifacts::effective_kind_sql("a");
        // The inbox is shared. A human cursor covers the newest post when it is at that post or after it.
        // A step of the work (kind `progress`) is not news, so the newest post is the newest other message.
        // The cursor can stand on a step that came after that post.
        let sql = format!(
            "SELECT t.id, t.slug, t.title, t.state_json,
                    a.id, {artifact_kind}, a.current_rev, a.server_rev,
                    (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id),
                    lm.body,
                    lm.id IS NOT NULL AND lm.via != 'human' AND NOT EXISTS (
                        SELECT 1 FROM thread_reads r JOIN messages c ON c.id = r.last_read_message_id
                        WHERE r.thread_id = t.id AND r.via = 'human'
                        AND (c.created_at, c.rowid) >= (lm.created_at, lm.rowid)
                    ) AS unread_for_human,
                    t.created_at, t.updated_at, COALESCE(a.session, a.author), a.via,
                    (SELECT h.handle FROM handles h WHERE h.principal_id = COALESCE(a.session, a.author))
             FROM threads t
             LEFT JOIN artifacts a ON a.id = {current_artifact}
             LEFT JOIN messages lm ON lm.rowid = (
                 SELECT m2.rowid FROM messages m2 WHERE m2.thread_id = t.id AND m2.kind != 'progress'
                 ORDER BY m2.created_at DESC, m2.rowid DESC LIMIT 1)
             WHERE {filter}
             ORDER BY t.updated_at DESC, t.id DESC{limit_clause}"
        );
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<SummaryRow> {
            Ok(SummaryRow {
                id: r.get(0)?,
                slug: r.get(1)?,
                title: r.get(2)?,
                state_json: r.get(3)?,
                artifact_id: r.get(4)?,
                artifact_kind: r.get(5)?,
                artifact_rev: r.get::<_, Option<i64>>(6)?.map(|v| v.max(0) as u64),
                artifact_server_rev: r.get::<_, Option<i64>>(7)?.map(|v| v.max(0) as u64),
                message_count: r.get::<_, i64>(8)?.max(0) as u64,
                last_message_preview: r
                    .get::<_, Option<String>>(9)?
                    .as_deref()
                    .and_then(message_preview),
                unread_for_human: r.get(10)?,
                created_at: r.get::<_, i64>(11)?.max(0) as u64,
                updated_at: r.get::<_, i64>(12)?.max(0) as u64,
                artifact_author: match (r.get::<_, Option<String>>(13)?, r.get::<_, Option<String>>(14)?) {
                    (Some(key), Some(via)) => Some(ThreadParticipant {
                        handle: artifacts::author_name(r.get(15)?, &key, &via),
                        via,
                    }),
                    _ => None,
                },
            })
        };
        let rows: Vec<SummaryRow> = stmt
            .query_map(rusqlite::params_from_iter(binds), map_row)?
            .collect::<Result<_, _>>()?;
        if rows.is_empty() {
            return Ok(Vec::new());
        }

        let thread_ids: Vec<&str> = rows.iter().map(|r| r.id.as_str()).collect();
        let mut people = self.load_summary_people(&thread_ids)?;
        let mut deliveries = delivery::load_deliveries_batch(&self.conn, &thread_ids)?;
        let mut records = Vec::with_capacity(rows.len());
        for row in &rows {
            records.push(serde_json::from_str::<ThreadRecord>(&row.state_json)?);
        }
        let mut owners: Vec<String> = Vec::new();
        let mut seen_owners: HashSet<&str> = HashSet::new();
        for record in &records {
            if let ThreadState::Working { owner, .. } = &record.state
                && seen_owners.insert(owner.as_str())
            {
                owners.push(owner.clone());
            }
        }
        let owner_handles = self.lookup_handles(&owners)?;

        let mut out = Vec::with_capacity(rows.len());
        for (row, record) in rows.into_iter().zip(records) {
            let owner_handle = match &record.state {
                ThreadState::Working { owner, .. } => Some(
                    owner_handles
                        .get(owner)
                        .cloned()
                        .unwrap_or_else(|| forum::candidate_agent_handle(owner, 0)),
                ),
                _ => None,
            };
            let delivery = deliveries.remove(&row.id);
            let (participants, contributors) = people.remove(&row.id).unwrap_or_default().into_lists();
            out.push(ThreadSummary {
                participants,
                contributors,
                id: row.id,
                slug: row.slug,
                title: row.title,
                record,
                artifact_id: row.artifact_id,
                artifact_kind: row.artifact_kind,
                artifact_rev: row.artifact_rev,
                artifact_server_rev: row.artifact_server_rev,
                artifact_view: None,
                artifact_author: row.artifact_author,
                owner_handle,
                message_count: row.message_count,
                unread_for_human: row.unread_for_human,
                artifact_unread: None,
                following: false,
                last_message_preview: row.last_message_preview,
                delivery,
                created_at: row.created_at,
                updated_at: row.updated_at,
            });
        }
        self.load_artifact_views(&mut out)?;
        Ok(out)
    }

    /// Resolve server-assigned handles for many principals in one `json_each(?1)` query
    /// (immune to `SQLITE_MAX_VARIABLE_NUMBER`).
    fn lookup_handles(
        &self,
        principals: &[String],
    ) -> Result<std::collections::HashMap<String, String>, StoreError> {
        let mut out = std::collections::HashMap::new();
        if principals.is_empty() {
            return Ok(out);
        }
        let mut unique: Vec<&str> = Vec::with_capacity(principals.len());
        let mut seen: HashSet<&str> = HashSet::with_capacity(principals.len());
        for p in principals {
            if seen.insert(p.as_str()) {
                unique.push(p.as_str());
            }
        }
        let json = serde_json::to_string(&unique)?;
        let mut stmt = self.conn.prepare_cached(
            "SELECT h.principal_id, h.handle
             FROM json_each(?1) j
             JOIN handles h ON h.principal_id = j.value",
        )?;
        let rows = stmt.query_map(params![json], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (k, v) = row?;
            out.insert(k, v);
        }
        Ok(out)
    }

    /// Participants and contributors of the selected threads in scope, in one `json_each(?1)` query.
    ///
    /// Sources and first-seen `via` order match `thread_participants` (messages, then audit
    /// actors, then read receipts). Authors of live linked artifacts come last, so a silent
    /// agent that only published a form request is still listed. Participation never sets
    /// `owner_handle`.
    ///
    /// A fixed-width timestamp and rowid compare as a pair. This avoids sorting
    /// every post with a window function and keeps ties in insertion order.
    fn load_summary_people(
        &self,
        thread_ids: &[&str],
    ) -> Result<HashMap<String, SummaryPeople>, StoreError> {
        if thread_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let ids_json = serde_json::to_string(thread_ids)?;
        let mut stmt = self.conn.prepare_cached(
            "WITH wanted AS (
                 SELECT DISTINCT value AS id FROM json_each(?1)
             ),
             authors AS (
                 SELECT m.thread_id, m.author, m.via, MIN(m.created_at) AS first_at,
                        MAX(printf('%016x%016x', m.created_at, m.rowid)) AS last_post
                 FROM messages m JOIN wanted t ON t.id = m.thread_id
                 GROUP BY m.thread_id, m.author, m.via
             )
             SELECT thread_id, via, principal, mapped, src, last_post FROM (
                 SELECT a.thread_id, a.via, a.author AS principal,
                        h.handle AS mapped, 0 AS src, a.first_at AS k, a.last_post
                 FROM authors a LEFT JOIN handles h ON h.principal_id = a.author
                 UNION ALL
                 SELECT a.thread_id, a.via, a.actor, h.handle, 1, MIN(a.at), NULL
                 FROM audit a JOIN wanted t ON t.id = a.thread_id
                 LEFT JOIN handles h ON h.principal_id = a.actor
                 WHERE NOT (a.actor = 'clock' AND a.via = 'human'
                     AND CASE WHEN json_valid(a.detail)
                         THEN json_extract(a.detail, '$.cmd') IS 'tick' ELSE 0 END)
                 GROUP BY a.thread_id, a.actor, a.via
                 UNION ALL
                 SELECT r.thread_id, r.via, r.principal_id, r.handle, 2, -r.read_at, NULL
                 FROM thread_reads r JOIN wanted t ON t.id = r.thread_id
                 UNION ALL
                 SELECT ar.thread_id, ar.via, COALESCE(ar.session, ar.author) AS key, h.handle, 3, MIN(ar.created_at), NULL
                 FROM artifacts ar JOIN wanted t ON t.id = ar.thread_id
                 LEFT JOIN handles h ON h.principal_id = COALESCE(ar.session, ar.author)
                 WHERE ar.trashed_at IS NULL GROUP BY ar.thread_id, key, ar.via
             ) ORDER BY thread_id, src, k",
        )?;
        let mut rows = stmt.query(params![ids_json])?;
        let mut seen: HashMap<String, SummaryPeople> = HashMap::new();
        while let Some(row) = rows.next()? {
            let thread_id: String = row.get(0)?;
            let via: String = row.get(1)?;
            let principal: String = row.get(2)?;
            let mapped: Option<String> = row.get(3)?;
            let src: i64 = row.get(4)?;
            let handle = match (src, mapped.filter(|h| !h.is_empty())) {
                (_, Some(h)) => h,
                // Read receipts store their handle in `mapped`; an empty one is skipped like the timeline.
                (2, None) => continue,
                (_, None) if via == "agent" => forum::candidate_agent_handle(&principal, 0),
                (_, None) => forum::sanitize_human_handle(&principal),
            };
            if handle.is_empty() {
                continue;
            }
            let people = seen.entry(thread_id).or_default();
            if let Some(position) = row.get::<_, Option<String>>(5)? {
                let latest = people
                    .last_post
                    .entry((handle.clone(), via.clone()))
                    .or_default();
                if position > *latest {
                    *latest = position;
                }
            }
            people.first_via.entry(handle).or_insert(via);
        }
        Ok(seen)
    }

    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>, StoreError> {
        let trimmed = validate_fts5_search_query(query)?;
        let lim = limit.clamp(1, 100) as i64;
        // Allocate the first slots across topics. FTS5 needs a live MATCH cursor
        // for snippet(), so only generate snippets for the selected rows.
        let mut stmt = self.conn.prepare_cached(
            "WITH ranked AS (
                 SELECT fts_search.rowid AS hit,
                        ROW_NUMBER() OVER (PARTITION BY fts_search.thread_id ORDER BY fts_search.rowid DESC) AS turn
                 FROM fts_search JOIN threads t ON t.id = fts_search.thread_id
                 WHERE t.trashed_at IS NULL AND fts_search MATCH ?1
                 ORDER BY turn, hit DESC LIMIT ?2
             )
             SELECT fts_search.thread_id, fts_search.title, snippet(fts_search, 2, '[', ']', '...', 16),
                    search_posts.message_id
             FROM ranked CROSS JOIN fts_search ON fts_search.rowid = ranked.hit
             LEFT JOIN search_posts ON search_posts.hit = ranked.hit
             WHERE fts_search MATCH ?1 ORDER BY ranked.turn, ranked.hit DESC",
        )?;
        let rows = stmt
            .query_map(params![trimmed, lim], |r| {
                Ok(SearchHit {
                    thread_id: r.get(0)?,
                    title: r.get(1)?,
                    snippet: r.get(2)?,
                    message_id: r.get(3)?,
                })
            })
            .map_err(map_fts5_err)?;
        let mut hits = Vec::new();
        for row in rows {
            hits.push(row.map_err(map_fts5_err)?);
        }
        Ok(hits)
    }

    /// Sweep working/snoozed threads whose deadline has arrived (`next_due_at <= now`),
    /// isolating per-thread failures and skipping non-due threads with zero writes or audit churn.
    pub fn sweep_due_detailed(&mut self, now: u64) -> Result<SweepReport, StoreError> {
        let now_i64 = now.min(i64::MAX as u64) as i64;
        let candidates: Vec<(String, String)> = {
            let mut stmt = self.conn.prepare_cached(
                "SELECT id, state_json FROM threads
                 WHERE trashed_at IS NULL
                   AND phase IN ('working', 'snoozed')
                   AND next_due_at IS NULL
                 UNION ALL
                 SELECT id, state_json FROM threads
                 WHERE trashed_at IS NULL
                   AND phase IN ('working', 'snoozed')
                   AND next_due_at <= ?1",
            )?;
            stmt.query_map(params![now_i64], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?
        };
        let mut report = SweepReport::default();
        if candidates.is_empty() {
            return Ok(report);
        }
        let sys = Principal::Human {
            id: "clock".to_string(),
        };
        for (id, raw_state) in candidates {
            let record: ThreadRecord = match serde_json::from_str(&raw_state) {
                Ok(rec) => rec,
                Err(err) => {
                    report.errors.push((id, err.to_string()));
                    continue;
                }
            };
            let is_due = match &record.state {
                ThreadState::Working { lease_until, .. } => now >= *lease_until,
                ThreadState::Snoozed { wake_at } => now >= *wake_at,
                _ => false,
            };
            if !is_due {
                continue;
            }
            let before = record.state;
            let effective_now = now.max(record.clock);
            match self.apply_command(
                &id,
                &Command::Tick { now: effective_now },
                &sys,
                effective_now,
            ) {
                Ok(out) => {
                    if out.next.state != before {
                        report.changed.push(id);
                    }
                }
                Err(err) => {
                    report.errors.push((id, err.to_string()));
                }
            }
        }
        Ok(report)
    }

    /// Sweep all working/snoozed threads to expire stale leases and wake snoozed items.
    pub fn sweep_due(&mut self, now: u64) -> Result<Vec<String>, StoreError> {
        self.sweep_due_detailed(now).map(|report| report.changed)
    }

    pub fn target_any() -> ThreadState {
        ThreadState::WaitingAgent { target: Target::Any }
    }

    /// Return aggregate database byte size and active/trashed item counts for admin status.
    pub fn admin_stats(&self) -> Result<AdminStats, StoreError> {
        let page_count: i64 = self
            .conn
            .query_row("PRAGMA page_count", [], |r| r.get(0))?;
        let page_size: i64 = self
            .conn
            .query_row("PRAGMA page_size", [], |r| r.get(0))?;
        let db_bytes = (page_count.max(0) as u64).saturating_mul(page_size.max(0) as u64);

        let threads_total: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM threads WHERE trashed_at IS NULL",
            [],
            |r| r.get(0),
        )?;
        let artifacts_total: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM artifacts WHERE trashed_at IS NULL",
            [],
            |r| r.get(0),
        )?;
        let trashed_threads: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM threads WHERE trashed_at IS NOT NULL",
            [],
            |r| r.get(0),
        )?;
        let trashed_artifacts: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM artifacts WHERE trashed_at IS NOT NULL",
            [],
            |r| r.get(0),
        )?;

        Ok(AdminStats {
            db_bytes,
            threads_total: threads_total.max(0) as u64,
            artifacts_total: artifacts_total.max(0) as u64,
            trash_total: (trashed_threads.max(0) as u64)
                .saturating_add(trashed_artifacts.max(0) as u64),
        })
    }

    /// Perform a WAL-safe, transactionally consistent SQLite snapshot using `VACUUM INTO`.
    /// The caller must provide a non-existent destination file path.
    pub fn backup_to(&self, dest: &Path) -> Result<(), StoreError> {
        vacuum_into(&self.conn, backup_destination(dest)?)?;
        Ok(())
    }

    /// Snapshot an existing database without creating it or running schema migrations.
    pub fn backup_file(src: &Path, dest: &Path) -> Result<(), StoreError> {
        let dest = backup_destination(dest)?;
        let snapshot = |access| -> rusqlite::Result<()> {
            let conn = Connection::open_with_flags(src, access | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
            // query_only also forbids writes to the VACUUM INTO destination.
            conn.execute_batch("PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY;")?;
            vacuum_into(&conn, dest)
        };
        match snapshot(OpenFlags::SQLITE_OPEN_READ_ONLY) {
            // SQLite can require a writable connection to recover the WAL.
            Err(rusqlite::Error::SqliteFailure(err, _)) if err.code == rusqlite::ErrorCode::ReadOnly => {
                snapshot(OpenFlags::SQLITE_OPEN_READ_WRITE)?;
            }
            result => result?,
        }
        Ok(())
    }
}

fn backup_destination(dest: &Path) -> rusqlite::Result<&str> {
    dest.to_str().ok_or_else(|| {
        rusqlite::Error::InvalidParameterName("backup destination path must be valid UTF-8".into())
    })
}

fn vacuum_into(conn: &Connection, dest: &str) -> rusqlite::Result<()> {
    conn.execute("VACUUM INTO ?1", params![dest])?;
    Ok(())
}

pub const MAX_SEARCH_QUERY_BYTES: usize = 256;
pub const MAX_SEARCH_QUERY_TOKENS: usize = 16;
const MAX_SEARCH_WILDCARDS: usize = 4;
const MAX_SEARCH_PAREN_DEPTH: usize = 4;
pub const FTS_SEARCH_COLUMNS: &[&str] = &["title", "body"];
pub const FTS_ARTIFACT_COLUMNS: &[&str] = &["title", "body"];

#[derive(Debug, Clone, PartialEq, Eq)]
enum FtsLex {
    LParen,
    RParen,
    Colon,
    Op,
    Word {
        text: String,
        trailing_wildcard: bool,
    },
    Quoted {
        term_count: usize,
    },
}

fn is_fts5_bareword_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_'
}

fn is_fts5_ascii_ws(ch: char) -> bool {
    matches!(ch, ' ' | '\t')
}

fn is_fts5_token_boundary(next: Option<char>) -> bool {
    match next {
        None => true,
        Some(c) => is_fts5_ascii_ws(c) || c == ')',
    }
}

fn lex_fts5_query(trimmed: &str) -> Result<Vec<FtsLex>, String> {
    let mut tokens = Vec::new();
    let mut chars = trimmed.chars().peekable();
    let mut prev: Option<char> = None;

    while let Some(ch) = chars.next() {
        if is_fts5_ascii_ws(ch) {
            prev = Some(ch);
            continue;
        }
        match ch {
            '(' => {
                if !matches!(prev, None | Some('(')) && !prev.is_some_and(is_fts5_ascii_ws) {
                    return Err("invalid search query".into());
                }
                tokens.push(FtsLex::LParen);
                prev = Some('(');
            }
            ')' => {
                if !is_fts5_token_boundary(chars.peek().copied()) {
                    return Err("invalid search query".into());
                }
                tokens.push(FtsLex::RParen);
                prev = Some(')');
            }
            ':' => {
                tokens.push(FtsLex::Colon);
                prev = Some(':');
            }
            '"' => {
                if !matches!(prev, None | Some('(') | Some(':'))
                    && !prev.is_some_and(is_fts5_ascii_ws)
                {
                    return Err("invalid search query".into());
                }
                let mut has_non_ws = false;
                let mut word_runs: usize = 0;
                let mut in_word = false;
                let mut closed = false;
                while let Some(qch) = chars.next() {
                    if qch == '"' {
                        if chars.peek() == Some(&'"') {
                            let _ = chars.next();
                            has_non_ws = true;
                            in_word = false;
                            continue;
                        }
                        closed = true;
                        break;
                    }
                    if !qch.is_whitespace() {
                        has_non_ws = true;
                    }
                    if is_fts5_bareword_char(qch) {
                        if !in_word {
                            word_runs += 1;
                            in_word = true;
                        }
                    } else {
                        in_word = false;
                    }
                }
                if !closed || !has_non_ws || !is_fts5_token_boundary(chars.peek().copied()) {
                    return Err("invalid search query".into());
                }
                tokens.push(FtsLex::Quoted {
                    term_count: word_runs.max(1),
                });
                prev = Some('"');
            }
            '*' => {
                return Err("leading or bare wildcard queries are not allowed".into());
            }
            c if is_fts5_bareword_char(c) => {
                let mut word = String::new();
                word.push(c);
                while let Some(&next) = chars.peek() {
                    if is_fts5_bareword_char(next) {
                        word.push(next);
                        let _ = chars.next();
                    } else {
                        break;
                    }
                }
                if word == "NEAR" {
                    return Err("invalid search query".into());
                }
                let trailing_wildcard = if chars.peek() == Some(&'*') {
                    let _ = chars.next();
                    if !is_fts5_token_boundary(chars.peek().copied()) {
                        return Err("invalid search query".into());
                    }
                    true
                } else {
                    false
                };
                let is_keyword = matches!(word.as_str(), "AND" | "OR" | "NOT");
                if trailing_wildcard {
                    if is_keyword {
                        return Err("invalid search query".into());
                    }
                    tokens.push(FtsLex::Word {
                        text: word,
                        trailing_wildcard: true,
                    });
                    prev = Some('*');
                } else if is_keyword {
                    tokens.push(FtsLex::Op);
                    prev = Some('A');
                } else {
                    prev = word.chars().last();
                    tokens.push(FtsLex::Word {
                        text: word,
                        trailing_wildcard: false,
                    });
                }
            }
            _ => {
                return Err("invalid search query".into());
            }
        }
    }
    Ok(tokens)
}

struct FtsParser<'a> {
    tokens: &'a [FtsLex],
    pos: usize,
    allowed_columns: &'a [&'a str],
    token_budget: usize,
    wildcard_count: usize,
}

impl<'a> FtsParser<'a> {
    fn charge_terms(&mut self, count: usize) -> Result<(), String> {
        self.token_budget = self.token_budget.saturating_add(count);
        if self.token_budget > MAX_SEARCH_QUERY_TOKENS {
            return Err(format!(
                "search query may contain at most {MAX_SEARCH_QUERY_TOKENS} terms"
            ));
        }
        Ok(())
    }

    fn charge_wildcard(&mut self) -> Result<(), String> {
        self.wildcard_count += 1;
        if self.wildcard_count > MAX_SEARCH_WILDCARDS {
            return Err(format!(
                "search query may contain at most {MAX_SEARCH_WILDCARDS} wildcards"
            ));
        }
        Ok(())
    }

    fn parse_expr(&mut self, depth: usize) -> Result<(), String> {
        self.parse_factor(depth)?;
        while let Some(tok) = self.tokens.get(self.pos) {
            match tok {
                FtsLex::Op => {
                    self.pos += 1;
                    self.charge_terms(1)?;
                    self.parse_factor(depth)?;
                }
                FtsLex::LParen | FtsLex::Word { .. } | FtsLex::Quoted { .. } => {
                    self.parse_factor(depth)?;
                }
                FtsLex::RParen | FtsLex::Colon => break,
            }
        }
        Ok(())
    }

    fn parse_primary(&mut self) -> Result<(), String> {
        match self.tokens.get(self.pos) {
            Some(FtsLex::Word {
                trailing_wildcard, ..
            }) => {
                self.pos += 1;
                self.charge_terms(1)?;
                if *trailing_wildcard {
                    self.charge_wildcard()?;
                }
                Ok(())
            }
            Some(FtsLex::Quoted { term_count }) => {
                self.pos += 1;
                self.charge_terms(*term_count)?;
                Ok(())
            }
            _ => Err("invalid search query".into()),
        }
    }

    fn parse_factor(&mut self, depth: usize) -> Result<(), String> {
        match self.tokens.get(self.pos) {
            Some(FtsLex::LParen) => {
                if depth + 1 > MAX_SEARCH_PAREN_DEPTH {
                    return Err("invalid search query".into());
                }
                self.pos += 1;
                self.parse_expr(depth + 1)?;
                if self.tokens.get(self.pos) != Some(&FtsLex::RParen) {
                    return Err("invalid search query".into());
                }
                self.pos += 1;
                Ok(())
            }
            Some(FtsLex::Word {
                text,
                trailing_wildcard,
            }) if self.tokens.get(self.pos + 1) == Some(&FtsLex::Colon) => {
                if *trailing_wildcard || !self.allowed_columns.contains(&text.as_str()) {
                    return Err("invalid search query".into());
                }
                self.pos += 2;
                self.parse_primary()?;
                // Reject chained column prefixes such as `title:body:foo`.
                if self.tokens.get(self.pos) == Some(&FtsLex::Colon) {
                    return Err("invalid search query".into());
                }
                Ok(())
            }
            Some(FtsLex::Word { .. } | FtsLex::Quoted { .. }) => self.parse_primary(),
            _ => Err("invalid search query".into()),
        }
    }
}

/// Shared structural FTS5 validator used by `Store::search`, `GET /api/search`,
/// `Store::search_artifacts`, and `GET /api/artifacts?q=...`.
pub fn validate_fts5_query<'a>(
    query: &'a str,
    allowed_columns: &[&str],
) -> Result<&'a str, String> {
    if query.chars().any(|ch| ch == '\0' || (ch.is_control() && ch != '\t')) {
        return Err("invalid search query".into());
    }
    let trimmed = query.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_SEARCH_QUERY_BYTES {
        return Err(format!(
            "search query must be 1..={MAX_SEARCH_QUERY_BYTES} bytes"
        ));
    }

    let tokens = lex_fts5_query(trimmed)?;
    if tokens.is_empty() {
        return Err("invalid search query".into());
    }
    let mut parser = FtsParser {
        tokens: &tokens,
        pos: 0,
        allowed_columns,
        token_budget: 0,
        wildcard_count: 0,
    };
    parser.parse_expr(0)?;
    if parser.pos != tokens.len() {
        return Err("invalid search query".into());
    }
    Ok(trimmed)
}

/// Hardened FTS5 syntax and resource-bound validator for `Store::search` and `GET /api/search`.
pub fn validate_fts5_search_query(query: &str) -> Result<&str, StoreError> {
    validate_fts5_query(query, FTS_SEARCH_COLUMNS).map_err(StoreError::InvalidSearchQuery)
}

/// Hardened FTS5 syntax and resource-bound validator for `Store::search_artifacts`
/// and `GET /api/artifacts?q=...`.
pub fn validate_fts5_artifact_query(
    query: &str,
) -> Result<&str, postbox_artifacts::ArtifactError> {
    validate_fts5_query(query, FTS_ARTIFACT_COLUMNS)
        .map_err(postbox_artifacts::ArtifactError::Validation)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Each opener has its own connection and trace, even when the tests run in parallel.
    pub(crate) fn trace_migration(conn: &Connection, run: impl FnOnce()) -> Vec<String> {
        use rusqlite::trace::{TraceEvent, TraceEventCodes};
        thread_local! {
            static SQL: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
        }
        fn record(event: TraceEvent<'_>) {
            if let TraceEvent::Stmt(_, sql) = event {
                SQL.with_borrow_mut(|log| log.push(sql.trim().trim_end_matches(';').to_ascii_uppercase()));
            }
        }
        SQL.with_borrow_mut(Vec::clear);
        conn.trace_v2(TraceEventCodes::SQLITE_TRACE_STMT, Some(record));
        run();
        conn.trace_v2(TraceEventCodes::empty(), None);
        assert!(conn.is_autocommit(), "migration left a transaction open");
        let sql = SQL.take();
        for stmt in &sql {
            if stmt.starts_with("BEGIN") || stmt.starts_with("SAVEPOINT") {
                assert_eq!(stmt, "BEGIN IMMEDIATE");
            }
        }
        sql
    }

    pub(crate) fn assert_in_immediate(sql: &[String], prefix: &str) {
        let pos = sql.iter().position(|s| s.starts_with(prefix))
            .unwrap_or_else(|| panic!("missing {prefix} in {sql:?}"));
        let boundary = sql[..pos].iter().rev().find(|s| {
            matches!(s.as_str(), "BEGIN IMMEDIATE" | "COMMIT" | "ROLLBACK")
        });
        assert_eq!(boundary.map(String::as_str), Some("BEGIN IMMEDIATE"), "{prefix} outside transaction");
    }

    #[test]
    fn migrate_tokens_uses_begin_immediate_and_rolls_back_on_error() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE tokens (via TEXT NOT NULL);
             INSERT INTO tokens VALUES ('human');
             CREATE TRIGGER fail_scope BEFORE UPDATE ON tokens BEGIN SELECT RAISE(ABORT, 'boom'); END;",
        ).unwrap();
        let sql = trace_migration(&conn, || {
            assert!(migrate_tokens(&conn).unwrap_err().to_string().contains("boom"));
        });
        let columns: i64 = conn.query_row(
            "SELECT COUNT(*) FROM pragma_table_info('tokens') WHERE name IN ('scope', 'expires_at')",
            [], |row| row.get(0),
        ).unwrap();
        assert_eq!(columns, 0, "a failed backfill must roll back the new scope");
        assert_in_immediate(&sql, "ALTER TABLE TOKENS ADD COLUMN SCOPE");
        assert!(sql.iter().any(|s| s == "ROLLBACK"));
        conn.execute_batch("DROP TRIGGER fail_scope").unwrap();
        let sql = trace_migration(&conn, || migrate_tokens(&conn).unwrap());
        assert_in_immediate(&sql, "UPDATE TOKENS");
        assert_in_immediate(&sql, "ALTER TABLE TOKENS ADD COLUMN EXPIRES_AT");
        let scope: String = conn.query_row("SELECT scope FROM tokens", [], |r| r.get(0)).unwrap();
        assert_eq!(scope, "human");
        let sql = trace_migration(&conn, || migrate_tokens(&conn).unwrap());
        assert!(!sql.iter().any(|s| s.starts_with("BEGIN")));
    }

    #[test]
    fn sqlite_cas_claim_fts_and_human_boundary() {
        let mut store = Store::open_in_memory(Config {
            lease_ttl: 10,
            max_hops: Some(2),
            max_wakes_per_agent: Some(8),
        })
        .unwrap();

        let h_tok = store
            .issue_token(&Principal::Human { id: "owner".into() }, "inbox", 1)
            .unwrap();
        let a_tok = store
            .issue_token(&Principal::Agent { id: "a1".into() }, "worker", 1)
            .unwrap();
        let human = store.authenticate(&h_tok).unwrap();
        let agent = store.authenticate(&a_tok).unwrap();
        assert!(human.is_human());
        assert!(!agent.is_human());

        let t = store
            .create_thread(
                "crucible-audit",
                "Crucible GPU verification",
                Store::target_any(),
                [("a1".into(), SubMode::Wake), ("a2".into(), SubMode::Wake)],
                100,
            )
            .unwrap();

        store
            .append_message(&t.id, &agent, "report", "FP8 prefill jumped 1.46x", 101)
            .unwrap();
        let hits = store.search("prefill", 5).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].thread_id, t.id);

        // Claim exclusivity: a1 claims, a2 is rejected.
        store
            .apply_command(&t.id, &Command::AgentClaim { agent: "a1".into() }, &agent, 102)
            .unwrap();
        let dup = store.apply_command(
            &t.id,
            &Command::AgentClaim { agent: "a2".into() },
            &Principal::Agent { id: "a2".into() },
            103,
        );
        assert!(matches!(
            dup,
            Err(StoreError::Transition(TransitionError::NotClaimable { .. }))
        ));

        // Lease expires at 112 via sweep_due.
        let swept = store.sweep_due(115).unwrap();
        assert_eq!(swept, vec![t.id.clone()]);
        assert_eq!(
            store.get_thread(&t.id).unwrap().record.state,
            ThreadState::WaitingAgent { target: Target::Any }
        );
    }

    #[test]
    fn scoped_tokens_persist_migrate_bootstrap_and_revoke() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("tokens.db");

        // Create a legacy tokens table without `scope` column and verify idempotent migration.
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE tokens (
                    id TEXT PRIMARY KEY,
                    hash TEXT UNIQUE NOT NULL,
                    via TEXT NOT NULL CHECK (via IN ('human', 'agent')),
                    principal_id TEXT NOT NULL,
                    label TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    revoked_at INTEGER
                );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO tokens(id, hash, via, principal_id, label, created_at) VALUES(?1,?2,'human','legacy-owner','legacy',1)",
                params!["legacy-1", hash_secret("pbx_legacy_human")],
            )
            .unwrap();
        }

        let (read_id, read_secret, boot2_secret) = {
            let mut store = Store::open(&db, Config::default()).unwrap();
            let legacy = store.authenticate_scoped("pbx_legacy_human").unwrap();
            assert_eq!(legacy.scope, "human");
            assert_eq!(legacy.principal_id, "legacy-owner");

            // Bootstrap refuses while an active human token exists unless force=true.
            assert!(matches!(
                store.bootstrap_human_token("owner", "boot", false, 10),
                Err(StoreError::HumanTokenAlreadyExists)
            ));
            let (_boot2_meta, boot2_secret) =
                store.bootstrap_human_token("owner2", "boot2", true, 11).unwrap();

            let (read_meta, read_secret) = store
                .issue_scoped_token("read", "reader-1", "viewer", 12)
                .unwrap();
            assert_eq!(read_meta.scope, "read");
            (read_meta.id, read_secret, boot2_secret)
        };

        // Reopen database: all tokens survive restart and can be listed and revoked.
        let mut reopened = Store::open(&db, Config::default()).unwrap();
        assert_eq!(reopened.authenticate_scoped(&read_secret).unwrap().scope, "read");
        assert_eq!(
            reopened.authenticate_scoped(&boot2_secret).unwrap().scope,
            "human"
        );
        assert_eq!(reopened.list_tokens().unwrap().len(), 3);

        let revoked = reopened.revoke_token(&read_id, 20).unwrap();
        assert_eq!(revoked.revoked_at, Some(20));
        assert!(matches!(
            reopened.authenticate_scoped(&read_secret),
            Err(StoreError::Unauthorized)
        ));
        assert!(matches!(
            reopened.revoke_token(&read_id, 21),
            Err(StoreError::TokenAlreadyRevoked(_))
        ));

        // Expiring tokens enforce `now < expires_at`, while pre-migration NULL-expiry tokens stay valid.
        let (exp_meta, exp_secret) = reopened
            .issue_scoped_token_with_expiry("agent", "temp-agent", "ephemeral", 100, Some(200))
            .unwrap();
        assert_eq!(exp_meta.expires_at, Some(200));
        assert!(reopened.authenticate_scoped_at(&exp_secret, 199).is_ok());
        assert!(matches!(
            reopened.authenticate_scoped_at(&exp_secret, 200),
            Err(StoreError::Unauthorized)
        ));
        assert!(reopened.authenticate_scoped_at("pbx_legacy_human", 9_999_999_999).is_ok());
    }

    #[test]
    fn m6_sweep_due_continues_past_clock_regression_and_corrupt_rows() {
        let mut store = Store::open_in_memory(Config {
            lease_ttl: 10,
            max_hops: Some(2),
            max_wakes_per_agent: Some(8),
        })
        .unwrap();
        let agent = Principal::Agent { id: "a1".into() };

        // Thread 1 has a future clock (simulating wall-clock regression when now=115).
        let t_future = store
            .create_thread("future", "Future clock", Store::target_any(), [], 500)
            .unwrap();
        store
            .apply_command(
                &t_future.id,
                &Command::AgentClaim { agent: "a1".into() },
                &agent,
                501,
            )
            .unwrap();

        // Thread 2 is corrupt JSON in SQLite (simulating a damaged row).
        store
            .conn
            .execute(
                "INSERT INTO threads(id, slug, title, state_json, phase, created_at, updated_at)
                 VALUES('corrupt-1', 'bad', 'Bad row', '{not-json', 'working', 100, 100)",
                [],
            )
            .unwrap();

        // Thread 3 has an expired lease at 112 and MUST still be swept at now=115.
        let t_due = store
            .create_thread("due", "Due lease", Store::target_any(), [], 100)
            .unwrap();
        store
            .apply_command(
                &t_due.id,
                &Command::AgentClaim { agent: "a1".into() },
                &agent,
                102,
            )
            .unwrap();

        let swept = store
            .sweep_due(115)
            .expect("sweep_due must not abort on clock regression or corrupt thread");
        assert!(
            swept.contains(&t_due.id),
            "due thread must still be swept: {swept:?}"
        );
        assert_eq!(
            store.get_thread(&t_due.id).unwrap().record.state,
            ThreadState::WaitingAgent { target: Target::Any }
        );
    }

    #[test]
    fn external_peer_thread_references_do_not_resurrect_purged_local_threads() {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let mut seq = 0;
        for automatic in [false, true] {
            let id = store
                .create_thread("local", "Local", Store::target_any(), [], 1)
                .unwrap()
                .id;
            let payload = |seq| {
                serde_json::json!({"kind": "peer_message", "thread_id": id, "seq": seq}).to_string()
            };
            seq += 1;
            assert!(store.persist_replay_event(seq, 1, &payload(seq), 1).unwrap());
            if automatic {
                store.trash_thread(&id, "owner", 2, 1).unwrap();
                store.sweep_expired_trash(3).unwrap();
            } else {
                store.purge_thread(&id, true, "owner", 2).unwrap();
            }
            seq += 1;
            assert!(!store.persist_replay_event(seq, 4, &payload(seq), 1).unwrap());
        }
        assert!(store.replay_window(10, 1024).unwrap().is_empty());
        let external = r#"{"kind":"peer_message","thread_id":"elsewhere","seq":5}"#;
        assert!(store.persist_replay_event(5, 5, external, 1).unwrap());
        assert_eq!(store.replay_window(10, 1024).unwrap(), [external]);
    }

    #[test]
    fn replay_head_and_eviction_commit_together() {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let first = r#"{"seq":1}"#;
        let second = r#"{"seq":2}"#;
        store.persist_replay_event(1, 10, first, 1).unwrap();
        // Invalid event data must roll back both the eviction and the head update.
        assert!(store.persist_replay_event(2, 20, first, 2).is_err());
        assert_eq!(store.get_event_seq().unwrap(), 1);
        assert_eq!(store.replay_window(10, 100).unwrap(), [first]);
        store.persist_replay_event(2, 20, second, 1).unwrap();
        assert_eq!(store.replay_window(10, 100).unwrap(), [first, second]);
        assert_eq!(store.replay_window(1, 100).unwrap(), [second]);
        assert_eq!(store.replay_window(10, second.len()).unwrap(), [second]);
        assert!(store.persist_replay_event(1, 15, first, 1).is_err());
        store.persist_replay_event(3, 30, r#"{"seq":3}"#, 4).unwrap();
        assert_eq!(store.get_event_seq().unwrap(), 3);
        assert!(store.replay_window(10, 100).unwrap().is_empty());
    }

    #[test]
    fn event_seq_persists_monotonically_across_reopen() {
        let tmp = tempfile::tempdir().unwrap();
        let db = tmp.path().join("event-seq.sqlite");

        {
            let store = Store::open(&db, Config::default()).unwrap();
            assert_eq!(store.get_event_seq().unwrap(), 0);
            assert_eq!(store.advance_event_seq(1, 100).unwrap(), 1);
            assert_eq!(store.advance_event_seq(5, 105).unwrap(), 5);
            // Out-of-order lower sequence must never move the persisted head backward.
            assert_eq!(store.advance_event_seq(3, 102).unwrap(), 5);
            assert!(matches!(
                store.advance_event_seq(u64::MAX, 200),
                Err(StoreError::InvalidInput(_))
            ));
            assert_eq!(store.get_event_seq().unwrap(), 5);
        }

        let reopened = Store::open(&db, Config::default()).unwrap();
        assert_eq!(reopened.get_event_seq().unwrap(), 5);
        assert_eq!(reopened.advance_event_seq(6, 110).unwrap(), 6);
    }

    #[test]
    fn pb_aud_05_lookup_handles_32767_and_batched_delivery_in_list_threads() {
        use rusqlite::trace::{TraceEvent, TraceEventCodes};

        let mut store = Store::open_in_memory(Config::default()).unwrap();
        store
            .upsert_agent_handle("worker-0", Some("worker-zero"), 100)
            .unwrap();
        store
            .upsert_agent_handle("worker-32766", Some("worker-last"), 100)
            .unwrap();

        // 1. Passing 32,767 principals exceeds SQLITE_MAX_VARIABLE_NUMBER (32,766) with IN (?, ...).
        let principals: Vec<String> = (0..32_767).map(|i| format!("worker-{i}")).collect();
        let handles = store
            .lookup_handles(&principals)
            .expect("PB-AUD-05: lookup_handles must handle >32,766 principals via json_each");
        assert_eq!(handles.get("worker-0").map(String::as_str), Some("worker-zero"));
        assert_eq!(
            handles.get("worker-32766").map(String::as_str),
            Some("worker-last")
        );

        // 2. `list_threads` must batch delivery lookups (zero N+1 `form_delivery_receipts` queries).
        let agent = Principal::Agent {
            id: "worker-0".into(),
        };
        for i in 0..25u64 {
            store
                .publish_artifact(
                    crate::artifacts::PublishArtifactInput {
                        artifact_id: None,
                        slug: format!("form-{i}"),
                        title: format!("Form {i}"),
                        kind: postbox_artifacts::ArtifactKind::Form,
                        body: None,
                        payload: Some(serde_json::json!({
                            "fields": [{ "id": "ok", "type": "confirm", "label": "Ok?" }]
                        })),
                        thread_id: None,
                        create_thread: true,
                        thread_slug: Some(format!("form-{i}")),
                        initial_phase: Default::default(),
                        policy: postbox_artifacts::scanner::PublishPolicy::default(),
                        custom_infra_patterns: vec![],
                    },
                    &agent,
                    100 + i,
                )
                .unwrap();
        }

        thread_local! {
            static DELIVERY_QUERIES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
        }
        fn count_delivery_queries(ev: TraceEvent<'_>) {
            if let TraceEvent::Stmt(_, sql) = ev
                && sql.contains("form_delivery_receipts")
            {
                DELIVERY_QUERIES.with(|c| c.set(c.get() + 1));
            }
        }
        DELIVERY_QUERIES.with(|c| c.set(0));
        store.conn.trace_v2(
            TraceEventCodes::SQLITE_TRACE_STMT,
            Some(count_delivery_queries),
        );
        let listed = store.list_threads(None).unwrap();
        store.conn.trace_v2(TraceEventCodes::empty(), None);
        let query_count = DELIVERY_QUERIES.with(|c| c.get());
        assert_eq!(listed.len(), 25);
        assert!(
            listed.iter().all(|t| t.delivery.is_some()),
            "all 25 form threads must include hydrated delivery view"
        );
        assert!(
            query_count <= 1,
            "PB-AUD-05: expected <=1 batched delivery query for 25 threads, got {query_count}"
        );
    }

    #[test]
    fn renew_active_leases_extends_only_live_owned_leases_and_updates_next_due_at() {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        assert_eq!(store.config().lease_ttl, 1800);
        let a1 = Principal::Agent { id: "a1".into() };
        let a2 = Principal::Agent { id: "a2".into() };

        let t_live = store
            .create_thread("live", "Live", Store::target_any(), [], 100)
            .unwrap()
            .id;
        store
            .apply_command(&t_live, &Command::AgentClaim { agent: "a1".into() }, &a1, 100)
            .unwrap();

        let t_other = store
            .create_thread("other", "Other", Store::target_any(), [], 100)
            .unwrap()
            .id;
        store
            .apply_command(&t_other, &Command::AgentClaim { agent: "a2".into() }, &a2, 100)
            .unwrap();

        let t_expired = store
            .create_thread("exp", "Expired", Store::target_any(), [], 100)
            .unwrap()
            .id;
        store
            .apply_command(&t_expired, &Command::AgentClaim { agent: "a1".into() }, &a1, 100)
            .unwrap();

        let owners: HashSet<String> = ["a1".to_string()].into_iter().collect();
        // Same timestamp -> stutter skipped (no write needed).
        assert!(!store.has_renewable_leases(&owners, 100).unwrap());
        assert!(store.renew_active_leases(&owners, 100).unwrap().is_empty());

        // Advance 500s -> both t_live and t_expired are still active (< 1900); extend both to 2400.
        assert!(store.has_renewable_leases(&owners, 600).unwrap());
        let renewed = store.renew_active_leases(&owners, 600).unwrap();
        assert_eq!(renewed.len(), 2);
        for (_, until) in &renewed {
            assert_eq!(*until, 2400);
        }
        // `next_due_at` updated so sweeping at 2000 does NOT prematurely expire t_live,
        // while t_other (unrenewed, due at 1900) DOES expire at 2000.
        let swept = store.sweep_due(2000).unwrap();
        assert_eq!(swept, vec![t_other.clone()]);

        // At 2400, t_live and t_expired are expired (`now >= lease_until`): heartbeat MUST NOT renew them.
        assert!(!store.has_renewable_leases(&owners, 2400).unwrap());
        assert!(store.renew_active_leases(&owners, 2400).unwrap().is_empty());
    }
}
