//! The sender can inspect or reroute a waiting attempt. Only its assigned agent
//! can confirm pickup. Reading a post or replaying its event does neither.
use std::collections::HashSet;
use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use postbox_core::Principal;
use postbox_store::notifications::{ForumNotification, NotificationRequest, PickupMode, Recipient};
use postbox_store::{Store, StoreError, StoredMessage};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::federation::{ForumSender, NamedPeer};
use crate::{AppState, HubEvent, events, federation, map_store_err, now_secs};

type ApiError = (StatusCode, String);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pickup {
    delivery_ids: Vec<String>,
    batch_id: String,
    recover_for: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reroute {
    delivery_ids: Vec<String>,
    notify_peer: String,
}

/// A person can wake this many agents with one post.
const MAX_NOTIFIED: usize = 64;

/// Whom a post names. One agent must listen, or the post fails. Of several, those that do not listen are left out.
pub(crate) enum Addressed {
    One(String),
    Several(Vec<String>),
}

impl Addressed {
    pub(crate) fn parse(
        one: Option<String>,
        several: Option<Vec<String>>,
    ) -> Result<Option<Self>, ApiError> {
        let bad = |text: &str| Err((StatusCode::BAD_REQUEST, text.to_string()));
        match (one, several) {
            (None, None) => Ok(None),
            (Some(peer), None) => Ok(Some(Self::One(peer))),
            (Some(_), Some(_)) => bad("send notify_peer or notify_peers, not both"),
            (None, Some(peers)) => {
                if !(1..=MAX_NOTIFIED).contains(&peers.len()) {
                    return bad("notify_peers needs 1 to 64 addresses");
                }
                if peers.iter().collect::<HashSet<_>>().len() != peers.len() {
                    return bad("notify_peers has an address twice");
                }
                Ok(Some(Self::Several(peers)))
            }
        }
    }
}

#[derive(Serialize)]
pub(crate) struct Notified {
    notify_peer: String,
    delivery_id: String,
}

impl From<ForumNotification> for Notified {
    fn from(receipt: ForumNotification) -> Self {
        Self {
            notify_peer: receipt.notify_peer,
            delivery_id: receipt.delivery_id,
        }
    }
}

/// Why a post did not wake an agent that it names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum NotWokenReason {
    /// No agent has this name.
    Unknown,
    /// Several agents have this name.
    Ambiguous,
    /// The agent does not listen now.
    Away,
    /// An agent cannot wake itself.
    Yourself,
    /// The thread has had its agent wakes of this hour.
    Limit,
}

#[derive(Serialize)]
pub(crate) struct NotWoken {
    name: String,
    reason: NotWokenReason,
    #[serde(skip)]
    address: Option<String>,
}

/// The agents that a post of an agent names: those that listen now, and the others.
#[derive(Default)]
pub(crate) struct Wakes {
    /// The name in the post, the address and the owner of the address.
    listeners: Vec<(String, String, String)>,
    pub not_woken: Vec<NotWoken>,
}

impl Wakes {
    pub(crate) fn resolve(
        state: &AppState,
        principal: &Principal,
        caller: Option<&str>,
        names: Vec<String>,
        at: u64,
    ) -> Result<Self, ApiError> {
        let bad = |text: &str| Err((StatusCode::BAD_REQUEST, text.to_string()));
        if !matches!(principal, Principal::Agent { .. }) {
            return bad("wake is for agents; send notify_peers");
        }
        if !(1..=MAX_NOTIFIED).contains(&names.len()) || names.iter().any(|n| n.trim().is_empty()) {
            return bad("wake needs 1 to 64 names");
        }
        // A client can call itself by a short name.
        let caller = match caller {
            Some(name) => match federation::find_named_peer(state, name)? {
                NamedPeer::Found(address) => Some(address),
                NamedPeer::Ambiguous | NamedPeer::Unknown => Some(name.to_string()),
            },
            None => None,
        };
        let mut wakes = Self::default();
        let mut seen = HashSet::new();
        for name in names {
            let found = match federation::find_named_peer(state, &name)? {
                NamedPeer::Unknown => Err(NotWokenReason::Unknown),
                NamedPeer::Ambiguous => Err(NotWokenReason::Ambiguous),
                NamedPeer::Found(address) if !seen.insert(address.clone()) => continue,
                NamedPeer::Found(address) if caller.as_ref() == Some(&address) => {
                    Err(NotWokenReason::Yourself)
                }
                NamedPeer::Found(address) => {
                    match federation::require_forum_listener(state, &address, ForumSender::Agent, at) {
                        Ok(owner) => Ok((address, owner)),
                        Err((StatusCode::CONFLICT, _)) => {
                            wakes.not_woken.push(NotWoken { name, reason: NotWokenReason::Away, address: Some(address) });
                            continue;
                        }
                        Err(error) => return Err(error),
                    }
                }
            };
            match found {
                Ok((address, owner)) => wakes.listeners.push((name, address, owner)),
                Err(reason) => wakes.not_woken.push(NotWoken { name, reason, address: None }),
            }
        }
        Ok(wakes)
    }

    /// The post was saved before, and its first answer got lost. The agents that it woke have it, also when they are
    /// away now. It wakes no other agent.
    pub(crate) fn repeat(&mut self, store: &Store, msg: &StoredMessage) -> Result<Vec<Notified>, StoreError> {
        let notified: Vec<_> = store.deliveries_of(msg)?.into_iter().map(Notified::from).collect();
        let has = |address: &str| notified.iter().any(|n| n.notify_peer == address);
        self.not_woken.retain(|n| !n.address.as_deref().is_some_and(has));
        self.not_woken.extend(self.listeners.drain(..).filter(|(_, address, _)| !has(address)).map(|(name, address, _)| {
            NotWoken { name, reason: NotWokenReason::Away, address: Some(address) }
        }));
        Ok(notified)
    }

    /// Make the deliveries in the transaction that saves the post. The reply itself is the first event. Each delivery
    /// is one more event, which a watcher of the thread does not see. The reply names the woken agents: an agent that
    /// also watches the thread then waits for its delivery and does not get the post twice.
    pub(crate) fn deliver(
        &mut self,
        store: &mut Store,
        msg: &StoredMessage,
        at: u64,
        events: &mut Vec<events::ResponseEventKind>,
    ) -> Result<Vec<Notified>, StoreError> {
        let to: Vec<_> = self
            .listeners
            .iter()
            .map(|(_, address, principal)| Recipient { address, principal })
            .collect();
        let woken = if to.is_empty() { Vec::new() } else { store.wake_agents(msg, &to, at)? };
        if (woken.len() + 1).saturating_mul(msg.body.len()) > events::MAX_REPLAY_BYTES {
            return Err(StoreError::NotificationBatchTooLarge);
        }
        self.not_woken
            .extend(self.listeners.drain(woken.len()..).map(|(name, address, _)| NotWoken {
                name,
                reason: NotWokenReason::Limit,
                address: Some(address),
            }));
        let notified: Vec<Box<str>> =
            woken.iter().map(|n| Box::from(n.notify_peer.as_str())).collect();
        events.push(events::ResponseEventKind::thread_reply(msg, None, false, &notified));
        events.extend(
            woken
                .iter()
                .map(|n| events::ResponseEventKind::thread_reply(msg, Some(n), true, &notified)),
        );
        Ok(woken.into_iter().map(Notified::from).collect())
    }
}

pub(crate) async fn post_addressed(
    state: &AppState,
    principal: &Principal,
    thread: &str,
    kind: &str,
    body: &str,
    to: Addressed,
) -> Result<crate::PostedMessage, ApiError> {
    let Principal::Human { id: sender } = principal else {
        return Err((
            StatusCode::FORBIDDEN,
            "only humans may notify a forum peer".into(),
        ));
    };
    let _order = state.reply_order.lock().await;
    let at = now_secs();
    let (addresses, several) = match to {
        Addressed::One(peer) => (vec![peer], false),
        Addressed::Several(peers) => (peers, true),
    };
    let mut listeners = Vec::with_capacity(addresses.len());
    let mut away = None;
    for address in &addresses {
        match federation::require_forum_listener(state, address, ForumSender::Person, at) {
            Ok(owner) => listeners.push((address, owner)),
            Err(error) if several && error.0 == StatusCode::CONFLICT => away = Some(error),
            Err(error) => return Err(error),
        }
    }
    if let (true, Some(error)) = (listeners.is_empty(), away) {
        return Err(error);
    }
    let recipients: Vec<_> = listeners
        .iter()
        .map(|(address, principal)| Recipient { address, principal })
        .collect();
    let request = NotificationRequest::Post {
        kind,
        body,
        recipients: &recipients,
    };
    let publication = state
        .event_journal
        .publish_notifications(thread, sender, request, at)
        .map_err(map_store_err)?;
    let mut message = None;
    let mut notified = Vec::with_capacity(publication.replies.len());
    for (saved, receipt) in publication.replies {
        message.get_or_insert(saved);
        notified.push(Notified::from(receipt));
    }
    let one = if several { None } else { notified.pop() };
    let (notify_peer, delivery_id) = one.map(|n| (n.notify_peer, n.delivery_id)).unzip();
    Ok(crate::PostedMessage {
        message: message.expect("a post has at least one recipient"),
        event_seq: publication.first_seq,
        notify_peer,
        delivery_id,
        notified,
        not_woken: Vec::new(),
    })
}

#[derive(Serialize)]
struct PickedUp {
    accepted: Vec<String>,
}

fn validate_ids(ids: &[String]) -> Result<(), ApiError> {
    if !(1..=events::DEFAULT_RING_CAPACITY).contains(&ids.len()) {
        return Err((StatusCode::BAD_REQUEST, "invalid notification count".into()));
    }
    let mut seen = HashSet::with_capacity(ids.len());
    for id in ids {
        if !Uuid::try_parse(id).is_ok_and(|uuid| uuid.to_string() == *id) || !seen.insert(id) {
            return Err((
                StatusCode::BAD_REQUEST,
                "expected distinct delivery UUIDs".into(),
            ));
        }
    }
    Ok(())
}

fn changed(state: &AppState, thread: String, at: u64) {
    // A hub event only invalidates the view. It is not a new reply or activity.
    let _ = state.events.send(HubEvent {
        kind: "thread_updated".into(),
        thread_id: Some(thread),
        phase: None,
        actor_handle: None,
        deliveries: Vec::new(),
        at,
    });
}

#[derive(Deserialize)]
struct ListQuery {
    /// Also the posts of agents that wake other agents.
    #[serde(default)]
    agents: bool,
}

async fn list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<ListQuery>,
) -> Result<Json<Vec<ForumNotification>>, ApiError> {
    let sender = federation::require_human(&state, &headers)?;
    state
        .store
        .lock()
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "store mutex poisoned".into(),
            )
        })?
        .forum_notifications(&id, &sender, query.agents)
        .map(Json)
        .map_err(map_store_err)
}

fn valid_address(peer: &str) -> bool {
    let valid = |s: &str| {
        (1..=64).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    peer.split_once('@')
        .is_some_and(|(name, machine)| valid(name) && valid(machine))
}

fn recipient_header(headers: &HeaderMap) -> Result<&str, ApiError> {
    let mut values = headers.get_all("x-postbox-peer").iter();
    if let Some(peer) = values.next().and_then(|v| v.to_str().ok())
        && values.next().is_none()
        && valid_address(peer)
    {
        return Ok(peer);
    }
    Err((
        StatusCode::BAD_REQUEST,
        "expected one exact x-postbox-peer address".into(),
    ))
}

async fn pickup(
    State(state): State<Arc<AppState>>,
    federation::CachedAuth(cached): federation::CachedAuth,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Pickup>,
) -> Result<Json<PickedUp>, ApiError> {
    let Principal::Agent { id: principal } =
        federation::require_relay_principal_with(&state, &headers, cached.as_ref())?
    else {
        return Err((StatusCode::FORBIDDEN, "agent scope required".into()));
    };
    let address = recipient_header(&headers)?;
    // Registration can be absent after restart. The store always checks the
    // original authenticated owner and the exact wire address, even on retry.
    if let Some(current) = federation::resolve_peer_effective_key(&state, address)
        && current != federation::resolve_effective_principal_key(&principal, Some(address))
    {
        return Err((
            StatusCode::FORBIDDEN,
            "peer belongs to another agent".into(),
        ));
    }
    validate_ids(&body.delivery_ids)?;
    validate_ids(std::slice::from_ref(&body.batch_id))?;
    let (address, mode) = match body.recover_for.as_deref() {
        None => (address, PickupMode::Claim(&body.batch_id)),
        Some(old) if valid_address(old) => (old, PickupMode::Recover(&body.batch_id)),
        Some(_) => return Err((StatusCode::BAD_REQUEST, "invalid recovery address".into())),
    };
    let at = now_secs();
    let recipient = Recipient {
        address,
        principal: &principal,
    };
    let result = state
        .store
        .lock()
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "store mutex poisoned".into(),
            )
        })?
        .pickup_notifications(&id, recipient, &body.delivery_ids, mode, at)
        .map_err(map_store_err)?;
    if result.changed {
        changed(&state, id, at);
    }
    Ok(Json(PickedUp {
        accepted: result.accepted,
    }))
}

async fn reroute(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Reroute>,
) -> Result<Json<Vec<ForumNotification>>, ApiError> {
    let sender = federation::require_human(&state, &headers)?;
    validate_ids(&body.delivery_ids)?;
    let _order = state.reply_order.lock().await;
    let at = now_secs();
    let owner = federation::require_forum_listener(&state, &body.notify_peer, ForumSender::Person, at)?;
    let recipient = Recipient {
        address: &body.notify_peer,
        principal: &owner,
    };
    let request = NotificationRequest::Reroute {
        delivery_ids: &body.delivery_ids,
        recipient,
    };
    let publication = state
        .event_journal
        .publish_notifications(&id, &sender, request, at)
        .map_err(map_store_err)?;
    changed(&state, id, at);
    Ok(Json(
        publication
            .replies
            .into_iter()
            .rev()
            .map(|(_, receipt)| receipt)
            .collect(),
    ))
}

pub(crate) fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/threads/{id}/notifications", get(list))
        .route("/api/threads/{id}/notifications/pickup", post(pickup))
        .route("/api/threads/{id}/notifications/reroute", post(reroute))
}
