//! Durable agent-to-agent activity store (`peer_traffic`) with bounded retention,
//! canonical peer-pair conversation grouping, and traffic graph aggregation.

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::str::FromStr;

use postbox_core::{ThreadRecord, ThreadState};
use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{Store, StoreError};

/// Maximum number of retained rows in `peer_traffic` after pruning.
pub const ACTIVITY_RETENTION_CAP: usize = 5_000;
/// Row count threshold that triggers pruning down to [`ACTIVITY_RETENTION_CAP`].
pub const ACTIVITY_PRUNE_THRESHOLD: usize = 5_200;
/// Default number of activity items returned by [`Store::query_activity`].
pub const DEFAULT_ACTIVITY_LIMIT: usize = 100;
/// Maximum number of activity items returned by [`Store::query_activity`].
pub const MAX_ACTIVITY_LIMIT: usize = 500;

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
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_peer_traffic_created ON peer_traffic(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_peer_traffic_corr ON peer_traffic(correlation_id);
"#;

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
}

/// Query filter for [`Store::query_activity`].
#[derive(Debug, Clone, Default)]
pub struct ActivityFilter {
    pub peer: Option<String>,
    pub pair: Option<String>,
    pub kind: Option<ActivityKind>,
    pub since: Option<u64>,
    pub limit: Option<usize>,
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
}

pub fn init_activity_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(ACTIVITY_SCHEMA)?;
    Ok(())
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

fn prune_if_needed(conn: &Connection) -> Result<usize, StoreError> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM peer_traffic", [], |r| r.get(0))?;
    if count > ACTIVITY_PRUNE_THRESHOLD as i64 {
        let deleted = conn.execute(
            "DELETE FROM peer_traffic
             WHERE rowid NOT IN (
                 SELECT rowid FROM peer_traffic
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT ?1
             )",
            params![ACTIVITY_RETENTION_CAP as i64],
        )?;
        return Ok(deleted);
    }
    Ok(0)
}

fn insert_activity_row(conn: &Connection, input: &NewActivity) -> Result<ActivityItem, StoreError> {
    let id = Uuid::now_v7().to_string();
    conn.execute(
        "INSERT INTO peer_traffic(
            id, kind, correlation_id, from_peer, from_handle, to_peer, to_handle,
            thread_id, thread_title, body, status, latency_ms, created_at
         ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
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
            input.latency_ms.map(|v| v as i64),
            input.created_at as i64,
        ],
    )?;
    prune_if_needed(conn)?;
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
        latency_ms: input.latency_ms,
        created_at: input.created_at,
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
    })
}

/// The two ends of a recorded ask.
#[derive(Debug)]
pub struct AskPeers {
    pub asker: String,
    pub target: Option<String>,
    /// False after the reply or a failure.
    pub is_open: bool,
}

#[derive(Debug)]
struct StoredAskRow {
    id: String,
    from_peer: String,
    from_handle: String,
    to_peer: Option<String>,
    to_handle: Option<String>,
    thread_id: Option<String>,
    thread_title: Option<String>,
    status: ActivityStatus,
    created_at: u64,
}

fn find_ask_row(conn: &Connection, correlation_id: &str) -> Result<Option<StoredAskRow>, StoreError> {
    let row = conn
        .query_row(
            "SELECT id, from_peer, from_handle, to_peer, to_handle, thread_id, thread_title, status, created_at
             FROM peer_traffic
             WHERE correlation_id = ?1 AND kind = 'ask'
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1",
            params![correlation_id],
            |r| {
                let status_raw: String = r.get(7)?;
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    status_raw,
                    r.get::<_, i64>(8)?.max(0) as u64,
                ))
            },
        )
        .optional()?;
    match row {
        Some((
            id,
            from_peer,
            from_handle,
            to_peer,
            to_handle,
            thread_id,
            thread_title,
            status_raw,
            created_at,
        )) => Ok(Some(StoredAskRow {
            id,
            from_peer,
            from_handle,
            to_peer,
            to_handle,
            thread_id,
            thread_title,
            status: ActivityStatus::from_str(&status_raw)?,
            created_at,
        })),
        None => Ok(None),
    }
}

fn build_conversations(items: &[ActivityItem]) -> Vec<ConversationSummary> {
    // `items` are ordered newest-first (`created_at DESC, rowid DESC`), so the first
    // observation of a pair carries its most recent body, kind, and timestamp.
    let mut by_pair: HashMap<String, ConversationSummary> = HashMap::new();
    for item in items {
        let Some(ref to_peer) = item.to_peer else {
            continue;
        };
        let (pair_key, peer_a, peer_b) = canonical_pair(&item.from_peer, to_peer);
        let to_handle = item.to_handle.as_deref().unwrap_or("");
        let (obs_handle_a, obs_handle_b) = if item.from_peer == peer_a {
            (item.from_handle.as_str(), to_handle)
        } else {
            (to_handle, item.from_handle.as_str())
        };
        let is_pending_ask =
            item.kind == ActivityKind::Ask && item.status == ActivityStatus::Pending;

        let entry = by_pair
            .entry(pair_key.clone())
            .or_insert_with(|| ConversationSummary {
                pair_key,
                peer_a: peer_a.clone(),
                handle_a: obs_handle_a.to_string(),
                peer_b: peer_b.clone(),
                handle_b: obs_handle_b.to_string(),
                message_count: 0,
                pending_asks: 0,
                last_body: item.body.clone(),
                last_kind: item.kind,
                last_at: item.created_at,
            });
        entry.message_count = entry.message_count.saturating_add(1);
        if is_pending_ask {
            entry.pending_asks = entry.pending_asks.saturating_add(1);
        }
        if entry.handle_a.is_empty() && !obs_handle_a.is_empty() {
            entry.handle_a = obs_handle_a.to_string();
        }
        if entry.handle_b.is_empty() && !obs_handle_b.is_empty() {
            entry.handle_b = obs_handle_b.to_string();
        }
    }

    let mut out: Vec<ConversationSummary> = by_pair.into_values().collect();
    out.sort_by(|a, b| {
        b.last_at
            .cmp(&a.last_at)
            .then_with(|| a.pair_key.cmp(&b.pair_key))
    });
    out
}

fn build_graph(items: &[ActivityItem]) -> ActivityGraph {
    let mut nodes: BTreeMap<String, ActivityGraphNode> = BTreeMap::new();
    let mut edges: BTreeMap<(String, String), ActivityGraphEdge> = BTreeMap::new();

    for item in items {
        let from_node = nodes
            .entry(item.from_peer.clone())
            .or_insert_with(|| ActivityGraphNode {
                id: item.from_peer.clone(),
                handle: item.from_handle.clone(),
                status: "offline".to_string(),
                cwd: None,
                model: None,
                harness: None,
                message_count: 0,
                active_leases: Vec::new(),
                last_seen_at: Some(item.created_at),
                last_activity_at: None,
            });
        from_node.message_count = from_node.message_count.saturating_add(1);
        if from_node.handle.is_empty() && !item.from_handle.is_empty() {
            from_node.handle = item.from_handle.clone();
        }
        from_node.last_seen_at = Some(
            from_node
                .last_seen_at
                .unwrap_or(0)
                .max(item.created_at),
        );

        if let Some(ref to_peer) = item.to_peer {
            let to_handle = item.to_handle.clone().unwrap_or_default();
            let to_node = nodes
                .entry(to_peer.clone())
                .or_insert_with(|| ActivityGraphNode {
                    id: to_peer.clone(),
                    handle: to_handle.clone(),
                    status: "offline".to_string(),
                    cwd: None,
                    model: None,
                    harness: None,
                    message_count: 0,
                    active_leases: Vec::new(),
                    last_seen_at: Some(item.created_at),
                    last_activity_at: None,
                });
            if to_node.handle.is_empty() && !to_handle.is_empty() {
                to_node.handle = to_handle;
            }
            to_node.last_seen_at = Some(
                to_node
                    .last_seen_at
                    .unwrap_or(0)
                    .max(item.created_at),
            );

            let edge = edges
                .entry((item.from_peer.clone(), to_peer.clone()))
                .or_insert_with(|| ActivityGraphEdge {
                    from: item.from_peer.clone(),
                    to: to_peer.clone(),
                    count: 0,
                    last_at: item.created_at,
                });
            edge.count = edge.count.saturating_add(1);
            edge.last_at = edge.last_at.max(item.created_at);
        }
    }

    let mut edge_list: Vec<ActivityGraphEdge> = edges.into_values().collect();
    edge_list.sort_by(|a, b| {
        b.last_at
            .cmp(&a.last_at)
            .then_with(|| a.from.cmp(&b.from))
            .then_with(|| a.to.cmp(&b.to))
    });

    ActivityGraph {
        nodes: nodes.into_values().collect(),
        edges: edge_list,
    }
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
    pub(crate) fn insert(self, conn: &Connection, at: u64) -> Result<(), StoreError> {
        match self {
            Self::Message(activity) => {
                insert_activity_row(conn, activity)?;
                Ok(())
            }
            Self::Reply {
                correlation_id,
                peer,
                handle,
                body,
                latency_ms,
            } => insert_reply(conn, correlation_id, peer, handle, body, latency_ms, at),
        }
    }
}

fn insert_reply(
    conn: &Connection,
    correlation_id: &str,
    reply_from_peer: &str,
    reply_from_handle: &str,
    reply_body: &str,
    latency_ms: Option<u64>,
    now: u64,
) -> Result<(), StoreError> {
    let ask = find_ask_row(conn, correlation_id)?;
    let latency_ms = latency_ms.unwrap_or_else(|| {
        ask.as_ref().map_or(0, |row| {
            now.saturating_sub(row.created_at).saturating_mul(1000)
        })
    });
    let (to_peer, to_handle, thread_id, thread_title) = if let Some(ask_row) = ask {
        if let Some(next_status) =
            transition_activity_status(ask_row.status, ActivityStatus::Replied)
        {
            conn.execute(
                "UPDATE peer_traffic SET status = ?1, latency_ms = ?2 WHERE id = ?3",
                params![next_status.as_str(), latency_ms as i64, ask_row.id],
            )?;
        }
        (
            Some(ask_row.from_peer),
            Some(ask_row.from_handle),
            ask_row.thread_id,
            ask_row.thread_title,
        )
    } else {
        (None, None, None, None)
    };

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
    insert_activity_row(conn, &reply_input)?;
    Ok(())
}

impl Store {
    /// Forwarded traffic has an activity record but no local journal entry.
    pub fn record_peer_activity(
        &mut self,
        sender: &str,
        activity: PeerActivity<'_>,
        at: u64,
    ) -> Result<(), StoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        activity.insert(&tx, at)?;
        crate::forum::record_activity_on_conn(&tx, sender, at)?;
        tx.commit()?;
        Ok(())
    }

    /// Persist one activity item and enforce the bounded retention cap.
    pub fn record_activity(&mut self, input: NewActivity) -> Result<ActivityItem, StoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let item = insert_activity_row(&tx, &input)?;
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
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        insert_reply(
            &tx,
            correlation_id,
            reply_from_peer,
            reply_from_handle,
            reply_body,
            Some(latency_ms),
            now,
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
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;

        let already_recorded: i64 = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM peer_traffic WHERE correlation_id = ?1 AND kind = 'ask_failed')",
            params![correlation_id],
            |r| r.get(0),
        )?;
        if already_recorded != 0 {
            tx.commit()?;
            return Ok(());
        }

        let ask = find_ask_row(&tx, correlation_id)?;
        let (from_peer, from_handle, to_peer, to_handle, thread_id, thread_title) =
            if let Some(ask_row) = ask {
                if let Some(next_status) =
                    transition_activity_status(ask_row.status, ActivityStatus::Failed)
                {
                    tx.execute(
                        "UPDATE peer_traffic SET status = ?1 WHERE id = ?2",
                        params![next_status.as_str(), ask_row.id],
                    )?;
                }
                (
                    ask_row.from_peer,
                    ask_row.from_handle,
                    ask_row.to_peer,
                    ask_row.to_handle,
                    ask_row.thread_id,
                    ask_row.thread_title,
                )
            } else if let Some((fp, fh, tp, th)) = fallback_peers {
                (
                    fp.to_string(),
                    fh.to_string(),
                    Some(tp.to_string()),
                    Some(th.to_string()),
                    None,
                    None,
                )
            } else {
                (
                    "unknown".to_string(),
                    "unknown".to_string(),
                    None,
                    None,
                    None,
                    None,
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
        insert_activity_row(&tx, &failed_input)?;
        tx.commit()?;
        Ok(())
    }

    /// Look up the `created_at` timestamp (Unix seconds) of a pending/recorded ask by `correlation_id`.
    pub fn lookup_ask_created_at(&self, correlation_id: &str) -> Result<Option<u64>, StoreError> {
        Ok(find_ask_row(&self.conn, correlation_id)?.map(|row| row.created_at))
    }

    /// Look up the asker of a recorded ask and the peer that it was sent to.
    pub fn lookup_ask_peers(
        &self,
        correlation_id: &str,
    ) -> Result<Option<AskPeers>, StoreError> {
        Ok(find_ask_row(&self.conn, correlation_id)?.map(|row| AskPeers {
            asker: row.from_peer,
            target: row.to_peer,
            is_open: row.status == ActivityStatus::Pending,
        }))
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
        let limit = filter
            .limit
            .unwrap_or(DEFAULT_ACTIVITY_LIMIT)
            .clamp(1, MAX_ACTIVITY_LIMIT);

        let mut conditions: Vec<String> = Vec::new();
        let mut bind_values: Vec<SqlValue> = Vec::new();

        if let Some(peer_raw) = filter.peer.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let p1 = bind_values.len() + 1;
            bind_values.push(SqlValue::Text(peer_raw.to_string()));
            conditions.push(format!(
                "(from_peer = ?{p1} OR to_peer = ?{p1} OR from_handle = ?{p1} OR to_handle = ?{p1})"
            ));
        }

        if let Some(pair_raw) = filter.pair.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let (pair_a, pair_b) = parse_pair_filter(pair_raw)?;
            let pa = bind_values.len() + 1;
            bind_values.push(SqlValue::Text(pair_a));
            let pb = bind_values.len() + 1;
            bind_values.push(SqlValue::Text(pair_b));
            conditions.push(format!(
                "((from_peer = ?{pa} AND to_peer = ?{pb}) OR (from_peer = ?{pb} AND to_peer = ?{pa}))"
            ));
        }

        if let Some(kind) = filter.kind {
            let pk = bind_values.len() + 1;
            bind_values.push(SqlValue::Text(kind.as_str().to_string()));
            conditions.push(format!("kind = ?{pk}"));
        }

        if let Some(since) = filter.since {
            let ps = bind_values.len() + 1;
            bind_values.push(SqlValue::Integer(since as i64));
            conditions.push(format!("created_at >= ?{ps}"));
        }

        let mut sql = String::from(
            "SELECT id, kind, correlation_id, from_peer, from_handle, to_peer, to_handle,
                    thread_id, thread_title, body, status, latency_ms, created_at
             FROM peer_traffic",
        );
        if !conditions.is_empty() {
            sql.push_str(" WHERE ");
            sql.push_str(&conditions.join(" AND "));
        }
        sql.push_str(" ORDER BY created_at DESC, rowid DESC");

        let mut stmt = self.conn.prepare(&sql)?;
        let all_matching: Vec<ActivityItem> = stmt
            .query_map(params_from_iter(bind_values), map_activity_row)?
            .collect::<Result<Vec<_>, _>>()?;

        let conversations = build_conversations(&all_matching);
        let graph = build_graph(&all_matching);
        let mut items = all_matching;
        items.truncate(limit);

        Ok(ActivityFeed {
            items,
            conversations,
            graph,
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
    fn activity_retention_cap_prunes_oldest_rows() {
        let mut store = Store::open_in_memory(Config::default()).unwrap();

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
}
