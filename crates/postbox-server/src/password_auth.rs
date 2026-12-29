//! Permanent salted password login, password rotation, and agent delivery acknowledgment API:
//! - `POST /api/auth/login` (public, brute-force rate limited)
//! - `GET /api/auth/password/status` (human-only)
//! - `POST /api/auth/password` (human-only)
//! - `POST /api/auth/password/remove` (human-only, passwordless LAN enabled)
//! - `POST /api/threads/{id}/delivery/ack` (agent or authenticated principal with `X-Postbox-Peer`)

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, MutexGuard};

use axum::extract::{ConnectInfo, Path as AxumPath, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use postbox_store::auth_settings::{
    env_admin_password, hash_password, validate_new_password, verify_password_against,
    PasswordRotateError, PasswordSource, PASSWORD_SESSION_LABEL,
};
use postbox_store::{DeliveryStage, DeliveryTarget, Store};
use serde::Deserialize;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::events::ResponseEventKind;
use crate::federation::{
    extract_raw_auth_token, extract_session_cookie, require_human, resolve_effective_principal_key,
    AuthContext, TokenScope, SESSION_COOKIE_NAME,
};
use crate::{map_store_err, now_secs, AppState, HubEvent};

pub const MAX_LOGIN_FAILURES: usize = 5;
pub const LOGIN_WINDOW_SECS: u64 = 60;
/// Bounded lifetime (30 days) for browser session cookies (`Max-Age`) and backing tokens (`expires_at`).
pub const SESSION_MAX_AGE_SECS: u64 = postbox_store::DEFAULT_SESSION_TTL_SECS;
const MAX_TRACKED_KEYS: usize = 1024;
const MAX_CONCURRENT_PBKDF2: usize = 4;
const TRUST_PROXY_CIDRS_ENV: &str = "POSTBOX_TRUST_PROXY_CIDRS";
const SECURE_COOKIES_ENV: &str = "POSTBOX_SECURE_COOKIES";

#[derive(Default)]
struct LimiterState {
    failures: HashMap<String, VecDeque<u64>>,
    in_flight: HashMap<String, usize>,
}

/// RAII reservation guard ensuring concurrent attempts count against the rate limit
/// before PBKDF2 runs and release cleanly even if a request is cancelled.
pub struct LoginAttemptGuard<'a> {
    limiter: &'a LoginRateLimiter,
    key: String,
    settled: bool,
}

impl<'a> LoginAttemptGuard<'a> {
    pub fn mark_failure(mut self, at: u64) {
        self.settled = true;
        self.limiter.finish_failure(&self.key, at);
    }

    pub fn mark_success(mut self) {
        self.settled = true;
        self.limiter.finish_success(&self.key);
    }
}

impl Drop for LoginAttemptGuard<'_> {
    fn drop(&mut self) {
        if !self.settled {
            self.limiter.release_in_flight(&self.key);
        }
    }
}

/// In-memory sliding-window brute-force limiter with pre-PBKDF2 slot reservation
/// and bounded concurrent PBKDF2 permits for `POST /api/auth/login`.
pub struct LoginRateLimiter {
    state: Mutex<LimiterState>,
    pbkdf2_permits: Arc<Semaphore>,
}

impl Default for LoginRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl LoginRateLimiter {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(LimiterState::default()),
            pbkdf2_permits: Arc::new(Semaphore::new(MAX_CONCURRENT_PBKDF2)),
        }
    }

    fn prune_queue(queue: &mut VecDeque<u64>, now: u64) {
        let cutoff = now.saturating_sub(LOGIN_WINDOW_SECS);
        while let Some(&front) = queue.front() {
            if front <= cutoff {
                queue.pop_front();
            } else {
                break;
            }
        }
    }

    fn evict_if_full(state: &mut LimiterState, key: &str, now: u64) {
        if !state.failures.contains_key(key) && state.failures.len() >= MAX_TRACKED_KEYS {
            state.failures.retain(|k, q| {
                Self::prune_queue(q, now);
                !q.is_empty() || state.in_flight.get(k).copied().unwrap_or(0) > 0
            });
            if state.failures.len() >= MAX_TRACKED_KEYS {
                // Prefer evicting a non-locked key over an actively locked-out key.
                let victim = state
                    .failures
                    .iter()
                    .filter(|(k, q)| {
                        let active = state.in_flight.get(*k).copied().unwrap_or(0);
                        q.len().saturating_add(active) < MAX_LOGIN_FAILURES
                    })
                    .min_by_key(|(_, q)| q.back().copied().unwrap_or(0))
                    .or_else(|| {
                        state
                            .failures
                            .iter()
                            .min_by_key(|(_, q)| q.back().copied().unwrap_or(0))
                    })
                    .map(|(k, _)| k.clone());
                if let Some(oldest_key) = victim {
                    state.failures.remove(&oldest_key);
                }
            }
        }
    }

    /// Atomically verify limit (`failures + in_flight < MAX_LOGIN_FAILURES`) and reserve an in-flight slot.
    pub fn reserve_attempt(&self, key: &str, now: u64) -> Result<LoginAttemptGuard<'_>, u64> {
        let mut st = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut fail_count = 0usize;
        let mut oldest = now;
        if let Some(queue) = st.failures.get_mut(key) {
            Self::prune_queue(queue, now);
            fail_count = queue.len();
            if let Some(&first) = queue.front() {
                oldest = first;
            }
            if queue.is_empty() {
                st.failures.remove(key);
            }
        }
        let active = st.in_flight.get(key).copied().unwrap_or(0);
        if fail_count.saturating_add(active) >= MAX_LOGIN_FAILURES {
            let retry_after = oldest
                .saturating_add(LOGIN_WINDOW_SECS)
                .saturating_sub(now)
                .max(1);
            return Err(retry_after);
        }
        *st.in_flight.entry(key.to_string()).or_insert(0) += 1;
        Ok(LoginAttemptGuard {
            limiter: self,
            key: key.to_string(),
            settled: false,
        })
    }

    /// Acquire a bounded permit before running CPU-intensive PBKDF2 hashing.
    pub async fn acquire_hash_permit(&self) -> Option<OwnedSemaphorePermit> {
        Arc::clone(&self.pbkdf2_permits).acquire_owned().await.ok()
    }

    /// Report how many concurrent PBKDF2 permits are currently available.
    pub fn available_hash_permits(&self) -> usize {
        self.pbkdf2_permits.available_permits()
    }

    fn release_in_flight(&self, key: &str) {
        let mut st = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(count) = st.in_flight.get_mut(key) {
            if *count <= 1 {
                st.in_flight.remove(key);
            } else {
                *count -= 1;
            }
        }
    }

    fn finish_failure(&self, key: &str, now: u64) {
        let mut st = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(count) = st.in_flight.get_mut(key) {
            if *count <= 1 {
                st.in_flight.remove(key);
            } else {
                *count -= 1;
            }
        }
        Self::evict_if_full(&mut st, key, now);
        let queue = st.failures.entry(key.to_string()).or_default();
        Self::prune_queue(queue, now);
        queue.push_back(now);
    }

    fn finish_success(&self, key: &str) {
        let mut st = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(count) = st.in_flight.get_mut(key) {
            if *count <= 1 {
                st.in_flight.remove(key);
            } else {
                *count -= 1;
            }
        }
        st.failures.remove(key);
    }

    /// Returns `Ok(())` when under limit, or `Err(retry_after_secs)` when blocked.
    pub fn check_limit(&self, key: &str, now: u64) -> Result<(), u64> {
        let mut st = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let active = st.in_flight.get(key).copied().unwrap_or(0);
        let Some(queue) = st.failures.get_mut(key) else {
            if active >= MAX_LOGIN_FAILURES {
                return Err(LOGIN_WINDOW_SECS);
            }
            return Ok(());
        };
        Self::prune_queue(queue, now);
        if queue.len().saturating_add(active) >= MAX_LOGIN_FAILURES {
            let oldest = queue.front().copied().unwrap_or(now);
            let retry_after = oldest
                .saturating_add(LOGIN_WINDOW_SECS)
                .saturating_sub(now)
                .max(1);
            return Err(retry_after);
        }
        if queue.is_empty() {
            st.failures.remove(key);
        }
        Ok(())
    }

    /// Record a failed login attempt for `key` at timestamp `now`.
    pub fn record_failure(&self, key: &str, now: u64) {
        let mut st = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Self::evict_if_full(&mut st, key, now);
        let queue = st.failures.entry(key.to_string()).or_default();
        Self::prune_queue(queue, now);
        queue.push_back(now);
    }

    /// Reset failed attempts for `key` after a successful login.
    pub fn clear_failures(&self, key: &str) {
        let mut st = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        st.failures.remove(key);
    }
}

pub(crate) fn normalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(ip),
        IpAddr::V4(_) => ip,
    }
}

fn ip_matches_cidr(ip: IpAddr, cidr: &str) -> bool {
    let trimmed = cidr.trim();
    if trimmed.is_empty() {
        return false;
    }
    let normalized = normalize_ip(ip);
    if let Some((net_str, prefix_str)) = trimmed.split_once('/') {
        let (Ok(raw_net), Ok(prefix)) = (net_str.trim().parse::<IpAddr>(), prefix_str.trim().parse::<u32>()) else {
            return false;
        };
        let net_ip = normalize_ip(raw_net);
        match (normalized, net_ip) {
            (IpAddr::V4(a), IpAddr::V4(b)) if prefix <= 32 => {
                let mask = if prefix == 0 { 0u32 } else { !0u32 << (32 - prefix) };
                (u32::from(a) & mask) == (u32::from(b) & mask)
            }
            (IpAddr::V6(a), IpAddr::V6(b)) if prefix <= 128 => {
                let mask = if prefix == 0 { 0u128 } else { !0u128 << (128 - prefix) };
                (u128::from(a) & mask) == (u128::from(b) & mask)
            }
            _ => false,
        }
    } else {
        trimmed
            .parse::<IpAddr>()
            .is_ok_and(|exact| normalize_ip(exact) == normalized)
    }
}

fn explicit_trust_proxy_cidrs() -> Option<String> {
    std::env::var(TRUST_PROXY_CIDRS_ENV).ok()
}

fn is_loopback_ip(ip: IpAddr) -> bool {
    match normalize_ip(ip) {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback(),
    }
}

fn is_trusted_proxy_peer(ip: IpAddr) -> bool {
    if let Some(cidrs) = explicit_trust_proxy_cidrs() {
        return cidrs.split(',').any(|entry| ip_matches_cidr(ip, entry));
    }
    is_loopback_ip(ip)
}

/// PB-B08 / M6: Fail closed when `peer_ip` is absent (`None => false`). When
/// `POSTBOX_TRUST_PROXY_CIDRS` is explicitly configured (even empty or non-loopback), trust ONLY
/// peers matching that allowlist; otherwise default to loopback for local reverse-proxy setups.
pub(crate) fn should_trust_proxy_headers(peer_ip: Option<IpAddr>) -> bool {
    match peer_ip {
        Some(ip) => is_trusted_proxy_peer(ip),
        None => false,
    }
}

/// PB-B08 / M6: Strict right-to-left `X-Forwarded-For` parser. Any malformed or empty trailing
/// entry fails closed (`None`) instead of skipping into earlier client-supplied values. When
/// `POSTBOX_TRUST_PROXY_CIDRS` is explicitly configured, intermediate trusted proxy hops are
/// stripped right-to-left until the first untrusted client IP.
fn forwarded_client_ip(headers: &HeaderMap) -> Option<IpAddr> {
    let explicit_cidrs = explicit_trust_proxy_cidrs();
    let mut last_valid: Option<IpAddr> = None;
    for value in headers.get_all("x-forwarded-for").iter().rev() {
        let raw = value.to_str().ok()?;
        for part in raw.rsplit(',') {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                return None;
            }
            let ip = normalize_ip(trimmed.parse::<IpAddr>().ok()?);
            let is_trusted_hop = explicit_cidrs
                .as_deref()
                .is_some_and(|cidrs| cidrs.split(',').any(|entry| ip_matches_cidr(ip, entry)));
            if !is_trusted_hop {
                return Some(ip);
            }
            last_valid = Some(ip);
        }
    }
    last_valid
}

pub(crate) fn client_rate_limit_key(headers: &HeaderMap, peer_ip: Option<IpAddr>) -> String {
    if should_trust_proxy_headers(peer_ip) {
        if headers.contains_key("x-forwarded-for") {
            if let Some(ip) = forwarded_client_ip(headers) {
                return ip.to_string();
            }
        } else if let Some(ip) = headers
            .get_all("x-real-ip")
            .iter()
            .next_back()
            .and_then(|hv| hv.to_str().ok())
            .and_then(|raw| raw.trim().parse::<IpAddr>().ok())
            .map(normalize_ip)
        {
            return ip.to_string();
        }
    }
    if let Some(ip) = peer_ip {
        return normalize_ip(ip).to_string();
    }
    "default".to_string()
}

fn extract_auth_header_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?.trim();
    let tok = raw
        .strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))
        .unwrap_or(raw)
        .trim();
    if tok.is_empty() {
        None
    } else {
        Some(tok.to_string())
    }
}

pub(crate) fn should_set_secure_cookie(
    state: &AppState,
    headers: &HeaderMap,
    peer_ip: Option<IpAddr>,
) -> bool {
    std::env::var(SECURE_COOKIES_ENV).ok().as_deref() == Some("1")
        || forwarded_https(state, headers, peer_ip)
}

/// True when a trusted proxy received this request over HTTPS.
pub(crate) fn forwarded_https(state: &AppState, headers: &HeaderMap, peer_ip: Option<IpAddr>) -> bool {
    (should_trust_proxy_headers(peer_ip) || peer_ip.is_some_and(|ip| state.lan_policy.trusts(ip)))
        && forwarded_proto_is_https(headers)
}

pub(crate) fn forwarded_proto_is_https(headers: &HeaderMap) -> bool {
    headers
        .get_all("x-forwarded-proto")
        .iter()
        .next_back()
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| raw.rsplit(',').next())
        .map(str::trim)
        .is_some_and(|proto| proto.eq_ignore_ascii_case("https"))
}

pub(crate) fn build_session_cookie(raw_token: &str, secure: bool) -> String {
    if secure {
        format!(
            "{SESSION_COOKIE_NAME}={raw_token}; Max-Age={SESSION_MAX_AGE_SECS}; HttpOnly; SameSite=Lax; Path=/; Secure"
        )
    } else {
        format!(
            "{SESSION_COOKIE_NAME}={raw_token}; Max-Age={SESSION_MAX_AGE_SECS}; HttpOnly; SameSite=Lax; Path=/"
        )
    }
}

fn build_clear_session_cookie(secure: bool) -> String {
    if secure {
        format!("{SESSION_COOKIE_NAME}=; Max-Age=0; HttpOnly; SameSite=Lax; Path=/; Secure")
    } else {
        format!("{SESSION_COOKIE_NAME}=; Max-Age=0; HttpOnly; SameSite=Lax; Path=/")
    }
}

#[derive(Deserialize)]
struct LoginBody {
    password: String,
    #[serde(default)]
    label: Option<String>,
}

#[derive(Deserialize)]
struct ChangePasswordBody {
    #[serde(default)]
    current_password: Option<String>,
    new_password: String,
}

#[derive(Deserialize)]
struct RemovePasswordBody {
    #[serde(default)]
    current_password: Option<String>,
}

/// Closed password update mode for `POST /api/auth/password`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PasswordChangeMode {
    /// Neither a stored PBKDF2 hash nor `POSTBOX_ADMIN_PASSWORD`.
    InitialSetup,
    /// A configured password: the caller must know it.
    Rotate,
}

impl From<PasswordSource> for PasswordChangeMode {
    fn from(source: PasswordSource) -> Self {
        match source {
            PasswordSource::None => Self::InitialSetup,
            PasswordSource::Stored | PasswordSource::Env => Self::Rotate,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum AckStage {
    Delivered,
    PickedUp,
}

#[derive(Deserialize)]
struct DeliveryAckBody {
    stage: AckStage,
    #[serde(default)]
    artifact_id: Option<String>,
    #[serde(default)]
    server_rev: Option<u64>,
}

pub(crate) fn json_err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": msg.into() }))).into_response()
}

/// `POST /api/auth/login` (public): verify admin password with rate limiting and issue a human bearer token.
async fn login(
    State(state): State<Arc<AppState>>,
    extensions: axum::http::Extensions,
    headers: HeaderMap,
    Json(body): Json<LoginBody>,
) -> Response {
    if headers.contains_key(header::AUTHORIZATION) {
        return json_err(
            StatusCode::FORBIDDEN,
            "authenticated sessions cannot call password login",
        );
    }
    if let Ok(AuthContext::Scoped { scope, .. }) =
        state.federation.resolve_auth(&state.store, &headers)
        && scope != TokenScope::Human
    {
        return json_err(
            StatusCode::FORBIDDEN,
            "authenticated agent sessions cannot call password login",
        );
    }

    let now = now_secs();
    let peer_ip = extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(addr)| addr.ip());
    let client_key = client_rate_limit_key(&headers, peer_ip);

    let attempt = match state.password_limiter.reserve_attempt(&client_key, now) {
        Ok(guard) => guard,
        Err(retry_after) => {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                [(header::RETRY_AFTER, retry_after.to_string())],
                Json(serde_json::json!({
                    "error": "too many failed login attempts",
                    "retry_after": retry_after,
                })),
            )
                .into_response();
        }
    };

    let label = body
        .label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(PASSWORD_SESSION_LABEL)
        .to_string();
    if label.len() > 128 {
        return json_err(StatusCode::BAD_REQUEST, "label must be 1..=128 chars");
    }

    let stored_row = {
        let Ok(store) = state.store.lock() else {
            return json_err(StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned");
        };
        match store.get_admin_password_hash() {
            Ok(row) => row,
            Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    };

    // PB-BV02: No built-in password exists in any mode. Fail closed until
    // `POSTBOX_ADMIN_PASSWORD` or a stored password hash is configured.
    if stored_row.is_none() && env_admin_password().is_none() {
        return json_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "admin password is not configured; set POSTBOX_ADMIN_PASSWORD or configure a password",
        );
    }

    let Some(_permit) = state.password_limiter.acquire_hash_permit().await else {
        return json_err(StatusCode::SERVICE_UNAVAILABLE, "auth verifier busy");
    };

    let candidate = body.password;
    let verified_hash = stored_row.as_ref().map(|(h, _)| h.clone());
    let verified = tokio::task::spawn_blocking(move || {
        verify_password_against(verified_hash.as_deref(), &candidate)
    })
    .await
    .unwrap_or(false);

    if !verified {
        attempt.mark_failure(now_secs());
        return json_err(StatusCode::UNAUTHORIZED, "invalid password");
    }

    enum LoginIssueError {
        StalePassword,
        Store(postbox_store::StoreError),
    }

    let issued: Result<(String, u64), LoginIssueError> = {
        let Ok(mut store) = state.store.lock() else {
            return json_err(StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned");
        };
        // PB-FV02: Re-verify under the store lock that `admin_password_hash` did not change while
        // PBKDF2 ran off-thread.
        let current_row = match store.get_admin_password_hash() {
            Ok(row) => row,
            Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        if current_row != stored_row {
            Err(LoginIssueError::StalePassword)
        } else {
            let issued_at = now_secs();
            let expires_at = issued_at.saturating_add(SESSION_MAX_AGE_SECS);
            store
                .issue_scoped_token_with_expiry(
                    "human",
                    "owner",
                    &label,
                    issued_at,
                    Some(expires_at),
                )
                .map(|(_, raw)| (raw, expires_at))
                .map_err(LoginIssueError::Store)
        }
    };

    let secure_cookie = should_set_secure_cookie(&state, &headers, peer_ip);
    match issued {
        Ok((raw_token, expires_at)) => {
            attempt.mark_success();
            let cookie_val = build_session_cookie(&raw_token, secure_cookie);
            let mut resp = (
                StatusCode::OK,
                Json(serde_json::json!({
                    "token": raw_token,
                    "scope": "human",
                    "principal_id": "owner",
                    "via": "human",
                    "expires_at": expires_at,
                    "is_default_password": false,
                })),
            )
                .into_response();
            if let Ok(hv) = HeaderValue::from_str(&cookie_val) {
                resp.headers_mut().insert(header::SET_COOKIE, hv);
            }
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            resp
        }
        Err(LoginIssueError::StalePassword) => {
            json_err(StatusCode::UNAUTHORIZED, "password changed during login")
        }
        Err(LoginIssueError::Store(e)) => {
            json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
        }
    }
}

/// `POST /api/auth/logout` (authenticated): revoke the caller's bearer/cookie token and clear `postbox_session`.
async fn logout(
    State(state): State<Arc<AppState>>,
    extensions: axum::http::Extensions,
    headers: HeaderMap,
) -> Response {
    let auth = match state.federation.resolve_auth(&state.store, &headers) {
        Ok(ctx) => ctx,
        Err(s) => return json_err(s, "unauthorized"),
    };
    if matches!(auth, AuthContext::Public) {
        return json_err(StatusCode::UNAUTHORIZED, "authentication required");
    }

    let now = now_secs();
    let auth_tok = extract_auth_header_token(&headers);
    let cookie_tok = extract_session_cookie(&headers);
    {
        let Ok(mut store) = state.store.lock() else {
            return json_err(StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned");
        };
        if let Some(ref tok) = auth_tok
            && let Err(e) = store.revoke_token_by_secret(tok, now)
        {
            return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
        }
        if let Some(ref tok) = cookie_tok
            && cookie_tok.as_deref() != auth_tok.as_deref()
            && let Err(e) = store.revoke_token_by_secret(tok, now)
        {
            return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
        }
    }

    let peer_ip = extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(addr)| addr.ip());
    let clear_cookie = build_clear_session_cookie(should_set_secure_cookie(&state, &headers, peer_ip));
    let mut resp = (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response();
    if let Ok(hv) = HeaderValue::from_str(&clear_cookie) {
        resp.headers_mut().insert(header::SET_COOKIE, hv);
    }
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

/// `GET /api/auth/password/status` (human-only): report the source of the admin password, and what
/// the owner can do with it. `is_default_password` stays for older clients.
async fn password_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let _caller = require_human(&state, &headers)?;
    let status = lock_store(&state)?.admin_password_status().map_err(map_store_err)?;
    let configured = status.source != PasswordSource::None;
    let can_remove = status.source == PasswordSource::Stored && check_removal_policy(&state).is_ok();
    Ok(Json(serde_json::json!({
        "configured": configured,
        "is_default_password": false,
        "password_source": status.source,
        "passwordless_lan": state.passwordless_lan && !configured,
        "can_remove_password": can_remove,
        "updated_at": status.updated_at,
    })))
}

type ApiError = (StatusCode, String);

fn lock_store(state: &AppState) -> Result<MutexGuard<'_, Store>, ApiError> {
    state
        .store
        .lock()
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))
}

async fn acquire_hash_permit(state: &AppState) -> Result<OwnedSemaphorePermit, ApiError> {
    state.password_limiter.acquire_hash_permit().await.ok_or_else(|| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "password verifier unavailable".into(),
        )
    })
}

/// Verify the current password off-thread. The permit bounds this and the caller's next PBKDF2 run.
async fn verify_current_password(
    state: &AppState,
    stored_row: Option<&(String, u64)>,
    current_password: Option<String>,
) -> Result<OwnedSemaphorePermit, ApiError> {
    let current = current_password
        .filter(|s| !s.is_empty())
        .ok_or_else(|| (StatusCode::UNAUTHORIZED, "current password is required".into()))?;
    let permit = acquire_hash_permit(state).await?;
    let stored_hash = stored_row.map(|(hash, _)| hash.clone());
    let current_ok =
        tokio::task::spawn_blocking(move || verify_password_against(stored_hash.as_deref(), &current))
            .await
            .map_err(|_| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "password verification failed".into(),
                )
            })?;
    if !current_ok {
        return Err((
            StatusCode::UNAUTHORIZED,
            "current password is incorrect".into(),
        ));
    }
    Ok(permit)
}

fn map_rotate_err(err: PasswordRotateError) -> ApiError {
    match err {
        PasswordRotateError::CallerRevoked => {
            (StatusCode::UNAUTHORIZED, "caller session was revoked".into())
        }
        PasswordRotateError::HashMismatch => (
            StatusCode::CONFLICT,
            "password was changed concurrently; retry".into(),
        ),
        PasswordRotateError::Store(e) => map_store_err(e),
    }
}

/// `POST /api/auth/password` (human-only): set the first admin password or rotate an existing one,
/// persist a new salted PBKDF2 hash, and revoke all other active human sessions.
async fn change_password(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<ChangePasswordBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = require_human(&state, &headers)?;
    let caller_token = extract_raw_auth_token(&headers)
        .ok_or_else(|| (StatusCode::UNAUTHORIZED, "bearer token required".into()))?;
    let stored_row = lock_store(&state)?
        .get_admin_password_hash()
        .map_err(map_store_err)?;
    let source = PasswordSource::resolve(stored_row.is_some(), env_admin_password().is_some());

    let _permit = match PasswordChangeMode::from(source) {
        PasswordChangeMode::InitialSetup => {
            // Reject non-empty current_password so callers cannot confuse initial setup with rotation.
            if body.current_password.as_deref().is_some_and(|s| !s.is_empty()) {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "no admin password is configured yet; omit current_password for initial setup"
                        .into(),
                ));
            }
            validate_new_password(&body.new_password).map_err(map_store_err)?;
            acquire_hash_permit(&state).await?
        }
        PasswordChangeMode::Rotate => {
            let permit =
                verify_current_password(&state, stored_row.as_ref(), body.current_password).await?;
            validate_new_password(&body.new_password).map_err(map_store_err)?;
            permit
        }
    };

    let new_pw = body.new_password;
    let encoded_hash = tokio::task::spawn_blocking(move || hash_password(&new_pw))
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "password hashing task failed".into(),
            )
        })?
        .map_err(map_store_err)?;

    // PB-FV03: Re-verify caller human token non-revocation and expected admin_password_hash CAS
    // atomically inside one IMMEDIATE SQLite transaction before updating hash and revoking peers.
    let expected_ref = stored_row.as_ref().map(|(h, ts)| (h.as_str(), *ts));
    let (updated_at, revoked_sessions) = lock_store(&state)?
        .rotate_password_hash_atomic(
            &caller_token,
            &caller,
            expected_ref,
            &encoded_hash,
            now_secs(),
        )
        .map_err(map_rotate_err)?;

    Ok(Json(serde_json::json!({
        "ok": true,
        "configured": true,
        "is_default_password": false,
        "updated_at": updated_at,
        "revoked_sessions": revoked_sessions,
    })))
}

/// A stored password may be removed only if the server can return to passwordless LAN access.
fn check_removal_policy(state: &AppState) -> Result<(), ApiError> {
    if !state.passwordless_lan {
        return Err((
            StatusCode::FORBIDDEN,
            "Enable passwordless LAN access before you remove the password.".into(),
        ));
    }
    if env_admin_password().is_some() {
        return Err((
            StatusCode::CONFLICT,
            "the password is set by POSTBOX_ADMIN_PASSWORD".into(),
        ));
    }
    Ok(())
}

/// `POST /api/auth/password/remove` (human-only): delete the stored password hash.
async fn remove_password(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<RemovePasswordBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = require_human(&state, &headers)?;
    let caller_token = extract_raw_auth_token(&headers)
        .ok_or_else(|| (StatusCode::UNAUTHORIZED, "bearer token required".into()))?;
    check_removal_policy(&state)?;
    let stored_row = lock_store(&state)?
        .get_admin_password_hash()
        .map_err(map_store_err)?
        .ok_or_else(|| (StatusCode::CONFLICT, "no password is set".into()))?;
    let _permit = verify_current_password(&state, Some(&stored_row), body.current_password).await?;

    // PB-FV03: The caller and the verified hash are checked again in the transaction that deletes it.
    let (hash, updated_at) = &stored_row;
    lock_store(&state)?
        .clear_password_hash_atomic(&caller_token, &caller, (hash, *updated_at))
        .map_err(map_rotate_err)?;

    Ok(Json(serde_json::json!({
        "ok": true,
        "configured": false,
        "passwordless_lan": state.passwordless_lan,
    })))
}

/// `POST /api/threads/{id}/delivery/ack`: monotonically advance form delivery state (`delivered` or `picked_up`).
async fn ack_delivery(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(thread_id): AxumPath<String>,
    Json(body): Json<DeliveryAckBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let auth = state
        .federation
        .resolve_auth(&state.store, &headers)
        .map_err(|s| (s, "unauthorized".into()))?;

    let peer_header = headers
        .get("x-postbox-peer")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let (owner_pid, effective_pid) = match auth {
        AuthContext::Public => {
            return Err((StatusCode::UNAUTHORIZED, "bearer token required".into()));
        }
        AuthContext::Scoped {
            scope: TokenScope::Agent,
            principal_id,
            ..
        } => {
            let eff = resolve_effective_principal_key(&principal_id, peer_header.as_deref());
            (principal_id, eff)
        }
        AuthContext::Scoped {
            scope: TokenScope::Human,
            principal_id,
            ..
        } => {
            if peer_header.is_none() {
                return Err((
                    StatusCode::FORBIDDEN,
                    "agent principal or X-Postbox-Peer header required".into(),
                ));
            }
            let eff = resolve_effective_principal_key(&principal_id, peer_header.as_deref());
            (principal_id, eff)
        }
        AuthContext::Scoped { .. } => {
            return Err((
                StatusCode::FORBIDDEN,
                "insufficient token scope for delivery ack".into(),
            ));
        }
    };

    let target = match (body.artifact_id.as_deref().map(str::trim), body.server_rev) {
        (None, None) => DeliveryTarget::Current,
        (None | Some(""), _) => {
            return Err((StatusCode::BAD_REQUEST, "a non-empty artifact_id is required".into()));
        }
        (Some(id), None) => DeliveryTarget::Artifact(id.to_owned()),
        (Some(id), Some(server_rev)) => DeliveryTarget::Answer {
            artifact_id: id.to_owned(),
            server_rev,
        },
    };
    let target_stage = match body.stage {
        AckStage::Delivered => DeliveryStage::Delivered,
        AckStage::PickedUp => DeliveryStage::PickedUp,
    };
    let at = now_secs();
    let preferred_name = crate::extract_preferred_name(&headers, None);

    let (delivery, changed, resolved_handle) = {
        let mut store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        let handle = store
            .upsert_agent_handle(&effective_pid, preferred_name.as_deref(), at)
            .map_err(map_store_err)?;
        let (delivery, changed) = store
            .ack_delivery(
                &thread_id,
                target_stage,
                target,
                &effective_pid,
                &handle,
                at,
            )
            .map_err(map_store_err)?;
        let _ = store.record_principal_activity(&effective_pid, at);
        (delivery, changed, handle)
    };
    state.sync_registered_peer_handle(peer_header.as_deref(), &owner_pid, &resolved_handle, at);

    if changed {
        state.event_journal.publish(
            ResponseEventKind::DeliveryUpdated {
                thread_id: thread_id.clone(),
                artifact_id: delivery.artifact_id.clone(),
                delivery: delivery.clone(),
            },
            at,
        );
        let _ = state.events.send(HubEvent {
            kind: "thread_updated".into(),
            thread_id: Some(thread_id.clone()),
            phase: None,
            actor_handle: None,
            deliveries: Vec::new(),
            at,
        });
    }
    state.broadcast_peer_activity_for(Some(thread_id), Some(resolved_handle), at);

    Ok(Json(serde_json::json!({
        "ok": true,
        "delivery": delivery,
    })))
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/auth/login", post(login))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/password/status", get(password_status))
        .route("/api/auth/password", post(change_password))
        .route("/api/auth/password/remove", post(remove_password))
        .route("/api/threads/{id}/delivery/ack", post(ack_delivery))
}

#[cfg(test)]
mod tests {
    use super::{PasswordChangeMode, PasswordSource};

    #[test]
    fn only_an_unconfigured_server_accepts_a_first_password() {
        for (has_stored_hash, has_env_password, expected) in [
            (false, false, PasswordChangeMode::InitialSetup),
            (false, true, PasswordChangeMode::Rotate),
            (true, false, PasswordChangeMode::Rotate),
            (true, true, PasswordChangeMode::Rotate),
        ] {
            let source = PasswordSource::resolve(has_stored_hash, has_env_password);
            assert_eq!(PasswordChangeMode::from(source), expected, "{source:?}");
        }
    }
}
