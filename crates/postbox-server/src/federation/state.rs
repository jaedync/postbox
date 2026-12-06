use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use std::sync::Mutex;

use axum::http::{HeaderMap, StatusCode};
use postbox_core::Principal;
use postbox_store::Store;

use super::crypto::generate_event_ticket;
use super::types::{
    transition_peer_status, AuthContext, DeviceAuthRecord, EventTicketRecord, FederatedPeerRecord,
    PeerEvent, RelayMessage, RemoteReplyRoute, TokenScope,
};
use crate::liveness::PeerPresenceSnapshot;

pub(super) const EVENT_TICKET_TTL_SECS: u64 = 60;
const MAX_ACTIVE_EVENT_TICKETS: usize = 4096;

pub(super) struct FederationInner {
    pub(super) device_by_code: HashMap<String, DeviceAuthRecord>,
    pub(super) device_code_by_user: HashMap<String, String>,
    pub(super) event_tickets: HashMap<String, EventTicketRecord>,
    pub(super) kept_threads: HashSet<String>,
    pub(super) peers: HashMap<String, FederatedPeerRecord>,
    pub(super) inboxes: HashMap<String, Vec<RelayMessage>>,
    pub(super) pending_remote_replies: HashMap<String, RemoteReplyRoute>,
}

impl FederationInner {
    fn new() -> Self {
        Self {
            device_by_code: HashMap::new(),
            device_code_by_user: HashMap::new(),
            event_tickets: HashMap::new(),
            kept_threads: HashSet::new(),
            peers: HashMap::new(),
            inboxes: HashMap::new(),
            pending_remote_replies: HashMap::new(),
        }
    }
}

/// Shared state for device-code auth, SSE tickets, and cross-machine federation.
/// Durable tokens live exclusively in SQLite (`Store`).
pub struct FederationState {
    pub(super) inner: Mutex<FederationInner>,
}

impl Default for FederationState {
    fn default() -> Self {
        Self::new()
    }
}

impl FederationState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(FederationInner::new()),
        }
    }

    /// Tick federated peer heartbeat TTLs against `now` and return presence snapshots.
    pub(crate) fn tick_and_snapshot_peers(
        &self,
        now: u64,
        stale_after: u64,
        offline_after: u64,
    ) -> Vec<PeerPresenceSnapshot> {
        let Ok(mut inner) = self.inner.lock() else {
            return Vec::new();
        };
        let mut out = Vec::with_capacity(inner.peers.len());
        for rec in inner.peers.values_mut() {
            rec.status = transition_peer_status(
                rec.status,
                PeerEvent::Tick {
                    last_seen_at: rec.last_seen_at,
                    stale_after,
                    offline_after,
                },
                now,
            );
            out.push(PeerPresenceSnapshot {
                address: rec.address.clone(),
                name: rec.name.clone(),
                status: rec.status,
            });
        }
        out
    }

    /// Resolve an optional Bearer token directly against the durable SQLite `tokens` table.
    pub fn resolve_auth(
        &self,
        store_mutex: &Mutex<Store>,
        headers: &HeaderMap,
    ) -> Result<AuthContext, StatusCode> {
        let Some(raw_header) = headers.get("authorization") else {
            return Ok(AuthContext::Public);
        };
        let header_str = raw_header.to_str().map_err(|_| StatusCode::UNAUTHORIZED)?;
        let token = header_str
            .strip_prefix("Bearer ")
            .unwrap_or(header_str)
            .trim();
        if token.is_empty() {
            return Err(StatusCode::UNAUTHORIZED);
        }

        let store = store_mutex
            .lock()
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        match store.authenticate_scoped(token) {
            Ok(rec) => {
                let scope = TokenScope::from_str(&rec.scope).map_err(|_| StatusCode::UNAUTHORIZED)?;
                Ok(AuthContext::Scoped {
                    scope,
                    principal_id: rec.principal_id,
                })
            }
            Err(_) => Err(StatusCode::UNAUTHORIZED),
        }
    }

    /// Mint a short-lived SSE / `/api/wait` ticket bound to an authenticated principal.
    pub fn mint_event_ticket(
        &self,
        scope: TokenScope,
        principal_id: String,
        now: u64,
    ) -> Result<(String, u64), StatusCode> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        inner.event_tickets.retain(|_, rec| rec.expires_at > now);
        if inner.event_tickets.len() >= MAX_ACTIVE_EVENT_TICKETS {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        let ticket = generate_event_ticket();
        let expires_at = now.saturating_add(EVENT_TICKET_TTL_SECS);
        inner.event_tickets.insert(
            ticket.clone(),
            EventTicketRecord {
                scope,
                principal_id,
                expires_at,
            },
        );
        Ok((ticket, expires_at))
    }

    /// Resolve a short-lived SSE / `/api/wait` ticket, failing closed if unknown or expired.
    pub fn resolve_event_ticket(&self, ticket: &str, now: u64) -> Result<AuthContext, StatusCode> {
        let trimmed = ticket.trim();
        if trimmed.is_empty() {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        let valid = inner.event_tickets.get(trimmed).and_then(|rec| {
            if rec.expires_at > now {
                Some(AuthContext::Scoped {
                    scope: rec.scope,
                    principal_id: rec.principal_id.clone(),
                })
            } else {
                None
            }
        });
        match valid {
            Some(ctx) => Ok(ctx),
            None => {
                inner.event_tickets.remove(trimmed);
                Err(StatusCode::UNAUTHORIZED)
            }
        }
    }

    /// Resolve auth from `Authorization` header (preferred, fails closed on bad token) or an event ticket.
    pub fn resolve_auth_or_ticket(
        &self,
        store_mutex: &Mutex<Store>,
        headers: &HeaderMap,
        ticket: Option<&str>,
        now: u64,
    ) -> Result<AuthContext, StatusCode> {
        if headers.contains_key("authorization") {
            return self.resolve_auth(store_mutex, headers);
        }
        if let Some(t) = ticket {
            return self.resolve_event_ticket(t, now);
        }
        Ok(AuthContext::Public)
    }

    /// Resolve a `Principal` for thread/message write endpoints while enforcing scope boundaries.
    pub fn authenticate_write_principal(
        &self,
        store_mutex: &Mutex<Store>,
        headers: &HeaderMap,
    ) -> Result<Principal, StatusCode> {
        match self.resolve_auth(store_mutex, headers)? {
            AuthContext::Public => Ok(Principal::Public),
            AuthContext::Scoped {
                scope,
                principal_id,
            } => match scope {
                TokenScope::Human => Ok(Principal::Human { id: principal_id }),
                TokenScope::Agent => Ok(Principal::Agent { id: principal_id }),
                TokenScope::Read | TokenScope::Keep => Err(StatusCode::FORBIDDEN),
            },
        }
    }
}
