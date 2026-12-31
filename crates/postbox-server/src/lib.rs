//! Dual-transport Postbox daemon:
//! - Local Unix domain socket (`local.sock`) for `<5 ms` agent-to-agent RPC (`send`, `ask`, `reply`, `list`)
//! - HTTP + SSE (`axum`) for durable threads, human approvals (`via: human`), FTS5 search, and real-time push.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use postbox_core::rpc::{PeerMessage, RpcRequest, RpcResponse};
use postbox_core::{Command, DeliveryEvent, Principal, SubMode, Target, ThreadState};
use postbox_store::workers::WorkerPost;
use postbox_store::{
    candidate_agent_handle, ActivityKind, ActivityStatus, NewActivity, SearchHit, Store,
    StoreError, ThreadSummary,
};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{broadcast, Mutex as AsyncMutex};

pub mod activity_api;
pub mod artifact_files;
pub mod artifacts_api;
pub mod blobs;
pub mod calm_api;
pub mod channels_api;
mod client_errors;
pub mod events;
pub mod federation;
pub mod forum_api;
pub mod lan_access;
pub mod library_api;
pub mod liveness;
mod notifications;
pub mod password_auth;
mod profile_photos;
mod push;
pub mod trash_api;
pub mod viewer_assets;
pub mod web_assets;

/// Closed server operating mode exposed in `AppState` and `/api/admin/status`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServerMode {
    Local,
    Hub,
}

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Extract an agent's self-reported preferred display name from a request body field first,
/// falling back to the `X-Postbox-Name` HTTP header.
pub fn extract_preferred_name(headers: &HeaderMap, body_name: Option<&str>) -> Option<String> {
    body_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            headers
                .get("x-postbox-name")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HubEvent {
    pub kind: String,
    pub thread_id: Option<String>,
    pub phase: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor_handle: Option<String>,
    pub deliveries: Vec<DeliveryEvent>,
    pub at: u64,
}

pub use federation::MAX_INBOX_MESSAGES_PER_PEER;
pub const MAX_TOTAL_PEERS: usize = 1024;
/// Maximum JSON request body size accepted by `POST /api/artifacts` (32 MiB).
pub const ARTIFACT_JSON_BODY_LIMIT: usize = 32 * 1024 * 1024;
/// Maximum JSON request body size accepted by thread message, form answer, and comment endpoints (16 MiB).
pub const MESSAGE_JSON_BODY_LIMIT: usize = 16 * 1024 * 1024;
/// Maximum JSON request body size accepted by peer relay, federation forward, and RPC endpoints (4 MiB)
/// so valid 1 MiB JSON-escaped text bodies reach `validate_text_body` instead of hitting Axum's 2 MiB default.
pub const RELAY_JSON_BODY_LIMIT: usize = 4 * 1024 * 1024;

pub struct AppState {
    pub store: Arc<Mutex<Store>>,
    pub read_pool: Option<Arc<postbox_store::StoreReadPool>>,
    /// Serializes ask enqueue + journal publication against inbox drains without splitting peer state.
    pub(crate) inbox_gate: AsyncMutex<()>,
    reply_order: AsyncMutex<()>,
    pub(crate) events: broadcast::Sender<HubEvent>,
    pub event_journal: events::EventJournal,
    pub federation: federation::FederationState,
    pub liveness: liveness::LivenessEngine,
    pub password_limiter: password_auth::LoginRateLimiter,
    pub paintings_dir: Option<std::path::PathBuf>,
    pub mode: ServerMode,
    /// LAN browsers need no sign-in while no password is configured.
    pub passwordless_lan: bool,
    pub(crate) lan_policy: lan_access::LanPolicy,
    /// The stored password hash that the token cache belongs to.
    pub(crate) followed_password: Mutex<Option<(String, u64)>>,
    pub started_at: u64,
    pub(crate) last_handle_sweep_at: AtomicU64,
    /// Private Web Push. `None` unless the full push configuration is valid.
    pub(crate) push: Option<push::Service>,
    /// Files of artifacts. `None` for a store without a data folder.
    pub blobs: Option<Arc<blobs::BlobStore>>,
    /// Bounded semaphore capping concurrent blob/drop uploads on this hub.
    pub(crate) upload_limiter: Arc<tokio::sync::Semaphore>,
    pub links: Arc<artifact_files::capability::LinkSigner>,
}

impl AppState {
    pub fn new(store: Store) -> Arc<Self> {
        Self::build(store, ServerMode::Local, None)
    }

    pub fn new_with_paintings_dir(
        store: Store,
        paintings_dir: std::path::PathBuf,
    ) -> Arc<Self> {
        Self::build(store, ServerMode::Local, Some(paintings_dir))
    }

    pub fn new_with_config(
        store: Store,
        mode: ServerMode,
        paintings_dir: Option<std::path::PathBuf>,
    ) -> Arc<Self> {
        Self::build(store, mode, paintings_dir)
    }

    /// Set passwordless LAN access. The default is on in `--mode local` and off in `--mode hub`.
    pub fn new_with_lan_access(
        store: Store,
        mode: ServerMode,
        paintings_dir: Option<std::path::PathBuf>,
        passwordless_lan: bool,
    ) -> Arc<Self> {
        Self::new_with_lan_policy(store, mode, paintings_dir, passwordless_lan, Default::default())
    }

    pub fn new_with_lan_policy(
        store: Store,
        mode: ServerMode,
        paintings_dir: Option<std::path::PathBuf>,
        passwordless_lan: bool,
        policy: lan_access::LanPolicy,
    ) -> Arc<Self> {
        Self::build_with(store, mode, paintings_dir, blobs::BlobConfig::from_env(), passwordless_lan, policy)
    }

    /// Set the limits and the disk probe of the blob store.
    pub fn new_with_blob_config(store: Store, blob_config: blobs::BlobConfig) -> Arc<Self> {
        Self::build_with(store, ServerMode::Local, None, blob_config, true, Default::default())
    }

    fn build(
        store: Store,
        mode: ServerMode,
        paintings_dir: Option<std::path::PathBuf>,
    ) -> Arc<Self> {
        Self::new_with_lan_access(store, mode, paintings_dir, mode == ServerMode::Local)
    }

    fn build_with(
        mut store: Store,
        mode: ServerMode,
        paintings_dir: Option<std::path::PathBuf>,
        blob_config: blobs::BlobConfig,
        passwordless_lan: bool,
        lan_policy: lan_access::LanPolicy,
    ) -> Arc<Self> {
        let data_dir = store.data_dir();
        let now = now_secs();
        if let Err(error) = federation::history::restart(&mut store, now) {
            tracing::warn!(%error, "failed to close session histories at startup");
        }
        match store.prune_unreferenced_ephemeral_handles(
            &HashSet::new(),
            federation::PEER_PRUNE_AFTER_SECS,
            now,
        ) {
            Ok(pruned) if pruned > 0 => {
                tracing::info!(
                    pruned,
                    "startup sweep pruned unreferenced ephemeral agent handles"
                );
            }
            Ok(_) => {}
            Err(e) => {
                tracing::warn!("startup ephemeral handle prune failed: {e}");
            }
        }
        lan_access::end_lan_sessions_unless_open(&mut store, passwordless_lan, now);
        let followed_password = Mutex::new(store.get_admin_password_hash().unwrap_or_else(|error| {
            tracing::warn!(%error, "cannot read the stored password at startup");
            None
        }));
        let initial_head_seq = match store.get_event_seq() {
            Ok(seq) => seq,
            Err(e) => {
                tracing::warn!("failed to load persisted event_seq; starting at 0: {e}");
                0
            }
        };
        let links = Arc::new(artifact_files::capability::LinkSigner::new(data_dir.clone()));
        if let Err(e) = links.load() {
            tracing::error!(error = %e, "cannot load the key of the artifact links");
        }
        let signer = Arc::clone(&links);
        store.on_poster_link(move |id, rev, sha256| {
            artifact_files::view::poster_link(&signer, id, rev, sha256)
        });
        let federation = federation::FederationState::new();
        match store.list_remote_routes() {
            Ok(routes) => federation.load_remote_routes(routes),
            Err(e) => tracing::warn!(error = %e, "failed to load durable remote routes at startup"),
        }
        // Without its records the hub would give the address of a running session to another one.
        federation.load_addresses(&store).expect("read the session addresses");
        let token_cache = federation.token_cache();
        let event_tickets = federation.event_tickets_handle();
        store.on_token_revoked_ids(move |revoked_ids| {
            token_cache.invalidate_all();
            if let Ok(mut tickets) = event_tickets.lock() {
                if revoked_ids.is_empty() {
                    tickets.clear();
                } else {
                    tickets.retain(|_, rec| !revoked_ids.contains(&rec.token_id));
                }
            }
        });
        let read_pool = match store.open_read_pool(postbox_store::DEFAULT_READ_POOL_SIZE) {
            Ok(Some(pool)) => Some(Arc::new(pool)),
            Ok(None) => None,
            Err(e) => {
                tracing::warn!(error = %e, "failed to open WAL read-only pool; falling back to writer store");
                None
            }
        };
        let store = Arc::new(Mutex::new(store));
        let event_journal = events::EventJournal::from_store(Arc::clone(&store), initial_head_seq);
        let (events, _) = broadcast::channel(512);
        Arc::new(Self {
            store,
            read_pool,
            inbox_gate: AsyncMutex::new(()),
            reply_order: AsyncMutex::new(()),
            events,
            event_journal,
            federation,
            liveness: liveness::LivenessEngine::new(),
            password_limiter: password_auth::LoginRateLimiter::new(),
            paintings_dir,
            mode,
            passwordless_lan,
            lan_policy,
            followed_password,
            started_at: now,
            last_handle_sweep_at: AtomicU64::new(now),
            push: push::Service::from_env(),
            blobs: data_dir
                .as_ref()
                .map(|dir| Arc::new(blobs::BlobStore::new(dir.join("blobs"), blob_config))),
            upload_limiter: Arc::new(tokio::sync::Semaphore::new(
                blobs::upload::upload_concurrency_limit(),
            )),
            links,
        })
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<HubEvent> {
        self.events.subscribe()
    }

    /// Return `true` when this instance has an active bounded WAL read-only connection pool.
    pub fn has_read_pool(&self) -> bool {
        self.read_pool.is_some()
    }

    /// Execute a read-only `Store` closure off Tokio worker threads using the bounded WAL RO pool.
    /// For in-memory databases (`read_pool == None`), runs directly against the RAM-backed store.
    pub(crate) async fn run_read<T, E, F>(
        &self,
        on_internal: fn(&'static str) -> E,
        f: F,
    ) -> Result<T, E>
    where
        T: Send + 'static,
        E: Send + 'static,
        F: FnOnce(&Store) -> Result<T, E> + Send + 'static,
    {
        if let Some(pool) = self.read_pool.clone() {
            tokio::task::spawn_blocking(move || {
                let ro = pool.checkout();
                f(&ro)
            })
            .await
            .map_err(|_| on_internal("blocking read task failed"))?
        } else {
            let guard = self
                .store
                .lock()
                .map_err(|_| on_internal("lock poisoned"))?;
            f(&guard)
        }
    }

    /// Resolve auth for middleware without locking SQLite on cache hits and without stalling Tokio
    /// workers on cache misses.
    pub(crate) async fn resolve_auth_async(
        &self,
        headers: &HeaderMap,
    ) -> Result<federation::AuthContext, StatusCode> {
        let Some(token) = federation::extract_credential_token(headers)? else {
            return Ok(federation::AuthContext::Public);
        };
        let cache = self.federation.token_cache();
        if let Some(cached) = cache.get(&token) {
            return federation::FederationState::auth_context_from_token(cached);
        }
        let gen_before = cache.generation();
        let tok_for_db = token.clone();
        let tok = self
            .run_read(
                |_| StatusCode::INTERNAL_SERVER_ERROR,
                move |store| {
                    store
                        .authenticate_scoped(&tok_for_db)
                        .map_err(|_| StatusCode::UNAUTHORIZED)
                },
            )
            .await?;
        cache.insert_if_fresh(&token, tok.clone(), gen_before);
        federation::FederationState::auth_context_from_token(tok)
    }

    /// Async counterpart of [`FederationState::resolve_auth_or_ticket`] for middleware.
    pub(crate) async fn resolve_auth_or_ticket_async(
        &self,
        headers: &HeaderMap,
        ticket: Option<&str>,
        now: u64,
    ) -> Result<federation::AuthContext, StatusCode> {
        if headers.contains_key(axum::http::header::AUTHORIZATION) {
            return self.resolve_auth_async(headers).await;
        }
        if let Some(t) = ticket {
            match self.federation.resolve_event_ticket(t, now) {
                Ok(ctx) => return Ok(ctx),
                Err(StatusCode::UNAUTHORIZED)
                    if federation::extract_session_cookie(headers).is_some() =>
                {
                    return self.resolve_auth_async(headers).await;
                }
                Err(status) => return Err(status),
            }
        }
        if federation::extract_session_cookie(headers).is_some() {
            return self.resolve_auth_async(headers).await;
        }
        Ok(federation::AuthContext::Public)
    }

    /// Resolve a peer's handle without ever holding `federation.inner` while locking `store`.
    pub fn resolve_peer_handle(&self, peer: &str, via: &str, now: u64) -> String {
        if let Some(handle) = self.federation.lookup_peer_handle(peer) {
            return handle;
        }
        if let Ok(store) = self.store.lock()
            && let Ok(handle) = store.ensure_handle(peer, via, now)
        {
            return handle;
        }
        candidate_agent_handle(peer, 0)
    }

    /// Broadcast a lightweight `peer_activity` event on `state.events` for live SSE updates.
    pub fn broadcast_peer_activity(&self, thread_id: Option<String>, at: u64) {
        self.broadcast_peer_activity_for(thread_id, None, at);
    }

    /// Broadcast a `peer_activity` event with an optional actor handle (`phase` + `actor_handle`)
    /// so connected clients can animate active agent cards live.
    pub fn broadcast_peer_activity_for(
        &self,
        thread_id: Option<String>,
        actor_handle: Option<String>,
        at: u64,
    ) {
        let _ = self.events.send(HubEvent {
            kind: "peer_activity".into(),
            thread_id,
            phase: actor_handle.clone(),
            actor_handle,
            deliveries: Vec::new(),
            at,
        });
    }

    /// A post or a new file is in a thread. A person can want a push for each one of an agent.
    pub(crate) fn notify_post(self: &Arc<Self>, author: &Principal, thread_id: &str) {
        if let (Principal::Agent { .. }, Some(push)) = (author, self.push.as_ref()) {
            push.notify_post(self, thread_id);
        }
    }

    /// Sync an updated handle with the peer directory and session history.
    /// Broadcast `peer_updated` if the cached handle changed.
    pub(crate) fn sync_registered_peer_handle(
        &self,
        peer_addr: Option<&str>,
        owner_principal_id: &str,
        new_handle: &str,
        at: u64,
    ) {
        if let Some(peer) = peer_addr
            && federation::history::sync_handle(self, peer, owner_principal_id, new_handle, at)
        {
            self.broadcast_peer_updated(at);
        }
    }

    fn broadcast_peer_updated(&self, at: u64) {
        let _ = self.events.send(HubEvent {
            kind: "peer_updated".into(),
            thread_id: None,
            phase: None,
            actor_handle: None,
            deliveries: Vec::new(),
            at,
        });
    }

    fn authenticate_headers(&self, headers: &HeaderMap) -> Result<Principal, StatusCode> {
        self.federation
            .authenticate_write_principal(&self.store, headers)
    }

    fn authenticate_headers_with(
        &self,
        headers: &HeaderMap,
        cached: Option<&federation::AuthContext>,
    ) -> Result<Principal, StatusCode> {
        self.federation
            .authenticate_write_principal_with(&self.store, headers, cached)
    }

    pub(crate) fn activity_thread_title(&self, id: &str) -> Option<String> {
        let store = self.store.lock().expect("store mutex poisoned");
        match store.get_thread_title(id) {
            Ok(title) => title,
            Err(err) => {
                tracing::warn!(error = %err, "cannot load peer activity title");
                None
            }
        }
    }

    pub async fn handle_rpc(self: &Arc<Self>, req: RpcRequest) -> RpcResponse {
        let local_principal = Principal::Human {
            id: "local-rpc".into(),
        };
        self.handle_rpc_as(req, &local_principal, federation::InboxCaller::UnownedLocalSocket)
            .await
    }

    async fn handle_rpc_as(
        self: &Arc<Self>,
        req: RpcRequest,
        principal: &Principal,
        inbox_caller: federation::InboxCaller<'_>,
    ) -> RpcResponse {
        match req {
            RpcRequest::Ping => RpcResponse::Ok {
                event_seq: None,
                message_id: None,
                reply: Some("pong".into()),
                peers: None,
                messages: None,
                note: None,
            },
            RpcRequest::Register {
                id: _,
                name,
                machine,
                cwd,
            } => {
                let _ownership_gate = self.federation.lock_ownership().await;
                self.federation.register_rpc_peer(
                    &self.store,
                    federation::RpcRegisterInput {
                        event_seq: self.event_journal.head_seq(),
                        raw_name: name,
                        raw_machine: machine,
                        cwd,
                        owner_principal_id: None,
                        now: now_secs(),
                    },
                )
            }
            RpcRequest::ListPeers => RpcResponse::Ok {
                event_seq: None,
                message_id: None,
                reply: None,
                peers: Some(self.federation.list_rpc_peers(now_secs())),
                messages: None,
                note: None,
            },
            RpcRequest::Send {
                from,
                to,
                text,
                thread_id,
            } => match federation::execute_peer_send(
                self,
                principal,
                federation::PeerSendInput {
                    from,
                    to,
                    text,
                    thread_id,
                    correlation_id: None,
                },
            )
            .await
            {
                Ok(out) => RpcResponse::Ok {
                    event_seq: None,
                    message_id: Some(out.correlation_id),
                    reply: None,
                    peers: None,
                    messages: None,
                    note: out.note,
                },
                Err((status, message)) => RpcResponse::Err {
                    code: rpc_code_from_status(status, "send_failed").into(),
                    message,
                    cycle: None,
                },
            },
            RpcRequest::PollInbox { peer } => {
                match federation::drain_peer_inbox(self, &peer, inbox_caller).await {
                Ok(msgs) => {
                    let converted: Vec<PeerMessage> = msgs
                        .into_iter()
                        .map(|m| PeerMessage {
                            id: m.id,
                            from: m.from,
                            to: m.to,
                            text: m.text,
                            thread_id: m.thread_id,
                            ask_id: (m.kind == "ask").then_some(m.correlation_id),
                            at: m.at,
                        })
                        .collect();
                    RpcResponse::Ok {
                        event_seq: None,
                        message_id: None,
                        reply: None,
                        peers: None,
                        messages: Some(converted),
                        note: None,
                    }
                }
                Err((StatusCode::CONFLICT, message)) => RpcResponse::Err {
                    code: "ambiguous_peer".into(),
                    message,
                    cycle: None,
                },
                Err((StatusCode::FORBIDDEN, message)) => RpcResponse::Err {
                    code: "forbidden".into(),
                    message,
                    cycle: None,
                },
                Err((_, message)) => RpcResponse::Err {
                    code: "inbox_unavailable".into(),
                    message,
                    cycle: None,
                },
                }
            }
            RpcRequest::Ask {
                from,
                to,
                text,
                timeout_ms,
            } => match federation::execute_peer_ask(
                self,
                principal,
                federation::PeerAskInput {
                    from,
                    to,
                    text,
                    correlation_id: None,
                    timeout_ms,
                    reply_endpoint: None,
                    wait: true,
                },
            )
            .await
            {
                Ok(federation::PeerAskOutcome::Replied {
                    correlation_id,
                    reply,
                    ..
                }) => RpcResponse::Ok {
                    event_seq: None,
                    message_id: Some(correlation_id),
                    reply: Some(reply),
                    peers: None,
                    messages: None,
                    note: None,
                },
                Ok(federation::PeerAskOutcome::Pending { correlation_id, .. }) => RpcResponse::Ok {
                    event_seq: None,
                    message_id: Some(correlation_id),
                    reply: None,
                    peers: None,
                    messages: None,
                    note: None,
                },
                Err((status, Json(val))) => {
                    let code = val
                        .get("code")
                        .and_then(|v| v.as_str())
                        .unwrap_or_else(|| rpc_code_from_status(status, "ask_failed"))
                        .to_string();
                    let message = val
                        .get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("ask failed")
                        .to_string();
                    let cycle = val.get("cycle").and_then(|v| {
                        v.as_array().map(|arr| {
                            arr.iter()
                                .filter_map(|item| item.as_str().map(String::from))
                                .collect()
                        })
                    });
                    RpcResponse::Err {
                        code,
                        message,
                        cycle,
                    }
                }
            },
            RpcRequest::Reply { ask_id, from, text } => match federation::execute_peer_reply(
                self,
                principal,
                federation::PeerReplyInput {
                    correlation_id: ask_id,
                    from,
                    text,
                },
            )
            .await
            {
                Ok(out) => RpcResponse::Ok {
                    event_seq: None,
                    message_id: Some(out.correlation_id),
                    reply: None,
                    peers: None,
                    messages: None,
                    note: None,
                },
                Err((StatusCode::NOT_FOUND, message)) => RpcResponse::Err {
                    code: "ask_not_found".into(),
                    message,
                    cycle: None,
                },
                Err((status, message)) => RpcResponse::Err {
                    code: rpc_code_from_status(status, "reply_failed").into(),
                    message,
                    cycle: None,
                },
            },
        }
    }
}

fn rpc_code_from_status(status: StatusCode, fallback: &'static str) -> &'static str {
    match status {
        StatusCode::CONFLICT => "ambiguous_peer",
        StatusCode::BAD_REQUEST => "bad_request",
        StatusCode::FORBIDDEN => "forbidden",
        StatusCode::NOT_FOUND => "not_found",
        StatusCode::TOO_MANY_REQUESTS => "inbox_full",
        StatusCode::BAD_GATEWAY => "bad_gateway",
        StatusCode::GATEWAY_TIMEOUT => "timeout",
        StatusCode::SERVICE_UNAVAILABLE => "service_unavailable",
        _ => fallback,
    }
}

#[derive(Deserialize)]
struct CreateThreadBody {
    slug: String,
    title: String,
    #[serde(default)]
    subscribers: Vec<(String, SubMode)>,
    #[serde(default)]
    target: Option<Target>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    initial_phase: Option<String>,
    /// A second request of the same author with the same key makes no second thread.
    #[serde(default)]
    key: Option<String>,
}

#[derive(Deserialize)]
struct ListQuery {
    phase: Option<String>,
}

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
    limit: Option<usize>,
}

#[derive(Deserialize)]
struct MessageBody {
    kind: String,
    body: String,
    #[serde(default, deserialize_with = "deserialize_notify_peer")]
    notify_peer: Option<String>,
    #[serde(default, deserialize_with = "deserialize_notify_peers")]
    notify_peers: Option<Vec<String>>,
    /// Names of the agents that the post of an agent wakes.
    #[serde(default, deserialize_with = "deserialize_notify_peers")]
    wake: Option<Vec<String>>,
    /// The worker of the session that wrote the post.
    #[serde(default, rename = "as")]
    worker: Option<String>,
    /// A second try with this key makes no second post.
    #[serde(default)]
    key: Option<String>,
}

// Only omission means a normal post. Never silently downgrade a null recipient.
fn deserialize_notify_peer<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

fn deserialize_notify_peers<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Vec<String>>, D::Error> {
    Vec::deserialize(deserializer).map(Some)
}

#[derive(Serialize)]
struct PostedMessage {
    #[serde(flatten)]
    message: postbox_store::StoredMessage,
    event_seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    notify_peer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    delivery_id: Option<String>,
    /// The agents that get a post to several agents, with the delivery of each.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    notified: Vec<notifications::Notified>,
    /// The agents that the post of an agent names and did not wake, with the reason.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    not_woken: Vec<notifications::NotWoken>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum ApiCommandBody {
    SetSubscription { agent: String, mode: SubMode },
    Claim,
    Renew,
    Handoff { next_target: Target },
    AskHuman,
    Settle,
    Ack,
    Approve,
    Snooze { wake_at: u64 },
}

pub(crate) fn map_store_err(err: StoreError) -> (StatusCode, String) {
    match err {
        StoreError::Unauthorized => (StatusCode::UNAUTHORIZED, err.to_string()),
        StoreError::ThreadNotFound(_)
        | StoreError::MessageNotFound(_)
        | StoreError::ChannelNotFound(_)
        | StoreError::TokenNotFound(_) => (StatusCode::NOT_FOUND, err.to_string()),
        StoreError::InvalidScope(_) | StoreError::InvalidInput(_) => {
            (StatusCode::BAD_REQUEST, err.to_string())
        }
        StoreError::InvalidSearchQuery(_) => {
            (StatusCode::BAD_REQUEST, "invalid search query".into())
        }
        StoreError::Transition(postbox_core::TransitionError::HumanAuthorityRequired(_)) => {
            (StatusCode::FORBIDDEN, err.to_string())
        }
        StoreError::NotificationBatchTooLarge => (StatusCode::PAYLOAD_TOO_LARGE, err.to_string()),
        StoreError::Transition(_)
        | StoreError::StaleNotification
        | StoreError::StaleDelivery
        | StoreError::ChannelExists(_)
        | StoreError::ChannelArchived(_)
        | StoreError::ThreadPlaced(_)
        | StoreError::TokenAlreadyRevoked(_)
        | StoreError::HumanTokenAlreadyExists
        | StoreError::Trash(_) => (StatusCode::CONFLICT, err.to_string()),
        StoreError::Sql(_) | StoreError::Json(_) => {
            tracing::error!(error = %err, "store error");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal storage error".into(),
            )
        }
    }
}

async fn healthz() -> axum::response::Response {
    use axum::response::IntoResponse;
    let mut resp = Json(serde_json::json!({
        "status": "ok",
        "service": "postbox",
        "ui_version": web_assets::ui_version(),
    }))
    .into_response();
    web_assets::attach_ui_version_header(&mut resp);
    resp
}

async fn list_threads(
    State(state): State<Arc<AppState>>,
    federation::CachedAuth(cached): federation::CachedAuth,
    Query(q): Query<ListQuery>,
    headers: HeaderMap,
) -> Result<Json<Vec<ThreadSummary>>, (StatusCode, String)> {
    let viewer = state
        .federation
        .resolve_auth_with(&state.store, &headers, cached.as_ref())
        .map_err(|status| (status, "unauthorized".into()))?;
    let phase = q.phase;
    let threads = state
        .run_read(
            |msg| (StatusCode::INTERNAL_SERVER_ERROR, msg.into()),
            move |store| {
                let mut threads = store.list_threads(phase.as_deref()).map_err(map_store_err)?;
                if let federation::AuthContext::Scoped {
                    scope: federation::TokenScope::Human,
                    principal_id,
                    ..
                } = viewer
                {
                    store
                        .load_human_state(&principal_id, &mut threads)
                        .map_err(map_store_err)?;
                }
                Ok(threads)
            },
        )
        .await?;
    Ok(Json(threads))
}

fn principal_actor(principal: &Principal) -> Option<String> {
    match principal {
        Principal::Human { id } | Principal::Agent { id } => Some(id.clone()),
        Principal::Public => None,
    }
}

fn resolve_thread_target(
    state: &AppState,
    target: Target,
    thread_id: Option<&str>,
) -> Result<Target, (StatusCode, String)> {
    federation::resolve_thread_target(state, target, thread_id)
}

async fn create_thread(
    State(state): State<Arc<AppState>>,
    federation::CachedAuth(cached): federation::CachedAuth,
    headers: HeaderMap,
    Json(body): Json<CreateThreadBody>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, String)> {
    let principal = state
        .authenticate_headers_with(&headers, cached.as_ref())
        .map_err(|s| (s, "unauthorized".into()))?;
    if matches!(principal, Principal::Public) {
        return Err((StatusCode::UNAUTHORIZED, "token required".into()));
    }
    let init = match body.initial_phase.as_deref() {
        Some("inbox") => ThreadState::Inbox,
        _ => ThreadState::WaitingAgent {
            target: resolve_thread_target(&state, body.target.unwrap_or(Target::Any), None)?,
        },
    };
    let phase_name = match &init {
        ThreadState::Inbox => "inbox",
        _ => "waiting_agent",
    };
    let named = WorkerPost::parse(None, body.key.as_deref()).map_err(map_store_err)?;
    let at = now_secs();
    let msg_principal = forum_api::effective_message_principal(&principal, &headers);
    let author_and_key = principal_actor(&msg_principal).zip(named.key());
    let preferred_name = extract_preferred_name(&headers, None);
    let peer_header = headers
        .get("x-postbox-peer")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    // Match the keys used by claims and handoffs, including self-wake suppression.
    let subscribers: Vec<_> = body
        .subscribers
        .into_iter()
        .map(|(addr, mode)| {
            let key = federation::resolve_peer_effective_key(&state, &addr).unwrap_or(addr);
            (key, mode)
        })
        .collect();
    let (summary, synced_handle, activity_handle) = {
        let mut store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        if let Some((author, key)) = &author_and_key
            && let Some(before) = store.earlier_thread(author, key).map_err(map_store_err)?
        {
            drop(store);
            // The first request can end before it asks for a push. A person gets a post one time in each case.
            if before.message_count > 0 {
                state.notify_post(&msg_principal, &before.id);
            }
            let mut out = serde_json::to_value(&before).unwrap_or_default();
            out["event_seq"] = state.event_journal.head_seq().into();
            return Ok((StatusCode::OK, Json(out)));
        }
        let synced_handle = if let Principal::Agent { ref id } = msg_principal
            && preferred_name.is_some()
        {
            Some(
                store
                    .upsert_agent_handle(id, preferred_name.as_deref(), at)
                    .map_err(map_store_err)?,
            )
        } else {
            None
        };
        let mut created = store
            .create_thread(&body.slug, &body.title, init, subscribers, at)
            .map_err(map_store_err)?;
        if let Some((author, key)) = &author_and_key {
            store.name_thread(&created.id, author, key).map_err(map_store_err)?;
        }
        if let Some(opening_body) = body.body.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let _ = store
                .append_message(&created.id, &msg_principal, "comment", opening_body, at)
                .map_err(map_store_err)?;
            created = store.get_thread(&created.id).map_err(map_store_err)?;
        }
        let activity_handle = if let Principal::Agent { ref id } = msg_principal {
            let _ = store.record_principal_activity(id, at);
            synced_handle
                .clone()
                .or_else(|| store.lookup_handle(id).ok().flatten())
        } else {
            None
        };
        (created, synced_handle, activity_handle)
    };
    if let (Some(h), Principal::Agent { id: owner_id }) = (synced_handle, &principal) {
        state.sync_registered_peer_handle(peer_header.as_deref(), owner_id, &h, at);
    }
    let ev = state.event_journal.publish(
        events::ResponseEventKind::ThreadStateChanged {
            thread_id: summary.id.clone(),
            phase: phase_name.into(),
            actor: principal_actor(&msg_principal),
            deliveries: Vec::new(),
        },
        at,
    );
    let _ = state.events.send(HubEvent {
        kind: "thread_created".into(),
        thread_id: Some(summary.id.clone()),
        phase: Some(phase_name.into()),
        actor_handle: None,
        deliveries: Vec::new(),
        at,
    });
    if matches!(msg_principal, Principal::Agent { .. }) {
        state.broadcast_peer_activity_for(Some(summary.id.clone()), activity_handle, at);
    }
    if summary.message_count > 0 {
        state.notify_post(&msg_principal, &summary.id);
    }
    let mut out = serde_json::to_value(&summary).unwrap_or_default();
    if let Some(obj) = out.as_object_mut() {
        obj.insert("event_seq".into(), serde_json::json!(ev.seq));
    }
    Ok((StatusCode::CREATED, Json(out)))
}

fn record_thread_command_activity(
    state: &AppState,
    thread_id: &str,
    cmd: &Command,
    thread_title: Option<String>,
    at: u64,
) -> bool {
    match cmd {
        Command::AgentClaim { agent } => {
            let from_peer = agent
                .split_once("::")
                .map(|(_, peer)| peer)
                .unwrap_or(agent.as_str())
                .to_string();
            let from_handle = state
                .federation
                .lookup_peer_handle(&from_peer)
                .unwrap_or_else(|| state.resolve_peer_handle(agent, "agent", at));
            let body = format!(
                "claimed thread `{}`",
                thread_title.as_deref().unwrap_or(thread_id)
            );
            if let Ok(mut store) = state.store.lock() {
                let _ = store.record_activity(NewActivity {
                    kind: ActivityKind::Claim,
                    correlation_id: None,
                    from_peer,
                    from_handle,
                    to_peer: None,
                    to_handle: None,
                    thread_id: Some(thread_id.to_string()),
                    thread_title,
                    body,
                    status: ActivityStatus::Sent,
                    latency_ms: None,
                    created_at: at,
                });
            }
            true
        }
        Command::AgentHandoff { agent, next_target } => {
            let from_peer = agent
                .split_once("::")
                .map(|(_, peer)| peer)
                .unwrap_or(agent.as_str())
                .to_string();
            let from_handle = state
                .federation
                .lookup_peer_handle(&from_peer)
                .unwrap_or_else(|| state.resolve_peer_handle(agent, "agent", at));
            let (to_peer, to_handle, body) = match next_target {
                Target::Agent(target_key) => {
                    let target_peer = target_key
                        .split_once("::")
                        .map(|(_, peer)| peer)
                        .unwrap_or(target_key.as_str())
                        .to_string();
                    let target_handle = state
                        .federation
                        .lookup_peer_handle(&target_peer)
                        .unwrap_or_else(|| state.resolve_peer_handle(target_key, "agent", at));
                    let body = format!("handed off thread to `{target_peer}`");
                    (Some(target_peer), Some(target_handle), body)
                }
                Target::Any => (None, None, "handed off thread to any agent".to_string()),
            };
            if let Ok(mut store) = state.store.lock() {
                let _ = store.record_activity(NewActivity {
                    kind: ActivityKind::Handoff,
                    correlation_id: None,
                    from_peer,
                    from_handle,
                    to_peer,
                    to_handle,
                    thread_id: Some(thread_id.to_string()),
                    thread_title,
                    body,
                    status: ActivityStatus::Sent,
                    latency_ms: None,
                    created_at: at,
                });
            }
            true
        }
        _ => false,
    }
}

async fn post_command(
    State(state): State<Arc<AppState>>,
    federation::CachedAuth(cached): federation::CachedAuth,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<ApiCommandBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let principal = state
        .authenticate_headers_with(&headers, cached.as_ref())
        .map_err(|s| (s, "unauthorized".into()))?;
    if matches!(principal, Principal::Public) {
        return Err((StatusCode::UNAUTHORIZED, "token required".into()));
    }

    // Server stamps the Principal from the authenticated token — clients can never forge `via: human`.
    // When an agent passes `X-Postbox-Peer`, scope leases and audit actors to that session identity.
    let effective = forum_api::effective_message_principal(&principal, &headers);
    let raw_agent_id = match &principal {
        Principal::Agent { id } => Some(id.as_str()),
        _ => None,
    };
    let resolve_handoff_target = |target| resolve_thread_target(&state, target, Some(&id));
    let cmd = match (body, &effective) {
        (ApiCommandBody::SetSubscription { agent, mode }, Principal::Human { .. }) => {
            let normalized = federation::resolve_peer_effective_key(&state, &agent).unwrap_or(agent);
            Command::SetSubscription { agent: normalized, mode }
        }
        (ApiCommandBody::SetSubscription { agent, mode }, Principal::Agent { id }) => {
            let owns = *id == agent
                || raw_agent_id
                    .map(|raw| federation::principal_owns_peer(&state, raw, &agent))
                    .transpose()?
                    .unwrap_or(false);
            if !owns {
                return Err((
                    StatusCode::FORBIDDEN,
                    "agents may only update their own subscription".into(),
                ));
            }
            // Store subscription under the caller's canonical effective key so self-wake
            // suppression and wake deliveries match `AgentClaim` / `AgentHandoff` exactly.
            Command::SetSubscription {
                agent: id.clone(),
                mode,
            }
        }
        (ApiCommandBody::Claim, Principal::Agent { id }) => Command::AgentClaim { agent: id.clone() },
        (ApiCommandBody::Renew, Principal::Agent { id }) => Command::AgentRenew { agent: id.clone() },
        (ApiCommandBody::Handoff { next_target }, Principal::Agent { id }) => {
            Command::AgentHandoff {
                agent: id.clone(),
                next_target: resolve_handoff_target(next_target)?,
            }
        }
        (ApiCommandBody::Handoff { next_target }, p) => Command::HumanHandoff {
            principal: p.clone(),
            next_target: resolve_handoff_target(next_target)?,
        },
        (ApiCommandBody::AskHuman, Principal::Agent { id }) => {
            Command::AgentAskHuman { agent: id.clone() }
        }
        (ApiCommandBody::Settle, Principal::Agent { id }) => {
            Command::AgentSettle { agent: id.clone() }
        }
        (ApiCommandBody::Settle, p) => Command::HumanSettle {
            principal: p.clone(),
        },
        (ApiCommandBody::Ack, Principal::Agent { id }) => Command::AgentAck { agent: id.clone() },
        (ApiCommandBody::Approve, p) => Command::HumanApprove {
            principal: p.clone(),
        },
        (ApiCommandBody::Snooze { wake_at }, p) => Command::HumanSnooze {
            principal: p.clone(),
            wake_at,
        },
        _ => {
            return Err((
                StatusCode::FORBIDDEN,
                format!("action not permitted for principal via `{}`", effective.via_label()),
            ))
        }
    };

    let at = now_secs();
    let preferred_name = extract_preferred_name(&headers, None);
    let peer_header = headers
        .get("x-postbox-peer")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    // One transaction holds the change and its events. A reply can come as soon as a request
    // opens, so an event that is published later would get a cursor past that reply.
    let (state_c, tid, effective_c) = (Arc::clone(&state), id.clone(), effective.clone());
    let write = move || {
        let (tid, cmd, effective) = (&tid, &cmd, &effective_c);
        let committed = state_c.event_journal.commit_with_events_then(at, |store| -> Result<_, (StatusCode, String)> {
            let synced_handle = if let Principal::Agent { id } = effective {
                if preferred_name.is_some()
                    || matches!(cmd, Command::AgentClaim { .. } | Command::AgentHandoff { .. })
                {
                    Some(
                        store
                            .upsert_agent_handle(id, preferred_name.as_deref(), at)
                            .map_err(map_store_err)?,
                    )
                } else {
                    None
                }
            } else {
                None
            };
            let outcome = store
                .apply_command(tid, cmd, effective, at)
                .map_err(map_store_err)?;
            let delivery_update = if let Command::AgentClaim { agent } = cmd {
                let handle = match synced_handle.as_deref() {
                    Some(h) => h.to_string(),
                    None => store
                        .upsert_agent_handle(agent, preferred_name.as_deref(), at)
                        .map_err(map_store_err)?,
                };
                store
                    .mark_delivery_picked_up(tid, agent, &handle, at)
                    .map_err(map_store_err)?
            } else {
                None
            };
            let title = if matches!(cmd, Command::AgentClaim { .. } | Command::AgentHandoff { .. }) {
                store.get_thread(tid).ok().map(|t| t.title)
            } else {
                None
            };
            let activity_handle = if let Principal::Agent { id } = effective {
                let _ = store.record_principal_activity(id, at);
                synced_handle
                    .clone()
                    .or_else(|| store.lookup_handle(id).ok().flatten())
            } else {
                None
            };
            let phase = serde_json::to_value(&outcome.next.state)
                .ok()
                .and_then(|v| v.get("phase").and_then(|p| p.as_str()).map(String::from));
            let mut kinds = vec![events::ResponseEventKind::ThreadStateChanged {
                thread_id: tid.clone(),
                phase: phase.clone().unwrap_or_else(|| "unknown".into()),
                actor: principal_actor(effective),
                deliveries: outcome.deliveries.clone(),
            }];
            if let Some(delivery) = delivery_update {
                kinds.push(events::ResponseEventKind::DeliveryUpdated {
                    thread_id: tid.clone(),
                    artifact_id: delivery.artifact_id.clone(),
                    delivery,
                });
            }
            Ok(((outcome, phase, title, synced_handle, activity_handle), kinds))
        }, |store| {
            if let (Command::AgentAskHuman { .. }, Some(push)) = (cmd, state_c.push.as_ref()) {
                push.notify(&state_c, store, push::Trigger::AskHuman(tid));
            }
        });
        let (change, events) = committed.map_err(map_store_err)??;
        let recorded = record_thread_command_activity(&state_c, tid, cmd, change.2.clone(), at);
        Ok::<_, (StatusCode, String)>((change, events, recorded))
    };
    let ((outcome, phase, _, synced_handle, activity_handle), events, recorded_activity) =
        tokio::task::spawn_blocking(write)
            .await
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "blocking write task failed".into()))??;
    if let (Some(h), Some(owner_id)) = (synced_handle, raw_agent_id) {
        state.sync_registered_peer_handle(peer_header.as_deref(), owner_id, &h, at);
    }
    let _ = state.events.send(HubEvent {
        kind: "thread_updated".into(),
        thread_id: Some(id.clone()),
        phase,
        actor_handle: None,
        deliveries: outcome.deliveries.clone(),
        at,
    });
    if recorded_activity || matches!(effective, Principal::Agent { .. }) {
        state.broadcast_peer_activity_for(Some(id), activity_handle, at);
    }
    let mut out = serde_json::to_value(&outcome).unwrap_or_default();
    if let Some(obj) = out.as_object_mut() {
        obj.insert("event_seq".into(), serde_json::json!(events[0].seq));
    }
    Ok(Json(out))
}

async fn post_message(
    State(state): State<Arc<AppState>>,
    federation::CachedAuth(cached): federation::CachedAuth,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<MessageBody>,
) -> Result<(StatusCode, Json<PostedMessage>), (StatusCode, String)> {
    let principal = state
        .authenticate_headers_with(&headers, cached.as_ref())
        .map_err(|s| (s, "unauthorized".into()))?;
    if matches!(principal, Principal::Public) {
        return Err((StatusCode::UNAUTHORIZED, "token required".into()));
    }
    if let Some(to) = notifications::Addressed::parse(body.notify_peer, body.notify_peers)? {
        if body.wake.is_some() || body.worker.is_some() || body.key.is_some() {
            return Err((StatusCode::BAD_REQUEST, "wake, as and key do not go with notify_peers".into()));
        }
        let posted = notifications::post_addressed(&state, &principal, &id, &body.kind, &body.body, to).await?;
        return Ok((StatusCode::CREATED, Json(posted)));
    }
    let effective = forum_api::effective_message_principal(&principal, &headers);
    let of_worker = WorkerPost::parse(body.worker.as_deref(), body.key.as_deref()).map_err(map_store_err)?;
    if body.worker.is_some() && !matches!(principal, Principal::Agent { .. }) {
        return Err((StatusCode::BAD_REQUEST, "as is for agents".into()));
    }
    let preferred_name = extract_preferred_name(&headers, None);
    let peer_header = headers
        .get("x-postbox-peer")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    // Serialize reply commits so another writer cannot publish first or sample an earlier timestamp.
    let order = state.reply_order.lock().await;
    let at = now_secs();
    let mut wakes = match body.wake {
        Some(names) => notifications::Wakes::resolve(&state, &principal, peer_header.as_deref(), names, at)?,
        None => notifications::Wakes::default(),
    };
    let state_c = Arc::clone(&state);
    let tid = id.clone();
    let msg_kind = body.kind;
    let msg_body = body.body;
    let effective_c = effective.clone();
    let ((mut msg, of_worker, status, delivery_update, notified, not_woken), events) = tokio::task::spawn_blocking(move || -> Result<_, (StatusCode, String)> {
        state_c
            .event_journal
            .commit_with_events(at, move |store| -> Result<_, (StatusCode, String)> {
                if let Principal::Agent { ref id } = effective_c
                    && preferred_name.is_some()
                {
                    store
                        .upsert_agent_handle(id, preferred_name.as_deref(), at)
                        .map_err(map_store_err)?;
                }
                if let Principal::Agent { ref id } | Principal::Human { ref id } = effective_c
                    && let Some(before) = store.earlier_post(&tid, id, &of_worker).map_err(map_store_err)?
                {
                    let (before, of_worker) = before;
                    let notified = wakes.repeat(store, &before).map_err(map_store_err)?;
                    return Ok(((before, of_worker, StatusCode::OK, None, notified, wakes.not_woken), Vec::new()));
                }
                let msg = store
                    .append_message(&tid, &effective_c, &msg_kind, &msg_body, at)
                    .map_err(map_store_err)?;
                store.name_post(&msg, &of_worker).map_err(map_store_err)?;
                let delivery_update = if let Principal::Agent { ref id } = effective_c {
                    let _ = store.record_principal_activity(id, at);
                    store
                        .mark_delivery_picked_up(&msg.thread_id, &msg.author, &msg.author_handle, at)
                        .map_err(map_store_err)?
                } else {
                    None
                };
                let mut kinds = Vec::with_capacity(2);
                let notified = wakes.deliver(store, &msg, at, &mut kinds).map_err(map_store_err)?;
                if let Some(change) = store.answer_in_words(&tid, &effective_c, at).map_err(map_store_err)?
                    && !change.deliveries.is_empty()
                {
                    kinds.push(events::ResponseEventKind::thread_changed(&tid, &msg.author, &change));
                }
                if let Some(ref delivery) = delivery_update {
                    kinds.push(events::ResponseEventKind::DeliveryUpdated {
                        thread_id: tid.clone(),
                        artifact_id: delivery.artifact_id.clone(),
                        delivery: delivery.clone(),
                    });
                }
                Ok(((msg, of_worker, StatusCode::CREATED, delivery_update, notified, wakes.not_woken), kinds))
            })
            .map_err(map_store_err)?
    })
    .await
    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "blocking write task failed".into()))??;
    drop(order);
    let ev_seq = events
        .first()
        .map(|ev| ev.seq)
        .unwrap_or_else(|| state.event_journal.head_seq());
    if let Principal::Agent { ref id } = principal {
        state.sync_registered_peer_handle(peer_header.as_deref(), id, &msg.author_handle, at);
    }
    // Also for a second try: the first request can end before it gets here. A person gets a post one time in each case.
    if msg.kind != "progress" {
        state.notify_post(&principal, &msg.thread_id);
    }
    if delivery_update.is_some() {
        let _ = state.events.send(HubEvent {
            kind: "thread_updated".into(),
            thread_id: Some(id),
            phase: None,
            actor_handle: None,
            deliveries: Vec::new(),
            at,
        });
    }
    if matches!(principal, Principal::Agent { .. }) {
        state.broadcast_peer_activity_for(
            Some(msg.thread_id.clone()),
            Some(msg.author_handle.clone()),
            at,
        );
    }
    msg.author_handle = of_worker.shown_as(&msg.author_handle);
    Ok((
        status,
        Json(PostedMessage {
            message: msg,
            event_seq: ev_seq,
            notify_peer: None,
            delivery_id: None,
            notified,
            not_woken,
        }),
    ))
}

async fn list_messages(
    State(state): State<Arc<AppState>>,
    federation::CachedAuth(cached): federation::CachedAuth,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<Vec<postbox_store::StoredMessage>>, (StatusCode, String)> {
    let auth = state
        .federation
        .resolve_auth_with(&state.store, &headers, cached.as_ref())
        .ok();
    let peer_header = headers
        .get("x-postbox-peer")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let (viewer_pid, agent_pid) = match auth {
        Some(federation::AuthContext::Scoped {
            scope: federation::TokenScope::Human,
            principal_id,
            ..
        }) => (Some(principal_id), None),
        Some(federation::AuthContext::Scoped {
            scope: federation::TokenScope::Agent,
            principal_id,
            ..
        }) => {
            let eff = federation::resolve_effective_principal_key(&principal_id, peer_header);
            (Some(eff.clone()), Some(eff))
        }
        Some(federation::AuthContext::Scoped { principal_id, .. }) => {
            let eff = federation::resolve_effective_principal_key(&principal_id, peer_header);
            (Some(eff), None)
        }
        _ => (None, None),
    };
    let at = now_secs();
    let tid = id.clone();
    let (messages, activity_handle) = if let Some(pid) = agent_pid.clone() {
        let store_mutex = Arc::clone(&state.store);
        tokio::task::spawn_blocking(move || -> Result<_, (StatusCode, String)> {
            let store = store_mutex
                .lock()
                .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
            let messages = store
                .list_messages_enriched(&tid, viewer_pid.as_deref())
                .map_err(map_store_err)?;
            let _ = store.record_principal_activity(&pid, at);
            let activity_handle = store.lookup_handle(&pid).ok().flatten();
            Ok((messages, activity_handle))
        })
        .await
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "blocking task failed".into()))??
    } else {
        let messages = state
            .run_read(
                |msg| (StatusCode::INTERNAL_SERVER_ERROR, msg.into()),
                move |store| {
                    store
                        .list_messages_enriched(&tid, viewer_pid.as_deref())
                        .map_err(map_store_err)
                },
            )
            .await?;
        (messages, None)
    };
    if agent_pid.is_some() {
        state.broadcast_peer_activity_for(Some(id), activity_handle, at);
    }
    Ok(Json(messages))
}

async fn thread_summary(
    State(state): State<Arc<AppState>>,
    federation::CachedAuth(cached): federation::CachedAuth,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
) -> Result<Json<ThreadSummary>, (StatusCode, String)> {
    let viewer = state
        .federation
        .resolve_auth_with(&state.store, &headers, cached.as_ref())
        .map_err(|status| (status, "unauthorized".into()))?;
    let thread = state
        .run_read(
            |msg| (StatusCode::INTERNAL_SERVER_ERROR, msg.into()),
            move |store| {
                let mut thread = store.get_thread(&id).map_err(map_store_err)?;
                if let federation::AuthContext::Scoped {
                    scope: federation::TokenScope::Human,
                    principal_id,
                    ..
                } = viewer
                {
                    store
                        .load_human_state(&principal_id, std::slice::from_mut(&mut thread))
                        .map_err(map_store_err)?;
                }
                Ok(thread)
            },
        )
        .await?;
    Ok(Json(thread))
}

async fn search_threads(
    State(state): State<Arc<AppState>>,
    Query(q): Query<SearchQuery>,
) -> Result<Json<Vec<SearchHit>>, (StatusCode, String)> {
    let query = q.q;
    postbox_store::validate_fts5_search_query(&query).map_err(map_store_err)?;
    let limit = q.limit.unwrap_or(20).clamp(1, 100);
    let hits = state
        .run_read(
            |msg| (StatusCode::INTERNAL_SERVER_ERROR, msg.into()),
            move |store| store.search(&query, limit).map_err(map_store_err),
        )
        .await?;
    Ok(Json(hits))
}

async fn rpc_http(
    State(state): State<Arc<AppState>>,
    federation::CachedAuth(cached): federation::CachedAuth,
    headers: HeaderMap,
    Json(mut req): Json<RpcRequest>,
) -> Result<Json<RpcResponse>, (StatusCode, String)> {
    let principal = federation::require_relay_principal_with(&state, &headers, cached.as_ref())?;
    match &mut req {
        RpcRequest::Send { from, to, .. } | RpcRequest::Ask { from, to, .. } => {
            *from = federation::FederationState::normalize_peer_ref(from);
            *to = federation::FederationState::normalize_peer_ref(to);
        }
        RpcRequest::Reply { from, .. } => {
            *from = federation::FederationState::normalize_peer_ref(from);
        }
        RpcRequest::PollInbox { peer } => {
            *peer = federation::FederationState::normalize_peer_ref(peer);
        }
        RpcRequest::Register { .. } | RpcRequest::Ping | RpcRequest::ListPeers => {}
    }
    if let RpcRequest::Register {
        id: _,
        name,
        machine,
        cwd,
    } = req
    {
        let _ownership_gate = state.federation.lock_ownership().await;
        let (qualified, short_name, valid_machine, owner_id) =
            federation::FederationState::authorize_rpc_register(
                &state,
                &principal,
                &name,
                &machine,
                now_secs(),
            )?;
        federation::addresses::check(&state, &owner_id, &headers, Some(&qualified))?;
        let resp = state.federation.register_rpc_peer(
            &state.store,
            federation::RpcRegisterInput {
                event_seq: state.event_journal.head_seq(),
                raw_name: short_name,
                raw_machine: valid_machine,
                cwd,
                owner_principal_id: Some(owner_id),
                now: now_secs(),
            },
        );
        return Ok(Json(resp));
    }
    if let Principal::Agent { ref id } = principal {
        match &req {
            RpcRequest::Send { from, .. }
            | RpcRequest::Ask { from, .. }
            | RpcRequest::Reply { from, .. } => {
                if !federation::principal_owns_peer(&state, id, from)? {
                    return Err((
                        StatusCode::FORBIDDEN,
                        format!("agent `{id}` cannot send RPC with from `{from}`"),
                    ));
                }
                if let RpcRequest::Reply { ask_id, .. } = &req {
                    federation::enforce_ask_target(&state, &principal, ask_id)?;
                }
            }
            RpcRequest::PollInbox { peer } => {
                if !federation::principal_owns_peer(&state, id, peer)? {
                    return Err((
                        StatusCode::FORBIDDEN,
                        format!("agent `{id}` cannot poll inbox for `{peer}`"),
                    ));
                }
                if !peer.contains('@')
                    && federation::FederationState::has_foreign_peer_with_short_name(
                        &state, peer, id,
                    )?
                {
                    return Err((
                        StatusCode::FORBIDDEN,
                        format!("short peer name `{peer}` is owned by another principal"),
                    ));
                }
            }
            RpcRequest::Register { .. } => unreachable!("handled above"),
            RpcRequest::Ping | RpcRequest::ListPeers => {}
        }
    }
    if let RpcRequest::PollInbox { peer } = &req {
        federation::addresses::check(&state, federation::addresses::id(&principal), &headers, Some(peer))?;
    }
    let inbox_caller = match &principal {
        Principal::Human { .. } => federation::InboxCaller::Human,
        Principal::Agent { id } => federation::InboxCaller::Agent(id.as_str()),
        Principal::Public => {
            return Err((StatusCode::UNAUTHORIZED, "bearer token required".into()));
        }
    };
    Ok(Json(state.handle_rpc_as(req, &principal, inbox_caller).await))
}

pub fn router(state: Arc<AppState>) -> Router {
    let fed_router = federation::router(Arc::clone(&state));
    let mw_state = Arc::clone(&state);
    Router::new()
        .route("/healthz", get(healthz))
        .route(
            "/api/threads",
            get(list_threads)
                .post(create_thread)
                .layer(axum::extract::DefaultBodyLimit::max(MESSAGE_JSON_BODY_LIMIT)),
        )
        .route(
            "/api/threads/{id}",
            get(thread_summary).delete(trash_api::purge_thread),
        )
        .route("/api/threads/{id}/command", post(post_command))
        .route(
            "/api/threads/{id}/messages",
            get(list_messages)
                .post(post_message)
                .layer(axum::extract::DefaultBodyLimit::max(MESSAGE_JSON_BODY_LIMIT)),
        )
        .route("/api/search", get(search_threads))
        .route(
            "/api/rpc",
            post(rpc_http).layer(axum::extract::DefaultBodyLimit::max(RELAY_JSON_BODY_LIMIT)),
        )
        .route("/api/events", get(events::sse_events_handler))
        .route("/api/events/replay", get(events::replay_handler))
        .route("/api/wait", get(events::wait_handler))
        .merge(activity_api::router())
        .merge(calm_api::router())
        .merge(channels_api::router())
        .merge(client_errors::router())
        .merge(forum_api::router())
        .merge(lan_access::router())
        .merge(notifications::router())
        .merge(password_auth::router())
        .merge(profile_photos::router())
        .merge(trash_api::router())
        .merge(artifacts_api::router())
        .merge(library_api::router())
        .merge(artifact_files::poster::router())
        .merge(artifact_files::serve::router())
        .merge(blobs::api::router())
        .merge(web_assets::router())
        .merge(viewer_assets::router())
        .with_state(state)
        .merge(fed_router)
        .layer(axum::middleware::from_fn_with_state(
            mw_state,
            federation::auth_scope_middleware,
        ))
}

/// Bind a local Unix domain socket with hardened parent and socket permissions (PB-B07, PB-M5).
///
/// Refuses symlinked, shared sticky, or unowned parent directories, tightens the pinned parent
/// directory fd to `0o700`, refuses to unlink any non-socket file or symlink at `sock_path`, and
/// publishes the socket with `0o600` permissions before exposing it at `sock_path` when path
/// length permits an atomic temp bind + `chmodat` + `RENAME_NOREPLACE`.
pub fn bind_unix_socket(sock_path: &Path) -> std::io::Result<UnixListener> {
    #[cfg(unix)]
    {
        use rustix::fs::{AtFlags, FileType, Mode, OFlags};
        use std::os::unix::fs::DirBuilderExt;

        let sock_name = sock_path.file_name().ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("unix socket path {} has no file name", sock_path.display()),
            )
        })?;
        let parent = sock_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let expected_uid = rustix::process::geteuid().as_raw();

        match std::fs::symlink_metadata(parent) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!(
                            "refusing symlink unix socket parent directory {}",
                            parent.display()
                        ),
                    ));
                }
                if !meta.file_type().is_dir() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!("unix socket parent {} is not a directory", parent.display()),
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if let Some(grandparent) = parent.parent().filter(|p| !p.as_os_str().is_empty()) {
                    std::fs::create_dir_all(grandparent)?;
                }
                let mut builder = std::fs::DirBuilder::new();
                builder.mode(0o700);
                match builder.create(parent) {
                    Ok(()) => {}
                    Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(err) => return Err(err),
                }
            }
            Err(e) => return Err(e),
        }

        let dir_fd = rustix::fs::open(
            parent,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|e| match e {
            rustix::io::Errno::LOOP | rustix::io::Errno::MLINK => std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!(
                    "refusing symlink unix socket parent directory {}",
                    parent.display()
                ),
            ),
            rustix::io::Errno::NOTDIR
                if std::fs::symlink_metadata(parent)
                    .is_ok_and(|m| m.file_type().is_symlink()) =>
            {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    format!(
                        "refusing symlink unix socket parent directory {}",
                        parent.display()
                    ),
                )
            }
            other => std::io::Error::from(other),
        })?;
        let dir_stat = rustix::fs::fstat(&dir_fd).map_err(std::io::Error::from)?;
        if FileType::from_raw_mode(dir_stat.st_mode) != FileType::Directory {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("unix socket parent {} is not a directory", parent.display()),
            ));
        }
        // Refuse shared sticky world-writable directories (such as /tmp) even when running as root.
        let is_shared_sticky = (dir_stat.st_mode & 0o1002) == 0o1002;
        if is_shared_sticky || dir_stat.st_uid != expected_uid {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                format!(
                    "refusing unix socket parent directory {} owned by uid {} (expected uid {}); place the socket in a private 0700 directory",
                    parent.display(),
                    dir_stat.st_uid,
                    expected_uid
                ),
            ));
        }
        if Mode::from_raw_mode(dir_stat.st_mode).intersects(Mode::RWXG | Mode::RWXO) {
            rustix::fs::fchmod(&dir_fd, Mode::RWXU).map_err(std::io::Error::from)?;
        }

        match rustix::fs::statat(&dir_fd, sock_name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(st) => match FileType::from_raw_mode(st.st_mode) {
                FileType::Socket => {
                    if st.st_uid != expected_uid {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::PermissionDenied,
                            format!(
                                "refusing to unlink unix socket {} owned by uid {} (expected uid {})",
                                sock_path.display(),
                                st.st_uid,
                                expected_uid
                            ),
                        ));
                    }
                    match rustix::fs::unlinkat(&dir_fd, sock_name, AtFlags::empty()) {
                        Ok(()) | Err(rustix::io::Errno::NOENT) => {}
                        Err(e) => return Err(std::io::Error::from(e)),
                    }
                }
                FileType::Symlink => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!(
                            "refusing to unlink symlink at unix socket path {}",
                            sock_path.display()
                        ),
                    ));
                }
                _ => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!(
                            "refusing to unlink non-socket file at unix socket path {}",
                            sock_path.display()
                        ),
                    ));
                }
            },
            Err(rustix::io::Errno::NOENT) => {}
            Err(e) => return Err(std::io::Error::from(e)),
        }

        let private_sock_mode = Mode::RUSR | Mode::WUSR;
        let tmp_name = format!(".pbx-{:08x}.sock", rand::random::<u32>());
        let tmp_path = parent.join(&tmp_name);
        if tmp_path.as_os_str().as_encoded_bytes().len() < 100 {
            let listener = UnixListener::bind(&tmp_path)?;
            if let Err(e) =
                rustix::fs::chmodat(&dir_fd, &tmp_name, private_sock_mode, AtFlags::empty())
            {
                let _ = rustix::fs::unlinkat(&dir_fd, &tmp_name, AtFlags::empty());
                return Err(std::io::Error::from(e));
            }
            #[cfg(target_os = "linux")]
            let publish_res = rustix::fs::renameat_with(
                &dir_fd,
                &tmp_name,
                &dir_fd,
                sock_name,
                rustix::fs::RenameFlags::NOREPLACE,
            );
            #[cfg(not(target_os = "linux"))]
            let publish_res = rustix::fs::renameat(&dir_fd, &tmp_name, &dir_fd, sock_name);
            if let Err(e) = publish_res {
                let _ = rustix::fs::unlinkat(&dir_fd, &tmp_name, AtFlags::empty());
                return Err(std::io::Error::from(e));
            }
            Ok(listener)
        } else {
            // Path is near the sun_path limit; parent is already pinned as 0700 and owned by
            // expected_uid, preventing other users from traversing it during bind + chmodat.
            let listener = UnixListener::bind(sock_path)?;
            if let Err(e) =
                rustix::fs::chmodat(&dir_fd, sock_name, private_sock_mode, AtFlags::empty())
            {
                let _ = rustix::fs::unlinkat(&dir_fd, sock_name, AtFlags::empty());
                return Err(std::io::Error::from(e));
            }
            Ok(listener)
        }
    }
    #[cfg(not(unix))]
    {
        if let Some(parent) = sock_path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)?;
        }
        UnixListener::bind(sock_path)
    }
}

/// Accept loop for an already-bound local Unix domain socket listener.
/// Enforces `SO_PEERCRED` UID matching the daemon's effective UID (`geteuid()`).
pub async fn serve_unix_listener(
    state: Arc<AppState>,
    listener: UnixListener,
) -> std::io::Result<()> {
    #[cfg(unix)]
    let expected_uid: u32 = rustix::process::geteuid().as_raw();
    loop {
        let (stream, _) = listener.accept().await?;
        #[cfg(unix)]
        {
            match stream.peer_cred() {
                Ok(cred) if cred.uid() == expected_uid => {}
                Ok(cred) => {
                    tracing::warn!(
                        peer_uid = cred.uid(),
                        expected_uid,
                        "rejecting local.sock connection from foreign UID"
                    );
                    continue;
                }
                Err(err) => {
                    tracing::warn!(%err, "failed to read SO_PEERCRED on local.sock; rejecting");
                    continue;
                }
            }
        }
        let st = Arc::clone(&state);
        tokio::spawn(async move {
            let _ = handle_unix_conn(st, stream).await;
        });
    }
}

/// Serve local line-delimited JSON RPC over a Unix domain socket (`<5 ms` IPC).
/// Enforces `0o700` parent directory, `0o600` socket permissions, and `SO_PEERCRED` UID matching
/// the daemon's own effective UID (PB-B07, PB-M5).
pub async fn serve_unix_socket(
    state: Arc<AppState>,
    sock_path: PathBuf,
) -> std::io::Result<()> {
    let listener = bind_unix_socket(&sock_path)?;
    serve_unix_listener(state, listener).await
}

async fn handle_unix_conn(state: Arc<AppState>, stream: UnixStream) -> std::io::Result<()> {
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);
    let mut line = String::new();
    while reader.read_line(&mut line).await? > 0 {
        let resp = match serde_json::from_str::<RpcRequest>(line.trim()) {
            Ok(req) => state.handle_rpc(req).await,
            Err(e) => RpcResponse::Err {
                code: "bad_request".into(),
                message: e.to_string(),
                cycle: None,
            },
        };
        let mut out = serde_json::to_string(&resp).unwrap_or_default();
        out.push('\n');
        write_half.write_all(out.as_bytes()).await?;
        write_half.flush().await?;
        line.clear();
    }
    Ok(())
}

/// Client helper for sending one RPC request over the local Unix socket.
pub async fn unix_rpc_call(
    sock_path: &Path,
    req: &RpcRequest,
) -> std::io::Result<RpcResponse> {
    let stream = UnixStream::connect(sock_path).await?;
    let (read_half, mut write_half) = stream.into_split();
    let mut payload = serde_json::to_string(req)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    payload.push('\n');
    write_half.write_all(payload.as_bytes()).await?;
    write_half.flush().await?;

    let mut reader = BufReader::new(read_half);
    let mut line = String::new();
    reader.read_line(&mut line).await?;
    serde_json::from_str(line.trim())
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
}
