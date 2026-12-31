use std::collections::{BTreeSet, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::MutexGuard;

use axum::http::{HeaderMap, StatusCode};
use postbox_core::text::is_broken_id;
use postbox_core::{Principal, Target};

use crate::AppState;

use super::state::FederationInner;
use super::types::{AuthContext, PeerAddress, PeerTransport, TokenScope};

pub(super) const MAX_RELAY_BODY_BYTES: usize = 1024 * 1024;
pub(super) const ALLOW_LOCAL_FEDERATION_ENV: &str = "POSTBOX_ALLOW_LOCAL_FEDERATION";
pub const MAX_MODEL_LEN: usize = 128;
pub const MAX_HARNESS_LEN: usize = 32;
const MAX_CORRELATION_ID_LEN: usize = 128;

pub(super) fn lock_inner(
    state: &AppState,
) -> Result<MutexGuard<'_, FederationInner>, (StatusCode, String)> {
    state
        .federation
        .inner
        .lock()
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))
}

pub(crate) fn require_human(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<String, (StatusCode, String)> {
    require_human_with(state, headers, None)
}

pub(crate) fn require_human_with(
    state: &AppState,
    headers: &HeaderMap,
    cached: Option<&AuthContext>,
) -> Result<String, (StatusCode, String)> {
    match state
        .federation
        .resolve_auth_with(&state.store, headers, cached)
        .map_err(|s| (s, "unauthorized".into()))?
    {
        AuthContext::Public => Err((StatusCode::UNAUTHORIZED, "bearer token required".into())),
        AuthContext::Scoped {
            scope,
            principal_id,
            ..
        } if scope.can_manage_tokens() => Ok(principal_id),
        _ => Err((
            StatusCode::FORBIDDEN,
            "human scope required for this operation".into(),
        )),
    }
}

pub(super) enum ForwardCaller {
    Human(String),
    Relay { machine: String },
}

pub(super) fn require_federation_forward_caller(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<ForwardCaller, (StatusCode, String)> {
    match state
        .federation
        .resolve_auth(&state.store, headers)
        .map_err(|s| (s, "unauthorized".into()))?
    {
        AuthContext::Public => Err((StatusCode::UNAUTHORIZED, "bearer token required".into())),
        AuthContext::Scoped {
            scope: TokenScope::Human,
            principal_id,
            ..
        } => Ok(ForwardCaller::Human(principal_id)),
        AuthContext::Scoped {
            scope: TokenScope::Relay,
            principal_id,
            ..
        } => {
            let machine = principal_id.trim().to_string();
            if machine.is_empty() {
                return Err((
                    StatusCode::FORBIDDEN,
                    "relay token is not bound to a remote machine".into(),
                ));
            }
            Ok(ForwardCaller::Relay { machine })
        }
        AuthContext::Scoped { scope, .. } => Err((
            StatusCode::FORBIDDEN,
            format!("scope `{scope}` cannot call federation forward; human or relay scope required"),
        )),
    }
}

pub fn require_relay_principal(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Principal, (StatusCode, String)> {
    require_relay_principal_with(state, headers, None)
}

pub fn require_relay_principal_with(
    state: &AppState,
    headers: &HeaderMap,
    cached: Option<&AuthContext>,
) -> Result<Principal, (StatusCode, String)> {
    match state
        .federation
        .resolve_auth_with(&state.store, headers, cached)
        .map_err(|s| (s, "unauthorized".into()))?
    {
        AuthContext::Public => Err((StatusCode::UNAUTHORIZED, "bearer token required".into())),
        AuthContext::Scoped {
            scope,
            principal_id,
            ..
        } => {
            if !scope.can_relay_peers() {
                return Err((
                    StatusCode::FORBIDDEN,
                    format!("scope `{scope}` cannot perform peer or federation writes"),
                ));
            }
            match scope {
                TokenScope::Human => Ok(Principal::Human { id: principal_id }),
                TokenScope::Agent => Ok(Principal::Agent { id: principal_id }),
                _ => Err((StatusCode::FORBIDDEN, "insufficient scope".into())),
            }
        }
    }
}

/// Normalize whitespace around `@` in a peer reference (`"victim @ host"` -> `"victim@host"`).
pub(super) fn normalize_peer_ref(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some((name, machine)) = trimmed.split_once('@') {
        format!("{}@{}", name.trim(), machine.trim())
    } else {
        trimmed.to_string()
    }
}

/// Check whether an authenticated agent `principal_id` matches a peer or `from` value
/// (exact match, or unqualified prefix before `@` when one side is unqualified).
pub fn principal_matches_peer(principal_id: &str, peer_or_from: &str) -> bool {
    let p = normalize_peer_ref(principal_id);
    let target = normalize_peer_ref(peer_or_from);
    if p.is_empty() || target.is_empty() {
        return false;
    }
    if p == target {
        return true;
    }
    match (p.split_once('@'), target.split_once('@')) {
        (Some(_), Some(_)) => false,
        (None, Some((target_name, _))) => target_name == p,
        (Some((p_name, _)), None) => p_name == target,
        (None, None) => false,
    }
}

/// Authorize `caller_principal_id` against an immutable recorded owner principal when present,
/// falling back to direct `principal_matches_peer` only for pre-migration `None`-owner records.
pub(super) fn principal_matches_recorded_owner(
    caller_principal_id: &str,
    recorded_owner: Option<&str>,
    peer_addr: &str,
) -> bool {
    if let Some(owner) = recorded_owner {
        return owner == caller_principal_id;
    }
    principal_matches_peer(caller_principal_id, peer_addr)
}

/// Return true if any live or durably owned peer with short name `short_name` belongs to
/// a principal other than `caller_id`. Caller must NOT hold `federation.inner`.
pub(super) fn has_foreign_peer_with_short_name(
    state: &AppState,
    short_name: &str,
    caller_id: &str,
) -> Result<bool, (StatusCode, String)> {
    let name = short_name.trim();
    if name.is_empty() {
        return Ok(false);
    }
    {
        let inner = lock_inner(state)?;
        if inner.peers.values().any(|rec| {
            !rec.owner_principal_id.is_empty()
                && (rec.name == name || rec.address == name)
                && rec.owner_principal_id != caller_id
        }) {
            return Ok(true);
        }
    }
    if let Some(ref pool) = state.read_pool {
        return pool
            .checkout()
            .has_foreign_peer_with_short_name(name, caller_id)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()));
    }
    let store = state
        .store
        .lock()
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
    store
        .has_foreign_peer_with_short_name(name, caller_id)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

/// Look up a peer address's durable owner principal ID from SQLite (`peer_ownership`),
/// using the read-only WAL pool when available. Caller must NOT hold `federation.inner`.
pub(super) fn lookup_durable_peer_owner(
    state: &AppState,
    address: &str,
) -> Result<Option<String>, (StatusCode, String)> {
    let normalized = normalize_peer_ref(address);
    if normalized.is_empty() {
        return Ok(None);
    }
    if let Some(ref pool) = state.read_pool {
        return pool
            .checkout()
            .lookup_peer_owner(&normalized)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()));
    }
    let store = state
        .store
        .lock()
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
    store
        .lookup_peer_owner(&normalized)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

/// Returns true when agent `caller_id` is authorized to act as `peer_or_from`:
/// 1. If exact normalized `peer_or_from` is registered in live `inner.peers`, its `owner_principal_id`
///    MUST equal `caller_id` unconditionally.
/// 2. Otherwise, if exact normalized `peer_or_from` has a durable owner in SQLite `peer_ownership`,
///    that recorded `owner_principal_id` MUST equal `caller_id` unconditionally (prevents
///    cross-token squatting after offline pruning or hub restart, even if another token's
///    `principal_id` matches the short prefix).
/// 3. Otherwise, if `peer_or_from` is an unqualified short name (`!target.contains('@')`) and ANY
///    live or durably owned peer with that short name belongs to another principal, deny (`false`).
/// 4. Otherwise (never registered and no foreign peer holds that short name), only direct identity
///    match (`principal_matches_peer`) is allowed.
pub fn principal_owns_peer(
    state: &AppState,
    caller_id: &str,
    peer_or_from: &str,
) -> Result<bool, (StatusCode, String)> {
    let target = normalize_peer_ref(peer_or_from);
    if target.is_empty() {
        return Ok(false);
    }
    {
        let inner = lock_inner(state)?;
        if let Some(rec) = inner.peers.get(&target)
            && !rec.owner_principal_id.is_empty()
        {
            return Ok(rec.owner_principal_id == caller_id);
        }
    }
    if let Some(durable_owner) = lookup_durable_peer_owner(state, &target)? {
        return Ok(durable_owner == caller_id);
    }
    if !target.contains('@') && has_foreign_peer_with_short_name(state, &target, caller_id)? {
        return Ok(false);
    }
    Ok(principal_matches_peer(caller_id, &target))
}

/// Resolve a registered peer address (`name@machine`) to its canonical effective principal key
/// (`{owner_principal_id}::{address}`) so targeted handoffs match the recipient's `X-Postbox-Peer`
/// claim identity, consulting durable `peer_ownership` when the peer is offline/pruned or after restart.
pub fn resolve_peer_effective_key(state: &AppState, peer_addr: &str) -> Option<String> {
    let normalized = normalize_peer_ref(peer_addr);
    if normalized.is_empty() {
        return None;
    }
    {
        let inner = lock_inner(state).ok()?;
        if let Some(rec) = inner.peers.get(&normalized)
            && !rec.owner_principal_id.is_empty()
        {
            return Some(resolve_effective_principal_key(
                &rec.owner_principal_id,
                Some(&rec.address),
            ));
        }
    }
    let durable_owner = lookup_durable_peer_owner(state, &normalized).ok().flatten()?;
    Some(resolve_effective_principal_key(&durable_owner, Some(&normalized)))
}

/// Closed outcome of resolving a thread creation or handoff target to a claimable agent identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ThreadTargetResolution {
    Any,
    Resolved(String),
    Invalid(String),
    Unknown(String),
    Ambiguous {
        target: String,
        candidates: Vec<String>,
    },
}

pub(super) fn read_store<T>(
    state: &AppState,
    f: impl FnOnce(&postbox_store::Store) -> Result<T, postbox_store::StoreError>,
) -> Result<T, (StatusCode, String)> {
    if let Some(ref pool) = state.read_pool {
        return f(&pool.checkout())
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()));
    }
    let store = state
        .store
        .lock()
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
    f(&store).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

/// Resolve a thread `Target` (full peer address, unique handle, unique short name, canonical
/// `owner::peer` key, or active agent principal) into a claimable target identity.
/// Rejects empty (`400`), unknown (`404`), and ambiguous (`409`) targets; accepts known offline peers.
pub fn resolve_thread_target(
    state: &AppState,
    target: Target,
    thread_id: Option<&str>,
) -> Result<Target, (StatusCode, String)> {
    match resolve_thread_target_status(state, target, thread_id)? {
        ThreadTargetResolution::Any => Ok(Target::Any),
        ThreadTargetResolution::Resolved(key) => Ok(Target::Agent(key)),
        ThreadTargetResolution::Invalid(msg) => Err((StatusCode::BAD_REQUEST, msg)),
        ThreadTargetResolution::Unknown(raw) => Err((
            StatusCode::NOT_FOUND,
            format!("unknown target agent `{raw}`"),
        )),
        ThreadTargetResolution::Ambiguous { target, candidates } => Err((
            StatusCode::CONFLICT,
            format!(
                "target `{target}` is ambiguous ({}); specify a full peer address",
                candidates.join(", ")
            ),
        )),
    }
}

/// The stored addresses that a short name means. The peer list forgets a session after a while and at a restart, but
/// the session keeps its address, and its messages wait there. A login with this name keeps it, except for the sessions
/// that it owns itself.
pub(super) fn stored_addresses(state: &AppState, name: &str) -> Result<Vec<PeerAddress>, (StatusCode, String)> {
    if name.is_empty() || name.contains('@') {
        return Ok(Vec::new());
    }
    read_store(state, |store| {
        let owners = store.list_peer_owners_by_short_name(name)?;
        if store.has_active_agent_principal(name, crate::now_secs())? && !owners.iter().any(|(_, owner)| owner == name) {
            return Ok(Vec::new());
        }
        Ok(owners.iter().filter_map(|(address, _)| PeerAddress::parse(address)).collect())
    })
}

fn is_remote_route_target(
    state: &AppState,
    normalized_addr: &str,
) -> Result<bool, (StatusCode, String)> {
    {
        let inner = lock_inner(state)?;
        if inner
            .peers
            .get(normalized_addr)
            .is_some_and(|rec| rec.transport == PeerTransport::RemoteHttp)
        {
            return Ok(true);
        }
    }
    read_store(state, |store| {
        Ok(store.get_remote_route(normalized_addr)?.is_some())
    })
}

fn resolve_thread_target_status(
    state: &AppState,
    target: Target,
    thread_id: Option<&str>,
) -> Result<ThreadTargetResolution, (StatusCode, String)> {
    let Target::Agent(raw) = target else {
        return Ok(ThreadTargetResolution::Any);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(ThreadTargetResolution::Invalid(
            "target agent must not be empty".into(),
        ));
    }
    let now = crate::now_secs();

    if let Some((owner, peer)) = trimmed.split_once("::") {
        if owner.trim().is_empty()
            || peer.trim().is_empty()
            || resolve_effective_principal_key(owner, Some(peer)) != trimmed
        {
            return Ok(ThreadTargetResolution::Invalid(format!(
                "invalid canonical target `{trimmed}`"
            )));
        }
        let norm_peer = normalize_peer_ref(peer);
        if is_remote_route_target(state, &norm_peer)? {
            return Ok(ThreadTargetResolution::Unknown(trimmed.to_string()));
        }
        let known = read_store(state, |store| {
            if store.has_active_agent_principal(owner, now)? {
                return Ok(true);
            }
            if !store.has_human_principal(owner)?
                && let Some(tid) = thread_id
                && let Ok(summary) = store.get_thread(tid)
                && summary.record.subscriptions.contains_key(trimmed)
            {
                return Ok(true);
            }
            Ok(false)
        })?;
        return Ok(if known {
            ThreadTargetResolution::Resolved(trimmed.to_string())
        } else {
            ThreadTargetResolution::Unknown(trimmed.to_string())
        });
    }

    if trimmed.contains('@') {
        let normalized = normalize_peer_ref(trimmed);
        if is_remote_route_target(state, &normalized)? {
            return Ok(ThreadTargetResolution::Unknown(normalized));
        }
        if let Some(key) = resolve_peer_effective_key(state, &normalized) {
            let owner = key.split_once("::").map_or(key.as_str(), |(o, _)| o);
            let claimable = read_store(state, |store| {
                store.has_active_agent_principal(owner, now)
            })?;
            return Ok(if claimable {
                ThreadTargetResolution::Resolved(key)
            } else {
                ThreadTargetResolution::Unknown(normalized)
            });
        }
        let is_agent_principal = read_store(state, |store| {
            store.has_active_agent_principal(&normalized, now)
        })?;
        return Ok(if is_agent_principal {
            ThreadTargetResolution::Resolved(normalized)
        } else {
            ThreadTargetResolution::Unknown(normalized)
        });
    }

    let mut live_matches: Vec<(String, String)> = Vec::new();
    let mut live_remote_addrs: HashSet<String> = HashSet::new();
    {
        let inner = lock_inner(state)?;
        for rec in inner.peers.values() {
            if rec.transport == PeerTransport::RemoteHttp {
                live_remote_addrs.insert(rec.address.clone());
                continue;
            }
            if rec.owner_principal_id.is_empty() {
                continue;
            }
            if rec.name == trimmed || rec.handle == trimmed {
                live_matches.push((rec.address.clone(), rec.owner_principal_id.clone()));
            }
        }
    }
    let peer_candidates = read_store(state, |store| {
        let mut candidates = BTreeSet::new();
        for (addr, owner) in live_matches {
            if !live_remote_addrs.contains(&addr)
                && store.get_remote_route(&addr)?.is_none()
                && store.has_active_agent_principal(&owner, now)?
            {
                candidates.insert(resolve_effective_principal_key(&owner, Some(&addr)));
            }
        }
        for (addr, owner) in store.list_peer_owners_by_short_name(trimmed)? {
            if !owner.is_empty()
                && !live_remote_addrs.contains(&addr)
                && store.get_remote_route(&addr)?.is_none()
                && store.has_active_agent_principal(&owner, now)?
            {
                candidates.insert(resolve_effective_principal_key(&owner, Some(&addr)));
            }
        }
        if let Some(pid) = store.lookup_agent_principal_by_handle(trimmed)? {
            let claimable = match pid.split_once("::") {
                Some((owner, addr)) => {
                    let norm_addr = normalize_peer_ref(addr);
                    !live_remote_addrs.contains(&norm_addr)
                        && store.get_remote_route(&norm_addr)?.is_none()
                        && store.has_active_agent_principal(owner, now)?
                }
                None => store.has_active_agent_principal(&pid, now)?,
            };
            if claimable {
                candidates.insert(pid);
            }
        }
        if store.has_active_agent_principal(trimmed, now)? {
            candidates.insert(trimmed.to_string());
        }
        Ok(candidates)
    })?;

    match peer_candidates.len() {
        0 => Ok(ThreadTargetResolution::Unknown(trimmed.to_string())),
        1 => Ok(ThreadTargetResolution::Resolved(
            peer_candidates.into_iter().next().unwrap(),
        )),
        _ => Ok(ThreadTargetResolution::Ambiguous {
            target: trimmed.to_string(),
            candidates: peer_candidates.into_iter().collect(),
        }),
    }
}

pub fn resolve_effective_principal_key(principal_id: &str, peer: Option<&str>) -> String {
    let base = principal_id.trim();
    let Some(raw_peer) = peer.map(str::trim).filter(|s| !s.is_empty()) else {
        return base.to_string();
    };
    if raw_peer == base || raw_peer.len() > 128 {
        return base.to_string();
    }
    let clean = raw_peer
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'@'));
    if !clean {
        return base.to_string();
    }
    format!("{base}::{raw_peer}")
}

pub fn allow_local_federation() -> bool {
    std::env::var(ALLOW_LOCAL_FEDERATION_ENV)
        .ok()
        .as_deref()
        == Some("1")
}

pub(super) fn is_blocked_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    let is_this_network = o[0] == 0;
    let is_cgnat = o[0] == 100 && (64..=127).contains(&o[1]);
    let is_ietf_protocol = o[0] == 192 && o[1] == 0 && o[2] == 0;
    let is_benchmark = o[0] == 198 && (o[1] == 18 || o[1] == 19);
    let is_test_net = (o[0] == 192 && o[1] == 0 && o[2] == 2)
        || (o[0] == 198 && o[1] == 51 && o[2] == 100)
        || (o[0] == 203 && o[1] == 0 && o[2] == 113);
    let is_reserved = o[0] >= 240;
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || is_this_network
        || is_cgnat
        || is_ietf_protocol
        || is_benchmark
        || is_test_net
        || is_reserved
}

pub(super) fn is_blocked_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_blocked_ipv4(v4);
    }
    let s = ip.segments();
    let is_ipv4_compatible = s[..6] == [0, 0, 0, 0, 0, 0];
    let is_ipv4_translated = s[..6] == [0, 0, 0, 0, 0xffff, 0];
    let is_discard = s[0] == 0x0100 && s[1] == 0 && s[2] == 0 && s[3] == 0;
    let is_nat64_well_known = s[..6] == [0x0064, 0xff9b, 0, 0, 0, 0];
    let is_nat64_local = s[0] == 0x0064 && s[1] == 0xff9b && s[2] == 0x0001;
    let is_teredo = s[0] == 0x2001 && s[1] == 0x0000;
    let is_documentation = s[0] == 0x2001 && s[1] == 0x0db8;
    let is_6to4 = s[0] == 0x2002;
    let is_ula = (s[0] & 0xfe00) == 0xfc00;
    let is_link_local = (s[0] & 0xffc0) == 0xfe80;
    let is_site_local = (s[0] & 0xffc0) == 0xfec0;
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || is_ipv4_compatible
        || is_ipv4_translated
        || is_discard
        || is_nat64_well_known
        || is_nat64_local
        || is_teredo
        || is_documentation
        || is_6to4
        || is_ula
        || is_link_local
        || is_site_local
}

fn is_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
    }
}

fn is_loopback_host(host: &str) -> bool {
    let clean = host.trim_end_matches('.');
    clean.eq_ignore_ascii_case("localhost") || clean.parse::<IpAddr>().is_ok_and(is_loopback_ip)
}

pub(super) fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_ipv4(v4),
        IpAddr::V6(v6) => is_blocked_ipv6(v6),
    }
}

fn is_blocked_hostname(host: &str) -> bool {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
        || lower == "metadata.google.internal"
}

/// Parse the port of a URL authority: ASCII digits only (`u16::from_str` also takes a leading `+`),
/// and never port 0.
pub(super) fn parse_port(raw: &str) -> Option<u16> {
    if !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    raw.parse().ok().filter(|port| *port != 0)
}

pub(super) fn parse_endpoint_host_port(endpoint: &str) -> Result<(String, u16), (StatusCode, String)> {
    let (default_port, rest) = if let Some(r) = endpoint.strip_prefix("http://") {
        (80u16, r)
    } else if let Some(r) = endpoint.strip_prefix("https://") {
        (443u16, r)
    } else {
        return Err((
            StatusCode::BAD_REQUEST,
            "endpoint must start with http:// or https://".into(),
        ));
    };
    let invalid = |reason: &str| (StatusCode::BAD_REQUEST, reason.to_string());
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || authority.contains('\\') {
        return Err(invalid("endpoint authority is invalid"));
    }
    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let (host, after) = bracketed
            .split_once(']')
            .ok_or_else(|| invalid("unclosed IPv6 host"))?;
        let port = match after.strip_prefix(':') {
            Some(port) => parse_port(port).ok_or_else(|| invalid("invalid endpoint port"))?,
            None if after.is_empty() => default_port,
            None => return Err(invalid("invalid IPv6 endpoint")),
        };
        (host, port)
    } else if let Some((host, port)) = authority.rsplit_once(':') {
        if host.contains(':') {
            return Err(invalid("an IPv6 endpoint host must be in brackets"));
        }
        (host, parse_port(port).ok_or_else(|| invalid("invalid endpoint port"))?)
    } else {
        (authority, default_port)
    };
    if host.is_empty() {
        return Err(invalid("empty endpoint host"));
    }
    if host.contains(['[', ']']) {
        return Err(invalid("invalid bracket in endpoint host"));
    }
    Ok((host.to_string(), port))
}

pub(super) const MAX_IDENTIFIER_LEN: usize = 64;

pub(super) fn validate_identifier(raw: &str, field: &str) -> Result<String, (StatusCode, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_IDENTIFIER_LEN {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("{field} must be 1..=64 characters"),
        ));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("{field} contains invalid characters"),
        ));
    }
    Ok(trimmed.to_string())
}

/// Trim the id of an ask or a message. The replay guard and the reply route use it as a key, so each `kind` must name one.
pub(super) fn validate_correlation_id(raw: &str, kind: &str) -> Result<String, (StatusCode, String)> {
    let id = raw.trim();
    if id.is_empty() || id.len() > MAX_CORRELATION_ID_LEN || is_broken_id(id) {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("{kind} correlation_id must be a non-empty identifier (1-128 chars)"),
        ));
    }
    Ok(id.to_string())
}

pub(super) fn parse_peer_identity(
    peer: Option<&str>,
    name: Option<&str>,
    machine: Option<&str>,
) -> Result<(String, String, String), (StatusCode, String)> {
    if let Some(full) = peer {
        let mut parts = full.trim().splitn(2, '@');
        let n = parts.next().unwrap_or("");
        let m = parts.next().unwrap_or("");
        let valid_n = validate_identifier(n, "peer name")?;
        let valid_m = validate_identifier(m, "peer machine")?;
        return Ok((format!("{valid_n}@{valid_m}"), valid_n, valid_m));
    }
    let valid_n = validate_identifier(name.unwrap_or(""), "name")?;
    let valid_m = validate_identifier(machine.unwrap_or(""), "machine")?;
    Ok((format!("{valid_n}@{valid_m}"), valid_n, valid_m))
}

pub(super) const ENDPOINT_DNS_LOOKUP_TIMEOUT: std::time::Duration =
    std::time::Duration::from_secs(5);

/// Normalize and validate federation endpoint URL syntax without performing DNS lookups.
pub(super) fn normalize_endpoint_syntax(endpoint: &str) -> Result<String, (StatusCode, String)> {
    let trimmed = endpoint.trim().trim_end_matches('/');
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err((
            StatusCode::BAD_REQUEST,
            "endpoint must start with http:// or https://".into(),
        ));
    }
    if trimmed.len() > 256
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '?' | '#' | '\\'))
    {
        return Err((StatusCode::BAD_REQUEST, "endpoint URL is invalid".into()));
    }
    let _ = parse_endpoint_host_port(trimmed)?;
    Ok(trimmed.to_string())
}

/// Validate a caller-supplied `reply_endpoint` without triggering outbound DNS lookups or
/// host/IP oracle errors for unregistered endpoints when a registered peer match is required.
pub(super) async fn validate_reply_endpoint(
    state: &AppState,
    endpoint: &str,
    relay_machine: Option<&str>,
) -> Result<String, (StatusCode, String)> {
    let normalized = normalize_endpoint_syntax(endpoint)?;
    let allow_local = state.federation.allows_local_federation();
    if !allow_local || relay_machine.is_some() {
        let registered = {
            let inner = lock_inner(state)?;
            inner.peers.values().any(|p| {
                p.endpoint.as_deref() == Some(normalized.as_str())
                    && relay_machine.is_none_or(|m| p.machine == m)
            })
        };
        if !registered {
            return Err((
                StatusCode::FORBIDDEN,
                "reply_endpoint must match a registered peer endpoint".into(),
            ));
        }
    }
    validate_endpoint_with(&normalized, allow_local).await
}

pub(super) async fn validate_endpoint_with(
    endpoint: &str,
    allow_local: bool,
) -> Result<String, (StatusCode, String)> {
    validate_endpoint_with_timeout(endpoint, allow_local, ENDPOINT_DNS_LOOKUP_TIMEOUT).await
}

pub(super) async fn validate_endpoint_with_timeout(
    endpoint: &str,
    allow_local: bool,
    dns_timeout: std::time::Duration,
) -> Result<String, (StatusCode, String)> {
    let trimmed = normalize_endpoint_syntax(endpoint)?;
    let (host, port) = parse_endpoint_host_port(&trimmed)?;
    if trimmed.starts_with("http://") {
        if !allow_local {
            return Err((
                StatusCode::FORBIDDEN,
                "federation endpoints must use https://".into(),
            ));
        }
        if !is_loopback_host(&host) {
            return Err((
                StatusCode::FORBIDDEN,
                "cleartext http:// federation endpoints are only permitted on loopback targets"
                    .into(),
            ));
        }
    }
    if !allow_local {
        if is_blocked_hostname(&host) {
            return Err((
                StatusCode::FORBIDDEN,
                "local or private federation endpoints are blocked".into(),
            ));
        }
        if let Ok(ip) = host.parse::<IpAddr>() {
            if is_blocked_ip(ip) {
                return Err((
                    StatusCode::FORBIDDEN,
                    "loopback, link-local, and private IP endpoints are blocked".into(),
                ));
            }
        } else {
            let addrs: Vec<SocketAddr> =
                tokio::time::timeout(dns_timeout, tokio::net::lookup_host((host.as_str(), port)))
                    .await
                    .map_err(|_| {
                        (
                            StatusCode::FORBIDDEN,
                            "endpoint hostname DNS lookup timed out".into(),
                        )
                    })?
                    .map_err(|_| {
                        (
                            StatusCode::FORBIDDEN,
                            "endpoint hostname could not be resolved".into(),
                        )
                    })?
                    .collect();
            if addrs.is_empty() {
                return Err((
                    StatusCode::FORBIDDEN,
                    "endpoint hostname resolved to zero addresses".into(),
                ));
            }
            for addr in addrs {
                if is_blocked_ip(addr.ip()) {
                    return Err((
                        StatusCode::FORBIDDEN,
                        "endpoint resolves to a blocked loopback, link-local, or private IP".into(),
                    ));
                }
            }
        }
    }
    Ok(trimmed)
}

pub(super) async fn ensure_outbound_host_allowed_with(
    endpoint: &str,
    allow_local: bool,
) -> Result<Vec<SocketAddr>, (StatusCode, String)> {
    ensure_outbound_host_allowed_with_timeout(endpoint, allow_local, ENDPOINT_DNS_LOOKUP_TIMEOUT)
        .await
}

pub(super) async fn ensure_outbound_host_allowed_with_timeout(
    endpoint: &str,
    allow_local: bool,
    dns_timeout: std::time::Duration,
) -> Result<Vec<SocketAddr>, (StatusCode, String)> {
    let is_plain_http = endpoint.starts_with("http://");
    let (host, port) = parse_endpoint_host_port(endpoint)?;
    if is_plain_http {
        if !allow_local {
            return Err((
                StatusCode::FORBIDDEN,
                "federation endpoints must use https://".into(),
            ));
        }
        if !is_loopback_host(&host) {
            return Err((
                StatusCode::FORBIDDEN,
                "cleartext http:// federation endpoints are only permitted on loopback targets"
                    .into(),
            ));
        }
    }
    if !allow_local && is_blocked_hostname(&host) {
        return Err((
            StatusCode::FORBIDDEN,
            "local or private federation endpoints are blocked".into(),
        ));
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        if !allow_local && is_blocked_ip(ip) {
            return Err((
                StatusCode::FORBIDDEN,
                "loopback, link-local, and private IP endpoints are blocked".into(),
            ));
        }
        return Ok(vec![SocketAddr::new(ip, port)]);
    }
    let addrs: Vec<SocketAddr> =
        tokio::time::timeout(dns_timeout, tokio::net::lookup_host((host.as_str(), port)))
            .await
            .map_err(|_| {
                (
                    StatusCode::BAD_GATEWAY,
                    "remote federation host DNS lookup timed out".into(),
                )
            })?
            .map_err(|_| {
                (
                    StatusCode::BAD_GATEWAY,
                    "remote federation host DNS lookup failed".into(),
                )
            })?
            .collect();
    if addrs.is_empty() {
        return Err((
            StatusCode::BAD_GATEWAY,
            "remote federation host resolved to zero addresses".into(),
        ));
    }
    if is_plain_http && addrs.iter().any(|addr| !is_loopback_ip(addr.ip())) {
        return Err((
            StatusCode::FORBIDDEN,
            "cleartext http:// federation endpoints are only permitted on loopback targets".into(),
        ));
    }
    if !allow_local {
        for addr in &addrs {
            if is_blocked_ip(addr.ip()) {
                return Err((
                    StatusCode::FORBIDDEN,
                    "endpoint resolves to a blocked loopback, link-local, or private IP".into(),
                ));
            }
        }
    }
    Ok(addrs)
}

pub(super) fn validate_text_body(text: &str, field: &str) -> Result<(), (StatusCode, String)> {
    if text.trim().is_empty() {
        return Err((StatusCode::BAD_REQUEST, format!("{field} must not be empty")));
    }
    if text.len() > MAX_RELAY_BODY_BYTES {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            format!("{field} exceeds {MAX_RELAY_BODY_BYTES} bytes"),
        ));
    }
    Ok(())
}

/// Sanitize a peer's self-reported model identifier: strips control characters, trims whitespace,
/// and enforces a maximum length of [`MAX_MODEL_LEN`] characters.
pub fn sanitize_model(raw: &str) -> Option<String> {
    let stripped: String = raw.chars().filter(|c| !c.is_control()).collect();
    let trimmed = stripped.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bounded: String = trimmed.chars().take(MAX_MODEL_LEN).collect();
    let final_val = bounded.trim_end();
    if final_val.is_empty() {
        None
    } else {
        Some(final_val.to_string())
    }
}

/// Sanitize a peer's self-reported harness name into a lowercase slug (e.g. `pi`, `claude-code`,
/// `antigravity`, `codex`) of at most [`MAX_HARNESS_LEN`] ASCII characters.
pub fn sanitize_harness(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut slug = String::with_capacity(trimmed.len().min(MAX_HARNESS_LEN));
    let mut prev_sep = false;
    for ch in trimmed.chars() {
        if ch.is_control() {
            continue;
        }
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            slug.push(lower);
            prev_sep = false;
        } else if matches!(lower, '-' | '_') {
            if !slug.is_empty() && !prev_sep {
                slug.push(lower);
                prev_sep = true;
            }
        } else if !slug.is_empty() && !prev_sep {
            slug.push('-');
            prev_sep = true;
        }
        if slug.len() >= MAX_HARNESS_LEN {
            break;
        }
    }
    let clean = slug.trim_matches(|c| matches!(c, '-' | '_'));
    if clean.is_empty() || !clean.chars().any(|c| c.is_ascii_alphanumeric()) {
        None
    } else {
        Some(clean.to_string())
    }
}

/// Resolve a sanitized peer model from a JSON body field first, falling back to `X-Postbox-Model`.
pub fn extract_peer_model(headers: &HeaderMap, body_model: Option<&str>) -> Option<String> {
    body_model
        .and_then(sanitize_model)
        .or_else(|| {
            headers
                .get("x-postbox-model")
                .and_then(|v| v.to_str().ok())
                .and_then(sanitize_model)
        })
}

/// Resolve a sanitized peer harness slug from a JSON body field first, falling back to `X-Postbox-Harness`.
pub fn extract_peer_harness(headers: &HeaderMap, body_harness: Option<&str>) -> Option<String> {
    body_harness
        .and_then(sanitize_harness)
        .or_else(|| {
            headers
                .get("x-postbox-harness")
                .and_then(|v| v.to_str().ok())
                .and_then(sanitize_harness)
        })
}
