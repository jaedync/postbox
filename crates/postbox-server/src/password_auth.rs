//! Permanent salted password login, password rotation, and agent delivery acknowledgment API:
//! - `POST /api/auth/login` (public, brute-force rate limited)
//! - `GET /api/auth/password/status` (human-only)
//! - `POST /api/auth/password` (human-only)
//! - `POST /api/threads/{id}/delivery/ack` (agent or authenticated principal with `X-Postbox-Peer`)

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use axum::extract::{Path as AxumPath, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use postbox_store::auth_settings::{
    hash_password, validate_new_password, verify_password_against,
};
use postbox_store::DeliveryStage;
use serde::Deserialize;

use crate::events::ResponseEventKind;
use crate::federation::{
    require_human, resolve_effective_principal_key, AuthContext, TokenScope,
};
use crate::{map_store_err, now_secs, AppState, HubEvent};

pub const MAX_LOGIN_FAILURES: usize = 5;
pub const LOGIN_WINDOW_SECS: u64 = 60;
const MAX_TRACKED_KEYS: usize = 1024;
const DEFAULT_LOGIN_LABEL: &str = "web-password-login";

/// In-memory sliding-window brute-force limiter for `POST /api/auth/login`.
#[derive(Default)]
pub struct LoginRateLimiter {
    failures: Mutex<HashMap<String, VecDeque<u64>>>,
}

impl LoginRateLimiter {
    pub fn new() -> Self {
        Self {
            failures: Mutex::new(HashMap::new()),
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

    /// Returns `Ok(())` when under limit, or `Err(retry_after_secs)` when blocked.
    pub fn check_limit(&self, key: &str, now: u64) -> Result<(), u64> {
        let mut map = self
            .failures
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(queue) = map.get_mut(key) else {
            return Ok(());
        };
        Self::prune_queue(queue, now);
        if queue.len() >= MAX_LOGIN_FAILURES {
            let oldest = queue.front().copied().unwrap_or(now);
            let retry_after = oldest
                .saturating_add(LOGIN_WINDOW_SECS)
                .saturating_sub(now)
                .max(1);
            return Err(retry_after);
        }
        if queue.is_empty() {
            map.remove(key);
        }
        Ok(())
    }

    /// Record a failed login attempt for `key` at timestamp `now`.
    pub fn record_failure(&self, key: &str, now: u64) {
        let mut map = self
            .failures
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !map.contains_key(key) && map.len() >= MAX_TRACKED_KEYS {
            map.retain(|_, q| {
                Self::prune_queue(q, now);
                !q.is_empty()
            });
            if map.len() >= MAX_TRACKED_KEYS
                && let Some(oldest_key) = map
                    .iter()
                    .min_by_key(|(_, q)| q.back().copied().unwrap_or(0))
                    .map(|(k, _)| k.clone())
            {
                map.remove(&oldest_key);
            }
        }
        let queue = map.entry(key.to_string()).or_default();
        Self::prune_queue(queue, now);
        queue.push_back(now);
    }

    /// Reset failed attempts for `key` after a successful login.
    pub fn clear_failures(&self, key: &str) {
        let mut map = self
            .failures
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.remove(key);
    }
}

fn client_rate_limit_key(headers: &HeaderMap) -> String {
    if let Some(xff) = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| raw.split(',').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return xff.chars().take(64).collect();
    }
    if let Some(real_ip) = headers
        .get("x-real-ip")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return real_ip.chars().take(64).collect();
    }
    "default".to_string()
}

#[derive(Deserialize)]
struct LoginBody {
    password: String,
    #[serde(default)]
    label: Option<String>,
}

#[derive(Deserialize)]
struct ChangePasswordBody {
    current_password: String,
    new_password: String,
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
}

fn json_err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": msg.into() }))).into_response()
}

/// `POST /api/auth/login` (public): verify admin password with rate limiting and issue a human bearer token.
async fn login(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<LoginBody>,
) -> Response {
    let now = now_secs();
    let client_key = client_rate_limit_key(&headers);

    if let Err(retry_after) = state.password_limiter.check_limit(&client_key, now) {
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

    let label = body
        .label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_LOGIN_LABEL)
        .to_string();
    if label.len() > 128 {
        return json_err(StatusCode::BAD_REQUEST, "label must be 1..=128 chars");
    }

    let stored_hash = {
        let Ok(store) = state.store.lock() else {
            return json_err(StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned");
        };
        match store.get_admin_password_hash() {
            Ok(row) => row.map(|(h, _)| h),
            Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    };

    let candidate = body.password;
    let verified = tokio::task::spawn_blocking(move || {
        verify_password_against(stored_hash.as_deref(), &candidate)
    })
    .await
    .unwrap_or(false);

    if !verified {
        state.password_limiter.record_failure(&client_key, now);
        return json_err(StatusCode::UNAUTHORIZED, "invalid password");
    }

    state.password_limiter.clear_failures(&client_key);

    let issued = {
        let Ok(mut store) = state.store.lock() else {
            return json_err(StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned");
        };
        let tok_res = store.issue_scoped_token("human", "owner", &label, now);
        let default_res = store.is_default_password();
        tok_res.and_then(|(_, raw)| default_res.map(|is_default| (raw, is_default)))
    };

    match issued {
        Ok((raw_token, is_default_password)) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "token": raw_token,
                "principal_id": "owner",
                "via": "human",
                "is_default_password": is_default_password,
            })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// `GET /api/auth/password/status` (human-only): report whether the default password is still active.
async fn password_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let _caller = require_human(&state, &headers)?;
    let status = {
        let store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        store
            .admin_password_status()
            .map_err(map_store_err)?
    };
    Ok(Json(serde_json::json!({
        "is_default_password": status.is_default_password,
        "updated_at": status.updated_at,
    })))
}

/// `POST /api/auth/password` (human-only): verify current password and persist a new salted PBKDF2 hash.
async fn change_password(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<ChangePasswordBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let _caller = require_human(&state, &headers)?;
    let now = now_secs();

    let stored_hash = {
        let store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        store
            .get_admin_password_hash()
            .map_err(map_store_err)?
            .map(|(h, _)| h)
    };

    let current = body.current_password;
    let current_ok = tokio::task::spawn_blocking(move || {
        verify_password_against(stored_hash.as_deref(), &current)
    })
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

    validate_new_password(&body.new_password).map_err(map_store_err)?;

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

    let updated_at = {
        let mut store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        store
            .store_password_hash(&encoded_hash, now)
            .map_err(map_store_err)?
    };

    Ok(Json(serde_json::json!({
        "ok": true,
        "is_default_password": false,
        "updated_at": updated_at,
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

    let effective_pid = match auth {
        AuthContext::Public => {
            return Err((StatusCode::UNAUTHORIZED, "bearer token required".into()));
        }
        AuthContext::Scoped {
            scope: TokenScope::Agent,
            principal_id,
        } => resolve_effective_principal_key(&principal_id, peer_header.as_deref()),
        AuthContext::Scoped {
            scope: TokenScope::Human,
            principal_id,
        } => {
            if peer_header.is_none() {
                return Err((
                    StatusCode::FORBIDDEN,
                    "agent principal or X-Postbox-Peer header required".into(),
                ));
            }
            resolve_effective_principal_key(&principal_id, peer_header.as_deref())
        }
        AuthContext::Scoped { .. } => {
            return Err((
                StatusCode::FORBIDDEN,
                "insufficient token scope for delivery ack".into(),
            ));
        }
    };

    let target_stage = match body.stage {
        AckStage::Delivered => DeliveryStage::Delivered,
        AckStage::PickedUp => DeliveryStage::PickedUp,
    };
    let at = now_secs();

    let (delivery, changed) = {
        let mut store = state
            .store
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))?;
        let handle = store
            .ensure_handle(&effective_pid, "agent", at)
            .map_err(map_store_err)?;
        store
            .ack_delivery(
                &thread_id,
                target_stage,
                body.artifact_id.as_deref(),
                &effective_pid,
                &handle,
                at,
            )
            .map_err(map_store_err)?
    };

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
            thread_id: Some(thread_id),
            phase: None,
            deliveries: Vec::new(),
            at,
        });
    }

    Ok(Json(serde_json::json!({
        "ok": true,
        "delivery": delivery,
    })))
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/auth/login", post(login))
        .route("/api/auth/password/status", get(password_status))
        .route("/api/auth/password", post(change_password))
        .route("/api/threads/{id}/delivery/ack", post(ack_delivery))
}
