//! Forum identity (immutable server-assigned agent handles), message emoji
//! reactions, read receipts, and chronological thread audit events.

use std::collections::{BTreeMap, HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{Store, StoreError, StoredMessage};

pub const FORUM_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS handles (
    principal_id TEXT PRIMARY KEY,
    handle TEXT UNIQUE NOT NULL,
    via TEXT NOT NULL CHECK (via IN ('human', 'agent')),
    created_at INTEGER NOT NULL,
    last_activity_at INTEGER,
    last_touched_at INTEGER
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
const MAX_AGENT_HANDLE_LEN: usize = 36;
/// Default page limit for [`Store::list_thread_audit`].
pub const DEFAULT_LIST_AUDIT_LIMIT: usize = 2_000;
/// Maximum page limit for [`Store::list_thread_audit_paginated`].
pub const MAX_LIST_AUDIT_LIMIT: usize = 5_000;
/// Maximum entries returned by [`Store::get_last_activity_map`].
pub const MAX_LAST_ACTIVITY_MAP_LIMIT: usize = 5_000;

const RESERVED_AGENT_NAMES: &[&str] = &[
    "owner",
    "you",
    "human",
    "admin",
    "system",
    "postbox",
    "all",
    "any",
    "everyone",
    "anonymous",
    "unknown",
];

// Exact v0.3/v0.4 random adjective-noun wordlists so legacy auto-generated handles
// can be retired cleanly without touching real human-chosen or project-derived handles.
const LEGACY_ADJECTIVES: &[&str] = &[
    "amber", "ash", "birch", "cedar", "chalk", "clay", "cobalt", "copper",
    "cypress", "dusk", "elm", "fern", "flint", "frost", "hazel", "indigo",
    "iron", "ivory", "jade", "juniper", "laurel", "lichen", "linen", "maple",
    "moss", "ochre", "olive", "opal", "pebble", "pine", "quartz", "reed",
    "river", "rowan", "rust", "sage", "sand", "shale", "silver", "slate",
    "sorrel", "spruce", "stone", "thistle", "timber", "umber", "walnut", "willow",
];

const LEGACY_NOUNS: &[&str] = &[
    "alder", "avocet", "badger", "bittern", "bunting", "cairn", "chough", "compass",
    "condor", "crane", "curlew", "dipper", "drake", "egret", "falcon", "finch",
    "gannet", "grebe", "grouse", "harrier", "heron", "ibis", "kestrel", "kinglet",
    "kite", "lapwing", "lark", "linnet", "martin", "merlin", "osprey", "otter",
    "owl", "petrel", "pipit", "plover", "puffin", "quail", "raven", "robin",
    "siskin", "snipe", "swift", "tern", "thrush", "wagtail", "warbler", "wren",
];

/// Return true if `handle` matches a legacy v0.3/v0.4 generated `<adj>-<noun>` (or `-<n>` suffix).
pub fn is_legacy_generated_handle(handle: &str) -> bool {
    let parts: Vec<&str> = handle.split('-').collect();
    let (adj, noun) = match parts.as_slice() {
        [a, n] => (*a, *n),
        [a, n, num]
            if !num.is_empty()
                && num.bytes().all(|b| b.is_ascii_digit())
                && num.parse::<u32>().ok().is_some_and(|v| v > 0) =>
        {
            (*a, *n)
        }
        _ => return false,
    };
    LEGACY_ADJECTIVES.contains(&adj) && LEGACY_NOUNS.contains(&noun)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandleRecord {
    pub principal_id: String,
    pub handle: String,
    pub via: String,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_at: Option<u64>,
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
    migrate_handles_activity_column(conn)?;
    crate::profile_photos::init_schema(conn)?;
    Ok(())
}

fn migrate_handles_activity_column(conn: &Connection) -> Result<(), StoreError> {
    let handle_cols = |c: &Connection| -> rusqlite::Result<Vec<String>> {
        c.prepare("PRAGMA table_info(handles)")?
            .query_map([], |r| r.get(1))?
            .collect()
    };
    let cols = handle_cols(conn)?;
    if cols.iter().any(|c| c == "last_activity_at") && cols.iter().any(|c| c == "last_touched_at") {
        return Ok(());
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    let cols = handle_cols(&tx)?;
    for name in ["last_activity_at", "last_touched_at"] {
        if !cols.iter().any(|c| c == name) {
            tx.execute(&format!("ALTER TABLE handles ADD COLUMN {name} INTEGER"), [])?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// Sanitize a self-reported agent display name into a clean lowercase ASCII handle.
///
/// Allows `a-z`, `0-9`, `-`, `_`, `.`; collapses spaces, slashes, and separators into `-`;
/// trims leading/trailing `-`; truncates to 36 chars; rejects empty or reserved names.
pub fn sanitize_agent_display_name(raw: &str) -> Option<String> {
    sanitize_agent_label(raw).filter(|slug| !RESERVED_AGENT_NAMES.contains(&slug.as_str()))
}

/// Slug a self-reported session name into a live label for display. Unlike a
/// handle, a label may be a reserved word: renderers then show it with the
/// handle, and a label never grants authority.
pub fn sanitize_agent_label(raw: &str) -> Option<String> {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        if ch.is_control() {
            continue;
        }
        let lower = ch.to_ascii_lowercase();
        let is_sep = lower == '-'
            || ch.is_whitespace()
            || matches!(lower, '/' | '\\' | ':' | '@' | ',' | ';' | '|');
        if lower.is_ascii_lowercase() || lower.is_ascii_digit() || matches!(lower, '_' | '.') {
            out.push(lower);
            prev_dash = false;
        } else if is_sep && !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= MAX_AGENT_HANDLE_LEN {
            break;
        }
    }
    let trimmed = out.trim_matches(['-', '_', '.']);
    if trimmed.is_empty() || !trimmed.chars().any(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    Some(trimmed.to_string())
}

fn is_workspace_token(s: &str) -> bool {
    let Some(rest) = s.strip_prefix('w') else {
        return false;
    };
    (1..=6).contains(&rest.len())
        && rest.bytes().next().is_some_and(|b| b.is_ascii_digit())
        && rest
            .bytes()
            .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase())
}

fn is_pane_token(s: &str) -> bool {
    let Some(rest) = s.strip_prefix('p') else {
        return false;
    };
    (1..=6).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_four_hex(s: &str) -> bool {
    s.len() == 4 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_short_hex(s: &str) -> bool {
    (4..=8).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn strip_trailing_session_suffix(s: &str) -> &str {
    // Pattern 1: `...-w<id>-p<hex>-<4..=8 hex>` (supports Herdr base36/hex IDs like `w1e-pc-5b68`)
    if let Some((before_hex, hex_seg)) = s.rsplit_once('-')
        && is_short_hex(hex_seg)
        && let Some((before_p, p_seg)) = before_hex.rsplit_once('-')
        && is_pane_token(p_seg)
        && let Some((before_w, w_seg)) = before_p.rsplit_once('-')
        && !before_w.is_empty()
        && is_workspace_token(w_seg)
    {
        return before_w;
    }
    // Pattern 2: `...-w<id>-p<hex>`
    if let Some((before_p, p_seg)) = s.rsplit_once('-')
        && is_pane_token(p_seg)
        && let Some((before_w, w_seg)) = before_p.rsplit_once('-')
        && !before_w.is_empty()
        && is_workspace_token(w_seg)
    {
        return before_w;
    }
    // Pattern 3: trailing 4-hex `-a1b2`
    if let Some((prefix, last)) = s.rsplit_once('-')
        && !prefix.is_empty()
        && is_four_hex(last)
    {
        return prefix;
    }
    s
}

fn strip_agent_runtime_prefix(s: &str) -> &str {
    for prefix in ["pi-", "agy-", "cc-"] {
        if let Some(rest) = s.strip_prefix(prefix)
            && let Some(clean) = sanitize_agent_display_name(rest)
            && clean.len() >= 2
            && clean.bytes().any(|b| b.is_ascii_lowercase())
        {
            return rest;
        }
    }
    s
}

fn fallback_agent_handle(principal_id: &str) -> String {
    let mut h = Sha256::new();
    h.update(b"postbox-agent-handle-v2\0");
    h.update(principal_id.as_bytes());
    let digest = h.finalize();
    format!("agent-{}", hex::encode(&digest[..3]))
}

fn derive_agent_base_slug(principal_id: &str) -> Option<String> {
    let after_token = principal_id
        .rsplit_once("::")
        .map(|(_, peer)| peer)
        .unwrap_or(principal_id);
    let before_machine = after_token
        .split_once('@')
        .map(|(name, _)| name)
        .unwrap_or(after_token);
    let lowered = before_machine.trim().to_ascii_lowercase();
    let without_suffix = strip_trailing_session_suffix(&lowered);
    let without_prefix = strip_agent_runtime_prefix(without_suffix);
    sanitize_agent_display_name(without_prefix)
        .or_else(|| sanitize_agent_display_name(without_suffix))
}

/// Derive a clean readable handle candidate from an agent `principal_id`.
///
/// Strips `{token_principal}::`, `@machine`, trailing session suffixes (`-w1-p2-a1b2`, `-a1b2`),
/// and leading runtime prefixes (`pi-`/`agy-`/`cc-`) when a meaningful project slug follows;
/// falls back to `agent-{short_sha_hex}` when nothing clean remains.
pub fn candidate_agent_handle(principal_id: &str, attempt: u32) -> String {
    let base = derive_agent_base_slug(principal_id)
        .unwrap_or_else(|| fallback_agent_handle(principal_id));
    if attempt == 0 {
        base
    } else {
        format!("{base}-{}", attempt + 1)
    }
}

pub(crate) fn sanitize_human_handle(principal_id: &str) -> String {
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

fn numbered_variant_index(handle: &str, base: &str) -> Option<u32> {
    let rest = handle.strip_prefix(base)?;
    let suffix = rest.strip_prefix('-')?;
    if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n = suffix.parse::<u32>().ok()?;
    (n > 0).then_some(n)
}

fn is_numbered_variant(handle: &str, base: &str) -> bool {
    numbered_variant_index(handle, base).is_some()
}

/// Grace period before an unreferenced handle absent from active/offline memory maps may be reclaimed.
/// Prevents concurrent `register_peer` TOCTOU races and protects stateless `/api/me` callers.
pub const HANDLE_RECLAIM_GRACE_SECS: u64 = 15;

fn extract_peer_suffix(principal_id: &str) -> &str {
    principal_id
        .rsplit_once("::")
        .map(|(_, peer)| peer)
        .unwrap_or(principal_id)
}

fn extract_peer_short_name(peer_suffix: &str) -> &str {
    peer_suffix
        .split_once('@')
        .map(|(short, _)| short)
        .unwrap_or(peer_suffix)
}

fn collect_json_strings(val: &serde_json::Value, out: &mut HashSet<String>) {
    match val {
        serde_json::Value::String(s) => {
            if !s.is_empty() {
                out.insert(s.clone());
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                collect_json_strings(item, out);
            }
        }
        serde_json::Value::Object(map) => {
            for value in map.values() {
                collect_json_strings(value, out);
            }
        }
        _ => {}
    }
}

struct ReferencedAgentSets {
    /// Identifiers matched against `principal_id`, `handle`, `peer_suffix`, and `peer_short`.
    tokens: HashSet<String>,
    /// Identifiers matched strictly against `principal_id` (so ephemeral `owner::peer@host`
    /// sessions with zero durable traffic still reclaim cleanly while bare-peer handles and
    /// owning principals recorded in `peer_ownership` stay protected).
    exact_principals: HashSet<String>,
}

impl ReferencedAgentSets {
    fn is_referenced(&self, principal_id: &str, handle: &str) -> bool {
        let peer_suffix = extract_peer_suffix(principal_id);
        let peer_short = extract_peer_short_name(peer_suffix);
        self.exact_principals.contains(principal_id)
            || self.tokens.contains(principal_id)
            || self.tokens.contains(handle)
            || self.tokens.contains(peer_suffix)
            || self.tokens.contains(peer_short)
    }
}

/// Load all durable principal/handle/peer identifiers referenced across SQLite in one linear pass
/// so batch pruning and multi-attempt reclamation run in `O(tables + candidates)` instead of
/// `O(candidates * tables)`.
fn collect_referenced_agent_tokens(conn: &Connection) -> Result<ReferencedAgentSets, StoreError> {
    let mut tokens = HashSet::new();
    let mut exact_principals = HashSet::new();
    let direct_queries = [
        "SELECT DISTINCT principal_id FROM tokens",
        "SELECT principal_id FROM profile_photos",
        "SELECT DISTINCT author FROM messages",
        "SELECT DISTINCT principal_id FROM message_reactions",
        "SELECT DISTINCT handle FROM message_reactions",
        "SELECT DISTINCT principal_id FROM thread_reads",
        "SELECT DISTINCT handle FROM thread_reads",
        "SELECT DISTINCT delivered_to FROM form_deliveries WHERE delivered_to IS NOT NULL",
        "SELECT DISTINCT picked_up_by FROM form_deliveries WHERE picked_up_by IS NOT NULL",
        "SELECT DISTINCT delivered_to_handle FROM form_deliveries WHERE delivered_to_handle IS NOT NULL",
        "SELECT DISTINCT picked_up_by_handle FROM form_deliveries WHERE picked_up_by_handle IS NOT NULL",
        "SELECT DISTINCT delivered_to FROM form_delivery_receipts WHERE delivered_to IS NOT NULL",
        "SELECT DISTINCT delivered_to_handle FROM form_delivery_receipts WHERE delivered_to_handle IS NOT NULL",
        "SELECT DISTINCT picked_up_by FROM form_delivery_receipts WHERE picked_up_by IS NOT NULL",
        "SELECT DISTINCT picked_up_by_handle FROM form_delivery_receipts WHERE picked_up_by_handle IS NOT NULL",
        "SELECT DISTINCT from_peer FROM peer_traffic WHERE from_peer IS NOT NULL",
        "SELECT DISTINCT to_peer FROM peer_traffic WHERE to_peer IS NOT NULL",
        "SELECT DISTINCT from_handle FROM peer_traffic WHERE from_handle IS NOT NULL",
        "SELECT DISTINCT to_handle FROM peer_traffic WHERE to_handle IS NOT NULL",
        "SELECT DISTINCT from_owner_principal_id FROM peer_traffic WHERE from_owner_principal_id IS NOT NULL AND from_owner_principal_id != ''",
        "SELECT DISTINCT to_owner_principal_id FROM peer_traffic WHERE to_owner_principal_id IS NOT NULL AND to_owner_principal_id != ''",
        "SELECT DISTINCT owner_principal_id FROM remote_routes",
        "SELECT DISTINCT handle FROM remote_routes",
        "SELECT DISTINCT address FROM remote_routes",
        "SELECT DISTINCT notify_peer FROM forum_notifications",
        "SELECT DISTINCT recipient_id FROM forum_notifications",
        "SELECT DISTINCT actor FROM audit",
        "SELECT DISTINCT author FROM artifacts",
        "SELECT DISTINCT session FROM artifacts WHERE session IS NOT NULL",
        "SELECT DISTINCT author FROM artifact_revisions",
        "SELECT DISTINCT author FROM artifact_comments",
        "SELECT DISTINCT principal_id FROM answers",
        "SELECT DISTINCT principal_id FROM push_subscriptions",
    ];
    for sql in direct_queries {
        let mut stmt = conn.prepare_cached(sql)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for row in rows {
            let val = row?;
            if !val.is_empty() {
                tokens.insert(val);
            }
        }
    }

    let exact_queries = [
        "SELECT DISTINCT address FROM peer_ownership",
        "SELECT DISTINCT owner_principal_id FROM peer_ownership",
        "SELECT DISTINCT principal_id FROM forum_follows",
        "SELECT DISTINCT principal_id FROM artifact_reads WHERE principal_id != ''",
    ];
    for sql in exact_queries {
        let mut stmt = conn.prepare_cached(sql)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for row in rows {
            let val = row?;
            if !val.is_empty() {
                exact_principals.insert(val);
            }
        }
    }

    let mut thread_stmt = conn.prepare_cached("SELECT state_json FROM threads")?;
    let thread_rows = thread_stmt.query_map([], |r| r.get::<_, String>(0))?;
    for row in thread_rows {
        let raw = row?;
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) {
            collect_json_strings(&parsed, &mut tokens);
        }
    }

    Ok(ReferencedAgentSets {
        tokens,
        exact_principals,
    })
}

/// Return `true` only when `principal_id` is an `agent` handle with zero durable references
/// across every table in SQLite. Human handles and issued token principals always return `false`.
pub fn is_handle_unreferenced_on_conn(
    conn: &Connection,
    principal_id: &str,
    handle: &str,
) -> Result<bool, StoreError> {
    let via: Option<String> = conn
        .query_row(
            "SELECT via FROM handles WHERE principal_id = ?1",
            params![principal_id],
            |r| r.get(0),
        )
        .optional()?;
    if via.as_deref() != Some("agent") {
        return Ok(false);
    }

    let peer_suffix = extract_peer_suffix(principal_id);
    let peer_short = extract_peer_short_name(peer_suffix);
    // Quote values so JSON string matching in `threads.state_json` never false-matches
    // unrelated identifiers that share a prefix (for example `agy` inside `agy-9c50@host-a`).
    let quoted_pid = format!("\"{principal_id}\"");
    let quoted_handle = format!("\"{handle}\"");
    let quoted_peer = format!("\"{peer_suffix}\"");
    let quoted_short = format!("\"{peer_short}\"");

    let mut stmt = conn.prepare_cached(
        "SELECT
            EXISTS(SELECT 1 FROM tokens WHERE principal_id = ?1)
         OR EXISTS(SELECT 1 FROM profile_photos WHERE principal_id = ?1)
         OR EXISTS(SELECT 1 FROM messages WHERE author = ?1 OR author = ?2)
         OR EXISTS(SELECT 1 FROM message_reactions WHERE principal_id = ?1 OR handle = ?2)
         OR EXISTS(SELECT 1 FROM thread_reads WHERE principal_id = ?1 OR handle = ?2)
         OR EXISTS(SELECT 1 FROM form_deliveries WHERE delivered_to = ?1 OR picked_up_by = ?1 OR delivered_to_handle = ?2 OR picked_up_by_handle = ?2)
         OR EXISTS(SELECT 1 FROM form_delivery_receipts WHERE delivered_to = ?1 OR picked_up_by = ?1 OR delivered_to_handle = ?2 OR picked_up_by_handle = ?2)
         OR EXISTS(SELECT 1 FROM peer_traffic WHERE from_peer = ?1 OR to_peer = ?1 OR from_peer = ?3 OR to_peer = ?3 OR from_handle = ?2 OR to_handle = ?2 OR from_owner_principal_id = ?1 OR to_owner_principal_id = ?1)
         OR EXISTS(SELECT 1 FROM remote_routes WHERE owner_principal_id = ?1 OR handle = ?2 OR address = ?1 OR address = ?3)
         OR EXISTS(SELECT 1 FROM forum_notifications WHERE recipient_id = ?1 OR notify_peer = ?1 OR notify_peer = ?3)
         OR EXISTS(SELECT 1 FROM peer_ownership WHERE owner_principal_id = ?1 OR address = ?1)
         OR EXISTS(SELECT 1 FROM forum_follows WHERE principal_id = ?1)
         OR EXISTS(SELECT 1 FROM artifact_reads WHERE principal_id = ?1)
         OR EXISTS(SELECT 1 FROM audit WHERE actor = ?1)
         OR EXISTS(SELECT 1 FROM artifacts WHERE author = ?1 OR session = ?1)
         OR EXISTS(SELECT 1 FROM artifact_revisions WHERE author = ?1)
         OR EXISTS(SELECT 1 FROM artifact_comments WHERE author = ?1)
         OR EXISTS(SELECT 1 FROM answers WHERE principal_id = ?1)
         OR EXISTS(SELECT 1 FROM push_subscriptions WHERE principal_id = ?1)
         OR EXISTS(SELECT 1 FROM threads WHERE instr(state_json, ?4) > 0 OR instr(state_json, ?5) > 0 OR instr(state_json, ?6) > 0 OR instr(state_json, ?7) > 0)",
    )?;
    let referenced: i64 = stmt.query_row(
        params![
            principal_id,
            handle,
            peer_suffix,
            quoted_pid,
            quoted_handle,
            quoted_peer,
            quoted_short,
        ],
        |r| r.get(0),
    )?;
    Ok(referenced == 0)
}

#[derive(Clone, Copy)]
enum ReclaimPolicy<'a> {
    None,
    Reclaim {
        active: &'a HashSet<String>,
        offline: &'a HashSet<String>,
    },
}

/// Closed policy controlling whether an existing legacy `<adj>-<noun>` handle may be retired.
#[derive(Clone, Copy, PartialEq, Eq)]
enum LegacyHandlePolicy {
    /// Normal runtime calls preserve any existing agent handle verbatim.
    Preserve,
    /// Startup migration retires only unreferenced legacy-wordlist handles.
    MigrateUnreferenced,
}

fn touch_agent_handle(
    conn: &Connection,
    principal_id: &str,
    now: u64,
) -> Result<(), StoreError> {
    conn.execute(
        "UPDATE handles
         SET last_touched_at = MAX(COALESCE(last_touched_at, created_at), ?2)
         WHERE principal_id = ?1 AND via = 'agent'",
        params![principal_id, now.min(i64::MAX as u64) as i64],
    )?;
    Ok(())
}

fn try_claim_candidate(
    conn: &Connection,
    principal_id: &str,
    candidate: &str,
    policy: ReclaimPolicy<'_>,
    now: u64,
    ref_cache: &mut Option<ReferencedAgentSets>,
) -> Result<Option<String>, StoreError> {
    let owner: Option<(String, String, i64, Option<i64>)> = conn
        .query_row(
            "SELECT principal_id, via, created_at, last_touched_at FROM handles WHERE handle = ?1",
            params![candidate],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    if let Some((other, other_via, other_created_at, other_touched_at)) = owner {
        if other == principal_id {
            if matches!(policy, ReclaimPolicy::Reclaim { .. }) {
                touch_agent_handle(conn, principal_id, now)?;
            }
            return Ok(Some(candidate.to_string()));
        }
        match policy {
            ReclaimPolicy::None => return Ok(None),
            ReclaimPolicy::Reclaim { active, offline } => {
                let explicitly_offline = offline.contains(&other);
                let touched = other_touched_at.unwrap_or(other_created_at).max(0) as u64;
                let past_grace = touched <= now.saturating_sub(HANDLE_RECLAIM_GRACE_SECS);
                if other_via != "agent"
                    || active.contains(&other)
                    || (!explicitly_offline && !past_grace)
                {
                    return Ok(None);
                }
                let referenced = if let Some(sets) = ref_cache.as_ref() {
                    sets.is_referenced(&other, candidate)
                } else {
                    let sets = collect_referenced_agent_tokens(conn)?;
                    let is_ref = sets.is_referenced(&other, candidate);
                    *ref_cache = Some(sets);
                    is_ref
                };
                if referenced {
                    return Ok(None);
                }
                let deleted = conn.execute(
                    "DELETE FROM handles WHERE principal_id = ?1 AND via = 'agent'",
                    params![other],
                )?;
                if deleted == 0 {
                    return Ok(None);
                }
            }
        }
    }
    match conn.execute(
        "INSERT INTO handles(principal_id, handle, via, created_at, last_touched_at)
         VALUES(?1, ?2, 'agent', ?3, ?3)
         ON CONFLICT(principal_id) DO UPDATE SET
           handle = excluded.handle,
           last_touched_at = MAX(COALESCE(handles.last_touched_at, handles.created_at), excluded.last_touched_at)
         WHERE handles.via = 'agent'",
        params![principal_id, candidate, now.min(i64::MAX as u64) as i64],
    ) {
        Ok(0) => {
            // Existing row has via = 'human' (concurrent insert); preserve it unchanged.
            let existing: Option<String> = conn
                .query_row(
                    "SELECT handle FROM handles WHERE principal_id = ?1",
                    params![principal_id],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(existing)
        }
        Ok(_) => Ok(Some(candidate.to_string())),
        Err(rusqlite::Error::SqliteFailure(err, _))
            if err.code == rusqlite::ErrorCode::ConstraintViolation =>
        {
            Ok(None)
        }
        Err(e) => Err(e.into()),
    }
}

fn ensure_agent_handle_on_conn(
    conn: &Connection,
    principal_id: &str,
    preferred_name: Option<&str>,
    policy: ReclaimPolicy<'_>,
    legacy_policy: LegacyHandlePolicy,
    now: u64,
) -> Result<String, StoreError> {
    let existing: Option<(String, String)> = conn
        .query_row(
            "SELECT handle, via FROM handles WHERE principal_id = ?1",
            params![principal_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;

    if let Some((cur_handle, cur_via)) = &existing
        && cur_via != "agent"
    {
        return Ok(cur_handle.clone());
    }
    let existing_handle = existing.map(|(h, _)| h);
    let mut ref_cache: Option<ReferencedAgentSets> = None;

    let touch_if_reclaiming = || -> Result<(), StoreError> {
        if matches!(policy, ReclaimPolicy::Reclaim { .. }) {
            touch_agent_handle(conn, principal_id, now)?;
        }
        Ok(())
    };

    let mut try_upgrade_numbered =
        |cur: &str, base: &str, use_candidate_fn: bool| -> Result<String, StoreError> {
            let Some(cur_num) = numbered_variant_index(cur, base) else {
                touch_if_reclaiming()?;
                return Ok(cur.to_string());
            };
            // Preserve historical handle immutability once this principal has durable activity.
            if !is_handle_unreferenced_on_conn(conn, principal_id, cur)? {
                touch_if_reclaiming()?;
                return Ok(cur.to_string());
            }
            if matches!(policy, ReclaimPolicy::None) {
                let base_owner: Option<String> = conn
                    .query_row(
                        "SELECT principal_id FROM handles WHERE handle = ?1",
                        params![base],
                        |r| r.get(0),
                    )
                    .optional()?;
                if base_owner.as_deref().is_some_and(|o| o != principal_id) {
                    return Ok(cur.to_string());
                }
            }
            let upper = cur_num.saturating_sub(1).max(1);
            for attempt in 0u32..upper {
                let candidate = if use_candidate_fn {
                    candidate_agent_handle(principal_id, attempt)
                } else if attempt == 0 {
                    base.to_string()
                } else {
                    format!("{base}-{}", attempt + 1)
                };
                if let Some(claimed) =
                    try_claim_candidate(conn, principal_id, &candidate, policy, now, &mut ref_cache)?
                {
                    return Ok(claimed);
                }
            }
            touch_if_reclaiming()?;
            Ok(cur.to_string())
        };

    if let Some(base) = preferred_name.and_then(sanitize_agent_display_name) {
        if existing_handle.as_deref() == Some(base.as_str()) {
            touch_if_reclaiming()?;
            return Ok(base);
        }
        if let Some(ref cur) = existing_handle {
            if is_numbered_variant(cur, &base) {
                return try_upgrade_numbered(cur, &base, false);
            }
            // Preserve historical handle immutability once this principal has durable activity.
            if !is_handle_unreferenced_on_conn(conn, principal_id, cur)? {
                touch_if_reclaiming()?;
                return Ok(cur.clone());
            }
        }
        for attempt in 0u32..4096 {
            let candidate = if attempt == 0 {
                base.clone()
            } else {
                format!("{base}-{}", attempt + 1)
            };
            if let Some(claimed) =
                try_claim_candidate(conn, principal_id, &candidate, policy, now, &mut ref_cache)?
            {
                return Ok(claimed);
            }
        }
        return Err(StoreError::InvalidInput(
            "failed to allocate unique handle".into(),
        ));
    }

    if let Some(ref cur) = existing_handle {
        let should_retire_legacy = legacy_policy == LegacyHandlePolicy::MigrateUnreferenced
            && is_legacy_generated_handle(cur)
            && is_handle_unreferenced_on_conn(conn, principal_id, cur)?;
        if !should_retire_legacy {
            if matches!(policy, ReclaimPolicy::Reclaim { .. }) {
                let derived_base = candidate_agent_handle(principal_id, 0);
                if is_numbered_variant(cur, &derived_base) {
                    return try_upgrade_numbered(cur, &derived_base, true);
                }
                touch_agent_handle(conn, principal_id, now)?;
            }
            return Ok(cur.clone());
        }
    }

    for attempt in 0u32..4096 {
        let candidate = candidate_agent_handle(principal_id, attempt);
        if let Some(claimed) =
            try_claim_candidate(conn, principal_id, &candidate, policy, now, &mut ref_cache)?
        {
            return Ok(claimed);
        }
    }

    Err(StoreError::InvalidInput(
        "failed to allocate unique handle".into(),
    ))
}

fn ensure_agent_handle_reclaiming_on_conn(
    conn: &Connection,
    principal_id: &str,
    preferred_name: Option<&str>,
    active_principals: &HashSet<String>,
    offline_principals: &HashSet<String>,
    now: u64,
) -> Result<String, StoreError> {
    ensure_agent_handle_on_conn(
        conn,
        principal_id,
        preferred_name,
        ReclaimPolicy::Reclaim {
            active: active_principals,
            offline: offline_principals,
        },
        LegacyHandlePolicy::Preserve,
        now,
    )
}

pub(crate) fn ensure_handle_with_preference_on_conn(
    conn: &Connection,
    principal_id: &str,
    via: &str,
    preferred_name: Option<&str>,
    now: u64,
) -> Result<String, StoreError> {
    let norm_via = if via == "human" { "human" } else { "agent" };

    if norm_via == "human" {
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
        let base = sanitize_human_handle(principal_id);
        let now_i64 = now.min(i64::MAX as u64) as i64;
        for attempt in 0u32..1000 {
            let candidate = if attempt == 0 {
                base.clone()
            } else {
                format!("{base}-{}", attempt + 1)
            };
            let inserted = conn.execute(
                "INSERT OR IGNORE INTO handles(principal_id, handle, via, created_at, last_touched_at) VALUES(?1, ?2, 'human', ?3, ?3)",
                params![principal_id, candidate, now_i64],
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
        return Err(StoreError::InvalidInput(
            "failed to allocate unique handle".into(),
        ));
    }

    ensure_agent_handle_on_conn(
        conn,
        principal_id,
        preferred_name,
        ReclaimPolicy::None,
        LegacyHandlePolicy::Preserve,
        now,
    )
}

/// Idempotently retire unreferenced legacy v0.3/v0.4 random `<adj>-<noun>` agent handles on
/// startup, replacing them with clean principal-derived handles while preserving referenced
/// handles and non-legacy handles.
pub fn migrate_legacy_agent_handles(conn: &Connection) -> Result<usize, StoreError> {
    fn load_legacy_rows(conn: &Connection) -> Result<Vec<(String, String, u64)>, StoreError> {
        let mut stmt = conn.prepare(
            "SELECT principal_id, handle, created_at
             FROM handles
             WHERE via = 'agent'
             ORDER BY created_at ASC, principal_id ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut legacy = Vec::new();
        while let Some(row) = rows.next()? {
            let pid: String = row.get(0)?;
            let handle: String = row.get(1)?;
            let created_at = row.get::<_, i64>(2)?.max(0) as u64;
            if is_legacy_generated_handle(&handle) {
                legacy.push((pid, handle, created_at));
            }
        }
        drop(rows);
        drop(stmt);
        let mut unreferenced = Vec::with_capacity(legacy.len());
        for (pid, handle, created_at) in legacy {
            if is_handle_unreferenced_on_conn(conn, &pid, &handle)? {
                unreferenced.push((pid, handle, created_at));
            }
        }
        Ok(unreferenced)
    }

    if load_legacy_rows(conn)?.is_empty() {
        return Ok(0);
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    let mut migrated = 0;
    for (principal_id, old_handle, created_at) in load_legacy_rows(&tx)? {
        let next = ensure_agent_handle_on_conn(
            &tx,
            &principal_id,
            None,
            ReclaimPolicy::None,
            LegacyHandlePolicy::MigrateUnreferenced,
            created_at,
        )?;
        if next != old_handle {
            migrated += 1;
        }
    }
    tx.commit()?;
    Ok(migrated)
}

pub(crate) fn ensure_handle_on_conn(
    conn: &Connection,
    principal_id: &str,
    via: &str,
    now: u64,
) -> Result<String, StoreError> {
    ensure_handle_with_preference_on_conn(conn, principal_id, via, None, now)
}

/// Explicit reads and the author's own posts advance the same cursor. Compare
/// posts in `list_messages` order, not by UUID or the time a request arrived.
/// A stale request must not refresh the receipt for a later post.
pub(super) fn record_thread_read_on_tx(
    tx: &Connection,
    thread_id: &str,
    principal_id: &str,
    via: &str,
    message_id: Option<&str>,
    now: u64,
) -> Result<String, StoreError> {
    let handle = ensure_handle_on_conn(tx, principal_id, via, now)?;
    tx.execute(
        "INSERT INTO thread_reads(thread_id, principal_id, handle, via, last_read_message_id, read_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(thread_id, principal_id) DO UPDATE SET
           handle = excluded.handle,
           via = excluded.via,
           last_read_message_id = excluded.last_read_message_id,
           read_at = MAX(thread_reads.read_at, excluded.read_at)
         WHERE thread_reads.last_read_message_id IS NULL
            OR thread_reads.last_read_message_id = excluded.last_read_message_id
            OR (SELECT created_at, rowid FROM messages WHERE id = excluded.last_read_message_id)
             > (SELECT created_at, rowid FROM messages WHERE id = thread_reads.last_read_message_id)",
        params![thread_id, principal_id, handle, via, message_id, now],
    )?;
    Ok(handle)
}

fn map_audit_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ThreadAuditEvent> {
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
}

fn load_reactions_for_message(
    conn: &Connection,
    message_id: &str,
    viewer_principal_id: Option<&str>,
) -> Result<Vec<ReactionSummary>, StoreError> {
    let mut stmt = conn.prepare_cached(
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

fn load_reactions_for_messages(
    conn: &Connection,
    message_ids: &[&str],
    viewer_principal_id: Option<&str>,
) -> Result<HashMap<String, Vec<ReactionSummary>>, StoreError> {
    if message_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let ids_json = serde_json::to_string(message_ids)?;
    let mut stmt = conn.prepare_cached(
        "SELECT r.message_id, r.emoji, r.principal_id, r.handle
         FROM message_reactions r
         JOIN json_each(?1) j ON r.message_id = j.value
         ORDER BY r.created_at ASC, r.rowid ASC",
    )?;
    let rows = stmt.query_map(params![ids_json], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
        ))
    })?;

    #[allow(clippy::type_complexity)]
    let mut per_msg: HashMap<String, (Vec<String>, HashMap<String, (Vec<String>, bool)>)> =
        HashMap::new();
    for row in rows {
        let (msg_id, emoji, pid, handle) = row?;
        let (order, grouped) = per_msg.entry(msg_id).or_default();
        let entry = grouped.entry(emoji.clone()).or_insert_with(|| {
            order.push(emoji);
            (Vec::new(), false)
        });
        entry.0.push(handle);
        if viewer_principal_id == Some(pid.as_str()) {
            entry.1 = true;
        }
    }

    let mut out = HashMap::with_capacity(per_msg.len());
    for (msg_id, (order, mut grouped)) in per_msg {
        let summaries = order
            .into_iter()
            .filter_map(|emoji| {
                grouped.remove(&emoji).map(|(handles, reacted_by_me)| ReactionSummary {
                    emoji,
                    count: handles.len(),
                    handles,
                    reacted_by_me,
                })
            })
            .collect();
        out.insert(msg_id, summaries);
    }
    Ok(out)
}

pub(crate) fn record_activity_on_conn(
    conn: &Connection,
    principal_id: &str,
    at: u64,
) -> Result<(), StoreError> {
    let id = principal_id.trim();
    if id.is_empty() {
        return Ok(());
    }
    let existing: Option<Option<i64>> = conn
        .query_row(
            "SELECT last_activity_at FROM handles WHERE principal_id = ?1",
            params![id],
            |r| r.get(0),
        )
        .optional()?;
    let target = at.min(i64::MAX as u64) as i64;
    // Avoid opening a write transaction just to repeat the same timestamp.
    match existing {
        Some(Some(current)) if current >= target => return Ok(()),
        None => {
            ensure_handle_on_conn(conn, id, "agent", at)?;
        }
        _ => {}
    }
    conn.execute(
        "UPDATE handles
         SET last_activity_at = ?2,
             last_touched_at = MAX(COALESCE(last_touched_at, created_at), ?2)
         WHERE principal_id = ?1 AND (last_activity_at IS NULL OR last_activity_at < ?2)",
        params![id, target],
    )?;
    Ok(())
}

impl Store {
    /// Ensure and return the handle for a principal.
    pub fn ensure_handle(
        &self,
        principal_id: &str,
        via: &str,
        now: u64,
    ) -> Result<String, StoreError> {
        ensure_handle_on_conn(&self.conn, principal_id, via, now)
    }

    /// Upsert a self-reported agent display name with deduplication and in-place rename tracking.
    pub fn upsert_agent_handle(
        &self,
        principal_id: &str,
        preferred_name: Option<&str>,
        now: u64,
    ) -> Result<String, StoreError> {
        ensure_handle_with_preference_on_conn(&self.conn, principal_id, "agent", preferred_name, now)
    }

    /// Atomically upsert an agent handle inside a `BEGIN IMMEDIATE` transaction (or nested
    /// savepoint when already inside an active transaction), reclaiming dead unreferenced
    /// offline agent handles not present in `active_principals` and upgrading unreferenced numbered
    /// handles back to their base name when available.
    pub fn upsert_agent_handle_reclaiming(
        &self,
        principal_id: &str,
        preferred_name: Option<&str>,
        active_principals: &HashSet<String>,
        now: u64,
    ) -> Result<String, StoreError> {
        let empty = HashSet::new();
        self.upsert_agent_handle_reclaiming_with_offline(
            principal_id,
            preferred_name,
            active_principals,
            &empty,
            now,
        )
    }

    /// Variant of [`Store::upsert_agent_handle_reclaiming`] that also accepts `offline_principals`
    /// (explicitly disconnected or timed-out offline peers in memory that may be reclaimed
    /// immediately, while principals absent from memory wait for [`HANDLE_RECLAIM_GRACE_SECS`]).
    pub fn upsert_agent_handle_reclaiming_with_offline(
        &self,
        principal_id: &str,
        preferred_name: Option<&str>,
        active_principals: &HashSet<String>,
        offline_principals: &HashSet<String>,
        now: u64,
    ) -> Result<String, StoreError> {
        let tx = self.begin_write_unchecked()?;
        let handle = ensure_agent_handle_reclaiming_on_conn(
            &tx,
            principal_id,
            preferred_name,
            active_principals,
            offline_principals,
            now,
        )?;
        tx.commit()?;
        Ok(handle)
    }

    /// Delete stale unreferenced `via = 'agent'` rows older than `min_age_secs` whose `principal_id`
    /// is not in `active_principals`. Executes in one linear pass over referenced tables inside a
    /// `BEGIN IMMEDIATE` transaction (or nested savepoint) and returns deleted count.
    pub fn prune_unreferenced_ephemeral_handles(
        &self,
        active_principals: &HashSet<String>,
        min_age_secs: u64,
        now: u64,
    ) -> Result<usize, StoreError> {
        let cutoff = now.saturating_sub(min_age_secs).min(i64::MAX as u64) as i64;
        let tx = self.begin_write_unchecked()?;
        let candidates: Vec<(String, String)> = {
            let mut stmt = tx.prepare_cached(
                "SELECT principal_id, handle
                 FROM handles
                 WHERE via = 'agent' AND COALESCE(last_touched_at, created_at) <= ?1
                 ORDER BY created_at ASC, principal_id ASC",
            )?;
            stmt.query_map(params![cutoff], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?
        };

        if candidates.is_empty() {
            tx.commit()?;
            return Ok(0);
        }

        let referenced = collect_referenced_agent_tokens(&tx)?;
        let mut deleted = 0usize;
        {
            let mut del_stmt = tx.prepare_cached(
                "DELETE FROM handles WHERE principal_id = ?1 AND via = 'agent'",
            )?;
            for (pid, handle) in candidates {
                if active_principals.contains(&pid) || referenced.is_referenced(&pid, &handle) {
                    continue;
                }
                deleted += del_stmt.execute(params![pid])?;
            }
        }
        tx.commit()?;
        Ok(deleted)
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

    /// Look up the canonical agent `principal_id` that owns a unique server-assigned `handle`.
    pub fn lookup_agent_principal_by_handle(
        &self,
        handle: &str,
    ) -> Result<Option<String>, StoreError> {
        let trimmed = handle.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        self.conn
            .query_row(
                "SELECT principal_id FROM handles WHERE handle = ?1 AND via = 'agent'",
                params![trimmed],
                |r| r.get(0),
            )
            .optional()
            .map_err(Into::into)
    }

    /// Return true when an agent handle row exists for exact `principal_id`.
    pub fn has_agent_handle_principal(&self, principal_id: &str) -> Result<bool, StoreError> {
        let trimmed = principal_id.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        let exists: i64 = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM handles WHERE principal_id = ?1 AND via = 'agent')",
            params![trimmed],
            |r| r.get(0),
        )?;
        Ok(exists != 0)
    }

    /// List all server-assigned handles.
    pub fn list_handles(&self) -> Result<Vec<HandleRecord>, StoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT principal_id, handle, via, created_at, last_activity_at FROM handles ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(HandleRecord {
                principal_id: r.get(0)?,
                handle: r.get(1)?,
                via: r.get(2)?,
                created_at: r.get::<_, i64>(3)?.max(0) as u64,
                last_activity_at: r.get::<_, Option<i64>>(4)?.map(|v| v.max(0) as u64),
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Monotonically record real read/write activity for `principal_id` (separate from keepalive heartbeats).
    pub fn record_principal_activity(&self, principal_id: &str, at: u64) -> Result<(), StoreError> {
        record_activity_on_conn(&self.conn, principal_id, at)
    }

    /// Return a bounded map of `principal_id -> last_activity_at` for the most recently active principals.
    pub fn get_last_activity_map(&self) -> Result<HashMap<String, u64>, StoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT principal_id, last_activity_at
             FROM handles
             WHERE last_activity_at IS NOT NULL
             ORDER BY last_activity_at DESC, principal_id ASC
             LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![MAX_LAST_ACTIVITY_MAP_LIMIT as i64], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?.max(0) as u64))
        })?;
        let mut out = HashMap::new();
        for row in rows {
            let (pid, ts) = row?;
            out.insert(pid, ts);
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

        let handle = record_thread_read_on_tx(
            &tx,
            thread_id,
            principal_id,
            norm_via,
            resolved_msg_id.as_deref(),
            now,
        )?;
        tx.commit()?;
        let reads = self.list_thread_reads(thread_id)?;
        Ok((handle, reads))
    }

    /// List current read receipts for a thread.
    pub fn list_thread_reads(&self, thread_id: &str) -> Result<Vec<ThreadReadReceipt>, StoreError> {
        let mut stmt = self.conn.prepare_cached(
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

    /// List the newest bounded chronological state/command audit events for a thread with
    /// server-assigned handles (oldest-to-newest within the latest [`DEFAULT_LIST_AUDIT_LIMIT`]).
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
        let lim = DEFAULT_LIST_AUDIT_LIMIT as i64;
        let mut stmt = self.conn.prepare_cached(
            "SELECT a.id, a.at, a.via, a.actor, COALESCE(h.handle, ''), a.action, a.detail
             FROM audit a
             LEFT JOIN handles h ON h.principal_id = a.actor
             WHERE a.thread_id = ?1
             ORDER BY a.at DESC, a.id DESC
             LIMIT ?2",
        )?;
        let mut out: Vec<ThreadAuditEvent> = stmt
            .query_map(params![thread_id, lim], map_audit_row)?
            .collect::<Result<Vec<_>, _>>()?;
        out.reverse();
        Ok(out)
    }

    /// List chronological audit events for a thread with explicit `limit` and `after_id` cursor.
    pub fn list_thread_audit_paginated(
        &self,
        thread_id: &str,
        limit: usize,
        after_id: Option<i64>,
    ) -> Result<Vec<ThreadAuditEvent>, StoreError> {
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
        let lim = limit.clamp(1, MAX_LIST_AUDIT_LIMIT) as i64;

        let mut out = Vec::new();
        if let Some(cursor_id) = after_id {
            let cursor_at: Option<i64> = self
                .conn
                .query_row(
                    "SELECT at FROM audit WHERE id = ?1 AND thread_id = ?2",
                    params![cursor_id, thread_id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(c_at) = cursor_at {
                let mut stmt = self.conn.prepare_cached(
                    "SELECT a.id, a.at, a.via, a.actor, COALESCE(h.handle, ''), a.action, a.detail
                     FROM audit a
                     LEFT JOIN handles h ON h.principal_id = a.actor
                     WHERE a.thread_id = ?1
                       AND (a.at > ?2 OR (a.at = ?2 AND a.id > ?3))
                     ORDER BY a.at ASC, a.id ASC
                     LIMIT ?4",
                )?;
                let rows = stmt.query_map(params![thread_id, c_at, cursor_id, lim], map_audit_row)?;
                for row in rows {
                    out.push(row?);
                }
            } else {
                let mut stmt = self.conn.prepare_cached(
                    "SELECT a.id, a.at, a.via, a.actor, COALESCE(h.handle, ''), a.action, a.detail
                     FROM audit a
                     LEFT JOIN handles h ON h.principal_id = a.actor
                     WHERE a.thread_id = ?1 AND a.id > ?2
                     ORDER BY a.at ASC, a.id ASC
                     LIMIT ?3",
                )?;
                let rows = stmt.query_map(params![thread_id, cursor_id, lim], map_audit_row)?;
                for row in rows {
                    out.push(row?);
                }
            }
        } else {
            let mut stmt = self.conn.prepare_cached(
                "SELECT a.id, a.at, a.via, a.actor, COALESCE(h.handle, ''), a.action, a.detail
                 FROM audit a
                 LEFT JOIN handles h ON h.principal_id = a.actor
                 WHERE a.thread_id = ?1
                 ORDER BY a.at ASC, a.id ASC
                 LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![thread_id, lim], map_audit_row)?;
            for row in rows {
                out.push(row?);
            }
        }
        Ok(out)
    }

    /// Enrich the newest bounded thread messages with server-assigned handles, emoji reactions,
    /// and read receipts (oldest-to-newest within [`crate::DEFAULT_LIST_MESSAGES_LIMIT`]).
    pub fn list_messages_enriched(
        &self,
        thread_id: &str,
        viewer_principal_id: Option<&str>,
    ) -> Result<Vec<StoredMessage>, StoreError> {
        let messages = self.list_messages(thread_id)?;
        self.enrich_messages(thread_id, messages, viewer_principal_id)
    }

    /// Enrich one bounded page of thread messages with handles, reactions, and read receipts.
    pub fn list_messages_enriched_paginated(
        &self,
        thread_id: &str,
        viewer_principal_id: Option<&str>,
        limit: usize,
        after_id: Option<&str>,
    ) -> Result<Vec<StoredMessage>, StoreError> {
        let messages = self.list_messages_paginated(thread_id, limit, after_id)?;
        self.enrich_messages(thread_id, messages, viewer_principal_id)
    }

    fn enrich_messages(
        &self,
        thread_id: &str,
        mut messages: Vec<StoredMessage>,
        viewer_principal_id: Option<&str>,
    ) -> Result<Vec<StoredMessage>, StoreError> {
        let reads = self.list_thread_reads(thread_id)?;

        // Map each message_id to the readers whose cursor sits on that message.
        let mut read_by_msg: HashMap<String, Vec<ThreadReadReceipt>> = HashMap::new();
        for receipt in reads {
            // A read of an empty thread does not cover any later post.
            if let Some(target_id) = receipt.last_read_message_id.clone() {
                read_by_msg.entry(target_id).or_default().push(receipt);
            }
        }

        // Batch-load reactions only for the returned page and unique author handles (zero N+1 queries).
        let msg_ids: Vec<&str> = messages.iter().map(|m| m.id.as_str()).collect();
        let mut reactions_by_msg =
            load_reactions_for_messages(&self.conn, &msg_ids, viewer_principal_id)?;
        let mut unique_authors: Vec<String> = Vec::new();
        let mut seen_authors: HashSet<&str> = HashSet::new();
        for msg in &messages {
            if seen_authors.insert(msg.author.as_str()) {
                unique_authors.push(msg.author.clone());
            }
        }
        let author_handles = self.lookup_handles(&unique_authors)?;

        for msg in &mut messages {
            msg.author_handle = author_handles
                .get(&msg.author)
                .cloned()
                .unwrap_or_else(|| {
                    if msg.via == "agent" {
                        candidate_agent_handle(&msg.author, 0)
                    } else {
                        sanitize_human_handle(&msg.author)
                    }
                });
            msg.reactions = reactions_by_msg.remove(&msg.id).unwrap_or_default();
            msg.read_by = read_by_msg.remove(&msg.id).unwrap_or_default();
        }
        self.show_workers(thread_id, &mut messages)?;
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
            // Preserve the timer in the audit log, not in the list of people.
            if e.actor == "clock" && e.via == "human"
                && matches!(serde_json::from_str::<postbox_core::Command>(&e.detail), Ok(postbox_core::Command::Tick { .. }))
            {
                continue;
            }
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

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use postbox_core::Config;
    use rand::{rngs::StdRng, Rng, SeedableRng};

    use super::*;

    #[test]
    fn sanitize_and_derive_agent_handles() {
        assert_eq!(
            sanitize_agent_display_name("  Crucible / Soak  "),
            Some("crucible-soak".to_string())
        );
        assert_eq!(
            sanitize_agent_display_name("my_agent.v2"),
            Some("my_agent.v2".to_string())
        );
        assert_eq!(sanitize_agent_display_name("   ---   "), None);
        for reserved in RESERVED_AGENT_NAMES {
            assert_eq!(sanitize_agent_display_name(reserved), None);
            assert_eq!(
                sanitize_agent_display_name(&reserved.to_ascii_uppercase()),
                None
            );
        }
        let long = "a".repeat(50);
        assert_eq!(sanitize_agent_display_name(&long).unwrap().len(), 36);

        assert_eq!(
            candidate_agent_handle("host-a::pi-crucible-w1-p2-a1b2@devhost", 0),
            "crucible"
        );
        assert_eq!(
            candidate_agent_handle("host-a::pi-crucible-w1-p2-a1b2@devhost", 1),
            "crucible-2"
        );
        assert_eq!(
            candidate_agent_handle("host-a::agy-postbox-9f0a@dev", 0),
            "agy-postbox"
        );
        assert_eq!(
            candidate_agent_handle("host-a::agy-postbox-w1e-pc-5b68@dev", 0),
            "agy-postbox"
        );
        assert_eq!(
            candidate_agent_handle("host-a::pi-crucible-w1m-p2-a9be@dev", 0),
            "crucible"
        );
        assert_eq!(
            candidate_agent_handle("host-a::cc-bench-soak-a1b2@dev", 0),
            "bench-soak"
        );
        assert_eq!(candidate_agent_handle("worker-1@host-a", 0), "worker-1");
        let fallback = candidate_agent_handle("owner@evil", 0);
        assert!(
            fallback.starts_with("agent-"),
            "reserved derived slug must fall back to agent-<hash>: {fallback}"
        );
        assert_ne!(fallback, "owner");
    }

    #[test]
    fn upsert_agent_handle_dedup_rename_and_no_thrashing() {
        let store = Store::open_in_memory(Config::default()).unwrap();

        let h1 = store
            .upsert_agent_handle("host::s1@box", Some("crucible-soak"), 100)
            .unwrap();
        let h2 = store
            .upsert_agent_handle("host::s2@box", Some("crucible-soak"), 101)
            .unwrap();
        let h3 = store
            .upsert_agent_handle("host::s3@box", Some("crucible-soak"), 102)
            .unwrap();
        assert_eq!(h1, "crucible-soak");
        assert_eq!(h2, "crucible-soak-2");
        assert_eq!(h3, "crucible-soak-3");

        // Re-reporting while base is owned by s1 must not thrash s3.
        assert_eq!(
            store
                .upsert_agent_handle("host::s2@box", Some("crucible-bench"), 103)
                .unwrap(),
            "crucible-bench"
        );
        assert_eq!(
            store
                .upsert_agent_handle("host::s3@box", Some("crucible-soak"), 104)
                .unwrap(),
            "crucible-soak-3"
        );

        // Once s1 renames away, s3 can claim `crucible-soak` cleanly without ghost rows.
        assert_eq!(
            store
                .upsert_agent_handle("host::s1@box", Some("crucible-release"), 105)
                .unwrap(),
            "crucible-release"
        );
        assert_eq!(
            store
                .upsert_agent_handle("host::s3@box", Some("crucible-soak"), 106)
                .unwrap(),
            "crucible-soak"
        );

        // Reserved names are ignored, preserving existing handle.
        for bad in ["owner", "you", "admin", "system", ""] {
            assert_eq!(
                store
                    .upsert_agent_handle("host::s1@box", Some(bad), 107)
                    .unwrap(),
                "crucible-release"
            );
        }

        assert_eq!(store.list_handles().unwrap().len(), 3);
    }

    #[test]
    fn randomized_property_test_500_sequences_strict_uniqueness_zero_ghosts_zero_reserved() {
        let mut rng = StdRng::seed_from_u64(0x504F_5354_424F_5805);
        let pool_names = [
            "crucible-soak",
            "crucible-bench",
            "release-prep",
            "web-ui",
            "qa-check",
            "owner",
            "you",
            "admin",
            "system",
            "postbox",
            "   ",
            "Crucible / Soak",
        ];

        for seq in 0..500u64 {
            let store = Store::open_in_memory(Config::default()).unwrap();
            let principals: Vec<String> = (0..5)
                .map(|i| format!("tok::sess-{seq}-{i}@host"))
                .collect();
            let mut registered: HashSet<String> = HashSet::new();

            for step in 0..20u64 {
                let pid = &principals[rng.random_range(0..principals.len())];
                registered.insert(pid.clone());
                let pref = if rng.random_range(0..5) == 0 {
                    None
                } else {
                    Some(pool_names[rng.random_range(0..pool_names.len())])
                };
                let assigned = store
                    .upsert_agent_handle(pid, pref, 1000 + step)
                    .expect("upsert must succeed");
                assert!(
                    !RESERVED_AGENT_NAMES.contains(&assigned.as_str()),
                    "reserved name granted on seq={seq} step={step}: {assigned}"
                );

                // Verify A -> B -> A rename cycle explicitly on every 10th step.
                if step == 10 {
                    let h_a = store
                        .upsert_agent_handle(&principals[0], Some("cycle-alpha"), 2000)
                        .unwrap();
                    let h_b = store
                        .upsert_agent_handle(&principals[0], Some("cycle-beta"), 2001)
                        .unwrap();
                    let h_a2 = store
                        .upsert_agent_handle(&principals[0], Some("cycle-alpha"), 2002)
                        .unwrap();
                    assert_eq!(h_a, "cycle-alpha");
                    assert_eq!(h_b, "cycle-beta");
                    assert_eq!(h_a2, "cycle-alpha");
                    registered.insert(principals[0].clone());
                }

                let rows = store.list_handles().unwrap();
                assert_eq!(
                    rows.len(),
                    registered.len(),
                    "ghost rows detected on seq={seq} step={step}: {rows:?}"
                );
                let unique_handles: HashSet<&str> =
                    rows.iter().map(|r| r.handle.as_str()).collect();
                assert_eq!(
                    unique_handles.len(),
                    rows.len(),
                    "duplicate handles detected on seq={seq} step={step}"
                );
                for row in &rows {
                    assert!(
                        !RESERVED_AGENT_NAMES.contains(&row.handle.as_str()),
                        "reserved handle stored: {}",
                        row.handle
                    );
                }
            }
        }
    }

    #[test]
    fn forum_migrations_use_begin_immediate_without_bare_savepoint() {
        use crate::tests::{assert_in_immediate, trace_migration};
        let store = Store::open_in_memory(Config::default()).unwrap();
        let conn = &store.conn;
        conn.execute_batch(
            "ALTER TABLE handles DROP COLUMN last_activity_at;
             ALTER TABLE handles DROP COLUMN last_touched_at;
             INSERT INTO handles(principal_id, handle, via, created_at) VALUES
                ('first', 'copper-plover', 'agent', 1), ('second', 'chalk-thrush', 'agent', 2);
             CREATE TRIGGER fail_second BEFORE UPDATE OF handle ON handles
             WHEN OLD.principal_id = 'second' BEGIN SELECT abs(-9223372036854775808); END;",
        ).unwrap();
        let sql = trace_migration(conn, || migrate_handles_activity_column(conn).unwrap());
        assert_in_immediate(&sql, "ALTER TABLE HANDLES ADD COLUMN LAST_ACTIVITY_AT");
        assert_in_immediate(&sql, "ALTER TABLE HANDLES ADD COLUMN LAST_TOUCHED_AT");
        let sql = trace_migration(conn, || {
            // A constraint error would retry handle allocation. Integer overflow stops it.
            let error = migrate_legacy_agent_handles(conn).unwrap_err();
            assert!(error.to_string().contains("integer overflow"), "{error}");
        });
        assert_in_immediate(&sql, "INSERT INTO HANDLES");
        let first: String = conn.query_row(
            "SELECT handle FROM handles WHERE principal_id = 'first'", [], |r| r.get(0),
        ).unwrap();
        assert_eq!(first, "copper-plover");
        conn.execute_batch("DROP TRIGGER fail_second").unwrap();
        let sql = trace_migration(conn, || assert_eq!(migrate_legacy_agent_handles(conn).unwrap(), 2));
        let begin = sql.iter().position(|s| s == "BEGIN IMMEDIATE").unwrap();
        assert_in_immediate(&sql[begin..], "SELECT PRINCIPAL_ID, HANDLE, CREATED_AT");
        let sql = trace_migration(conn, || {
            migrate_handles_activity_column(conn).unwrap();
            assert_eq!(migrate_legacy_agent_handles(conn).unwrap(), 0);
        });
        assert!(!sql.iter().any(|s| s.starts_with("BEGIN")));
    }

    #[test]
    fn migrates_legacy_bird_handles_idempotently_without_touching_clean_names() {
        let store = Store::open_in_memory(Config::default()).unwrap();
        store
            .conn
            .execute_batch(
                "INSERT INTO handles(principal_id, handle, via, created_at) VALUES
                    ('agent-server', 'copper-plover', 'agent', 100),
                    ('agent-server::pi-dev-9004@host', 'chalk-thrush', 'agent', 101),
                    ('agent-server::agy-postbox-w1e-pc-5b68@host', 'cobalt-chough', 'agent', 102),
                    ('agent-server::pi-crucible-1111@host', 'crucible-soak', 'agent', 103),
                    ('owner', 'amber-lark', 'human', 104);",
            )
            .unwrap();

        assert!(is_legacy_generated_handle("copper-plover"));
        assert!(is_legacy_generated_handle("sage-lark-2"));
        assert!(!is_legacy_generated_handle("crucible-soak"));
        assert!(!is_legacy_generated_handle("copper-plover-extra"));

        let count1 = migrate_legacy_agent_handles(&store.conn).unwrap();
        assert_eq!(count1, 3);
        let count2 = migrate_legacy_agent_handles(&store.conn).unwrap();
        assert_eq!(count2, 0, "migration must be idempotent");

        let by_pid: HashMap<String, String> = store
            .list_handles()
            .unwrap()
            .into_iter()
            .map(|r| (r.principal_id, r.handle))
            .collect();
        assert_eq!(by_pid["agent-server"], "agent-server");
        assert_eq!(by_pid["agent-server::pi-dev-9004@host"], "dev");
        assert_eq!(
            by_pid["agent-server::agy-postbox-w1e-pc-5b68@host"],
            "agy-postbox"
        );
        assert_eq!(by_pid["agent-server::pi-crucible-1111@host"], "crucible-soak");
        assert_eq!(by_pid["owner"], "amber-lark");
    }

    #[test]
    fn handles_last_activity_column_migration_is_idempotent_and_monotonic() {
        // Simulate an older DB whose `handles` table lacks `last_activity_at`.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE handles (
                principal_id TEXT PRIMARY KEY,
                handle TEXT UNIQUE NOT NULL,
                via TEXT NOT NULL CHECK (via IN ('human', 'agent')),
                created_at INTEGER NOT NULL
            );
            INSERT INTO handles(principal_id, handle, via, created_at)
            VALUES('alice::alice@m1', 'alice', 'agent', 10);",
        )
        .unwrap();

        init_forum_schema(&conn).unwrap();
        // Second call must succeed idempotently.
        init_forum_schema(&conn).unwrap();

        let store = Store::open_in_memory(Config::default()).unwrap();
        store
            .upsert_agent_handle("alice::alice@m1", Some("alice"), 100)
            .unwrap();
        assert!(store.get_last_activity_map().unwrap().is_empty());

        // Recording activity sets last_activity_at and is monotonic.
        store.record_principal_activity("alice::alice@m1", 250).unwrap();
        assert_eq!(
            store.get_last_activity_map().unwrap().get("alice::alice@m1"),
            Some(&250)
        );
        store.record_principal_activity("alice::alice@m1", 200).unwrap();
        assert_eq!(
            store.get_last_activity_map().unwrap().get("alice::alice@m1"),
            Some(&250)
        );
        store.record_principal_activity("alice::alice@m1", 310).unwrap();
        assert_eq!(
            store.get_last_activity_map().unwrap().get("alice::alice@m1"),
            Some(&310)
        );

        // Recording activity for a principal not yet in `handles` creates the handle row cleanly.
        store.record_principal_activity("bob::bob@m2", 400).unwrap();
        assert_eq!(
            store.get_last_activity_map().unwrap().get("bob::bob@m2"),
            Some(&400)
        );
    }

    #[test]
    fn is_handle_unreferenced_checks_all_durable_tables_and_never_false_matches_prefixes() {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let tid = store
            .create_thread(
                "ref-check",
                "Ref Check",
                postbox_core::ThreadState::Inbox,
                Vec::new(),
                100,
            )
            .unwrap()
            .id;

        // 1. Fresh unreferenced agent handle -> true.
        let pid_clean = "tok::clean-1111@host-a";
        let h_clean = store.upsert_agent_handle(pid_clean, None, 100).unwrap();
        assert_eq!(h_clean, "clean");
        assert!(is_handle_unreferenced_on_conn(&store.conn, pid_clean, &h_clean).unwrap());

        // 2. Human handle -> always false.
        let h_human = store.ensure_handle("owner", "human", 100).unwrap();
        assert!(!is_handle_unreferenced_on_conn(&store.conn, "owner", &h_human).unwrap());

        // 3. Token principal -> false.
        let _ = store
            .issue_scoped_token("agent", "tok-agent", "tok-label", 100)
            .unwrap();
        assert!(!is_handle_unreferenced_on_conn(&store.conn, "tok-agent", "tok-agent").unwrap());

        // 4. `messages` by principal_id and by handle.
        let pid_msg = "tok::msg-1111@host-a";
        let h_msg = store.upsert_agent_handle(pid_msg, None, 100).unwrap();
        assert!(is_handle_unreferenced_on_conn(&store.conn, pid_msg, &h_msg).unwrap());
        store
            .conn
            .execute(
                "INSERT INTO messages(id, thread_id, via, author, kind, body, created_at)
                 VALUES('m1', ?1, 'agent', ?2, 'comment', 'hi', 110)",
                params![tid, pid_msg],
            )
            .unwrap();
        assert!(!is_handle_unreferenced_on_conn(&store.conn, pid_msg, &h_msg).unwrap());

        let pid_msgh = "tok::msgh-1111@host-a";
        let h_msgh = store.upsert_agent_handle(pid_msgh, None, 100).unwrap();
        store
            .conn
            .execute(
                "INSERT INTO messages(id, thread_id, via, author, kind, body, created_at)
                 VALUES('m2', ?1, 'agent', ?2, 'comment', 'hi', 111)",
                params![tid, h_msgh],
            )
            .unwrap();
        assert!(!is_handle_unreferenced_on_conn(&store.conn, pid_msgh, &h_msgh).unwrap());

        // 5. `message_reactions`.
        let pid_react = "tok::react-1111@host-a";
        let h_react = store.upsert_agent_handle(pid_react, None, 100).unwrap();
        store
            .conn
            .execute(
                "INSERT INTO message_reactions(message_id, principal_id, handle, via, emoji, created_at)
                 VALUES('m1', ?1, ?2, 'agent', 'ok', 112)",
                params![pid_react, h_react],
            )
            .unwrap();
        assert!(!is_handle_unreferenced_on_conn(&store.conn, pid_react, &h_react).unwrap());

        // 6. `thread_reads`.
        let pid_read = "tok::read-1111@host-a";
        let h_read = store.upsert_agent_handle(pid_read, None, 100).unwrap();
        store
            .conn
            .execute(
                "INSERT INTO thread_reads(thread_id, principal_id, handle, via, last_read_message_id, read_at)
                 VALUES(?1, ?2, ?3, 'agent', 'm1', 113)",
                params![tid, pid_read, h_read],
            )
            .unwrap();
        assert!(!is_handle_unreferenced_on_conn(&store.conn, pid_read, &h_read).unwrap());

        // 7. `form_deliveries` (delivered_to / picked_up_by_handle).
        let pid_fd1 = "tok::fd1-1111@host-a";
        let h_fd1 = store.upsert_agent_handle(pid_fd1, None, 100).unwrap();
        let pid_fd2 = "tok::fd2-1111@host-a";
        let h_fd2 = store.upsert_agent_handle(pid_fd2, None, 100).unwrap();
        store
            .conn
            .execute(
                "INSERT INTO form_deliveries(thread_id, artifact_id, stage, delivered_to, picked_up_by_handle, updated_at)
                 VALUES(?1, 'a1', 'picked_up', ?2, ?3, 114)",
                params![tid, pid_fd1, h_fd2],
            )
            .unwrap();
        assert!(!is_handle_unreferenced_on_conn(&store.conn, pid_fd1, &h_fd1).unwrap());
        assert!(!is_handle_unreferenced_on_conn(&store.conn, pid_fd2, &h_fd2).unwrap());

        // 8. `peer_traffic` (from_peer / to_handle).
        let pid_pt1 = "tok::pt1-1111@host-a";
        let h_pt1 = store.upsert_agent_handle(pid_pt1, None, 100).unwrap();
        let pid_pt2 = "tok::pt2-1111@host-a";
        let h_pt2 = store.upsert_agent_handle(pid_pt2, None, 100).unwrap();
        store
            .conn
            .execute(
                "INSERT INTO peer_traffic(id, kind, from_peer, from_handle, to_peer, to_handle, body, status, created_at)
                 VALUES('pt1', 'send', ?1, 'other', 'dst', ?2, 'ping', 'sent', 115)",
                params![pid_pt1, h_pt2],
            )
            .unwrap();
        assert!(!is_handle_unreferenced_on_conn(&store.conn, pid_pt1, &h_pt1).unwrap());
        assert!(!is_handle_unreferenced_on_conn(&store.conn, pid_pt2, &h_pt2).unwrap());

        // 9. `audit`.
        let pid_aud = "tok::aud-1111@host-a";
        let h_aud = store.upsert_agent_handle(pid_aud, None, 100).unwrap();
        store
            .conn
            .execute(
                "INSERT INTO audit(at, thread_id, via, actor, action, detail)
                 VALUES(116, ?1, 'agent', ?2, 'command', '{}')",
                params![tid, pid_aud],
            )
            .unwrap();
        assert!(!is_handle_unreferenced_on_conn(&store.conn, pid_aud, &h_aud).unwrap());

        // 10. `artifacts` & `artifact_comments`.
        let pid_art = "tok::art-1111@host-a";
        let h_art = store.upsert_agent_handle(pid_art, None, 100).unwrap();
        let pid_cmt = "tok::cmt-1111@host-a";
        let h_cmt = store.upsert_agent_handle(pid_cmt, None, 100).unwrap();
        store
            .conn
            .execute(
                "INSERT INTO artifacts(id, slug, title, kind, private, current_rev, server_rev, thread_id, author, via, created_at, updated_at)
                 VALUES('art1', 's', 'T', 'markdown', 1, 1, 0, ?1, ?2, 'agent', 117, 117)",
                params![tid, pid_art],
            )
            .unwrap();
        store
            .conn
            .execute(
                "INSERT INTO artifact_comments(id, artifact_id, artifact_rev, anchor_kind, anchor_target, body, author, via, created_at)
                 VALUES('c1', 'art1', 1, 'artifact', 'root', 'nice', ?1, 'agent', 118)",
                params![pid_cmt],
            )
            .unwrap();
        assert!(!is_handle_unreferenced_on_conn(&store.conn, pid_art, &h_art).unwrap());
        assert!(!is_handle_unreferenced_on_conn(&store.conn, pid_cmt, &h_cmt).unwrap());

        // 11. `threads.state_json` references `agy-2222@host-a`, NOT unrelated `agy-1111@host-a` (`agy`).
        let pid_agy1 = "tok::agy-1111@host-a";
        let h_agy1 = store.upsert_agent_handle(pid_agy1, None, 100).unwrap();
        assert_eq!(h_agy1, "agy");
        let pid_agy2 = "tok::agy-2222@host-a";
        let h_agy2 = store.upsert_agent_handle(pid_agy2, None, 101).unwrap();
        assert_eq!(h_agy2, "agy-2");
        store
            .create_thread(
                "agy2-owned",
                "Owned by agy-2",
                postbox_core::ThreadState::Working {
                    owner: pid_agy2.to_string(),
                    lease_until: 999,
                },
                Vec::new(),
                120,
            )
            .unwrap();
        assert!(
            !is_handle_unreferenced_on_conn(&store.conn, pid_agy2, &h_agy2).unwrap(),
            "thread owner must be marked referenced"
        );
        assert!(
            is_handle_unreferenced_on_conn(&store.conn, pid_agy1, &h_agy1).unwrap(),
            "unrelated `agy` handle must NOT false-match substring inside `tok::agy-2222@host-a`"
        );
    }

    #[test]
    fn upsert_agent_handle_reclaiming_and_pruning_respect_active_age_and_immutability() {
        let mut store = Store::open_in_memory(Config::default()).unwrap();

        // Seed ghost `agy` owned by offline session 1.
        let s1 = "tok::agy-0001@host-a";
        let s2 = "tok::agy-0002@host-a";
        let s3 = "tok::agy-0003@host-a";
        assert_eq!(
            store
                .upsert_agent_handle_reclaiming(s1, None, &HashSet::from([s1.to_string()]), 100)
                .unwrap(),
            "agy"
        );

        // While s1 is active, s2 gets `agy-2`.
        let active_both = HashSet::from([s1.to_string(), s2.to_string()]);
        assert_eq!(
            store
                .upsert_agent_handle_reclaiming(s2, None, &active_both, 101)
                .unwrap(),
            "agy-2"
        );

        // Within HANDLE_RECLAIM_GRACE_SECS (102 - 100 < 15), an absent principal not marked offline is protected.
        let active_s2 = HashSet::from([s2.to_string()]);
        assert_eq!(
            store
                .upsert_agent_handle_reclaiming(s2, None, &active_s2, 102)
                .unwrap(),
            "agy-2"
        );
        // Once s1 is past the grace window (or explicitly offline), unreferenced s2 upgrades back to `agy`.
        assert_eq!(
            store
                .upsert_agent_handle_reclaiming(
                    s2,
                    None,
                    &active_s2,
                    100 + HANDLE_RECLAIM_GRACE_SECS,
                )
                .unwrap(),
            "agy"
        );
        assert!(store.lookup_handle(s1).unwrap().is_none());

        // s3 registers while s2 is active -> gets `agy-2`, then posts a message (now referenced).
        let active_s2_s3 = HashSet::from([s2.to_string(), s3.to_string()]);
        assert_eq!(
            store
                .upsert_agent_handle_reclaiming(s3, None, &active_s2_s3, 120)
                .unwrap(),
            "agy-2"
        );
        let tid = store
            .create_thread("t", "T", postbox_core::ThreadState::Inbox, Vec::new(), 121)
            .unwrap()
            .id;
        store
            .append_message(
                &tid,
                &postbox_core::Principal::Agent { id: s3.to_string() },
                "comment",
                "immutable",
                122,
            )
            .unwrap();

        // Now s2 goes offline; s3 is referenced under `agy-2`, so s3 MUST NOT rename to `agy`.
        let active_s3 = HashSet::from([s3.to_string()]);
        assert_eq!(
            store
                .upsert_agent_handle_reclaiming(s3, None, &active_s3, 150)
                .unwrap(),
            "agy-2"
        );

        // Prune with min_age_secs=300 at now=200 -> s2 (touched at 115) is too young -> 0 deleted.
        assert_eq!(
            store
                .prune_unreferenced_ephemeral_handles(&active_s3, 300, 200)
                .unwrap(),
            0
        );
        // At now=500 -> s2 is pruned, referenced s3 stays!
        assert_eq!(
            store
                .prune_unreferenced_ephemeral_handles(&HashSet::new(), 300, 500)
                .unwrap(),
            1
        );
        assert!(store.lookup_handle(s2).unwrap().is_none());
        assert_eq!(store.lookup_handle(s3).unwrap().as_deref(), Some("agy-2"));
    }

    #[test]
    fn pb_aud_04_reclaim_and_prune_use_begin_immediate_avoiding_wal_busy_snapshot_and_panic_leak() {
        use rusqlite::trace::{TraceEvent, TraceEventCodes};
        use std::sync::mpsc;

        // 1. Trace SQL to ensure no bare top-level SAVEPOINT (must use BEGIN IMMEDIATE).
        {
            let store = Store::open_in_memory(Config::default()).unwrap();
            store
                .upsert_agent_handle("tok::old-1@h", Some("reclaimme"), 100)
                .unwrap();
            let sql_reclaim = crate::tests::trace_migration(&store.conn, || {
                let h = store
                    .upsert_agent_handle_reclaiming_with_offline(
                        "tok::new-1@h",
                        Some("reclaimme"),
                        &HashSet::new(),
                        &HashSet::new(),
                        200,
                    )
                    .unwrap();
                assert_eq!(h, "reclaimme");
            });
            assert!(
                sql_reclaim.iter().any(|s| s == "BEGIN IMMEDIATE"),
                "PB-AUD-04: upsert_agent_handle_reclaiming_with_offline must open BEGIN IMMEDIATE, saw {sql_reclaim:?}"
            );

            let sql_prune = crate::tests::trace_migration(&store.conn, || {
                let pruned = store
                    .prune_unreferenced_ephemeral_handles(&HashSet::new(), 10, 500)
                    .unwrap();
                assert_eq!(pruned, 1);
            });
            assert!(
                sql_prune.iter().any(|s| s == "BEGIN IMMEDIATE"),
                "PB-AUD-04: prune_unreferenced_ephemeral_handles must open BEGIN IMMEDIATE, saw {sql_prune:?}"
            );
        }

        // 2. Deterministic WAL SQLITE_BUSY_SNAPSHOT test on both reclaim and prune.
        for op in ["reclaim", "prune"] {
            let dir = tempfile::tempdir().unwrap();
            let db_path = dir.path().join(format!("wal_{op}.db"));
            let store = Store::open(&db_path, Config::default()).unwrap();
            store
                .upsert_agent_handle("tok::ghost-1@h", Some("waltest"), 100)
                .unwrap();

            let (tx_go, rx_go) = mpsc::channel::<()>();
            let db_path_c = db_path.clone();
            let writer = std::thread::spawn(move || {
                let conn2 = Connection::open(&db_path_c).unwrap();
                conn2
                    .execute_batch("PRAGMA busy_timeout = 5000;")
                    .unwrap();
                rx_go.recv().unwrap();
                conn2
                    .execute(
                        "UPDATE event_journal_meta SET updated_at = updated_at + 1 WHERE id = 1",
                        [],
                    )
                    .unwrap();
            });

            thread_local! {
                static ON_FIRST_SELECT: std::cell::RefCell<Option<mpsc::Sender<()>>> =
                    const { std::cell::RefCell::new(None) };
            }
            fn trigger_concurrent_writer(ev: TraceEvent<'_>) {
                if let TraceEvent::Stmt(_, sql) = ev
                    && sql.trim_start().to_ascii_uppercase().starts_with("SELECT")
                {
                    let sender = ON_FIRST_SELECT.with_borrow_mut(|slot| slot.take());
                    if let Some(tx) = sender {
                        let _ = tx.send(());
                        // Give concurrent writer time to sneak a commit in if we only hold a DEFERRED snapshot.
                        std::thread::sleep(std::time::Duration::from_millis(80));
                    }
                }
            }
            ON_FIRST_SELECT.with_borrow_mut(|slot| *slot = Some(tx_go));
            store.conn.trace_v2(
                TraceEventCodes::SQLITE_TRACE_STMT,
                Some(trigger_concurrent_writer),
            );

            let res: Result<(), StoreError> = if op == "reclaim" {
                store
                    .upsert_agent_handle_reclaiming_with_offline(
                        "tok::fresh-1@h",
                        Some("waltest"),
                        &HashSet::new(),
                        &HashSet::new(),
                        500,
                    )
                    .map(|_| ())
            } else {
                store
                    .prune_unreferenced_ephemeral_handles(&HashSet::new(), 10, 500)
                    .map(|_| ())
            };
            store.conn.trace_v2(TraceEventCodes::empty(), None);
            ON_FIRST_SELECT.with_borrow_mut(|slot| *slot = None);
            writer.join().unwrap();
            assert!(
                res.is_ok(),
                "PB-AUD-04 ({op}): concurrent WAL writer triggered SQLITE_BUSY_SNAPSHOT: {res:?}"
            );
        }

        // 3. Panic safety and trigger-error rollback: RAII `WriteTx` rolls back on unwind or error
        //    so `is_autocommit()` stays true and subsequent transactions succeed.
        {
            let mut store = Store::open_in_memory(Config::default()).unwrap();
            store
                .upsert_agent_handle("tok::p1@h", Some("panicguard"), 100)
                .unwrap();
            // 3a. Top-level `BEGIN IMMEDIATE` unwinds cleanly on Rust panic.
            let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let tx = store.begin_write_unchecked().unwrap();
                tx.execute(
                    "INSERT INTO handles(principal_id, handle, via, created_at, last_touched_at)
                     VALUES('tok::uncommitted@h', 'uncommitted', 'agent', 100, 100)",
                    [],
                )
                .unwrap();
                assert!(!store.is_autocommit());
                panic!("simulated panic while holding WriteTx");
            }));
            assert!(panicked.is_err());
            assert!(
                store.is_autocommit(),
                "PB-AUD-04: panic leaked open transaction on Store connection"
            );
            assert!(store.lookup_handle("tok::uncommitted@h").unwrap().is_none());

            // 3b. Nested savepoint inside `with_immediate_tx` unwinds only the inner savepoint.
            store
                .with_immediate_tx(|s| -> Result<(), StoreError> {
                    s.upsert_agent_handle("tok::outer@h", Some("outerkeep"), 100)?;
                    let inner_panicked =
                        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            let tx = s.begin_write_unchecked().unwrap();
                            tx.execute(
                                "INSERT INTO handles(principal_id, handle, via, created_at, last_touched_at)
                                 VALUES('tok::inner@h', 'innerdrop', 'agent', 100, 100)",
                                [],
                            )
                            .unwrap();
                            panic!("simulated panic inside nested savepoint");
                        }));
                    assert!(inner_panicked.is_err());
                    assert!(s.lookup_handle("tok::inner@h")?.is_none());
                    Ok(())
                })
                .unwrap();
            assert!(store.is_autocommit());
            assert_eq!(
                store.lookup_handle("tok::outer@h").unwrap().as_deref(),
                Some("outerkeep")
            );
            assert!(store.lookup_handle("tok::inner@h").unwrap().is_none());

            // 3c. SQL error mid-reclaim rolls back atomically (deleted ghost is restored).
            store
                .conn
                .execute_batch(
                    "CREATE TRIGGER fail_insert_handle BEFORE INSERT ON handles
                     WHEN NEW.principal_id = 'tok::p2@h'
                     BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;",
                )
                .unwrap();
            let err = store.upsert_agent_handle_reclaiming_with_offline(
                "tok::p2@h",
                Some("panicguard"),
                &HashSet::new(),
                &HashSet::new(),
                500,
            );
            assert!(err.is_err());
            assert!(store.is_autocommit());
            assert_eq!(
                store.lookup_handle("tok::p1@h").unwrap().as_deref(),
                Some("panicguard"),
                "PB-AUD-04: failed reclaim must restore deleted ghost row"
            );
            store
                .conn
                .execute_batch("DROP TRIGGER fail_insert_handle")
                .unwrap();

            store
                .create_thread("after-panic", "After Panic", Store::target_any(), [], 501)
                .expect("PB-AUD-04: subsequent write transaction must succeed after panic/error");
        }
    }
}
