//! Private Web Push for pending human requests.
//!
//! Push is off unless all four `POSTBOX_PUSH_*` / `POSTBOX_VAPID_*` variables are valid.
//! Only the configured human principal can subscribe and receive notifications.
//! Payloads are encrypted (RFC 8291, `aes128gcm`) and signed with VAPID (RFC 8292)
//! by the `web-push-native` crate. Logs never contain endpoints, keys or thread content.

use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, Request, StatusCode, Uri};
use axum::Json;
use base64ct::{Base64UrlUnpadded as B64, Encoding};
use futures::future::BoxFuture;
use postbox_store::artifacts::{ArtifactRecord, ArtifactStoreError, PushJob, PushTarget};
use postbox_store::{Store, StoredToken};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Semaphore;
use web_push_native::jwt_simple::algorithms::{ECDSAP256PublicKeyLike, ES256KeyPair};
use web_push_native::p256::PublicKey;
use web_push_native::WebPushBuilder;

use crate::{now_secs, AppState};

// Bound queued work separately so a burst of 100 decisions does not require 100 connections.
const MAX_OUTSTANDING: u32 = 128;
const MAX_BATCHES: u32 = 4;
/// Push service time to live. A stale request is not useful after a short time.
const TTL: Duration = Duration::from_secs(60);
/// Upper bound for one HTTP delivery, connection included.
const SEND_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_ENDPOINT_LEN: usize = 1024;
const MAX_USER_AGENT_LEN: usize = 256;

type ApiError = (StatusCode, Json<Value>);

fn err(status: StatusCode, msg: &'static str) -> ApiError {
    (status, Json(json!({ "error": msg })))
}

/// Decode base64url with optional `=` padding, as browsers can send either form.
fn decode(value: &str) -> Option<Vec<u8>> {
    let trimmed = value.strip_suffix("==").or_else(|| value.strip_suffix('=')).unwrap_or(value);
    if trimmed.is_empty() || trimmed.len() > 128 {
        return None;
    }
    B64::decode_vec(trimmed).ok()
}

pub(crate) fn public_key(pair: &ES256KeyPair) -> String {
    B64::encode_string(&pair.public_key().public_key().to_bytes_uncompressed())
}

/// VAPID configuration. There is no `Debug` impl, so the private key cannot reach a log.
pub(crate) struct ConfigKeys {
    pub(crate) owner: String,
    pub(crate) subject: String,
    pub(crate) public: String,
    pub(crate) pair: ES256KeyPair,
}

fn valid_subject(subject: &str) -> bool {
    if subject.len() > 256 || !subject.bytes().all(|b| b.is_ascii_graphic()) {
        return false;
    }
    if let Some(rest) = subject.strip_prefix("https://") {
        // Check the original authority too: URL parsing repairs missing hosts,
        // backslashes and empty user info before it exposes the components.
        let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
        return !authority.is_empty()
            && !authority.contains('@')
            // The original string goes into the contact claim, not URL's repaired serialization.
            && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._~:/?#[]@!$&()*+,;=%".contains(&b))
            && rest.split('%').skip(1).all(|tail| {
                tail.as_bytes().get(..2).is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
            })
            && reqwest::Url::parse(subject).is_ok_and(|url| url.has_host());
    }
    let Some(address) = subject.strip_prefix("mailto:") else { return false };
    let Some((local, domain)) = address.split_once('@') else { return false };
    !local.is_empty()
        && !domain.contains('@')
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
}

impl ConfigKeys {
    /// Return `None` for any missing, malformed or mismatched value.
    pub(crate) fn parse(owner: &str, subject: &str, public: &str, private: &str) -> Option<Self> {
        let owner = owner.trim();
        if owner.is_empty() || owner.len() > 256 || !valid_subject(subject) {
            return None;
        }
        let scalar = decode(private.trim())?;
        if scalar.len() != 32 {
            return None;
        }
        let pair = ES256KeyPair::from_bytes(&scalar).ok()?;
        let derived = public_key(&pair);
        if decode(public.trim())? != B64::decode_vec(&derived).ok()? {
            return None;
        }
        Some(Self { owner: owner.to_string(), subject: subject.to_string(), public: derived, pair })
    }

    fn from_env() -> Option<Self> {
        let get = |name| std::env::var(name).ok();
        let (owner, subject, public, private) = (
            get("POSTBOX_PUSH_PRINCIPAL"),
            get("POSTBOX_VAPID_SUBJECT"),
            get("POSTBOX_VAPID_PUBLIC_KEY"),
            get("POSTBOX_VAPID_PRIVATE_KEY"),
        );
        let any = owner.is_some() || subject.is_some() || private.is_some();
        let parsed = Self::parse(
            owner.as_deref().unwrap_or_default(),
            subject.as_deref().unwrap_or_default(),
            public.as_deref().unwrap_or_default(),
            private.as_deref().unwrap_or_default(),
        );
        if parsed.is_none() && any {
            tracing::warn!("web push disabled: push configuration is incomplete or invalid");
        }
        parsed
    }
}

/// Accept only known push service endpoints with a plain path.
///
/// This blocks server-side request forgery to private hosts, ports, user info,
/// queries, fragments, escapes and dot segments.
pub(crate) fn endpoint(url: &str) -> Option<Uri> {
    if url.len() > MAX_ENDPOINT_LEN {
        return None;
    }
    let rest = url.strip_prefix("https://")?;
    let slash = rest.find('/')?;
    let (host, path) = rest.split_at(slash);
    let prefixes: &[&str] = match host {
        "fcm.googleapis.com" => &["/fcm/send/", "/wp/"],
        "updates.push.services.mozilla.com" => &["/wpush/v1/", "/wpush/v2/"],
        "web.push.apple.com" => &["/"],
        _ => return None,
    };
    let token = prefixes.iter().find_map(|p| path.strip_prefix(p))?;
    let valid_char = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':' | '=' | '/');
    if token.is_empty()
        || !token.chars().all(valid_char)
        || token.split('/').any(|s| s.is_empty() || s == "." || s == "..")
    {
        return None;
    }
    let uri: Uri = url.parse().ok()?;
    (uri.host() == Some(host) && uri.port().is_none()).then_some(uri)
}

/// Sends one prepared push request and returns the provider status.
pub(crate) trait Transport: Send + Sync {
    fn send(&self, req: Request<Vec<u8>>) -> BoxFuture<'_, Result<StatusCode, ()>>;
}

/// HTTPS transport: no redirects, no proxy from the environment, bounded time.
struct HttpTransport {
    client: reqwest::Client,
}

impl HttpTransport {
    fn new() -> Option<Self> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .https_only(true)
            .connect_timeout(Duration::from_secs(5))
            .timeout(SEND_TIMEOUT)
            .build()
            .ok()?;
        Some(Self { client })
    }
}

impl Transport for HttpTransport {
    fn send(&self, req: Request<Vec<u8>>) -> BoxFuture<'_, Result<StatusCode, ()>> {
        Box::pin(async move {
            let req = reqwest::Request::try_from(req).map_err(|_| ())?;
            // Read no response body: it is not needed and it is not trusted.
            self.client.execute(req).await.map(|r| r.status()).map_err(|_| ())
        })
    }
}

pub(crate) enum Trigger<'a> {
    AskHuman(&'a str),
    Form(&'a ArtifactRecord),
}

enum DeliveryOutcome {
    Delivered,
    Expired,
    Retryable,
    Rejected(StatusCode),
}

impl DeliveryOutcome {
    fn from_send(result: Result<Result<StatusCode, ()>, tokio::time::error::Elapsed>) -> Self {
        match result {
            Ok(Ok(status)) if status.is_success() => Self::Delivered,
            Ok(Ok(StatusCode::NOT_FOUND | StatusCode::GONE)) => Self::Expired,
            Ok(Ok(StatusCode::TOO_MANY_REQUESTS | StatusCode::REQUEST_TIMEOUT)) => Self::Retryable,
            Ok(Ok(status)) if status.is_server_error() => Self::Retryable,
            Ok(Ok(status)) => Self::Rejected(status),
            Ok(Err(())) | Err(_) => Self::Retryable,
        }
    }

    fn apply(self, state: &AppState, target: &PushTarget) {
        match self {
            Self::Delivered => return,
            Self::Rejected(status) => {
                return tracing::warn!(status = status.as_u16(), "web push delivery rejected by provider");
            }
            Self::Expired | Self::Retryable => {}
        }
        let Ok(mut store) = state.store.lock() else {
            return tracing::warn!("web push result not recorded: store lock poisoned");
        };
        if matches!(self, Self::Expired) {
            if store.expire_push_subscription(target).is_err() {
                tracing::warn!("web push: could not remove an expired subscription");
            }
        } else {
            tracing::warn!("web push delivery failed temporarily");
            if store.release_push_form_delivery(target).is_err() {
                tracing::warn!("web push: could not release form reservation");
            }
        }
    }
}

pub(crate) struct Service {
    pub(crate) keys: ConfigKeys,
    transport: Arc<dyn Transport>,
    slots: Arc<Semaphore>,
    outstanding: Arc<Semaphore>,
}

impl Service {
    pub(crate) fn new(keys: ConfigKeys, transport: Arc<dyn Transport>) -> Self {
        Self {
            keys,
            transport,
            slots: Arc::new(Semaphore::new(MAX_BATCHES as usize)),
            outstanding: Arc::new(Semaphore::new(MAX_OUTSTANDING as usize)),
        }
    }

    pub(crate) fn from_env() -> Option<Self> {
        let keys = ConfigKeys::from_env()?;
        let Some(transport) = HttpTransport::new() else {
            tracing::warn!("web push disabled: HTTPS client setup failed");
            return None;
        };
        tracing::info!("web push enabled for one human principal");
        Some(Self::new(keys, Arc::new(transport)))
    }

    /// Reserve the committed request while the command or publish handler still
    /// owns the store lock. A queued job must never turn into a later request.
    pub(crate) fn notify(&self, state: &Arc<AppState>, store: &mut Store, trigger: Trigger<'_>) {
        let Ok(permit) = Arc::clone(&self.outstanding).try_acquire_owned() else {
            tracing::warn!("web push skipped: too many deliveries in progress");
            return;
        };
        let jobs = match trigger {
            Trigger::AskHuman(thread_id) => store.reserve_pushes(thread_id, &self.keys.owner),
            Trigger::Form(form) => store.reserve_form_pushes(form, &self.keys.owner),
        };
        let jobs = match jobs {
            Ok(jobs) if jobs.is_empty() => return,
            Ok(jobs) => jobs,
            Err(_) => return tracing::warn!("web push skipped: reservation failed"),
        };
        let state = Arc::clone(state);
        tokio::spawn(async move {
            let _permit = permit;
            if let Some(service) = state.push.as_ref() {
                let Ok(_active) = service.slots.acquire().await else {
                    return tracing::warn!("web push skipped: worker pool closed");
                };
                for job in jobs {
                    service.deliver_one(&state, &job).await;
                }
            }
        });
    }

    async fn deliver_one(&self, state: &AppState, job: &PushJob) {
        let target = match state.store.lock() {
            Ok(store) => store.push_target(job),
            Err(_) => return tracing::warn!("web push skipped: store lock poisoned"),
        };
        let target = match target {
            Ok(Some(target)) => target,
            // The request changed, the login was revoked or the subscription is gone.
            Ok(None) => return,
            Err(_) => return tracing::warn!("web push skipped: request check failed"),
        };
        let Some(req) = self.build(&target, &job.thread_id) else {
            return tracing::warn!("web push skipped: stored subscription is not valid");
        };
        let result = tokio::time::timeout(SEND_TIMEOUT, self.transport.send(req)).await;
        DeliveryOutcome::from_send(result).apply(state, &target);
    }

    fn build(&self, target: &PushTarget, thread_id: &str) -> Option<Request<Vec<u8>>> {
        let uri = endpoint(&target.endpoint)?;
        let (ua_public, ua_auth) = subscription_keys(&target.p256dh, &target.auth_key)?;
        let payload = json!({
            "thread_id": thread_id,
            "url": format!("/#thread/{thread_id}"),
            "count": target.count,
        });
        let mut req = WebPushBuilder::new(uri, ua_public, ua_auth)
            .with_valid_duration(TTL)
            .with_vapid(&self.keys.pair, &self.keys.subject)
            .build(payload.to_string())
            .ok()?;
        req.headers_mut().insert("urgency", axum::http::HeaderValue::from_static("high"));
        Some(req)
    }

    fn may_enroll(&self, token: &StoredToken) -> bool {
        token.scope == "human"
            && token.revoked_at.is_none()
            && !token.expires_at.is_some_and(|exp| now_secs() >= exp)
            && token.principal_id == self.keys.owner
    }
}

fn subscription_keys(p256dh: &str, auth: &str) -> Option<(PublicKey, [u8; 16])> {
    let point = decode(p256dh)?;
    if point.len() != 65 || point[0] != 4 {
        return None;
    }
    let public = PublicKey::from_sec1_bytes(&point).ok()?;
    let auth: [u8; 16] = decode(auth)?.try_into().ok()?;
    Some((public, auth))
}

/// Resolve a live human login token. Public callers get 401, other scopes get 403.
fn human_token(state: &AppState, headers: &HeaderMap) -> Result<StoredToken, ApiError> {
    match state.federation.resolve_token(&state.store, headers) {
        Ok(Some(token)) if token.expires_at.is_some_and(|exp| now_secs() >= exp) => {
            Err(err(StatusCode::UNAUTHORIZED, "authentication required"))
        }
        Ok(Some(token)) if token.scope == "human" && token.revoked_at.is_none() => Ok(token),
        Ok(Some(_)) => Err(err(StatusCode::FORBIDDEN, "human login required")),
        Ok(None) | Err(StatusCode::UNAUTHORIZED) => Err(err(StatusCode::UNAUTHORIZED, "authentication required")),
        Err(_) => Err(err(StatusCode::INTERNAL_SERVER_ERROR, "authentication failed")),
    }
}

fn lock(state: &AppState) -> Result<std::sync::MutexGuard<'_, Store>, ApiError> {
    state.store.lock().map_err(|_| err(StatusCode::INTERNAL_SERVER_ERROR, "storage error"))
}

fn store_err(e: ArtifactStoreError) -> ApiError {
    match e {
        ArtifactStoreError::Forbidden(_) | ArtifactStoreError::Unauthorized => err(StatusCode::FORBIDDEN, "forbidden"),
        ArtifactStoreError::SubscriptionNotFound(_) => err(StatusCode::NOT_FOUND, "subscription not found"),
        ArtifactStoreError::Artifact(_) => err(StatusCode::BAD_REQUEST, "invalid push subscription"),
        _ => err(StatusCode::INTERNAL_SERVER_ERROR, "storage error"),
    }
}

pub(crate) async fn get_vapid_public_key(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let token = human_token(&state, &headers)?;
    let key = state.push.as_ref().filter(|s| s.may_enroll(&token)).map(|s| s.keys.public.clone());
    Ok(Json(json!({ "enabled": key.is_some(), "public_key": key })))
}

#[derive(Deserialize)]
struct EnrollBody {
    endpoint: String,
    p256dh: String,
    auth_key: String,
    user_agent: Option<String>,
}

pub(crate) async fn post_subscription(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let token = human_token(&state, &headers)?;
    if !state.push.as_ref().is_some_and(|s| s.may_enroll(&token)) {
        return Err(err(StatusCode::FORBIDDEN, "push notifications are not available"));
    }
    // Parse here so that a rejection never echoes the submitted values.
    let invalid = || err(StatusCode::BAD_REQUEST, "invalid push subscription");
    let body: EnrollBody = serde_json::from_slice(&body).map_err(|_| invalid())?;
    endpoint(&body.endpoint).ok_or_else(invalid)?;
    subscription_keys(&body.p256dh, &body.auth_key).ok_or_else(invalid)?;
    let user_agent = body.user_agent.filter(|ua| !ua.trim().is_empty());
    if user_agent.as_ref().is_some_and(|ua| ua.len() > MAX_USER_AGENT_LEN || ua.chars().any(char::is_control)) {
        return Err(invalid());
    }
    // Store canonical unpadded keys.
    let p256dh = B64::encode_string(&decode(&body.p256dh).ok_or_else(invalid)?);
    let auth = B64::encode_string(&decode(&body.auth_key).ok_or_else(invalid)?);
    let sub = lock(&state)?
        .upsert_push_subscription(&body.endpoint, &p256dh, &auth, user_agent.as_deref(), &token, now_secs())
        .map_err(store_err)?;
    Ok((StatusCode::CREATED, Json(json!({ "id": sub.id }))))
}

pub(crate) async fn delete_subscription(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<Value>, ApiError> {
    let token = human_token(&state, &headers)?;
    lock(&state)?.delete_push_subscription(&id, &token).map_err(store_err)?;
    Ok(Json(json!({ "deleted": true })))
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod delivery_tests {
    use super::*;
    use postbox_artifacts::ArtifactKind;
    use postbox_core::{Config, Principal};
    use postbox_store::artifacts::{InitialThreadPhase, PublishArtifactInput};
    use rand::{rngs::StdRng, Rng, SeedableRng};
    use tokio::sync::oneshot;

    const ENDPOINT: &str = "https://web.push.apple.com/device";

    struct Delayed(std::sync::Mutex<Option<oneshot::Receiver<Result<StatusCode, ()>>>>);

    impl Transport for Delayed {
        fn send(&self, _: Request<Vec<u8>>) -> BoxFuture<'_, Result<StatusCode, ()>> {
            let response = self.0.lock().unwrap().take().unwrap();
            Box::pin(async move { response.await.unwrap() })
        }
    }

    fn form() -> (Arc<AppState>, StoredToken, String) {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let (token, _) = store.issue_scoped_token("human", "owner", "web", 1).unwrap();
        let input = PublishArtifactInput {
            artifact_id: None,
            slug: "form".into(),
            title: "Question".into(),
            kind: ArtifactKind::Form,
            body: None,
            payload: Some(json!({"fields":[{"id":"go", "type":"confirm", "label":"Go?"}]})),
            thread_id: None,
            create_thread: true,
            thread_slug: None,
            initial_phase: InitialThreadPhase::Inbox,
            policy: Default::default(),
            custom_infra_patterns: vec![],
        };
        let agent = Principal::Agent { id: "worker".into() };
        let form = store.publish_artifact(input, &agent, 1).unwrap().artifact;
        (AppState::new(store), token, form.thread_id.unwrap())
    }

    fn enroll(state: &AppState, token: &StoredToken, point: &str, auth: u8) -> String {
        state.store.lock().unwrap().upsert_push_subscription(
            ENDPOINT, point, &B64::encode_string(&[auth; 16]), None, token, 1,
        ).unwrap().id
    }

    fn reserve(state: &AppState, thread: &str) -> Vec<PushJob> {
        state.store.lock().unwrap().reserve_pushes(thread, "owner").unwrap()
    }

    async fn deliver(state: &AppState, job: &PushJob, result: Result<StatusCode, ()>, during: impl FnOnce()) {
        let pair = ES256KeyPair::generate();
        let keys = ConfigKeys {
            owner: "owner".into(), subject: "mailto:admin@example.org".into(),
            public: public_key(&pair), pair,
        };
        let (tx, rx) = oneshot::channel();
        let service = Service::new(keys, Arc::new(Delayed(std::sync::Mutex::new(Some(rx)))));
        let attempt = service.deliver_one(state, job);
        tokio::pin!(attempt);
        assert!(futures::poll!(&mut attempt).is_pending());
        assert!(reserve(state, &job.thread_id).is_empty());
        during();
        tx.send(result).unwrap();
        attempt.await;
    }

    #[tokio::test]
    async fn pb4_delayed_expiry_cannot_remove_a_new_key_pair() {
        for status in [StatusCode::NOT_FOUND, StatusCode::GONE] {
            for change_point in [false, true] {
                let (state, token, tid) = form();
                let point = public_key(&ES256KeyPair::generate());
                let id = enroll(&state, &token, &point, 1);
                let job = reserve(&state, &tid).pop().unwrap();
                let fresh = if change_point { public_key(&ES256KeyPair::generate()) } else { point };
                let auth = if change_point { 1 } else { 2 };
                deliver(&state, &job, Ok(status), || {
                    assert_eq!(enroll(&state, &token, &fresh, auth), id);
                }).await;
                assert_eq!(enroll(&state, &token, &fresh, auth), id, "{status}");
            }
        }
    }

    #[tokio::test]
    async fn pb4_timeout_releases_the_claim_but_permanent_rejection_keeps_it() {
        let (state, token, tid) = form();
        enroll(&state, &token, &public_key(&ES256KeyPair::generate()), 1);
        let job = reserve(&state, &tid).pop().unwrap();
        let target = state.store.lock().unwrap().push_target(&job).unwrap().unwrap();
        let timeout = tokio::time::timeout(Duration::ZERO, std::future::pending()).await;
        DeliveryOutcome::from_send(timeout).apply(&state, &target);
        let retry = reserve(&state, &tid).pop().unwrap();
        deliver(&state, &retry, Ok(StatusCode::BAD_REQUEST), || {}).await;
        assert!(reserve(&state, &tid).is_empty());
    }

    #[tokio::test]
    async fn pb4_property_form_transients_allow_one_retry_and_success_stays_recorded() {
        let (state, token, tid) = form();
        let point = public_key(&ES256KeyPair::generate());
        let id = enroll(&state, &token, &point, 1);
        let mut rng = StdRng::seed_from_u64(0x5042_3404);
        let mut jobs = reserve(&state, &tid);
        for step in 0..24 {
            let job = jobs.pop().unwrap();
            let response = match step % 3 {
                0 => Ok(StatusCode::TOO_MANY_REQUESTS),
                1 => Ok(StatusCode::from_u16(rng.random_range(500..600)).unwrap()),
                _ => Err(()),
            };
            deliver(&state, &job, response, || {
                if rng.random_bool(0.5) {
                    assert_eq!(enroll(&state, &token, &point, 1), id);
                }
            }).await;
            jobs = reserve(&state, &tid);
            assert_eq!(jobs.len(), 1, "step {step}: {response:?}");
        }
        deliver(&state, &jobs[0], Ok(StatusCode::CREATED), || {}).await;
        assert!(reserve(&state, &tid).is_empty());
    }
}
