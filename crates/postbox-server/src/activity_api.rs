//! Authenticated HTTP endpoint for the durable peer activity feed (`GET /api/activity`).
//!
//! Enriches traffic graph nodes with live peer presence (`online` | `stale` | `offline`),
//! working directory (`cwd`), and active thread leases from `Store`, while strictly preserving
//! lock ordering (never holding `federation.inner` while locking `state.store`).

use std::collections::{BTreeMap, HashMap};
use std::str::FromStr;
use std::sync::Arc;

use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::get;
use axum::{Json, Router};
use postbox_store::{
    candidate_agent_handle, ActiveLeaseSummary, ActivityFeed, ActivityFilter, ActivityGraphNode,
    ActivityKind, DEFAULT_ACTIVITY_LIMIT, MAX_ACTIVITY_LIMIT,
};
use serde::Deserialize;

use crate::federation::{
    principal_matches_peer, resolve_peer_last_activity, transition_peer_status, AuthContext,
    CachedAuth, PeerEvent, PeerStatus, PeerTransport, PeerView, TokenScope,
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

fn merge_max_opt(a: Option<u64>, b: Option<u64>) -> Option<u64> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.max(y)),
        (Some(x), None) | (None, Some(x)) => Some(x),
        (None, None) => None,
    }
}

fn lookup_node_last_activity(node_id: &str, activity_map: &HashMap<String, u64>) -> Option<u64> {
    let mut latest = activity_map.get(node_id).copied();
    for (pid, &ts) in activity_map {
        let suffix_matches = pid
            .rsplit_once("::")
            .map(|(_, peer_part)| peer_part == node_id)
            .unwrap_or(false);
        if suffix_matches || principal_matches_peer(pid, node_id) {
            latest = merge_max_opt(latest, Some(ts));
        }
    }
    latest
}

fn enrich_graph_nodes(
    feed: &mut ActivityFeed,
    filter: &ActivityFilter,
    live_peers: &[PeerView],
    active_leases: Vec<(String, ActiveLeaseSummary)>,
    activity_map: &HashMap<String, u64>,
) {
    let mut nodes: BTreeMap<String, ActivityGraphNode> = feed
        .graph
        .nodes
        .drain(..)
        .map(|n| (n.id.clone(), n))
        .collect();

    // Enrich existing traffic graph nodes with live presence, cwd, handles, and real last_activity_at.
    for node in nodes.values_mut() {
        node.last_activity_at = merge_max_opt(
            node.last_activity_at,
            lookup_node_last_activity(&node.id, activity_map),
        );
        if let Some(peer) = live_peers
            .iter()
            .find(|p| p.address == node.id)
            .or_else(|| live_peers.iter().find(|p| peer_matches_node(&node.id, p)))
        {
            node.status = peer_status_label(peer.status).to_string();
            node.cwd = Some(peer.cwd.clone());
            if peer.model.is_some() {
                node.model = peer.model.clone();
            }
            if peer.harness.is_some() {
                node.harness = peer.harness.clone();
            }
            if node.handle.is_empty() && !peer.handle.is_empty() {
                node.handle = peer.handle.clone();
            }
            node.last_seen_at = Some(node.last_seen_at.unwrap_or(0).max(peer.last_seen_at));
            node.last_activity_at = merge_max_opt(node.last_activity_at, peer.last_activity_at);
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
                    model: peer.model.clone(),
                    harness: peer.harness.clone(),
                    message_count: 0,
                    active_leases: Vec::new(),
                    last_seen_at: Some(peer.last_seen_at),
                    last_activity_at: peer.last_activity_at,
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
            let last_act = merge_max_opt(
                activity_map.get(&owner).copied(),
                lookup_node_last_activity(owner_peer, activity_map),
            );
            nodes.insert(
                owner_peer.to_string(),
                ActivityGraphNode {
                    id: owner_peer.to_string(),
                    handle: candidate_agent_handle(&owner, 0),
                    status: "offline".to_string(),
                    cwd: None,
                    model: None,
                    harness: None,
                    message_count: 0,
                    active_leases: vec![lease],
                    last_seen_at: None,
                    last_activity_at: last_act,
                },
            );
        }
    }

    feed.graph.nodes = nodes.into_values().collect();
}

fn is_private_peer_activity_kind(kind: ActivityKind) -> bool {
    matches!(
        kind,
        ActivityKind::Send | ActivityKind::Ask | ActivityKind::Reply | ActivityKind::AskFailed
    )
}

fn agent_owns_peer_in_snapshot(
    principal_id: &str,
    peer_owners: &HashMap<String, String>,
    peer_or_addr: &str,
) -> bool {
    let target = peer_or_addr.trim();
    if target.is_empty() {
        return false;
    }
    if let Some(owner) = peer_owners.get(target) {
        return owner == principal_id;
    }
    principal_matches_peer(principal_id, target)
}

async fn get_activity(
    State(state): State<Arc<AppState>>,
    CachedAuth(cached): CachedAuth,
    headers: HeaderMap,
    Query(q): Query<ActivityQuery>,
) -> Result<Json<ActivityFeed>, (StatusCode, String)> {
    let auth = state
        .federation
        .resolve_auth_with(&state.store, &headers, cached.as_ref())
        .map_err(|s| (s, "unauthorized".into()))?;
    let (scope, caller_principal) = match auth {
        AuthContext::Public => {
            return Err((StatusCode::UNAUTHORIZED, "authentication required".into()));
        }
        AuthContext::Scoped {
            scope: TokenScope::Relay,
            ..
        } => {
            return Err((
                StatusCode::FORBIDDEN,
                "relay-scoped tokens cannot read activity".into(),
            ));
        }
        AuthContext::Scoped {
            scope,
            principal_id,
        } => (scope, principal_id),
    };

    let kind = match q.kind.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(ActivityKind::from_str(raw).map_err(map_store_err)?),
        None => None,
    };
    let requested_limit = q
        .limit
        .unwrap_or(DEFAULT_ACTIVITY_LIMIT)
        .clamp(1, MAX_ACTIVITY_LIMIT);
    let exclude_private = matches!(scope, TokenScope::Read | TokenScope::Keep);
    let query_limit = if scope == TokenScope::Agent {
        Some(MAX_ACTIVITY_LIMIT)
    } else {
        q.limit
    };
    let filter = ActivityFilter {
        peer: q.peer.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        pair: q.pair.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        kind,
        since: q.since,
        limit: query_limit,
    };

    let now = now_secs();

    // 1. Snapshot live peer metadata and local Unix-socket broker peers in canonical `broker -> federation.inner` order.
    let (live_peers_with_owners, broker_peers) = {
        let mut broker = state.broker.lock().await;
        let live = state.federation.snapshot_peer_views_with_owners(
            now,
            PEER_STALE_AFTER_SECS,
            PEER_OFFLINE_AFTER_SECS,
        );
        broker.tick_and_prune_peers(
            now,
            PEER_STALE_AFTER_SECS,
            PEER_OFFLINE_AFTER_SECS,
            crate::federation::PEER_PRUNE_AFTER_SECS,
        );
        (live, broker.peers.values().cloned().collect::<Vec<_>>())
    };

    // 3. Query durable activity + active thread leases + `handles.last_activity_at` on the RO pool.
    let filter_c = filter.clone();
    let live_addrs: std::collections::HashSet<String> = live_peers_with_owners
        .iter()
        .map(|(lp, _)| lp.address.clone())
        .collect();
    let (mut feed, active_leases, activity_map, extra_broker_views) = state
        .run_read(
            |msg| (StatusCode::INTERNAL_SERVER_ERROR, msg.into()),
            move |store| {
                let feed = store
                    .query_activity_scoped(filter_c, exclude_private)
                    .map_err(map_store_err)?;
                let leases = store.list_active_thread_leases().map_err(map_store_err)?;
                let activity_map = store.get_last_activity_map().unwrap_or_default();

                let mut extra = Vec::new();
                for p in broker_peers {
                    let addr = if p.name.contains('@') {
                        p.name.clone()
                    } else {
                        format!("{}@{}", p.name, p.machine)
                    };
                    if live_addrs.contains(&addr) {
                        continue;
                    }
                    let base = crate::broker_peer_status(&p.status);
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
                    let last_activity_at = resolve_peer_last_activity(None, &addr, &activity_map);
                    extra.push(PeerView {
                        address: addr,
                        name: p.name,
                        machine: p.machine,
                        handle,
                        label: None,
                        status,
                        forum_listening: false,
                        transport: PeerTransport::LocalUnix,
                        endpoint: None,
                        cwd: p.cwd,
                        model: None,
                        harness: None,
                        last_seen_at: p.last_seen_at,
                        last_activity_at,
                    });
                }
                Ok((feed, leases, activity_map, extra))
            },
        )
        .await?;

    let peer_owners: HashMap<String, String> = live_peers_with_owners
        .iter()
        .map(|(pv, owner)| (pv.address.clone(), owner.clone()))
        .collect();

    let mut live_peers: Vec<PeerView> = live_peers_with_owners
        .into_iter()
        .map(|(mut pv, owner)| {
            pv.last_activity_at =
                resolve_peer_last_activity(Some(&owner), &pv.address, &activity_map);
            pv
        })
        .collect();
    live_peers.extend(extra_broker_views);

    // PB-BV01: Enforce principal isolation on private peer traffic rows, conversations, and edges.
    match scope {
        TokenScope::Human => {}
        TokenScope::Read | TokenScope::Keep => {
            feed.items
                .retain(|item| !is_private_peer_activity_kind(item.kind));
            for item in &mut feed.items {
                item.correlation_id = None;
            }
            feed.conversations
                .retain(|conv| !is_private_peer_activity_kind(conv.last_kind));
        }
        TokenScope::Agent => {
            let owns = |peer: &str| {
                agent_owns_peer_in_snapshot(&caller_principal, &peer_owners, peer)
            };
            feed.items.retain(|item| {
                if !is_private_peer_activity_kind(item.kind) {
                    return true;
                }
                owns(&item.from_peer) || item.to_peer.as_deref().is_some_and(owns)
            });
            feed.items.truncate(requested_limit);
            feed.conversations
                .retain(|conv| owns(&conv.peer_a) || owns(&conv.peer_b));
            feed.graph
                .edges
                .retain(|edge| owns(&edge.from) || owns(&edge.to));
        }
        TokenScope::Relay => unreachable!("relay scope rejected above"),
    }

    enrich_graph_nodes(&mut feed, &filter, &live_peers, active_leases, &activity_map);

    Ok(Json(feed))
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new().route("/api/activity", get(get_activity))
}
