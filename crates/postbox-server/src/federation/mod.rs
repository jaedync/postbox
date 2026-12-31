//! Device-code login, scoped tokens, cross-machine peer relay, and daemon-to-daemon
//! federation forwarding.
//!
//! Every lifecycle uses an explicit closed enum with a single transition function:
//! - [`DeviceAuthState`] via [`transition_device_auth`]
//! - [`TokenScope`] & [`TokenStatus`] via [`transition_token`]
//! - [`PeerStatus`] via [`transition_peer_status`]

pub(crate) mod addresses;
#[cfg(test)]
mod addresses_tests;
mod auth;
mod crypto;
mod forward;
pub(crate) mod history;
mod http_client;
mod peers;
mod post_watches;
mod relay;
mod state;
mod types;
mod unlisted_name;
mod validation;

#[cfg(test)]
mod agent_wakes_model;
#[cfg(test)]
mod tests;

use std::sync::Arc;

use axum::extract::DefaultBodyLimit;
use axum::routing::{delete, get, post};
use axum::Router;

use crate::AppState;

pub(crate) use auth::verify_cookie_csrf;
pub use auth::{auth_scope_middleware, CachedAuth};
pub use crypto::sha256_hex;
pub use http_client::{
    http_request, http_request_pinned, http_request_with_headers, HttpClientError, HttpResponse,
    MAX_HTTP_RESPONSE_BYTES,
};
pub(crate) use peers::{
    drain_peer_inbox, find_named_peer, require_forum_listener, InboxCaller, NamedPeer,
};
pub use peers::{
    resolve_peer_last_activity, PEER_OFFLINE_AFTER_SECS, PEER_PRUNE_AFTER_SECS,
    PEER_STALE_AFTER_SECS,
};
pub(crate) use post_watches::PostWatch;
pub(crate) use relay::{
    enforce_ask_target, execute_peer_ask, execute_peer_reply, execute_peer_send, PeerAskInput,
    PeerAskOutcome, PeerReplyInput, PeerSendInput,
};
pub(crate) use state::{extract_credential_token, RpcRegisterInput};
pub use state::{
    extract_raw_auth_token, extract_session_cookie, FederationState, MAX_INBOX_MESSAGES_PER_PEER,
    REMOTE_REPLY_TTL_SECS, SESSION_COOKIE_NAME,
};
pub(crate) use types::ForumSender;
pub use types::{
    transition_device_auth, transition_peer_status, transition_remote_reply, transition_token,
    AuthContext, DeviceAuthCommand, DeviceAuthError, DeviceAuthState, ForwardEnvelope, PeerAddress,
    PeerEvent, PeerStatus, PeerTransport, PeerView, RelayMessage, RemoteReplyEvent,
    RemoteReplyPhase, ResolvedPeer, SessionLease, StreamAuth, StreamEndReason, TokenCommand,
    TokenMetadata, TokenScope, TokenStatus, TokenTransitionError,
};
pub use validation::{
    allow_local_federation, extract_peer_harness, extract_peer_model, principal_matches_peer,
    principal_owns_peer, require_relay_principal, require_relay_principal_with,
    resolve_effective_principal_key, resolve_peer_effective_key, resolve_thread_target,
    sanitize_harness, sanitize_model, ThreadTargetResolution, MAX_HARNESS_LEN, MAX_MODEL_LEN,
};
pub(crate) use validation::require_human;

/// Mount device-code auth, scoped token lifecycle, peer relay, and federation routes.
pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/auth/devices", get(auth::list_devices))
        .route("/api/auth/device/start", post(auth::device_start))
        .route(
            "/api/auth/device/pending/{user_code}",
            get(auth::device_pending),
        )
        .route("/api/auth/device/approve", post(auth::device_approve))
        .route("/api/auth/device/deny", post(auth::device_deny))
        .route("/api/auth/device/poll", post(auth::device_poll))
        .route("/api/events/ticket", post(auth::mint_event_ticket))
        .route("/api/tokens", get(auth::list_tokens).post(auth::create_token))
        .route("/api/tokens/{id}", delete(auth::revoke_token))
        .route("/api/threads/{id}/keep", post(auth::keep_thread))
        .route("/api/peers/register", post(peers::register_peer))
        .route("/api/peers/routes/{peer}", delete(peers::remove_remote_route))
        .route("/api/peers/release", post(peers::release_peer))
        .route("/api/peers/transfer", post(peers::transfer_peer))
        .route("/api/peers/heartbeat", post(peers::heartbeat_peer))
        .route("/api/peers/disconnect", post(peers::disconnect_peer))
        .route("/api/peers", get(peers::list_peers))
        .route("/api/peers/history", get(history::lookup))
        .route(
            "/api/peers/send",
            post(relay::peer_send).layer(DefaultBodyLimit::max(crate::RELAY_JSON_BODY_LIMIT)),
        )
        .route(
            "/api/peers/ask",
            post(relay::peer_ask).layer(DefaultBodyLimit::max(crate::RELAY_JSON_BODY_LIMIT)),
        )
        .route(
            "/api/peers/reply",
            post(relay::peer_reply).layer(DefaultBodyLimit::max(crate::RELAY_JSON_BODY_LIMIT)),
        )
        .route(
            "/api/peers/inbox/{peer}",
            get(relay::peer_inbox)
                .head(relay::peer_inbox_head_not_allowed)
                .post(relay::peer_inbox),
        )
        .route(
            "/api/federation/forward",
            post(forward::federation_forward)
                .layer(DefaultBodyLimit::max(crate::RELAY_JSON_BODY_LIMIT)),
        )
        .with_state(state)
}
