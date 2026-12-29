use std::collections::VecDeque;
use std::convert::Infallible;
use std::sync::Arc;

use axum::extract::{FromRequestParts, Path as AxumPath, Request, State};
use axum::http::request::Parts;
use axum::http::{header, Extensions, HeaderMap, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;

/// Optional [`AuthContext`] injected into request extensions by [`auth_scope_middleware`].
/// Extracts `CachedAuth(None)` cleanly when a route is invoked directly in unit tests without middleware.
#[derive(Debug, Clone)]
pub struct CachedAuth(pub Option<AuthContext>);

impl<S: Send + Sync> FromRequestParts<S> for CachedAuth {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        Ok(Self(parts.extensions.get::<AuthContext>().cloned()))
    }
}
use postbox_store::StoreError;
use serde::Deserialize;

use crate::{now_secs, AppState};

use super::crypto::{generate_device_code, generate_user_code};
use super::state::FederationInner;
use super::types::{
    transition_device_auth, AuthContext, DeviceAuthCommand, DeviceAuthError, DeviceAuthRecord,
    DeviceAuthState, TokenMetadata, TokenScope,
};
use super::validation::{lock_inner, require_human};

const DEFAULT_DEVICE_TTL_SECS: u64 = 300;
const MAX_DEVICE_TTL_SECS: u64 = 900;
pub(super) const MAX_PENDING_DEVICE_SESSIONS: usize = 1024;
pub(super) const MAX_ACTIVE_DEVICE_SESSIONS_PER_IP: usize = 16;
pub(super) const DEVICE_START_WINDOW_SECS: u64 = 60;
pub(super) const MAX_DEVICE_STARTS_PER_IP_WINDOW: usize = 16;
pub(super) const MAX_TRACKED_DEVICE_START_KEYS: usize = 1024;

fn is_public_artifact_get(path: &str) -> bool {
    if path == "/api/artifacts" {
        return true;
    }
    let Some(rest) = path.strip_prefix("/api/artifacts/") else {
        return false;
    };
    let segments: Vec<&str> = rest.split('/').collect();
    match segments.as_slice() {
        [id] if !id.is_empty() => true,
        [id, sub]
            if !id.is_empty()
                && matches!(
                    *sub,
                    "revisions" | "export" | "card" | "comments" | "answers"
                ) =>
        {
            true
        }
        _ => false,
    }
}

/// Routes that start a session, so they accept a request without a valid one.
fn is_public_auth_route(method: &Method, path: &str) -> bool {
    *method == Method::POST
        && matches!(
            path,
            "/api/auth/login"
                | crate::lan_access::LAN_SESSION_PATH
                | "/api/auth/device/start"
                | "/api/auth/device/poll"
        )
}

fn is_public_api_route(method: &Method, path: &str) -> bool {
    if is_public_auth_route(method, path) {
        return true;
    }
    if matches!(*method, Method::GET | Method::HEAD) {
        return is_public_artifact_get(path);
    }
    false
}

fn extract_url_authority(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))?;
    let authority = rest.split(['/', '?', '#']).next()?.trim();
    if authority.is_empty() {
        return None;
    }
    Some(authority)
}

fn request_host_matches(
    headers: &HeaderMap,
    candidate_authority: &str,
    trusted_https: bool,
    trust_proxy: bool,
) -> bool {
    let mut hosts = headers.get_all(axum::http::header::HOST).iter();
    let host_matches = match (hosts.next(), hosts.next()) {
        (Some(single), None) => single
            .to_str()
            .ok()
            .map(str::trim)
            .filter(|h| !h.is_empty())
            .map(|h| {
                // Browsers omit :443 from HTTPS origins. Compare the original Host, not a proxy alias.
                if trusted_https {
                    h.strip_suffix(":443").unwrap_or(h).eq_ignore_ascii_case(
                        candidate_authority
                            .strip_suffix(":443")
                            .unwrap_or(candidate_authority),
                    )
                } else {
                    h.eq_ignore_ascii_case(candidate_authority)
                }
            }),
        (Some(_), Some(_)) => return false,
        (None, _) => None,
    };
    if trusted_https {
        return host_matches == Some(true);
    }
    if host_matches == Some(true) {
        return true;
    }
    if !trust_proxy {
        return false;
    }
    let forwarded_matches = headers
        .get_all("x-forwarded-host")
        .iter()
        .next_back()
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| raw.rsplit(',').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|h| h.eq_ignore_ascii_case(candidate_authority));
    forwarded_matches == Some(true)
}

fn single_csrf_header<'a>(
    headers: &'a HeaderMap,
    name: &str,
    label: &str,
) -> Result<Option<&'a str>, (StatusCode, String)> {
    let mut vals = headers.get_all(name).iter();
    let Some(first) = vals.next() else {
        return Ok(None);
    };
    if vals.next().is_some() {
        return Err((
            StatusCode::FORBIDDEN,
            format!("duplicate {label} header on cookie request"),
        ));
    }
    let val = first.to_str().map_err(|_| {
        (
            StatusCode::FORBIDDEN,
            format!("invalid {label} header on cookie request"),
        )
    })?;
    Ok(Some(val))
}

/// Reject cross-site/cross-origin state-changing requests authenticated via the `postbox_session` cookie.
pub(crate) fn verify_cookie_csrf(
    state: &AppState,
    headers: &HeaderMap,
    extensions: &axum::http::Extensions,
) -> Result<(), (StatusCode, String)> {
    let peer_ip = crate::lan_access::peer_ip(extensions);
    let trust_proxy = crate::password_auth::should_trust_proxy_headers(peer_ip)
        || peer_ip.is_some_and(|ip| state.lan_policy.trusts(ip));
    let trusted_https = crate::password_auth::forwarded_https(state, headers, peer_ip);
    let matches_origin = |url: &str, authority: &str| {
        (!trusted_https || url.trim().starts_with("https://"))
            && request_host_matches(headers, authority, trusted_https, trust_proxy)
    };
    let mut saw_same_origin_proof = false;

    if let Some(sfs) = single_csrf_header(headers, "sec-fetch-site", "Sec-Fetch-Site")? {
        let val = sfs.trim();
        if !val.eq_ignore_ascii_case("same-origin") && !val.eq_ignore_ascii_case("none") {
            return Err((
                StatusCode::FORBIDDEN,
                "cross-site cookie request rejected".into(),
            ));
        }
        saw_same_origin_proof = true;
    }

    let origin_str = single_csrf_header(headers, "origin", "Origin")?;
    let referer_str = single_csrf_header(headers, "referer", "Referer")?;

    if let Some(origin_str) = origin_str {
        let Some(authority) = extract_url_authority(origin_str) else {
            return Err((
                StatusCode::FORBIDDEN,
                "invalid or null Origin on cookie request".into(),
            ));
        };
        if !matches_origin(origin_str, authority) {
            return Err((
                StatusCode::FORBIDDEN,
                "cross-origin cookie request rejected".into(),
            ));
        }
        saw_same_origin_proof = true;
    } else if let Some(referer_str) = referer_str {
        let Some(authority) = extract_url_authority(referer_str) else {
            return Err((
                StatusCode::FORBIDDEN,
                "invalid Referer on cookie request".into(),
            ));
        };
        if !matches_origin(referer_str, authority) {
            return Err((
                StatusCode::FORBIDDEN,
                "cross-origin Referer on cookie request rejected".into(),
            ));
        }
        saw_same_origin_proof = true;
    }

    if !saw_same_origin_proof {
        return Err((
            StatusCode::FORBIDDEN,
            "missing same-origin proof on cookie-authenticated write".into(),
        ));
    }
    Ok(())
}

fn is_exact_keep_route(method: &Method, path: &str) -> bool {
    if *method != Method::POST {
        return false;
    }
    let Some(rest) = path.strip_prefix("/api/threads/") else {
        return false;
    };
    let Some(id) = rest.strip_suffix("/keep") else {
        return false;
    };
    !id.is_empty() && !id.contains('/')
}

fn is_event_stream_route(method: &Method, path: &str) -> bool {
    *method == Method::GET && matches!(path, "/api/events" | "/api/wait" | "/api/events/replay")
}

fn extract_query_param(query: Option<&str>, key: &str) -> Option<String> {
    let q = query?;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == key
        {
            return Some(v.to_string());
        }
    }
    None
}

/// Fail-closed middleware enforcing authentication (`401`) and scope boundaries (`403`) across `/api/*`.
pub async fn auth_scope_middleware(
    State(state): State<Arc<AppState>>,
    mut req: Request,
    next: Next,
) -> Result<Response, (StatusCode, String)> {
    let path = req.uri().path().to_string();
    let method = req.method().clone();
    if !path.starts_with("/api/") {
        return Ok(next.run(req).await);
    }

    let is_public_auth_route = is_public_auth_route(&method, &path);

    let auth = if is_event_stream_route(&method, &path) {
        let ticket = extract_query_param(req.uri().query(), "ticket");
        state
            .resolve_auth_or_ticket_async(req.headers(), ticket.as_deref(), now_secs())
            .await
            .map_err(|s| (s, "invalid or revoked token".into()))?
    } else if is_public_auth_route && !req.headers().contains_key(axum::http::header::AUTHORIZATION) {
        // Allow browsers carrying a revoked/stale `postbox_session` cookie to re-authenticate.
        match state.resolve_auth_async(req.headers()).await {
            Ok(ctx) => ctx,
            Err(_) => AuthContext::Public,
        }
    } else {
        state
            .resolve_auth_async(req.headers())
            .await
            .map_err(|s| (s, "invalid or revoked token".into()))?
    };

    if matches!(auth, AuthContext::Public) {
        if !is_public_api_route(&method, &path) {
            return Err((StatusCode::UNAUTHORIZED, "authentication required".into()));
        }
        req.extensions_mut().insert(auth);
        let mut resp = next.run(req).await;
        crate::web_assets::attach_ui_version_header(&mut resp);
        return Ok(resp);
    }

    let used_cookie_auth = !req.headers().contains_key(axum::http::header::AUTHORIZATION)
        && super::state::extract_session_cookie(req.headers()).is_some();

    let is_write = !matches!(method, Method::GET | Method::HEAD | Method::OPTIONS);
    let is_event_ticket_route = method == Method::POST && path == "/api/events/ticket";
    let is_logout_route = method == Method::POST && path == "/api/auth/logout";
    let is_keep_route = is_exact_keep_route(&method, &path);

    if used_cookie_auth {
        if matches!(method, Method::GET | Method::HEAD) && path.starts_with("/api/peers/inbox/") {
            return Err((
                StatusCode::FORBIDDEN,
                "cookie auth cannot drain peer inbox via GET or HEAD; use POST or Authorization header"
                    .into(),
            ));
        }
        if is_write && !is_public_auth_route {
            verify_cookie_csrf(&state, req.headers(), req.extensions())?;
        }
    }

    if let AuthContext::Scoped {
        scope: TokenScope::Relay,
        ..
    } = auth
        && !(is_logout_route || (method == Method::POST && path == "/api/federation/forward"))
    {
        return Err((
            StatusCode::FORBIDDEN,
            "relay-scoped tokens can only call POST /api/federation/forward".into(),
        ));
    }

    if is_write
        && !is_public_auth_route
        && !is_event_ticket_route
        && !is_logout_route
        && let AuthContext::Scoped { scope, .. } = auth
    {
        match scope {
            TokenScope::Read => {
                return Err((
                    StatusCode::FORBIDDEN,
                    "read-scoped tokens cannot perform write operations".into(),
                ));
            }
            TokenScope::Keep if !is_keep_route => {
                return Err((
                    StatusCode::FORBIDDEN,
                    "keep-scoped tokens can only keep threads".into(),
                ));
            }
            _ => {}
        }
    }

    req.extensions_mut().insert(auth);
    let mut resp = next.run(req).await;
    crate::web_assets::attach_ui_version_header(&mut resp);
    Ok(resp)
}

/// `POST /api/events/ticket`: mint a short-lived single-use ticket for browser `EventSource` on `/api/events` and `/api/wait`.
pub(super) async fn mint_event_ticket(
    State(state): State<Arc<AppState>>,
    CachedAuth(_cached): CachedAuth,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    // PB-FV01: Snapshot token_cache generation before resolving the token and verify it under
    // `event_tickets.lock()`. Retry once in case an unrelated token was revoked concurrently;
    // a revoked caller fails `resolve_token` with 401 on retry.
    for attempt in 0..2 {
        let gen_before = state.federation.token_cache_generation();
        let tok = state
            .federation
            .resolve_token(&state.store, &headers)
            .map_err(|s| (s, "unauthorized".into()))?
            .ok_or_else(|| (StatusCode::UNAUTHORIZED, "bearer token required".into()))?;
        let AuthContext::Scoped {
            scope,
            principal_id,
            ..
        } = super::state::FederationState::auth_context_from_token(tok.clone())
            .map_err(|s| (s, "unauthorized".into()))?
        else {
            return Err((StatusCode::UNAUTHORIZED, "bearer token required".into()));
        };
        let now = now_secs();
        match state.federation.mint_event_ticket(
            tok.id,
            scope,
            principal_id,
            tok.expires_at,
            now,
            gen_before,
        ) {
            Ok((ticket, expires_at)) => {
                let expires_in = expires_at.saturating_sub(now);
                return Ok(Json(serde_json::json!({
                    "ticket": ticket,
                    "expires_in": expires_in,
                    "expires_at": expires_at,
                })));
            }
            Err(StatusCode::UNAUTHORIZED) if attempt == 0 => continue,
            Err(s) => return Err((s, "failed to mint event ticket".into())),
        }
    }
    Err((StatusCode::UNAUTHORIZED, "unauthorized".into()))
}

#[derive(Deserialize)]
pub(super) struct DeviceStartBody {
    #[serde(default = "default_agent_scope")]
    scope: TokenScope,
    #[serde(default = "default_cli_label")]
    label: String,
    #[serde(default)]
    #[allow(dead_code)]
    principal_id: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
}

fn default_agent_scope() -> TokenScope {
    TokenScope::Agent
}

fn default_cli_label() -> String {
    "cli".to_string()
}

#[derive(Deserialize)]
pub(super) struct DeviceApproveBody {
    user_code: String,
    #[serde(default)]
    scope: Option<TokenScope>,
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    principal_id: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct DeviceDenyBody {
    user_code: String,
}

#[derive(Deserialize)]
pub(super) struct DevicePollBody {
    device_code: String,
}

#[derive(Deserialize)]
pub(super) struct CreateTokenBody {
    scope: TokenScope,
    label: String,
    #[serde(default)]
    principal_id: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
}

/// Grace window after approval so a client polling near pending expiry can collect its one-time token.
pub(super) const APPROVED_TOKEN_PICKUP_WINDOW_SECS: u64 = 120;

pub(super) fn sweep_expired_devices(inner: &mut FederationInner, now: u64) {
    inner.device_by_code.retain(|_, rec| match &rec.state {
        DeviceAuthState::Pending { expires_at } => now < *expires_at && now < rec.expires_at,
        DeviceAuthState::Approved { .. } => now < rec.expires_at,
        DeviceAuthState::Denied | DeviceAuthState::Expired => now < rec.expires_at,
    });
    let valid_codes: std::collections::HashSet<&String> = inner.device_by_code.keys().collect();
    inner
        .device_code_by_user
        .retain(|_, dev_code| valid_codes.contains(dev_code));
}

fn prune_device_start_queue(queue: &mut VecDeque<u64>, now: u64) {
    let cutoff = now.saturating_sub(DEVICE_START_WINDOW_SECS);
    while let Some(&front) = queue.front() {
        if front <= cutoff {
            queue.pop_front();
        } else {
            break;
        }
    }
}

fn evict_device_start_keys_if_full(inner: &mut FederationInner, key: &str, now: u64) {
    if inner.device_start_attempts.contains_key(key)
        || inner.device_start_attempts.len() < MAX_TRACKED_DEVICE_START_KEYS
    {
        return;
    }
    inner.device_start_attempts.retain(|_, q| {
        prune_device_start_queue(q, now);
        !q.is_empty()
    });
    if inner.device_start_attempts.len() >= MAX_TRACKED_DEVICE_START_KEYS {
        // Prefer evicting an under-limit key over an actively rate-limited key.
        let victim = inner
            .device_start_attempts
            .iter()
            .filter(|(_, q)| q.len() < MAX_DEVICE_STARTS_PER_IP_WINDOW)
            .min_by_key(|(_, q)| q.back().copied().unwrap_or(0))
            .or_else(|| {
                inner
                    .device_start_attempts
                    .iter()
                    .min_by_key(|(_, q)| q.back().copied().unwrap_or(0))
            })
            .map(|(k, _)| k.clone());
        if let Some(oldest_key) = victim {
            inner.device_start_attempts.remove(&oldest_key);
        }
    }
}

/// Enforce per-IP sliding-window rate limit, per-IP active-session quota, and global session cap.
pub(super) fn admit_device_start(
    inner: &mut FederationInner,
    client_key: &str,
    now: u64,
) -> Result<(), (u64, &'static str)> {
    sweep_expired_devices(inner, now);

    if let Some(queue) = inner.device_start_attempts.get_mut(client_key) {
        prune_device_start_queue(queue, now);
        if queue.len() >= MAX_DEVICE_STARTS_PER_IP_WINDOW {
            let oldest = queue.front().copied().unwrap_or(now);
            let retry_after = oldest
                .saturating_add(DEVICE_START_WINDOW_SECS)
                .saturating_sub(now)
                .max(1);
            return Err((retry_after, "too many device login attempts from this client"));
        }
        if queue.is_empty() {
            inner.device_start_attempts.remove(client_key);
        }
    }

    let mut per_ip_active = 0usize;
    let mut earliest_ip_expiry = u64::MAX;
    for rec in inner.device_by_code.values() {
        if rec.client_key == client_key {
            per_ip_active += 1;
            earliest_ip_expiry = earliest_ip_expiry.min(rec.expires_at);
        }
    }
    if per_ip_active >= MAX_ACTIVE_DEVICE_SESSIONS_PER_IP {
        let retry_after = earliest_ip_expiry.saturating_sub(now).max(1);
        return Err((
            retry_after,
            "too many pending device login sessions for this client",
        ));
    }

    if inner.device_by_code.len() >= MAX_PENDING_DEVICE_SESSIONS {
        let earliest_global = inner
            .device_by_code
            .values()
            .map(|rec| rec.expires_at)
            .min()
            .unwrap_or(now);
        let retry_after = earliest_global.saturating_sub(now).max(1);
        return Err((retry_after, "too many pending device login sessions"));
    }

    evict_device_start_keys_if_full(inner, client_key, now);
    let queue = inner
        .device_start_attempts
        .entry(client_key.to_string())
        .or_default();
    prune_device_start_queue(queue, now);
    queue.push_back(now);
    Ok(())
}

pub(super) async fn device_start(
    State(state): State<Arc<AppState>>,
    extensions: Extensions,
    headers: HeaderMap,
    Json(body): Json<DeviceStartBody>,
) -> Response {
    let label = body.label.trim().to_string();
    if label.is_empty() || label.len() > 128 {
        return crate::password_auth::json_err(
            StatusCode::BAD_REQUEST,
            "label must be 1..=128 chars",
        );
    }
    let ttl = body
        .expires_in
        .unwrap_or(DEFAULT_DEVICE_TTL_SECS)
        .clamp(1, MAX_DEVICE_TTL_SECS);
    let now = now_secs();
    let expires_at = now.saturating_add(ttl);
    let peer_ip = crate::lan_access::peer_ip(&extensions);
    let client_key = crate::password_auth::client_rate_limit_key(&headers, peer_ip);

    // Anti-phishing guard (H5): unauthenticated requesters cannot request `human` or `relay` scope
    // or choose `principal_id`. Cap requested scope at `agent`; only a human approver
    // may explicitly escalate to `human` or `relay` on `/api/auth/device/approve`.
    let requested_scope = match body.scope {
        TokenScope::Human | TokenScope::Relay => TokenScope::Agent,
        other => other,
    };

    let mut inner = match lock_inner(&state) {
        Ok(guard) => guard,
        Err((status, msg)) => return crate::password_auth::json_err(status, msg),
    };
    if let Err((retry_after, msg)) = admit_device_start(&mut inner, &client_key, now) {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, retry_after.to_string())],
            Json(serde_json::json!({
                "error": msg,
                "retry_after": retry_after,
            })),
        )
            .into_response();
    }

    let device_code = generate_device_code();
    let user_code = generate_user_code();

    let record = DeviceAuthRecord {
        user_code: user_code.clone(),
        client_key,
        requested_scope,
        label,
        created_at: now,
        expires_at,
        state: DeviceAuthState::Pending { expires_at },
        plaintext_token: None,
    };

    inner
        .device_code_by_user
        .insert(user_code.clone(), device_code.clone());
    inner.device_by_code.insert(device_code.clone(), record);

    (
        StatusCode::OK,
        Json(serde_json::json!({
            "device_code": device_code,
            "user_code": user_code,
            "scope": requested_scope,
            "expires_in": ttl,
            "expires_at": expires_at,
        })),
    )
        .into_response()
}

/// `GET /api/auth/devices` (human-only): list pending unexpired device-code requests without exposing `device_code`.
pub(super) async fn list_devices(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let _caller = require_human(&state, &headers)?;
    let now = now_secs();
    let mut inner = lock_inner(&state)?;
    sweep_expired_devices(&mut inner, now);

    let mut devices: Vec<(u64, String, serde_json::Value)> = Vec::new();
    for (user_code, dev_code) in &inner.device_code_by_user {
        if let Some(rec) = inner.device_by_code.get(dev_code)
            && matches!(rec.state, DeviceAuthState::Pending { expires_at } if now < expires_at)
            && now < rec.expires_at
        {
            let default_principal = format!("{}-{}", rec.requested_scope, rec.label);
            devices.push((
                rec.created_at,
                user_code.clone(),
                serde_json::json!({
                    "user_code": user_code,
                    "label": rec.label,
                    "scope": rec.requested_scope,
                    "principal_id": default_principal,
                    "created_at": rec.created_at,
                    "expires_at": rec.expires_at,
                }),
            ));
        }
    }
    devices.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let items: Vec<serde_json::Value> = devices.into_iter().map(|(_, _, v)| v).collect();
    Ok(Json(serde_json::json!({ "devices": items })))
}

/// `GET /api/auth/device/pending/{user_code}` (human-only): inspect pending device login before approving.
pub(super) async fn device_pending(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(user_code): AxumPath<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let _approver = require_human(&state, &headers)?;
    let normalized_code = user_code.trim().to_ascii_uppercase();
    let now = now_secs();

    let mut inner = lock_inner(&state)?;
    let device_code = inner
        .device_code_by_user
        .get(&normalized_code)
        .cloned()
        .ok_or_else(|| (StatusCode::NOT_FOUND, "unknown user_code".into()))?;
    let current_state = inner
        .device_by_code
        .get(&device_code)
        .map(|r| r.state.clone())
        .ok_or_else(|| (StatusCode::NOT_FOUND, "unknown device session".into()))?;

    ensure_pending_not_expired(&mut inner, &device_code, &current_state, now)?;

    let rec = inner
        .device_by_code
        .get(&device_code)
        .ok_or_else(|| (StatusCode::NOT_FOUND, "unknown device session".into()))?;
    Ok(Json(serde_json::json!({
        "user_code": normalized_code,
        "requested_scope": rec.requested_scope,
        "label": rec.label,
        "created_at": rec.created_at,
        "expires_at": rec.expires_at,
        "age_secs": now.saturating_sub(rec.created_at),
    })))
}

fn ensure_pending_not_expired(
    inner: &mut FederationInner,
    device_code: &str,
    current_state: &DeviceAuthState,
    now: u64,
) -> Result<(), (StatusCode, String)> {
    match current_state {
        DeviceAuthState::Pending { expires_at } if now >= *expires_at => {
            if let Some(rec) = inner.device_by_code.get_mut(device_code)
                && let Ok(expired) =
                    transition_device_auth(&rec.state, DeviceAuthCommand::Expire, now)
            {
                rec.state = expired;
            }
            Err((StatusCode::GONE, "device code has expired".into()))
        }
        DeviceAuthState::Pending { .. } => Ok(()),
        DeviceAuthState::Expired => Err((StatusCode::GONE, "device code has expired".into())),
        DeviceAuthState::Approved { .. } | DeviceAuthState::Denied => Err((
            StatusCode::CONFLICT,
            "device code is no longer pending".into(),
        )),
    }
}

pub(super) async fn device_approve(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<DeviceApproveBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let _approver = require_human(&state, &headers)?;
    let normalized_code = body.user_code.trim().to_ascii_uppercase();
    let now = now_secs();

    // Step 1: Validate pending device code without nesting store + federation locks.
    let (device_code, effective_scope, effective_label, effective_principal) = {
        let mut inner = lock_inner(&state)?;
        let device_code = inner
            .device_code_by_user
            .get(&normalized_code)
            .cloned()
            .ok_or_else(|| (StatusCode::NOT_FOUND, "unknown user_code".into()))?;
        let (req_scope, req_label, current_state) = {
            let rec = inner
                .device_by_code
                .get(&device_code)
                .ok_or_else(|| (StatusCode::NOT_FOUND, "unknown device session".into()))?;
            (rec.requested_scope, rec.label.clone(), rec.state.clone())
        };
        ensure_pending_not_expired(&mut inner, &device_code, &current_state, now)?;

        // Anti-phishing guard (H5): only issue `human` or `relay` scope when approver explicitly sends it.
        let effective_scope = match body.scope {
            Some(sc) => sc,
            None => match req_scope {
                TokenScope::Human | TokenScope::Relay => TokenScope::Agent,
                other => other,
            },
        };
        let effective_label = body
            .label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or(req_label);
        if effective_label.len() > 128 {
            return Err((StatusCode::BAD_REQUEST, "label must be 1..=128 chars".into()));
        }
        let effective_principal = body
            .principal_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("{effective_scope}-{effective_label}"));

        (
            device_code,
            effective_scope,
            effective_label,
            effective_principal,
        )
    };

    // Step 2: Persist durable scoped token directly in SQLite.
    let (token_rec, plaintext) = {
        let mut store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        store
            .issue_scoped_token(
                &effective_scope.to_string(),
                &effective_principal,
                &effective_label,
                now,
            )
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    };

    // Step 3: Atomically transition device session Pending -> Approved; revoke unused token on race.
    let transition_res = {
        let mut inner = lock_inner(&state)?;
        let current_state = inner
            .device_by_code
            .get(&device_code)
            .map(|r| r.state.clone())
            .ok_or_else(|| (StatusCode::NOT_FOUND, "unknown device session".into()))?;
        match transition_device_auth(
            &current_state,
            DeviceAuthCommand::Approve {
                token_id: token_rec.id.clone(),
                scope: effective_scope,
            },
            now,
        ) {
            Ok(next_state) => {
                if let Some(rec) = inner.device_by_code.get_mut(&device_code) {
                    rec.state = next_state;
                    rec.requested_scope = effective_scope;
                    rec.plaintext_token = Some(plaintext);
                    rec.expires_at = rec
                        .expires_at
                        .max(now.saturating_add(APPROVED_TOKEN_PICKUP_WINDOW_SECS));
                }
                Ok(())
            }
            Err(e) => Err(match e {
                DeviceAuthError::Expired => (StatusCode::GONE, e.to_string()),
                _ => (StatusCode::CONFLICT, e.to_string()),
            }),
        }
    };

    if let Err(err) = transition_res {
        if let Ok(mut store) = state.store.lock() {
            let _ = store.revoke_token(&token_rec.id, now);
        }
        return Err(err);
    }

    Ok(Json(serde_json::json!({
        "status": "approved",
        "user_code": normalized_code,
        "token_id": token_rec.id,
        "scope": effective_scope,
        "principal_id": effective_principal,
    })))
}

pub(super) async fn device_deny(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<DeviceDenyBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let _approver = require_human(&state, &headers)?;
    let normalized_code = body.user_code.trim().to_ascii_uppercase();
    let now = now_secs();

    let mut inner = lock_inner(&state)?;
    let device_code = inner
        .device_code_by_user
        .get(&normalized_code)
        .cloned()
        .ok_or_else(|| (StatusCode::NOT_FOUND, "unknown user_code".into()))?;
    let rec = inner
        .device_by_code
        .get_mut(&device_code)
        .ok_or_else(|| (StatusCode::NOT_FOUND, "unknown device session".into()))?;

    let next_state = transition_device_auth(&rec.state, DeviceAuthCommand::Deny, now).map_err(
        |e| match e {
            DeviceAuthError::Expired => {
                if let Ok(expired) =
                    transition_device_auth(&rec.state, DeviceAuthCommand::Expire, now)
                {
                    rec.state = expired;
                }
                (StatusCode::GONE, e.to_string())
            }
            _ => (StatusCode::CONFLICT, e.to_string()),
        },
    )?;
    rec.state = next_state;
    rec.plaintext_token = None;

    Ok(Json(serde_json::json!({
        "status": "denied",
        "user_code": normalized_code,
    })))
}

/// Poll a device-code session at `now`, expiring and scrubbing any record past `rec.expires_at`
/// (including `Approved` sessions) before any bearer token can be returned.
pub(super) fn poll_device_session(
    inner: &mut FederationInner,
    raw_code: &str,
    now: u64,
) -> Result<serde_json::Value, (StatusCode, String)> {
    let code = raw_code.trim();
    let is_expired = {
        let rec = inner
            .device_by_code
            .get_mut(code)
            .ok_or_else(|| (StatusCode::NOT_FOUND, "unknown device_code".into()))?;
        let past_expiry = now >= rec.expires_at
            || matches!(rec.state, DeviceAuthState::Pending { expires_at } if now >= expires_at);
        if past_expiry {
            rec.plaintext_token = None;
            if let Ok(expired) = transition_device_auth(&rec.state, DeviceAuthCommand::Expire, now)
            {
                rec.state = expired;
            }
            true
        } else {
            false
        }
    };

    if is_expired {
        if let Some(removed) = inner.device_by_code.remove(code) {
            if !removed.user_code.is_empty() {
                inner.device_code_by_user.remove(&removed.user_code);
            } else {
                inner
                    .device_code_by_user
                    .retain(|_, dev_code| dev_code != code);
            }
        }
        return Ok(serde_json::json!({ "status": "expired" }));
    }

    let rec = inner
        .device_by_code
        .get_mut(code)
        .ok_or_else(|| (StatusCode::NOT_FOUND, "unknown device_code".into()))?;
    match &rec.state {
        DeviceAuthState::Pending { expires_at } => Ok(serde_json::json!({
            "status": "pending",
            "expires_at": expires_at,
        })),
        DeviceAuthState::Approved { token_id, scope } => {
            // One-time atomic consume: subsequent polls never see the plaintext token.
            let one_time_token = rec.plaintext_token.take();
            let consumed = one_time_token.is_none();
            let mut resp = serde_json::json!({
                "status": "approved",
                "token_id": token_id,
                "scope": scope,
                "token_consumed": consumed,
            });
            if let Some(tok) = one_time_token {
                resp["token"] = serde_json::Value::String(tok);
            }
            Ok(resp)
        }
        DeviceAuthState::Denied => Ok(serde_json::json!({ "status": "denied" })),
        DeviceAuthState::Expired => Ok(serde_json::json!({ "status": "expired" })),
    }
}

pub(super) async fn device_poll(
    State(state): State<Arc<AppState>>,
    Json(body): Json<DevicePollBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let now = now_secs();
    let mut inner = lock_inner(&state)?;
    poll_device_session(&mut inner, &body.device_code, now).map(Json)
}

pub(super) async fn create_token(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<CreateTokenBody>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, String)> {
    let _issuer = require_human(&state, &headers)?;
    let label = body.label.trim().to_string();
    if label.is_empty() || label.len() > 128 {
        return Err((StatusCode::BAD_REQUEST, "label must be 1..=128 chars".into()));
    }
    let principal_id = body
        .principal_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("{}-{}", body.scope, label));
    if matches!(body.expires_in, Some(0)) {
        return Err((
            StatusCode::BAD_REQUEST,
            "expires_in must be at least 1 second".into(),
        ));
    }
    let now = now_secs();
    let expires_at = body.expires_in.map(|ttl| now.saturating_add(ttl));

    let (rec, plaintext) = {
        let mut store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        store
            .issue_scoped_token_with_expiry(
                &body.scope.to_string(),
                &principal_id,
                &label,
                now,
                expires_at,
            )
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    };

    let mut payload = serde_json::json!({
        "id": rec.id,
        "token": plaintext,
        "scope": body.scope,
        "principal_id": rec.principal_id,
        "label": rec.label,
        "created_at": rec.created_at,
    });
    if let Some(exp) = rec.expires_at {
        payload["expires_at"] = serde_json::json!(exp);
    }

    Ok((StatusCode::CREATED, Json(payload)))
}

pub(super) async fn list_tokens(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<Vec<TokenMetadata>>, (StatusCode, String)> {
    let _caller = require_human(&state, &headers)?;
    let stored = {
        let store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        store
            .list_tokens()
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    };
    let mut items = Vec::with_capacity(stored.len());
    for rec in stored {
        let meta = TokenMetadata::from_stored(rec)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
        items.push(meta);
    }
    Ok(Json(items))
}

pub(super) async fn revoke_token(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let _caller = require_human(&state, &headers)?;
    let now = now_secs();
    let revoked = {
        let mut store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        store.revoke_token(&id, now).map_err(|e| match e {
            StoreError::TokenNotFound(_) => (StatusCode::NOT_FOUND, e.to_string()),
            StoreError::TokenAlreadyRevoked(_) => (StatusCode::CONFLICT, e.to_string()),
            other => (StatusCode::INTERNAL_SERVER_ERROR, other.to_string()),
        })?
    };
    let revoked_at = revoked.revoked_at.unwrap_or(now);
    Ok(Json(serde_json::json!({
        "id": revoked.id,
        "status": "revoked",
        "revoked_at": revoked_at,
    })))
}

pub(super) async fn keep_thread(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    match state
        .federation
        .resolve_auth(&state.store, &headers)
        .map_err(|s| (s, "unauthorized".into()))?
    {
        AuthContext::Scoped { scope, .. } if scope.can_keep() => {}
        AuthContext::Public => {
            return Err((StatusCode::UNAUTHORIZED, "bearer token required".into()));
        }
        AuthContext::Scoped { scope, .. } => {
            return Err((
                StatusCode::FORBIDDEN,
                format!("scope `{scope}` cannot keep or pin threads"),
            ));
        }
    }

    {
        let store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        store
            .get_thread(&id)
            .map_err(|e| (StatusCode::NOT_FOUND, e.to_string()))?;
    }

    let mut inner = lock_inner(&state)?;
    inner.kept_threads.insert(id.clone());
    Ok(Json(serde_json::json!({
        "thread_id": id,
        "kept": true,
        "at": now_secs(),
    })))
}
