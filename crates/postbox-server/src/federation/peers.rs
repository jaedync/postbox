use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use postbox_core::rpc::{PeerInfo, PeerMessage};
use postbox_core::Principal;
use serde::Deserialize;

use crate::{now_secs, AppState};

use super::types::{
    transition_peer_status, FederatedPeerRecord, PeerEvent, PeerStatus, PeerTransport, PeerView,
    RelayMessage,
};
use super::validation::{
    lock_inner, parse_peer_identity, require_relay_principal, validate_endpoint,
};

const PEER_STALE_AFTER_SECS: u64 = 60;
const PEER_OFFLINE_AFTER_SECS: u64 = 180;

#[derive(Deserialize)]
pub(super) struct PeerRegisterBody {
    #[serde(default)]
    peer: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    machine: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    endpoint: Option<String>,
    #[serde(default)]
    bearer_token: Option<String>,
}

pub(super) async fn deliver_local_message(
    state: &AppState,
    msg: RelayMessage,
) -> Result<(), (StatusCode, String)> {
    {
        let mut inner = lock_inner(state)?;
        inner.inboxes.entry(msg.to.clone()).or_default().push(msg.clone());
    }

    // Bridge to local Unix-socket broker only for peers not already reading HTTP inbox,
    // keyed by short peer name when `to` is `name@machine`.
    if let Some((short_name, _)) = msg.to.split_once('@') {
        let mut b = state.broker.lock().await;
        if b.peers.contains_key(short_name) {
            b.inboxes.entry(short_name.to_string()).or_default().push(PeerMessage {
                id: msg.id,
                from: msg.from,
                to: msg.to,
                text: msg.text,
                thread_id: msg.thread_id,
                ask_id: Some(msg.correlation_id),
                at: msg.at,
            });
        }
    }
    Ok(())
}

pub(super) async fn register_peer(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<PeerRegisterBody>,
) -> Result<Json<PeerView>, (StatusCode, String)> {
    let principal = require_relay_principal(&state, &headers)?;
    let (is_human, caller_id) = match principal {
        Principal::Human { id } => (true, id),
        Principal::Agent { id } => (false, id),
        Principal::Public => {
            return Err((StatusCode::UNAUTHORIZED, "bearer token required".into()));
        }
    };
    let (address, name, machine) = parse_peer_identity(
        body.peer.as_deref(),
        body.name.as_deref(),
        body.machine.as_deref(),
    )?;
    let endpoint = match body.endpoint.as_deref() {
        Some(ep) if !ep.trim().is_empty() => {
            if !is_human {
                return Err((
                    StatusCode::FORBIDDEN,
                    "only human tokens may register remote peer endpoints".into(),
                ));
            }
            Some(validate_endpoint(ep)?)
        }
        _ => None,
    };
    let transport = if endpoint.is_some() {
        PeerTransport::RemoteHttp
    } else {
        PeerTransport::LocalUnix
    };
    let cwd = body.cwd.unwrap_or_else(|| ".".to_string());
    let now = now_secs();

    let view = {
        let mut inner = lock_inner(&state)?;
        if let Some(existing) = inner.peers.get(&address)
            && !is_human
            && existing.owner_principal_id != caller_id
        {
            return Err((
                StatusCode::FORBIDDEN,
                format!("peer `{address}` is owned by another principal"),
            ));
        }
        let next_status = inner
            .peers
            .get(&address)
            .map(|p| transition_peer_status(p.status, PeerEvent::Heartbeat { now }, now))
            .unwrap_or(PeerStatus::Online);
        let rec = FederatedPeerRecord {
            address: address.clone(),
            name: name.clone(),
            machine: machine.clone(),
            owner_principal_id: caller_id,
            status: next_status,
            transport,
            endpoint: endpoint.clone(),
            bearer_token: body.bearer_token,
            cwd: cwd.clone(),
            last_seen_at: now,
        };
        inner.peers.insert(address.clone(), rec);
        PeerView {
            address: address.clone(),
            name: name.clone(),
            machine: machine.clone(),
            status: next_status,
            transport,
            endpoint,
            cwd: cwd.clone(),
            last_seen_at: now,
        }
    };

    // Bridge local peers into the Unix-socket broker registry.
    if transport == PeerTransport::LocalUnix {
        let mut b = state.broker.lock().await;
        b.peers.insert(
            address.clone(),
            PeerInfo {
                id: address,
                name,
                machine,
                status: "online".into(),
                cwd,
                last_seen_at: now,
            },
        );
    }

    Ok(Json(view))
}

pub(super) async fn list_peers(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<PeerView>>, (StatusCode, String)> {
    let now = now_secs();
    let mut views_by_addr: HashMap<String, PeerView> = HashMap::new();

    {
        let mut inner = lock_inner(&state)?;
        for rec in inner.peers.values_mut() {
            rec.status = transition_peer_status(
                rec.status,
                PeerEvent::Tick {
                    last_seen_at: rec.last_seen_at,
                    stale_after: PEER_STALE_AFTER_SECS,
                    offline_after: PEER_OFFLINE_AFTER_SECS,
                },
                now,
            );
            views_by_addr.insert(
                rec.address.clone(),
                PeerView {
                    address: rec.address.clone(),
                    name: rec.name.clone(),
                    machine: rec.machine.clone(),
                    status: rec.status,
                    transport: rec.transport,
                    endpoint: rec.endpoint.clone(),
                    cwd: rec.cwd.clone(),
                    last_seen_at: rec.last_seen_at,
                },
            );
        }
    }

    // Merge any peers registered directly on the local Unix-socket broker.
    let broker_peers: Vec<PeerInfo> = {
        let b = state.broker.lock().await;
        b.peers.values().cloned().collect()
    };
    for p in broker_peers {
        let addr = if p.name.contains('@') {
            p.name.clone()
        } else {
            format!("{}@{}", p.name, p.machine)
        };
        views_by_addr.entry(addr.clone()).or_insert_with(|| {
            let status = transition_peer_status(
                PeerStatus::Online,
                PeerEvent::Tick {
                    last_seen_at: p.last_seen_at,
                    stale_after: PEER_STALE_AFTER_SECS,
                    offline_after: PEER_OFFLINE_AFTER_SECS,
                },
                now,
            );
            PeerView {
                address: addr,
                name: p.name,
                machine: p.machine,
                status,
                transport: PeerTransport::LocalUnix,
                endpoint: None,
                cwd: p.cwd,
                last_seen_at: p.last_seen_at,
            }
        });
    }

    let mut list: Vec<PeerView> = views_by_addr.into_values().collect();
    list.sort_by(|a, b| a.address.cmp(&b.address));
    Ok(Json(list))
}
