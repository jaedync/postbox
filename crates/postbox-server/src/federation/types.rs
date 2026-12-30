use std::fmt;
use std::str::FromStr;

use postbox_core::rpc::PeerInfo;
use postbox_core::{SubMode, Target};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Closed scope enum governing bearer token permissions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenScope {
    Human,
    Agent,
    Read,
    Keep,
    Relay,
}

impl TokenScope {
    pub fn can_manage_tokens(self) -> bool {
        matches!(self, TokenScope::Human)
    }

    pub fn can_approve_device(self) -> bool {
        matches!(self, TokenScope::Human)
    }

    pub fn can_write_threads(self) -> bool {
        matches!(self, TokenScope::Human | TokenScope::Agent)
    }

    pub fn can_keep(self) -> bool {
        matches!(self, TokenScope::Human | TokenScope::Keep)
    }

    pub fn can_relay_peers(self) -> bool {
        matches!(self, TokenScope::Human | TokenScope::Agent)
    }

    pub fn can_federate(self) -> bool {
        matches!(self, TokenScope::Human | TokenScope::Relay)
    }
}

impl fmt::Display for TokenScope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TokenScope::Human => write!(f, "human"),
            TokenScope::Agent => write!(f, "agent"),
            TokenScope::Read => write!(f, "read"),
            TokenScope::Keep => write!(f, "keep"),
            TokenScope::Relay => write!(f, "relay"),
        }
    }
}

impl FromStr for TokenScope {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "human" => Ok(TokenScope::Human),
            "agent" => Ok(TokenScope::Agent),
            "read" => Ok(TokenScope::Read),
            "keep" => Ok(TokenScope::Keep),
            "relay" => Ok(TokenScope::Relay),
            other => Err(format!(
                "invalid scope `{other}`: expected one of human, agent, read, keep, relay"
            )),
        }
    }
}

/// Closed lifecycle state for a scoped bearer token.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum TokenStatus {
    Active,
    Revoked { revoked_at: u64 },
    Expired,
}

/// Commands accepted by [`transition_token`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenCommand {
    Revoke,
    Expire,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum TokenTransitionError {
    #[error("token is already revoked")]
    AlreadyRevoked,
}

/// Single transition function for token lifecycle.
pub fn transition_token(
    current: TokenStatus,
    cmd: TokenCommand,
    now: u64,
) -> Result<TokenStatus, TokenTransitionError> {
    match (current, cmd) {
        (TokenStatus::Active | TokenStatus::Expired, TokenCommand::Revoke) => {
            Ok(TokenStatus::Revoked { revoked_at: now })
        }
        (TokenStatus::Active | TokenStatus::Expired, TokenCommand::Expire) => {
            Ok(TokenStatus::Expired)
        }
        (TokenStatus::Revoked { .. }, TokenCommand::Revoke | TokenCommand::Expire) => {
            Err(TokenTransitionError::AlreadyRevoked)
        }
    }
}

/// Closed lifecycle state for RFC-style device-code login.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum DeviceAuthState {
    Pending { expires_at: u64 },
    Approved { token_id: String, scope: TokenScope },
    Denied,
    Expired,
}

/// Commands accepted by [`transition_device_auth`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceAuthCommand {
    Approve { token_id: String, scope: TokenScope },
    Deny,
    Expire,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum DeviceAuthError {
    #[error("device code has expired")]
    Expired,
    #[error("device code is no longer pending")]
    NotPending,
    #[error("device code has not reached expiry yet")]
    NotYetExpired,
}

/// Single transition function for device-code authorization.
pub fn transition_device_auth(
    current: &DeviceAuthState,
    cmd: DeviceAuthCommand,
    now: u64,
) -> Result<DeviceAuthState, DeviceAuthError> {
    match (current, cmd) {
        (DeviceAuthState::Pending { expires_at }, DeviceAuthCommand::Approve { token_id, scope }) => {
            if now >= *expires_at {
                Err(DeviceAuthError::Expired)
            } else {
                Ok(DeviceAuthState::Approved { token_id, scope })
            }
        }
        (DeviceAuthState::Pending { expires_at }, DeviceAuthCommand::Deny) => {
            if now >= *expires_at {
                Err(DeviceAuthError::Expired)
            } else {
                Ok(DeviceAuthState::Denied)
            }
        }
        (DeviceAuthState::Pending { expires_at }, DeviceAuthCommand::Expire) => {
            if now >= *expires_at {
                Ok(DeviceAuthState::Expired)
            } else {
                Err(DeviceAuthError::NotYetExpired)
            }
        }
        (DeviceAuthState::Expired, _) => Err(DeviceAuthError::Expired),
        _ => Err(DeviceAuthError::NotPending),
    }
}

/// Closed presence state for local and federated peers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerStatus {
    Online,
    Stale,
    Offline,
}

/// Closed transport classification for a peer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerTransport {
    LocalUnix,
    RemoteHttp,
}

/// Canonical qualified peer address (`name@machine`), the sole key in the unified peer registry.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct PeerAddress {
    pub name: String,
    pub machine: String,
}

impl PeerAddress {
    pub fn new(name: impl Into<String>, machine: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            machine: machine.into(),
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        let (n, m) = raw.trim().split_once('@')?;
        let n = n.trim();
        let m = m.trim();
        if n.is_empty() || m.is_empty() {
            return None;
        }
        Some(Self {
            name: n.to_string(),
            machine: m.to_string(),
        })
    }

    pub fn canonical(&self) -> String {
        format!("{}@{}", self.name, self.machine)
    }
}

impl fmt::Display for PeerAddress {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}@{}", self.name, self.machine)
    }
}

/// Closed outcome of resolving a peer reference (`name@machine` or short `name`) against
/// the unified peer registry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolvedPeer {
    Local(PeerAddress),
    Remote {
        address: PeerAddress,
        endpoint: String,
        bearer_token: Option<String>,
    },
    Ambiguous(Vec<PeerAddress>),
    Unknown(String),
}

/// Who sends a post that wakes a peer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ForumSender {
    Person,
    Agent,
}

/// Whose posts wake a peer. The peer says so at registration and with each heartbeat.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ForumOptIn {
    Nobody,
    People,
    PeopleAndAgents,
}

impl ForumOptIn {
    /// A client that cannot confirm a pickup is not woken. An older client drops the posts of agents, so a client
    /// has to say that it takes them.
    pub(super) fn from_flags(listening: bool, receipts: bool, agent_wakes: bool) -> Self {
        match (listening && receipts, agent_wakes) {
            (false, _) => Self::Nobody,
            (true, false) => Self::People,
            (true, true) => Self::PeopleAndAgents,
        }
    }

    pub(super) fn accepts(self, sender: ForumSender) -> bool {
        match (self, sender) {
            (Self::Nobody, _) | (Self::People, ForumSender::Agent) => false,
            (Self::People, ForumSender::Person) | (Self::PeopleAndAgents, _) => true,
        }
    }
}

/// Events accepted by [`transition_peer_status`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerEvent {
    Heartbeat {
        now: u64,
    },
    Tick {
        last_seen_at: u64,
        stale_after: u64,
        offline_after: u64,
    },
    Disconnect,
}

/// Single transition function for peer presence.
pub fn transition_peer_status(current: PeerStatus, event: PeerEvent, now: u64) -> PeerStatus {
    match event {
        PeerEvent::Heartbeat { .. } => PeerStatus::Online,
        PeerEvent::Disconnect => PeerStatus::Offline,
        PeerEvent::Tick {
            last_seen_at,
            stale_after,
            offline_after,
        } => {
            if current == PeerStatus::Offline {
                return PeerStatus::Offline;
            }
            let elapsed = now.saturating_sub(last_seen_at);
            if elapsed >= offline_after {
                PeerStatus::Offline
            } else if elapsed >= stale_after {
                PeerStatus::Stale
            } else {
                PeerStatus::Online
            }
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct TokenMetadata {
    pub id: String,
    pub scope: TokenScope,
    pub principal_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
    pub label: String,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(flatten)]
    pub status: TokenStatus,
}

impl TokenMetadata {
    pub fn from_stored(rec: postbox_store::StoredToken) -> Result<Self, String> {
        Self::from_stored_at(rec, crate::now_secs())
    }

    pub fn from_stored_at(rec: postbox_store::StoredToken, now: u64) -> Result<Self, String> {
        let scope = TokenScope::from_str(&rec.scope)?;
        let status = match rec.revoked_at {
            Some(revoked_at) => TokenStatus::Revoked { revoked_at },
            None if rec.expires_at.is_some_and(|exp| now >= exp) => TokenStatus::Expired,
            None => TokenStatus::Active,
        };
        Ok(Self {
            id: rec.id,
            scope,
            principal_id: rec.principal_id,
            handle: rec.handle,
            label: rec.label,
            created_at: rec.created_at,
            expires_at: rec.expires_at,
            status,
        })
    }
}

#[derive(Debug, Clone)]
pub(crate) struct EventTicketRecord {
    pub(crate) token_id: String,
    pub(crate) scope: TokenScope,
    pub(crate) principal_id: String,
    /// Ticket pickup expiry (`now + EVENT_TICKET_TTL_SECS`, capped by `token_expires_at`).
    pub(crate) expires_at: u64,
    /// Backing bearer/session token expiry carried into the opened stream's [`SessionLease`].
    pub(crate) token_expires_at: Option<u64>,
}

#[derive(Debug, Clone)]
pub(super) struct DeviceAuthRecord {
    pub(super) user_code: String,
    pub(super) client_key: String,
    pub(super) requested_scope: TokenScope,
    pub(super) label: String,
    pub(super) created_at: u64,
    pub(super) expires_at: u64,
    pub(super) state: DeviceAuthState,
    pub(super) plaintext_token: Option<String>,
}

#[derive(Debug, Clone)]
pub(super) struct FederatedPeerRecord {
    pub(super) address: String,
    pub(super) name: String,
    pub(super) machine: String,
    pub(super) handle: String,
    /// Live, self-reported session name (slugged). Display only.
    pub(super) label: Option<String>,
    pub(super) owner_principal_id: String,
    pub(super) status: PeerStatus,
    /// Preserves `"idle"` status formatting for RPC-registered peers while [`PeerStatus::Online`].
    pub(super) rpc_idle: bool,
    pub(super) forum_opt_in: ForumOptIn,
    pub(super) transport: PeerTransport,
    pub(super) endpoint: Option<String>,
    pub(super) bearer_token: Option<String>,
    pub(super) cwd: String,
    pub(super) model: Option<String>,
    pub(super) harness: Option<String>,
    pub(super) last_seen_at: u64,
    pub(super) last_handle_sync_epoch: u64,
    pub(super) last_preferred_name: Option<String>,
    pub(super) last_db_touch_at: u64,
}

impl FederatedPeerRecord {
    pub(super) fn forum_listening(&self) -> bool {
        self.status == PeerStatus::Online && self.forum_opt_in != ForumOptIn::Nobody
    }

    /// Whether a post from this kind of sender wakes the peer now.
    pub(super) fn listens_to(&self, sender: ForumSender) -> bool {
        self.status == PeerStatus::Online && self.forum_opt_in.accepts(sender)
    }

    /// A refresh can restore an expired opt-in before the next sweep.
    pub(super) fn forum_listing_changes(&self, next: ForumOptIn) -> bool {
        self.forum_opt_in != next || self.forum_listening() != (next != ForumOptIn::Nobody)
    }

    /// Advance presence status from `last_seen_at`; returns `true` when the peer transitions to `Offline`.
    /// Configured `RemoteHttp` routes are decoupled from session presence timers and remain `Online`.
    #[must_use]
    pub(super) fn tick(&mut self, now: u64, stale_after: u64, offline_after: u64) -> bool {
        if self.transport == PeerTransport::RemoteHttp {
            self.status = PeerStatus::Online;
            return false;
        }
        let was_offline = self.status == PeerStatus::Offline;
        self.status = transition_peer_status(
            self.status,
            PeerEvent::Tick {
                last_seen_at: self.last_seen_at,
                stale_after,
                offline_after,
            },
            now,
        );
        !was_offline && self.status == PeerStatus::Offline
    }

    pub(super) fn view(&self, last_activity_at: Option<u64>) -> PeerView {
        PeerView {
            address: self.address.clone(),
            name: self.name.clone(),
            machine: self.machine.clone(),
            handle: self.handle.clone(),
            label: self.label.clone(),
            status: self.status,
            forum_listening: self.forum_listening(),
            transport: self.transport,
            endpoint: self.endpoint.clone(),
            cwd: self.cwd.clone(),
            model: self.model.clone(),
            harness: self.harness.clone(),
            last_seen_at: self.last_seen_at,
            last_activity_at,
        }
    }

    pub(super) fn peer_info(&self) -> PeerInfo {
        let status = match self.status {
            PeerStatus::Offline => "offline",
            PeerStatus::Stale => "stale",
            PeerStatus::Online if self.rpc_idle => "idle",
            PeerStatus::Online => "online",
        };
        PeerInfo {
            id: self.address.clone(),
            name: self.name.clone(),
            machine: self.machine.clone(),
            status: status.into(),
            cwd: self.cwd.clone(),
            last_seen_at: self.last_seen_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerView {
    pub address: String,
    pub name: String,
    pub machine: String,
    #[serde(default)]
    pub handle: String,
    /// Live session name for display; it follows renames. The handle stays the identity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub status: PeerStatus,
    #[serde(default)]
    pub forum_listening: bool,
    pub transport: PeerTransport,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    pub last_seen_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelayMessage {
    pub id: String,
    pub correlation_id: String,
    pub from: String,
    pub to: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    pub kind: String,
    pub at: u64,
}

/// Closed lifecycle phase for an inbound cross-hub ask reply route.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteReplyPhase {
    Pending,
    InFlight,
}

/// Closed event set accepted by [`transition_remote_reply`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteReplyEvent {
    BeginForward,
    RetryForward,
}

/// Single pure transition function for [`RemoteReplyPhase`].
pub fn transition_remote_reply(
    current: RemoteReplyPhase,
    event: RemoteReplyEvent,
) -> Option<RemoteReplyPhase> {
    match (current, event) {
        (RemoteReplyPhase::Pending, RemoteReplyEvent::BeginForward) => {
            Some(RemoteReplyPhase::InFlight)
        }
        (RemoteReplyPhase::InFlight, RemoteReplyEvent::RetryForward) => {
            Some(RemoteReplyPhase::Pending)
        }
        _ => None,
    }
}

#[derive(Debug, Clone)]
pub(super) struct RemoteReplyRoute {
    pub(super) reply_to_peer: String,
    pub(super) asked_peer: String,
    pub(super) reply_endpoint: Option<String>,
    pub(super) reply_token: Option<String>,
    pub(super) created_at: u64,
    pub(super) ttl_secs: u64,
    pub(super) phase: RemoteReplyPhase,
}

/// Backing token identity and optional expiry carried by an authenticated request or live stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionLease {
    pub token_id: String,
    pub expires_at: Option<u64>,
}

/// Closed reason why a live stream's backing credential ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamEndReason {
    Revoked,
    Expired,
    PasswordChanged,
}

/// Closed authentication lifecycle state for an open event stream or `/api/wait` call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamAuth {
    Live(SessionLease),
    Ended(StreamEndReason),
}

/// Authenticated caller context resolved from `Authorization: Bearer ...`.
#[derive(Debug, Clone)]
pub enum AuthContext {
    Public,
    Scoped {
        scope: TokenScope,
        principal_id: String,
        lease: SessionLease,
    },
}

/// Authenticated daemon-to-daemon federation payload accepted at `POST /api/federation/forward`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ForwardEnvelope {
    PeerSend {
        correlation_id: String,
        from: String,
        to: String,
        text: String,
        #[serde(default)]
        thread_id: Option<String>,
    },
    PeerAsk {
        correlation_id: String,
        from: String,
        to: String,
        text: String,
        #[serde(default)]
        reply_endpoint: Option<String>,
        #[serde(default)]
        reply_token: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
    },
    PeerReply {
        correlation_id: String,
        from: String,
        text: String,
    },
    ThreadHandoff {
        source_machine: String,
        slug: String,
        title: String,
        #[serde(default)]
        target: Option<Target>,
        body: String,
        #[serde(default)]
        subscribers: Vec<(String, SubMode)>,
    },
}
