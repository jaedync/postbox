//! Durable agent-to-agent activity store (`peer_traffic`) with bounded retention,
//! canonical peer-pair conversation grouping, and traffic graph aggregation.

use std::fmt;
use std::str::FromStr;

use postbox_core::{ThreadRecord, ThreadState};
use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{Store, StoreError};

/// Optional environment variable configuring a non-pending retention cap for `peer_traffic`.
/// Unset, empty, `0`, `none`, or `unlimited` disables pruning (unlimited default retention).
pub const ACTIVITY_RETENTION_CAP_ENV: &str = "POSTBOX_ACTIVITY_RETENTION_CAP";
/// Historical default cap when explicit non-pending pruning is enabled.
pub const ACTIVITY_RETENTION_CAP: usize = 5_000;
/// Historical non-pending prune trigger threshold for a 5,000-row cap.
pub const ACTIVITY_PRUNE_THRESHOLD: usize = 5_200;
/// Historical protected pending ask baseline (pending asks are never pruned).
pub const MAX_PROTECTED_PENDING_ASKS: usize = 2_000;

/// Parse an optional `POSTBOX_ACTIVITY_RETENTION_CAP` value (`None` = unlimited).
pub fn parse_activity_retention_cap(raw: Option<&str>) -> Option<usize> {
    let trimmed = raw?.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("unlimited")
        || trimmed.eq_ignore_ascii_case("none")
    {
        return None;
    }
    match trimmed.parse::<usize>() {
        Ok(0) => None,
        Ok(cap) => {
            let max_i64 = i64::MAX as usize;
            if cap > max_i64 {
                tracing::warn!(
                    env = ACTIVITY_RETENTION_CAP_ENV,
                    value = trimmed,
                    max = max_i64,
                    "activity retention cap exceeds i64::MAX; clamping to i64::MAX"
                );
                Some(max_i64)
            } else {
                Some(cap)
            }
        }
        Err(_) => {
            tracing::warn!(
                env = ACTIVITY_RETENTION_CAP_ENV,
                value = trimmed,
                "invalid POSTBOX_ACTIVITY_RETENTION_CAP; defaulting to unlimited"
            );
            None
        }
    }
}

pub(crate) fn env_activity_retention_cap() -> Option<usize> {
    let raw = std::env::var(ACTIVITY_RETENTION_CAP_ENV).ok();
    parse_activity_retention_cap(raw.as_deref())
}
/// Default number of activity items returned by [`Store::query_activity`].
pub const DEFAULT_ACTIVITY_LIMIT: usize = 100;
/// Maximum number of activity items returned by [`Store::query_activity`].
pub const MAX_ACTIVITY_LIMIT: usize = 500;
/// Maximum number of peer-pair conversations returned by [`Store::query_activity`].
pub const MAX_ACTIVITY_CONVERSATIONS: usize = 200;
/// Maximum number of directed graph edges returned by [`Store::query_activity`].
pub const MAX_ACTIVITY_GRAPH_EDGES: usize = 500;
/// Maximum number of graph nodes returned by [`Store::query_activity`].
pub const MAX_ACTIVITY_GRAPH_NODES: usize = 500;
/// Maximum UTF-8 byte length of `ConversationSummary::last_body` previews.
pub const MAX_CONVERSATION_BODY_BYTES: usize = 512;

/// Explicit non-NULL sentinel stored in `peer_traffic.{from,to}_owner_principal_id` when a newly
/// inserted row has no unique durable owner in `peer_ownership`, distinguishing newly written
/// unowned/remote/RPC endpoints from pre-migration `NULL` rows.
const UNOWNED_PEER_OWNER_SENTINEL: &str = "";

pub const ACTIVITY_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS peer_traffic (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    correlation_id TEXT,
    from_peer TEXT NOT NULL,
    from_handle TEXT NOT NULL,
    to_peer TEXT,
    to_handle TEXT,
    thread_id TEXT,
    thread_title TEXT,
    body TEXT NOT NULL,
    status TEXT NOT NULL,
    latency_ms INTEGER,
    created_at INTEGER NOT NULL,
    from_owner_principal_id TEXT,
    to_owner_principal_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_peer_traffic_created ON peer_traffic(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_peer_traffic_corr ON peer_traffic(correlation_id);
CREATE INDEX IF NOT EXISTS idx_peer_traffic_from ON peer_traffic(from_peer);
CREATE INDEX IF NOT EXISTS idx_peer_traffic_to ON peer_traffic(to_peer);
CREATE INDEX IF NOT EXISTS idx_peer_traffic_pending_ask
    ON peer_traffic(created_at DESC)
    WHERE kind = 'ask' AND status = 'pending';

CREATE TABLE IF NOT EXISTS peer_ownership (
    address TEXT PRIMARY KEY,
    owner_principal_id TEXT NOT NULL,
    claimed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_peer_ownership_owner ON peer_ownership(owner_principal_id);
"#;

/// Closed outcome of claiming durable peer-address ownership in SQLite.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaimPeerOutcome {
    Claimed,
    AlreadyOwned,
    OwnedByOther { owner_principal_id: String },
}

/// Closed outcome of releasing durable peer-address ownership in SQLite.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReleasePeerOutcome {
    Released {
        address: String,
        previous_owner: String,
    },
    NotOwned {
        address: String,
    },
}

/// Closed outcome of transferring durable peer-address ownership in SQLite.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransferPeerOutcome {
    Transferred {
        address: String,
        previous_owner: Option<String>,
        new_owner: String,
    },
}

/// Closed visibility scope for [`Store::query_activity_with_visibility`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActivityVisibility<'a> {
    /// Human scope: sees all activity rows.
    All,
    /// Read/Keep scope: excludes private peer traffic (`send`, `ask`, `reply`, `ask_failed`).
    ExcludePrivate,
    /// Agent scope: sees non-private activity plus private rows whose immutable recorded owner
    /// matches `principal_id` (or pre-migration `NULL`-owner rows matching `principal_matches_peer`).
    Agent { principal_id: &'a str },
}

/// Closed taxonomy of persisted activity event kinds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityKind {
    Send,
    Ask,
    Reply,
    AskFailed,
    Claim,
    Handoff,
    FormAnswered,
}

impl ActivityKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ActivityKind::Send => "send",
            ActivityKind::Ask => "ask",
            ActivityKind::Reply => "reply",
            ActivityKind::AskFailed => "ask_failed",
            ActivityKind::Claim => "claim",
            ActivityKind::Handoff => "handoff",
            ActivityKind::FormAnswered => "form_answered",
        }
    }
}

impl fmt::Display for ActivityKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ActivityKind {
    type Err = StoreError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "send" => Ok(ActivityKind::Send),
            "ask" => Ok(ActivityKind::Ask),
            "reply" => Ok(ActivityKind::Reply),
            "ask_failed" => Ok(ActivityKind::AskFailed),
            "claim" => Ok(ActivityKind::Claim),
            "handoff" => Ok(ActivityKind::Handoff),
            "form_answered" => Ok(ActivityKind::FormAnswered),
            other => Err(StoreError::InvalidInput(format!(
                "invalid activity kind `{other}`"
            ))),
        }
    }
}

/// Closed status lifecycle for rows in `peer_traffic`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityStatus {
    Sent,
    Pending,
    Replied,
    Failed,
}

impl ActivityStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            ActivityStatus::Sent => "sent",
            ActivityStatus::Pending => "pending",
            ActivityStatus::Replied => "replied",
            ActivityStatus::Failed => "failed",
        }
    }
}

impl fmt::Display for ActivityStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ActivityStatus {
    type Err = StoreError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "sent" => Ok(ActivityStatus::Sent),
            "pending" => Ok(ActivityStatus::Pending),
            "replied" => Ok(ActivityStatus::Replied),
            "failed" => Ok(ActivityStatus::Failed),
            other => Err(StoreError::InvalidInput(format!(
                "invalid activity status `{other}`"
            ))),
        }
    }
}

/// Pure transition function for mutable ask activity rows (`pending -> replied | failed`).
pub fn transition_activity_status(
    current: ActivityStatus,
    target: ActivityStatus,
) -> Option<ActivityStatus> {
    match (current, target) {
        (ActivityStatus::Pending, ActivityStatus::Replied) => Some(ActivityStatus::Replied),
        (ActivityStatus::Pending, ActivityStatus::Failed) => Some(ActivityStatus::Failed),
        _ => None,
    }
}

/// Input payload for [`Store::record_activity`].
#[derive(Debug, Clone)]
pub struct NewActivity {
    pub kind: ActivityKind,
    pub correlation_id: Option<String>,
    pub from_peer: String,
    pub from_handle: String,
    pub to_peer: Option<String>,
    pub to_handle: Option<String>,
    pub thread_id: Option<String>,
    pub thread_title: Option<String>,
    pub body: String,
    pub status: ActivityStatus,
    pub latency_ms: Option<u64>,
    pub created_at: u64,
}

/// Persisted row returned by [`Store::record_activity`] and [`Store::query_activity`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActivityItem {
    pub id: String,
    pub kind: ActivityKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
    pub from_peer: String,
    pub from_handle: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_peer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_handle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_title: Option<String>,
    pub body: String,
    pub status: ActivityStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    pub created_at: u64,
    #[serde(skip)]
    pub from_owner_principal_id: Option<String>,
    #[serde(skip)]
    pub to_owner_principal_id: Option<String>,
}

/// Query filter for [`Store::query_activity`].
#[derive(Debug, Clone, Default)]
pub struct ActivityFilter {
    pub peer: Option<String>,
    pub pair: Option<String>,
    pub kind: Option<ActivityKind>,
    pub since: Option<u64>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

/// Summary of all two-party traffic between a canonical sorted peer pair `(peer_a, peer_b)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConversationSummary {
    pub pair_key: String,
    pub peer_a: String,
    pub handle_a: String,
    pub peer_b: String,
    pub handle_b: String,
    pub message_count: u64,
    pub pending_asks: u64,
    pub last_body: String,
    pub last_kind: ActivityKind,
    pub last_at: u64,
}

/// Active thread lease summary attached to a graph node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActiveLeaseSummary {
    pub thread_id: String,
    pub title: String,
    pub lease_until: u64,
}

/// Peer node in the traffic graph (enriched by the HTTP layer with live status, cwd, and leases).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActivityGraphNode {
    pub id: String,
    pub handle: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(default)]
    pub message_count: u64,
    #[serde(default)]
    pub active_leases: Vec<ActiveLeaseSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_at: Option<u64>,
}

/// Directed traffic edge `from -> to` in the activity graph.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActivityGraphEdge {
    pub from: String,
    pub to: String,
    pub count: u64,
    pub last_at: u64,
}

/// Traffic graph returned in [`ActivityFeed`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActivityGraph {
    pub nodes: Vec<ActivityGraphNode>,
    pub edges: Vec<ActivityGraphEdge>,
}

/// Combined response returned by [`Store::query_activity`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActivityFeed {
    pub items: Vec<ActivityItem>,
    pub conversations: Vec<ConversationSummary>,
    pub graph: ActivityGraph,
    #[serde(default)]
    pub has_more: bool,
    #[serde(default)]
    pub next_offset: Option<usize>,
}

pub fn init_activity_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(ACTIVITY_SCHEMA)?;
    migrate_activity_ownership(conn)?;
    Ok(())
}

/// Additive migration adding immutable owner principal columns to pre-existing `peer_traffic` tables.
fn migrate_activity_ownership(conn: &Connection) -> Result<(), StoreError> {
    let table_cols = |c: &Connection| -> Result<Vec<String>, StoreError> {
        let mut stmt = c.prepare("PRAGMA table_info(peer_traffic)")?;
        let cols: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(cols)
    };
    let cols = table_cols(conn)?;
    let has_from = cols.iter().any(|c| c == "from_owner_principal_id");
    let has_to = cols.iter().any(|c| c == "to_owner_principal_id");
    if has_from && has_to {
        return Ok(());
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    let cols_tx = table_cols(&tx)?;
    if !cols_tx.iter().any(|c| c == "from_owner_principal_id") {
        tx.execute(
            "ALTER TABLE peer_traffic ADD COLUMN from_owner_principal_id TEXT",
            [],
        )?;
    }
    if !cols_tx.iter().any(|c| c == "to_owner_principal_id") {
        tx.execute(
            "ALTER TABLE peer_traffic ADD COLUMN to_owner_principal_id TEXT",
            [],
        )?;
    }
    tx.commit()?;
    Ok(())
}

fn normalize_stored_owner(raw: Option<String>) -> Option<String> {
    raw.filter(|s| !s.trim().is_empty())
}

fn normalize_peer_lookup_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some((name, machine)) = trimmed.split_once('@') {
        format!("{}@{}", name.trim(), machine.trim())
    } else {
        trimmed.to_string()
    }
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

/// SQL expression matching [`normalize_peer_lookup_key`] on `peer_ownership.address`,
/// collapsing ASCII whitespace (` `, `\t`, `\n`, `\r`) around `@` and at the ends.
const SQL_NORMALIZED_PEER_ADDRESS: &str = "CASE \
    WHEN instr(TRIM(address, ' ' || char(9) || char(10) || char(13)), '@') > 0 THEN \
        TRIM(substr(TRIM(address, ' ' || char(9) || char(10) || char(13)), 1, \
             instr(TRIM(address, ' ' || char(9) || char(10) || char(13)), '@') - 1), \
             ' ' || char(9) || char(10) || char(13)) \
        || '@' || \
        TRIM(substr(TRIM(address, ' ' || char(9) || char(10) || char(13)), \
             instr(TRIM(address, ' ' || char(9) || char(10) || char(13)), '@') + 1), \
             ' ' || char(9) || char(10) || char(13)) \
    ELSE TRIM(address, ' ' || char(9) || char(10) || char(13)) \
END";

fn lookup_peer_owner_on_conn(conn: &Connection, address: &str) -> Result<Option<String>, StoreError> {
    let normalized = normalize_peer_lookup_key(address);
    if normalized.is_empty() {
        return Ok(None);
    }
    let exact = conn
        .query_row(
            "SELECT owner_principal_id FROM peer_ownership WHERE address = ?1",
            params![normalized],
            |r| r.get::<_, String>(0),
        )
        .optional()?;
    if exact.is_some() {
        return Ok(exact);
    }
    let sql = format!(
        "SELECT owner_principal_id
         FROM peer_ownership
         WHERE {SQL_NORMALIZED_PEER_ADDRESS} = ?1
         ORDER BY claimed_at ASC, address ASC
         LIMIT 1"
    );
    Ok(conn
        .query_row(&sql, params![normalized], |r| r.get::<_, String>(0))
        .optional()?)
}

/// Resolve an immutable owner principal when stamping a newly inserted `peer_traffic` row.
///
/// 1. Exact (or whitespace-normalized `name@machine`) match in `peer_ownership`.
/// 2. For an unqualified short name (no `@`), if a unique `owner_principal_id` owns any
///    matching address in `peer_ownership`, stamp that owner so the row is not left unowned.
/// 3. Otherwise return `None` (caller writes [`UNOWNED_PEER_OWNER_SENTINEL`], never `NULL`).
fn resolve_peer_owner_for_activity(
    conn: &Connection,
    address: &str,
) -> Result<Option<String>, StoreError> {
    if let Some(exact) = lookup_peer_owner_on_conn(conn, address)? {
        return Ok(Some(exact));
    }
    let normalized = normalize_peer_lookup_key(address);
    if normalized.is_empty() || normalized.contains('@') {
        return Ok(None);
    }
    let mut stmt = conn.prepare_cached(
        "SELECT DISTINCT owner_principal_id
         FROM peer_ownership
         WHERE TRIM(address) = ?1
            OR (instr(TRIM(address), '@') > 0
                AND TRIM(substr(TRIM(address), 1, instr(TRIM(address), '@') - 1)) = ?1)
         LIMIT 2",
    )?;
    let owners = stmt
        .query_map(params![normalized], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    if owners.len() == 1 {
        Ok(owners.into_iter().next())
    } else {
        Ok(None)
    }
}

/// Closed policy for stamping `from_owner_principal_id` / `to_owner_principal_id` on insert.
enum OwnerStamp {
    /// Resolve from `peer_ownership` (and optional `sender_hint` for `from_peer`).
    Lookup,
    /// Preserve an already-decided owner (`Some(owner)`) or explicitly unowned (`None`).
    Explicit(Option<String>),
}

fn sender_owner_from_key(sender: &str, peer: &str) -> Option<String> {
    let (owner, suffix) = sender.split_once("::")?;
    let owner = owner.trim();
    if !owner.is_empty() && suffix.trim() == peer.trim() {
        Some(owner.to_string())
    } else {
        None
    }
}

fn peer_names_match(a: &str, b: &str) -> bool {
    let left = a.trim();
    let right = b.trim();
    if left.is_empty() || right.is_empty() {
        return false;
    }
    if left == right {
        return true;
    }
    match (left.split_once('@'), right.split_once('@')) {
        (Some(_), Some(_)) => false,
        (None, Some((r_name, _))) => r_name == left,
        (Some((l_name, _)), None) => l_name == right,
        (None, None) => false,
    }
}

/// Canonical sorted pair `(pair_key, peer_a, peer_b)` where `peer_a <= peer_b`.
pub fn canonical_pair(a: &str, b: &str) -> (String, String, String) {
    let left = a.trim();
    let right = b.trim();
    if left <= right {
        (format!("{left}|{right}"), left.to_string(), right.to_string())
    } else {
        (format!("{right}|{left}"), right.to_string(), left.to_string())
    }
}

/// Parse and canonicalize a `peer_a|peer_b` query filter.
pub fn parse_pair_filter(raw: &str) -> Result<(String, String), StoreError> {
    let trimmed = raw.trim();
    let Some((a, b)) = trimmed.split_once('|') else {
        return Err(StoreError::InvalidInput(
            "pair filter must use the format `peer_a|peer_b`".into(),
        ));
    };
    let a = a.trim();
    let b = b.trim();
    if a.is_empty() || b.is_empty() || b.contains('|') {
        return Err(StoreError::InvalidInput(
            "pair filter must contain two non-empty peer names separated by `|`".into(),
        ));
    }
    if a <= b {
        Ok((a.to_string(), b.to_string()))
    } else {
        Ok((b.to_string(), a.to_string()))
    }
}

fn prune_if_needed(
    conn: &Connection,
    retention_cap: Option<usize>,
) -> Result<usize, StoreError> {
    let Some(raw_cap) = retention_cap.filter(|&c| c > 0) else {
        return Ok(0);
    };
    let max_i64 = i64::MAX as usize;
    let cap = raw_cap.min(max_i64);
    let threshold = if cap >= 250 {
        cap.saturating_add(cap / 25).min(max_i64)
    } else {
        cap
    };
    let non_pending: i64 = conn.query_row(
        "SELECT COUNT(*) FROM peer_traffic WHERE NOT (kind = 'ask' AND status = 'pending')",
        [],
        |r| r.get(0),
    )?;
    if non_pending <= threshold as i64 {
        return Ok(0);
    }
    let deleted = conn.execute(
        "DELETE FROM peer_traffic
         WHERE NOT (kind = 'ask' AND status = 'pending')
           AND rowid NOT IN (
               SELECT rowid FROM peer_traffic
               WHERE NOT (kind = 'ask' AND status = 'pending')
               ORDER BY created_at DESC, rowid DESC
               LIMIT ?1
           )",
        params![cap as i64],
    )?;
    Ok(deleted)
}

fn insert_activity_row(
    conn: &Connection,
    input: &NewActivity,
    sender_hint: Option<&str>,
    from_stamp: OwnerStamp,
    to_stamp: OwnerStamp,
    retention_cap: Option<usize>,
) -> Result<ActivityItem, StoreError> {
    let id = Uuid::now_v7().to_string();
    let from_owner = match from_stamp {
        OwnerStamp::Explicit(owner) => normalize_stored_owner(owner),
        OwnerStamp::Lookup => resolve_peer_owner_for_activity(conn, &input.from_peer)?
            .or_else(|| sender_hint.and_then(|s| sender_owner_from_key(s, &input.from_peer))),
    };
    let to_owner = match to_stamp {
        OwnerStamp::Explicit(owner) => normalize_stored_owner(owner),
        OwnerStamp::Lookup => match input.to_peer.as_deref() {
            Some(peer) => resolve_peer_owner_for_activity(conn, peer)?,
            None => None,
        },
    };
    let from_owner_sql = from_owner.as_deref().unwrap_or(UNOWNED_PEER_OWNER_SENTINEL);
    let to_owner_sql = to_owner.as_deref().unwrap_or(UNOWNED_PEER_OWNER_SENTINEL);
    let clamped_latency = input.latency_ms.map(|v| v.min(i64::MAX as u64));
    let clamped_created = input.created_at.min(i64::MAX as u64);
    let latency_sql = clamped_latency.map(|v| v as i64);
    let created_sql = clamped_created as i64;
    conn.execute(
        "INSERT INTO peer_traffic(
            id, kind, correlation_id, from_peer, from_handle, to_peer, to_handle,
            thread_id, thread_title, body, status, latency_ms, created_at,
            from_owner_principal_id, to_owner_principal_id
         ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
        params![
            id,
            input.kind.as_str(),
            input.correlation_id.as_deref(),
            input.from_peer,
            input.from_handle,
            input.to_peer.as_deref(),
            input.to_handle.as_deref(),
            input.thread_id.as_deref(),
            input.thread_title.as_deref(),
            input.body,
            input.status.as_str(),
            latency_sql,
            created_sql,
            from_owner_sql,
            to_owner_sql,
        ],
    )?;
    prune_if_needed(conn, retention_cap)?;
    Ok(ActivityItem {
        id,
        kind: input.kind,
        correlation_id: input.correlation_id.clone(),
        from_peer: input.from_peer.clone(),
        from_handle: input.from_handle.clone(),
        to_peer: input.to_peer.clone(),
        to_handle: input.to_handle.clone(),
        thread_id: input.thread_id.clone(),
        thread_title: input.thread_title.clone(),
        body: input.body.clone(),
        status: input.status,
        latency_ms: clamped_latency,
        created_at: clamped_created,
        from_owner_principal_id: from_owner,
        to_owner_principal_id: to_owner,
    })
}

fn map_activity_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ActivityItem> {
    let kind_raw: String = r.get(1)?;
    let status_raw: String = r.get(10)?;
    let kind = ActivityKind::from_str(&kind_raw).map_err(|_| {
        rusqlite::Error::FromSqlConversionFailure(
            1,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("unknown activity kind `{kind_raw}`"),
            )),
        )
    })?;
    let status = ActivityStatus::from_str(&status_raw).map_err(|_| {
        rusqlite::Error::FromSqlConversionFailure(
            10,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("unknown activity status `{status_raw}`"),
            )),
        )
    })?;
    Ok(ActivityItem {
        id: r.get(0)?,
        kind,
        correlation_id: r.get(2)?,
        from_peer: r.get(3)?,
        from_handle: r.get(4)?,
        to_peer: r.get(5)?,
        to_handle: r.get(6)?,
        thread_id: r.get(7)?,
        thread_title: r.get(8)?,
        body: r.get(9)?,
        status,
        latency_ms: r.get::<_, Option<i64>>(11)?.map(|v| v.max(0) as u64),
        created_at: r.get::<_, i64>(12)?.max(0) as u64,
        from_owner_principal_id: normalize_stored_owner(r.get(13)?),
        to_owner_principal_id: normalize_stored_owner(r.get(14)?),
    })
}

/// The two ends of a recorded ask and their immutable owner principals.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AskPeers {
    pub asker: String,
    pub target: Option<String>,
    pub from_owner_principal_id: Option<String>,
    pub to_owner_principal_id: Option<String>,
}

#[derive(Debug)]
struct StoredAskRow {
    from_peer: String,
    from_handle: String,
    to_peer: Option<String>,
    to_handle: Option<String>,
    thread_id: Option<String>,
    thread_title: Option<String>,
    status: ActivityStatus,
    created_at: u64,
    from_owner_principal_id: Option<String>,
    to_owner_principal_id: Option<String>,
}

fn find_ask_row(conn: &Connection, correlation_id: &str) -> Result<Option<StoredAskRow>, StoreError> {
    let row = conn
        .query_row(
            "SELECT from_peer, from_handle, to_peer, to_handle, thread_id, thread_title,
                    status, created_at, from_owner_principal_id, to_owner_principal_id
             FROM peer_traffic
             WHERE correlation_id = ?1 AND kind = 'ask'
             ORDER BY created_at ASC, rowid ASC
             LIMIT 1",
            params![correlation_id],
            |r| {
                let status_raw: String = r.get(6)?;
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    status_raw,
                    r.get::<_, i64>(7)?.max(0) as u64,
                    r.get::<_, Option<String>>(8)?,
                    r.get::<_, Option<String>>(9)?,
                ))
            },
        )
        .optional()?;
    match row {
        Some((
            from_peer,
            from_handle,
            to_peer,
            to_handle,
            thread_id,
            thread_title,
            status_raw,
            created_at,
            from_owner_principal_id,
            to_owner_principal_id,
        )) => Ok(Some(StoredAskRow {
            from_peer,
            from_handle,
            to_peer,
            to_handle,
            thread_id,
            thread_title,
            status: ActivityStatus::from_str(&status_raw)?,
            created_at,
            from_owner_principal_id: normalize_stored_owner(from_owner_principal_id),
            to_owner_principal_id: normalize_stored_owner(to_owner_principal_id),
        })),
        None => Ok(None),
    }
}

fn extract_tagged_handle(raw: Option<String>) -> String {
    raw.and_then(|s| s.split_once('\0').map(|(_, h)| h.to_string()))
        .unwrap_or_default()
}

/// Writes that accompany a journal entry. A reply also closes its paired ask.
#[derive(Clone, Copy)]
pub enum PeerActivity<'a> {
    Message(&'a NewActivity),
    Reply {
        correlation_id: &'a str,
        peer: &'a str,
        handle: &'a str,
        body: &'a str,
        latency_ms: Option<u64>,
    },
}

impl PeerActivity<'_> {
    pub(crate) fn insert(
        self,
        conn: &Connection,
        sender: &str,
        at: u64,
        retention_cap: Option<usize>,
    ) -> Result<(), StoreError> {
        match self {
            Self::Message(activity) => {
                insert_activity_row(
                    conn,
                    activity,
                    Some(sender),
                    OwnerStamp::Lookup,
                    OwnerStamp::Lookup,
                    retention_cap,
                )?;
                Ok(())
            }
            Self::Reply {
                correlation_id,
                peer,
                handle,
                body,
                latency_ms,
            } => insert_reply(
                conn,
                correlation_id,
                peer,
                handle,
                body,
                latency_ms,
                Some(sender),
                at,
                retention_cap,
            ),
        }
    }
}

fn has_terminal_activity_row(conn: &Connection, correlation_id: &str) -> Result<bool, StoreError> {
    let exists: i64 = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM peer_traffic WHERE correlation_id = ?1 AND kind IN ('reply', 'ask_failed'))",
        params![correlation_id],
        |r| r.get(0),
    )?;
    Ok(exists != 0)
}

#[allow(clippy::too_many_arguments)]
fn insert_reply(
    conn: &Connection,
    correlation_id: &str,
    reply_from_peer: &str,
    reply_from_handle: &str,
    reply_body: &str,
    latency_ms: Option<u64>,
    sender_hint: Option<&str>,
    now: u64,
    retention_cap: Option<usize>,
) -> Result<(), StoreError> {
    if has_terminal_activity_row(conn, correlation_id)? {
        return Ok(());
    }
    let ask = find_ask_row(conn, correlation_id)?;
    let latency_ms = latency_ms.unwrap_or_else(|| {
        ask.as_ref().map_or(0, |row| {
            now.saturating_sub(row.created_at).saturating_mul(1000)
        })
    });
    let (
        to_peer,
        to_handle,
        thread_id,
        thread_title,
        to_stamp,
        ask_to_peer,
        ask_to_owner,
    ) = if let Some(ask_row) = ask {
        let Some(next_status) =
            transition_activity_status(ask_row.status, ActivityStatus::Replied)
        else {
            // Ask is already terminal (replied or failed); never insert a contradictory reply row.
            return Ok(());
        };
        conn.execute(
            "UPDATE peer_traffic SET status = ?1, latency_ms = ?2
             WHERE correlation_id = ?3 AND kind = 'ask' AND status = 'pending'",
            params![
                next_status.as_str(),
                latency_ms.min(i64::MAX as u64) as i64,
                correlation_id
            ],
        )?;
        (
            Some(ask_row.from_peer),
            Some(ask_row.from_handle),
            ask_row.thread_id,
            ask_row.thread_title,
            OwnerStamp::Explicit(ask_row.from_owner_principal_id),
            ask_row.to_peer,
            ask_row.to_owner_principal_id,
        )
    } else {
        (None, None, None, None, OwnerStamp::Explicit(None), None, None)
    };

    let explicit_from_owner = resolve_peer_owner_for_activity(conn, reply_from_peer)?
        .or_else(|| sender_hint.and_then(|s| sender_owner_from_key(s, reply_from_peer)))
        .or_else(|| {
            ask_to_peer
                .as_deref()
                .is_some_and(|tp| peer_names_match(reply_from_peer, tp))
                .then_some(ask_to_owner)
                .flatten()
        });

    let reply_input = NewActivity {
        kind: ActivityKind::Reply,
        correlation_id: Some(correlation_id.to_string()),
        from_peer: reply_from_peer.to_string(),
        from_handle: reply_from_handle.to_string(),
        to_peer,
        to_handle,
        thread_id,
        thread_title,
        body: reply_body.to_string(),
        status: ActivityStatus::Replied,
        latency_ms: Some(latency_ms),
        created_at: now,
    };
    insert_activity_row(
        conn,
        &reply_input,
        sender_hint,
        OwnerStamp::Explicit(explicit_from_owner),
        to_stamp,
        retention_cap,
    )?;
    Ok(())
}

impl Store {
    /// Look up the durable owner principal ID for a peer address (`name@machine`).
    pub fn lookup_peer_owner(&self, address: &str) -> Result<Option<String>, StoreError> {
        lookup_peer_owner_on_conn(&self.conn, address)
    }

    /// List durable `(address, owner_principal_id)` pairs whose short name matches `short_name`.
    pub fn list_peer_owners_by_short_name(
        &self,
        short_name: &str,
    ) -> Result<Vec<(String, String)>, StoreError> {
        let name = short_name.trim();
        if name.is_empty() {
            return Ok(Vec::new());
        }
        let mut stmt = self.conn.prepare_cached(
            "SELECT address, owner_principal_id
             FROM peer_ownership
             WHERE TRIM(address) = ?1
                OR (instr(TRIM(address), '@') > 0
                    AND TRIM(substr(TRIM(address), 1, instr(TRIM(address), '@') - 1)) = ?1)
             ORDER BY address ASC",
        )?;
        let rows = stmt
            .query_map(params![name], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Return true when any durably claimed peer address matching `short_name` (exact or
    /// `short_name@<machine>`) is owned by a principal other than `caller_principal_id`.
    pub fn has_foreign_peer_with_short_name(
        &self,
        short_name: &str,
        caller_principal_id: &str,
    ) -> Result<bool, StoreError> {
        let name = short_name.trim();
        let caller = caller_principal_id.trim();
        if name.is_empty() {
            return Ok(false);
        }
        let exists: i64 = self.conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM peer_ownership
                WHERE owner_principal_id != ?2
                  AND (TRIM(address) = ?1
                       OR (instr(TRIM(address), '@') > 0
                           AND TRIM(substr(TRIM(address), 1, instr(TRIM(address), '@') - 1)) = ?1))
             )",
            params![name, caller],
            |r| r.get(0),
        )?;
        Ok(exists != 0)
    }

    /// Atomically claim durable ownership of `address` for `owner_principal_id` inside `BEGIN IMMEDIATE`.
    /// Normalizes `name @ machine` to `name@machine` and deduplicates any matching legacy spaced
    /// rows inside the transaction so overrides never silently miss or leave duplicate rows.
    /// When `allow_override` is false (ordinary `Agent`), refuses takeover of any address owned by
    /// another principal. When `allow_override` is true (`Human`), updates the recorded owner.
    pub fn claim_peer_ownership(
        &mut self,
        address: &str,
        owner_principal_id: &str,
        allow_override: bool,
        now: u64,
    ) -> Result<ClaimPeerOutcome, StoreError> {
        let addr = normalize_peer_lookup_key(address);
        let owner = owner_principal_id.trim();
        if addr.is_empty() || owner.is_empty() {
            return Err(StoreError::InvalidInput(
                "peer address and owner principal must not be empty".into(),
            ));
        }
        let tx = self.begin_write()?;
        let now_i64 = now.min(i64::MAX as u64) as i64;
        let match_sql = format!(
            "SELECT address, owner_principal_id
             FROM peer_ownership
             WHERE address = ?1 OR {SQL_NORMALIZED_PEER_ADDRESS} = ?1
             ORDER BY (address = ?1) DESC, claimed_at ASC, address ASC"
        );
        let matches: Vec<(String, String)> = {
            let mut stmt = tx.prepare(&match_sql)?;
            stmt.query_map(params![addr], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?
        };
        let foreign_owner = matches
            .iter()
            .find(|(_, existing_owner)| existing_owner != owner)
            .map(|(_, existing_owner)| existing_owner.clone());

        let outcome = if matches.is_empty() {
            tx.execute(
                "INSERT INTO peer_ownership(address, owner_principal_id, claimed_at) VALUES(?1, ?2, ?3)",
                params![addr, owner, now_i64],
            )?;
            ClaimPeerOutcome::Claimed
        } else if let Some(cur) = foreign_owner {
            if allow_override {
                for (matched_addr, _) in &matches {
                    if matched_addr != &addr {
                        tx.execute(
                            "DELETE FROM peer_ownership WHERE address = ?1",
                            params![matched_addr],
                        )?;
                    }
                }
                tx.execute(
                    "INSERT INTO peer_ownership(address, owner_principal_id, claimed_at)
                     VALUES(?1, ?2, ?3)
                     ON CONFLICT(address) DO UPDATE SET
                       owner_principal_id = excluded.owner_principal_id,
                       claimed_at = excluded.claimed_at",
                    params![addr, owner, now_i64],
                )?;
                ClaimPeerOutcome::Claimed
            } else {
                ClaimPeerOutcome::OwnedByOther {
                    owner_principal_id: cur,
                }
            }
        } else {
            let has_non_canonical = matches.iter().any(|(matched_addr, _)| matched_addr != &addr);
            if has_non_canonical {
                for (matched_addr, _) in &matches {
                    if matched_addr != &addr {
                        tx.execute(
                            "DELETE FROM peer_ownership WHERE address = ?1",
                            params![matched_addr],
                        )?;
                    }
                }
                tx.execute(
                    "INSERT INTO peer_ownership(address, owner_principal_id, claimed_at)
                     VALUES(?1, ?2, ?3)
                     ON CONFLICT(address) DO NOTHING",
                    params![addr, owner, now_i64],
                )?;
            }
            ClaimPeerOutcome::AlreadyOwned
        };
        tx.commit()?;
        Ok(outcome)
    }

    /// Atomically remove durable ownership of `address` (including any legacy spaced rows)
    /// inside `BEGIN IMMEDIATE`. Historical `peer_traffic` owner stamps remain untouched.
    pub fn release_peer_ownership(&mut self, address: &str) -> Result<ReleasePeerOutcome, StoreError> {
        let addr = normalize_peer_lookup_key(address);
        if addr.is_empty() {
            return Err(StoreError::InvalidInput(
                "peer address must not be empty".into(),
            ));
        }
        let tx = self.begin_write()?;
        let match_sql = format!(
            "SELECT address, owner_principal_id
             FROM peer_ownership
             WHERE address = ?1 OR {SQL_NORMALIZED_PEER_ADDRESS} = ?1
             ORDER BY (address = ?1) DESC, claimed_at ASC, address ASC"
        );
        let matches: Vec<(String, String)> = {
            let mut stmt = tx.prepare(&match_sql)?;
            stmt.query_map(params![addr], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?
        };
        let Some((_, previous_owner)) = matches.first().cloned() else {
            tx.commit()?;
            return Ok(ReleasePeerOutcome::NotOwned { address: addr });
        };
        for (matched_addr, _) in &matches {
            tx.execute(
                "DELETE FROM peer_ownership WHERE address = ?1",
                params![matched_addr],
            )?;
        }
        tx.commit()?;
        Ok(ReleasePeerOutcome::Released {
            address: addr,
            previous_owner,
        })
    }

    /// Atomically transfer (or assign) durable ownership of `address` to `new_owner_principal_id`
    /// inside `BEGIN IMMEDIATE`. Historical `peer_traffic` owner stamps remain untouched.
    pub fn transfer_peer_ownership(
        &mut self,
        address: &str,
        new_owner_principal_id: &str,
        now: u64,
    ) -> Result<TransferPeerOutcome, StoreError> {
        let addr = normalize_peer_lookup_key(address);
        let new_owner = new_owner_principal_id.trim();
        if addr.is_empty() || new_owner.is_empty() {
            return Err(StoreError::InvalidInput(
                "peer address and new owner principal must not be empty".into(),
            ));
        }
        let tx = self.begin_write()?;
        let now_i64 = now.min(i64::MAX as u64) as i64;
        let match_sql = format!(
            "SELECT address, owner_principal_id
             FROM peer_ownership
             WHERE address = ?1 OR {SQL_NORMALIZED_PEER_ADDRESS} = ?1
             ORDER BY (address = ?1) DESC, claimed_at ASC, address ASC"
        );
        let matches: Vec<(String, String)> = {
            let mut stmt = tx.prepare(&match_sql)?;
            stmt.query_map(params![addr], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?
        };
        let previous_owner = matches.first().map(|(_, owner)| owner.clone());
        for (matched_addr, _) in &matches {
            if matched_addr != &addr {
                tx.execute(
                    "DELETE FROM peer_ownership WHERE address = ?1",
                    params![matched_addr],
                )?;
            }
        }
        tx.execute(
            "INSERT INTO peer_ownership(address, owner_principal_id, claimed_at)
             VALUES(?1, ?2, ?3)
             ON CONFLICT(address) DO UPDATE SET
               owner_principal_id = excluded.owner_principal_id,
               claimed_at = excluded.claimed_at",
            params![addr, new_owner, now_i64],
        )?;
        tx.commit()?;
        Ok(TransferPeerOutcome::Transferred {
            address: addr,
            previous_owner,
            new_owner: new_owner.to_string(),
        })
    }

    /// Forwarded traffic has an activity record but no local journal entry.
    pub fn record_peer_activity(
        &mut self,
        sender: &str,
        activity: PeerActivity<'_>,
        at: u64,
    ) -> Result<(), StoreError> {
        let retention_cap = self.activity_retention_cap;
        let tx = self.begin_write()?;
        activity.insert(&tx, sender, at, retention_cap)?;
        crate::forum::record_activity_on_conn(&tx, sender, at)?;
        tx.commit()?;
        Ok(())
    }

    /// Persist one activity item and enforce the optional non-pending retention cap.
    pub fn record_activity(&mut self, input: NewActivity) -> Result<ActivityItem, StoreError> {
        let retention_cap = self.activity_retention_cap;
        let tx = self.begin_write()?;
        let item = insert_activity_row(
            &tx,
            &input,
            None,
            OwnerStamp::Lookup,
            OwnerStamp::Lookup,
            retention_cap,
        )?;
        tx.commit()?;
        Ok(item)
    }

    /// Mark the matching `ask` row as `replied` with `latency_ms` and insert a paired `reply` row.
    pub fn complete_ask_activity(
        &mut self,
        correlation_id: &str,
        reply_from_peer: &str,
        reply_from_handle: &str,
        reply_body: &str,
        latency_ms: u64,
        now: u64,
    ) -> Result<(), StoreError> {
        let retention_cap = self.activity_retention_cap;
        let tx = self.begin_write()?;
        insert_reply(
            &tx,
            correlation_id,
            reply_from_peer,
            reply_from_handle,
            reply_body,
            Some(latency_ms),
            None,
            now,
            retention_cap,
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Mark the matching `ask` row as `failed` and insert an `ask_failed` row.
    pub fn fail_ask_activity(
        &mut self,
        correlation_id: &str,
        reason: &str,
        now: u64,
    ) -> Result<(), StoreError> {
        self.fail_ask_activity_with_fallback(correlation_id, reason, now, None)
    }

    /// Mark the matching `ask` row as `failed` and insert an `ask_failed` row (idempotent),
    /// using optional fallback peer metadata when an ask failed before becoming pending
    /// (for example on immediate `wait_cycle_detected` or `peer_offline`).
    pub fn fail_ask_activity_with_fallback(
        &mut self,
        correlation_id: &str,
        reason: &str,
        now: u64,
        fallback_peers: Option<(&str, &str, &str, &str)>,
    ) -> Result<(), StoreError> {
        let retention_cap = self.activity_retention_cap;
        let tx = self.begin_write()?;

        if has_terminal_activity_row(&tx, correlation_id)? {
            tx.commit()?;
            return Ok(());
        }

        let ask = find_ask_row(&tx, correlation_id)?;
        let (
            from_peer,
            from_handle,
            to_peer,
            to_handle,
            thread_id,
            thread_title,
            from_stamp,
            to_stamp,
        ) = if let Some(ask_row) = ask {
            let Some(next_status) =
                transition_activity_status(ask_row.status, ActivityStatus::Failed)
            else {
                // Ask is already terminal (replied or failed); never insert a contradictory failure row.
                tx.commit()?;
                return Ok(());
            };
            tx.execute(
                "UPDATE peer_traffic SET status = ?1
                 WHERE correlation_id = ?2 AND kind = 'ask' AND status = 'pending'",
                params![next_status.as_str(), correlation_id],
            )?;
            (
                ask_row.from_peer,
                ask_row.from_handle,
                ask_row.to_peer,
                ask_row.to_handle,
                ask_row.thread_id,
                ask_row.thread_title,
                OwnerStamp::Explicit(ask_row.from_owner_principal_id),
                OwnerStamp::Explicit(ask_row.to_owner_principal_id),
            )
        } else if let Some((fp, fh, tp, th)) = fallback_peers {
            (
                fp.to_string(),
                fh.to_string(),
                Some(tp.to_string()),
                Some(th.to_string()),
                None,
                None,
                OwnerStamp::Lookup,
                OwnerStamp::Lookup,
            )
        } else {
            (
                "unknown".to_string(),
                "unknown".to_string(),
                None,
                None,
                None,
                None,
                OwnerStamp::Explicit(None),
                OwnerStamp::Explicit(None),
            )
        };

        let failed_input = NewActivity {
            kind: ActivityKind::AskFailed,
            correlation_id: Some(correlation_id.to_string()),
            from_peer,
            from_handle,
            to_peer,
            to_handle,
            thread_id,
            thread_title,
            body: reason.to_string(),
            status: ActivityStatus::Failed,
            latency_ms: None,
            created_at: now,
        };
        insert_activity_row(&tx, &failed_input, None, from_stamp, to_stamp, retention_cap)?;
        tx.commit()?;
        Ok(())
    }

    /// Look up the `created_at` timestamp (Unix seconds) of a pending/recorded ask by `correlation_id`.
    pub fn lookup_ask_created_at(&self, correlation_id: &str) -> Result<Option<u64>, StoreError> {
        Ok(find_ask_row(&self.conn, correlation_id)?.map(|row| row.created_at))
    }

    /// Return true when `correlation_id` already reached a terminal state (`replied` or `failed`)
    /// in `peer_traffic`, even if its in-memory liveness record was evicted.
    pub fn is_ask_terminal(&self, correlation_id: &str) -> Result<bool, StoreError> {
        if has_terminal_activity_row(&self.conn, correlation_id)? {
            return Ok(true);
        }
        Ok(find_ask_row(&self.conn, correlation_id)?
            .is_some_and(|row| row.status != ActivityStatus::Pending))
    }

    /// Look up the asker of a recorded ask and the peer that it was sent to.
    pub fn lookup_ask_peers(
        &self,
        correlation_id: &str,
    ) -> Result<Option<AskPeers>, StoreError> {
        Ok(find_ask_row(&self.conn, correlation_id)?.map(|row| AskPeers {
            asker: row.from_peer,
            target: row.to_peer,
            from_owner_principal_id: row.from_owner_principal_id,
            to_owner_principal_id: row.to_owner_principal_id,
        }))
    }

    /// List all recorded `(correlation_id -> (asker, target))` ask pairs in the bounded activity log.
    pub fn list_ask_peers(&self) -> Result<std::collections::HashMap<String, (String, String)>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT correlation_id, from_peer, to_peer
             FROM peer_traffic
             WHERE kind = 'ask' AND correlation_id IS NOT NULL AND to_peer IS NOT NULL
             ORDER BY rowid ASC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let mut out = std::collections::HashMap::with_capacity(rows.len());
        for (cid, asker, target) in rows {
            out.entry(cid).or_insert((asker, target));
        }
        Ok(out)
    }

    /// List all recorded `(correlation_id -> AskPeers)` ask records including immutable owner principals.
    pub fn list_ask_peers_with_owners(
        &self,
    ) -> Result<std::collections::HashMap<String, AskPeers>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT correlation_id, from_peer, to_peer, from_owner_principal_id, to_owner_principal_id
             FROM peer_traffic
             WHERE kind = 'ask' AND correlation_id IS NOT NULL
             ORDER BY rowid ASC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    AskPeers {
                        asker: r.get(1)?,
                        target: r.get(2)?,
                        from_owner_principal_id: normalize_stored_owner(r.get(3)?),
                        to_owner_principal_id: normalize_stored_owner(r.get(4)?),
                    },
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let mut out = std::collections::HashMap::with_capacity(rows.len());
        for (cid, peers) in rows {
            out.entry(cid).or_insert(peers);
        }
        Ok(out)
    }

    /// Return all active thread leases (`owner`, `ActiveLeaseSummary`) for non-trashed working threads.
    pub fn list_active_thread_leases(&self) -> Result<Vec<(String, ActiveLeaseSummary)>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, title, state_json
             FROM threads
             WHERE trashed_at IS NULL AND phase = 'working'
             ORDER BY updated_at DESC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;

        let mut leases = Vec::new();
        for (thread_id, title, raw_state) in rows {
            if let Ok(record) = serde_json::from_str::<ThreadRecord>(&raw_state)
                && let ThreadState::Working { owner, lease_until } = record.state
            {
                leases.push((
                    owner,
                    ActiveLeaseSummary {
                        thread_id,
                        title,
                        lease_until,
                    },
                ));
            }
        }
        Ok(leases)
    }

    /// Query activity items, grouped peer-pair conversations, and the directed traffic graph.
    pub fn query_activity(&self, filter: ActivityFilter) -> Result<ActivityFeed, StoreError> {
        self.query_activity_scoped(filter, false)
    }

    /// Query activity feed, optionally excluding private peer traffic (`send`, `ask`, `reply`, `ask_failed`) at SQL level.
    pub fn query_activity_scoped(
        &self,
        filter: ActivityFilter,
        exclude_private_peer_traffic: bool,
    ) -> Result<ActivityFeed, StoreError> {
        let visibility = if exclude_private_peer_traffic {
            ActivityVisibility::ExcludePrivate
        } else {
            ActivityVisibility::All
        };
        self.query_activity_with_visibility(filter, visibility)
    }

    /// Query activity feed with SQL-enforced [`ActivityVisibility`] isolation using immutable
    /// recorded owner principal columns (`from_owner_principal_id` / `to_owner_principal_id`).
    pub fn query_activity_with_visibility(
        &self,
        filter: ActivityFilter,
        visibility: ActivityVisibility<'_>,
    ) -> Result<ActivityFeed, StoreError> {
        let limit = filter
            .limit
            .unwrap_or(DEFAULT_ACTIVITY_LIMIT)
            .clamp(1, MAX_ACTIVITY_LIMIT);
        let offset = filter.offset.unwrap_or(0);

        let mut base_conditions: Vec<String> = Vec::new();
        let mut bind_values: Vec<SqlValue> = Vec::new();

        if let Some(peer_raw) = filter.peer.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let p1 = bind_values.len() + 1;
            bind_values.push(SqlValue::Text(peer_raw.to_string()));
            base_conditions.push(format!(
                "(from_peer = ?{p1} OR to_peer = ?{p1} OR from_handle = ?{p1} OR to_handle = ?{p1})"
            ));
        }

        if let Some(pair_raw) = filter.pair.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let (pair_a, pair_b) = parse_pair_filter(pair_raw)?;
            let pa = bind_values.len() + 1;
            bind_values.push(SqlValue::Text(pair_a));
            let pb = bind_values.len() + 1;
            bind_values.push(SqlValue::Text(pair_b));
            base_conditions.push(format!(
                "((from_peer = ?{pa} AND to_peer = ?{pb}) OR (from_peer = ?{pb} AND to_peer = ?{pa}))"
            ));
        }

        if let Some(kind) = filter.kind {
            let pk = bind_values.len() + 1;
            bind_values.push(SqlValue::Text(kind.as_str().to_string()));
            base_conditions.push(format!("kind = ?{pk}"));
        }

        if let Some(since) = filter.since {
            let Ok(since_i64) = i64::try_from(since) else {
                // No stored SQLite INTEGER timestamp can satisfy `created_at >= since`.
                return Ok(ActivityFeed {
                    items: Vec::new(),
                    conversations: Vec::new(),
                    graph: ActivityGraph {
                        nodes: Vec::new(),
                        edges: Vec::new(),
                    },
                    has_more: false,
                    next_offset: None,
                });
            };
            let ps = bind_values.len() + 1;
            bind_values.push(SqlValue::Integer(since_i64));
            base_conditions.push(format!("created_at >= ?{ps}"));
        }

        let mut item_conditions = base_conditions.clone();
        let mut pair_conditions = base_conditions;
        pair_conditions.push("to_peer IS NOT NULL".to_string());
        let mut to_node_conditions = item_conditions.clone();
        to_node_conditions.push("to_peer IS NOT NULL".to_string());

        match visibility {
            ActivityVisibility::All => {}
            ActivityVisibility::ExcludePrivate => {
                let cond = "kind NOT IN ('send', 'ask', 'reply', 'ask_failed')".to_string();
                item_conditions.push(cond.clone());
                pair_conditions.push(cond.clone());
                to_node_conditions.push(cond);
            }
            ActivityVisibility::Agent { principal_id } => {
                let p = principal_id.trim();
                let row_owned_sql = if p.is_empty() {
                    "0".to_string()
                } else {
                    let pp = bind_values.len() + 1;
                    bind_values.push(SqlValue::Text(p.to_string()));
                    // Legacy NULL-owner fallback applies ONLY to pre-migration rows where BOTH
                    // owner columns are NULL. Newly inserted rows always stamp either an explicit
                    // owner principal or the empty non-NULL sentinel, preventing cross-tenant
                    // short-name disclosure across machines.
                    let legacy_peer_match = |peer_col: &str| {
                        if p.contains('@') {
                            format!("({peer_col} IS NOT NULL AND TRIM({peer_col}) = ?{pp})")
                        } else {
                            format!(
                                "({peer_col} IS NOT NULL AND (TRIM({peer_col}) = ?{pp} OR (instr(TRIM({peer_col}), '@') > 0 AND substr(TRIM({peer_col}), 1, instr(TRIM({peer_col}), '@') - 1) = ?{pp})))"
                            )
                        }
                    };
                    format!(
                        "(from_owner_principal_id = ?{pp} OR to_owner_principal_id = ?{pp} OR (from_owner_principal_id IS NULL AND to_owner_principal_id IS NULL AND ({} OR {})))",
                        legacy_peer_match("from_peer"),
                        legacy_peer_match("to_peer"),
                    )
                };
                let item_vis = format!(
                    "(kind NOT IN ('send', 'ask', 'reply', 'ask_failed') OR {row_owned_sql})"
                );
                item_conditions.push(item_vis.clone());
                to_node_conditions.push(item_vis);
                pair_conditions.push(row_owned_sql);
            }
        }

        let where_sql = if item_conditions.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", item_conditions.join(" AND "))
        };
        let pair_where_sql = format!(" WHERE {}", pair_conditions.join(" AND "));
        let to_node_where_sql = format!(" WHERE {}", to_node_conditions.join(" AND "));

        // Hold one WAL read-only snapshot across all 4 queries so `items`, `conversations`,
        // `edges`, and `nodes` observe a single consistent state even under concurrent writes.
        let _read_tx = if self.conn.is_autocommit() {
            Some(rusqlite::Transaction::new_unchecked(
                &self.conn,
                rusqlite::TransactionBehavior::Deferred,
            )?)
        } else {
            None
        };

        // 1. Fetch one extra row (`limit + 1`) at `offset` to determine `has_more` and `next_offset`.
        let (items, has_more, next_offset) = if let Ok(offset_i64) = i64::try_from(offset) {
            let limit_param = bind_values.len() + 1;
            let offset_param = bind_values.len() + 2;
            let items_sql = format!(
                "SELECT id, kind, correlation_id, from_peer, from_handle, to_peer, to_handle,
                        thread_id, thread_title, body, status, latency_ms, created_at,
                        from_owner_principal_id, to_owner_principal_id
                 FROM peer_traffic{where_sql}
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT ?{limit_param} OFFSET ?{offset_param}"
            );
            let mut items_binds = bind_values.clone();
            items_binds.push(SqlValue::Integer((limit + 1) as i64));
            items_binds.push(SqlValue::Integer(offset_i64));
            let mut items: Vec<ActivityItem> = {
                let mut stmt = self.conn.prepare(&items_sql)?;
                stmt.query_map(params_from_iter(items_binds), map_activity_row)?
                    .collect::<Result<Vec<_>, _>>()?
            };
            let has_more = items.len() > limit;
            if has_more {
                items.truncate(limit);
            }
            let next_offset = if has_more {
                offset.checked_add(items.len())
            } else {
                None
            };
            (items, has_more, next_offset)
        } else {
            (Vec::new(), false, None)
        };

        // 2. Aggregate bounded peer-pair conversations in SQL and truncate `last_body` previews
        //    in SQL before hydrating across FFI.
        let body_chars_param = bind_values.len() + 1;
        let conv_limit_param = bind_values.len() + 2;
        let conv_sql = format!(
            "WITH filtered AS (
                 SELECT rowid AS rid, kind, from_handle, to_handle, status, created_at,
                        TRIM(from_peer) AS fp, TRIM(to_peer) AS tp
                 FROM peer_traffic{pair_where_sql}
             ),
             tagged AS (
                 SELECT rid, kind, status, created_at,
                        CASE WHEN fp <= tp THEN fp ELSE tp END AS peer_a,
                        CASE WHEN fp <= tp THEN tp ELSE fp END AS peer_b,
                        CASE WHEN fp <= tp THEN from_handle ELSE COALESCE(to_handle, '') END AS obs_ha,
                        CASE WHEN fp <= tp THEN COALESCE(to_handle, '') ELSE from_handle END AS obs_hb,
                        printf('%020d%020d', MAX(created_at, 0), rid) AS ord_key
                 FROM filtered
             ),
             agg AS (
                 SELECT peer_a, peer_b,
                        COUNT(*) AS message_count,
                        SUM(CASE WHEN kind = 'ask' AND status = 'pending' THEN 1 ELSE 0 END) AS pending_asks,
                        MAX(created_at) AS last_at,
                        MAX(ord_key) AS max_ord,
                        MAX(CASE WHEN obs_ha != '' THEN ord_key || char(0) || obs_ha END) AS best_ha,
                        MAX(CASE WHEN obs_hb != '' THEN ord_key || char(0) || obs_hb END) AS best_hb
                 FROM tagged
                 GROUP BY peer_a, peer_b
             )
             SELECT a.peer_a, a.peer_b, a.best_ha, a.best_hb, a.message_count, a.pending_asks,
                    substr(p.body, 1, ?{body_chars_param}), p.kind, a.last_at
             FROM agg a
             JOIN peer_traffic p ON p.rowid = CAST(substr(a.max_ord, 21, 20) AS INTEGER)
             ORDER BY a.last_at DESC, (a.peer_a || '|' || a.peer_b) ASC
             LIMIT ?{conv_limit_param}"
        );
        let mut conv_binds = bind_values.clone();
        conv_binds.push(SqlValue::Integer(MAX_CONVERSATION_BODY_BYTES as i64));
        conv_binds.push(SqlValue::Integer(MAX_ACTIVITY_CONVERSATIONS as i64));
        let conversations: Vec<ConversationSummary> = {
            let mut stmt = self.conn.prepare(&conv_sql)?;
            stmt.query_map(params_from_iter(conv_binds), |r| {
                let peer_a: String = r.get(0)?;
                let peer_b: String = r.get(1)?;
                let handle_a = extract_tagged_handle(r.get(2)?);
                let handle_b = extract_tagged_handle(r.get(3)?);
                let raw_body: String = r.get(6)?;
                let kind_raw: String = r.get(7)?;
                let last_kind = ActivityKind::from_str(&kind_raw).map_err(|_| {
                    rusqlite::Error::FromSqlConversionFailure(
                        7,
                        rusqlite::types::Type::Text,
                        Box::new(std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            format!("unknown activity kind `{kind_raw}`"),
                        )),
                    )
                })?;
                Ok(ConversationSummary {
                    pair_key: format!("{peer_a}|{peer_b}"),
                    peer_a,
                    handle_a,
                    peer_b,
                    handle_b,
                    message_count: r.get::<_, i64>(4)?.max(0) as u64,
                    pending_asks: r.get::<_, i64>(5)?.max(0) as u64,
                    last_body: truncate_utf8_bytes(&raw_body, MAX_CONVERSATION_BODY_BYTES),
                    last_kind,
                    last_at: r.get::<_, i64>(8)?.max(0) as u64,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?
        };

        // 3. Aggregate bounded directed graph edges and nodes in SQL without touching bodies.
        let edge_limit_param = bind_values.len() + 1;
        let edges_sql = format!(
            "SELECT TRIM(from_peer) AS fp, TRIM(to_peer) AS tp, COUNT(*) AS cnt, MAX(created_at) AS last_at
             FROM peer_traffic{pair_where_sql}
             GROUP BY fp, tp
             ORDER BY last_at DESC, fp ASC, tp ASC
             LIMIT ?{edge_limit_param}"
        );
        let mut edge_binds = bind_values.clone();
        edge_binds.push(SqlValue::Integer(MAX_ACTIVITY_GRAPH_EDGES as i64));
        let edges: Vec<ActivityGraphEdge> = {
            let mut stmt = self.conn.prepare(&edges_sql)?;
            stmt.query_map(params_from_iter(edge_binds), |r| {
                Ok(ActivityGraphEdge {
                    from: r.get(0)?,
                    to: r.get(1)?,
                    count: r.get::<_, i64>(2)?.max(0) as u64,
                    last_at: r.get::<_, i64>(3)?.max(0) as u64,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?
        };

        let node_limit_param = bind_values.len() + 1;
        let nodes_sql = format!(
            "SELECT peer,
                    SUM(sent_cnt) AS message_count,
                    MAX(created_at) AS last_seen_at,
                    MAX(CASE WHEN handle != '' THEN printf('%020d%020d%d', MAX(created_at, 0), rid, prio) || char(0) || handle END) AS best_handle
             FROM (
                 SELECT TRIM(from_peer) AS peer, from_handle AS handle, 1 AS sent_cnt, created_at, rowid AS rid, 1 AS prio
                 FROM peer_traffic{where_sql}
                 UNION ALL
                 SELECT TRIM(to_peer) AS peer, COALESCE(to_handle, '') AS handle, 0 AS sent_cnt, created_at, rowid AS rid, 0 AS prio
                 FROM peer_traffic{to_node_where_sql}
             )
             GROUP BY peer
             ORDER BY last_seen_at DESC, peer ASC
             LIMIT ?{node_limit_param}"
        );
        let mut node_binds = bind_values;
        node_binds.push(SqlValue::Integer(MAX_ACTIVITY_GRAPH_NODES as i64));
        let mut nodes: Vec<ActivityGraphNode> = {
            let mut stmt = self.conn.prepare(&nodes_sql)?;
            stmt.query_map(params_from_iter(node_binds), |r| {
                Ok(ActivityGraphNode {
                    id: r.get(0)?,
                    handle: extract_tagged_handle(r.get(3)?),
                    status: "offline".to_string(),
                    cwd: None,
                    model: None,
                    harness: None,
                    message_count: r.get::<_, i64>(1)?.max(0) as u64,
                    active_leases: Vec::new(),
                    last_seen_at: Some(r.get::<_, i64>(2)?.max(0) as u64),
                    last_activity_at: None,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?
        };
        nodes.sort_by(|a, b| a.id.cmp(&b.id));

        Ok(ActivityFeed {
            items,
            conversations,
            graph: ActivityGraph { nodes, edges },
            has_more,
            next_offset,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use postbox_core::Config;

    #[test]
    fn activity_send_ask_reply_fail_and_filters() {
        let mut store = Store::open_in_memory(Config::default()).unwrap();

        let sent = store
            .record_activity(NewActivity {
                kind: ActivityKind::Send,
                correlation_id: Some("c-send".into()),
                from_peer: "alice@m1".into(),
                from_handle: "amber-wren".into(),
                to_peer: Some("bob@m1".into()),
                to_handle: Some("cobalt-lark".into()),
                thread_id: None,
                thread_title: None,
                body: "hello bob".into(),
                status: ActivityStatus::Sent,
                latency_ms: None,
                created_at: 100,
            })
            .unwrap();
        assert_eq!(sent.kind, ActivityKind::Send);

        store
            .record_activity(NewActivity {
                kind: ActivityKind::Ask,
                correlation_id: Some("c-ask-1".into()),
                from_peer: "bob@m1".into(),
                from_handle: "cobalt-lark".into(),
                to_peer: Some("alice@m1".into()),
                to_handle: Some("amber-wren".into()),
                thread_id: None,
                thread_title: None,
                body: "status?".into(),
                status: ActivityStatus::Pending,
                latency_ms: None,
                created_at: 101,
            })
            .unwrap();

        store
            .complete_ask_activity("c-ask-1", "alice@m1", "amber-wren", "all green", 42, 102)
            .unwrap();

        store
            .record_activity(NewActivity {
                kind: ActivityKind::Ask,
                correlation_id: Some("c-ask-2".into()),
                from_peer: "alice@m1".into(),
                from_handle: "amber-wren".into(),
                to_peer: Some("carol@m2".into()),
                to_handle: Some("pine-owl".into()),
                thread_id: None,
                thread_title: None,
                body: "still there?".into(),
                status: ActivityStatus::Pending,
                latency_ms: None,
                created_at: 103,
            })
            .unwrap();
        store
            .fail_ask_activity("c-ask-2", "peer_offline", 104)
            .unwrap();

        // Pending ask left open to test pending_asks count.
        store
            .record_activity(NewActivity {
                kind: ActivityKind::Ask,
                correlation_id: Some("c-ask-3".into()),
                from_peer: "alice@m1".into(),
                from_handle: "amber-wren".into(),
                to_peer: Some("bob@m1".into()),
                to_handle: Some("cobalt-lark".into()),
                thread_id: None,
                thread_title: None,
                body: "waiting on review".into(),
                status: ActivityStatus::Pending,
                latency_ms: None,
                created_at: 105,
            })
            .unwrap();

        let feed = store.query_activity(ActivityFilter::default()).unwrap();
        assert_eq!(feed.items.len(), 6);

        let ask1 = feed
            .items
            .iter()
            .find(|i| i.correlation_id.as_deref() == Some("c-ask-1") && i.kind == ActivityKind::Ask)
            .unwrap();
        assert_eq!(ask1.status, ActivityStatus::Replied);
        assert_eq!(ask1.latency_ms, Some(42));

        let reply1 = feed
            .items
            .iter()
            .find(|i| {
                i.correlation_id.as_deref() == Some("c-ask-1") && i.kind == ActivityKind::Reply
            })
            .unwrap();
        assert_eq!(reply1.to_peer.as_deref(), Some("bob@m1"));
        assert_eq!(reply1.latency_ms, Some(42));

        let ask2 = feed
            .items
            .iter()
            .find(|i| i.correlation_id.as_deref() == Some("c-ask-2") && i.kind == ActivityKind::Ask)
            .unwrap();
        assert_eq!(ask2.status, ActivityStatus::Failed);

        let failed2 = feed
            .items
            .iter()
            .find(|i| {
                i.correlation_id.as_deref() == Some("c-ask-2")
                    && i.kind == ActivityKind::AskFailed
            })
            .unwrap();
        assert_eq!(failed2.body, "peer_offline");

        assert_eq!(feed.conversations.len(), 2);
        assert_eq!(feed.conversations[0].pair_key, "alice@m1|bob@m1");
        assert_eq!(feed.conversations[0].message_count, 4);
        assert_eq!(feed.conversations[0].pending_asks, 1);
        assert_eq!(feed.conversations[1].pair_key, "alice@m1|carol@m2");
        assert_eq!(feed.conversations[1].message_count, 2);
        assert_eq!(feed.conversations[1].pending_asks, 0);

        // Filter by handle
        let by_handle = store
            .query_activity(ActivityFilter {
                peer: Some("pine-owl".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(by_handle.items.len(), 2);

        // Filter by reversed pair order (canonicalized)
        let by_pair = store
            .query_activity(ActivityFilter {
                pair: Some("bob@m1|alice@m1".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(by_pair.items.len(), 4);
    }

    #[test]
    fn parse_activity_retention_cap_supports_unlimited_and_positive_caps() {
        assert_eq!(parse_activity_retention_cap(None), None);
        assert_eq!(parse_activity_retention_cap(Some("")), None);
        assert_eq!(parse_activity_retention_cap(Some("0")), None);
        assert_eq!(parse_activity_retention_cap(Some("unlimited")), None);
        assert_eq!(parse_activity_retention_cap(Some("NONE")), None);
        assert_eq!(parse_activity_retention_cap(Some("not-a-number")), None);
        assert_eq!(parse_activity_retention_cap(Some("5000")), Some(5000));
        assert_eq!(parse_activity_retention_cap(Some(" 42 ")), Some(42));
    }

    #[test]
    fn activity_retention_cap_prunes_oldest_rows() {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        store.set_activity_retention_cap(Some(ACTIVITY_RETENTION_CAP));

        // Bulk-insert 5,200 rows directly so the test runs in milliseconds, then insert 1 more
        // via `record_activity` to trigger the prune threshold (> 5,200 -> 5,000).
        {
            let tx = store
                .conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .unwrap();
            let mut stmt = tx
                .prepare(
                    "INSERT INTO peer_traffic(
                        id, kind, correlation_id, from_peer, from_handle, to_peer, to_handle,
                        thread_id, thread_title, body, status, latency_ms, created_at
                     ) VALUES(?1, 'send', NULL, 'a@m', 'amber-wren', 'b@m', 'cobalt-lark',
                              NULL, NULL, ?2, 'sent', NULL, ?3)",
                )
                .unwrap();
            for i in 1..=(ACTIVITY_PRUNE_THRESHOLD as i64) {
                stmt.execute(params![format!("row-{i:05}"), format!("msg-{i}"), i])
                    .unwrap();
            }
            drop(stmt);
            tx.commit().unwrap();
        }

        let before: i64 = store
            .conn
            .query_row("SELECT COUNT(*) FROM peer_traffic", [], |r| r.get(0))
            .unwrap();
        assert_eq!(before as usize, ACTIVITY_PRUNE_THRESHOLD);

        store
            .record_activity(NewActivity {
                kind: ActivityKind::Send,
                correlation_id: None,
                from_peer: "a@m".into(),
                from_handle: "amber-wren".into(),
                to_peer: Some("b@m".into()),
                to_handle: Some("cobalt-lark".into()),
                thread_id: None,
                thread_title: None,
                body: "newest-row".into(),
                status: ActivityStatus::Sent,
                latency_ms: None,
                created_at: (ACTIVITY_PRUNE_THRESHOLD as u64) + 1,
            })
            .unwrap();

        let after: i64 = store
            .conn
            .query_row("SELECT COUNT(*) FROM peer_traffic", [], |r| r.get(0))
            .unwrap();
        assert_eq!(after as usize, ACTIVITY_RETENTION_CAP);

        let min_ts: i64 = store
            .conn
            .query_row("SELECT MIN(created_at) FROM peer_traffic", [], |r| r.get(0))
            .unwrap();
        let max_ts: i64 = store
            .conn
            .query_row("SELECT MAX(created_at) FROM peer_traffic", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            min_ts as usize,
            ACTIVITY_PRUNE_THRESHOLD + 2 - ACTIVITY_RETENTION_CAP
        );
        assert_eq!(max_ts as usize, ACTIVITY_PRUNE_THRESHOLD + 1);
    }

    #[test]
    fn peer_ownership_and_legacy_migration_isolate_private_activity() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("legacy_activity.db");

        // 1. Create a pre-migration database with the old `peer_traffic` schema (no owner columns).
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE peer_traffic (
                    id TEXT PRIMARY KEY,
                    kind TEXT NOT NULL,
                    correlation_id TEXT,
                    from_peer TEXT NOT NULL,
                    from_handle TEXT NOT NULL,
                    to_peer TEXT,
                    to_handle TEXT,
                    thread_id TEXT,
                    thread_title TEXT,
                    body TEXT NOT NULL,
                    status TEXT NOT NULL,
                    latency_ms INTEGER,
                    created_at INTEGER NOT NULL
                );
                INSERT INTO peer_traffic VALUES(
                    'leg-1', 'send', 'leg-c', 'legacy-a@h', 'legacy-a', 'legacy-b@h', 'legacy-b',
                    NULL, NULL, 'LEGACY-BODY', 'sent', NULL, 50
                );",
            )
            .unwrap();
        }

        // 2. Opening Store applies additive migration idempotently without losing legacy rows.
        let mut store = Store::open(&db_path, Config::default()).unwrap();
        assert_eq!(
            store
                .claim_peer_ownership("victim@host", "agent-a", false, 100)
                .unwrap(),
            ClaimPeerOutcome::Claimed
        );
        assert_eq!(
            store
                .claim_peer_ownership("victim@host", "agent-a", false, 101)
                .unwrap(),
            ClaimPeerOutcome::AlreadyOwned
        );
        assert_eq!(
            store
                .claim_peer_ownership("victim@host", "agent-b", false, 102)
                .unwrap(),
            ClaimPeerOutcome::OwnedByOther {
                owner_principal_id: "agent-a".into()
            }
        );
        assert_eq!(
            store.lookup_peer_owner("victim@host").unwrap().as_deref(),
            Some("agent-a")
        );

        assert_eq!(
            store
                .claim_peer_ownership("bob@host", "bob", false, 100)
                .unwrap(),
            ClaimPeerOutcome::Claimed
        );

        // 3. Record private send, ask, reply, and failed ask -> owners stamped immutably.
        let sent = store
            .record_activity(NewActivity {
                kind: ActivityKind::Send,
                correlation_id: Some("c-s".into()),
                from_peer: "victim@host".into(),
                from_handle: "victim".into(),
                to_peer: Some("bob@host".into()),
                to_handle: Some("bob".into()),
                thread_id: None,
                thread_title: None,
                body: "PRIVATE-MSG".into(),
                status: ActivityStatus::Sent,
                latency_ms: None,
                created_at: 200,
            })
            .unwrap();
        assert_eq!(sent.from_owner_principal_id.as_deref(), Some("agent-a"));
        assert_eq!(sent.to_owner_principal_id.as_deref(), Some("bob"));

        store
            .record_activity(NewActivity {
                kind: ActivityKind::Ask,
                correlation_id: Some("c-a".into()),
                from_peer: "victim@host".into(),
                from_handle: "victim".into(),
                to_peer: Some("bob@host".into()),
                to_handle: Some("bob".into()),
                thread_id: None,
                thread_title: None,
                body: "PRIVATE-ASK".into(),
                status: ActivityStatus::Pending,
                latency_ms: None,
                created_at: 201,
            })
            .unwrap();
        store
            .complete_ask_activity("c-a", "bob@host", "bob", "PRIVATE-REPLY", 15, 202)
            .unwrap();

        // Human override updates peer_ownership without altering historical peer_traffic rows.
        assert_eq!(
            store
                .claim_peer_ownership("victim@host", "owner", true, 300)
                .unwrap(),
            ClaimPeerOutcome::Claimed
        );
        assert_eq!(
            store.lookup_peer_owner("victim@host").unwrap().as_deref(),
            Some("owner")
        );

        // Agent A still sees its immutable historical traffic; Agent B and prefix-matching `victim` see zero.
        let feed_a = store
            .query_activity_with_visibility(
                ActivityFilter::default(),
                ActivityVisibility::Agent {
                    principal_id: "agent-a",
                },
            )
            .unwrap();
        assert_eq!(feed_a.items.len(), 3);
        assert_eq!(feed_a.conversations.len(), 1);
        assert_eq!(feed_a.graph.edges.len(), 2);

        for foreign in ["agent-b", "victim"] {
            let feed_f = store
                .query_activity_with_visibility(
                    ActivityFilter::default(),
                    ActivityVisibility::Agent {
                        principal_id: foreign,
                    },
                )
                .unwrap();
            assert!(
                feed_f.items.is_empty(),
                "foreign `{foreign}` must not see private or legacy rows: {:?}",
                feed_f.items
            );
            assert!(feed_f.conversations.is_empty());
            assert!(feed_f.graph.edges.is_empty());
        }

        // Legacy `NULL`-owner row is visible to matching `legacy-a` and Human (`All`), never to `agent-b`.
        let feed_leg = store
            .query_activity_with_visibility(
                ActivityFilter::default(),
                ActivityVisibility::Agent {
                    principal_id: "legacy-a",
                },
            )
            .unwrap();
        assert_eq!(feed_leg.items.len(), 1);
        assert_eq!(feed_leg.items[0].body, "LEGACY-BODY");

        let feed_all = store
            .query_activity_with_visibility(ActivityFilter::default(), ActivityVisibility::All)
            .unwrap();
        assert_eq!(feed_all.items.len(), 4);
    }

    #[test]
    fn pb_aud_11_query_activity_executes_all_four_selects_in_one_read_transaction() {
        use rusqlite::trace::{TraceEvent, TraceEventCodes};

        let mut store = Store::open_in_memory(Config::default()).unwrap();
        store
            .record_activity(NewActivity {
                kind: ActivityKind::Send,
                correlation_id: None,
                from_peer: "a@h".into(),
                from_handle: "a".into(),
                to_peer: Some("b@h".into()),
                to_handle: Some("b".into()),
                thread_id: None,
                thread_title: None,
                body: "hello".into(),
                status: ActivityStatus::Sent,
                latency_ms: None,
                created_at: 100,
            })
            .unwrap();

        thread_local! {
            static ACTIVITY_SQL: std::cell::RefCell<Vec<String>> =
                const { std::cell::RefCell::new(Vec::new()) };
        }
        fn record_activity_sql(ev: TraceEvent<'_>) {
            if let TraceEvent::Stmt(_, sql) = ev {
                ACTIVITY_SQL.with_borrow_mut(|log| {
                    log.push(sql.trim().trim_end_matches(';').to_ascii_uppercase())
                });
            }
        }
        ACTIVITY_SQL.with_borrow_mut(Vec::clear);
        store.conn.trace_v2(
            TraceEventCodes::SQLITE_TRACE_STMT,
            Some(record_activity_sql),
        );
        let feed = store.query_activity(ActivityFilter::default()).unwrap();
        store.conn.trace_v2(TraceEventCodes::empty(), None);
        assert_eq!(feed.items.len(), 1);
        assert!(store.is_autocommit());

        let sql = ACTIVITY_SQL.take();
        let begin_pos = sql
            .iter()
            .position(|s| s.starts_with("BEGIN"))
            .expect("PB-AUD-11: query_activity must open a read snapshot transaction");
        let end_pos = sql
            .iter()
            .rposition(|s| s == "ROLLBACK" || s == "COMMIT")
            .expect("PB-AUD-11: query_activity must close its read snapshot transaction");
        let selects_inside = sql[begin_pos..end_pos]
            .iter()
            .filter(|s| s.starts_with("SELECT") || s.starts_with("WITH"))
            .count();
        assert_eq!(
            selects_inside, 4,
            "PB-AUD-11: all 4 activity SELECT queries must run inside one snapshot tx: {sql:?}"
        );
    }

    #[test]
    fn pb_aud_03_partial_null_and_qualified_legacy_fallback_stay_isolated() {
        let store = Store::open_in_memory(Config::default()).unwrap();

        // 1. Pre-fix row with non-NULL from_owner and NULL to_owner must NOT leak to unrelated `worker`.
        store
            .conn
            .execute(
                "INSERT INTO peer_traffic(
                    id, kind, correlation_id, from_peer, from_handle, to_peer, to_handle,
                    thread_id, thread_title, body, status, latency_ms, created_at,
                    from_owner_principal_id, to_owner_principal_id
                 ) VALUES('partial-null-1', 'send', NULL, 'alice@hub1', 'alice', 'worker@hub2', 'worker',
                          NULL, NULL, 'PARTIAL-NULL-SECRET', 'sent', NULL, 100, 'agent-a', NULL)",
                [],
            )
            .unwrap();

        let leaked = store
            .query_activity_with_visibility(
                ActivityFilter::default(),
                ActivityVisibility::Agent {
                    principal_id: "worker",
                },
            )
            .unwrap();
        assert!(
            leaked.items.is_empty(),
            "PB-AUD-03: partial NULL-owner row must not leak via short-name fallback: {:?}",
            leaked.items
        );

        // 2. Pre-migration both-NULL row with unqualified `to_peer = 'victim'` must NOT leak
        //    to qualified caller `victim@other`.
        store
            .conn
            .execute(
                "INSERT INTO peer_traffic(
                    id, kind, correlation_id, from_peer, from_handle, to_peer, to_handle,
                    thread_id, thread_title, body, status, latency_ms, created_at,
                    from_owner_principal_id, to_owner_principal_id
                 ) VALUES('legacy-short-1', 'send', NULL, 'sender@hub1', 'sender', 'victim', 'victim',
                          NULL, NULL, 'LEGACY-SHORT-SECRET', 'sent', NULL, 101, NULL, NULL)",
                [],
            )
            .unwrap();

        let leaked_q = store
            .query_activity_with_visibility(
                ActivityFilter::default(),
                ActivityVisibility::Agent {
                    principal_id: "victim@other",
                },
            )
            .unwrap();
        assert!(
            leaked_q.items.is_empty(),
            "PB-AUD-03: qualified principal must not match unqualified NULL-owner row: {:?}",
            leaked_q.items
        );
    }

    #[test]
    fn release_and_transfer_peer_ownership_deduplicate_and_preserve_traffic_owners() {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        // Seed a legacy spaced row and a recorded traffic row for agent-1.
        store
            .conn
            .execute(
                "INSERT INTO peer_ownership(address, owner_principal_id, claimed_at)
                 VALUES('dev @ host-a', 'agent-1', 10)",
                [],
            )
            .unwrap();
        store
            .record_activity(NewActivity {
                kind: ActivityKind::Send,
                correlation_id: Some("c1".into()),
                from_peer: "dev@host-a".into(),
                from_handle: "dev".into(),
                to_peer: Some("other@host-a".into()),
                to_handle: Some("other".into()),
                thread_id: None,
                thread_title: None,
                body: "agent-1 private".into(),
                status: ActivityStatus::Sent,
                latency_ms: None,
                created_at: 11,
            })
            .unwrap();

        // Transfer deduplicates spaced address and updates owner atomically.
        let xfer = store
            .transfer_peer_ownership("dev@host-a", "agent-2", 20)
            .unwrap();
        assert_eq!(
            xfer,
            TransferPeerOutcome::Transferred {
                address: "dev@host-a".into(),
                previous_owner: Some("agent-1".into()),
                new_owner: "agent-2".into(),
            }
        );
        assert_eq!(
            store.lookup_peer_owner("dev@host-a").unwrap().as_deref(),
            Some("agent-2")
        );

        // Historical traffic remains stamped to agent-1, invisible to agent-2.
        let feed_a2 = store
            .query_activity_with_visibility(
                ActivityFilter::default(),
                ActivityVisibility::Agent {
                    principal_id: "agent-2",
                },
            )
            .unwrap();
        assert!(feed_a2.items.is_empty());

        // Release removes ownership and returns NotOwned on retry.
        let rel = store.release_peer_ownership("dev @ host-a").unwrap();
        assert_eq!(
            rel,
            ReleasePeerOutcome::Released {
                address: "dev@host-a".into(),
                previous_owner: "agent-2".into(),
            }
        );
        assert_eq!(store.lookup_peer_owner("dev@host-a").unwrap(), None);
        assert_eq!(
            store.release_peer_ownership("dev@host-a").unwrap(),
            ReleasePeerOutcome::NotOwned {
                address: "dev@host-a".into(),
            }
        );

        // Empty inputs rejected.
        assert!(matches!(
            store.release_peer_ownership("  "),
            Err(StoreError::InvalidInput(_))
        ));
        assert!(matches!(
            store.transfer_peer_ownership("dev@host-a", "  ", 30),
            Err(StoreError::InvalidInput(_))
        ));
    }
}
