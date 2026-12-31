//! Race-free monotonic event journal, filtered SSE stream (`/api/events`),
//! and zero-polling long-wait endpoint (`/api/wait`).
//!
//! Every subscription lifecycle uses a closed enum ([`SubscriptionTarget`],
//! [`ResponseEventKind`], [`WaitSubscriptionState`]) and a single pure
//! transition function ([`transition_wait_subscription`]).

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Json;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use futures::stream::Stream;
use postbox_core::{DeliveryEvent, DeliveryKind};
use postbox_store::{NewActivity, PeerActivity};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use crate::federation::addresses::Pass;
use crate::{AppState, HubEvent};

mod notifications;

pub const DEFAULT_RING_CAPACITY: usize = 2048;
/// Limit retained JSON independently of event count in the in-memory ring buffer (16 MiB).
pub const MAX_REPLAY_BYTES: usize = 16 * 1024 * 1024;
/// Default maximum retained events in durable SQLite `event_replay`.
pub const DEFAULT_SQLITE_REPLAY_MAX_EVENTS: usize = 50_000;
/// Default maximum retained UTF-8 bytes in durable SQLite `event_replay` (256 MiB).
pub const DEFAULT_SQLITE_REPLAY_MAX_BYTES: usize = 256 * 1024 * 1024;
pub const SQLITE_REPLAY_MAX_EVENTS_ENV: &str = "POSTBOX_EVENT_REPLAY_MAX_EVENTS";
pub const SQLITE_REPLAY_MAX_BYTES_ENV: &str = "POSTBOX_EVENT_REPLAY_MAX_BYTES";
pub const DEFAULT_WAIT_TIMEOUT_MS: u64 = 30_000;
pub const MAX_WAIT_TIMEOUT_MS: u64 = 300_000;
pub const DEFAULT_MAX_CONCURRENT_SUBSCRIPTIONS: usize = 2048;
pub const DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL: usize = 1024;
pub const MAX_CONCURRENT_SUBSCRIPTIONS_ENV: &str = "POSTBOX_MAX_EVENT_SUBSCRIPTIONS";
pub const MAX_SUBSCRIPTIONS_PER_PRINCIPAL_ENV: &str = "POSTBOX_MAX_EVENT_SUBSCRIPTIONS_PER_PRINCIPAL";
const MAX_CONCURRENT_SUBSCRIPTIONS_CAP: usize = 16_384;
const SUBSCRIPTION_RETRY_AFTER_SECS: &str = "5";
pub const MAX_ACTIVE_ASK_WATCHERS: usize = 2048;

/// Closed target filter for response subscriptions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "target_kind", rename_all = "snake_case")]
pub enum SubscriptionTarget {
    Thread { thread_id: String },
    Artifact { artifact_id: String },
    Ask { ask_id: String },
    Peer { peer: String },
    All,
}

impl SubscriptionTarget {
    /// Validate and construct a single closed target from optional query parameters.
    pub fn from_query(
        thread_id: Option<String>,
        artifact_id: Option<String>,
        ask_id: Option<String>,
        peer: Option<String>,
    ) -> Result<Self, String> {
        let mut chosen: Option<SubscriptionTarget> = None;

        let mut pick = |val: Option<String>,
                        name: &str,
                        ctor: fn(String) -> SubscriptionTarget|
         -> Result<(), String> {
            if let Some(raw) = val {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(format!("query parameter `{name}` must not be empty"));
                }
                if chosen.is_some() {
                    return Err(
                        "specify at most one target filter: thread_id, artifact_id, ask_id, or peer"
                            .into(),
                    );
                }
                chosen = Some(ctor(trimmed.to_string()));
            }
            Ok(())
        };

        pick(thread_id, "thread_id", |id| SubscriptionTarget::Thread {
            thread_id: id,
        })?;
        pick(artifact_id, "artifact_id", |id| {
            SubscriptionTarget::Artifact { artifact_id: id }
        })?;
        pick(ask_id, "ask_id", |id| SubscriptionTarget::Ask {
            ask_id: id,
        })?;
        pick(peer, "peer", |p| SubscriptionTarget::Peer {
            peer: crate::federation::FederationState::normalize_peer_ref(&p),
        })?;

        Ok(chosen.unwrap_or(SubscriptionTarget::All))
    }

    pub fn matches(&self, ev: &SequencedEvent) -> bool {
        match self {
            SubscriptionTarget::All => true,
            // A reroute is a new delivery to a peer, not a new post in the topic.
            SubscriptionTarget::Thread { thread_id } => {
                ev.event.thread_id() == Some(thread_id)
                    && !matches!(ev.event, ResponseEventKind::ThreadReply { rerouted: true, .. })
            }
            SubscriptionTarget::Artifact { artifact_id } => match &ev.event {
                ResponseEventKind::FormAnswered {
                    artifact_id: aid, ..
                }
                | ResponseEventKind::ArtifactReviewed {
                    artifact_id: aid, ..
                } => aid == artifact_id,
                _ => false,
            },
            SubscriptionTarget::Ask { ask_id } => match &ev.event {
                ResponseEventKind::AskReplied { ask_id: aid, .. }
                | ResponseEventKind::AskFailed { ask_id: aid, .. } => aid == ask_id,
                _ => false,
            },
            SubscriptionTarget::Peer { peer } => match &ev.event {
                // An older hub stored the short name that the sender wrote.
                ResponseEventKind::PeerMessage { to, .. } => postbox_core::address::means(to, peer),
                ResponseEventKind::ThreadReply { notify_peer, .. } => {
                    notify_peer.as_deref() == Some(peer.as_str())
                }
                ResponseEventKind::AskFailed { asker, .. } => {
                    asker == peer || crate::federation::principal_matches_peer(peer, asker)
                }
                ResponseEventKind::ThreadStateChanged { deliveries, .. } => deliveries
                    .iter()
                    .any(|d| d.kind == DeliveryKind::Wake && d.agent == *peer),
                _ => false,
            },
        }
    }

    fn matches_federation_hub_event(&self, ev: &HubEvent) -> bool {
        match self {
            SubscriptionTarget::All => true,
            SubscriptionTarget::Thread { thread_id } => {
                ev.thread_id.as_deref() == Some(thread_id.as_str())
            }
            SubscriptionTarget::Artifact { .. }
            | SubscriptionTarget::Ask { .. }
            | SubscriptionTarget::Peer { .. } => false,
        }
    }
}

pub use postbox_store::artifacts::GateDecision;

/// Immutable recorded owner principals persisted alongside peer-scoped journal events.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct PeerEventOwners {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    from_owner_principal_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    to_owner_principal_id: Option<String>,
}

impl PeerEventOwners {
    fn is_empty(&self) -> bool {
        self.from_owner_principal_id.is_none() && self.to_owner_principal_id.is_none()
    }
}

/// Durable `event_replay` envelope preserving immutable peer ownership across hub restarts
/// while remaining backward-compatible with pre-migration replay JSON rows.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedJournalEvent {
    #[serde(flatten)]
    event: SequencedEvent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    from_owner_principal_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    to_owner_principal_id: Option<String>,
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

fn principal_matches_recorded_owner(
    caller_principal_id: &str,
    recorded_owner: Option<&str>,
    peer_addr: &str,
) -> bool {
    if let Some(owner) = recorded_owner {
        return owner == caller_principal_id;
    }
    crate::federation::principal_matches_peer(caller_principal_id, peer_addr)
}

#[derive(Clone)]
enum PeerVisibility {
    /// Human callers (and internal journal unit tests) see all events.
    All,
    /// `Read`, `Keep`, and `Relay` callers never see private peer-scoped events.
    None,
    /// `Agent` callers see peer-scoped events only when immutable recorded owner principals
    /// match `principal_id` (or legacy `NULL`-owner records match `principal_matches_peer`).
    Agent {
        principal_id: String,
        ask_peers: HashMap<String, postbox_store::activity::AskPeers>,
        explicit_ask_id: Option<String>,
        state: Option<Arc<AppState>>,
    },
}

fn lookup_durable_owner_opt(state: &AppState, peer: &str) -> Option<String> {
    if let Some(ref pool) = state.read_pool {
        return pool.checkout().lookup_peer_owner(peer).ok().flatten();
    }
    state
        .store
        .lock()
        .ok()
        .and_then(|s| s.lookup_peer_owner(peer).ok().flatten())
}

fn snapshot_all_ask_peers(state: &AppState) -> HashMap<String, postbox_store::activity::AskPeers> {
    let mut map = state
        .store
        .lock()
        .ok()
        .and_then(|s| s.list_ask_peers_with_owners().ok())
        .unwrap_or_default();
    for (id, (asker, target)) in state.liveness.snapshot_ask_peers() {
        map.entry(id).or_insert_with(|| postbox_store::activity::AskPeers {
            from_owner_principal_id: lookup_durable_owner_opt(state, &asker),
            to_owner_principal_id: lookup_durable_owner_opt(state, &target),
            asker,
            target: Some(target),
        });
    }
    for (id, (asker, target)) in state.federation.snapshot_pending_remote_reply_peers() {
        map.entry(id).or_insert_with(|| postbox_store::activity::AskPeers {
            from_owner_principal_id: lookup_durable_owner_opt(state, &asker),
            to_owner_principal_id: lookup_durable_owner_opt(state, &target),
            asker,
            target: Some(target),
        });
    }
    map
}

// Resolve the routing key once, before taking the journal lock. Stored
// deliveries use that key, while peer messages use the wire address.
struct JournalFilter {
    target: SubscriptionTarget,
    delivery_key: Option<String>,
    replies_only: bool,
    visibility: PeerVisibility,
    watcher_principal: Option<String>,
}

impl From<SubscriptionTarget> for JournalFilter {
    fn from(target: SubscriptionTarget) -> Self {
        Self {
            target,
            delivery_key: None,
            replies_only: false,
            visibility: PeerVisibility::All,
            watcher_principal: None,
        }
    }
}

impl JournalFilter {
    fn for_request(
        state: &Arc<AppState>,
        target: SubscriptionTarget,
        replies_only: bool,
        auth: &crate::federation::AuthContext,
    ) -> Result<Self, (StatusCode, Json<serde_json::Value>)> {
        let target = match target {
            SubscriptionTarget::Peer { peer } => {
                let canonical = match state.federation.resolve_peer(&peer) {
                    Ok(
                        crate::federation::ResolvedPeer::Local(addr)
                        | crate::federation::ResolvedPeer::Remote { address: addr, .. },
                    ) => addr.canonical(),
                    Ok(crate::federation::ResolvedPeer::Ambiguous(cands)) => {
                        let list: Vec<String> = cands.into_iter().map(|a| a.canonical()).collect();
                        return Err((
                            StatusCode::CONFLICT,
                            Json(serde_json::json!({
                                "error": format!(
                                    "peer `{peer}` is ambiguous ({}); specify a full peer address",
                                    list.join(", ")
                                ),
                                "code": "ambiguous_peer",
                            })),
                        ));
                    }
                    Ok(crate::federation::ResolvedPeer::Unknown(_)) | Err(_) => peer,
                };
                SubscriptionTarget::Peer { peer: canonical }
            }
            other => other,
        };
        let delivery_key = match &target {
            SubscriptionTarget::Peer { peer } => {
                crate::federation::resolve_peer_effective_key(state, peer)
            }
            _ => None,
        };
        let explicit_ask_id = match &target {
            SubscriptionTarget::Ask { ask_id } => Some(ask_id.clone()),
            _ => None,
        };
        let (visibility, watcher_principal) = match auth {
            crate::federation::AuthContext::Scoped {
                scope: crate::federation::TokenScope::Human,
                principal_id,
                ..
            } => (PeerVisibility::All, Some(principal_id.clone())),
            crate::federation::AuthContext::Scoped {
                scope: crate::federation::TokenScope::Agent,
                principal_id,
                ..
            } => (
                PeerVisibility::Agent {
                    principal_id: principal_id.clone(),
                    ask_peers: snapshot_all_ask_peers(state),
                    explicit_ask_id,
                    state: Some(Arc::clone(state)),
                },
                Some(principal_id.clone()),
            ),
            _ => (PeerVisibility::None, None),
        };
        Ok(Self {
            target,
            delivery_key,
            replies_only,
            visibility,
            watcher_principal,
        })
    }

    /// Refresh durable ask-participant snapshots outside `EventJournal::inner` lock
    /// (used only on broadcast lag recovery).
    fn refresh_snapshot(&mut self) {
        if let PeerVisibility::Agent {
            ask_peers,
            state: Some(st),
            ..
        } = &mut self.visibility
        {
            *ask_peers = snapshot_all_ask_peers(st);
        }
    }

    /// M3: Lightweight per-event live refresh avoiding full `peer_traffic` scans on Tokio workers.
    fn refresh_live_for_event(&mut self, ev: &SequencedEvent) {
        let PeerVisibility::Agent {
            ask_peers,
            state: Some(st),
            ..
        } = &mut self.visibility
        else {
            return;
        };
        if let ResponseEventKind::AskReplied { ask_id, .. } = &ev.event
            && !ask_peers.contains_key(ask_id)
        {
            if let Some(ref pool) = st.read_pool {
                if let Ok(Some(peers)) = pool.checkout().lookup_ask_peers(ask_id) {
                    ask_peers.insert(ask_id.clone(), peers);
                    return;
                }
            } else if let Ok(store) = st.store.lock()
                && let Ok(Some(peers)) = store.lookup_ask_peers(ask_id)
            {
                ask_peers.insert(ask_id.clone(), peers);
                return;
            }
            if let Some((asker, target)) = st
                .liveness
                .ask_peers(ask_id)
                .or_else(|| st.federation.pending_remote_reply_peers(ask_id))
            {
                ask_peers.insert(
                    ask_id.clone(),
                    postbox_store::activity::AskPeers {
                        from_owner_principal_id: lookup_durable_owner_opt(st, &asker),
                        to_owner_principal_id: lookup_durable_owner_opt(st, &target),
                        asker,
                        target: Some(target),
                    },
                );
            }
        }
    }

    fn allows_visibility(&self, ev: &SequencedEvent, owners: Option<&PeerEventOwners>) -> bool {
        use ResponseEventKind::*;
        let from_owner = owners.and_then(|o| o.from_owner_principal_id.as_deref());
        let to_owner = owners.and_then(|o| o.to_owner_principal_id.as_deref());
        match &self.visibility {
            PeerVisibility::All => true,
            PeerVisibility::None => !matches!(
                ev.event,
                PeerMessage { .. } | AskReplied { .. } | AskFailed { .. }
            ),
            PeerVisibility::Agent {
                principal_id,
                ask_peers,
                explicit_ask_id,
                state,
            } => match &ev.event {
                PeerMessage { from, to, .. } => {
                    principal_matches_recorded_owner(principal_id, from_owner, from)
                        || principal_matches_recorded_owner(principal_id, to_owner, to)
                }
                AskFailed { asker, target, .. } => {
                    principal_matches_recorded_owner(principal_id, from_owner, asker)
                        || principal_matches_recorded_owner(principal_id, to_owner, target)
                }
                AskReplied { ask_id, from, .. } => {
                    if principal_matches_recorded_owner(principal_id, from_owner, from) {
                        return true;
                    }
                    if let Some(asker_owner) = to_owner {
                        return asker_owner == principal_id;
                    }
                    if let Some(ask) = ask_peers.get(ask_id) {
                        let owns_asker = principal_matches_recorded_owner(
                            principal_id,
                            ask.from_owner_principal_id.as_deref(),
                            &ask.asker,
                        );
                        let owns_target = ask.target.as_deref().is_some_and(|t| {
                            principal_matches_recorded_owner(
                                principal_id,
                                ask.to_owner_principal_id.as_deref(),
                                t,
                            )
                        });
                        return owns_asker || owns_target;
                    }
                    // H2: For watcher-only asks with no recorded participants, verify that this
                    // principal is the recorded watcher owner rather than trusting explicit_ask_id blindly.
                    explicit_ask_id.as_deref() == Some(ask_id.as_str())
                        && state.as_ref().is_none_or(|st| {
                            st.event_journal.is_ask_watcher_owner(ask_id, principal_id)
                        })
                }
                _ => true,
            },
        }
    }

    fn matches(&self, ev: &SequencedEvent, owners: Option<&PeerEventOwners>) -> bool {
        use ResponseEventKind::*;
        if !self.allows_visibility(ev, owners) {
            return false;
        }
        if self.replies_only
            && !matches!(
                ev.event,
                FormAnswered { .. }
                    | ArtifactReviewed { .. }
                    | ThreadReply { .. }
                    | AskReplied { .. }
                    | AskFailed { .. }
                    | PeerMessage { .. }
            )
        {
            return false;
        }
        if let (Some(key), ThreadStateChanged { deliveries, .. }) = (&self.delivery_key, &ev.event)
            && deliveries
                .iter()
                .any(|d| d.kind == DeliveryKind::Wake && d.agent == *key)
        {
            return true;
        }
        self.target.matches(ev)
    }

    /// Match a live broadcast event (called outside `EventJournal::inner` lock), refreshing
    /// only lightweight in-memory / single-row lookups for peer-scoped events (M3).
    fn matches_live(&mut self, ev: &SequencedEvent, owners: Option<&PeerEventOwners>) -> bool {
        self.refresh_live_for_event(ev);
        self.matches(ev, owners)
    }
}

fn is_empty_slice(list: &[Box<str>]) -> bool {
    list.is_empty()
}

/// Closed response event payload emitted into [`EventJournal`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ResponseEventKind {
    FormAnswered {
        artifact_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        thread_id: Option<String>,
        via: String,
        principal_id: String,
        server_rev: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        artifact_rev: Option<u64>,
        #[serde(default)]
        gate_decision: GateDecision,
        answers: BTreeMap<String, serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        feedback: Option<Box<str>>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        unanswered: Vec<String>,
    },
    ThreadReply {
        thread_id: String,
        message_id: Box<str>,
        actor: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        actor_handle: Option<String>,
        via: Box<str>,
        body: Box<str>,
        message_kind: Box<str>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        notify_peer: Option<Box<str>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delivery_id: Option<Box<str>>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        rerouted: bool,
        /// All agents that get the post, when it goes to several.
        #[serde(default, skip_serializing_if = "is_empty_slice")]
        notified: Box<[Box<str>]>,
    },
    ThreadStateChanged {
        thread_id: String,
        phase: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        actor: Option<String>,
        deliveries: Vec<DeliveryEvent>,
    },
    AskReplied {
        ask_id: String,
        from: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from_handle: Option<Box<str>>,
        /// The replier's live label at reply time. Display only.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from_label: Option<Box<str>>,
        reply: String,
    },
    AskFailed {
        ask_id: String,
        asker: String,
        target: String,
        reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        cycle: Option<Vec<String>>,
    },
    PeerMessage {
        message_id: String,
        from: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from_handle: Option<Box<str>>,
        /// The sender's live label at send time. Display only.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from_label: Option<Box<str>>,
        to: String,
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        thread_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        ask_id: Option<String>,
    },
    ArtifactReviewed {
        artifact_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        thread_id: Option<String>,
        action: String,
        via: String,
        actor: String,
        summary: String,
    },
    MessageReaction {
        thread_id: String,
        message_id: String,
        actor: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        actor_handle: Option<String>,
        via: String,
        emoji: String,
        toggled: bool,
    },
    ThreadRead {
        thread_id: String,
        actor: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        actor_handle: Option<String>,
        via: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        last_read_message_id: Option<String>,
    },
    DeliveryUpdated {
        thread_id: String,
        artifact_id: String,
        delivery: postbox_store::DeliveryView,
    },
}

impl ResponseEventKind {
    /// Live publication and durable replay use the same answer envelope.
    pub(crate) fn form_answered(
        answer: postbox_store::artifacts::StoredFormAnswer,
        thread_id: Option<String>,
        gate_decision: GateDecision,
    ) -> Self {
        Self::FormAnswered {
            artifact_id: answer.artifact_id,
            thread_id,
            via: answer.via,
            principal_id: answer.principal_id,
            server_rev: answer.server_rev,
            artifact_rev: Some(answer.artifact_rev),
            gate_decision,
            answers: answer.answers,
            feedback: answer.feedback.map(String::into_boxed_str),
            unanswered: answer.unanswered,
        }
    }

    fn thread_id(&self) -> Option<&str> {
        match self {
            Self::FormAnswered { thread_id, .. }
            | Self::PeerMessage { thread_id, .. }
            | Self::ArtifactReviewed { thread_id, .. } => thread_id.as_deref(),
            Self::ThreadReply { thread_id, .. }
            | Self::ThreadStateChanged { thread_id, .. }
            | Self::MessageReaction { thread_id, .. }
            | Self::ThreadRead { thread_id, .. }
            | Self::DeliveryUpdated { thread_id, .. } => Some(thread_id),
            Self::AskReplied { .. } | Self::AskFailed { .. } => None,
        }
    }

    fn purged_by(&self, purge: postbox_store::ReplayPurge<'_>) -> bool {
        match purge {
            postbox_store::ReplayPurge::Thread(id) => self.thread_id() == Some(id),
            postbox_store::ReplayPurge::Artifact(id) => matches!(self,
                Self::FormAnswered { artifact_id, .. }
                | Self::ArtifactReviewed { artifact_id, .. }
                | Self::DeliveryUpdated { artifact_id, .. } if artifact_id == id
            ),
        }
    }

    pub fn kind_name(&self) -> &'static str {
        match self {
            ResponseEventKind::FormAnswered { .. } => "form_answered",
            ResponseEventKind::ThreadReply { .. } => "thread_reply",
            ResponseEventKind::ThreadStateChanged { .. } => "thread_state_changed",
            ResponseEventKind::AskReplied { .. } => "ask_replied",
            ResponseEventKind::AskFailed { .. } => "ask_failed",
            ResponseEventKind::PeerMessage { .. } => "peer_message",
            ResponseEventKind::ArtifactReviewed { .. } => "artifact_reviewed",
            ResponseEventKind::MessageReaction { .. } => "message_reaction",
            ResponseEventKind::ThreadRead { .. } => "thread_read",
            ResponseEventKind::DeliveryUpdated { .. } => "delivery_updated",
        }
    }
}

/// Monotonically sequenced event stored in the journal ring buffer and broadcast to subscribers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SequencedEvent {
    pub seq: u64,
    pub at: u64,
    #[serde(flatten)]
    pub event: ResponseEventKind,
}

/// Closed lifecycle state for a wait/replay subscription.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum WaitSubscriptionState {
    Subscribing {
        target: SubscriptionTarget,
        since: Option<u64>,
    },
    Replaying {
        target: SubscriptionTarget,
        cursor: u64,
    },
    Waiting {
        target: SubscriptionTarget,
        cursor: u64,
    },
    Matched {
        seq: u64,
    },
    TimedOut {
        last_seq: u64,
    },
    Closed,
}

/// Closed event set accepted by [`transition_wait_subscription`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WaitSubscriptionEvent {
    Subscribed { initial_cursor: u64 },
    ReplayDrained,
    EventMatched { seq: u64 },
    TimeoutElapsed { last_seq: u64 },
    Cancel,
}

/// Single pure transition function for [`WaitSubscriptionState`].
pub fn transition_wait_subscription(
    state: WaitSubscriptionState,
    event: WaitSubscriptionEvent,
) -> WaitSubscriptionState {
    match (state, event) {
        (_, WaitSubscriptionEvent::Cancel) => WaitSubscriptionState::Closed,
        (
            WaitSubscriptionState::Subscribing { target, .. },
            WaitSubscriptionEvent::Subscribed { initial_cursor },
        ) => WaitSubscriptionState::Replaying {
            target,
            cursor: initial_cursor,
        },
        (
            WaitSubscriptionState::Replaying { target, cursor },
            WaitSubscriptionEvent::ReplayDrained,
        ) => WaitSubscriptionState::Waiting { target, cursor },
        (
            WaitSubscriptionState::Replaying { cursor, .. }
            | WaitSubscriptionState::Waiting { cursor, .. },
            WaitSubscriptionEvent::EventMatched { seq },
        ) if seq > cursor => WaitSubscriptionState::Matched { seq },
        (
            WaitSubscriptionState::Waiting { .. },
            WaitSubscriptionEvent::TimeoutElapsed { last_seq },
        ) => WaitSubscriptionState::TimedOut { last_seq },
        (other, _) => other,
    }
}

struct JournalInner {
    next_seq: u64,
    capacity: usize,
    bytes: usize,
    buffer: VecDeque<(Arc<SequencedEvent>, usize)>,
    peer_owners_by_seq: HashMap<u64, PeerEventOwners>,
    sqlite_max_events: usize,
    sqlite_max_bytes: usize,
    sqlite_bytes: usize,
    sqlite_window: VecDeque<(u64, usize)>,
    sqlite_window_dirty: bool,
}

impl JournalInner {
    fn head_seq(&self) -> u64 {
        // Only a restored MAX head has no representable successor. Zero is never an event ID.
        self.next_seq.checked_sub(1).unwrap_or(u64::MAX)
    }

    fn ram_floor(&self) -> Option<u64> {
        self.buffer.front().map(|(ev, _)| ev.seq)
    }

    fn sqlite_floor(&self) -> Option<u64> {
        self.sqlite_window.front().map(|(seq, _)| *seq)
    }

    fn missed_after(&self, cursor: u64) -> u64 {
        match self.buffer.front() {
            Some((ev, _)) => ev.seq.saturating_sub(cursor.saturating_add(1)),
            None => self.head_seq().saturating_sub(cursor),
        }
    }

    fn missed_after_with_storage(&self, cursor: u64, is_wal: bool) -> u64 {
        if !is_wal {
            return self.missed_after(cursor);
        }
        let effective_floor = match (self.ram_floor(), self.sqlite_floor()) {
            (Some(r), Some(s)) => Some(r.min(s)),
            (Some(r), None) | (None, Some(r)) => Some(r),
            (None, None) => None,
        };
        match effective_floor {
            Some(floor) => floor.saturating_sub(cursor.saturating_add(1)),
            None => self.head_seq().saturating_sub(cursor),
        }
    }

    fn replay_after(
        &self,
        cursor: u64,
        filter: &JournalFilter,
        limit: usize,
    ) -> VecDeque<Arc<SequencedEvent>> {
        let start = self.buffer.partition_point(|(ev, _)| ev.seq <= cursor);
        self.buffer
            .range(start..)
            .filter(|(ev, _)| filter.matches(ev, self.peer_owners_by_seq.get(&ev.seq)))
            .take(limit)
            .map(|(ev, _)| Arc::clone(ev))
            .collect()
    }

    /// Compute the new RAM lower bound without evicting anything before the WAL commit.
    fn keep_from(&self, first_seq: u64, new_count: usize, new_bytes: usize) -> u64 {
        let mut bytes = self.bytes + new_bytes;
        for (i, (ev, size)) in self.buffer.iter().enumerate() {
            if self.buffer.len() - i + new_count <= self.capacity && bytes <= MAX_REPLAY_BYTES {
                return ev.seq;
            }
            bytes -= size;
        }
        first_seq.saturating_add(u64::from(bytes > MAX_REPLAY_BYTES))
    }

    /// Compute the new SQLite `event_replay` lower bound independently of the RAM ring.
    fn sqlite_keep_from(&self, first_seq: u64, new_count: usize, new_bytes: usize) -> u64 {
        let mut bytes = self.sqlite_bytes.saturating_add(new_bytes);
        for (i, (seq, size)) in self.sqlite_window.iter().enumerate() {
            if self.sqlite_window.len() - i + new_count <= self.sqlite_max_events
                && bytes <= self.sqlite_max_bytes
            {
                return *seq;
            }
            bytes = bytes.saturating_sub(*size);
        }
        first_seq.saturating_add(u64::from(bytes > self.sqlite_max_bytes))
    }

    /// Simulate sequential RAM and SQLite retention floors across a multi-event batch
    /// without mutating either window before the durable commit succeeds.
    fn simulate_retention_keep_froms(
        &self,
        staged_seqs_and_sizes: impl IntoIterator<Item = (u64, usize)>,
    ) -> Vec<(u64, u64)> {
        let mut sim_ram_window: VecDeque<(u64, usize)> = self
            .buffer
            .iter()
            .map(|(ev, size)| (ev.seq, *size))
            .collect();
        let mut sim_ram_bytes = self.bytes;
        let mut sim_sql_window: VecDeque<(u64, usize)> = self.sqlite_window.clone();
        let mut sim_sql_bytes = self.sqlite_bytes;
        let mut keep_froms = Vec::new();
        for (seq, size) in staged_seqs_and_sizes {
            let ram_keep_from = if size > MAX_REPLAY_BYTES {
                sim_ram_window.clear();
                sim_ram_bytes = 0;
                seq.saturating_add(1)
            } else {
                sim_ram_bytes = sim_ram_bytes.saturating_add(size);
                while sim_ram_window.len() + 1 > self.capacity
                    || sim_ram_bytes > MAX_REPLAY_BYTES
                {
                    let Some((_, removed)) = sim_ram_window.pop_front() else {
                        break;
                    };
                    sim_ram_bytes = sim_ram_bytes.saturating_sub(removed);
                }
                sim_ram_window.push_back((seq, size));
                sim_ram_window.front().map_or(seq, |(s, _)| *s)
            };
            let sqlite_keep_from = if size > self.sqlite_max_bytes {
                sim_sql_window.clear();
                sim_sql_bytes = 0;
                seq.saturating_add(1)
            } else {
                sim_sql_bytes = sim_sql_bytes.saturating_add(size);
                while sim_sql_window.len() + 1 > self.sqlite_max_events
                    || sim_sql_bytes > self.sqlite_max_bytes
                {
                    let Some((_, removed)) = sim_sql_window.pop_front() else {
                        break;
                    };
                    sim_sql_bytes = sim_sql_bytes.saturating_sub(removed);
                }
                sim_sql_window.push_back((seq, size));
                sim_sql_window.front().map_or(seq, |(s, _)| *s)
            };
            keep_froms.push((ram_keep_from, sqlite_keep_from));
        }
        keep_froms
    }

    fn retain_sqlite_event(&mut self, seq: u64, size: usize, keep_from: u64) {
        while self.sqlite_window.front().is_some_and(|(s, _)| *s < keep_from) {
            let (_, removed) = self.sqlite_window.pop_front().expect("front was present");
            self.sqlite_bytes = self.sqlite_bytes.saturating_sub(removed);
        }
        if seq >= keep_from {
            self.sqlite_bytes = self.sqlite_bytes.saturating_add(size);
            self.sqlite_window.push_back((seq, size));
        }
    }

    fn replace_sqlite_window(&mut self, rows: Vec<(u64, usize)>) {
        let head = self.head_seq();
        self.sqlite_window.clear();
        self.sqlite_bytes = 0;
        for (seq, size) in rows {
            if seq <= head {
                self.sqlite_bytes = self.sqlite_bytes.saturating_add(size);
                self.sqlite_window.push_back((seq, size));
            }
        }
        self.sqlite_window_dirty = false;
    }

    fn retain_event(&mut self, event: Arc<SequencedEvent>, size: usize, keep_from: u64) {
        self.retain_event_with_owners(event, PeerEventOwners::default(), size, keep_from);
    }

    fn retain_event_with_owners(
        &mut self,
        event: Arc<SequencedEvent>,
        owners: PeerEventOwners,
        size: usize,
        keep_from: u64,
    ) {
        while self.buffer.front().is_some_and(|(ev, _)| ev.seq < keep_from) {
            let (_, removed) = self.buffer.pop_front().expect("front was present");
            self.bytes -= removed;
        }
        // Keep a small tail beyond `keep_from` so live broadcast receivers still resolve owners.
        let owners_floor = keep_from.saturating_sub(64);
        self.peer_owners_by_seq.retain(|&seq, _| seq >= owners_floor);
        if !owners.is_empty() {
            self.peer_owners_by_seq.insert(event.seq, owners);
        }
        if event.seq >= keep_from {
            self.bytes += size;
            self.buffer.push_back((event, size));
        }
    }
}

/// Grace window preserving `/api/wait?ask_id=...` eligibility across a poll timeout reconnect.
const ASK_WATCHER_RECONNECT_GRACE_MS: u64 = 30_000;
const ASK_WATCHER_RECONNECT_GRACE: Duration = Duration::from_millis(ASK_WATCHER_RECONNECT_GRACE_MS);
/// Ownership TTL for `ask_watcher_owners`, aligned with `MAX_WAIT_TIMEOUT_MS` (300 s) plus
/// reconnect grace so a watcher-only ask waiting past 60 s never loses ownership early.
const ASK_WATCHER_OWNER_TTL: Duration =
    Duration::from_millis(MAX_WAIT_TIMEOUT_MS + ASK_WATCHER_RECONNECT_GRACE_MS);
const MAX_ASK_WATCHER_GRACE: usize = 2048;

#[derive(Debug, Clone, Copy)]
struct AskWatcherEntry {
    count: usize,
}

fn parse_env_limit(name: &str, default: usize, cap: usize) -> usize {
    match std::env::var(name) {
        Ok(raw) => raw
            .trim()
            .parse::<usize>()
            .ok()
            .filter(|n| *n > 0)
            .map(|n| n.min(cap))
            .unwrap_or_else(|| {
                tracing::warn!("{name} is not a positive integer; using {default}");
                default
            }),
        Err(_) => default,
    }
}

struct SubscriptionLimiterState {
    total: usize,
    max_total: usize,
    max_per_principal: usize,
    by_principal: HashMap<String, usize>,
}

impl SubscriptionLimiterState {
    fn from_env() -> Self {
        let max_total = parse_env_limit(
            MAX_CONCURRENT_SUBSCRIPTIONS_ENV,
            DEFAULT_MAX_CONCURRENT_SUBSCRIPTIONS,
            MAX_CONCURRENT_SUBSCRIPTIONS_CAP,
        );
        let max_per_principal = parse_env_limit(
            MAX_SUBSCRIPTIONS_PER_PRINCIPAL_ENV,
            DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL,
            max_total,
        )
        .min(max_total);
        Self {
            total: 0,
            max_total,
            max_per_principal,
            by_principal: HashMap::new(),
        }
    }
}

struct SubscriptionSlotGuard {
    principal_id: String,
    limiter: Arc<Mutex<SubscriptionLimiterState>>,
}

impl Drop for SubscriptionSlotGuard {
    fn drop(&mut self) {
        if let Ok(mut state) = self.limiter.lock() {
            state.total = state.total.saturating_sub(1);
            if let Some(count) = state.by_principal.get_mut(&self.principal_id) {
                if *count <= 1 {
                    state.by_principal.remove(&self.principal_id);
                } else {
                    *count -= 1;
                }
            }
        }
    }
}

struct AskWatcherGuard {
    ask_id: String,
    owner_principal: Option<String>,
    registry: Arc<Mutex<HashMap<String, AskWatcherEntry>>>,
    grace: Arc<Mutex<HashMap<String, std::time::Instant>>>,
    owners: Arc<Mutex<HashMap<String, (std::time::Instant, String)>>>,
}

impl Drop for AskWatcherGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.registry.lock()
            && let Some(entry) = map.get_mut(&self.ask_id)
        {
            if entry.count <= 1 {
                map.remove(&self.ask_id);
            } else {
                entry.count -= 1;
            }
        }
    }
}

/// Durable persistence hook for advancing the monotonic event journal sequence counter.
pub trait EventSeqPersister: Send + Sync {
    fn persist_seq(&self, seq: u64, at: u64) -> Result<(), String>;
}

/// Closed error enum returned when opening a live or replayed journal subscription fails.
#[derive(Debug)]
enum SubscribeError {
    HistoryUnavailable(HistoryUnavailable),
    AskWatcherCapacityExceeded,
}

impl From<HistoryUnavailable> for SubscribeError {
    fn from(err: HistoryUnavailable) -> Self {
        Self::HistoryUnavailable(err)
    }
}

/// Structured HTTP error for `/api/events` and `/api/wait` supporting `Retry-After` on 429.
pub struct EventHttpError {
    status: StatusCode,
    retry_after: Option<&'static str>,
    body: serde_json::Value,
}

impl EventHttpError {
    fn json(status: StatusCode, body: serde_json::Value) -> Self {
        Self {
            status,
            retry_after: None,
            body,
        }
    }

    fn too_many_subscriptions() -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            retry_after: Some(SUBSCRIPTION_RETRY_AFTER_SECS),
            body: serde_json::json!({
                "error": "too many active event subscriptions; retry later",
                "code": "subscription_limit_exceeded",
            }),
        }
    }

    fn ask_watcher_capacity() -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            retry_after: Some(SUBSCRIPTION_RETRY_AFTER_SECS),
            body: serde_json::json!({
                "error": "too many active ask watchers; retry later",
                "code": "ask_watcher_limit_exceeded",
            }),
        }
    }

    fn from_subscribe_err(err: SubscribeError) -> Self {
        match err {
            SubscribeError::HistoryUnavailable(h) => {
                let (status, Json(body)) = h.response();
                Self::json(status, body)
            }
            SubscribeError::AskWatcherCapacityExceeded => Self::ask_watcher_capacity(),
        }
    }
}

impl From<(StatusCode, Json<serde_json::Value>)> for EventHttpError {
    fn from((status, Json(body)): (StatusCode, Json<serde_json::Value>)) -> Self {
        Self::json(status, body)
    }
}

impl IntoResponse for EventHttpError {
    fn into_response(self) -> Response {
        let mut resp = (self.status, Json(self.body)).into_response();
        if let Some(secs) = self.retry_after {
            resp.headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from_static(secs));
        }
        resp
    }
}

/// The database could not give the answers that are older than the ring. A page without them would
/// move the reader's cursor past replies that it never got, so the caller must ask again.
#[derive(Debug)]
struct HistoryUnavailable;

impl HistoryUnavailable {
    fn response(self) -> (StatusCode, Json<serde_json::Value>) {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({ "error": "The reply history is not available. Try again with the same cursor." })),
        )
    }
}

fn earlier_answers_locked(
    store: &postbox_store::Store,
    target: &SubscriptionTarget,
    since: u64,
    through: u64,
    limit: usize,
) -> Result<Vec<SequencedEvent>, HistoryUnavailable> {
    use postbox_store::artifacts::AnswerTarget;
    let filter = match target {
        SubscriptionTarget::Artifact { artifact_id } => AnswerTarget::Artifact(artifact_id),
        SubscriptionTarget::Thread { thread_id } => AnswerTarget::Thread(thread_id),
        _ => return Ok(Vec::new()),
    };
    let rows = store
        .replay_answers(filter, since, through, limit)
        .map_err(|error| {
            tracing::error!(%error, "failed to recover form answer history");
            HistoryUnavailable
        })?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let answer = row.answer;
            SequencedEvent {
                seq: row.seq,
                at: answer.created_at,
                event: ResponseEventKind::form_answered(answer, row.thread_id, row.gate_decision),
            }
        })
        .collect())
}

fn replay_sqlite_prefix_locked(
    store: &postbox_store::Store,
    filter: &JournalFilter,
    after_seq: u64,
    through_seq: u64,
    limit: usize,
) -> Result<Vec<Arc<SequencedEvent>>, HistoryUnavailable> {
    if through_seq <= after_seq || limit == 0 {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    store
        .replay_range_visit(after_seq, through_seq, |json| {
            if let Ok(persisted) = serde_json::from_str::<PersistedJournalEvent>(json) {
                let owners = PeerEventOwners {
                    from_owner_principal_id: persisted.from_owner_principal_id,
                    to_owner_principal_id: persisted.to_owner_principal_id,
                };
                let owners_ref = (!owners.is_empty()).then_some(&owners);
                if filter.matches(&persisted.event, owners_ref) {
                    out.push(Arc::new(persisted.event));
                    if out.len() >= limit {
                        return false;
                    }
                }
            }
            true
        })
        .map_err(|error| {
            tracing::error!(%error, "failed to recover SQLite event replay history");
            HistoryUnavailable
        })?;
    Ok(out)
}

struct WalPrefixRecovery {
    events: Vec<Arc<SequencedEvent>>,
    missed: u64,
}

#[allow(clippy::too_many_arguments)]
fn recover_wal_prefix_locked(
    store: &postbox_store::Store,
    filter: &JournalFilter,
    cursor: u64,
    head: u64,
    ram_floor: Option<u64>,
    ram_through: u64,
    sqlite_through: u64,
    initial_missed: u64,
    limit: usize,
) -> Result<WalPrefixRecovery, HistoryUnavailable> {
    if cursor >= ram_through {
        return Ok(WalPrefixRecovery {
            events: Vec::new(),
            missed: initial_missed,
        });
    }
    // Inspect live SQLite MIN(seq) under the store lock so rows evicted externally or
    // between lock transitions are counted in `missed` and recovered via `earlier_answers`.
    let live_sqlite_floor = store.replay_min_seq().map_err(|error| {
        tracing::error!(%error, "failed to read SQLite event replay floor");
        HistoryUnavailable
    })?;
    let live_sqlite_through = live_sqlite_floor
        .map_or(head, |f| f.saturating_sub(1))
        .max(sqlite_through);
    let effective_floor = match (ram_floor, live_sqlite_floor) {
        (Some(r), Some(s)) => Some(r.min(s)),
        (Some(r), None) | (None, Some(r)) => Some(r),
        (None, None) => None,
    };
    let live_missed = match effective_floor {
        Some(floor) => floor.saturating_sub(cursor.saturating_add(1)),
        None => head.saturating_sub(cursor),
    };
    let missed = initial_missed.max(live_missed);
    if limit == 0 {
        return Ok(WalPrefixRecovery {
            events: Vec::new(),
            missed,
        });
    }
    // Clamp form-answer recovery to `ram_through` so answers still in RAM are never duplicated.
    let answers_through = live_sqlite_through.min(ram_through);
    let mut prefix = Vec::new();
    if cursor < answers_through {
        let answers = earlier_answers_locked(store, &filter.target, cursor, answers_through, limit)?;
        prefix.extend(answers.into_iter().map(Arc::new));
    }
    if prefix.len() < limit {
        let sqlite_after = cursor.max(answers_through);
        if sqlite_after < ram_through {
            let remaining = limit - prefix.len();
            let sqlite_events =
                replay_sqlite_prefix_locked(store, filter, sqlite_after, ram_through, remaining)?;
            prefix.extend(sqlite_events);
        }
    }
    Ok(WalPrefixRecovery {
        events: prefix,
        missed,
    })
}

#[derive(Clone)]
enum JournalStorage {
    Memory,
    Counter(Arc<dyn EventSeqPersister>),
    Wal(Arc<Mutex<postbox_store::Store>>),
}

/// Broadcast sender carrying immutable [`PeerEventOwners`] alongside each live event so
/// subscribers never lose ownership metadata during concurrent purges or ring evictions (M-R1-1).
#[derive(Clone)]
struct JournalBroadcast(broadcast::Sender<(Arc<SequencedEvent>, PeerEventOwners)>);

impl JournalBroadcast {
    fn channel(capacity: usize) -> Self {
        let (tx, _) = broadcast::channel(capacity);
        Self(tx)
    }

    fn send(
        &self,
        event: Arc<SequencedEvent>,
    ) -> Result<usize, broadcast::error::SendError<(Arc<SequencedEvent>, PeerEventOwners)>> {
        self.0.send((event, PeerEventOwners::default()))
    }

    fn send_with_owners(
        &self,
        event: Arc<SequencedEvent>,
        owners: PeerEventOwners,
    ) -> Result<usize, broadcast::error::SendError<(Arc<SequencedEvent>, PeerEventOwners)>> {
        self.0.send((event, owners))
    }

    fn subscribe(&self) -> broadcast::Receiver<(Arc<SequencedEvent>, PeerEventOwners)> {
        self.0.subscribe()
    }

    fn receiver_count(&self) -> usize {
        self.0.receiver_count()
    }
}

/// Active subscription handle created by [`EventJournal::subscribe`].
pub struct JournalSubscription {
    filter: JournalFilter,
    replayed: VecDeque<Arc<SequencedEvent>>,
    replay_through: u64,
    last_seq: u64,
    cursor_reset: bool,
    missed: u64,
    rx: broadcast::Receiver<(Arc<SequencedEvent>, PeerEventOwners)>,
    inner: Arc<Mutex<JournalInner>>,
    storage: JournalStorage,
    _ask_guard: Option<AskWatcherGuard>,
}

/// Item emitted by [`JournalSubscription::next_item`].
#[derive(Debug, Clone, PartialEq)]
pub enum JournalStreamItem {
    Event(SequencedEvent),
    Lagged { missed: u64 },
}

impl JournalSubscription {
    pub fn last_seq(&self) -> u64 {
        self.last_seq
    }

    /// True when the caller's `since` cursor exceeded the journal head and was rebased to `head_seq`.
    pub fn cursor_reset(&self) -> bool {
        self.cursor_reset
    }

    /// Pop the next matching event or report broadcast lag after recovering buffered matches.
    pub async fn next_item(&mut self) -> Option<JournalStreamItem> {
        loop {
            if let Some(ev) = self.replayed.pop_front() {
                if ev.seq > self.last_seq {
                    self.last_seq = ev.seq;
                    return Some(JournalStreamItem::Event(Arc::unwrap_or_clone(ev)));
                }
                continue;
            }

            // The snapshot has no remaining unread matches, so its nonmatching
            // tail now counts as consumed, including at a timeout boundary.
            self.last_seq = self.last_seq.max(self.replay_through);
            match self.rx.recv().await {
                Ok((ev, owners)) => {
                    if ev.seq <= self.last_seq {
                        continue;
                    }
                    self.last_seq = ev.seq;
                    let owners_ref = (!owners.is_empty()).then_some(&owners);
                    if self.filter.matches_live(&ev, owners_ref) {
                        return Some(JournalStreamItem::Event(Arc::unwrap_or_clone(ev)));
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    // Refresh ownership snapshot BEFORE taking `store` or `self.inner` locks.
                    self.filter.refresh_snapshot();
                    let is_wal = matches!(self.storage, JournalStorage::Wal(_));
                    // Hold `store -> inner` across resync, snapshot, and SQLite prefix read so
                    // concurrent publications cannot evict rows between the two reads.
                    let store_guard = match &self.storage {
                        JournalStorage::Wal(store) => Some(store.lock().ok()),
                        JournalStorage::Counter(_) | JournalStorage::Memory => None,
                    };
                    let mut wal_resync_failed = false;
                    if let Some(Some(store)) = store_guard.as_ref() {
                        let dirty = self
                            .inner
                            .lock()
                            .expect("event journal mutex poisoned")
                            .sqlite_window_dirty;
                        if dirty {
                            match store.replay_metadata() {
                                Ok(meta) => {
                                    self.inner
                                        .lock()
                                        .expect("event journal mutex poisoned")
                                        .replace_sqlite_window(meta);
                                }
                                Err(_) => {
                                    wal_resync_failed = true;
                                }
                            }
                        }
                    } else if is_wal {
                        wal_resync_failed = true;
                    }
                    // Rejoin at the snapshot boundary. Only signal actual history
                    // loss, not a slow receiver that can still catch up in full.
                    let (head, ram_floor, ram_through, sqlite_through, mut missed, mut ram_replayed) = {
                        let inner = self.inner.lock().expect("event journal mutex poisoned");
                        self.rx = self.rx.resubscribe();
                        let head = inner.head_seq();
                        let ram_floor = inner.ram_floor();
                        let ram_through = ram_floor.map_or(head, |f| f.saturating_sub(1));
                        let sqlite_through = inner
                            .sqlite_floor()
                            .map_or(head, |f| f.saturating_sub(1));
                        let ram_replayed = inner.replay_after(self.last_seq, &self.filter, usize::MAX);
                        let missed = inner.missed_after_with_storage(self.last_seq, is_wal);
                        (head, ram_floor, ram_through, sqlite_through, missed, ram_replayed)
                    };
                    if is_wal && self.last_seq < ram_through {
                        if let Some(Some(store)) = store_guard.as_ref()
                            && !wal_resync_failed
                        {
                            match store.replay_min_seq() {
                                Ok(live_sqlite_floor) => {
                                    let effective_sqlite_through = live_sqlite_floor
                                        .map_or(head, |f| f.saturating_sub(1))
                                        .max(sqlite_through);
                                    let effective_floor = match (ram_floor, live_sqlite_floor) {
                                        (Some(r), Some(s)) => Some(r.min(s)),
                                        (Some(r), None) | (None, Some(r)) => Some(r),
                                        (None, None) => None,
                                    };
                                    let live_missed = match effective_floor {
                                        Some(floor) => {
                                            floor.saturating_sub(self.last_seq.saturating_add(1))
                                        }
                                        None => head.saturating_sub(self.last_seq),
                                    };
                                    missed = missed.max(live_missed);
                                    let sqlite_after = self.last_seq.max(effective_sqlite_through);
                                    if sqlite_after < ram_through {
                                        match replay_sqlite_prefix_locked(
                                            store,
                                            &self.filter,
                                            sqlite_after,
                                            ram_through,
                                            usize::MAX,
                                        ) {
                                            Ok(sqlite_events) => {
                                                for ev in sqlite_events.into_iter().rev() {
                                                    ram_replayed.push_front(ev);
                                                }
                                            }
                                            Err(_) => {
                                                missed = missed.saturating_add(
                                                    ram_through.saturating_sub(sqlite_after),
                                                );
                                            }
                                        }
                                    }
                                }
                                Err(_) => {
                                    let sqlite_after = self.last_seq.max(sqlite_through);
                                    missed = missed
                                        .saturating_add(ram_through.saturating_sub(sqlite_after));
                                }
                            }
                        } else {
                            let sqlite_after = self.last_seq.max(sqlite_through);
                            missed =
                                missed.saturating_add(ram_through.saturating_sub(sqlite_after));
                        }
                    }
                    drop(store_guard);
                    self.replayed = ram_replayed;
                    self.replay_through = head;
                    if missed > 0 {
                        self.missed = self.missed.saturating_add(missed);
                        return Some(JournalStreamItem::Lagged { missed });
                    }
                }
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    }

    /// Pop the next matching event, replaying buffered matches first and deduplicating by `seq`.
    pub async fn next_event(&mut self) -> Option<SequencedEvent> {
        loop {
            match self.next_item().await? {
                JournalStreamItem::Event(ev) => return Some(ev),
                JournalStreamItem::Lagged { .. } => continue,
            }
        }
    }
}

/// Result of [`EventJournal::wait_next`].
#[derive(Debug, Clone, PartialEq)]
pub enum WaitOutcome {
    Matched(SequencedEvent),
    TimedOut { last_seq: u64, cursor_reset: bool },
}

/// Thread-safe, strictly monotonic event journal with bounded replay buffer and zero-race subscriptions.
#[derive(Clone)]
pub struct EventJournal {
    publish_gate: Arc<Mutex<()>>,
    inner: Arc<Mutex<JournalInner>>,
    tx: JournalBroadcast,
    ask_watchers: Arc<Mutex<HashMap<String, AskWatcherEntry>>>,
    ask_watcher_grace: Arc<Mutex<HashMap<String, std::time::Instant>>>,
    ask_watcher_owners: Arc<Mutex<HashMap<String, (std::time::Instant, String)>>>,
    max_ask_watchers: Arc<std::sync::atomic::AtomicUsize>,
    subscription_limiter: Arc<Mutex<SubscriptionLimiterState>>,
    storage: JournalStorage,
}

impl Default for EventJournal {
    fn default() -> Self {
        Self::new()
    }
}

impl AppState {
    pub(crate) fn record_peer_traffic(
        &self,
        sender: &str,
        activity: NewActivity,
        event: Option<ResponseEventKind>,
    ) {
        let at = activity.created_at;
        self.publish_traffic(sender, PeerActivity::Message(&activity), event, at);
        self.broadcast_peer_activity_for(activity.thread_id, Some(activity.from_handle), at);
    }

    pub(crate) fn record_local_reply(
        &self,
        sender: &str,
        ask_id: &str,
        from: &str,
        reply: &str,
        latency_ms: Option<u64>,
        at: u64,
    ) {
        let handle = self.resolve_peer_handle(from, "agent", at);
        let activity = PeerActivity::Reply {
            correlation_id: ask_id,
            peer: from,
            handle: &handle,
            body: reply,
            latency_ms,
        };
        let event = ResponseEventKind::AskReplied {
            ask_id: ask_id.into(),
            from: from.into(),
            from_handle: Some(Box::from(handle.as_str())),
            from_label: self
                .federation
                .lookup_peer_label_for(from, &handle)
                .map(Box::from),
            reply: reply.into(),
        };
        self.publish_traffic(sender, activity, Some(event), at);
        self.broadcast_peer_activity_for(None, Some(handle), at);
    }

    fn publish_traffic(
        &self,
        sender: &str,
        activity: PeerActivity<'_>,
        event: Option<ResponseEventKind>,
        at: u64,
    ) {
        match event {
            Some(event) if matches!(self.event_journal.storage, JournalStorage::Wal(_)) => {
                self.event_journal
                    .publish_recorded(event, at, Some((sender, activity)));
            }
            // Custom journals do not own the activity store.
            other => {
                let mut store = self.store.lock().expect("store mutex poisoned");
                if let Err(err) = store.record_peer_activity(sender, activity, at) {
                    tracing::warn!(error = %err, "cannot record peer activity");
                }
                drop(store);
                if let Some(event) = other {
                    self.event_journal.publish(event, at);
                }
            }
        }
    }
}

impl EventJournal {
    pub fn new() -> Self {
        Self::with_capacity(DEFAULT_RING_CAPACITY)
    }

    pub fn with_capacity(capacity: usize) -> Self {
        Self::with_persistence(capacity, 0, None)
    }

    /// Construct a journal initialized from a persisted `initial_head_seq` with an optional durable persister.
    pub fn with_persistence(
        capacity: usize,
        initial_head_seq: u64,
        persister: Option<Arc<dyn EventSeqPersister>>,
    ) -> Self {
        let storage = persister.map_or(JournalStorage::Memory, JournalStorage::Counter);
        Self::build(capacity, initial_head_seq, storage)
    }

    pub(crate) fn from_store(store: Arc<Mutex<postbox_store::Store>>, head: u64) -> Self {
        let journal = Self::build(DEFAULT_RING_CAPACITY, head, JournalStorage::Wal(Arc::clone(&store)));
        journal.observe_purges(&mut store.lock().expect("store mutex poisoned"));
        journal
    }

    fn build(capacity: usize, initial_head_seq: u64, storage: JournalStorage) -> Self {
        let cap = capacity.max(1);
        let sqlite_max_events = parse_env_limit(
            SQLITE_REPLAY_MAX_EVENTS_ENV,
            DEFAULT_SQLITE_REPLAY_MAX_EVENTS,
            usize::MAX,
        );
        let sqlite_max_bytes = parse_env_limit(
            SQLITE_REPLAY_MAX_BYTES_ENV,
            DEFAULT_SQLITE_REPLAY_MAX_BYTES,
            usize::MAX,
        );
        // A slow reader recovers from the bounded replay window. Do not retain
        // another full window of potentially large payloads in the live queue.
        let tx = JournalBroadcast::channel(cap.min(32));
        let mut inner = JournalInner {
            next_seq: initial_head_seq.checked_add(1).unwrap_or(0),
            capacity: cap,
            bytes: 0,
            buffer: VecDeque::with_capacity(cap.min(DEFAULT_RING_CAPACITY)),
            peer_owners_by_seq: HashMap::new(),
            sqlite_max_events,
            sqlite_max_bytes,
            sqlite_bytes: 0,
            sqlite_window: VecDeque::new(),
            sqlite_window_dirty: false,
        };
        if let JournalStorage::Wal(store) = &storage {
            let guard = store.lock().expect("store mutex poisoned");
            let rows = guard.replay_window(cap, MAX_REPLAY_BYTES);
            let meta = guard.replay_metadata();
            drop(guard);
            match rows {
                Ok(rows) => {
                    for row in rows {
                        match serde_json::from_str::<PersistedJournalEvent>(&row) {
                            Ok(persisted) if persisted.event.seq <= initial_head_seq => {
                                let owners = PeerEventOwners {
                                    from_owner_principal_id: persisted.from_owner_principal_id,
                                    to_owner_principal_id: persisted.to_owner_principal_id,
                                };
                                if !owners.is_empty() {
                                    inner.peer_owners_by_seq.insert(persisted.event.seq, owners);
                                }
                                inner.bytes += row.len();
                                inner.buffer.push_back((Arc::new(persisted.event), row.len()));
                            }
                            Ok(persisted) => tracing::warn!(seq = persisted.event.seq, "event is ahead of the persisted head"),
                            Err(err) => tracing::warn!(error = %err, "cannot restore replay event"),
                        }
                    }
                }
                Err(err) => tracing::error!(error = %err, "cannot restore event replay window"),
            }
            match meta {
                Ok(meta_rows) => inner.replace_sqlite_window(meta_rows),
                Err(err) => tracing::error!(error = %err, "cannot restore SQLite replay metadata"),
            }
        }
        Self {
            publish_gate: Arc::new(Mutex::new(())),
            inner: Arc::new(Mutex::new(inner)),
            tx,
            ask_watchers: Arc::new(Mutex::new(HashMap::new())),
            ask_watcher_grace: Arc::new(Mutex::new(HashMap::new())),
            ask_watcher_owners: Arc::new(Mutex::new(HashMap::new())),
            max_ask_watchers: Arc::new(std::sync::atomic::AtomicUsize::new(
                MAX_ACTIVE_ASK_WATCHERS,
            )),
            subscription_limiter: Arc::new(Mutex::new(SubscriptionLimiterState::from_env())),
            storage,
        }
    }

    /// Mirror the WAL's cascading deletes, including automatic trash expiry. Only
    /// capture the cache, never the persister (which itself holds the store).
    fn observe_purges(&self, store: &mut postbox_store::Store) {
        let inner = Arc::clone(&self.inner);
        store.on_replay_purge(move |purge| {
            let mut inner = inner.lock().expect("event journal mutex poisoned");
            let JournalInner {
                buffer,
                bytes,
                peer_owners_by_seq,
                sqlite_window_dirty,
                ..
            } = &mut *inner;
            buffer.retain(|(ev, size)| {
                if ev.event.purged_by(purge) {
                    *bytes -= size;
                    peer_owners_by_seq.remove(&ev.seq);
                    return false;
                }
                true
            });
            *sqlite_window_dirty = true;
        });
    }

    /// Resync SQLite replay window metadata when a prior purge altered `event_replay`.
    /// Caller MUST already hold `store` lock (obeys `store -> inner` lock order).
    pub(super) fn sync_sqlite_window_with_store(&self, store: &postbox_store::Store) {
        let dirty = self
            .inner
            .lock()
            .expect("event journal mutex poisoned")
            .sqlite_window_dirty;
        if dirty {
            match store.replay_metadata() {
                Ok(meta) => {
                    self.inner
                        .lock()
                        .expect("event journal mutex poisoned")
                        .replace_sqlite_window(meta);
                }
                Err(err) => {
                    tracing::error!(error = %err, "cannot resync SQLite replay metadata");
                }
            }
        }
    }

    fn sync_sqlite_window_locked(&self, store: &postbox_store::Store) -> Result<(), HistoryUnavailable> {
        let dirty = self
            .inner
            .lock()
            .expect("event journal mutex poisoned")
            .sqlite_window_dirty;
        if !dirty {
            return Ok(());
        }
        let meta = store.replay_metadata().map_err(|error| {
            tracing::error!(%error, "failed to resync SQLite replay metadata");
            HistoryUnavailable
        })?;
        // Caller holds `store` lock across `replace_sqlite_window` (`store -> inner`),
        // preventing a concurrent publisher from advancing SQLite before we install `meta`.
        self.inner
            .lock()
            .expect("event journal mutex poisoned")
            .replace_sqlite_window(meta);
        Ok(())
    }

    #[cfg(test)]
    fn sync_sqlite_window_if_dirty(&self) -> Result<(), HistoryUnavailable> {
        let JournalStorage::Wal(store) = &self.storage else {
            return Ok(());
        };
        let dirty = self
            .inner
            .lock()
            .expect("event journal mutex poisoned")
            .sqlite_window_dirty;
        if !dirty {
            return Ok(());
        }
        let guard = store.lock().map_err(|_| {
            tracing::error!("store mutex poisoned during replay metadata resync");
            HistoryUnavailable
        })?;
        self.sync_sqlite_window_locked(&guard)
    }

    /// Override SQLite `event_replay` retention limits (for deterministic tests and runtime tuning).
    pub fn set_sqlite_replay_limits(&self, max_events: usize, max_bytes: usize) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.sqlite_max_events = max_events.max(1);
            inner.sqlite_max_bytes = max_bytes.max(1);
        }
    }

    /// Return the latest assigned sequence number (`0` before the first event).
    pub fn head_seq(&self) -> u64 {
        self.inner
            .lock()
            .map(|inner| inner.head_seq())
            .unwrap_or(0)
    }

    /// Return true if at least one live subscriber is actively waiting on `ask_id`.
    pub fn has_ask_watcher(&self, ask_id: &str) -> bool {
        self.ask_watchers
            .lock()
            .map(|map| map.get(ask_id).is_some_and(|e| e.count > 0))
            .unwrap_or(false)
    }

    /// Return the current number of active tracked `ask_id` keys in `ask_watchers`.
    pub fn active_ask_watcher_count(&self) -> usize {
        self.ask_watchers.lock().map(|map| map.len()).unwrap_or(0)
    }

    /// Override per-hub live subscription limits (for deterministic tests and runtime tuning).
    pub fn set_subscription_limits(&self, max_total: usize, max_per_principal: usize) {
        if let Ok(mut state) = self.subscription_limiter.lock() {
            let total = max_total.clamp(1, MAX_CONCURRENT_SUBSCRIPTIONS_CAP);
            state.max_total = total;
            state.max_per_principal = max_per_principal.clamp(1, total);
        }
    }

    /// Override the maximum number of distinct tracked `ask_id` entries in `ask_watchers`.
    pub fn set_max_ask_watchers(&self, limit: usize) {
        self.max_ask_watchers
            .store(limit.max(1), std::sync::atomic::Ordering::Relaxed);
    }

    fn try_acquire_subscription_slot(
        &self,
        principal_id: &str,
    ) -> Result<SubscriptionSlotGuard, EventHttpError> {
        let mut state = self
            .subscription_limiter
            .lock()
            .map_err(|_| EventHttpError::too_many_subscriptions())?;
        let current_for_principal = state.by_principal.get(principal_id).copied().unwrap_or(0);
        if state.total >= state.max_total || current_for_principal >= state.max_per_principal {
            return Err(EventHttpError::too_many_subscriptions());
        }
        state.total += 1;
        *state
            .by_principal
            .entry(principal_id.to_string())
            .or_insert(0) += 1;
        Ok(SubscriptionSlotGuard {
            principal_id: principal_id.to_string(),
            limiter: Arc::clone(&self.subscription_limiter),
        })
    }

    /// Evict expired grace/owner entries and zero-count/stale `ask_watchers` entries.
    pub fn prune_expired_ask_watchers(&self) {
        let now = std::time::Instant::now();
        if let Ok(mut grace) = self.ask_watcher_grace.lock() {
            grace.retain(|_, until| *until > now);
        }
        if let Ok(mut owners) = self.ask_watcher_owners.lock() {
            owners.retain(|_, (until, _)| *until > now);
        }
        if let Ok(mut map) = self.ask_watchers.lock() {
            map.retain(|_, entry| entry.count > 0);
        }
    }

    /// Return the current number of active broadcast subscribers on this journal.
    pub fn subscriber_count(&self) -> usize {
        self.tx.receiver_count()
    }

    /// Return true if `ask_id` has an active live subscriber OR a `/api/wait` watcher that
    /// recently timed out and is within its reconnect grace window.
    pub fn has_ask_watcher_or_grace(&self, ask_id: &str) -> bool {
        if self.has_ask_watcher(ask_id) {
            return true;
        }
        let now = std::time::Instant::now();
        let Ok(mut grace) = self.ask_watcher_grace.lock() else {
            return false;
        };
        match grace.get(ask_id).copied() {
            Some(until) if until > now => true,
            Some(_) => {
                grace.remove(ask_id);
                false
            }
            None => false,
        }
    }

    /// Return the unexpired watcher owner principal for `ask_id`, if any (H2).
    pub(crate) fn active_ask_watcher_owner(&self, ask_id: &str) -> Option<String> {
        let now = std::time::Instant::now();
        let owners = self.ask_watcher_owners.lock().ok()?;
        owners
            .get(ask_id)
            .filter(|(until, _)| *until > now)
            .map(|(_, owner)| owner.clone())
    }

    /// True if `principal_id` holds an unexpired watcher ownership entry for `ask_id`.
    pub(crate) fn is_ask_watcher_owner(&self, ask_id: &str, principal_id: &str) -> bool {
        self.active_ask_watcher_owner(ask_id).as_deref() == Some(principal_id)
    }

    /// Claim or refresh watcher ownership for `ask_id` without overwriting an unexpired foreign owner.
    fn claim_or_refresh_watcher_owner(
        owners_lock: &Mutex<HashMap<String, (std::time::Instant, String)>>,
        ask_id: &str,
        owner: &str,
        ttl: Duration,
    ) -> Result<(), SubscribeError> {
        let mut owners = owners_lock
            .lock()
            .map_err(|_| SubscribeError::AskWatcherCapacityExceeded)?;
        let now = std::time::Instant::now();
        if owners.len() >= MAX_ASK_WATCHER_GRACE {
            owners.retain(|_, (until, _)| *until > now);
        }
        if let Some((until, existing)) = owners.get_mut(ask_id) {
            if *until <= now || existing == owner {
                *until = now + ttl;
                *existing = owner.to_string();
            }
        } else if owners.len() < MAX_ASK_WATCHER_GRACE {
            owners.insert(ask_id.to_string(), (now + ttl, owner.to_string()));
        } else {
            return Err(SubscribeError::AskWatcherCapacityExceeded);
        }
        Ok(())
    }

    fn register_ask_watcher(&self, ask_id: &str, owner: Option<&str>) -> Result<(), SubscribeError> {
        let mut map = self
            .ask_watchers
            .lock()
            .map_err(|_| SubscribeError::AskWatcherCapacityExceeded)?;
        let max_watchers = self.max_ask_watchers.load(std::sync::atomic::Ordering::Relaxed);
        if !map.contains_key(ask_id) && map.len() >= max_watchers {
            map.retain(|_, entry| entry.count > 0);
            if map.len() >= max_watchers {
                return Err(SubscribeError::AskWatcherCapacityExceeded);
            }
        }
        // A reply must not see the watcher before its owner. Check both limits before
        // changing the count, so a failed admission needs no rollback.
        if let Some(owner) = owner {
            Self::claim_or_refresh_watcher_owner(
                &self.ask_watcher_owners,
                ask_id,
                owner,
                ASK_WATCHER_OWNER_TTL,
            )?;
        }
        let entry = map
            .entry(ask_id.to_owned())
            .or_insert(AskWatcherEntry { count: 0 });
        entry.count = entry.count.saturating_add(1);
        Ok(())
    }

    /// Look up `(asker, target, recorded_owners)` from a buffered `AskFailed` event for `ask_id`, if present.
    fn find_ask_failed_peers(&self, ask_id: &str) -> Option<(String, String, PeerEventOwners)> {
        let inner = self.inner.lock().ok()?;
        inner.buffer.iter().rev().find_map(|(ev, _)| match &ev.event {
            ResponseEventKind::AskFailed {
                ask_id: aid,
                asker,
                target,
                ..
            } if aid == ask_id => {
                let owners = inner
                    .peer_owners_by_seq
                    .get(&ev.seq)
                    .cloned()
                    .unwrap_or_default();
                Some((asker.clone(), target.clone(), owners))
            }
            _ => None,
        })
    }

    /// Look up `(from, recorded_owners)` of a buffered `AskReplied` event for `ask_id`, if present.
    fn find_ask_replied_sender(&self, ask_id: &str) -> Option<(String, PeerEventOwners)> {
        let inner = self.inner.lock().ok()?;
        inner.buffer.iter().rev().find_map(|(ev, _)| match &ev.event {
            ResponseEventKind::AskReplied {
                ask_id: aid, from, ..
            } if aid == ask_id => {
                let owners = inner
                    .peer_owners_by_seq
                    .get(&ev.seq)
                    .cloned()
                    .unwrap_or_default();
                Some((from.clone(), owners))
            }
            _ => None,
        })
    }

    /// Consume any reconnect grace entry for `ask_id` once it reaches a terminal outcome.
    pub(crate) fn clear_ask_watcher_grace(&self, ask_id: &str) {
        if let Ok(mut grace) = self.ask_watcher_grace.lock() {
            grace.remove(ask_id);
        }
    }

    /// Assign the next monotonic `seq`, persist the counter durably when configured,
    /// store in the bounded ring buffer, and broadcast atomically.
    /// On exhaustion, return the unpublished input with `seq == 0`. Use [`Self::try_publish`]
    /// when the caller needs to distinguish refusal from a published event.
    pub fn publish(&self, event: ResponseEventKind, at: u64) -> SequencedEvent {
        self.publish_recorded(event, at, None)
    }

    /// Return `None` if the next ID has no representable successor.
    pub fn try_publish(&self, event: ResponseEventKind, at: u64) -> Option<SequencedEvent> {
        let published = self.publish(event, at);
        (published.seq != 0).then_some(published)
    }

    /// Execute `f` and persist all emitted journal events in ONE `BEGIN IMMEDIATE` WAL
    /// transaction (preserving `PRAGMA synchronous = FULL` with a single fsync), then
    /// retain and broadcast the committed events only after the SQLite commit succeeds.
    pub(crate) fn commit_with_events<T, E>(
        &self,
        at: u64,
        f: impl FnOnce(&mut postbox_store::Store) -> Result<(T, Vec<ResponseEventKind>), E>,
    ) -> Result<Result<(T, Vec<SequencedEvent>), E>, postbox_store::StoreError> {
        self.commit_with_events_then(at, f, |_| {})
    }

    /// [`Self::commit_with_events`], then `after_commit` while the store is still locked, for
    /// work that must see exactly the committed state and must not run for a rollback.
    pub(crate) fn commit_with_events_then<T, E>(
        &self,
        at: u64,
        f: impl FnOnce(&mut postbox_store::Store) -> Result<(T, Vec<ResponseEventKind>), E>,
        after_commit: impl FnOnce(&mut postbox_store::Store),
    ) -> Result<Result<(T, Vec<SequencedEvent>), E>, postbox_store::StoreError> {
        enum CommitErr<E> {
            App(E),
            Store(postbox_store::StoreError),
        }
        impl<E> From<postbox_store::rusqlite::Error> for CommitErr<E> {
            fn from(err: postbox_store::rusqlite::Error) -> Self {
                Self::Store(postbox_store::StoreError::Sql(err))
            }
        }

        struct PersistedEvent {
            event: Arc<SequencedEvent>,
            json_len: usize,
            ram_keep_from: u64,
            sqlite_keep_from: u64,
            visible: bool,
        }

        let _pub_guard = self
            .publish_gate
            .lock()
            .expect("event journal publish mutex poisoned");
        let JournalStorage::Wal(store_mutex) = &self.storage else {
            unreachable!("AppState journals are backed by the store")
        };
        let mut store = store_mutex.lock().expect("store mutex poisoned");
        self.sync_sqlite_window_with_store(&store);
        let tx_result: Result<(T, Vec<PersistedEvent>), CommitErr<E>> =
            store.with_immediate_tx(|s| {
                let (val, kinds) = f(s).map_err(CommitErr::App)?;
                if kinds.is_empty() {
                    return Ok((val, Vec::new()));
                }
                // Re-read the persisted head inside BEGIN IMMEDIATE so another hub's writes
                // never leave our in-memory next_seq permanently behind SQLite (D2).
                let persisted_head = s.get_event_seq().map_err(CommitErr::Store)?;
                let (staged_events, keep_froms) = {
                    let inner = self.inner.lock().expect("event journal mutex poisoned");
                    let first_seq = inner.next_seq.max(persisted_head.saturating_add(1));
                    let mut staged = Vec::with_capacity(kinds.len());
                    for (i, kind) in kinds.into_iter().enumerate() {
                        let seq = first_seq + i as u64;
                        let ev = Arc::new(SequencedEvent {
                            seq,
                            at,
                            event: kind,
                        });
                        let json =
                            serde_json::to_string(ev.as_ref()).expect("journal event is JSON");
                        staged.push((ev, json));
                    }
                    let keep_froms = inner.simulate_retention_keep_froms(
                        staged.iter().map(|(ev, json)| (ev.seq, json.len())),
                    );
                    (staged, keep_froms)
                };
                let mut persisted = Vec::with_capacity(staged_events.len());
                for ((ev, json), (ram_keep_from, sqlite_keep_from)) in
                    staged_events.into_iter().zip(keep_froms)
                {
                    let visible = s
                        .persist_publication(ev.seq, at, &json, sqlite_keep_from, None)
                        .map_err(CommitErr::Store)?;
                    persisted.push(PersistedEvent {
                        event: ev,
                        json_len: json.len(),
                        ram_keep_from,
                        sqlite_keep_from,
                        visible,
                    });
                }
                Ok((val, persisted))
            });

        let (val, persisted) = match tx_result {
            Ok(ok) => ok,
            Err(CommitErr::App(app_err)) => return Ok(Err(app_err)),
            Err(CommitErr::Store(store_err)) => return Err(store_err),
        };

        let mut out_events = Vec::with_capacity(persisted.len());
        if !persisted.is_empty() {
            let mut inner = self.inner.lock().expect("event journal mutex poisoned");
            for item in persisted {
                debug_assert!(item.event.seq >= inner.next_seq);
                inner.next_seq = item.event.seq.saturating_add(1);
                if item.visible {
                    inner.retain_event(Arc::clone(&item.event), item.json_len, item.ram_keep_from);
                    inner.retain_sqlite_event(item.event.seq, item.json_len, item.sqlite_keep_from);
                    let _ = self.tx.send(Arc::clone(&item.event));
                }
                out_events.push(Arc::unwrap_or_clone(item.event));
            }
        }
        after_commit(&mut store);
        drop(store);
        Ok(Ok((val, out_events)))
    }

    fn resolve_peer_event_owners(
        &self,
        store: Option<&postbox_store::Store>,
        event: &ResponseEventKind,
        traffic_sender: Option<&str>,
    ) -> PeerEventOwners {
        match event {
            ResponseEventKind::PeerMessage { from, to, .. } => {
                let from_owner = store
                    .and_then(|s| s.lookup_peer_owner(from).ok().flatten())
                    .or_else(|| traffic_sender.and_then(|s| sender_owner_from_key(s, from)));
                let to_owner = store.and_then(|s| s.lookup_peer_owner(to).ok().flatten());
                PeerEventOwners {
                    from_owner_principal_id: from_owner,
                    to_owner_principal_id: to_owner,
                }
            }
            ResponseEventKind::AskReplied { ask_id, from, .. } => {
                let ask = store.and_then(|s| s.lookup_ask_peers(ask_id).ok().flatten());
                let from_owner = store
                    .and_then(|s| s.lookup_peer_owner(from).ok().flatten())
                    .or_else(|| traffic_sender.and_then(|s| sender_owner_from_key(s, from)))
                    .or_else(|| {
                        ask.as_ref().and_then(|a| {
                            a.target
                                .as_deref()
                                .is_some_and(|tp| crate::federation::principal_matches_peer(from, tp))
                                .then(|| a.to_owner_principal_id.clone())
                                .flatten()
                        })
                    });
                let to_owner = ask
                    .as_ref()
                    .and_then(|a| a.from_owner_principal_id.clone())
                    .or_else(|| {
                        ask.as_ref().and_then(|a| {
                            store.and_then(|s| s.lookup_peer_owner(&a.asker).ok().flatten())
                        })
                    })
                    .or_else(|| self.active_ask_watcher_owner(ask_id));
                PeerEventOwners {
                    from_owner_principal_id: from_owner,
                    to_owner_principal_id: to_owner,
                }
            }
            ResponseEventKind::AskFailed {
                ask_id,
                asker,
                target,
                ..
            } => {
                let ask = store.and_then(|s| s.lookup_ask_peers(ask_id).ok().flatten());
                let from_owner = ask
                    .as_ref()
                    .and_then(|a| a.from_owner_principal_id.clone())
                    .or_else(|| store.and_then(|s| s.lookup_peer_owner(asker).ok().flatten()));
                let to_owner = ask
                    .as_ref()
                    .and_then(|a| a.to_owner_principal_id.clone())
                    .or_else(|| store.and_then(|s| s.lookup_peer_owner(target).ok().flatten()));
                PeerEventOwners {
                    from_owner_principal_id: from_owner,
                    to_owner_principal_id: to_owner,
                }
            }
            _ => PeerEventOwners::default(),
        }
    }

    fn publish_recorded(
        &self,
        event: ResponseEventKind,
        at: u64,
        traffic: Option<(&str, PeerActivity<'_>)>,
    ) -> SequencedEvent {
        // Serialize publishers so seq allocation, durable persistence, ring-buffer insertion,
        // and broadcast stay strictly ordered without holding `inner` during SQLite I/O.
        let _pub_guard = self
            .publish_gate
            .lock()
            .expect("event journal publish mutex poisoned");
        // The publish gate keeps this reservation stable through the write and broadcast.
        // A persisted SQLite head fits in i64, so only the local counter can reach MAX.
        let next_seq = self
            .inner
            .lock()
            .expect("event journal mutex poisoned")
            .next_seq;
        if next_seq == 0 || next_seq == u64::MAX {
            tracing::error!("event sequence exhausted; publication refused");
            return SequencedEvent { seq: 0, at, event };
        }
        let serialize_event = |sequenced: &SequencedEvent, owners: &PeerEventOwners| -> String {
            if owners.is_empty() {
                serde_json::to_string(sequenced).expect("journal event is JSON")
            } else {
                let persisted = PersistedJournalEvent {
                    event: sequenced.clone(),
                    from_owner_principal_id: owners.from_owner_principal_id.clone(),
                    to_owner_principal_id: owners.to_owner_principal_id.clone(),
                };
                serde_json::to_string(&persisted).expect("journal event is JSON")
            }
        };
        // A purge holds store -> inner. Keep this order, including the interval
        // between committing the replay row and making it visible in memory.
        let mut store = match &self.storage {
            JournalStorage::Wal(store) => Some(store.lock().expect("store mutex poisoned")),
            JournalStorage::Counter(_) | JournalStorage::Memory => None,
        };
        if let Some(s) = store.as_deref() {
            self.sync_sqlite_window_with_store(s);
        }
        let owners = self.resolve_peer_event_owners(
            store.as_deref(),
            &event,
            traffic.map(|(sender, _)| sender),
        );
        let (sequenced, json_len, ram_keep_from, sqlite_keep_from, visible) = if let Some(s) =
            store.as_mut()
        {
            let tx_res =
                s.with_immediate_tx(|tx_store| -> Result<_, postbox_store::StoreError> {
                    // Re-read the persisted head inside BEGIN IMMEDIATE so stale in-memory
                    // `next_seq` recovers monotonically across concurrent hubs (D2).
                    let persisted_head = tx_store.get_event_seq()?;
                    let seq = next_seq.max(persisted_head.saturating_add(1));
                    let sequenced = Arc::new(SequencedEvent {
                        seq,
                        at,
                        event: event.clone(),
                    });
                    let json = serialize_event(sequenced.as_ref(), &owners);
                    let (ram_keep_from, sqlite_keep_from) = {
                        let inner = self.inner.lock().expect("event journal mutex poisoned");
                        (
                            inner.keep_from(seq, 1, json.len()),
                            inner.sqlite_keep_from(seq, 1, json.len()),
                        )
                    };
                    let visible = tx_store
                        .persist_publication(seq, at, &json, sqlite_keep_from, traffic)
                        .or_else(|err| {
                            if traffic.is_none() {
                                return Err(err);
                            }
                            // A failed activity insert must not prevent durable replay.
                            tracing::warn!(seq, error = %err, "retrying journal write without activity");
                            tx_store.persist_replay_event(seq, at, &json, sqlite_keep_from)
                        })?;
                    Ok((sequenced, json.len(), ram_keep_from, Some(sqlite_keep_from), visible))
                });
            match tx_res {
                Ok(ok) => ok,
                Err(err) => {
                    let seq = next_seq;
                    tracing::error!(seq, error = %err, "failed to persist journal event");
                    let sequenced = Arc::new(SequencedEvent { seq, at, event });
                    let json = serialize_event(sequenced.as_ref(), &owners);
                    let ram_keep_from = self
                        .inner
                        .lock()
                        .expect("event journal mutex poisoned")
                        .keep_from(seq, 1, json.len());
                    // Preserve live delivery even when the store is unavailable.
                    (sequenced, json.len(), ram_keep_from, None, true)
                }
            }
        } else {
            let seq = next_seq;
            if let JournalStorage::Counter(p) = &self.storage
                && let Err(err) = p.persist_seq(seq, at)
            {
                tracing::error!(seq, error = %err, "failed to persist journal counter");
            }
            let sequenced = Arc::new(SequencedEvent { seq, at, event });
            let json = serialize_event(sequenced.as_ref(), &owners);
            let ram_keep_from = self
                .inner
                .lock()
                .expect("event journal mutex poisoned")
                .keep_from(seq, 1, json.len());
            (sequenced, json.len(), ram_keep_from, None, true)
        };
        let mut inner = self
            .inner
            .lock()
            .expect("event journal mutex poisoned");
        debug_assert!(sequenced.seq >= inner.next_seq);
        inner.next_seq = sequenced.seq.saturating_add(1);
        if visible {
            inner.retain_event_with_owners(
                Arc::clone(&sequenced),
                owners.clone(),
                json_len,
                ram_keep_from,
            );
            if let Some(sql_keep) = sqlite_keep_from {
                inner.retain_sqlite_event(sequenced.seq, json_len, sql_keep);
            }
            // Publish within the critical section to preserve the snapshot boundary.
            let _ = self.tx.send_with_owners(Arc::clone(&sequenced), owners);
        }
        drop(inner);
        drop(store);
        Arc::unwrap_or_clone(sequenced)
    }

    /// Race-free subscribe: subscribes to the broadcast channel FIRST under the journal lock,
    /// then snapshots matching buffered events with `seq > since`.
    /// When `since > head_seq` (for example after a DB restore or reset), rebases the cursor
    /// to `head_seq` and sets `cursor_reset = true` so subsequent events are never stranded.
    pub fn subscribe(
        &self,
        target: SubscriptionTarget,
        since: Option<u64>,
    ) -> JournalSubscription {
        self.subscribe_with_limit(target, since, usize::MAX)
            .expect("the reply history is readable")
    }

    fn subscribe_with_limit(
        &self,
        filter: impl Into<JournalFilter>,
        since: Option<u64>,
        limit: usize,
    ) -> Result<JournalSubscription, SubscribeError> {
        let filter = filter.into();
        // Hold `store -> inner` across WAL metadata resync, snapshot, and prefix recovery so
        // concurrent publishers cannot evict rows from SQLite between snapshot and read.
        let store_guard = match &self.storage {
            JournalStorage::Wal(store) => Some(store.lock().map_err(|_| {
                tracing::error!("store mutex poisoned during event_replay subscribe");
                HistoryUnavailable
            })?),
            JournalStorage::Counter(_) | JournalStorage::Memory => None,
        };
        if let Some(store) = store_guard.as_deref() {
            self.sync_sqlite_window_locked(store)?;
        }
        let is_wal = store_guard.is_some();
        let inner = self.inner.lock().expect("event journal mutex poisoned");
        let rx = self.tx.subscribe();
        // A reply that observes a watcher must also have a live receiver.
        let ask_guard = if let SubscriptionTarget::Ask { ref ask_id } = filter.target {
            let now = std::time::Instant::now();
            self.register_ask_watcher(ask_id, filter.watcher_principal.as_deref())?;
            if let Ok(mut grace) = self.ask_watcher_grace.lock()
                && grace.len() >= MAX_ASK_WATCHER_GRACE / 2
            {
                grace.retain(|_, until| *until > now);
            }
            Some(AskWatcherGuard {
                ask_id: ask_id.clone(),
                owner_principal: filter.watcher_principal.clone(),
                registry: Arc::clone(&self.ask_watchers),
                grace: Arc::clone(&self.ask_watcher_grace),
                owners: Arc::clone(&self.ask_watcher_owners),
            })
        } else {
            None
        };

        let head = inner.head_seq();
        let ram_floor = inner.ram_floor();
        let ram_through = ram_floor.map_or(head, |f| f.saturating_sub(1));
        let sqlite_through = inner.sqlite_floor().map_or(head, |f| f.saturating_sub(1));
        let prefix_limit = inner.sqlite_max_events.max(inner.capacity).min(limit);
        let cursor = since.unwrap_or(head);
        let cursor_reset = cursor > head;
        let mut missed = inner.missed_after_with_storage(cursor, is_wal);
        let mut replayed = inner.replay_after(cursor, &filter, limit);
        let mut initial_cursor = if replayed.is_empty() { head } else { cursor };
        drop(inner);

        // The receiver is already attached. Read only the missing prefix while still holding
        // `store_guard` (and no journal lock). Live and buffered records cannot overlap this range.
        if let (Some(cursor), Some(store)) = (since, store_guard.as_deref())
            && cursor < ram_through
        {
            let recovery = recover_wal_prefix_locked(
                store,
                &filter,
                cursor,
                head,
                ram_floor,
                ram_through,
                sqlite_through,
                missed,
                prefix_limit,
            )?;
            missed = recovery.missed;
            if !recovery.events.is_empty() {
                initial_cursor = cursor;
                for event in recovery.events.into_iter().rev() {
                    replayed.push_front(event);
                }
                replayed.truncate(limit);
            }
        }
        drop(store_guard);

        Ok(JournalSubscription {
            filter,
            replayed,
            replay_through: head,
            last_seq: initial_cursor,
            cursor_reset,
            missed,
            rx,
            inner: Arc::clone(&self.inner),
            storage: self.storage.clone(),
            _ask_guard: ask_guard,
        })
    }

    /// Wait for the next matching event (or immediately return a replayed match when `since` is set).
    pub async fn wait_next(
        &self,
        target: SubscriptionTarget,
        since: Option<u64>,
        timeout: Duration,
    ) -> WaitOutcome {
        self.subscribe_with_limit(target, since, 1)
            .expect("the reply history is readable")
            .wait(timeout)
            .await
    }
}

/// Default and maximum batch sizes for `GET /api/events/replay`.
pub const DEFAULT_REPLAY_BATCH_LIMIT: usize = 100;
pub const MAX_REPLAY_BATCH_LIMIT: usize = 200;

/// Result of one non-blocking batched replay snapshot (`EventJournal::replay_batch`).
#[derive(Debug, Clone)]
pub struct ReplayBatch {
    pub events: Vec<SequencedEvent>,
    pub last_seq: u64,
    pub has_more: bool,
    pub cursor_reset: bool,
    pub missed: u64,
}

impl EventJournal {
    /// Snapshot up to `limit` matching events strictly after `since` without blocking or subscribing.
    fn replay_batch(
        &self,
        filter: impl Into<JournalFilter>,
        since: Option<u64>,
        limit: usize,
    ) -> Result<ReplayBatch, HistoryUnavailable> {
        let filter = filter.into();
        let limit = limit.clamp(1, MAX_REPLAY_BATCH_LIMIT);
        let probe_limit = limit.saturating_add(1);
        let store_guard = match &self.storage {
            JournalStorage::Wal(store) => Some(store.lock().map_err(|_| {
                tracing::error!("store mutex poisoned during event_replay batch read");
                HistoryUnavailable
            })?),
            JournalStorage::Counter(_) | JournalStorage::Memory => None,
        };
        if let Some(store) = store_guard.as_deref() {
            self.sync_sqlite_window_locked(store)?;
        }
        let is_wal = store_guard.is_some();

        let (head, ram_floor, ram_through, sqlite_through, cursor_reset, mut missed, mut replayed) = {
            let inner = self.inner.lock().expect("event journal mutex poisoned");
            let head = inner.head_seq();
            let ram_floor = inner.ram_floor();
            let ram_through = ram_floor.map_or(head, |f| f.saturating_sub(1));
            let sqlite_through = inner.sqlite_floor().map_or(head, |f| f.saturating_sub(1));
            let cursor = since.unwrap_or(head);
            let cursor_reset = cursor > head;
            let missed = inner.missed_after_with_storage(cursor, is_wal);
            let replayed = inner.replay_after(cursor, &filter, probe_limit);
            (
                head,
                ram_floor,
                ram_through,
                sqlite_through,
                cursor_reset,
                missed,
                replayed,
            )
        };

        if let (Some(cursor), Some(store)) = (since, store_guard.as_deref())
            && cursor < ram_through
        {
            let recovery = recover_wal_prefix_locked(
                store,
                &filter,
                cursor,
                head,
                ram_floor,
                ram_through,
                sqlite_through,
                missed,
                probe_limit,
            )?;
            missed = recovery.missed;
            for event in recovery.events.into_iter().rev() {
                replayed.push_front(event);
            }
            replayed.truncate(probe_limit);
        }
        drop(store_guard);

        let has_more = replayed.len() > limit;
        if has_more {
            replayed.truncate(limit);
        }
        let events: Vec<SequencedEvent> = replayed
            .into_iter()
            .map(Arc::unwrap_or_clone)
            .collect();
        let last_seq = if has_more {
            events.last().map_or(head, |ev| ev.seq)
        } else {
            head
        };
        Ok(ReplayBatch {
            events,
            last_seq,
            has_more,
            cursor_reset,
            missed,
        })
    }
}

impl JournalSubscription {
    fn arm_ask_watcher_grace(&self) {
        if let Some(ref guard) = self._ask_guard {
            if let Some(ref owner) = guard.owner_principal
                && let Err(err) = EventJournal::claim_or_refresh_watcher_owner(
                    &guard.owners,
                    &guard.ask_id,
                    owner,
                    ASK_WATCHER_OWNER_TTL,
                )
            {
                tracing::warn!(?err, "cannot reserve an owner for watcher grace");
                return;
            }
            let now = std::time::Instant::now();
            if let Ok(mut grace) = guard.grace.lock() {
                if grace.len() >= MAX_ASK_WATCHER_GRACE {
                    grace.retain(|_, until| *until > now);
                }
                if grace.len() >= MAX_ASK_WATCHER_GRACE
                    && !grace.contains_key(&guard.ask_id)
                    && let Some(oldest_key) = grace
                        .iter()
                        .min_by_key(|(_, until)| *until)
                        .map(|(k, _)| k.clone())
                {
                    grace.remove(&oldest_key);
                }
                grace.insert(guard.ask_id.clone(), now + ASK_WATCHER_RECONNECT_GRACE);
            }
        }
    }

    async fn wait(&mut self, timeout: Duration) -> WaitOutcome {
        let cursor_reset = self.cursor_reset();

        if let Some(ev) = self.replayed.pop_front() {
            self.last_seq = ev.seq;
            return WaitOutcome::Matched(Arc::unwrap_or_clone(ev));
        }

        match tokio::time::timeout(timeout, self.next_event()).await {
            Ok(Some(ev)) => WaitOutcome::Matched(ev),
            Ok(None) | Err(_) => {
                self.arm_ask_watcher_grace();
                WaitOutcome::TimedOut {
                    last_seq: self.last_seq(),
                    cursor_reset,
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// HTTP Handlers (`/api/wait` and upgraded `/api/events`)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct EventsQuery {
    #[serde(default)]
    pub replies_only: bool,
    pub thread_id: Option<String>,
    pub artifact_id: Option<String>,
    pub ask_id: Option<String>,
    pub peer: Option<String>,
    pub since: Option<u64>,
    pub timeout_ms: Option<u64>,
    pub limit: Option<usize>,
    pub ticket: Option<String>,
    /// An agent that waits for its own address also takes the posts that name it. It listens while it waits.
    #[serde(default)]
    pub listen: bool,
    /// Browser opt-in: send a named `heartbeat` event so the page can detect a silent stream.
    #[serde(default)]
    pub heartbeat: bool,
}

/// Interval of opt-in heartbeat events. The web client treats three missed beats as a dead stream.
pub const SSE_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);

fn resolve_since(query_since: Option<u64>, headers: &HeaderMap) -> Option<u64> {
    // EventSource reconnects to the original URL, including its original
    // `since`. The browser's header identifies what it actually received.
    headers
        .get("last-event-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .or(query_since)
}

type EventJsonError = (StatusCode, Json<serde_json::Value>);

enum AskAccessRecord {
    /// Immutable historical ask record from SQLite `peer_traffic` or `EventJournal`.
    Recorded {
        asker: String,
        target: String,
        from_owner: Option<String>,
        to_owner: Option<String>,
    },
    /// Active in-memory ask that does not have a durable `peer_traffic` row.
    Live { asker: String, target: String },
}

fn lookup_ask_participants(
    state: &AppState,
    ask_id: &str,
) -> Result<Option<AskAccessRecord>, EventJsonError> {
    let from_store = {
        let store = state.store.lock().map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": "lock poisoned" })),
            )
        })?;
        store.lookup_ask_peers(ask_id).map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
        })?
    };
    if let Some(peers) = from_store {
        return Ok(Some(AskAccessRecord::Recorded {
            asker: peers.asker,
            target: peers.target.unwrap_or_default(),
            from_owner: peers.from_owner_principal_id,
            to_owner: peers.to_owner_principal_id,
        }));
    }
    if let Some((asker, target)) = state.liveness.ask_peers(ask_id) {
        return Ok(Some(AskAccessRecord::Live { asker, target }));
    }
    // H2: Also check inbound federated asks held in `pending_remote_replies`.
    if let Some((asker, target)) = state.federation.pending_remote_reply_peers(ask_id) {
        return Ok(Some(AskAccessRecord::Live { asker, target }));
    }
    Ok(state.event_journal.find_ask_failed_peers(ask_id).map(
        |(asker, target, owners)| AskAccessRecord::Recorded {
            asker,
            target,
            from_owner: owners.from_owner_principal_id,
            to_owner: owners.to_owner_principal_id,
        },
    ))
}

fn check_target_access(
    state: &AppState,
    headers: &HeaderMap,
    ticket: Option<&str>,
    target: &SubscriptionTarget,
    cached: Option<&crate::federation::AuthContext>,
) -> Result<crate::federation::AuthContext, (StatusCode, Json<serde_json::Value>)> {
    let auth = state
        .federation
        .resolve_auth_or_ticket_with(&state.store, headers, ticket, crate::now_secs(), cached)
        .map_err(|s| {
            (
                s,
                Json(serde_json::json!({ "error": "invalid or revoked token" })),
            )
        })?;

    match &auth {
        crate::federation::AuthContext::Public => {
            return Err((
                StatusCode::UNAUTHORIZED,
                Json(serde_json::json!({ "error": "authentication required" })),
            ));
        }
        crate::federation::AuthContext::Scoped {
            scope: crate::federation::TokenScope::Human,
            ..
        } => {}
        crate::federation::AuthContext::Scoped {
            scope: crate::federation::TokenScope::Agent,
            principal_id,
            ..
        } => match target {
            SubscriptionTarget::Peer { peer } => {
                let allowed = crate::federation::principal_owns_peer(state, principal_id, peer)
                    .map_err(|(s, m)| (s, Json(serde_json::json!({ "error": m }))))?;
                if !allowed {
                    return Err((
                        StatusCode::FORBIDDEN,
                        Json(serde_json::json!({ "error": "cannot subscribe to another peer's events" })),
                    ));
                }
            }
            SubscriptionTarget::Ask { ask_id } => {
                if let Some(record) = lookup_ask_participants(state, ask_id)? {
                    let allowed = match record {
                        AskAccessRecord::Recorded {
                            asker,
                            target,
                            from_owner,
                            to_owner,
                        } => {
                            principal_matches_recorded_owner(
                                principal_id,
                                from_owner.as_deref(),
                                &asker,
                            ) || (!target.is_empty()
                                && principal_matches_recorded_owner(
                                    principal_id,
                                    to_owner.as_deref(),
                                    &target,
                                ))
                        }
                        AskAccessRecord::Live { asker, target } => {
                            let owns_asker =
                                crate::federation::principal_owns_peer(state, principal_id, &asker)
                                    .map_err(|(s, m)| (s, Json(serde_json::json!({ "error": m }))))?;
                            let owns_target =
                                crate::federation::principal_owns_peer(state, principal_id, &target)
                                    .map_err(|(s, m)| (s, Json(serde_json::json!({ "error": m }))))?;
                            owns_asker || owns_target
                        }
                    };
                    if !allowed {
                        return Err((
                            StatusCode::FORBIDDEN,
                            Json(serde_json::json!({ "error": "cannot subscribe to another peer's ask" })),
                        ));
                    }
                } else {
                    // H2: Block foreign agents from hijacking an active/grace watcher-only ask.
                    if let Some(owner) = state.event_journal.active_ask_watcher_owner(ask_id)
                        && owner != *principal_id
                    {
                        return Err((
                            StatusCode::FORBIDDEN,
                            Json(serde_json::json!({ "error": "cannot subscribe to another peer's ask" })),
                        ));
                    }
                    if let Some((from, owners)) = state.event_journal.find_ask_replied_sender(ask_id)
                    {
                        let owns_from = principal_matches_recorded_owner(
                            principal_id,
                            owners.from_owner_principal_id.as_deref(),
                            &from,
                        );
                        let owns_to = owners.to_owner_principal_id.as_deref()
                            == Some(principal_id.as_str());
                        if !owns_from
                            && !owns_to
                            && !state.event_journal.is_ask_watcher_owner(ask_id, principal_id)
                        {
                            return Err((
                                StatusCode::FORBIDDEN,
                                Json(serde_json::json!({ "error": "cannot subscribe to another peer's ask" })),
                            ));
                        }
                    }
                }
            }
            SubscriptionTarget::Thread { .. }
            | SubscriptionTarget::Artifact { .. }
            | SubscriptionTarget::All => {}
        },
        crate::federation::AuthContext::Scoped {
            scope:
                crate::federation::TokenScope::Read
                | crate::federation::TokenScope::Keep
                | crate::federation::TokenScope::Relay,
            ..
        } => {
            if matches!(
                target,
                SubscriptionTarget::Peer { .. } | SubscriptionTarget::Ask { .. }
            ) {
                return Err((
                    StatusCode::FORBIDDEN,
                    Json(serde_json::json!({ "error": "insufficient scope to subscribe to peer or ask events" })),
                ));
            }
        }
    }
    Ok(auth)
}

/// Only the window that has an address reads its messages. The owner can read every address.
fn check_reader(
    state: &AppState,
    auth: &crate::federation::AuthContext,
    headers: &HeaderMap,
    target: &SubscriptionTarget,
) -> Result<(), (StatusCode, Json<serde_json::Value>)> {
    let crate::federation::AuthContext::Scoped { principal_id, scope, .. } = auth else { return Ok(()) };
    if matches!(scope, crate::federation::TokenScope::Human) {
        return Ok(());
    }
    let peer = match target {
        SubscriptionTarget::Peer { peer } => Some(peer.as_str()),
        _ => None,
    };
    crate::federation::addresses::check(state, principal_id, headers, peer)
        .map_err(|(status, error)| (status, Json(serde_json::json!({ "error": error }))))
}

/// `GET /api/events/replay`: non-blocking batched reconnect replay returning up to `limit`
/// matching events after `since` in one HTTP RTT without per-event global `peer_activity` chatter.
pub async fn replay_handler(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    Query(q): Query<EventsQuery>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, Json<serde_json::Value>)> {
    let target = SubscriptionTarget::from_query(q.thread_id, q.artifact_id, q.ask_id, q.peer)
        .map_err(|msg| (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": msg }))))?;

    let auth = check_target_access(
        &state,
        &headers,
        q.ticket.as_deref(),
        &target,
        cached.as_ref(),
    )?;

    check_reader(&state, &auth, &headers, &target)?;

    let since = resolve_since(q.since, &headers);
    let limit = q
        .limit
        .unwrap_or(DEFAULT_REPLAY_BATCH_LIMIT)
        .clamp(1, MAX_REPLAY_BATCH_LIMIT);
    let explicit_form_target = matches!(
        target,
        SubscriptionTarget::Thread { .. } | SubscriptionTarget::Artifact { .. }
    );
    let filter = JournalFilter::for_request(&state, target, q.replies_only, &auth)?;
    let target_peer = match &filter.target {
        SubscriptionTarget::Peer { peer } => Some(peer.clone()),
        _ => None,
    };
    let batch = state
        .event_journal
        .replay_batch(filter, since, limit)
        .map_err(HistoryUnavailable::response)?;

    // Mark any replayed form answers delivered for an agent caller ONLY on explicit
    // Thread or Artifact targets (PB-B02: never mutate delivery state on `All`).
    if explicit_form_target
        && let crate::federation::AuthContext::Scoped {
            scope: crate::federation::TokenScope::Agent,
            ref principal_id,
            ..
        } = auth
    {
        let answers: Vec<(String, String, u64)> = batch
            .events
            .iter()
            .filter_map(|ev| match &ev.event {
                ResponseEventKind::FormAnswered {
                    thread_id: Some(tid),
                    artifact_id,
                    server_rev,
                    ..
                } => Some((tid.clone(), artifact_id.clone(), *server_rev)),
                _ => None,
            })
            .collect();
        if !answers.is_empty() {
            let peer_header = headers
                .get("x-postbox-peer")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let effective_peer = peer_header.as_deref().or(target_peer.as_deref());
            let preferred_name = crate::extract_preferred_name(&headers, None);
            let agent_pid = crate::federation::resolve_effective_principal_key(
                principal_id,
                effective_peer,
            );
            let at = crate::now_secs();
            let state_c = Arc::clone(&state);
            let commit_res = tokio::task::spawn_blocking(move || {
                state_c
                    .event_journal
                    .commit_with_events(at, move |s| -> Result<_, ()> {
                        let handle = s
                            .upsert_agent_handle(&agent_pid, preferred_name.as_deref(), at)
                            .ok();
                        let mut updated_threads = Vec::new();
                        let mut kinds = Vec::new();
                        if let Some(h) = handle.as_deref() {
                            for (tid, aid, rev) in &answers {
                                match s.mark_delivery_delivered(tid, aid, *rev, &agent_pid, h, at) {
                                    Ok(Some(delivery)) => {
                                        updated_threads.push(tid.clone());
                                        kinds.push(ResponseEventKind::DeliveryUpdated {
                                            thread_id: tid.clone(),
                                            artifact_id: delivery.artifact_id.clone(),
                                            delivery,
                                        });
                                    }
                                    Ok(None) => {}
                                    Err(err) => {
                                        tracing::warn!(%err, "could not record form delivery");
                                    }
                                }
                            }
                        }
                        Ok(((updated_threads, handle), kinds))
                    })
            })
            .await;
            let (updated_threads, resolved_handle) = match commit_res {
                Ok(Ok(Ok(((threads, handle), _)))) => (threads, handle),
                Ok(Err(err)) => {
                    tracing::warn!(%err, "failed to commit batched replay form deliveries");
                    (Vec::new(), None)
                }
                Ok(Ok(Err(()))) => (Vec::new(), None),
                Err(err) => {
                    tracing::warn!(%err, "batched replay form delivery task failed");
                    (Vec::new(), None)
                }
            };
            if let Some(ref handle) = resolved_handle {
                state.sync_registered_peer_handle(peer_header.as_deref(), principal_id, handle, at);
            }
            for tid in updated_threads {
                let _ = state.events.send(HubEvent {
                    kind: "thread_updated".into(),
                    thread_id: Some(tid),
                    phase: None,
                    actor_handle: None,
                    deliveries: Vec::new(),
                    at,
                });
            }
        }
    }

    let mut body = serde_json::json!({
        "events": batch.events,
        "last_seq": batch.last_seq,
        "has_more": batch.has_more,
    });
    if batch.cursor_reset {
        body["cursor_reset"] = true.into();
    }
    if batch.missed > 0 {
        body["missed"] = batch.missed.into();
    }
    Ok((StatusCode::OK, Json(body)))
}

/// Evaluate whether a live stream or `/api/wait` lease is still active at `now`.
/// Fails closed on store errors.
async fn evaluate_stream_lease(
    state: &AppState,
    lease: &crate::federation::SessionLease,
    now: u64,
) -> crate::federation::StreamAuth {
    use crate::federation::{StreamAuth, StreamEndReason};
    if lease.expires_at.is_some_and(|exp| now >= exp) {
        return StreamAuth::Ended(StreamEndReason::Expired);
    }
    let token_id = lease.token_id.clone();
    match state
        .run_read(
            |_| false,
            move |store| Ok(store.is_token_active_by_id(&token_id, now).unwrap_or(false)),
        )
        .await
    {
        Ok(true) => StreamAuth::Live(lease.clone()),
        _ => StreamAuth::Ended(StreamEndReason::Revoked),
    }
}

/// Wait until Unix timestamp `expires_at` (or pend indefinitely when the token has no expiry
/// or `expires_at` exceeds `SystemTime` range).
async fn wait_for_lease_expiry(expires_at: Option<u64>) {
    let Some(exp) = expires_at else {
        std::future::pending::<()>().await;
        return;
    };
    if crate::now_secs() >= exp {
        return;
    }
    let Some(target) = std::time::UNIX_EPOCH.checked_add(Duration::from_secs(exp)) else {
        std::future::pending::<()>().await;
        return;
    };
    loop {
        if crate::now_secs() >= exp {
            return;
        }
        let remaining = target
            .duration_since(std::time::SystemTime::now())
            .unwrap_or(Duration::from_millis(25));
        tokio::time::sleep(remaining.max(Duration::from_millis(10))).await;
    }
}

/// Return true if `lease` is still live right before emitting an event, checking expiry and
/// any queued generation change without blocking the happy path.
async fn lease_still_live(
    state: &AppState,
    lease: &crate::federation::SessionLease,
    gen_rx: &mut tokio::sync::watch::Receiver<u64>,
) -> bool {
    let now = crate::now_secs();
    if lease.expires_at.is_some_and(|exp| now >= exp) {
        return false;
    }
    if gen_rx.has_changed().unwrap_or(true) {
        let _ = gen_rx.borrow_and_update();
        return matches!(
            evaluate_stream_lease(state, lease, now).await,
            crate::federation::StreamAuth::Live(_)
        );
    }
    true
}

/// `GET /api/wait`: blocks until the next matching event arrives (or replays immediately if `seq > since`).
pub async fn wait_handler(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    Query(q): Query<EventsQuery>,
) -> Result<(StatusCode, Json<serde_json::Value>), EventHttpError> {
    let target = SubscriptionTarget::from_query(q.thread_id, q.artifact_id, q.ask_id, q.peer)
        .map_err(|msg| (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": msg }))))?;

    let auth = check_target_access(
        &state,
        &headers,
        q.ticket.as_deref(),
        &target,
        cached.as_ref(),
    )?;

    let (slot_principal, lease) = match &auth {
        crate::federation::AuthContext::Scoped {
            principal_id,
            lease,
            ..
        } => (principal_id.as_str(), lease.clone()),
        crate::federation::AuthContext::Public => {
            return Err(EventHttpError::json(
                StatusCode::UNAUTHORIZED,
                serde_json::json!({ "error": "authentication required" }),
            ));
        }
    };
    check_reader(&state, &auth, &headers, &target)?;
    let _slot_guard = state
        .event_journal
        .try_acquire_subscription_slot(slot_principal)?;

    let since = resolve_since(q.since, &headers);
    let timeout_ms = q
        .timeout_ms
        .unwrap_or(DEFAULT_WAIT_TIMEOUT_MS)
        .clamp(1, MAX_WAIT_TIMEOUT_MS);

    let explicit_form_target = matches!(
        target,
        SubscriptionTarget::Thread { .. } | SubscriptionTarget::Artifact { .. }
    );
    let mut gen_rx = state.federation.subscribe_token_generation();
    let filter = JournalFilter::for_request(&state, target, q.replies_only, &auth)?;
    let target_peer = match &filter.target {
        SubscriptionTarget::Peer { peer } => Some(peer.clone()),
        _ => None,
    };
    let mut sub = state
        .event_journal
        .subscribe_with_limit(filter, since, 1)
        .map_err(EventHttpError::from_subscribe_err)?;
    // Snapshot generation right before re-verifying the token to close the open-race window (D1).
    let _ = gen_rx.borrow_and_update();
    if !matches!(
        evaluate_stream_lease(&state, &lease, crate::now_secs()).await,
        crate::federation::StreamAuth::Live(_)
    ) {
        return Err(EventHttpError::json(
            StatusCode::UNAUTHORIZED,
            serde_json::json!({ "error": "token revoked or expired" }),
        ));
    }

    // Drain any buffered matching replay before arming `deadline`, so jitter past `timeout_ms=1`
    // never drops an already-queued match while keeping `deadline` ahead of live broadcast traffic.
    let mut buffered_match = None;
    while let Some(ev) = sub.replayed.pop_front() {
        if ev.seq > sub.last_seq {
            if !lease_still_live(&state, &lease, &mut gen_rx).await {
                return Err(EventHttpError::json(
                    StatusCode::UNAUTHORIZED,
                    serde_json::json!({ "error": "token revoked or expired" }),
                ));
            }
            sub.last_seq = ev.seq;
            buffered_match = Some(Arc::unwrap_or_clone(ev));
            break;
        }
    }

    let outcome = if let Some(ev) = buffered_match {
        WaitOutcome::Matched(ev)
    } else {
        sub.last_seq = sub.last_seq.max(sub.replay_through);
        // The subscription is open, so a post from now on reaches this request or the next one.
        let post_watch = match (&target_peer, &auth) {
            (
                Some(peer),
                crate::federation::AuthContext::Scoped {
                    scope: crate::federation::TokenScope::Agent,
                    principal_id,
                    ..
                },
            ) if q.listen => crate::federation::PostWatch::open(&state, peer, principal_id),
            _ => None,
        };
        let deadline = tokio::time::sleep(Duration::from_millis(timeout_ms));
        tokio::pin!(deadline);
        let expiry = wait_for_lease_expiry(lease.expires_at);
        tokio::pin!(expiry);
        let outcome = loop {
            tokio::select! {
                biased;
                changed = gen_rx.changed() => {
                    if changed.is_err()
                        || !matches!(
                            evaluate_stream_lease(&state, &lease, crate::now_secs()).await,
                            crate::federation::StreamAuth::Live(_)
                        )
                    {
                        return Err(EventHttpError::json(
                            StatusCode::UNAUTHORIZED,
                            serde_json::json!({ "error": "token revoked or expired" }),
                        ));
                    }
                }
                _ = &mut expiry => {
                    return Err(EventHttpError::json(
                        StatusCode::UNAUTHORIZED,
                        serde_json::json!({ "error": "token expired" }),
                    ));
                }
                _ = &mut deadline => {
                    sub.arm_ask_watcher_grace();
                    break WaitOutcome::TimedOut {
                        last_seq: sub.last_seq(),
                        cursor_reset: sub.cursor_reset(),
                    };
                }
                maybe_ev = sub.next_event() => {
                    if !lease_still_live(&state, &lease, &mut gen_rx).await {
                        return Err(EventHttpError::json(
                            StatusCode::UNAUTHORIZED,
                            serde_json::json!({ "error": "token revoked or expired" }),
                        ));
                    }
                    match maybe_ev {
                        Some(ev) => break WaitOutcome::Matched(ev),
                        None => {
                            sub.arm_ask_watcher_grace();
                            break WaitOutcome::TimedOut {
                                last_seq: sub.last_seq(),
                                cursor_reset: sub.cursor_reset(),
                            };
                        }
                    }
                }
            }
        };
        if let (Some(watch), WaitOutcome::TimedOut { .. }) = (post_watch, &outcome) {
            watch.time_out();
        }
        outcome
    };
    let cursor_reset = sub.cursor_reset();
    let missed = sub.missed;
    drop(sub);
    // A window can get the address while this request waits.
    if let (WaitOutcome::Matched(_), Some(peer)) = (&outcome, target_peer.clone()) {
        check_reader(&state, &auth, &headers, &SubscriptionTarget::Peer { peer })?;
    }
    let (status, mut body) = match outcome {
        WaitOutcome::Matched(event) => {
            if let crate::federation::AuthContext::Scoped {
                scope: crate::federation::TokenScope::Agent,
                ref principal_id,
                ..
            } = auth
            {
                let peer_header = headers
                    .get("x-postbox-peer")
                    .and_then(|v| v.to_str().ok())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let effective_peer = peer_header.or(target_peer.as_deref());
                let preferred_name = crate::extract_preferred_name(&headers, None);
                let agent_pid = crate::federation::resolve_effective_principal_key(
                    principal_id,
                    effective_peer,
                );
                let at = crate::now_secs();
                let answer = if explicit_form_target {
                    match &event.event {
                        ResponseEventKind::FormAnswered {
                            thread_id: Some(tid),
                            artifact_id,
                            server_rev,
                            ..
                        } => Some((tid, artifact_id, *server_rev)),
                        _ => None,
                    }
                } else {
                    None
                };
                let event_tid = event.event.thread_id().map(str::to_owned);

                let (updated, resolved_handle) = if let Ok(mut store) = state.store.lock() {
                    let handle = store
                        .upsert_agent_handle(&agent_pid, preferred_name.as_deref(), at)
                        .ok();
                    let _ = store.record_principal_activity(&agent_pid, at);
                    let delivery = match (answer, handle.as_deref()) {
                        (Some((tid, aid, rev)), Some(h)) => store
                            .mark_delivery_delivered(tid, aid, rev, &agent_pid, h, at)
                            .unwrap_or_else(|err| {
                                tracing::warn!(%err, "could not record form delivery");
                                None
                            }),
                        _ => None,
                    };
                    (delivery, handle)
                } else {
                    (None, None)
                };
                if let Some(ref handle) = resolved_handle {
                    state.sync_registered_peer_handle(peer_header, principal_id, handle, at);
                }
                state.broadcast_peer_activity_for(event_tid, resolved_handle, at);
                if let (Some((tid, _, _)), Some(delivery)) = (answer, updated) {
                    state.event_journal.publish(
                        ResponseEventKind::DeliveryUpdated {
                            thread_id: tid.clone(),
                            artifact_id: delivery.artifact_id.clone(),
                            delivery,
                        },
                        at,
                    );
                    let _ = state.events.send(HubEvent {
                        kind: "thread_updated".into(),
                        thread_id: Some(tid.clone()),
                        phase: None,
                        actor_handle: None,
                        deliveries: Vec::new(),
                        at,
                    });
                }
            }
            let body = if matches!(event.event, ResponseEventKind::AskFailed { .. }) {
                serde_json::json!({
                    "matched": true,
                    "failed": true,
                    "event": event,
                })
            } else {
                serde_json::json!({
                    "matched": true,
                    "event": event,
                })
            };
            (StatusCode::OK, body)
        }
        WaitOutcome::TimedOut { last_seq, .. } => (
            StatusCode::REQUEST_TIMEOUT,
            serde_json::json!({
                "matched": false,
                "timeout": true,
                "last_seq": last_seq,
            }),
        ),
    };
    if cursor_reset {
        body["cursor_reset"] = true.into();
    }
    if missed > 0 {
        body["missed"] = missed.into();
    }
    Ok((status, Json(body)))
}

fn is_forwarded_hub_event(ev: &HubEvent) -> bool {
    ev.kind.starts_with("federation_")
        || matches!(
            ev.kind.as_str(),
            "peer_send"
                | "peer_ask"
                | "peer_reply"
                | "peer_activity"
                | "peer_updated"
                | "thread_updated"
                | "thread_created"
                | "artifact_updated"
                | "channel_updated"
                | "work_updated"
        )
}

/// `GET /api/events`: filtered SSE stream with monotonic `id: <seq>` and `since` / `Last-Event-ID` replay.
pub async fn sse_events_handler(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    Query(q): Query<EventsQuery>,
) -> Result<(HeaderMap, Sse<impl Stream<Item = Result<Event, Infallible>>>), EventHttpError> {
    let target = SubscriptionTarget::from_query(q.thread_id, q.artifact_id, q.ask_id, q.peer)
        .map_err(|msg| (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": msg }))))?;

    let auth = check_target_access(
        &state,
        &headers,
        q.ticket.as_deref(),
        &target,
        cached.as_ref(),
    )?;

    let (slot_principal, lease) = match &auth {
        crate::federation::AuthContext::Scoped {
            principal_id,
            lease,
            ..
        } => (principal_id.as_str(), lease.clone()),
        crate::federation::AuthContext::Public => {
            return Err(EventHttpError::json(
                StatusCode::UNAUTHORIZED,
                serde_json::json!({ "error": "authentication required" }),
            ));
        }
    };
    let slot_guard = state
        .event_journal
        .try_acquire_subscription_slot(slot_principal)?;
    // The address is in use from here until the stream ends, so no event for it goes to two windows.
    let window = crate::federation::addresses::open_stream(&state, slot_principal, &headers)
        .map_err(|(status, error)| EventHttpError::json(status, serde_json::json!({ "error": error })))?;

    let is_human = matches!(
        auth,
        crate::federation::AuthContext::Scoped {
            scope: crate::federation::TokenScope::Human,
            ..
        }
    );
    let since = resolve_since(q.since, &headers);
    let mut gen_rx = state.federation.subscribe_token_generation();
    let filter = JournalFilter::for_request(&state, target.clone(), q.replies_only, &auth)?;
    let mut journal_sub = state
        .event_journal
        .subscribe_with_limit(filter, since, usize::MAX)
        .map_err(EventHttpError::from_subscribe_err)?;
    // A reconnect can precede the first frame. The live head may already be
    // past unread events, so use the cursor captured by subscribe().
    let stream_cursor = journal_sub.last_seq();
    let mut hub_rx = state.subscribe_events();
    // Re-check backing token right after subscribing to close the open-race window (D1).
    let _ = gen_rx.borrow_and_update();
    if !matches!(
        evaluate_stream_lease(&state, &lease, crate::now_secs()).await,
        crate::federation::StreamAuth::Live(_)
    ) {
        return Err(EventHttpError::json(
            StatusCode::UNAUTHORIZED,
            serde_json::json!({ "error": "token revoked or expired" }),
        ));
    }

    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Event, Infallible>>(64);
    // Flush an immediate SSE comment so Safari/WebKit fires EventSource.onopen in <50 ms
    // instead of waiting 15 s for KeepAlive::default().
    let _ = tx.try_send(Ok(Event::default().comment("connected")));
    if journal_sub.cursor_reset() {
        let _ = tx.try_send(Ok(build_cursor_reset_sse_event(journal_sub.last_seq())));
    } else if journal_sub.missed > 0 {
        let _ = tx.try_send(Ok(build_resync_sse_event(journal_sub.missed)));
    }
    let heartbeat = q.heartbeat;
    let stream_state = Arc::clone(&state);
    tokio::spawn(async move {
        let _slot_guard = slot_guard;
        let pass = |ev: &SequencedEvent| {
            let to = match &ev.event {
                ResponseEventKind::PeerMessage { to, .. } if !is_human => Some(to.as_str()),
                _ => None,
            };
            crate::federation::addresses::pass(&stream_state, window.as_ref(), to).unwrap_or(Pass::End)
        };
        // The first tick completes at once, so a page learns at connect time that beats arrive.
        let mut beat = tokio::time::interval(SSE_HEARTBEAT_INTERVAL);
        beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        if heartbeat {
            beat.tick().await;
            if !lease_still_live(&stream_state, &lease, &mut gen_rx).await {
                return;
            }
            if tx.send(Ok(Event::default().event("heartbeat").data("{}"))).await.is_err() {
                return;
            }
        }
        // First flush any replayed matches in strict seq order.
        while let Some(ev) = journal_sub.replayed.pop_front() {
            if !lease_still_live(&stream_state, &lease, &mut gen_rx).await {
                return;
            }
            if ev.seq <= journal_sub.last_seq {
                continue;
            }
            journal_sub.last_seq = ev.seq;
            match pass(&ev) {
                Pass::Send => {}
                Pass::Skip => continue,
                Pass::End => return,
            }
            let sse_ev = build_sse_event(&ev);
            if tx.send(Ok(sse_ev)).await.is_err() {
                return;
            }
        }

        let expiry = wait_for_lease_expiry(lease.expires_at);
        tokio::pin!(expiry);
        loop {
            tokio::select! {
                biased;
                _ = tx.closed() => break,
                changed = gen_rx.changed() => {
                    if changed.is_err()
                        || !matches!(
                            evaluate_stream_lease(&stream_state, &lease, crate::now_secs()).await,
                            crate::federation::StreamAuth::Live(_)
                        )
                    {
                        break;
                    }
                }
                _ = &mut expiry => break,
                _ = beat.tick(), if heartbeat => {
                    if !lease_still_live(&stream_state, &lease, &mut gen_rx).await {
                        break;
                    }
                    if tx.send(Ok(Event::default().event("heartbeat").data("{}"))).await.is_err() {
                        break;
                    }
                }
                maybe_item = journal_sub.next_item() => {
                    if !lease_still_live(&stream_state, &lease, &mut gen_rx).await {
                        break;
                    }
                    match maybe_item {
                        Some(JournalStreamItem::Event(ev)) => {
                            match pass(&ev) {
                                Pass::Send => {}
                                Pass::Skip => continue,
                                Pass::End => break,
                            }
                            let sse_ev = build_sse_event(&ev);
                            if tx.send(Ok(sse_ev)).await.is_err() {
                                break;
                            }
                        }
                        Some(JournalStreamItem::Lagged { missed }) => {
                            let sse_ev = build_resync_sse_event(missed);
                            if tx.send(Ok(sse_ev)).await.is_err() {
                                break;
                            }
                        }
                        None => break,
                    }
                }
                hub_res = hub_rx.recv() => {
                    if !lease_still_live(&stream_state, &lease, &mut gen_rx).await {
                        break;
                    }
                    match hub_res {
                        Ok(hub_ev) => {
                            let peer_private_hub_ev = matches!(
                                hub_ev.kind.as_str(),
                                "peer_send"
                                    | "peer_ask"
                                    | "peer_reply"
                                    | "peer_activity"
                                    | "federation_peer_send"
                                    | "federation_peer_ask"
                                    | "federation_peer_reply"
                            );
                            if !q.replies_only
                                && (is_human || !peer_private_hub_ev)
                                && is_forwarded_hub_event(&hub_ev)
                                && target.matches_federation_hub_event(&hub_ev)
                            {
                                let data = serde_json::to_string(&hub_ev).unwrap_or_default();
                                let sse_ev = Event::default().event(hub_ev.kind).data(data);
                                if tx.send(Ok(sse_ev)).await.is_err() {
                                    break;
                                }
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(missed)) => {
                            let sse_ev = build_resync_sse_event(missed);
                            if tx.send(Ok(sse_ev)).await.is_err() {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    });

    let stream = tokio_stream::wrappers::ReceiverStream::new(rx);
    let sse = Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keepalive"),
    );
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert("x-postbox-cursor", HeaderValue::from(stream_cursor));
    resp_headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache, no-transform"),
    );
    resp_headers.insert(
        HeaderName::from_static("x-accel-buffering"),
        HeaderValue::from_static("no"),
    );
    Ok((resp_headers, sse))
}

fn build_sse_event(ev: &SequencedEvent) -> Event {
    let data = serde_json::to_string(ev).unwrap_or_default();
    Event::default()
        .id(ev.seq.to_string())
        .event(ev.event.kind_name())
        .data(data)
}

fn build_resync_sse_event(missed: u64) -> Event {
    let data = serde_json::json!({
        "kind": "resync",
        "missed": missed,
    })
    .to_string();
    Event::default().event("resync").data(data)
}

fn build_cursor_reset_sse_event(head_seq: u64) -> Event {
    let data = serde_json::json!({
        "kind": "resync",
        "reason": "cursor_reset",
        "head_seq": head_seq,
        "missed": 0,
    })
    .to_string();
    Event::default()
        .id(head_seq.to_string())
        .event("resync")
        .data(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subscription_target_rejects_multiple_or_empty_filters() {
        assert_eq!(
            SubscriptionTarget::from_query(None, None, None, None).unwrap(),
            SubscriptionTarget::All
        );
        assert_eq!(
            SubscriptionTarget::from_query(Some("thr-1".into()), None, None, None).unwrap(),
            SubscriptionTarget::Thread {
                thread_id: "thr-1".into()
            }
        );
        assert!(SubscriptionTarget::from_query(Some("  ".into()), None, None, None).is_err());
        assert!(
            SubscriptionTarget::from_query(Some("thr-1".into()), Some("art-1".into()), None, None)
                .is_err()
        );
    }

    #[test]
    fn journal_assigns_monotonic_seq_and_enforces_ring_bound() {
        let journal = EventJournal::with_capacity(4);
        assert_eq!(journal.head_seq(), 0);
        for i in 1..=10u64 {
            let ev = journal.publish(
                ResponseEventKind::AskReplied {
                    ask_id: format!("ask-{i}"),
                    from: "worker".into(),
                    from_handle: None,
                    from_label: None,
                    reply: format!("r-{i}"),
                },
                100 + i,
            );
            assert_eq!(ev.seq, i);
        }
        assert_eq!(journal.head_seq(), 10);

        let sub = journal.subscribe(SubscriptionTarget::All, Some(0));
        let seqs: Vec<u64> = sub.replayed.iter().map(|e| e.seq).collect();
        assert_eq!(seqs, vec![7, 8, 9, 10]);
    }

    #[test]
    fn byte_bound_applies_to_both_the_live_ring_and_wal_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("replay.db");
        let open = || AppState::new(postbox_store::Store::open(&path, Default::default()).unwrap());
        let state = open();
        // A small number of large replies fills the 16 MiB RAM ring before the 2,048-event cap,
        // while SQLite default retention (256 MiB) keeps all 17 events replayable across restart.
        for at in 1..=17 {
            state.event_journal.publish(
                ResponseEventKind::AskReplied {
                    ask_id: format!("a{at}"),
                    from: "worker".into(),
                    from_handle: None,
                    from_label: None,
                    reply: "x".repeat(1024 * 1024),
                },
                at,
            );
        }
        {
            let inner = state.event_journal.inner.lock().unwrap();
            assert_eq!(inner.buffer.len(), 15, "16 MiB RAM ring includes the JSON envelope");
            assert_eq!(inner.buffer.front().unwrap().0.seq, 3);
            assert_eq!(inner.buffer.back().unwrap().0.seq, 17);
        }
        let check_all = |journal: &EventJournal| {
            let sub = journal.subscribe(SubscriptionTarget::All, Some(0));
            assert_eq!(sub.replayed.len(), 17, "256 MiB SQLite replay retains all 17 events");
            assert_eq!(sub.replayed.front().unwrap().seq, 1);
            assert_eq!(sub.replayed.back().unwrap().seq, 17);
        };
        check_all(&state.event_journal);
        drop(state);
        let reopened = open();
        check_all(&reopened.event_journal);

        // Tightening SQLite byte budget to 16 MiB enforces the byte bound on SQLite too.
        reopened
            .event_journal
            .set_sqlite_replay_limits(DEFAULT_SQLITE_REPLAY_MAX_EVENTS, MAX_REPLAY_BYTES);
        reopened.event_journal.publish(
            ResponseEventKind::AskReplied {
                ask_id: "a18".into(),
                from: "worker".into(),
                from_handle: None,
                from_label: None,
                reply: "x".repeat(1024 * 1024),
            },
            18,
        );
        let check_capped = |journal: &EventJournal| {
            let sub = journal.subscribe(SubscriptionTarget::All, Some(0));
            assert_eq!(sub.replayed.len(), 15, "16 MiB SQLite cap includes the JSON envelope");
            assert_eq!(sub.replayed.front().unwrap().seq, 4);
            assert_eq!(sub.replayed.back().unwrap().seq, 18);
        };
        check_capped(&reopened.event_journal);
        drop(reopened);
        check_capped(&open().event_journal);
    }

    #[test]
    fn restart_never_replays_permanently_purged_content() {
        use postbox_artifacts::{ArtifactKind, scanner::PublishPolicy};
        use postbox_store::{Store, artifacts::PublishArtifactInput};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("purge.db");
        let mut store = Store::open(&path, Default::default()).unwrap();
        let tid = store.create_thread("t", "Thread", Store::target_any(), [], 1).unwrap().id;
        let aid = store.publish_artifact(PublishArtifactInput {
            artifact_id: None, slug: "doc".into(), title: "Title".into(), kind: ArtifactKind::Markdown,
            body: Some("body".into()), payload: None, thread_id: None, create_thread: false,
            thread_slug: None, initial_phase: Default::default(), policy: PublishPolicy::default(),
            custom_infra_patterns: vec![],
        }, &postbox_core::Principal::Human { id: "owner".into() }, 1).unwrap().artifact.id;
        let state = AppState::new(store);
        let old_reply = state.event_journal.publish(ResponseEventKind::ThreadReply {
            thread_id: tid.clone(), message_id: "m".into(), actor: "writer".into(),
            actor_handle: None, via: "agent".into(), body: "old".into(), message_kind: "note".into(),
            notify_peer: None, delivery_id: None, rerouted: false, notified: Box::default(),
        }, 2);
        let old_review = state.event_journal.publish(ResponseEventKind::ArtifactReviewed {
            artifact_id: aid.clone(), thread_id: None, actor: "owner".into(), via: "human".into(),
            action: "comment".into(), summary: "old".into(),
        }, 2);
        state.event_journal.publish(ResponseEventKind::AskReplied {
            ask_id: "a".into(), from: "worker".into(), from_handle: None, from_label: None, reply: "kept".into(),
        }, 2);
        {
            let mut store = state.store.lock().unwrap();
            store.purge_thread(&tid, true, "owner", 3).unwrap();
            store.trash_artifact(&aid, "owner", 3, 1).unwrap();
            store.sweep_expired_trash(4).unwrap();
        }
        let check = |journal: &EventJournal| {
            let sub = journal.subscribe(SubscriptionTarget::All, Some(0));
            assert_eq!(sub.replayed.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![3]);
        };
        check(&state.event_journal);
        // Simulate writers that committed the reply/review before the purge,
        // but did not reach journal publication until after it returned.
        state.event_journal.publish(old_reply.event, 5);
        state.event_journal.publish(old_review.event, 5);
        check(&state.event_journal);
        drop(state);
        let state = AppState::new(Store::open(&path, Default::default()).unwrap());
        check(&state.event_journal);
    }

    #[tokio::test]
    async fn zero_race_replay_and_dedup_across_since_and_lag() {
        let journal = EventJournal::with_capacity(64);
        let pre = journal.head_seq();
        let ev1 = journal.publish(
            ResponseEventKind::FormAnswered {
                artifact_id: "art-1".into(),
                thread_id: Some("thr-1".into()),
                via: "human".into(),
                principal_id: "owner".into(),
                artifact_rev: Some(1),
                gate_decision: GateDecision::Unchanged,
                server_rev: 1,
                answers: BTreeMap::from([("ok".into(), serde_json::json!(true))]),
                feedback: None,
                unanswered: Vec::new(),
            },
            10,
        );
        assert_eq!(ev1.seq, 1);

        // Wait with pre cursor returns immediately even though event happened earlier.
        let outcome = journal
            .wait_next(
                SubscriptionTarget::Artifact {
                    artifact_id: "art-1".into(),
                },
                Some(pre),
                Duration::from_secs(1),
            )
            .await;
        assert_eq!(outcome, WaitOutcome::Matched(ev1.clone()));

        // Thread subscription also matches FormAnswered when thread_id is set.
        let thread_outcome = journal
            .wait_next(
                SubscriptionTarget::Thread {
                    thread_id: "thr-1".into(),
                },
                Some(pre),
                Duration::from_secs(1),
            )
            .await;
        assert_eq!(thread_outcome, WaitOutcome::Matched(ev1));
    }

    #[tokio::test]
    async fn filtered_replay_and_slow_live_readers_agree_at_every_cursor_boundary() {
        const CAPACITY: usize = 47;
        let journal = EventJournal::with_capacity(CAPACITY);
        let target = SubscriptionTarget::Ask { ask_id: "keep".into() };
        let mut live = journal.subscribe(target.clone(), None);
        let mut head = 0u64;
        // Include bursts on both sides of the live channel and replay window limits.
        for burst in [1, 31, 32, 33, 46, 47, 48, 99, 7, 64, 15] {
            let start = head;
            head += burst;
            let floor = head.saturating_sub(CAPACITY as u64);
            let mut expected = Vec::new();
            for seq in start + 1..=head {
                let keep = seq % 3 == 1 || seq == head;
                let id = if keep { "keep" } else { "other" };
                journal.publish(ResponseEventKind::AskReplied {
                    ask_id: id.into(), from: "worker".into(), from_handle: None, from_label: None, reply: seq.to_string(),
                }, seq);
                if keep && seq > floor { expected.push(seq); }
            }
            if floor > start {
                assert_eq!(live.next_item().await, Some(JournalStreamItem::Lagged { missed: floor - start }));
            }
            for &seq in &expected {
                let Some(JournalStreamItem::Event(ev)) = live.next_item().await else {
                    panic!("expected the retained event {seq}");
                };
                assert_eq!(ev.seq, seq);
            }
            assert_eq!(live.last_seq(), head);
            for cursor in start..=head + 1 {
                let replay = journal.subscribe_with_limit(target.clone(), Some(cursor), 1).unwrap();
                assert_eq!(replay.missed, floor.saturating_sub(cursor));
                assert_eq!(replay.cursor_reset(), cursor > head);
                assert_eq!(replay.replayed.front().map(|ev| ev.seq), expected.iter().copied().find(|s| *s > cursor));
                assert!(replay.replayed.len() <= 1);
            }
        }
    }

    #[test]
    fn property_fuzz_wait_subscription_state_machine_invariants() {
        let mut seed: u64 = 0x5EED_CAFE_1234_9876;
        let mut next_u64 = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };

        for _ in 0..500 {
            let mut state = WaitSubscriptionState::Subscribing {
                target: SubscriptionTarget::All,
                since: Some(next_u64() % 10),
            };
            let mut cursor_seen = 0u64;
            for _ in 0..20 {
                let ev = match next_u64() % 5 {
                    0 => {
                        let c = next_u64() % 20;
                        cursor_seen = c;
                        WaitSubscriptionEvent::Subscribed { initial_cursor: c }
                    }
                    1 => WaitSubscriptionEvent::ReplayDrained,
                    2 => WaitSubscriptionEvent::EventMatched {
                        seq: next_u64() % 30,
                    },
                    3 => WaitSubscriptionEvent::TimeoutElapsed {
                        last_seq: cursor_seen + (next_u64() % 5),
                    },
                    _ => WaitSubscriptionEvent::Cancel,
                };
                let prev = state.clone();
                state = transition_wait_subscription(state, ev);
                // Terminal states (Matched, TimedOut) never return to Waiting/Replaying/Subscribing.
                if matches!(
                    prev,
                    WaitSubscriptionState::Matched { .. } | WaitSubscriptionState::TimedOut { .. }
                ) {
                    assert!(matches!(
                        state,
                        WaitSubscriptionState::Matched { .. }
                            | WaitSubscriptionState::TimedOut { .. }
                            | WaitSubscriptionState::Closed
                    ));
                }
                if matches!(prev, WaitSubscriptionState::Closed) {
                    assert_eq!(state, WaitSubscriptionState::Closed);
                }
            }
        }
    }

    struct RecordingPersister {
        writes: Mutex<Vec<(u64, u64)>>,
    }

    impl EventSeqPersister for RecordingPersister {
        fn persist_seq(&self, seq: u64, at: u64) -> Result<(), String> {
            self.writes.lock().unwrap().push((seq, at));
            Ok(())
        }
    }

    #[test]
    fn exhausted_journal_at_sync_preserves_restored_head_and_counter() {
        for head in [u64::MAX, u64::MAX - 1] {
            let persister = Arc::new(RecordingPersister {
                writes: Mutex::new(Vec::new()),
            });
            let journal = EventJournal::with_persistence(2, head, Some(persister.clone()));
            assert_eq!(journal.head_seq(), head);
            let mut live = journal.subscribe(SubscriptionTarget::All, None);
            assert_eq!(live.last_seq(), head);
            let event = ResponseEventKind::AskReplied {
                ask_id: "q".into(),
                from: "worker".into(),
                from_handle: None,
                from_label: None,
                reply: "ok".into(),
            };
            assert_eq!(journal.publish(event, 1).seq, 0);
            assert!(persister.writes.lock().unwrap().is_empty());
            assert!(matches!(live.rx.try_recv(), Err(broadcast::error::TryRecvError::Empty)));
            let batch = journal.replay_batch(SubscriptionTarget::All, Some(0), 2).unwrap();
            assert_eq!((batch.last_seq, batch.missed), (head, head));
            assert!(batch.events.is_empty());
        }
    }

    #[test]
    fn journal_resumes_from_initial_head_seq_and_persists_monotonically() {
        let persister = Arc::new(RecordingPersister {
            writes: Mutex::new(Vec::new()),
        });
        let journal = EventJournal::with_persistence(64, 42, Some(persister.clone()));
        assert_eq!(journal.head_seq(), 42);

        let ev1 = journal.publish(
            ResponseEventKind::AskReplied {
                ask_id: "ask-43".into(),
                from: "worker".into(),
                from_handle: None,
                from_label: None,
                reply: "ok".into(),
            },
            1000,
        );
        let ev2 = journal.publish(
            ResponseEventKind::AskReplied {
                ask_id: "ask-44".into(),
                from: "worker".into(),
                from_handle: None,
                from_label: None,
                reply: "done".into(),
            },
            1005,
        );
        assert_eq!(ev1.seq, 43);
        assert_eq!(ev2.seq, 44);
        assert_eq!(journal.head_seq(), 44);
        assert_eq!(
            *persister.writes.lock().unwrap(),
            vec![(43, 1000), (44, 1005)]
        );
    }

    #[tokio::test]
    async fn subscribe_and_wait_heal_when_since_exceeds_head_seq() {
        let journal = EventJournal::with_persistence(64, 10, None);
        let mut sub = journal.subscribe(SubscriptionTarget::All, Some(500));
        assert!(sub.cursor_reset());
        assert_eq!(sub.last_seq(), 10);

        let ev = journal.publish(
            ResponseEventKind::AskReplied {
                ask_id: "ask-11".into(),
                from: "worker".into(),
                from_handle: None,
                from_label: None,
                reply: "fresh".into(),
            },
            200,
        );
        assert_eq!(ev.seq, 11);
        let delivered = tokio::time::timeout(Duration::from_millis(200), sub.next_event())
            .await
            .expect("ahead-cursor subscriber must receive next event immediately")
            .expect("stream must stay open");
        assert_eq!(delivered.seq, 11);

        let timed_reset = journal
            .wait_next(SubscriptionTarget::All, Some(999), Duration::from_millis(15))
            .await;
        assert_eq!(
            timed_reset,
            WaitOutcome::TimedOut {
                last_seq: 11,
                cursor_reset: true,
            }
        );

        let timed_normal = journal
            .wait_next(SubscriptionTarget::All, Some(11), Duration::from_millis(15))
            .await;
        assert_eq!(
            timed_normal,
            WaitOutcome::TimedOut {
                last_seq: 11,
                cursor_reset: false,
            }
        );
    }

    struct FailingPersister;

    impl EventSeqPersister for FailingPersister {
        fn persist_seq(&self, _seq: u64, _at: u64) -> Result<(), String> {
            Err("simulated disk full".into())
        }
    }

    #[tokio::test]
    async fn publish_continues_and_advances_when_persister_errors() {
        let journal = EventJournal::with_persistence(16, 7, Some(Arc::new(FailingPersister)));
        let mut sub = journal.subscribe(SubscriptionTarget::All, Some(7));

        let ev1 = journal.publish(
            ResponseEventKind::AskReplied {
                ask_id: "ask-err-1".into(),
                from: "worker".into(),
                from_handle: None,
                from_label: None,
                reply: "still delivered".into(),
            },
            500,
        );
        let ev2 = journal.publish(
            ResponseEventKind::AskReplied {
                ask_id: "ask-err-2".into(),
                from: "worker".into(),
                from_handle: None,
                from_label: None,
                reply: "next".into(),
            },
            501,
        );
        assert_eq!(ev1.seq, 8);
        assert_eq!(ev2.seq, 9);
        assert_eq!(journal.head_seq(), 9);
        assert_eq!(sub.next_event().await.unwrap().seq, 8);
        assert_eq!(sub.next_event().await.unwrap().seq, 9);
    }

    #[tokio::test]
    async fn property_fuzz_journal_restart_and_ahead_cursor_delivery() {
        let mut seed: u64 = 0xD1CE_BEEF_9001_2026;
        let mut next_u64 = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };

        let persister = Arc::new(RecordingPersister {
            writes: Mutex::new(Vec::new()),
        });
        let persisted_head_from_store = || {
            persister
                .writes
                .lock()
                .unwrap()
                .iter()
                .map(|(seq, _)| *seq)
                .max()
                .unwrap_or(0)
        };
        let mut journal = EventJournal::with_persistence(16, 0, Some(persister.clone()));

        for step in 0..200u64 {
            match next_u64() % 4 {
                // Publish an event and verify persister recorded monotonic seq.
                0 | 1 => {
                    let prev_head = journal.head_seq();
                    let ev = journal.publish(
                        ResponseEventKind::AskReplied {
                            ask_id: format!("ask-{step}"),
                            from: "peer".into(),
                            from_handle: None,
                            from_label: None,
                            reply: "ok".into(),
                        },
                        step,
                    );
                    assert_eq!(ev.seq, prev_head + 1);
                    assert_eq!(persisted_head_from_store(), ev.seq);
                }
                // Simulate clean server restart: head_seq resumes from persister.
                2 => {
                    let stored_head = persisted_head_from_store();
                    journal =
                        EventJournal::with_persistence(16, stored_head, Some(persister.clone()));
                    assert_eq!(journal.head_seq(), stored_head);
                    let mut sub = journal.subscribe(SubscriptionTarget::All, Some(stored_head));
                    assert!(!sub.cursor_reset());
                    let ev = journal.publish(
                        ResponseEventKind::AskReplied {
                            ask_id: format!("post-restart-{step}"),
                            from: "peer".into(),
                            from_handle: None,
                            from_label: None,
                            reply: "woke".into(),
                        },
                        step,
                    );
                    assert_eq!(ev.seq, stored_head + 1);
                    assert_eq!(persisted_head_from_store(), ev.seq);
                    let got = sub.next_event().await.expect("must deliver post-restart event");
                    assert_eq!(got.seq, ev.seq);
                }
                // Simulate DB restore rollback where client cursor > head_seq.
                _ => {
                    let stored_head = persisted_head_from_store();
                    let stale_cursor = stored_head + 1 + (next_u64() % 50);
                    let mut sub = journal.subscribe(SubscriptionTarget::All, Some(stale_cursor));
                    assert!(sub.cursor_reset());
                    assert_eq!(sub.last_seq(), stored_head);
                    let ev = journal.publish(
                        ResponseEventKind::AskReplied {
                            ask_id: format!("healed-{step}"),
                            from: "peer".into(),
                            from_handle: None,
                            from_label: None,
                            reply: "healed".into(),
                        },
                        step,
                    );
                    assert_eq!(ev.seq, stored_head + 1);
                    assert_eq!(persisted_head_from_store(), ev.seq);
                    let got = sub.next_event().await.expect("must deliver healed event");
                    assert_eq!(got.seq, ev.seq);
                }
            }
        }
        let writes = persister.writes.lock().unwrap();
        assert!(!writes.is_empty());
        for pair in writes.windows(2) {
            assert_eq!(pair[1].0, pair[0].0 + 1, "persisted seqs must be strictly consecutive");
        }
    }

    #[tokio::test]
    async fn wait_next_timeout_never_advances_last_seq_past_unread_matching_event() {
        let journal = EventJournal::with_capacity(64);
        let target = SubscriptionTarget::Artifact {
            artifact_id: "art-target".into(),
        };

        // 1. Non-matching buffered event advances initial_cursor to head when matches are empty.
        let non_match_1 = journal.publish(
            ResponseEventKind::FormAnswered {
                artifact_id: "art-other".into(),
                thread_id: None,
                via: "human".into(),
                principal_id: "owner".into(),
                artifact_rev: Some(1),
                gate_decision: GateDecision::Unchanged,
                server_rev: 1,
                answers: BTreeMap::new(),
                feedback: None,
                unanswered: Vec::new(),
            },
            10,
        );
        assert_eq!(non_match_1.seq, 1);

        let mut sub = journal.subscribe(target.clone(), Some(0));
        assert_eq!(
            sub.last_seq(),
            1,
            "subscribe with empty matches must advance initial_cursor to head (1)"
        );

        // 2. Non-matching live event advances last_seq; unread matching event stays unconsumed.
        let non_match_2 = journal.publish(
            ResponseEventKind::FormAnswered {
                artifact_id: "art-other".into(),
                thread_id: None,
                via: "human".into(),
                principal_id: "owner".into(),
                artifact_rev: Some(1),
                gate_decision: GateDecision::Unchanged,
                server_rev: 2,
                answers: BTreeMap::new(),
                feedback: None,
                unanswered: Vec::new(),
            },
            11,
        );
        assert_eq!(non_match_2.seq, 2);

        let matched_3 = journal.publish(
            ResponseEventKind::FormAnswered {
                artifact_id: "art-target".into(),
                thread_id: None,
                via: "human".into(),
                principal_id: "owner".into(),
                artifact_rev: Some(1),
                gate_decision: GateDecision::Unchanged,
                server_rev: 1,
                answers: BTreeMap::from([("ok".into(), serde_json::json!(true))]),
                feedback: None,
                unanswered: Vec::new(),
            },
            12,
        );
        assert_eq!(matched_3.seq, 3);
        // Unread matching event must not have advanced sub.last_seq() yet.
        assert_eq!(sub.last_seq(), 1);
        let got = sub.next_event().await.expect("must deliver seq=3");
        assert_eq!(got.seq, 3);
        assert_eq!(sub.last_seq(), 3);

        // 3. When wait_next times out while a non-matching event was observed, last_seq advances to it.
        let j2 = journal.clone();
        let wait_non_match = tokio::spawn(async move {
            j2.wait_next(
                SubscriptionTarget::Artifact {
                    artifact_id: "art-target".into(),
                },
                Some(3),
                Duration::from_millis(60),
            )
            .await
        });
        tokio::task::yield_now().await;
        let non_match_4 = journal.publish(
            ResponseEventKind::FormAnswered {
                artifact_id: "art-other".into(),
                thread_id: None,
                via: "human".into(),
                principal_id: "owner".into(),
                artifact_rev: Some(1),
                gate_decision: GateDecision::Unchanged,
                server_rev: 3,
                answers: BTreeMap::new(),
                feedback: None,
                unanswered: Vec::new(),
            },
            13,
        );
        assert_eq!(non_match_4.seq, 4);
        assert_eq!(
            wait_non_match.await.unwrap(),
            WaitOutcome::TimedOut {
                last_seq: 4,
                cursor_reset: false,
            }
        );

        // 4. Deterministic race check: if matching event arrives after subscribe while wait_next
        //    has an already-expired paused timer and is not polled until after publish, or under
        //    short-timeout concurrent publishing, ZERO matching events are skipped.
        let race_journal = EventJournal::with_capacity(256);
        let race_target = SubscriptionTarget::Artifact {
            artifact_id: "art-race".into(),
        };
        let total = 40u64;
        let pub_journal = race_journal.clone();
        let publisher = tokio::spawn(async move {
            for i in 1..=total {
                pub_journal.publish(
                    ResponseEventKind::FormAnswered {
                        artifact_id: "art-race".into(),
                        thread_id: None,
                        via: "human".into(),
                        principal_id: "owner".into(),
                        artifact_rev: Some(1),
                        gate_decision: GateDecision::Unchanged,
                        server_rev: i,
                        answers: BTreeMap::from([("n".into(), serde_json::json!(i))]),
                        feedback: None,
                        unanswered: Vec::new(),
                    },
                    100 + i,
                );
                tokio::task::yield_now().await;
            }
        });

        let mut cursor = 0u64;
        let mut received = Vec::new();
        while received.len() < total as usize {
            match race_journal
                .wait_next(race_target.clone(), Some(cursor), Duration::from_micros(50))
                .await
            {
                WaitOutcome::Matched(ev) => {
                    assert!(ev.seq > cursor);
                    cursor = ev.seq;
                    received.push(ev.seq);
                }
                WaitOutcome::TimedOut { last_seq, .. } => {
                    cursor = last_seq;
                }
            }
        }
        publisher.await.unwrap();
        let expected: Vec<u64> = (1..=total).collect();
        assert_eq!(
            received, expected,
            "wait_next timeout must never skip a concurrently published matching event"
        );
    }

    #[tokio::test]
    async fn ask_watcher_owner_ttl_covers_full_max_wait_window() {
        let journal = EventJournal::with_capacity(16);
        let ask_id = "ask-watcher-300s-ttl";
        let owner = "principal-owner";
        let filter = JournalFilter {
            target: SubscriptionTarget::Ask {
                ask_id: ask_id.to_string(),
            },
            replies_only: false,
            delivery_key: None,
            visibility: PeerVisibility::All,
            watcher_principal: Some(owner.to_string()),
        };

        let before_sub = std::time::Instant::now();
        let mut sub = journal.subscribe_with_limit(filter, None, 1).unwrap();
        let (until_at_sub, recorded_owner) = journal
            .ask_watcher_owners
            .lock()
            .expect("owners mutex")
            .get(ask_id)
            .cloned()
            .expect("subscribe must record watcher ownership");
        assert_eq!(recorded_owner, owner);
        let ttl_at_sub = until_at_sub.saturating_duration_since(before_sub);
        assert!(
            ttl_at_sub >= Duration::from_millis(MAX_WAIT_TIMEOUT_MS),
            "watcher ownership TTL at subscribe ({ttl_at_sub:?}) must cover MAX_WAIT_TIMEOUT_MS ({MAX_WAIT_TIMEOUT_MS} ms)"
        );

        // Foreign principal must not overwrite an active owner during the 300 s window.
        EventJournal::claim_or_refresh_watcher_owner(
            &journal.ask_watcher_owners,
            ask_id,
            "principal-attacker",
            Duration::from_secs(600),
        )
        .unwrap();
        assert_eq!(
            journal.active_ask_watcher_owner(ask_id).as_deref(),
            Some(owner)
        );

        // After a wait timeout, the refreshed ownership deadline must also cover the full window.
        let before_timeout = std::time::Instant::now();
        let outcome = sub.wait(Duration::from_millis(1)).await;
        assert!(matches!(outcome, WaitOutcome::TimedOut { .. }));
        let (until_at_timeout, refreshed_owner) = journal
            .ask_watcher_owners
            .lock()
            .expect("owners mutex")
            .get(ask_id)
            .cloned()
            .expect("timeout must refresh watcher ownership");
        assert_eq!(refreshed_owner, owner);
        let ttl_at_timeout = until_at_timeout.saturating_duration_since(before_timeout);
        assert!(
            ttl_at_timeout >= Duration::from_millis(MAX_WAIT_TIMEOUT_MS),
            "refreshed watcher ownership TTL ({ttl_at_timeout:?}) must cover MAX_WAIT_TIMEOUT_MS ({MAX_WAIT_TIMEOUT_MS} ms)"
        );
    }

    #[tokio::test]
    async fn m_r1_1_purge_before_next_item_does_not_leak_peer_message_to_prefix_agent() {
        let mut store = postbox_store::Store::open_in_memory(Default::default()).unwrap();
        let tid = store
            .create_thread("purge-m-r1-1", "Purge Race", postbox_store::Store::target_any(), [], 1)
            .unwrap()
            .id;
        store
            .claim_peer_ownership("victim@host", "agent-a", false, 1)
            .unwrap();
        store
            .claim_peer_ownership("bob@host", "bob", false, 1)
            .unwrap();
        let state = AppState::new(store);

        // Subscribe as prefix-matching foreign agent `victim` BEFORE the event is published.
        let auth = crate::federation::AuthContext::Scoped {
            scope: crate::federation::TokenScope::Agent,
            principal_id: "victim".into(),
            lease: crate::federation::SessionLease {
                token_id: "unit-victim".into(),
                expires_at: None,
            },
        };
        let filter =
            JournalFilter::for_request(&state, SubscriptionTarget::All, false, &auth).unwrap();
        let mut sub = state
            .event_journal
            .subscribe_with_limit(filter, None, usize::MAX)
            .unwrap();

        // Publish a PeerMessage referencing `tid` owned by `agent-a` -> `bob`.
        state.event_journal.publish(
            ResponseEventKind::PeerMessage {
                message_id: "m-r1-1-msg".into(),
                from: "victim@host".into(),
                from_handle: None,
                from_label: None,
                to: "bob@host".into(),
                text: "M-R1-1-UNIT-SECRET".into(),
                thread_id: Some(tid.clone()),
                ask_id: None,
            },
            10,
        );

        // Purge `tid` BEFORE `sub.next_item()` runs so `observe_purges` clears `tid` from the ring.
        {
            let mut st = state.store.lock().unwrap();
            st.trash_thread(&tid, "owner", 11, 100).unwrap();
            st.purge_thread(&tid, true, "owner", 12).unwrap();
        }

        // Publish a sentinel event on a real thread visible to `victim` so `next_item()` must drain past seq 1 first.
        let tid2 = state
            .store
            .lock()
            .unwrap()
            .create_thread("sentinel-m-r1-1", "Sentinel", postbox_store::Store::target_any(), [], 12)
            .unwrap()
            .id;
        let sentinel = state.event_journal.publish(
            ResponseEventKind::ThreadReply {
                thread_id: tid2,
                message_id: "sentinel-msg".into(),
                actor: "owner".into(),
                actor_handle: None,
                via: Box::from("human"),
                body: "SENTINEL".into(),
                message_kind: Box::from("comment"),
                notify_peer: None,
                delivery_id: None,
                rerouted: false,
                notified: Box::default(),
            },
            13,
        );

        let item = tokio::time::timeout(Duration::from_secs(1), sub.next_item())
            .await
            .expect("must not time out")
            .expect("must receive sentinel");
        assert_eq!(
            item,
            JournalStreamItem::Event(sentinel),
            "M-R1-1: purged PeerMessage must NEVER leak to prefix-matching foreign subscriber"
        );
    }

    #[tokio::test]
    async fn wait_for_lease_expiry_handles_u64_max_without_panicking() {
        let mut fut = std::pin::pin!(wait_for_lease_expiry(Some(u64::MAX)));
        assert!(
            futures::poll!(&mut fut).is_pending(),
            "u64::MAX expiry must pend cleanly instead of panicking on SystemTime overflow"
        );
    }

    struct WatchWaker(tokio::sync::watch::Sender<bool>);

    impl std::task::Wake for WatchWaker {
        fn wake(self: Arc<Self>) {
            self.0.send_replace(true);
        }

        fn wake_by_ref(self: &Arc<Self>) {
            self.0.send_replace(true);
        }
    }

    fn thread_wait_query(thread_id: &str, since: Option<u64>, timeout_ms: u64) -> EventsQuery {
        EventsQuery {
            listen: false,
            replies_only: false,
            thread_id: Some(thread_id.to_string()),
            artifact_id: None,
            ask_id: None,
            peer: None,
            since,
            timeout_ms: Some(timeout_ms),
            limit: None,
            ticket: None,
            heartbeat: false,
        }
    }

    fn bearer_headers(token: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
        );
        headers
    }

    #[tokio::test]
    async fn pb_cli_04_wait_handler_returns_buffered_replay_when_deadline_already_elapsed() {
        let dir = tempfile::tempdir().unwrap();
        let mut store =
            postbox_store::Store::open(dir.path().join("pb-cli-04.db"), Default::default()).unwrap();
        let now = crate::now_secs();
        let owner_tok = store
            .issue_token(
                &postbox_core::Principal::Human {
                    id: "owner".into(),
                },
                "owner",
                now,
            )
            .unwrap();
        let other_tok = store
            .issue_token(
                &postbox_core::Principal::Agent {
                    id: "other".into(),
                },
                "other",
                now,
            )
            .unwrap();
        let tid = store
            .create_thread(
                "pb-cli-04-thread",
                "PB-CLI-04",
                postbox_store::Store::target_any(),
                [],
                now,
            )
            .unwrap()
            .id;
        let state = AppState::new(store);
        let pool = state
            .read_pool
            .as_ref()
            .expect("file-backed store must open WAL read pool");

        let published = state.event_journal.publish(
            ResponseEventKind::ThreadReply {
                thread_id: tid.clone(),
                message_id: "pb-cli-04-msg".into(),
                actor: "bob".into(),
                actor_handle: None,
                via: Box::from("agent"),
                body: "buffered-before-wait".into(),
                message_kind: Box::from("comment"),
                notify_peer: None,
                delivery_id: None,
                rerouted: false,
                notified: Box::default(),
            },
            now,
        );
        assert_eq!(published.seq, 1);

        let mut fut = std::pin::pin!(wait_handler(
            State(Arc::clone(&state)),
            crate::federation::CachedAuth(None),
            bearer_headers(&owner_tok),
            Query(thread_wait_query(&tid, Some(0), 1)),
        ));

        // Hold all WAL read-pool slots so the first `evaluate_stream_lease` blocks deterministically
        // right after `subscribe_with_limit` buffers seq 1 and `gen_rx.borrow_and_update()` runs.
        let mut guards: Vec<_> = (0..postbox_store::DEFAULT_READ_POOL_SIZE)
            .map(|_| pool.checkout())
            .collect();
        let (woken_tx, mut woken_rx) = tokio::sync::watch::channel(false);
        let waker = std::task::Waker::from(Arc::new(WatchWaker(woken_tx)));
        let mut cx = std::task::Context::from_waker(&waker);
        assert!(
            fut.as_mut().poll(&mut cx).is_pending(),
            "first evaluate_stream_lease must block while WAL read pool is saturated"
        );

        // Revoke an unrelated token to bump `gen_rx` without invalidating owner's token.
        assert!(state
            .store
            .lock()
            .unwrap()
            .revoke_token_by_secret(&other_tok, now)
            .unwrap());

        // Let the first lease check finish, then re-saturate the read pool before polling again.
        drop(guards.pop());
        tokio::time::timeout(Duration::from_secs(2), woken_rx.wait_for(|woken| *woken))
            .await
            .expect("timed out waiting for first evaluate_stream_lease waker")
            .expect("first evaluate_stream_lease must wake the task");
        guards.push(pool.checkout());

        // Second poll drains `sub.replayed`, sees `gen_rx.has_changed()` inside `lease_still_live`,
        // and suspends on the second `evaluate_stream_lease` before returning seq 1.
        assert!(
            fut.as_mut().poll(&mut cx).is_pending(),
            "second evaluate_stream_lease must block while read pool is saturated"
        );

        // Wait past `timeout_ms=1` while the read pool holds `fut` paused, confirming buffered
        // replay still returns 200 OK even after >1ms of scheduling delay.
        let past_deadline = tokio::time::Instant::now() + Duration::from_millis(20);
        tokio::time::sleep_until(past_deadline).await;
        drop(guards);

        let (status, Json(body)) = match tokio::time::timeout(Duration::from_secs(2), fut)
            .await
            .expect("timed out waiting for wait_handler fut")
        {
            Ok(resp) => resp,
            Err(err) => panic!(
                "expected 200 OK for live token with buffered replay, got {}: {}",
                err.status, err.body
            ),
        };
        assert_eq!(
            status,
            StatusCode::OK,
            "buffered replay must win over an already-elapsed timeout_ms=1 deadline: {body}"
        );
        assert_eq!(body["matched"], true);
        assert_eq!(body["event"]["seq"], 1);
    }

    #[tokio::test]
    async fn pb_cli_04_wait_handler_empty_replay_still_times_out_when_deadline_elapses() {
        let mut store = postbox_store::Store::open_in_memory(Default::default()).unwrap();
        let now = crate::now_secs();
        let owner_tok = store
            .issue_token(
                &postbox_core::Principal::Human {
                    id: "owner".into(),
                },
                "owner",
                now,
            )
            .unwrap();
        let tid = store
            .create_thread(
                "pb-cli-04-empty",
                "PB-CLI-04 Empty",
                postbox_store::Store::target_any(),
                [],
                now,
            )
            .unwrap()
            .id;
        let state = AppState::new(store);

        let (status, Json(body)) = match wait_handler(
            State(Arc::clone(&state)),
            crate::federation::CachedAuth(None),
            bearer_headers(&owner_tok),
            Query(thread_wait_query(&tid, Some(0), 1)),
        )
        .await
        {
            Ok(resp) => resp,
            Err(err) => panic!("expected 408 timeout, got {}: {}", err.status, err.body),
        };
        assert_eq!(status, StatusCode::REQUEST_TIMEOUT);
        assert_eq!(body["matched"], false);
        assert_eq!(body["timeout"], true);
        assert_eq!(body["last_seq"], 0);
    }

    #[tokio::test]
    async fn pb_cli_04_wait_handler_revoked_and_expired_tokens_return_401_with_buffered_replay() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = postbox_store::Store::open(
            dir.path().join("pb-cli-04-auth.db"),
            Default::default(),
        )
        .unwrap();
        let now = crate::now_secs();
        let owner_tok = store
            .issue_token(
                &postbox_core::Principal::Human {
                    id: "owner".into(),
                },
                "owner",
                now,
            )
            .unwrap();
        let (expired_meta, expired_tok) = store
            .issue_scoped_token_with_expiry(
                "human",
                "owner",
                "owner-expired",
                now.saturating_sub(10),
                Some(now.saturating_sub(1)),
            )
            .unwrap();
        let tid = store
            .create_thread(
                "pb-cli-04-auth",
                "PB-CLI-04 Auth",
                postbox_store::Store::target_any(),
                [],
                now,
            )
            .unwrap()
            .id;
        let state = AppState::new(store);
        let pool = state
            .read_pool
            .as_ref()
            .expect("file-backed store must open WAL read pool");

        let published = state.event_journal.publish(
            ResponseEventKind::ThreadReply {
                thread_id: tid.clone(),
                message_id: "pb-cli-04-secret".into(),
                actor: "bob".into(),
                actor_handle: None,
                via: Box::from("agent"),
                body: "must-not-leak-after-revoke-or-expiry".into(),
                message_kind: Box::from("comment"),
                notify_peer: None,
                delivery_id: None,
                rerouted: false,
                notified: Box::default(),
            },
            now,
        );
        assert_eq!(published.seq, 1);

        // 1. Revoke owner's token AFTER the pre-select lease check completes, right before
        // `select!` polls with seq 1 buffered in `sub.replayed`. Auth revocation MUST win (401).
        let mut revoked_fut = std::pin::pin!(wait_handler(
            State(Arc::clone(&state)),
            crate::federation::CachedAuth(None),
            bearer_headers(&owner_tok),
            Query(thread_wait_query(&tid, Some(0), 1)),
        ));
        let mut guards: Vec<_> = (0..postbox_store::DEFAULT_READ_POOL_SIZE)
            .map(|_| pool.checkout())
            .collect();
        let (woken_tx, mut woken_rx) = tokio::sync::watch::channel(false);
        let waker = std::task::Waker::from(Arc::new(WatchWaker(woken_tx)));
        let mut cx = std::task::Context::from_waker(&waker);
        assert!(revoked_fut.as_mut().poll(&mut cx).is_pending());

        drop(guards.pop());
        tokio::time::timeout(Duration::from_secs(2), woken_rx.wait_for(|woken| *woken))
            .await
            .expect("timed out waiting for pre-select lease check waker")
            .expect("pre-select lease check must wake the task");
        // Now the pre-select lease check returned Live, and owner's token is revoked right before
        // `select!` runs.
        assert!(state
            .store
            .lock()
            .unwrap()
            .revoke_token_by_secret(&owner_tok, now)
            .unwrap());
        drop(guards);

        match tokio::time::timeout(Duration::from_secs(2), revoked_fut)
            .await
            .expect("timed out waiting for revoked_fut")
        {
            Ok((status, Json(body))) => panic!(
                "revoked token must return 401 even with buffered replay, got {status}: {body}"
            ),
            Err(err) => assert_eq!(err.status, StatusCode::UNAUTHORIZED),
        }

        // 2. Expired token (both direct lookup and stale CachedAuth) MUST return 401 even when
        // seq 1 is buffered in the journal.
        match wait_handler(
            State(Arc::clone(&state)),
            crate::federation::CachedAuth(None),
            bearer_headers(&expired_tok),
            Query(thread_wait_query(&tid, Some(0), 1)),
        )
        .await
        {
            Ok((status, Json(body))) => panic!(
                "expired token must return 401 even with buffered replay, got {status}: {body}"
            ),
            Err(err) => assert_eq!(err.status, StatusCode::UNAUTHORIZED),
        }

        let stale_cached = crate::federation::AuthContext::Scoped {
            scope: crate::federation::TokenScope::Human,
            principal_id: "owner".into(),
            lease: crate::federation::SessionLease {
                token_id: expired_meta.id,
                expires_at: Some(now.saturating_sub(1)),
            },
        };
        match wait_handler(
            State(Arc::clone(&state)),
            crate::federation::CachedAuth(Some(stale_cached)),
            HeaderMap::new(),
            Query(thread_wait_query(&tid, Some(0), 1)),
        )
        .await
        {
            Ok((status, Json(body))) => panic!(
                "expired cached lease must return 401 even with buffered replay, got {status}: {body}"
            ),
            Err(err) => assert_eq!(err.status, StatusCode::UNAUTHORIZED),
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pb_cli_04_wait_handler_deadline_not_starved_by_unrelated_broadcast_flood() {
        struct StopOnDrop(Arc<std::sync::atomic::AtomicBool>);
        impl Drop for StopOnDrop {
            fn drop(&mut self) {
                self.0.store(true, std::sync::atomic::Ordering::Relaxed);
            }
        }

        let mut store = postbox_store::Store::open_in_memory(Default::default()).unwrap();
        let now = crate::now_secs();
        let alice_tok = store
            .issue_token(
                &postbox_core::Principal::Agent {
                    id: "alice".into(),
                },
                "alice",
                now,
            )
            .unwrap();
        let state = AppState::new(store);

        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let _stop_guard = StopOnDrop(Arc::clone(&stop));
        let (started_tx, mut started_rx) = tokio::sync::watch::channel(false);
        let flood_state = Arc::clone(&state);
        let flood_stop = Arc::clone(&stop);
        let flood = tokio::task::spawn_blocking(move || {
            let owners = PeerEventOwners::default();
            let mut n: u64 = 0;
            started_tx.send_replace(true);
            while !flood_stop.load(std::sync::atomic::Ordering::Relaxed) {
                // Keep the 32-slot broadcast queue stocked below capacity so the agent waiter
                // continuously drains unrelated peer traffic without hitting RecvError::Lagged,
                // exhausting Tokio's 128-op cooperative budget if `next_event` precedes `deadline`.
                if flood_state.event_journal.tx.0.len() >= 24 {
                    std::hint::spin_loop();
                    continue;
                }
                for _ in 0..4 {
                    n = n.wrapping_add(1);
                    let _ = flood_state.event_journal.tx.send_with_owners(
                        Arc::new(SequencedEvent {
                            seq: n,
                            at: now,
                            event: ResponseEventKind::AskReplied {
                                ask_id: "unrelated-ask".into(),
                                from: "charlie".into(),
                                from_handle: None,
                                from_label: None,
                                reply: String::new(),
                            },
                        }),
                        owners.clone(),
                    );
                }
            }
        });
        started_rx
            .wait_for(|started| *started)
            .await
            .expect("flood publisher must start");

        // Spawn `wait_handler` onto a Tokio worker task (matching Axum/Hyper) so Tokio's
        // 128-op cooperative task budget is active (top-level `block_on` is unconstrained).
        let wait_query = EventsQuery {
            listen: false,
            replies_only: false,
            thread_id: None,
            artifact_id: None,
            ask_id: None,
            peer: Some("alice".into()),
            since: None,
            timeout_ms: Some(20),
            limit: None,
            ticket: None,
            heartbeat: false,
        };
        let wait_task = tokio::spawn(wait_handler(
            State(Arc::clone(&state)),
            crate::federation::CachedAuth(None),
            bearer_headers(&alice_tok),
            Query(wait_query),
        ));
        let wait_result = tokio::time::timeout(Duration::from_millis(500), wait_task).await;

        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        flood.await.expect("flood publisher must exit cleanly");

        let (status, Json(body)) = match wait_result
            .expect(
                "wait_handler with timeout_ms=20 must not be starved past 500ms by unrelated broadcast traffic",
            )
            .expect("wait_handler task must not panic")
        {
            Ok(resp) => resp,
            Err(err) => panic!("expected 408 timeout, got {}: {}", err.status, err.body),
        };
        assert_eq!(status, StatusCode::REQUEST_TIMEOUT);
        assert_eq!(body["matched"], false);
        assert_eq!(body["timeout"], true);
    }

    #[tokio::test]
    async fn r1_h2b_eviction_mismatch_adjusts_missed_on_replay_subscribe_and_lagged() {
        let store = postbox_store::Store::open_in_memory(postbox_core::Config::default()).unwrap();
        let state = AppState::new(store);
        {
            let mut inner = state.event_journal.inner.lock().unwrap();
            inner.capacity = 2;
            inner.sqlite_max_events = 6;
        }
        for i in 1..=6u64 {
            state.event_journal.publish(
                ResponseEventKind::AskReplied {
                    ask_id: format!("h2b-{i}"),
                    from: "worker".into(),
                    from_handle: None,
                    from_label: None,
                    reply: format!("r-{i}"),
                },
                100 + i,
            );
        }

        // Attach a live subscriber at seq 2 before overflowing the broadcast buffer.
        let mut live = state.event_journal.subscribe(SubscriptionTarget::All, Some(2));
        // Drain seq 3..=6? No, leave `last_seq = 2` and drop `replayed` to simulate a consumer
        // that lagged at cursor 2 while SQLite evicted seq 1..=5.
        live.replayed.clear();
        live.replay_through = 2;
        live.last_seq = 2;

        // Shrink SQLite retention to 4 and publish 3 more events so SQLite only retains 6..=9
        // and RAM retains 8..=9, while the broadcast channel lags (capacity 32).
        state.event_journal.set_sqlite_replay_limits(4, 256 * 1024 * 1024);
        for i in 7..=42u64 {
            state.event_journal.publish(
                ResponseEventKind::AskReplied {
                    ask_id: format!("h2b-{i}"),
                    from: "worker".into(),
                    from_handle: None,
                    from_label: None,
                    reply: format!("r-{i}"),
                },
                100 + i,
            );
        }
        // SQLite now holds seq 39..=42 and RAM holds 41..=42. Simulate a stale `sqlite_window`
        // (as produced by the H2A/H2B races where `inner` still thinks seq 3..=42 exist in SQLite).
        {
            let mut inner = state.event_journal.inner.lock().unwrap();
            inner.sqlite_window = (3..=42u64).map(|s| (s, 50)).collect();
            inner.sqlite_bytes = inner.sqlite_window.len() * 50;
            inner.sqlite_window_dirty = false;
        }

        let batch = state
            .event_journal
            .replay_batch(SubscriptionTarget::All, Some(2), 50)
            .unwrap();
        let seqs: Vec<u64> = batch.events.iter().map(|e| e.seq).collect();
        assert_eq!(seqs, vec![39, 40, 41, 42]);
        assert_eq!(
            batch.missed, 36,
            "replay_batch must report seq 3..=38 as missed when vanished from SQLite"
        );

        let sub = state
            .event_journal
            .subscribe_with_limit(SubscriptionTarget::All, Some(2), 50)
            .unwrap();
        assert_eq!(
            sub.missed, 36,
            "subscribe_with_limit must report seq 3..=38 as missed when vanished from SQLite"
        );

        let item = live.next_item().await.expect("lagged item expected");
        assert_eq!(
            item,
            JournalStreamItem::Lagged { missed: 36 },
            "Lagged recovery must report seq 3..=38 as missed when vanished from SQLite"
        );
    }

    #[test]
    fn r1_h2a_concurrent_dirty_resync_and_publish_never_drops_events_silently() {
        let store = postbox_store::Store::open_in_memory(postbox_core::Config::default()).unwrap();
        let state = Arc::new(AppState::new(store));
        {
            let mut inner = state.event_journal.inner.lock().unwrap();
            inner.capacity = 4;
            inner.sqlite_max_events = 8;
        }
        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let writer_state = Arc::clone(&state);
        let writer_done = Arc::clone(&done);
        let writer = std::thread::spawn(move || {
            for i in 1..=300u64 {
                writer_state.event_journal.publish(
                    ResponseEventKind::AskReplied {
                        ask_id: format!("conc-{i}"),
                        from: "worker".into(),
                        from_handle: None,
                        from_label: None,
                        reply: format!("body-{i}"),
                    },
                    100 + i,
                );
                if i % 3 == 0 {
                    writer_state
                        .event_journal
                        .inner
                        .lock()
                        .unwrap()
                        .sqlite_window_dirty = true;
                }
            }
            writer_done.store(true, std::sync::atomic::Ordering::Release);
        });

        let mut checks = 0usize;
        while !done.load(std::sync::atomic::Ordering::Acquire) || checks < 20 {
            state.event_journal.sync_sqlite_window_if_dirty().unwrap();
            let batch = state
                .event_journal
                .replay_batch(SubscriptionTarget::All, Some(0), 200)
                .unwrap();
            assert!(!batch.cursor_reset);
            assert!(!batch.has_more);
            assert_eq!(
                batch.events.len() as u64 + batch.missed,
                batch.last_seq,
                "every seq in 1..=head must be either returned or counted in missed (events={:?}, missed={}, head={})",
                batch.events.iter().map(|e| e.seq).collect::<Vec<_>>(),
                batch.missed,
                batch.last_seq
            );
            if let Some(first) = batch.events.first() {
                assert_eq!(
                    first.seq,
                    batch.missed + 1,
                    "first event must start immediately after missed prefix"
                );
            }
            checks += 1;
        }
        writer.join().unwrap();
    }

    #[test]
    fn r1_m1_publish_notifications_enforces_per_event_sqlite_retention() {
        use postbox_store::notifications::{NotificationRequest, Recipient};

        let store = postbox_store::Store::open_in_memory(postbox_core::Config::default()).unwrap();
        let state = AppState::new(store);
        let tid = state
            .store
            .lock()
            .unwrap()
            .create_thread("m1-topic", "M1 Topic", postbox_core::ThreadState::Inbox, [], 10)
            .unwrap()
            .id;

        // Seed 3 unpicked-up deliveries so one Reroute batch stages 3 events at once.
        let mut delivery_ids = Vec::new();
        for idx in 1..=3u64 {
            let pub_res = state
                .event_journal
                .publish_notifications(
                    &tid,
                    "owner",
                    NotificationRequest::Post {
                        kind: "comment",
                        body: &format!("seed-{idx}"),
                        recipients: &[Recipient {
                            address: "a1@m1",
                            principal: "tok::a1@m1",
                        }],
                    },
                    20 + idx,
                )
                .unwrap();
            delivery_ids.push(pub_res.replies[0].1.delivery_id.clone());
        }

        // Case 1: sqlite_max_events (2) < batch size (3).
        state
            .event_journal
            .set_sqlite_replay_limits(2, 256 * 1024 * 1024);
        let rerouted = state
            .event_journal
            .publish_notifications(
                &tid,
                "owner",
                NotificationRequest::Reroute {
                    delivery_ids: &delivery_ids,
                    recipient: Recipient {
                        address: "a2@m1",
                        principal: "tok::a2@m1",
                    },
                },
                50,
            )
            .unwrap();
        assert_eq!(rerouted.replies.len(), 3);
        let meta = state.store.lock().unwrap().replay_metadata().unwrap();
        assert!(
            meta.len() <= 2,
            "SQLite event_replay must enforce sqlite_max_events=2 across a 3-event notification batch, got {} rows",
            meta.len()
        );
        assert_eq!(
            state.event_journal.inner.lock().unwrap().sqlite_window.len(),
            meta.len()
        );

        // Case 2: sqlite_max_bytes smaller than the 3-event batch combined bytes, larger than 1 event.
        let single_event_bytes = meta.last().unwrap().1;
        let tight_bytes = single_event_bytes + 32;
        state
            .event_journal
            .set_sqlite_replay_limits(10, tight_bytes);
        let next_ids: Vec<String> = rerouted
            .replies
            .iter()
            .map(|(_, n)| n.delivery_id.clone())
            .collect();
        let rerouted2 = state
            .event_journal
            .publish_notifications(
                &tid,
                "owner",
                NotificationRequest::Reroute {
                    delivery_ids: &next_ids,
                    recipient: Recipient {
                        address: "a3@m1",
                        principal: "tok::a3@m1",
                    },
                },
                60,
            )
            .expect("multi-event notification batch must succeed when sqlite_max_bytes < batch total");
        assert_eq!(rerouted2.replies.len(), 3);
        let meta2 = state.store.lock().unwrap().replay_metadata().unwrap();
        let total_bytes: usize = meta2.iter().map(|(_, b)| *b).sum();
        assert!(
            total_bytes <= tight_bytes,
            "SQLite event_replay bytes {total_bytes} exceeded sqlite_max_bytes {tight_bytes}"
        );
        assert_eq!(
            state.event_journal.inner.lock().unwrap().sqlite_bytes,
            total_bytes
        );
    }
}
