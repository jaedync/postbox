use std::collections::{HashMap, HashSet, VecDeque};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use axum::http::{header, HeaderMap, StatusCode};
use postbox_core::Principal;
use postbox_store::{Store, StoredToken};
use sha2::{Digest, Sha256};
use tokio::sync::watch;

const MAX_TOKEN_CACHE_ENTRIES: usize = 1024;

fn hash_token_bytes(raw: &str) -> [u8; 32] {
    Sha256::digest(raw.as_bytes()).into()
}

/// Generation-guarded in-memory cache of active bearer/cookie tokens keyed by SHA-256 digest.
/// Any revocation increments `generation` under the write lock, clears all entries, and notifies
/// open stream/wait subscribers via `gen_tx` so a revoked or password-rotated token closes live
/// connections immediately and a concurrent DB read can never re-populate a revoked token.
/// Cached entries authorize by `(id, scope, principal_id, revoked_at, expires_at)`; callers
/// needing a freshly renamed display handle query `Store::lookup_handle` directly.
pub(crate) struct TokenAuthCache {
    generation: AtomicU64,
    gen_tx: watch::Sender<u64>,
    entries: RwLock<HashMap<[u8; 32], StoredToken>>,
}

impl TokenAuthCache {
    fn new() -> Self {
        let (gen_tx, _) = watch::channel(0u64);
        Self {
            generation: AtomicU64::new(0),
            gen_tx,
            entries: RwLock::new(HashMap::new()),
        }
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    pub(crate) fn subscribe_generation(&self) -> watch::Receiver<u64> {
        self.gen_tx.subscribe()
    }

    pub(crate) fn get(&self, raw_token: &str) -> Option<StoredToken> {
        self.get_at(raw_token, crate::now_secs())
    }

    pub(crate) fn get_at(&self, raw_token: &str, now: u64) -> Option<StoredToken> {
        let key = hash_token_bytes(raw_token);
        let entry = {
            let guard = self
                .entries
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.get(&key).cloned()
        };
        match entry {
            Some(tok) if tok.expires_at.is_some_and(|exp| now >= exp) => {
                // Evict only the expired entry without bumping generation or flushing active sessions.
                let mut guard = self
                    .entries
                    .write()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if guard
                    .get(&key)
                    .is_some_and(|cur| cur.expires_at.is_some_and(|exp| now >= exp))
                {
                    guard.remove(&key);
                }
                None
            }
            other => other,
        }
    }

    pub(crate) fn insert_if_fresh(&self, raw_token: &str, tok: StoredToken, expected_gen: u64) {
        if tok.expires_at.is_some_and(|exp| crate::now_secs() >= exp) {
            return;
        }
        let key = hash_token_bytes(raw_token);
        let mut guard = self
            .entries
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.generation.load(Ordering::Acquire) != expected_gen {
            return;
        }
        if guard.len() >= MAX_TOKEN_CACHE_ENTRIES && !guard.contains_key(&key) {
            guard.clear();
        }
        guard.insert(key, tok);
    }

    pub(crate) fn invalidate_all(&self) {
        let mut guard = self
            .entries
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let next_gen = self.generation.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
        guard.clear();
        let _ = self.gen_tx.send(next_gen);
    }
}

/// Extract a bearer token or `postbox_session` cookie. Returns `Err(401)` for malformed/empty
/// `Authorization` headers and `Ok(None)` when neither credential is present.
pub(crate) fn extract_credential_token(headers: &HeaderMap) -> Result<Option<String>, StatusCode> {
    if let Some(raw_header) = headers.get(header::AUTHORIZATION) {
        let header_str = raw_header.to_str().map_err(|_| StatusCode::UNAUTHORIZED)?;
        let tok = header_str
            .strip_prefix("Bearer ")
            .or_else(|| header_str.strip_prefix("bearer "))
            .unwrap_or(header_str)
            .trim();
        if tok.is_empty() {
            return Err(StatusCode::UNAUTHORIZED);
        }
        return Ok(Some(tok.to_string()));
    }
    Ok(extract_session_cookie(headers))
}

pub const SESSION_COOKIE_NAME: &str = "postbox_session";

/// Extract the `postbox_session` cookie value from any `Cookie` request header(s).
pub fn extract_session_cookie(headers: &HeaderMap) -> Option<String> {
    for raw in headers.get_all(header::COOKIE) {
        let Ok(cookie_header) = raw.to_str() else {
            continue;
        };
        for pair in cookie_header.split(';') {
            let trimmed = pair.trim();
            if let Some((name, val)) = trimmed.split_once('=')
                && name.trim() == SESSION_COOKIE_NAME
            {
                let tok = val.trim();
                if !tok.is_empty() {
                    return Some(tok.to_string());
                }
            }
        }
    }
    None
}

/// Extract the raw caller token from `Authorization: Bearer ...` first, falling back to `postbox_session` cookie.
pub fn extract_raw_auth_token(headers: &HeaderMap) -> Option<String> {
    if let Some(raw) = headers.get(header::AUTHORIZATION) {
        let s = raw.to_str().ok()?.trim();
        let tok = s
            .strip_prefix("Bearer ")
            .or_else(|| s.strip_prefix("bearer "))
            .unwrap_or(s)
            .trim();
        if !tok.is_empty() {
            return Some(tok.to_string());
        }
        return None;
    }
    extract_session_cookie(headers)
}

use super::crypto::generate_event_ticket;
use super::post_watches::PostWatches;
use super::types::{
    AuthContext, DeviceAuthRecord, EventTicketRecord, FederatedPeerRecord, ForumOptIn, ForumSender,
    PeerAddress, PeerStatus, PeerTransport, PeerView, RelayMessage, RemoteReplyPhase, RemoteReplyRoute, ResolvedPeer,
    SessionLease, TokenScope,
};
use crate::liveness::PeerPresenceSnapshot;

pub(super) const EVENT_TICKET_TTL_SECS: u64 = 60;
pub const MAX_ACTIVE_EVENT_TICKETS: usize = 2048;
pub const MAX_INBOX_MESSAGES_PER_PEER: usize = 4096;
pub const MAX_TOTAL_PEERS: usize = 1024;
pub const REMOTE_REPLY_TTL_SECS: u64 = 7 * 24 * 60 * 60;
pub const MAX_PENDING_REMOTE_REPLIES: usize = 2048;

pub(super) struct FederationInner {
    pub(super) device_by_code: HashMap<String, DeviceAuthRecord>,
    pub(super) device_code_by_user: HashMap<String, String>,
    pub(super) device_start_attempts: HashMap<String, VecDeque<u64>>,
    pub(super) kept_threads: HashSet<String>,
    pub(super) peers: HashMap<String, FederatedPeerRecord>,
    pub(super) inboxes: HashMap<String, VecDeque<RelayMessage>>,
    pub(super) pending_remote_replies: HashMap<String, RemoteReplyRoute>,
    pub(super) offline_epoch: u64,
    pub(super) post_watches: PostWatches,
}

impl FederationInner {
    fn new() -> Self {
        Self {
            device_by_code: HashMap::new(),
            device_code_by_user: HashMap::new(),
            device_start_attempts: HashMap::new(),
            kept_threads: HashSet::new(),
            peers: HashMap::new(),
            inboxes: HashMap::new(),
            pending_remote_replies: HashMap::new(),
            offline_epoch: 0,
            post_watches: PostWatches::default(),
        }
    }

    /// Whether a post from this kind of sender wakes the peer now.
    pub(super) fn listens_to(&self, rec: &FederatedPeerRecord, sender: ForumSender, now: u64) -> bool {
        rec.listens_to(sender) || self.waits_for_posts(rec, now)
    }

    /// A request can stay open for longer than an agent without a heartbeat counts as online.
    fn waits_for_posts(&self, rec: &FederatedPeerRecord, now: u64) -> bool {
        rec.status != PeerStatus::Offline
            && self.post_watches.listens(&rec.address, &rec.owner_principal_id, now)
    }

    pub(super) fn peer_view(
        &self,
        rec: &FederatedPeerRecord,
        last_activity_at: Option<u64>,
        now: u64,
    ) -> PeerView {
        let view = rec.view(last_activity_at);
        PeerView {
            forum_listening: view.forum_listening || self.waits_for_posts(rec, now),
            ..view
        }
    }

    pub(super) fn push_inbox(
        &mut self,
        peer: String,
        msg: RelayMessage,
    ) -> Result<(), (StatusCode, String)> {
        if self
            .inboxes
            .get(&peer)
            .is_some_and(|q| q.len() >= MAX_INBOX_MESSAGES_PER_PEER)
        {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                format!(
                    "inbox for `{peer}` is full (max {MAX_INBOX_MESSAGES_PER_PEER} unread messages)"
                ),
            ));
        }
        if !self.inboxes.contains_key(&peer)
            && self.inboxes.len() >= MAX_TOTAL_PEERS
            && let Some(oldest_peer) = self
                .inboxes
                .iter()
                .min_by_key(|(_, q)| q.back().map(|m| m.at).unwrap_or(0))
                .map(|(k, _)| k.clone())
        {
            self.inboxes.remove(&oldest_peer);
        }
        let queue = self.inboxes.entry(peer).or_default();
        queue.push_back(msg);
        Ok(())
    }

    pub(super) fn sweep_stale_remote_replies(&mut self, now: u64) -> Vec<String> {
        let expired: Vec<String> = self
            .pending_remote_replies
            .iter()
            .filter(|(_, route)| {
                route.phase == RemoteReplyPhase::Pending
                    && now.saturating_sub(route.created_at) >= route.ttl_secs
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in &expired {
            self.pending_remote_replies.remove(id);
        }
        expired
    }

    /// Single peer resolver for the unified registry: resolves an exact `name@machine` or a unique
    /// short `name` to `Local` / `Remote`, returns `Ambiguous` when multiple peers share a short
    /// name, or `Unknown` when no peer matches.
    pub(crate) fn resolve_peer(&self, raw: &str) -> ResolvedPeer {
        let norm = super::validation::normalize_peer_ref(raw);
        if norm.is_empty() {
            return ResolvedPeer::Unknown(norm);
        }
        let to_resolved = |rec: &FederatedPeerRecord| {
            let addr = PeerAddress::new(rec.name.clone(), rec.machine.clone());
            if rec.transport == PeerTransport::RemoteHttp
                && let Some(ref ep) = rec.endpoint
            {
                ResolvedPeer::Remote {
                    address: addr,
                    endpoint: ep.clone(),
                    bearer_token: rec.bearer_token.clone(),
                }
            } else {
                ResolvedPeer::Local(addr)
            }
        };
        if let Some(rec) = self.peers.get(&norm) {
            return to_resolved(rec);
        }
        if norm.contains('@') {
            return ResolvedPeer::Unknown(norm);
        }
        let mut matches: Vec<&FederatedPeerRecord> = self
            .peers
            .values()
            .filter(|rec| rec.name == norm)
            .collect();
        match matches.len() {
            0 => ResolvedPeer::Unknown(norm),
            1 => to_resolved(matches[0]),
            _ => {
                matches.sort_by(|a, b| a.address.cmp(&b.address));
                ResolvedPeer::Ambiguous(
                    matches
                        .into_iter()
                        .map(|rec| PeerAddress::new(rec.name.clone(), rec.machine.clone()))
                        .collect(),
                )
            }
        }
    }

    /// Canonicalize an unqualified short peer name to its registered `name@machine` address
    /// when a single matching peer exists (or a single non-offline matching peer exists), so
    /// wait-graph cycle detection matches qualified `from` addresses against short `to` names.
    pub(crate) fn resolve_liveness_peer(&self, raw: &str) -> String {
        match self.resolve_peer(raw) {
            ResolvedPeer::Local(addr) | ResolvedPeer::Remote { address: addr, .. } => {
                addr.canonical()
            }
            ResolvedPeer::Unknown(norm) => norm,
            ResolvedPeer::Ambiguous(_) => {
                let trimmed = raw.trim();
                let mut live_matches = self
                    .peers
                    .values()
                    .filter(|p| p.name == trimmed && p.status != PeerStatus::Offline);
                let Some(live_first) = live_matches.next() else {
                    return trimmed.to_string();
                };
                if live_matches.next().is_none() {
                    return live_first.address.clone();
                }
                trimmed.to_string()
            }
        }
    }
}

/// Shared state for device-code auth, SSE tickets, and cross-machine federation.
/// Durable tokens live exclusively in SQLite (`Store`).
/// Lock order: `peer_ownership_gate -> inbox_gate -> sessions(history) -> inner / addresses -> store / liveness`.
pub struct FederationState {
    pub(crate) peer_ownership_gate: tokio::sync::Mutex<()>,
    pub(super) inner: Mutex<FederationInner>,
    pub(super) sessions: Mutex<super::history::Tracker>,
    pub(super) addresses: Mutex<postbox_core::address::AddressBook>,
    /// A window opened its stream, showed that it runs, or stopped. A claim that waits looks again.
    pub(super) address_changes: tokio::sync::Notify,
    event_tickets: Arc<Mutex<HashMap<String, EventTicketRecord>>>,
    allow_local_federation: AtomicBool,
    token_cache: Arc<TokenAuthCache>,
}

impl Default for FederationState {
    fn default() -> Self {
        Self::new()
    }
}

impl FederationState {
    pub fn new() -> Self {
        Self {
            peer_ownership_gate: tokio::sync::Mutex::new(()),
            inner: Mutex::new(FederationInner::new()),
            sessions: Mutex::default(),
            addresses: Mutex::default(),
            address_changes: tokio::sync::Notify::new(),
            event_tickets: Arc::new(Mutex::new(HashMap::new())),
            allow_local_federation: AtomicBool::new(false),
            token_cache: Arc::new(TokenAuthCache::new()),
        }
    }

    /// Acquire the outer async gate serializing peer ownership and route mutations across SQLite
    /// and `FederationInner`.
    pub(crate) async fn lock_ownership(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.peer_ownership_gate.lock().await
    }

    /// Hydrate durable `RemoteHttp` routes loaded from SQLite at hub startup.
    pub(crate) fn load_remote_routes(&self, routes: Vec<postbox_store::RemoteRouteRecord>) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        for route in routes {
            inner.peers.insert(
                route.address.clone(),
                FederatedPeerRecord {
                    address: route.address,
                    name: route.name,
                    machine: route.machine,
                    handle: route.handle,
                    label: None,
                    owner_principal_id: route.owner_principal_id,
                    status: PeerStatus::Online,
                    rpc_idle: false,
                    forum_opt_in: ForumOptIn::Nobody,
                    transport: PeerTransport::RemoteHttp,
                    endpoint: Some(route.endpoint),
                    bearer_token: route.bearer_token,
                    cwd: route.cwd,
                    model: None,
                    harness: None,
                    last_seen_at: route.updated_at,
                    last_handle_sync_epoch: 0,
                    last_preferred_name: None,
                    last_db_touch_at: route.updated_at,
                },
            );
        }
    }

    pub(crate) fn token_cache(&self) -> Arc<TokenAuthCache> {
        Arc::clone(&self.token_cache)
    }

    /// Current monotonic token-revocation generation of `token_cache`.
    pub fn token_cache_generation(&self) -> u64 {
        self.token_cache.generation()
    }

    /// Subscribe to monotonic token invalidation notifications (revocation, logout, password change).
    pub(crate) fn subscribe_token_generation(&self) -> watch::Receiver<u64> {
        self.token_cache.subscribe_generation()
    }

    pub(crate) fn event_tickets_handle(
        &self,
    ) -> Arc<Mutex<HashMap<String, EventTicketRecord>>> {
        Arc::clone(&self.event_tickets)
    }

    pub(crate) fn resolve_peer(&self, raw: &str) -> Result<ResolvedPeer, (StatusCode, String)> {
        let inner = self
            .inner
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        Ok(inner.resolve_peer(raw))
    }

    /// Normalize whitespace around `@` in a peer reference (`"victim @ host"` -> `"victim@host"`).
    pub(crate) fn normalize_peer_ref(raw: &str) -> String {
        super::validation::normalize_peer_ref(raw)
    }

    /// Return true if any live or durably owned peer with short name `short_name` belongs to
    /// a principal other than `caller_id`.
    pub(crate) fn has_foreign_peer_with_short_name(
        state: &crate::AppState,
        short_name: &str,
        caller_id: &str,
    ) -> Result<bool, (StatusCode, String)> {
        super::validation::has_foreign_peer_with_short_name(state, short_name, caller_id)
    }

    /// Validate and authorize an HTTP `POST /api/rpc` `RpcRequest::Register` call, claiming
    /// durable ownership of the qualified `name@machine` address before updating the unified registry.
    /// Returns `(canonical_address, short_name, normalized_machine, owner_principal_id)`.
    pub(crate) fn authorize_rpc_register(
        state: &crate::AppState,
        principal: &Principal,
        raw_name: &str,
        raw_machine: &str,
        now: u64,
    ) -> Result<(String, String, String, String), (StatusCode, String)> {
        let (is_human, caller_id) = match principal {
            Principal::Human { id } => (true, id.clone()),
            Principal::Agent { id } => (false, id.clone()),
            Principal::Public => {
                return Err((StatusCode::UNAUTHORIZED, "bearer token required".into()));
            }
        };
        let (qualified, short_name, valid_machine) = if raw_name.contains('@') {
            super::validation::parse_peer_identity(Some(raw_name), None, None)?
        } else {
            let n = super::validation::validate_identifier(raw_name, "name")?;
            let m = super::validation::validate_identifier(raw_machine, "machine")?;
            (format!("{n}@{m}"), n, m)
        };
        if !is_human {
            if !super::validation::principal_owns_peer(state, &caller_id, &qualified)? {
                return Err((
                    StatusCode::FORBIDDEN,
                    format!("agent `{caller_id}` cannot register peer `{qualified}`"),
                ));
            }
            if !raw_name.contains('@')
                && super::validation::has_foreign_peer_with_short_name(
                    state,
                    &short_name,
                    &caller_id,
                )?
            {
                return Err((
                    StatusCode::FORBIDDEN,
                    format!("short peer name `{short_name}` is owned by another principal"),
                ));
            }
            let mut store = state
                .store
                .lock()
                .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
            match store
                .claim_peer_ownership(&qualified, &caller_id, false, now)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
            {
                postbox_store::ClaimPeerOutcome::Claimed
                | postbox_store::ClaimPeerOutcome::AlreadyOwned => {}
                postbox_store::ClaimPeerOutcome::OwnedByOther { .. } => {
                    return Err((
                        StatusCode::FORBIDDEN,
                        format!("peer `{qualified}` is owned by another principal"),
                    ));
                }
            }
        }
        Ok((qualified, short_name, valid_machine, caller_id))
    }
}

/// Parameters for [`FederationState::register_rpc_peer`].
pub(crate) struct RpcRegisterInput {
    pub event_seq: u64,
    pub raw_name: String,
    pub raw_machine: String,
    pub cwd: String,
    pub owner_principal_id: Option<String>,
    pub now: u64,
}

impl FederationState {
    /// Register or refresh a local RPC peer in the unified peer registry under canonical `name@machine`.
    /// When `owner_principal_id` is `None` (unowned local Unix-socket RPC), refuses to overwrite
    /// or spoof a peer already owned by an authenticated principal (H-R1-1).
    pub(crate) fn register_rpc_peer(
        &self,
        store: &Mutex<Store>,
        input: RpcRegisterInput,
    ) -> postbox_core::rpc::RpcResponse {
        let RpcRegisterInput {
            event_seq,
            raw_name,
            raw_machine,
            cwd,
            owner_principal_id,
            now,
        } = input;
        let parsed = if raw_name.contains('@') {
            super::validation::parse_peer_identity(Some(&raw_name), None, None)
        } else {
            super::validation::parse_peer_identity(None, Some(&raw_name), Some(&raw_machine))
        };
        let (address, name, machine) = match parsed {
            Ok(v) => v,
            Err((_, message)) => {
                return postbox_core::rpc::RpcResponse::Err {
                    code: "bad_request".into(),
                    message,
                    cycle: None,
                };
            }
        };
        if owner_principal_id.is_none() {
            let durable_owner = store
                .lock()
                .ok()
                .and_then(|s| s.lookup_peer_owner(&address).ok().flatten());
            if durable_owner.is_some() {
                return postbox_core::rpc::RpcResponse::Err {
                    code: "peer_owned".into(),
                    message: format!("peer `{address}` is owned by an authenticated principal"),
                    cycle: None,
                };
            }
        }
        let Ok(mut inner) = self.inner.lock() else {
            return postbox_core::rpc::RpcResponse::Err {
                code: "internal_error".into(),
                message: "lock poisoned".into(),
                cycle: None,
            };
        };
        super::peers::prune_expired_offline_peers(&mut inner, now);
        if let Some(existing) = inner.peers.get_mut(&address) {
            if owner_principal_id.is_none() && !existing.owner_principal_id.is_empty() {
                return postbox_core::rpc::RpcResponse::Err {
                    code: "peer_owned".into(),
                    message: format!("peer `{address}` is owned by an authenticated principal"),
                    cycle: None,
                };
            }
            if existing.transport == PeerTransport::RemoteHttp {
                return postbox_core::rpc::RpcResponse::Err {
                    code: "remote_route_conflict".into(),
                    message: format!("peer `{address}` is configured as a remote route"),
                    cycle: None,
                };
            }
            existing.status = PeerStatus::Online;
            existing.rpc_idle = true;
            existing.cwd = cwd;
            existing.last_seen_at = now;
            if let Some(owner) = owner_principal_id {
                existing.owner_principal_id = owner;
            }
        } else {
            if inner.peers.len() >= MAX_TOTAL_PEERS
                && super::peers::evict_oldest_offline_peer(&mut inner).is_none()
            {
                return postbox_core::rpc::RpcResponse::Err {
                    code: "peer_limit_reached".into(),
                    message: format!("peer registry full (max {MAX_TOTAL_PEERS})"),
                    cycle: None,
                };
            }
            let sync_epoch = inner.offline_epoch;
            inner.peers.insert(
                address.clone(),
                FederatedPeerRecord {
                    address,
                    name,
                    machine,
                    handle: String::new(),
                    label: None,
                    owner_principal_id: owner_principal_id.unwrap_or_default(),
                    status: PeerStatus::Online,
                    rpc_idle: true,
                    forum_opt_in: ForumOptIn::Nobody,
                    transport: PeerTransport::LocalUnix,
                    endpoint: None,
                    bearer_token: None,
                    cwd,
                    model: None,
                    harness: None,
                    last_seen_at: now,
                    last_handle_sync_epoch: sync_epoch,
                    last_preferred_name: None,
                    last_db_touch_at: 0,
                },
            );
        }
        postbox_core::rpc::RpcResponse::Ok {
            event_seq: Some(event_seq),
            message_id: None,
            reply: None,
            peers: None,
            messages: None,
            note: None,
        }
    }

    /// Tick and prune expired offline peers in the unified registry, then list all peers as `PeerInfo`.
    pub(crate) fn list_rpc_peers(&self, now: u64) -> Vec<postbox_core::rpc::PeerInfo> {
        let Ok(mut inner) = self.inner.lock() else {
            return Vec::new();
        };
        super::peers::prune_expired_offline_peers(&mut inner, now);
        let mut peers: Vec<postbox_core::rpc::PeerInfo> =
            inner.peers.values().map(FederatedPeerRecord::peer_info).collect();
        peers.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.machine.cmp(&b.machine)));
        peers
    }

    /// Convert a verified [`StoredToken`] into its [`AuthContext`].
    pub(crate) fn auth_context_from_token(rec: StoredToken) -> Result<AuthContext, StatusCode> {
        if rec.expires_at.is_some_and(|exp| crate::now_secs() >= exp) {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let scope = TokenScope::from_str(&rec.scope).map_err(|_| StatusCode::UNAUTHORIZED)?;
        Ok(AuthContext::Scoped {
            scope,
            principal_id: rec.principal_id,
            lease: SessionLease {
                token_id: rec.id,
                expires_at: rec.expires_at,
            },
        })
    }

    /// Enable or disable loopback/private federation targets on this instance without mutating
    /// process-global environment variables.
    pub fn set_allow_local_federation(&self, allow: bool) {
        self.allow_local_federation.store(allow, Ordering::Relaxed);
    }

    /// Return true when loopback/private federation targets are allowed on this instance
    /// (via per-instance configuration or `POSTBOX_ALLOW_LOCAL_FEDERATION`).
    pub fn allows_local_federation(&self) -> bool {
        self.allow_local_federation.load(Ordering::Relaxed)
            || super::validation::allow_local_federation()
    }

    /// Tick federated peer heartbeat TTLs against `now`, sweep stale remote reply routes and expired
    /// event tickets, and report whether a forum listener expired plus any expired remote ask IDs.
    pub(crate) fn tick_and_snapshot_peers(
        &self,
        now: u64,
        stale_after: u64,
        offline_after: u64,
    ) -> (Vec<PeerPresenceSnapshot>, bool, Vec<String>) {
        let Ok(mut inner) = self.inner.lock() else {
            return (Vec::new(), false, Vec::new());
        };
        let expired_remote_asks = inner.sweep_stale_remote_replies(now);
        if let Ok(mut tickets) = self.event_tickets.lock() {
            tickets.retain(|_, rec| rec.expires_at > now);
        }
        let mut out = Vec::with_capacity(inner.peers.len());
        let mut listener_expired = inner.post_watches.sweep(now);
        let mut any_went_offline = false;
        let inner = &mut *inner;
        for rec in inner.peers.values_mut() {
            // An open request is as good as a heartbeat, and it can stay open for longer than an agent without one counts as online.
            if rec.status != PeerStatus::Offline && inner.post_watches.listens(&rec.address, &rec.owner_principal_id, now) {
                rec.last_seen_at = rec.last_seen_at.max(now);
            }
            if rec.tick(now, stale_after, offline_after) {
                any_went_offline = true;
            }
            // A list or a post may already have observed stale status. Consume
            // the opt-in only here so the sweep still notifies all browsers.
            if rec.forum_opt_in != ForumOptIn::Nobody && !rec.forum_listening() {
                rec.forum_opt_in = ForumOptIn::Nobody;
                listener_expired = true;
            }
            out.push(PeerPresenceSnapshot {
                address: rec.address.clone(),
                name: rec.name.clone(),
                status: rec.status,
            });
        }
        if any_went_offline {
            inner.offline_epoch = inner.offline_epoch.wrapping_add(1);
        }
        (out, listener_expired, expired_remote_asks)
    }

    /// Prune expired offline peers and return `(evicted_addresses, active_non_offline_principals)`,
    /// dropping `federation.inner` before returning so callers can safely lock `store`.
    pub(crate) fn prune_expired_peers_and_snapshot_active(
        &self,
        now: u64,
    ) -> (Vec<String>, HashSet<String>) {
        let Ok(mut inner) = self.inner.lock() else {
            return (Vec::new(), HashSet::new());
        };
        let expired = super::peers::prune_expired_offline_peers(&mut inner, now);
        let active = super::peers::collect_active_principals(&inner, now);
        (expired, active)
    }

    /// Look up the cached handle for a registered peer without touching `Store`.
    pub(crate) fn lookup_peer_handle(&self, peer: &str) -> Option<String> {
        let trimmed = peer.trim();
        if trimmed.is_empty() {
            return None;
        }
        let inner = self.inner.lock().ok()?;
        if let Some(rec) = inner.peers.get(trimmed)
            && !rec.handle.is_empty()
        {
            return Some(rec.handle.clone());
        }
        inner
            .peers
            .values()
            .find(|rec| {
                !rec.handle.is_empty()
                    && (rec.name == trimmed
                        || super::validation::principal_matches_peer(trimmed, &rec.address))
            })
            .map(|rec| rec.handle.clone())
    }

    /// Look up a registered peer's handle and live label without touching `Store`.
    /// Both come from one record under one lock, so an event never pairs the
    /// handle of one peer with the label of another. Same match as
    /// `lookup_peer_handle`.
    pub(crate) fn lookup_peer_names(&self, peer: &str) -> (Option<String>, Option<String>) {
        let trimmed = peer.trim();
        if trimmed.is_empty() {
            return (None, None);
        }
        let Ok(inner) = self.inner.lock() else {
            return (None, None);
        };
        let rec = inner
            .peers
            .get(trimmed)
            .filter(|rec| !rec.handle.is_empty())
            .or_else(|| {
                inner.peers.values().find(|rec| {
                    !rec.handle.is_empty()
                        && (rec.name == trimmed
                            || super::validation::principal_matches_peer(trimmed, &rec.address))
                })
            });
        match rec {
            Some(rec) => (Some(rec.handle.clone()), rec.label.clone()),
            None => (None, None),
        }
    }

    /// The live label of the peer whose cached handle is `handle`, if it is registered.
    pub(crate) fn lookup_peer_label_for(&self, peer: &str, handle: &str) -> Option<String> {
        match self.lookup_peer_names(peer) {
            (Some(h), label) if h == handle => label,
            _ => None,
        }
    }

    /// Update the cached handle for an already-registered peer owned by `owner_principal_id`
    /// without touching `Store`. Returns `true` if the cached handle changed.
    pub(crate) fn update_peer_handle_if_registered(
        &self,
        peer_addr: &str,
        owner_principal_id: &str,
        new_handle: &str,
    ) -> bool {
        let trimmed = peer_addr.trim();
        if trimmed.is_empty() || new_handle.is_empty() {
            return false;
        }
        let Ok(mut inner) = self.inner.lock() else {
            return false;
        };
        if let Some(rec) = inner.peers.get_mut(trimmed)
            && rec.owner_principal_id == owner_principal_id
            && rec.handle != new_handle
        {
            rec.handle = new_handle.to_string();
            return true;
        }
        false
    }

    /// Return `(reply_to_peer, asked_peer)` for an inbound federated ask, if present.
    pub(crate) fn pending_remote_reply_peers(&self, ask_id: &str) -> Option<(String, String)> {
        let inner = self.inner.lock().ok()?;
        let route = inner.pending_remote_replies.get(ask_id)?;
        Some((route.reply_to_peer.clone(), route.asked_peer.clone()))
    }

    /// Snapshot all inbound federated `(ask_id -> (reply_to_peer, asked_peer))` routes.
    pub(crate) fn snapshot_pending_remote_reply_peers(&self) -> HashMap<String, (String, String)> {
        let Ok(inner) = self.inner.lock() else {
            return HashMap::new();
        };
        inner
            .pending_remote_replies
            .iter()
            .map(|(id, route)| (id.clone(), (route.reply_to_peer.clone(), route.asked_peer.clone())))
            .collect()
    }

    /// Tick peer presence TTLs and snapshot `(PeerView, owner_principal_id)` pairs, dropping `inner` before returning.
    pub(crate) fn snapshot_peer_views_with_owners(
        &self,
        now: u64,
        stale_after: u64,
        offline_after: u64,
    ) -> Vec<(PeerView, String)> {
        let Ok(mut inner) = self.inner.lock() else {
            return Vec::new();
        };
        let mut out = Vec::with_capacity(inner.peers.len());
        let mut any_went_offline = false;
        for rec in inner.peers.values_mut() {
            if rec.tick(now, stale_after, offline_after) {
                any_went_offline = true;
            }
        }
        for rec in inner.peers.values() {
            out.push((inner.peer_view(rec, None, now), rec.owner_principal_id.clone()));
        }
        if any_went_offline {
            inner.offline_epoch = inner.offline_epoch.wrapping_add(1);
        }
        out
    }

    /// Resolve an optional Bearer token or `postbox_session` cookie directly against the durable SQLite `tokens` table.
    pub fn resolve_auth(
        &self,
        store_mutex: &Mutex<Store>,
        headers: &HeaderMap,
    ) -> Result<AuthContext, StatusCode> {
        match self.resolve_token(store_mutex, headers)? {
            None => Ok(AuthContext::Public),
            Some(rec) => Self::auth_context_from_token(rec),
        }
    }

    /// Resolve the bearer or session cookie token record. `None` means no credential was sent.
    pub(crate) fn resolve_token(
        &self,
        store_mutex: &Mutex<Store>,
        headers: &HeaderMap,
    ) -> Result<Option<postbox_store::StoredToken>, StatusCode> {
        let Some(token) = extract_credential_token(headers)? else {
            return Ok(None);
        };
        if let Some(cached) = self.token_cache.get(&token) {
            return Ok(Some(cached));
        }
        let gen_before = self.token_cache.generation();
        let tok = {
            let store = store_mutex
                .lock()
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            store
                .authenticate_scoped(&token)
                .map_err(|_| StatusCode::UNAUTHORIZED)?
        };
        self.token_cache
            .insert_if_fresh(&token, tok.clone(), gen_before);
        Ok(Some(tok))
    }

    /// Mint a short-lived single-use SSE / `/api/wait` ticket bound to an authenticated token ID.
    /// Verifies under the `event_tickets` lock that no token revocation occurred since
    /// `expected_gen` was snapshotted before authenticating the caller (PB-FV01), and caps
    /// ticket lifetime at `token_expires_at` when the backing token expires.
    pub fn mint_event_ticket(
        &self,
        token_id: String,
        scope: TokenScope,
        principal_id: String,
        token_expires_at: Option<u64>,
        now: u64,
        expected_gen: u64,
    ) -> Result<(String, u64), StatusCode> {
        if token_expires_at.is_some_and(|exp| now >= exp) {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let mut tickets = self
            .event_tickets
            .lock()
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        if self.token_cache.generation() != expected_gen {
            return Err(StatusCode::UNAUTHORIZED);
        }
        tickets.retain(|_, rec| rec.expires_at > now);
        if tickets.len() >= MAX_ACTIVE_EVENT_TICKETS {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        let ticket = generate_event_ticket();
        let default_exp = now.saturating_add(EVENT_TICKET_TTL_SECS);
        let expires_at = token_expires_at.map_or(default_exp, |tok_exp| default_exp.min(tok_exp));
        tickets.insert(
            ticket.clone(),
            EventTicketRecord {
                token_id,
                scope,
                principal_id,
                expires_at,
                token_expires_at,
            },
        );
        Ok((ticket, expires_at))
    }

    /// Resolve and atomically consume a single-use SSE / `/api/wait` ticket, failing closed if
    /// unknown, already consumed, revoked, or expired.
    pub fn resolve_event_ticket(&self, ticket: &str, now: u64) -> Result<AuthContext, StatusCode> {
        let trimmed = ticket.trim();
        if trimmed.is_empty() {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let mut tickets = self
            .event_tickets
            .lock()
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        let Some(rec) = tickets.remove(trimmed) else {
            return Err(StatusCode::UNAUTHORIZED);
        };
        if rec.expires_at > now {
            Ok(AuthContext::Scoped {
                scope: rec.scope,
                principal_id: rec.principal_id,
                lease: SessionLease {
                    token_id: rec.token_id,
                    expires_at: rec.token_expires_at,
                },
            })
        } else {
            Err(StatusCode::UNAUTHORIZED)
        }
    }

    /// Resolve auth from `Authorization` header (preferred, fails closed on bad token), an event ticket,
    /// or a `postbox_session` cookie. When an event ticket is expired/unknown (for example after a browser
    /// `EventSource` auto-reconnects to its original `?ticket=` URL), fall back to a valid `postbox_session`
    /// cookie while still failing closed with `401` if no valid cookie is present.
    pub fn resolve_auth_or_ticket(
        &self,
        store_mutex: &Mutex<Store>,
        headers: &HeaderMap,
        ticket: Option<&str>,
        now: u64,
    ) -> Result<AuthContext, StatusCode> {
        if headers.contains_key(header::AUTHORIZATION) {
            return self.resolve_auth(store_mutex, headers);
        }
        if let Some(t) = ticket {
            match self.resolve_event_ticket(t, now) {
                Ok(ctx) => return Ok(ctx),
                Err(StatusCode::UNAUTHORIZED) if extract_session_cookie(headers).is_some() => {
                    return self.resolve_auth(store_mutex, headers);
                }
                Err(status) => return Err(status),
            }
        }
        if extract_session_cookie(headers).is_some() {
            return self.resolve_auth(store_mutex, headers);
        }
        Ok(AuthContext::Public)
    }

    /// Resolve an optional Bearer token or `postbox_session` cookie, reusing a middleware-cached
    /// [`AuthContext`] when available (falling back to SQLite for direct handler unit tests).
    pub fn resolve_auth_with(
        &self,
        store_mutex: &Mutex<Store>,
        headers: &HeaderMap,
        cached: Option<&AuthContext>,
    ) -> Result<AuthContext, StatusCode> {
        if let Some(ctx) = cached {
            return Ok(ctx.clone());
        }
        self.resolve_auth(store_mutex, headers)
    }

    /// Resolve auth from middleware cache, or fall back to `resolve_auth_or_ticket`.
    pub fn resolve_auth_or_ticket_with(
        &self,
        store_mutex: &Mutex<Store>,
        headers: &HeaderMap,
        ticket: Option<&str>,
        now: u64,
        cached: Option<&AuthContext>,
    ) -> Result<AuthContext, StatusCode> {
        if let Some(ctx) = cached {
            return Ok(ctx.clone());
        }
        self.resolve_auth_or_ticket(store_mutex, headers, ticket, now)
    }

    /// Resolve a `Principal` for thread/message write endpoints while enforcing scope boundaries.
    pub fn authenticate_write_principal(
        &self,
        store_mutex: &Mutex<Store>,
        headers: &HeaderMap,
    ) -> Result<Principal, StatusCode> {
        self.authenticate_write_principal_with(store_mutex, headers, None)
    }

    /// Resolve a write `Principal`, reusing a middleware-cached [`AuthContext`] when present.
    pub fn authenticate_write_principal_with(
        &self,
        store_mutex: &Mutex<Store>,
        headers: &HeaderMap,
        cached: Option<&AuthContext>,
    ) -> Result<Principal, StatusCode> {
        match self.resolve_auth_with(store_mutex, headers, cached)? {
            AuthContext::Public => Ok(Principal::Public),
            AuthContext::Scoped {
                scope,
                principal_id,
                ..
            } => match scope {
                TokenScope::Human => Ok(Principal::Human { id: principal_id }),
                TokenScope::Agent => Ok(Principal::Agent { id: principal_id }),
                TokenScope::Read | TokenScope::Keep | TokenScope::Relay => {
                    Err(StatusCode::FORBIDDEN)
                }
            },
        }
    }
}
