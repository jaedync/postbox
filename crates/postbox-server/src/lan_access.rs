//! Passwordless access for browsers on the LAN, while no admin password is configured.
//!
//! `--mode local` has it on by default and `--mode hub` only with `--passwordless-lan`. A LAN browser
//! gets a real human session cookie from `POST /api/auth/lan-session`, so every other route keeps its
//! normal checks. Any process on the LAN can ask for that session: a password is the way to close it.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, PoisonError};

use axum::extract::{ConnectInfo, State};
use axum::http::{header, Extensions, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use postbox_store::auth_settings::env_admin_password;
use postbox_store::Store;

use crate::federation::{extract_session_cookie, verify_cookie_csrf, AuthContext, TokenScope};
use crate::password_auth::{build_session_cookie, json_err, normalize_ip, should_set_secure_cookie};
use crate::{now_secs, AppState};

pub(crate) const LAN_SESSION_PATH: &str = "/api/auth/lan-session";
const OWNER_PRINCIPAL: &str = "owner";

/// Headers that a reverse proxy adds, next to every `X-Forwarded-*` header.
const PROXY_HEADERS: [&str; 10] = [
    "forwarded",
    "via",
    "x-real-ip",
    "x-client-ip",
    "x-original-forwarded-for",
    "cf-connecting-ip",
    "cf-ray",
    "true-client-ip",
    "fastly-client-ip",
    "fly-client-ip",
];

/// Name endings that public DNS does not hand out to a stranger for an address of the reader's LAN.
const LAN_HOST_SUFFIXES: [&str; 8] = [
    ".localhost",
    ".local",
    ".lan",
    ".home",
    ".internal",
    ".home.arpa",
    ".localdomain",
    ".ts.net",
];

pub(crate) fn peer_ip(extensions: &Extensions) -> Option<IpAddr> {
    extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(addr)| addr.ip())
}

fn is_lan_v4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    let is_carrier_grade_nat = a == 100 && (64..128).contains(&b);
    ip.is_loopback() || ip.is_private() || ip.is_link_local() || is_carrier_grade_nat
}

fn is_lan_v6(ip: Ipv6Addr) -> bool {
    let first = ip.segments()[0];
    let is_unique_local = first & 0xfe00 == 0xfc00;
    let is_link_local = first & 0xffc0 == 0xfe80;
    ip.is_loopback() || is_unique_local || is_link_local
}

fn is_lan_ip(ip: IpAddr) -> bool {
    match normalize_ip(ip) {
        IpAddr::V4(ip) => is_lan_v4(ip),
        IpAddr::V6(ip) => is_lan_v6(ip),
    }
}

/// True only for a peer that connects from loopback or a private network without a proxy between.
/// Fails closed without a peer address, for example on a request that did not arrive over TCP.
pub fn is_direct_lan_peer(peer_ip: Option<IpAddr>, headers: &HeaderMap) -> bool {
    let proxied = headers
        .keys()
        .any(|name| name.as_str().starts_with("x-forwarded") || PROXY_HEADERS.contains(&name.as_str()));
    if proxied {
        return false;
    }
    peer_ip.is_some_and(is_lan_ip)
}

/// True when `Host` is an address or a name of the LAN. This stops DNS rebinding: a public name
/// that its owner points at a LAN address makes `Origin` and `Host` agree, so the same-origin check
/// alone would let any internet page ask for a session. A public address means that a router or a
/// container network can hide where the request came from.
pub fn is_lan_host(headers: &HeaderMap) -> bool {
    let mut hosts = headers.get_all(header::HOST).iter();
    let (Some(host), None) = (hosts.next(), hosts.next()) else {
        return false;
    };
    let Some(authority) = host
        .to_str()
        .ok()
        .and_then(|raw| raw.trim().parse::<axum::http::uri::Authority>().ok())
    else {
        return false;
    };
    let name = authority.host().to_ascii_lowercase();
    let name = name.strip_suffix('.').unwrap_or(&name);
    if name.is_empty() {
        return false;
    }
    let address = name.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = address.parse::<IpAddr>() {
        return is_lan_ip(ip);
    }
    !name.contains('.') || LAN_HOST_SUFFIXES.iter().any(|suffix| name.ends_with(suffix))
}

/// True while passwordless LAN access is on and no password is configured. Tokens and sessions do
/// not matter here. A store error counts as configured.
pub fn is_passwordless_lan_active(state: &AppState) -> bool {
    state.passwordless_lan
        && env_admin_password().is_none()
        && state
            .store
            .lock()
            .is_ok_and(|store| matches!(store.get_admin_password_hash(), Ok(None)))
}

/// Nobody signed in for a LAN session. A hub that starts without passwordless LAN access, or with a
/// password from the environment or the CLI, must not keep the sessions of an earlier run.
pub(crate) fn end_lan_sessions_unless_open(store: &mut Store, passwordless_lan: bool, now: u64) {
    let open = passwordless_lan
        && env_admin_password().is_none()
        && matches!(store.get_admin_password_hash(), Ok(None));
    if open {
        return;
    }
    match store.revoke_lan_sessions(now) {
        Ok(0) => {}
        Ok(ended) => tracing::info!(ended, "ended LAN sessions because LAN access needs a password"),
        Err(error) => tracing::error!(%error, "failed to end LAN sessions at startup"),
    }
}

impl AppState {
    /// `postbox password set --local-db` writes the database from another process, so no revocation
    /// reaches this server. A stored hash that changed therefore empties the token cache, and the next
    /// request of each session reads the database again. An event ticket expires on its own.
    pub(crate) async fn follow_stored_password(&self) {
        let read = self
            .run_read(str::to_string, |store| {
                store.get_admin_password_hash().map_err(|error| error.to_string())
            })
            .await;
        let stored = match read {
            Ok(stored) => stored,
            Err(error) => {
                tracing::error!(%error, "cannot check the stored password for a change");
                return;
            }
        };
        let mut followed = self.followed_password.lock().unwrap_or_else(PoisonError::into_inner);
        if *followed != stored {
            *followed = stored;
            self.federation.token_cache().invalidate_all();
        }
    }
}

/// The complete rule for a browser that needs no sign-in.
pub(crate) fn is_passwordless_lan_request(
    state: &AppState,
    headers: &HeaderMap,
    peer_ip: Option<IpAddr>,
) -> bool {
    is_direct_lan_peer(peer_ip, headers) && is_lan_host(headers) && is_passwordless_lan_active(state)
}

fn lan_session_response(new_session: Option<(String, bool)>) -> Response {
    let mut resp = Json(serde_json::json!({
        "ok": true,
        "passwordless": true,
        "configured": false,
    }))
    .into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Some((raw_token, secure)) = new_session {
        match HeaderValue::from_str(&build_session_cookie(&raw_token, secure)) {
            Ok(cookie) => {
                resp.headers_mut().insert(header::SET_COOKIE, cookie);
            }
            Err(_) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "invalid session cookie"),
        }
    }
    resp
}

/// `POST /api/auth/lan-session` (public): give a same-origin browser on the LAN a human session
/// cookie while no password is configured. A browser that has a valid session keeps it.
async fn lan_session(
    State(state): State<Arc<AppState>>,
    extensions: Extensions,
    headers: HeaderMap,
) -> Response {
    if headers.contains_key(header::AUTHORIZATION) {
        return json_err(StatusCode::FORBIDDEN, "token sessions cannot open a LAN session");
    }
    let has_session = match state.federation.resolve_auth(&state.store, &headers) {
        Ok(AuthContext::Scoped { scope: TokenScope::Human, .. }) => true,
        Ok(AuthContext::Scoped { .. }) => {
            return json_err(StatusCode::FORBIDDEN, "agent sessions cannot open a LAN session");
        }
        // A cookie of an ended session does not stop a new one.
        Ok(AuthContext::Public) | Err(_) => false,
    };
    if let Err((status, message)) = verify_cookie_csrf(&headers) {
        return json_err(status, message);
    }
    let peer_ip = peer_ip(&extensions);
    if !is_direct_lan_peer(peer_ip, &headers) || !is_lan_host(&headers) {
        return json_err(StatusCode::FORBIDDEN, "LAN sessions need a direct connection on the LAN");
    }

    let closed = || json_err(StatusCode::FORBIDDEN, "sign in with the password");
    let Ok(mut store) = state.store.lock() else {
        return json_err(StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned");
    };
    // Under the store lock no password can appear between this check and the new session.
    match store.get_admin_password_hash() {
        Ok(None) if state.passwordless_lan && env_admin_password().is_none() => {}
        Ok(_) => return closed(),
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
    let still_valid = has_session
        && extract_session_cookie(&headers)
            .is_some_and(|raw| store.authenticate_scoped(&raw).is_ok_and(|tok| tok.scope == "human"));
    if still_valid {
        return lan_session_response(None);
    }
    match store.issue_lan_session(OWNER_PRINCIPAL, now_secs()) {
        Ok(Some(raw)) => {
            lan_session_response(Some((raw, should_set_secure_cookie(&headers, peer_ip))))
        }
        Ok(None) => closed(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new().route(LAN_SESSION_PATH, post(lan_session))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        pairs
            .iter()
            .map(|(name, value)| (name.parse().unwrap(), HeaderValue::from_static(value)))
            .collect()
    }

    fn direct(ip: &str) -> bool {
        is_direct_lan_peer(Some(ip.parse().unwrap()), &HeaderMap::new())
    }

    #[test]
    fn direct_lan_peer_accepts_only_private_networks() {
        for ip in [
            "127.0.0.1", "127.255.255.254", "::1", "10.0.0.0", "10.255.255.255", "172.16.0.1",
            "172.31.255.255", "192.168.0.1", "192.168.255.255", "100.64.0.0", "100.127.255.255",
            "169.254.1.1", "fe80::1", "febf::1", "fc00::1", "fdff::1", "::ffff:127.0.0.1",
            "::ffff:192.168.1.2", "::ffff:100.100.1.1",
        ] {
            assert!(direct(ip), "{ip} is on the LAN");
        }
        for ip in [
            "0.0.0.0", "::", "8.8.8.8", "9.255.255.255", "11.0.0.0", "172.15.255.255", "172.32.0.0",
            "192.167.255.255", "192.169.0.0", "100.63.255.255", "100.128.0.0", "169.253.0.1",
            "224.0.0.1", "239.1.1.1", "255.255.255.255", "ff02::1", "2001:db8::1", "fec0::1",
            "fe00::1", "::ffff:8.8.8.8", "::ffff:0.0.0.0", "::192.168.1.2", "64:ff9b::c0a8:102",
        ] {
            assert!(!direct(ip), "{ip} is not on the LAN");
        }
        assert!(!is_direct_lan_peer(None, &HeaderMap::new()));
    }

    #[test]
    fn direct_lan_peer_rejects_every_proxy_header() {
        let loopback = Some(IpAddr::from([127, 0, 0, 1]));
        assert!(is_direct_lan_peer(loopback, &headers(&[("origin", "http://127.0.0.1")])));
        for name in PROXY_HEADERS.into_iter().chain(["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto"]) {
            for value in ["", "192.168.1.2"] {
                assert!(!is_direct_lan_peer(loopback, &headers(&[(name, value)])), "{name}: {value:?}");
            }
        }
    }

    #[test]
    fn lan_host_accepts_addresses_and_lan_names_only() {
        for host in [
            "127.0.0.1:7740", "192.168.1.2", "[::1]:7740", "[fd00::1]", "localhost", "LOCALHOST:80",
            "app.localhost", "nas", "nas:7740", "nas.local", "NAS.Local.:7740", "nas.lan",
            "nas.home.arpa", "nas.tail1.ts.net", "[::ffff:192.168.1.2]:7740", "100.100.1.1:7740",
        ] {
            assert!(is_lan_host(&headers(&[("host", host)])), "{host}");
        }
        for host in [
            "", ".", "evil.example", "evil.example:7740", "192.168.1.2.evil.example", "local.evil.example",
            "evillocal.example", "ts.net.example", "nas.local@evil.example", "a b", "evil.example/.local",
            "8.8.8.8", "8.8.8.8:7740", "[2001:db8::1]:7740", "0.0.0.0:7740",
        ] {
            assert!(!is_lan_host(&headers(&[("host", host)])), "{host:?}");
        }
        assert!(!is_lan_host(&HeaderMap::new()));
        assert!(!is_lan_host(&headers(&[("host", "nas.local"), ("host", "evil.example")])));
    }
}
