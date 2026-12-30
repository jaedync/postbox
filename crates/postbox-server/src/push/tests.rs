use super::*;
use axum::body::Body;
use postbox_core::{Command, Config, Principal, Target};
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tower::ServiceExt;
use web_push_native::jwt_simple::prelude::{ECDSAP256PublicKeyLike, NoCustomClaims};
use web_push_native::p256::{elliptic_curve::Generate, SecretKey};

const ENDPOINT: &str = "https://fcm.googleapis.com/fcm/send/opaque-device-id";
const SUBJECT: &str = "mailto:admin@example.org";
const AUTH: [u8; 16] = [7; 16];

fn config() -> ConfigKeys {
    let pair = ES256KeyPair::generate();
    ConfigKeys::parse("owner", SUBJECT, &public_key(&pair), &B64::encode_string(&pair.to_bytes())).unwrap()
}

fn subscription(device: &SecretKey) -> Value {
    json!({
        "endpoint": ENDPOINT,
        "p256dh": B64::encode_string(&device.public_key().to_sec1_bytes()),
        "auth_key": B64::encode_string(&AUTH)
    })
}

#[test]
fn config_rejects_incomplete_and_mismatched_keys() {
    let pair = ES256KeyPair::generate();
    let secret = B64::encode_string(&pair.to_bytes());
    let public = public_key(&pair);
    for (owner, subject, key, scalar) in [
        ("", SUBJECT, public.as_str(), secret.as_str()),
        ("owner", "", &public, &secret),
        ("owner", "mailto:invalid", &public, &secret),
        ("owner", "mailto:a@example.org\r\n", &public, &secret),
        ("owner", "http://example.org/contact", &public, &secret),
        ("owner", "https:example.org", &public, &secret),
        ("owner", "https://", &public, &secret),
        ("owner", "https:///contact", &public, &secret),
        ("owner", "https://:443/contact", &public, &secret),
        ("owner", "https://example.org:99999/", &public, &secret),
        ("owner", "https://user@example.org/", &public, &secret),
        ("owner", "https://@example.org/", &public, &secret),
        ("owner", "https://user:info@example.org/", &public, &secret),
        ("owner", "https://example.org\\other", &public, &secret),
        ("owner", "https://example.org/\r\n", &public, &secret),
        ("owner", "https://exa\tmple.org/", &public, &secret),
        ("owner", "https://example.org/a b", &public, &secret),
        ("owner", &format!("https://example.org/{}", "a".repeat(237)), &public, &secret),
        ("owner", SUBJECT, "", &secret),
        ("owner", SUBJECT, &public, ""),
        ("owner", SUBJECT, &public, "not-a-key"),
        ("owner", SUBJECT, &public_key(&ES256KeyPair::generate()), &secret),
    ] {
        assert!(ConfigKeys::parse(owner, subject, key, scalar).is_none());
    }
}

#[test]
fn https_subject_rejects_invalid_octets_before_url_repair() {
    for path in ["%xy", "%", "%a", "%0g", "%f%20", "<contact>", "\"contact\"", "a b", "a\\b", "π", "a|b", "{x}"] {
        assert!(!valid_subject(&format!("https://example.org/{path}")), "{path}");
    }
    assert!(valid_subject("https://example.org/contact%20us?ref=%2F"));
}

#[test]
fn https_contact_is_a_valid_vapid_subject() {
    let pair = ES256KeyPair::generate();
    let secret = B64::encode_string(&pair.to_bytes());
    for subject in [
        "https://example.org",
        "https://example.org:8443/contact",
        &format!("https://example.org/{}", "a".repeat(236)),
    ] {
        let keys = ConfigKeys::parse("owner", subject, &public_key(&pair), &secret).unwrap();
        assert_eq!(keys.subject, subject);
    }
}

#[test]
fn endpoint_allowlist_rejects_authority_and_path_confusion() {
    for url in [ENDPOINT, "https://updates.push.services.mozilla.com/wpush/v2/token-1_", "https://web.push.apple.com/Qwerty123", "https://us-west-2.push.apple.com/Qwerty123", "https://api.web.push.apple.com/3/device/Qwerty-1_"] {
        assert!(endpoint(url).is_some(), "{url}");
    }
    for url in ["http://fcm.googleapis.com/fcm/send/token", "https://localhost/path", "https://[::1]/", "https://fcm.googleapis.com.evil.example/fcm/send/token", "https://fcm.googleapis.com@evil.example/fcm/send/token", "https://fcm.googleapis.com:8443/fcm/send/token", "https://fcm.googleapis.com/fcm/send/../path", "https://fcm.googleapis.com/fcm/send/", "https://fcm.googleapis.com/other", "https://push.apple.com/id", "https://evilpush.apple.com/id", "https://.push.apple.com/id", "https://a..push.apple.com/id", "https://-a.push.apple.com/id", "https://web.push.apple.com.evil.example/id", "https://evil.example%2f.push.apple.com/id", "https://evil.example\\.push.apple.com/id", "https://user@web.push.apple.com/id", "https://web.push.apple.com:8443/id", "https://WEB.push.apple.com/id", "https://web.push.apple.com/%2e%2e", "https://web.push.apple.com/id?x", "https://web.push.apple.com/id#x", "https://web.push.apple.com/id\\more"] {
        assert!(endpoint(url).is_none(), "{url}");
    }
    assert!(endpoint(&format!("{ENDPOINT}{}", "a".repeat(2048))).is_none());
}

struct Fake {
    sent: mpsc::UnboundedSender<Request<Vec<u8>>>,
    status: StatusCode,
}

impl Transport for Fake {
    fn send(&self, req: Request<Vec<u8>>) -> BoxFuture<'_, Result<StatusCode, ()>> {
        Box::pin(async move {
            self.sent.send(req).unwrap();
            Ok(self.status)
        })
    }
}

struct Fixture {
    state: Arc<AppState>,
    human: String,
    agent: String,
    other: String,
    device: SecretKey,
    tid: String,
    sent: mpsc::UnboundedReceiver<Request<Vec<u8>>>,
}

impl Fixture {
    fn new(status: StatusCode) -> Self {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let (_, human) = store.issue_scoped_token("human", "owner", "one", 1).unwrap();
        let (_, other) = store.issue_scoped_token("human", "other", "two", 1).unwrap();
        let (_, agent) = store.issue_scoped_token("agent", "worker", "agent", 1).unwrap();
        let tid = store.create_thread("approval", "Private title", Store::target_any(), [], 1).unwrap().id;
        let mut state = AppState::new(store);
        let (tx, sent) = mpsc::unbounded_channel();
        Arc::get_mut(&mut state).unwrap().push = Some(Service::new(config(), Arc::new(Fake { sent: tx, status })));
        Self { state, human, other, agent, tid, device: SecretKey::generate(), sent }
    }

    async fn req(&self, token: &str, method: &str, path: &str, body: Value) -> (StatusCode, Value) {
        let req = Request::builder().method(method).uri(path)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(Body::from(body.to_string())).unwrap();
        let resp = crate::router(self.state.clone()).oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 65536).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    async fn enroll(&self) -> String {
        let (status, body) = self.req(&self.human, "POST", "/api/push/subscriptions", subscription(&self.device)).await;
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(body.as_object().unwrap().len(), 1);
        body["id"].as_str().unwrap().into()
    }

    async fn ask(&self) {
        for action in ["claim", "ask_human"] {
            let (status, _) = self.req(&self.agent, "POST", &format!("/api/threads/{}/command", self.tid), json!({"action":action})).await;
            assert_eq!(status, StatusCode::OK);
        }
    }

    async fn form(&self, thread_id: Option<&str>, artifact_id: Option<&str>) -> Value {
        let body = json!({
            "kind": "form", "title": "Private question", "artifact_id": artifact_id,
            "thread_id": thread_id, "create_thread": thread_id.is_none() && artifact_id.is_none(),
            "initial_phase": "inbox",
            "payload": { "fields": [{ "type": "confirm", "id": "go", "label": "Proceed?" }] }
        });
        let (status, res) = self.req(&self.agent, "POST", "/api/artifacts", body).await;
        assert_eq!(status, StatusCode::CREATED, "{res}");
        res["artifact"].clone()
    }

    async fn expect_push(&mut self, tid: &str, count: u16) {
        self.drain().await;
        let request = self.sent.try_recv().expect("missing push");
        let body = web_push_native::decrypt(request.into_body(), &self.device, &AUTH).unwrap();
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value, json!({"thread_id": tid, "url": format!("/#thread/{tid}"), "count": count}));
        assert!(self.sent.try_recv().is_err(), "duplicate push");
    }

    async fn drain(&self) {
        let service = self.state.push.as_ref().unwrap();
        let _all = service.outstanding.acquire_many(MAX_OUTSTANDING).await.unwrap();
    }

    /// A device of a person who wants each post of the channel `infra`, with one thread in it. A post waits no time.
    async fn in_channel(status: StatusCode) -> Self {
        let mut f = Self::new(status);
        let service = Arc::get_mut(&mut f.state).unwrap().push.as_mut().unwrap();
        (service.post_delay, service.retry_delays) = (Duration::ZERO, [Duration::ZERO; 2]);
        f.enroll().await;
        f.ok("POST", "/api/channels", json!({"name": "infra"})).await;
        f.ok("PUT", &format!("/api/threads/{}/channel", f.tid), json!({"channel": "infra"})).await;
        f.choose("all").await;
        f
    }

    async fn ok(&self, method: &str, path: &str, body: Value) -> Value {
        let (status, answer) = self.req(&self.human, method, path, body).await;
        assert!(status.is_success(), "{method} {path}: {status} {answer}");
        answer
    }

    async fn choose(&self, push: &str) {
        self.ok("PUT", "/api/channels/infra/view", json!({"push": push})).await;
    }

    async fn post(&self, token: &str, kind: &str) {
        let path = format!("/api/threads/{}/messages", self.tid);
        let (status, _) = self.req(token, "POST", &path, json!({"kind": kind, "body": "private"})).await;
        assert_eq!(status, StatusCode::CREATED);
    }

    /// The pushes since the last look. The tests have one thread: a post that waits no more is sent.
    async fn sent(&mut self) -> Vec<(Value, String)> {
        while !self.state.push.as_ref().unwrap().waiting_posts.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
        self.drain().await;
        std::iter::from_fn(|| self.sent.try_recv().ok())
            .map(|request| {
                let urgency = request.headers()["urgency"].to_str().unwrap().to_string();
                let body = web_push_native::decrypt(request.into_body(), &self.device, &AUTH).unwrap();
                (serde_json::from_slice(&body).unwrap(), urgency)
            })
            .collect()
    }
}

#[tokio::test]
async fn a_channel_sends_each_post_one_time_until_the_person_reads_it() {
    let mut f = Fixture::in_channel(StatusCode::CREATED).await;
    let post = json!({"thread_id": f.tid, "channel": "infra", "url": format!("/channels#/c/infra/t/{}", f.tid), "count": 0});
    let read = format!("/api/threads/{}/read", f.tid);

    f.post(&f.human, "message").await;
    f.post(&f.agent, "progress").await;
    assert_eq!(f.sent().await, [], "an own post and a step of the work send nothing");
    f.post(&f.agent, "message").await;
    assert_eq!(f.sent().await, [(post.clone(), "normal".into())]);
    f.post(&f.agent, "message").await;
    assert_eq!(f.sent().await, [], "the first post is still unread");
    f.ok("POST", &read, json!({})).await;
    assert_eq!(f.sent().await, []);
    let report = json!({"kind": "markdown", "title": "Report", "body": "Private", "thread_id": f.tid});
    let (status, made) = f.req(&f.agent, "POST", "/api/artifacts", report.clone()).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(f.sent().await, [(post, "normal".into())]);
    f.ok("POST", &read, json!({})).await;
    f.ok("POST", &format!("/api/artifacts/{}/read", made["artifact"]["id"].as_str().unwrap()), json!({"artifact_rev": 1})).await;
    let mut again = report;
    again["artifact_id"] = made["artifact"]["id"].clone();
    assert_eq!(f.req(&f.agent, "POST", "/api/artifacts", again).await.0, StatusCode::CREATED);
    assert_eq!(f.sent().await, [], "a new version of a file is not a new post");
}

#[tokio::test]
async fn a_person_chooses_which_posts_of_a_channel_send_a_push() {
    let mut f = Fixture::in_channel(StatusCode::CREATED).await;
    let question = (json!({"thread_id": f.tid, "url": format!("/#thread/{}", f.tid), "count": 1}), "high".to_string());
    f.choose("questions").await;
    f.post(&f.agent, "message").await;
    assert_eq!(f.sent().await, []);
    f.choose("none").await;
    f.ask().await;
    assert_eq!(f.sent().await, [], "this channel sends nothing");

    let (status, _) = f.req(&f.agent, "DELETE", "/api/push/channels", Value::Null).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = f.req(&f.agent, "PUT", "/api/channels/infra/view", json!({"push": "all"})).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    f.ok("DELETE", "/api/push/channels", Value::Null).await;
    assert_eq!(f.ok("GET", "/api/channels", Value::Null).await["views"][0]["push"], "questions");
    f.form(Some(&f.tid), None).await;
    assert_eq!(f.sent().await, [question]);

    // A question has its own push, so the posts around it send none.
    f.choose("all").await;
    f.post(&f.agent, "message").await;
    assert_eq!(f.sent().await, []);
}

/// A post waits for its place, and its thread sends nothing until it has one.
async fn until_posts_are_sent(f: &Fixture) {
    let service = f.state.push.as_ref().unwrap();
    while !service.waiting_posts.lock().unwrap().is_empty() || service.post_slots.available_permits() < MAX_POST_BATCHES as usize {
        tokio::task::yield_now().await;
    }
}

#[tokio::test]
async fn posts_that_wait_for_their_place_do_not_hold_back_a_question() {
    let mut f = Fixture::in_channel(StatusCode::CREATED).await;
    let state = f.state.clone();
    let _busy = state.push.as_ref().unwrap().post_slots.acquire_many(MAX_POST_BATCHES).await.unwrap();
    f.post(&f.agent, "message").await;
    f.ask().await;
    let sent = f.sent().await;
    assert_eq!(sent.iter().map(|(_, urgency)| urgency.as_str()).collect::<Vec<_>>(), ["high"]);
}

#[tokio::test]
async fn a_post_that_is_out_of_date_before_its_send_does_not_silence_the_thread() {
    let mut f = Fixture::in_channel(StatusCode::CREATED).await;
    let state = f.state.clone();
    let service = state.push.as_ref().unwrap();
    let busy = service.post_slots.acquire_many(MAX_POST_BATCHES).await.unwrap();
    f.post(&f.agent, "message").await;
    assert_eq!(f.sent().await, []);
    f.choose("questions").await;
    drop(busy);
    until_posts_are_sent(&f).await;
    assert_eq!(f.sent().await, []);
    f.choose("all").await;
    f.post(&f.agent, "message").await;
    assert_eq!(f.sent().await.len(), 1);
}

/// The first request saved the post and ended before it asked for the push, for example with its connection.
#[tokio::test]
async fn a_second_try_with_a_key_sends_the_push_that_the_first_one_did_not() {
    let mut f = Fixture::in_channel(StatusCode::CREATED).await;
    let post = (format!("/api/threads/{}/messages", f.tid), json!({"kind": "message", "body": "private", "key": "1"}));
    let thread = ("/api/threads".to_string(), json!({"slug": "run", "title": "Run", "body": "private", "key": "1"}));
    for (path, body) in [post, thread] {
        for channel in ["infra", "general"] {
            f.ok("PUT", &format!("/api/channels/{channel}/view"), json!({"push": "questions"})).await;
        }
        assert_eq!(f.req(&f.agent, "POST", &path, body.clone()).await.0, StatusCode::CREATED);
        assert_eq!(f.sent().await, []);
        for channel in ["infra", "general"] {
            f.ok("PUT", &format!("/api/channels/{channel}/view"), json!({"push": "all"})).await;
        }
        for pushes in [1, 0] {
            assert_eq!(f.req(&f.agent, "POST", &path, body.clone()).await.0, StatusCode::OK);
            assert_eq!(f.sent().await.len(), pushes, "{path}");
        }
    }
}

#[tokio::test]
async fn a_post_that_no_device_got_is_sent_with_the_next_one() {
    let mut f = Fixture::in_channel(StatusCode::SERVICE_UNAVAILABLE).await;
    for post in 0..2 {
        f.post(&f.agent, "message").await;
        for one_try in 0..3 {
            let sent = tokio::time::timeout(Duration::from_secs(20), f.sent.recv()).await;
            assert!(sent.is_ok(), "post {post}, try {one_try}");
        }
    }
}

#[tokio::test]
async fn disabled_and_other_humans_cannot_enroll() {
    let mut f = Fixture::new(StatusCode::CREATED);
    for disabled in [false, true] {
        let token = if disabled {
            Arc::get_mut(&mut f.state).unwrap().push = None;
            &f.human
        } else { &f.other };
        let (_, info) = f.req(token, "GET", "/api/push/vapid-public-key", Value::Null).await;
        assert_eq!(info, json!({"enabled":false,"public_key":null}));
        let (status, _) = f.req(token, "POST", "/api/push/subscriptions", subscription(&f.device)).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }
    f.ask().await;
    assert!(f.sent.try_recv().is_err());
}

#[tokio::test]
async fn reject_bad_keys_and_endpoints_without_echoing_inputs() {
    let f = Fixture::new(StatusCode::CREATED);
    for (field, bad) in [("endpoint", "https://example.org/private".to_owned()), ("auth_key", "wrong-key".to_owned()), ("p256dh", B64::encode_string(&[4u8;65])), ("p256dh", "not-valid".to_owned())] {
        let mut input = subscription(&f.device);
        input[field] = json!(bad);
        let (status, body) = f.req(&f.human, "POST", "/api/push/subscriptions", input).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(!body.to_string().contains(&bad));
    }
}

#[tokio::test]
async fn burst_keeps_one_notification_per_pending_request_when_all_workers_are_busy() {
    let mut f = Fixture::new(StatusCode::CREATED);
    f.enroll().await;
    let busy = Arc::clone(&f.state.push.as_ref().unwrap().slots)
        .acquire_many_owned(MAX_BATCHES).await.unwrap();
    let mut expected = std::collections::BTreeSet::new();
    for n in 0..100 {
        f.tid = f.state.store.lock().unwrap()
            .create_thread(&format!("request-{n}"), "Decision", Store::target_any(), [], 1)
            .unwrap().id;
        expected.insert(f.tid.clone());
        f.ask().await;
    }
    assert!(f.sent.try_recv().is_err());
    drop(busy);
    f.drain().await;
    while let Ok(request) = f.sent.try_recv() {
        let body = web_push_native::decrypt(request.into_body(), &f.device, &AUTH).unwrap();
        let payload: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(payload["count"], 100, "count at send time, not enqueue time");
        assert!(expected.remove(payload["thread_id"].as_str().unwrap()));
    }
    assert_eq!(expected.len(), 0, "undelivered pending requests");
}

#[tokio::test]
async fn signed_and_encrypted_only_for_new_human_requests() {
    let mut f = Fixture::new(StatusCode::CREATED);
    assert_eq!(f.enroll().await, f.enroll().await);
    let (status, _) = f.req(&f.agent, "POST", &format!("/api/threads/{}/messages", f.tid), json!({"kind":"comment","body":"private message"})).await;
    assert_eq!(status, StatusCode::CREATED);
    f.drain().await;
    assert!(f.sent.try_recv().is_err());
    f.ask().await;
    f.drain().await;
    let request = f.sent.try_recv().unwrap();
    assert!(f.sent.try_recv().is_err());
    assert_eq!(request.method(), "POST");
    assert_eq!(request.uri(), ENDPOINT);
    assert_eq!(request.headers()["content-encoding"], "aes128gcm");
    assert_eq!(request.headers()["ttl"], "604800");
    let auth = request.headers()["authorization"].to_str().unwrap();
    let (jwt, key) = auth.strip_prefix("vapid t=").unwrap().split_once(", k=").unwrap();
    let config = &f.state.push.as_ref().unwrap().keys;
    assert_eq!(key, config.public);
    let claims = config.pair.public_key().verify_token::<NoCustomClaims>(jwt, None).unwrap();
    assert_eq!(claims.subject.as_deref(), Some(SUBJECT));
    assert_eq!(serde_json::to_value(claims).unwrap()["aud"], "https://fcm.googleapis.com");
    let payload = web_push_native::decrypt(request.into_body(), &f.device, &AUTH).unwrap();
    let value: Value = serde_json::from_slice(&payload).unwrap();
    assert_eq!(value, json!({"thread_id": f.tid, "url": format!("/#thread/{}", f.tid), "count": 1}));
}

#[tokio::test]
async fn inbox_form_notifications_are_bound_to_a_live_artifact_and_revision() {
    let mut f = Fixture::new(StatusCode::CREATED);
    f.enroll().await;
    let first = f.form(None, None).await;
    let tid = first["thread_id"].as_str().unwrap();
    let id = first["id"].as_str().unwrap();
    f.expect_push(tid, 1).await;
    for rev in 2..=4 {
        let revised = f.form(None, Some(id)).await;
        assert_eq!(revised["current_rev"], rev);
        f.expect_push(tid, 1).await;
        let mut store = f.state.store.lock().unwrap();
        assert!(store.reserve_pushes(tid, "owner").unwrap().is_empty());
    }
    // Different form, same thread, same initial server_rev.
    f.form(Some(tid), None).await;
    f.expect_push(tid, 1).await;
    f.form(None, Some(id)).await; // A revision of a superseded form cannot ask again.
    let (status, _) = f.req(&f.agent, "POST", "/api/artifacts", json!({
        "kind":"markdown", "title":"Report", "body":"Private", "thread_id":tid
    })).await;
    assert_eq!(status, StatusCode::CREATED);
    f.drain().await;
    assert!(f.sent.try_recv().is_err());
    f.ask().await;
    f.expect_push(&f.tid.clone(), 1).await; // The report is current, not the old form.
}

#[tokio::test]
async fn queued_forms_skip_answers_and_revisions_that_still_wait_on_the_agent() {
    let mut f = Fixture::new(StatusCode::CREATED);
    f.enroll().await;
    let busy = Arc::clone(&f.state.push.as_ref().unwrap().slots)
        .acquire_many_owned(MAX_BATCHES).await.unwrap();
    let form = f.form(None, None).await;
    let tid = form["thread_id"].as_str().unwrap();
    let id = form["id"].as_str().unwrap();
    let (status, _) = f.req(&f.human, "POST", &format!("/api/artifacts/{id}/answers"), json!({
        "server_rev":0, "artifact_rev":1, "answers":{"go":true}
    })).await;
    assert_eq!(status, StatusCode::OK);
    drop(busy);
    f.drain().await;
    assert!(f.sent.try_recv().is_err());
    f.form(None, Some(id)).await;
    f.drain().await;
    let thread = f.state.store.lock().unwrap().get_thread(tid).unwrap();
    assert!(matches!(thread.record.state, postbox_core::ThreadState::WaitingAgent { .. }));
    assert!(!thread.record.approval.pending);
    assert_eq!(thread.delivery.unwrap().stage, postbox_store::DeliveryStage::WaitingHuman);
    assert!(f.sent.try_recv().is_err());
    f.ask().await;
    f.expect_push(&f.tid.clone(), 1).await;
}

#[tokio::test]
async fn count_includes_each_current_request_once_and_skips_snoozed_settled_and_trashed() {
    let mut f = Fixture::new(StatusCode::CREATED);
    f.enroll().await;
    let busy = Arc::clone(&f.state.push.as_ref().unwrap().slots)
        .acquire_many_owned(MAX_BATCHES).await.unwrap();
    for action in ["trash", "snooze", "settle"] {
        let form = f.form(None, None).await;
        let tid = form["thread_id"].as_str().unwrap();
        let mut store = f.state.store.lock().unwrap();
        let principal = Principal::Human { id: "owner".into() };
        let command = match action {
            "snooze" => Command::HumanSnooze { principal: principal.clone(), wake_at: now_secs() + 3600 },
            "settle" => Command::HumanSettle { principal: principal.clone() },
            _ => {
                store.trash_thread(tid, "owner", now_secs(), 3600).unwrap();
                continue;
            }
        };
        store.apply_command(tid, &command, &principal, now_secs()).unwrap();
    }
    let active = f.form(None, None).await;
    let tid = active["thread_id"].as_str().unwrap();
    f.form(None, active["id"].as_str()).await;
    drop(busy);
    f.expect_push(tid, 1).await;
    f.ask().await;
    f.expect_push(&f.tid.clone(), 2).await;
    let scoped = f.form(Some(&f.tid), None).await;
    f.expect_push(&f.tid.clone(), 2).await;
    f.form(None, scoped["id"].as_str()).await;
    f.expect_push(&f.tid.clone(), 2).await;
}

#[tokio::test]
async fn overlapping_gate_and_form_coalesce_but_a_new_gate_can_ask_again() {
    let mut f = Fixture::new(StatusCode::CREATED);
    let tid = f.tid.clone();
    f.enroll().await;
    let busy = Arc::clone(&f.state.push.as_ref().unwrap().slots)
        .acquire_many_owned(MAX_BATCHES).await.unwrap();
    f.ask().await;
    f.form(Some(&tid), None).await;
    drop(busy);
    f.expect_push(&tid, 1).await;

    let human = Principal::Human { id: "owner".into() };
    let handoff = Command::HumanHandoff { principal: human.clone(), next_target: Target::Any };
    f.state.store.lock().unwrap().apply_command(&tid, &handoff, &human, now_secs()).unwrap();
    f.ask().await;
    f.expect_push(&tid, 1).await;
}

#[tokio::test]
async fn an_old_form_edit_cannot_notify_a_new_device_about_an_unrelated_gate() {
    let mut f = Fixture::new(StatusCode::CREATED);
    f.ask().await;
    let old = f.form(Some(&f.tid), None).await;
    f.form(Some(&f.tid), None).await;
    f.enroll().await;
    // The gate still selects the newer form even though this edit is more recent.
    f.form(None, old["id"].as_str()).await;
    f.drain().await;
    assert!(f.sent.try_recv().is_err());
}

#[tokio::test]
async fn encrypted_badge_count_saturates_at_999_requests() {
    let mut f = Fixture::new(StatusCode::CREATED);
    f.enroll().await;
    {
        let mut store = f.state.store.lock().unwrap();
        let agent = Principal::Agent { id: "worker".into() };
        for n in 0..999 {
            let t = store.create_thread(&format!("task-{n}"), "Task", Store::target_any(), [], 1).unwrap();
            store.apply_command(&t.id, &Command::AgentClaim { agent: "worker".into() }, &agent, 1).unwrap();
            store.apply_command(&t.id, &Command::AgentAskHuman { agent: "worker".into() }, &agent, 1).unwrap();
        }
    }
    f.ask().await;
    f.expect_push(&f.tid.clone(), 999).await;
}

#[tokio::test]
async fn gone_expires_but_failure_does_not_duplicate_or_drop_subscription() {
    for status in [StatusCode::NOT_FOUND, StatusCode::GONE, StatusCode::TOO_MANY_REQUESTS, StatusCode::INTERNAL_SERVER_ERROR] {
        let mut f = Fixture::new(status);
        let id = f.enroll().await;
        f.ask().await;
        f.drain().await;
        assert!(f.sent.try_recv().is_ok());
        {
            let mut store = f.state.store.lock().unwrap();
            assert!(store.reserve_pushes(&f.tid, "owner").unwrap().is_empty());
        }
        let path = format!("/api/push/subscriptions/{id}");
        let (result, _) = f.req(&f.human, "DELETE", &path, Value::Null).await;
        assert_eq!(result, if matches!(status, StatusCode::NOT_FOUND | StatusCode::GONE) { StatusCode::NOT_FOUND } else { StatusCode::OK });
    }
}

#[tokio::test]
async fn duplicate_events_same_second_reasks_and_stale_jobs() {
    let f = Fixture::new(StatusCode::CREATED);
    f.enroll().await;
    let mut store = f.state.store.lock().unwrap();
    let human = Principal::Human { id: "owner".into() };
    let agent = Principal::Agent { id: "worker".into() };
    let mut old = Vec::new();
    let at = now_secs();
    for iteration in 0..8 {
        if iteration != 0 {
            store.apply_command(&f.tid, &Command::HumanHandoff { principal: human.clone(), next_target: Target::Any }, &human, at).unwrap();
        }
        store.apply_command(&f.tid, &Command::AgentClaim { agent: "worker".into() }, &agent, at).unwrap();
        assert!(store.reserve_pushes(&f.tid, "owner").unwrap().is_empty());
        store.apply_command(&f.tid, &Command::AgentAskHuman { agent: "worker".into() }, &agent, at).unwrap();
        assert!(store.reserve_pushes(&f.tid, "other").unwrap().is_empty());
        let mut jobs = store.reserve_pushes(&f.tid, "owner").unwrap();
        assert_eq!(jobs.len(), 1);
        let job = jobs.pop().unwrap();
        assert!(store.push_target(&job).unwrap().is_some());
        assert!(store.reserve_pushes(&f.tid, "owner").unwrap().is_empty());
        for previous in old.iter().rev() {
            assert!(store.push_target(previous).unwrap().is_none());
        }
        old.push(job);
        store.apply_command(&f.tid, &Command::HumanApprove { principal: human.clone() }, &human, at).unwrap();
        assert!(store.push_target(old.last().unwrap()).unwrap().is_none());
    }
}

#[tokio::test]
async fn revocation_or_decision_before_worker_runs_cancels_delivery() {
    for revoke in [true, false] {
        let mut f = Fixture::new(StatusCode::CREATED);
        f.enroll().await;
        // The worker waits for a slot, so the decision comes before the delivery in each run.
        let slots = Arc::clone(&f.state.push.as_ref().unwrap().slots);
        let worker_paused = slots.acquire_many(MAX_BATCHES).await.unwrap();
        f.ask().await;
        {
            let mut store = f.state.store.lock().unwrap();
            if revoke {
                let id = store.authenticate_scoped(&f.human).unwrap().id;
                store.revoke_token(&id, now_secs()).unwrap();
            } else {
                let human = Principal::Human { id: "owner".into() };
                store.apply_command(&f.tid, &Command::HumanApprove { principal: human.clone() }, &human, now_secs()).unwrap();
            }
        }
        drop(worker_paused);
        f.drain().await;
        assert!(f.sent.try_recv().is_err());
    }
}

#[tokio::test]
async fn cookie_enrollment_requires_same_origin_proof() {
    let f = Fixture::new(StatusCode::CREATED);
    for (site, expected) in [("cross-site", StatusCode::FORBIDDEN), ("same-origin", StatusCode::CREATED)] {
        let req = Request::builder().method("POST").uri("/api/push/subscriptions")
            .header("cookie", format!("postbox_session={}", f.human))
            .header("sec-fetch-site", site)
            .header("content-type", "application/json")
            .body(Body::from(subscription(&f.device).to_string())).unwrap();
        let resp = crate::router(f.state.clone()).oneshot(req).await.unwrap();
        assert_eq!(resp.status(), expected, "{site}");
    }
}

#[tokio::test]
async fn transport_error_and_disabled_service_send_nothing_twice() {
    struct Broken(mpsc::UnboundedSender<()>);
    impl Transport for Broken {
        fn send(&self, _req: Request<Vec<u8>>) -> BoxFuture<'_, Result<StatusCode, ()>> {
            Box::pin(async move {
                self.0.send(()).unwrap();
                Err(())
            })
        }
    }
    let mut f = Fixture::new(StatusCode::CREATED);
    let id = f.enroll().await;
    let (tx, mut calls) = mpsc::unbounded_channel();
    Arc::get_mut(&mut f.state).unwrap().push.as_mut().unwrap().transport = Arc::new(Broken(tx));
    f.ask().await;
    f.drain().await;
    assert!(calls.try_recv().is_ok());
    assert!(calls.try_recv().is_err());
    // The subscription stays after a transport error, and the same request is not sent again.
    let service = f.state.push.as_ref().unwrap();
    service.notify(&f.state, &mut f.state.store.lock().unwrap(), Trigger::AskHuman(&f.tid));
    f.drain().await;
    assert!(calls.try_recv().is_err());
    let (status, _) = f.req(&f.human, "DELETE", &format!("/api/push/subscriptions/{id}"), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn r1_m1_expired_human_token_cannot_enroll_via_service_or_receive_delivery() {
    let mut f = Fixture::new(StatusCode::CREATED);
    let now = now_secs();

    // 1. Service::may_enroll must reject an expired unrevoked human token.
    let expired_tok = postbox_store::StoredToken {
        id: "tok-expired".into(),
        scope: "human".into(),
        principal_id: "owner".into(),
        handle: None,
        label: "expired".into(),
        created_at: now.saturating_sub(120),
        revoked_at: None,
        expires_at: Some(now.saturating_sub(5)),
    };
    assert!(
        !f.state.push.as_ref().unwrap().may_enroll(&expired_tok),
        "M1: Service::may_enroll must return false for expired human token"
    );

    // 2. Expiring a backing human token before delivery cancels delivery without revoking.
    let short_exp = now + 2;
    let short_human = {
        let mut store = f.state.store.lock().unwrap();
        let (_, secret) = store
            .issue_scoped_token_with_expiry("human", "owner", "short-push", now, Some(short_exp))
            .unwrap();
        secret
    };
    let (status, _) = f
        .req(&short_human, "POST", "/api/push/subscriptions", subscription(&f.device))
        .await;
    assert_eq!(status, StatusCode::CREATED);

    let slots = Arc::clone(&f.state.push.as_ref().unwrap().slots);
    let worker_paused = slots.acquire_many(MAX_BATCHES).await.unwrap();
    f.ask().await;
    while now_secs() < short_exp {
        tokio::task::yield_now().await;
    }
    drop(worker_paused);
    f.drain().await;
    assert!(
        f.sent.try_recv().is_err(),
        "M1: expired human token must not receive web push delivery"
    );
}
