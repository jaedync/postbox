//! Authenticated HTTP endpoint for the durable peer activity feed (`GET /api/activity`).
//!
//! Enriches traffic graph nodes with live peer presence (`online` | `stale` | `offline`),
//! working directory (`cwd`), and active thread leases from `Store`, while strictly preserving
//! lock ordering (never holding `federation.inner` while locking `state.store`).

use std::collections::BTreeMap;
use std::str::FromStr;
use std::sync::Arc;

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router};
use postbox_store::{
    candidate_agent_handle, ActiveLeaseSummary, ActivityFeed, ActivityFilter, ActivityGraphNode,
    ActivityKind,
};
use serde::Deserialize;

use crate::federation::{
    principal_matches_peer, transition_peer_status, PeerEvent, PeerStatus, PeerTransport, PeerView,
    PEER_OFFLINE_AFTER_SECS, PEER_STALE_AFTER_SECS,
};
use crate::{map_store_err, now_secs, AppState};

#[derive(Debug, Deserialize)]
pub struct ActivityQuery {
    pub peer: Option<String>,
    pub pair: Option<String>,
    pub kind: Option<String>,
    pub since: Option<u64>,
    pub limit: Option<usize>,
}

fn peer_status_label(status: PeerStatus) -> &'static str {
    match status {
        PeerStatus::Online => "online",
        PeerStatus::Stale => "stale",
        PeerStatus::Offline => "offline",
    }
}

fn peer_matches_node(node_id: &str, peer: &PeerView) -> bool {
    peer.address == node_id
        || peer.name == node_id
        || principal_matches_peer(node_id, &peer.address)
}

fn lease_owner_matches_node(owner: &str, owner_peer: &str, node_id: &str) -> bool {
    node_id == owner
        || node_id == owner_peer
        || principal_matches_peer(owner, node_id)
        || principal_matches_peer(owner_peer, node_id)
}

fn filter_allows_peer(filter: &ActivityFilter, peer_id: &str, handle: &str) -> bool {
    if filter.pair.is_some() || filter.kind.is_some() {
        return false;
    }
    match filter.peer.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => true,
        Some(target) => {
            peer_id == target || handle == target || principal_matches_peer(target, peer_id)
        }
    }
}

fn enrich_graph_nodes(
    feed: &mut ActivityFeed,
    filter: &ActivityFilter,
    live_peers: &[PeerView],
    active_leases: Vec<(String, ActiveLeaseSummary)>,
) {
    let mut nodes: BTreeMap<String, ActivityGraphNode> = feed
        .graph
        .nodes
        .drain(..)
        .map(|n| (n.id.clone(), n))
        .collect();

    // Enrich existing traffic graph nodes with live presence, cwd, and handles.
    for node in nodes.values_mut() {
        if let Some(peer) = live_peers
            .iter()
            .find(|p| p.address == node.id)
            .or_else(|| live_peers.iter().find(|p| peer_matches_node(&node.id, p)))
        {
            node.status = peer_status_label(peer.status).to_string();
            node.cwd = Some(peer.cwd.clone());
            if node.handle.is_empty() && !peer.handle.is_empty() {
                node.handle = peer.handle.clone();
            }
            node.last_seen_at = Some(node.last_seen_at.unwrap_or(0).max(peer.last_seen_at));
        }
    }

    // Include live peers that have not sent messages yet when the query is unfiltered (or matches `peer`).
    for peer in live_peers {
        let already_present = nodes.keys().any(|id| peer_matches_node(id, peer));
        if !already_present && filter_allows_peer(filter, &peer.address, &peer.handle) {
            nodes.insert(
                peer.address.clone(),
                ActivityGraphNode {
                    id: peer.address.clone(),
                    handle: peer.handle.clone(),
                    status: peer_status_label(peer.status).to_string(),
                    cwd: Some(peer.cwd.clone()),
                    message_count: 0,
                    active_leases: Vec::new(),
                    last_seen_at: Some(peer.last_seen_at),
                },
            );
        }
    }

    // Attach active thread leases to matching nodes.
    for (owner, lease) in active_leases {
        let owner_peer = owner
            .split_once("::")
            .map(|(_, peer_part)| peer_part)
            .unwrap_or(owner.as_str());
        let mut matched_any = false;
        for node in nodes.values_mut() {
            if lease_owner_matches_node(&owner, owner_peer, &node.id) {
                if !node
                    .active_leases
                    .iter()
                    .any(|existing| existing.thread_id == lease.thread_id)
                {
                    node.active_leases.push(lease.clone());
                }
                matched_any = true;
            }
        }
        if !matched_any && filter_allows_peer(filter, owner_peer, "") {
            nodes.insert(
                owner_peer.to_string(),
                ActivityGraphNode {
                    id: owner_peer.to_string(),
                    handle: candidate_agent_handle(&owner, 0),
                    status: "offline".to_string(),
                    cwd: None,
                    message_count: 0,
                    active_leases: vec![lease],
                    last_seen_at: None,
                },
            );
        }
    }

    feed.graph.nodes = nodes.into_values().collect();
}

async fn get_activity(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ActivityQuery>,
) -> Result<Json<ActivityFeed>, (StatusCode, String)> {
    let kind = match q.kind.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(ActivityKind::from_str(raw).map_err(map_store_err)?),
        None => None,
    };
    let filter = ActivityFilter {
        peer: q.peer.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        pair: q.pair.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        kind,
        since: q.since,
        limit: q.limit,
    };

    let now = now_secs();

    // 1. Snapshot live peer metadata from `federation.inner` and drop the lock before touching `Store`.
    let mut live_peers = state.federation.snapshot_peer_views(
        now,
        PEER_STALE_AFTER_SECS,
        PEER_OFFLINE_AFTER_SECS,
    );

    // 2. Snapshot local Unix-socket broker peers and drop the broker lock before touching `Store`.
    let broker_peers = {
        let broker = state.broker.lock().await;
        broker.peers.values().cloned().collect::<Vec<_>>()
    };

    // 3. Query durable activity + active thread leases under `state.store` alone.
    let (mut feed, active_leases, extra_broker_views) = {
        let store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        let feed = store.query_activity(filter.clone()).map_err(map_store_err)?;
        let leases = store.list_active_thread_leases().map_err(map_store_err)?;

        let mut extra = Vec::new();
        for p in broker_peers {
            let addr = if p.name.contains('@') {
                p.name.clone()
            } else {
                format!("{}@{}", p.name, p.machine)
            };
            if live_peers.iter().any(|lp| lp.address == addr) {
                continue;
            }
            let base = if p.status == "offline" {
                PeerStatus::Offline
            } else {
                PeerStatus::Online
            };
            let status = transition_peer_status(
                base,
                PeerEvent::Tick {
                    last_seen_at: p.last_seen_at,
                    stale_after: PEER_STALE_AFTER_SECS,
                    offline_after: PEER_OFFLINE_AFTER_SECS,
                },
                now,
            );
            let handle = store
                .lookup_handle(&addr)
                .ok()
                .flatten()
                .unwrap_or_else(|| candidate_agent_handle(&addr, 0));
            extra.push(PeerView {
                address: addr,
                name: p.name,
                machine: p.machine,
                handle,
                status,
                transport: PeerTransport::LocalUnix,
                endpoint: None,
                cwd: p.cwd,
                last_seen_at: p.last_seen_at,
            });
        }
        (feed, leases, extra)
    };

    live_peers.extend(extra_broker_views);
    enrich_graph_nodes(&mut feed, &filter, &live_peers, active_leases);

    Ok(Json(feed))
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new().route("/api/activity", get(get_activity))
}
