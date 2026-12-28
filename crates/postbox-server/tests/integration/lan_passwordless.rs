//! Passwordless LAN access and atomic password changes on local servers and hubs.

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, HeaderMap, Request, StatusCode};
use postbox_core::Config;
use postbox_server::{router, AppState, ServerMode};
use postbox_store::{hash_password, Store};
use serde_json::{json, Value};
use tower::ServiceExt;

const LAN_IP: &str = "192.168.1.23";
const HOST: &str = "192.168.1.10:7740";
const ORIGIN: &str = "http://192.168.1.10:7740";
const LAN_SESSION: &str = "/api/auth/lan-session";

struct Reply {
    status: StatusCode,
    headers: HeaderMap,
    text: String,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_str(&self.text).unwrap_or(Value::Null)
    }

    fn session_cookie(&self) -> Option<String> {
        let raw = self.headers.get(header::SET_COOKIE)?.to_str().ok()?;
        Some(raw.split(';').next()?.to_string())
    }
}

/// One request of a client. The defaults are a same-origin browser on the LAN.
#[derive(Clone)]
struct Client {
    peer: Option<IpAddr>,
    headers: Vec<(String, String)>,
}

impl Client {
    fn from_peer(peer: Option<&str>) -> Self {
        Self {
            peer: peer.map(|ip| ip.parse().expect("peer ip")),
            headers: vec![
                ("host".into(), HOST.into()),
                ("origin".into(), ORIGIN.into()),
            ],
        }
    }

    fn lan() -> Self {
        Self::from_peer(Some(LAN_IP))
    }

    fn with(&self, name: &str, value: &str) -> Self {
        let mut next = self.without(name);
        next.headers.push((name.into(), value.into()));
        next
    }

    fn without(&self, name: &str) -> Self {
        let mut next = self.clone();
        next.headers.retain(|(known, _)| known != name);
        next
    }

    async fn send(&self, app: &axum::Router, method: &str, uri: &str, body: Option<Value>) -> Reply {
        let mut builder = Request::builder().method(method).uri(uri);
        for (name, value) in &self.headers {
            builder = builder.header(name.as_str(), value.as_str());
        }
        let payload = match body {
            Some(json) => {
                builder = builder.header(header::CONTENT_TYPE, "application/json");
                Body::from(json.to_string())
            }
            None => Body::empty(),
        };
        let mut req = builder.body(payload).expect("build request");
        if let Some(ip) = self.peer {
            req.extensions_mut()
                .insert(ConnectInfo(SocketAddr::from((ip, 50123))));
        }
        let resp = app.clone().oneshot(req).await.expect("oneshot");
        let (parts, body) = resp.into_parts();
        let bytes = axum::body::to_bytes(body, 4 * 1024 * 1024).await.expect("body");
        Reply {
            status: parts.status,
            headers: parts.headers,
            text: String::from_utf8_lossy(&bytes).into_owned(),
        }
    }

    async fn lan_session(&self, app: &axum::Router) -> Reply {
        self.send(app, "POST", LAN_SESSION, None).await
    }

    /// Open the workspace like a browser: mint a session and keep its cookie.
    async fn signed_in(&self, app: &axum::Router) -> Self {
        let reply = self.lan_session(app).await;
        assert_eq!(reply.status, StatusCode::OK, "lan-session: {}", reply.text);
        self.with("cookie", &reply.session_cookie().expect("session cookie"))
    }
}

fn state_of(mode: ServerMode) -> Arc<AppState> {
    let store = Store::open_in_memory(Config::default()).expect("open store");
    AppState::new_with_config(store, mode, None)
}

fn is_workspace(reply: &Reply) -> bool {
    reply.status == StatusCode::OK
        && reply.text.contains("workspace-pane")
        && !reply.text.contains("signin-form")
}

fn is_landing(reply: &Reply) -> bool {
    reply.status == StatusCode::OK && reply.text.contains("signin-form")
}

#[tokio::test]
async fn local_mode_opens_the_workspace_for_direct_lan_peers_only() {
    let app = router(state_of(ServerMode::Local));

    for ip in ["127.0.0.1", "::1", LAN_IP, "10.4.0.9", "172.31.255.1", "100.100.3.4", "::ffff:192.168.1.5", "fe80::1", "fd12::9"] {
        let reply = Client::from_peer(Some(ip)).send(&app, "GET", "/", None).await;
        assert!(is_workspace(&reply), "{ip} must get the workspace");
    }
    for ip in [Some("203.0.113.9"), Some("172.32.0.1"), Some("100.128.0.1"), Some("2001:db8::1"), Some("::ffff:8.8.8.8"), Some("0.0.0.0"), None] {
        let client = Client::from_peer(ip);
        let reply = client.send(&app, "GET", "/", None).await;
        assert!(is_landing(&reply), "{ip:?} must get the sign-in page");
        assert_eq!(client.lan_session(&app).await.status, StatusCode::FORBIDDEN, "{ip:?}");
    }
    for name in ["x-forwarded-for", "forwarded", "x-real-ip", "cf-connecting-ip", "true-client-ip", "x-forwarded-host", "x-forwarded-proto", "via"] {
        let client = Client::from_peer(Some("127.0.0.1")).with(name, "192.168.1.4");
        let reply = client.send(&app, "GET", "/", None).await;
        assert!(is_landing(&reply), "a proxied request with {name} must get the sign-in page");
        assert_eq!(client.lan_session(&app).await.status, StatusCode::FORBIDDEN, "{name}");
    }

    // The files of the release follow the same rule as the page.
    let page = Client::lan().send(&app, "GET", "/", None).await;
    let start = page.text.find("./ui/").expect("release address") + 1;
    let path: String = page.text[start..].chars().take_while(|c| *c != '"').collect();
    assert_eq!(Client::lan().send(&app, "GET", &path, None).await.status, StatusCode::OK);
    assert_eq!(
        Client::from_peer(Some("203.0.113.9")).send(&app, "GET", &path, None).await.status,
        StatusCode::UNAUTHORIZED
    );
}

/// DNS rebinding: a page of the internet points its own name at a LAN address, so `Origin` and
/// `Host` agree. The hub must refuse names that are not names of the LAN.
#[tokio::test]
async fn lan_session_refuses_a_rebound_public_host_name() {
    let app = router(state_of(ServerMode::Local));
    for host in ["evil.example:7740", "192.168.1.10.evil.example", "local.evil.example", ""] {
        let client = Client::lan()
            .with("host", host)
            .with("origin", &format!("http://{host}"))
            .with("sec-fetch-site", "same-origin");
        assert_eq!(client.lan_session(&app).await.status, StatusCode::FORBIDDEN, "host {host:?}");
        assert!(is_landing(&client.send(&app, "GET", "/", None).await), "host {host:?}");
    }
    for host in ["localhost:7740", "[::1]:7740", "homeserver:7740", "homeserver.local:7740", "box.tail1234.ts.net", "10.0.0.4"] {
        let client = Client::lan().with("host", host).with("origin", &format!("http://{host}"));
        assert_eq!(client.lan_session(&app).await.status, StatusCode::OK, "host {host:?}");
    }
}

#[tokio::test]
async fn lan_session_is_a_real_human_session() {
    let app = router(state_of(ServerMode::Local));
    let reply = Client::lan().lan_session(&app).await;
    assert_eq!(reply.status, StatusCode::OK, "{}", reply.text);
    assert_eq!(reply.json(), json!({ "ok": true, "passwordless": true, "configured": false }));
    let cookie = reply.headers.get(header::SET_COOKIE).unwrap().to_str().unwrap();
    assert!(cookie.starts_with("postbox_session=pbx_"), "{cookie}");
    assert!(cookie.contains("HttpOnly") && cookie.contains("SameSite=Lax") && !cookie.contains("Secure"));
    assert_eq!(reply.headers.get(header::CACHE_CONTROL).unwrap(), "no-store");

    let owner = Client::lan().with("cookie", &reply.session_cookie().unwrap());
    let me = owner.send(&app, "GET", "/api/me", None).await;
    assert_eq!((me.status, me.json()["via"].clone()), (StatusCode::OK, json!("human")));
    assert_eq!(owner.send(&app, "POST", "/api/events/ticket", Some(json!({}))).await.status, StatusCode::OK);
    // The session is a cookie session, so its writes keep the CSRF check.
    let foreign = owner.with("origin", "https://evil.example");
    let write = json!({ "slug": "t", "title": "T" });
    assert_eq!(foreign.send(&app, "POST", "/api/threads", Some(write)).await.status, StatusCode::FORBIDDEN);
    // Without the cookie nothing changed for the rest of the API.
    assert_eq!(Client::lan().send(&app, "GET", "/api/threads", None).await.status, StatusCode::UNAUTHORIZED);
}

/// The browser cannot read its `HttpOnly` cookie, so the page says when it has no session.
#[tokio::test]
async fn the_workspace_says_when_the_browser_has_no_session() {
    const NO_SESSION: &str = "data-session=\"none\"";
    let app = router(state_of(ServerMode::Local));
    let cold = Client::lan();
    for client in [&cold, &cold.with("cookie", "postbox_session=pbx_ended")] {
        let page = client.send(&app, "GET", "/", None).await;
        assert!(is_workspace(&page));
        assert_eq!(page.text.matches(NO_SESSION).count(), 1);
        assert_eq!(page.headers.get(header::CACHE_CONTROL).unwrap(), "no-store");
        assert!(page.headers.get(header::SET_COOKIE).is_none(), "a GET never opens a session");
    }
    let page = cold.signed_in(&app).await.send(&app, "GET", "/", None).await;
    assert!(is_workspace(&page));
    assert!(!page.text.contains("data-session"), "a page with a session says nothing about it");
    let landing = Client::from_peer(Some("203.0.113.9")).send(&app, "GET", "/", None).await;
    assert!(is_landing(&landing) && !landing.text.contains("data-session=\""));
}

/// A link to a private artifact is often the first page of a browser. After its session ends, the browser
/// asks for a new one only after a `401`, so a read without a valid session must never answer with `403`.
#[tokio::test]
async fn a_cold_browser_reads_a_private_artifact_after_one_lan_session() {
    let app = router(state_of(ServerMode::Local));
    let owner = Client::lan().signed_in(&app).await;
    let made = owner
        .send(&app, "POST", "/api/artifacts", Some(json!({
            "title": "Release gate",
            "kind": "form",
            "payload": { "fields": [{ "id": "go", "type": "confirm", "label": "Ship it?" }] },
        })))
        .await;
    assert_eq!(made.status, StatusCode::CREATED, "{}", made.text);
    let id = made.json()["artifact"]["id"].as_str().expect("artifact id").to_string();

    let link = Client::lan().send(&app, "GET", &format!("/a/{id}"), None).await;
    assert_eq!(link.status, StatusCode::FOUND);
    assert_eq!(link.headers.get(header::LOCATION).unwrap(), &format!("/?artifact={id}"));

    let reads = ["", "/revisions", "/export", "/comments", "/answers", "/card"]
        .map(|part| format!("/api/artifacts/{id}{part}"));
    let cold = Client::lan();
    let ended = cold.with("cookie", "postbox_session=pbx_ended");
    for client in [&cold, &ended] {
        for read in &reads {
            let reply = client.send(&app, "GET", read, None).await;
            assert_eq!(reply.status, StatusCode::UNAUTHORIZED, "{read}: {}", reply.text);
        }
        let signed_in = client.signed_in(&app).await;
        for read in &reads {
            let reply = signed_in.send(&app, "GET", read, None).await;
            assert_eq!(reply.status, StatusCode::OK, "{read}: {}", reply.text);
        }
    }
}

#[tokio::test]
async fn lan_session_refuses_tokens_agents_and_cross_site_pages() {
    let store = Store::open_in_memory(Config::default()).unwrap();
    let state = AppState::new_with_config(store, ServerMode::Local, None);
    let tokens: Vec<(String, String)> = {
        let mut store = state.store.lock().unwrap();
        ["human", "agent", "read", "keep", "relay"]
            .iter()
            .map(|scope| {
                let (_, raw) = store.issue_scoped_token(scope, "someone", scope, 100).unwrap();
                (scope.to_string(), raw)
            })
            .collect()
    };
    let app = router(state.clone());
    for (scope, raw) in &tokens {
        let bearer = Client::lan().with("authorization", &format!("Bearer {raw}"));
        let reply = bearer.lan_session(&app).await;
        assert_eq!(reply.status, StatusCode::FORBIDDEN, "{scope} bearer");
        assert!(reply.session_cookie().is_none());
        if scope != "human" {
            let cookie = Client::lan().with("cookie", &format!("postbox_session={raw}"));
            assert_eq!(cookie.lan_session(&app).await.status, StatusCode::FORBIDDEN, "{scope} cookie");
        }
    }

    let refused = [
        ("cross-origin", Client::lan().with("origin", "https://evil.example")),
        ("null origin", Client::lan().with("origin", "null")),
        ("another port", Client::lan().with("origin", "http://192.168.1.10:9999")),
        ("cross-site", Client::lan().with("sec-fetch-site", "cross-site")),
        ("same-site", Client::lan().with("sec-fetch-site", "same-site")),
        ("no same-origin proof", Client::lan().without("origin")),
    ];
    for (why, client) in refused {
        let reply = client.lan_session(&app).await;
        assert_eq!(reply.status, StatusCode::FORBIDDEN, "{why}");
        assert!(reply.session_cookie().is_none(), "{why}");
    }
    assert_eq!(state.store.lock().unwrap().list_tokens().unwrap().len(), tokens.len());
}

#[tokio::test]
async fn hub_mode_stays_closed_unless_the_operator_opts_in() {
    // Default Hub: fail closed for every peer (PB-BV02).
    let app = router(state_of(ServerMode::Hub));
    for ip in ["127.0.0.1", LAN_IP] {
        let client = Client::from_peer(Some(ip));
        assert!(is_landing(&client.send(&app, "GET", "/", None).await));
        assert_eq!(client.lan_session(&app).await.status, StatusCode::FORBIDDEN);
    }
    let login = Client::lan().send(&app, "POST", "/api/auth/login", Some(json!({ "password": "postbox" }))).await;
    assert_eq!(login.status, StatusCode::SERVICE_UNAVAILABLE);

    // The hub flag enables LAN access but does not grant proxy trust.
    let store = Store::open_in_memory(Config::default()).unwrap();
    let app = router(AppState::new_with_lan_access(store, ServerMode::Hub, None, true));
    assert!(is_workspace(&Client::lan().send(&app, "GET", "/", None).await));
    let proxied = Client::from_peer(Some("127.0.0.1")).with("x-forwarded-for", LAN_IP);
    assert!(is_landing(&proxied.send(&app, "GET", "/", None).await));
    assert_eq!(proxied.lan_session(&app).await.status, StatusCode::FORBIDDEN);

    let owner = Client::lan().signed_in(&app).await;
    let status = owner.send(&app, "GET", "/api/auth/password/status", None).await.json();
    assert_eq!(status["passwordless_lan"], true);
    assert_eq!(status["can_remove_password"], false);
    let set = owner.send(&app, "POST", "/api/auth/password", Some(json!({ "new_password": "hub-secret-1" }))).await;
    assert_eq!(set.status, StatusCode::OK, "{}", set.text);
    let status = owner.send(&app, "GET", "/api/auth/password/status", None).await.json();
    assert_eq!(status["can_remove_password"], true);
    assert_eq!(Client::lan().lan_session(&app).await.status, StatusCode::FORBIDDEN);
    let removed = owner
        .send(&app, "POST", "/api/auth/password/remove", Some(json!({ "current_password": "hub-secret-1" })))
        .await;
    assert_eq!(removed.status, StatusCode::OK);
    assert_eq!(Client::lan().lan_session(&app).await.status, StatusCode::OK);
}

fn proxy_hub() -> axum::Router {
    let policy = postbox_server::lan_access::LanPolicy::parse(
        Some("172.21.0.0/24,2001:db8::2"), Some("postbox.example.com"),
    ).unwrap();
    let store = Store::open_in_memory(Config::default()).unwrap();
    router(AppState::new_with_lan_policy(store, ServerMode::Hub, None, true, policy))
}

fn proxied(peer: Option<&str>) -> Client {
    Client::from_peer(peer)
        .with("host", "postbox.example.com")
        .with("origin", "https://postbox.example.com")
        .with("via", "1.1 testproxy")
        .with("x-forwarded-for", "100.64.0.10")
        .with("x-forwarded-proto", "https")
}

#[tokio::test]
async fn trusted_proxy_uses_the_last_client_and_sets_secure_cookies() {
    let app = proxy_hub();
    for peer in ["172.21.0.2", "::ffff:172.21.0.2", "2001:db8::2"] {
        for ip in ["100.64.0.10", "fd7a:115c:a1e0::1", "unknown, 203.0.113.5, 100.64.0.10"] {
            let client = proxied(Some(peer)).with("x-forwarded-for", ip)
                .with("x-forwarded-host", "POSTBOX.Example.com.:443");
            assert!(is_workspace(&client.send(&app, "GET", "/", None).await));
            let reply = client.lan_session(&app).await;
            assert_eq!(reply.status, StatusCode::OK);
            assert!(reply.headers[header::SET_COOKIE].to_str().unwrap().contains("; Secure"));
        }
    }
    let client = proxied(Some("172.21.0.2"));
    let owner = client.signed_in(&app).await;
    let set = owner.send(&app, "POST", "/api/auth/password", Some(json!({"new_password": "hub-secret-2"}))).await;
    assert_eq!(set.status, StatusCode::OK);
    assert_eq!(client.lan_session(&app).await.status, StatusCode::FORBIDDEN);
    let login = client.send(&app, "POST", "/api/auth/login", Some(json!({"password": "hub-secret-2"}))).await;
    assert_eq!(login.status, StatusCode::OK);
    assert!(login.headers[header::SET_COOKIE].to_str().unwrap().contains("; Secure"));
    let logout = owner.send(&app, "POST", "/api/auth/logout", None).await;
    assert_eq!(logout.status, StatusCode::OK);
    assert!(logout.headers[header::SET_COOKIE].to_str().unwrap().contains("; Secure"));
}

#[tokio::test]
async fn ordinary_proxy_trust_secures_login_but_does_not_grant_lan_access() {
    // Isolate process-wide configuration from the other integration tests.
    let peer = "172.21.0.2";
    if std::env::var("POSTBOX_TRUST_PROXY_CIDRS").as_deref() != Ok(peer) {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .env_clear().env("POSTBOX_TRUST_PROXY_CIDRS", peer)
            .arg("ordinary_proxy_trust_secures_login_but_does_not_grant_lan_access")
            .output().unwrap();
        assert!(output.status.success());
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
        return;
    }
    let state = state_of(ServerMode::Local);
    let app = router(state.clone());
    let client = proxied(Some(peer)).with("host", HOST).with("origin", ORIGIN);
    assert_eq!(client.lan_session(&app).await.status, StatusCode::FORBIDDEN);
    state.store.lock().unwrap().set_password("test-login", 1).unwrap();
    let login = client.send(&app, "POST", "/api/auth/login", Some(json!({"password": "test-login"}))).await;
    assert_eq!(login.status, StatusCode::OK);
    assert!(login.headers[header::SET_COOKIE].to_str().unwrap().contains("; Secure"));
}

#[tokio::test]
async fn proxy_https_default_port_matches_the_browser_origin() {
    let app = proxy_hub();
    let client = proxied(Some("172.21.0.2"))
        .with("host", "postbox.example.com:443")
        .with("x-forwarded-host", "postbox.example.com:443");
    let owner = client.signed_in(&app).await;
    let write = async |who: &Client| { who.send(&app, "POST", "/api/events/ticket", Some(json!({}))).await.status };
    assert_eq!(write(&owner).await, StatusCode::OK);
    assert_eq!(write(&owner.without("origin").with("referer", "https://postbox.example.com/")).await, StatusCode::OK);
    for other in ["http://postbox.example.com", "https://postbox.example.com:8443"] {
        assert_eq!(write(&owner.with("origin", other)).await, StatusCode::FORBIDDEN);
    }
    let untrusted = Client::lan().with("host", "nas.local:443").with("origin", "https://nas.local");
    assert_eq!(untrusted.lan_session(&app).await.status, StatusCode::FORBIDDEN);
}

async fn assert_proxy_refused(app: &axum::Router, client: &Client) {
    let reply = client.lan_session(app).await;
    assert_eq!(reply.status, StatusCode::FORBIDDEN, "{:?}", client.headers);
    assert!(reply.session_cookie().is_none());
    assert!(is_landing(&client.send(app, "GET", "/", None).await));
}

#[tokio::test]
async fn proxy_requires_a_bare_address_in_the_final_field() {
    let app = proxy_hub();
    let client = proxied(Some("172.21.0.2"));
    for last in ["unknown", "198.51.100.9:54321", "", " "] {
        let single = client.with("x-forwarded-for", &format!("100.64.0.10, {last}"));
        assert_proxy_refused(&app, &single).await;
        let mut split = client.clone();
        split.headers.push(("x-forwarded-for".into(), last.into()));
        assert_proxy_refused(&app, &split).await;
    }
    let mut accepted = client.with("x-forwarded-for", "unknown");
    accepted.headers.push(("x-forwarded-for".into(), " 100.64.0.10 ".into()));
    assert_eq!(accepted.lan_session(&app).await.status, StatusCode::OK);
}

#[tokio::test]
async fn bracketed_hosts_must_be_lan_ipv6_addresses() {
    let app = proxy_hub();
    // Use Fetch Metadata so that Origin parsing cannot reject the request before the LAN check.
    let browser = proxied(Some("172.21.0.2"))
        .without("origin")
        .with("sec-fetch-site", "same-origin");
    for host in [
        "[]",
        "[invalid]",
        "[2001:db8::1%25eth0]",
        "a[b]",
        "[127.0.0.1]",
        "[2001:db8::1]",
    ] {
        let client = browser.with("host", host).with("x-forwarded-host", host);
        assert_proxy_refused(&app, &client).await;
    }
    for host in ["[::1]", "[fd7a:115c:a1e0::1]"] {
        let client = browser.with("host", host).with("x-forwarded-host", host);
        assert!(is_workspace(&client.send(&app, "GET", "/", None).await), "{host}");
        client.signed_in(&app).await;
    }
}

#[tokio::test]
async fn proxy_rejects_user_info_and_invalid_ports_in_either_host() {
    let app = proxy_hub();
    let client = proxied(Some("172.21.0.2"));
    for raw in [
        "postbox.example.com.evil@postbox.example.com:443",
        "postbox.example.com:", "postbox.example.com:0", "postbox.example.com:+443",
        "postbox.example.com:65536", "postbox.example.com:443:443",
    ] {
        assert_proxy_refused(&app, &client.with("x-forwarded-host", raw)).await;
        let original = client.with("host", raw).without("origin").with("sec-fetch-site", "same-origin");
        assert_proxy_refused(&app, &original).await;
    }
}

#[tokio::test]
async fn proxy_cannot_fall_back_to_direct_lan_access() {
    let app = proxy_hub();
    for ip in ["172.21.0.2", "::ffff:172.21.0.2"] {
        assert_proxy_refused(&app, &Client::from_peer(Some(ip))).await;
    }
    assert_eq!(Client::lan().lan_session(&app).await.status, StatusCode::OK);
}

#[tokio::test]
async fn proxy_checks_apply_to_both_workspace_and_lan_session() {
    let app = proxy_hub();
    let client = proxied(Some("172.21.0.2"));
    let mut split = client.clone();
    split.headers.push(("x-forwarded-for".into(), "198.51.100.9, unknown".into()));
    let mut duplicate = client.with("x-forwarded-host", "postbox.example.com");
    duplicate.headers.push(("x-forwarded-host".into(), "other.example.com".into()));
    for refused in [
        proxied(None), proxied(Some("172.21.1.2")), proxied(Some("127.0.0.1")),
        client.without("x-forwarded-for").with("x-real-ip", LAN_IP),
        client.with("x-forwarded-for", "unknown"),
        client.with("x-forwarded-for", "203.0.113.5"),
        client.with("x-forwarded-for", "100.64.0.10, 198.51.100.9"), split,
        client.with("host", "other.example.com").with("origin", "https://other.example.com"),
        client.with("x-forwarded-host", "other.example.com"), duplicate,
        client.with("x-forwarded-host", "postbox.example.com:bad"),
        client.with("x-forwarded-host", "other.example.com, postbox.example.com"),
    ] {
        assert_proxy_refused(&app, &refused).await;
    }
    let cross_origin = client.with("origin", "https://other.example.com");
    assert_eq!(cross_origin.lan_session(&app).await.status, StatusCode::FORBIDDEN);
}

/// Each bit selects one input to Quint's lanAllowed. The checker regenerates the expected set.
#[tokio::test]
async fn quint_lan_policy_matches_http_sessions() {
    let grants: Vec<u8> = serde_json::from_str(include_str!(
        "../../../../formal/auth-toctou/lan-grants.json"
    )).unwrap();
    for mode in [0, 1, 8, 9] {
        let trusted = (mode & 8 != 0).then_some("172.21.0.2,192.0.2.2");
        let policy = postbox_server::lan_access::LanPolicy::parse(trusted, Some("postbox.example.com")).unwrap();
        let store = Store::open_in_memory(Config::default()).unwrap();
        let app = router(AppState::new_with_lan_policy(store, ServerMode::Hub, None, mode & 1 != 0, policy));
        for mask in (0..128u8).filter(|m| m & 9 == mode) {
            let peer = if mask & 2 != 0 { "172.21.0.2" } else { "192.0.2.2" };
            let host = if mask & 32 != 0 { "postbox.example.com" } else { "other.example.com" };
            let mut client = Client::from_peer(Some(peer)).with("host", host)
                .with("origin", &format!("https://{host}"));
            if mask & 4 != 0 {
                let ip = if mask & 16 != 0 { "100.64.0.10" } else { "198.51.100.9" };
                let forwarded = if mask < 64 { host } else { "mismatch.example.com" };
                client = client.with("x-forwarded-for", ip).with("x-forwarded-host", forwarded);
            }
            let expected = if grants.contains(&mask) { StatusCode::OK } else { StatusCode::FORBIDDEN };
            assert_eq!(client.lan_session(&app).await.status, expected, "LAN mask {mask}");
        }
    }
}

#[tokio::test]
async fn standard_hub_keeps_its_password() {
    let state = state_of(ServerMode::Hub);
    let (_, token) = state.store.lock().unwrap().bootstrap_human_token("owner", "cli", false, 1).unwrap();
    let owner = Client::lan().with("authorization", &format!("Bearer {token}"));
    let app = router(state);
    let set = owner.send(&app, "POST", "/api/auth/password", Some(json!({ "new_password": "hub-secret-1" }))).await;
    assert_eq!(set.status, StatusCode::OK);
    let status = owner.send(&app, "GET", "/api/auth/password/status", None).await.json();
    assert_eq!(status["can_remove_password"], false);
    let removed = owner.send(&app, "POST", "/api/auth/password/remove", Some(json!({ "current_password": "hub-secret-1" }))).await;
    assert_eq!(removed.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn local_mode_has_no_hardcoded_password_and_human_tokens_keep_it_passwordless() {
    let state = state_of(ServerMode::Local);
    let app = router(state.clone());
    let login = json!({ "password": "postbox" });
    let reply = Client::lan().send(&app, "POST", "/api/auth/login", Some(login)).await;
    assert_eq!(reply.status, StatusCode::SERVICE_UNAVAILABLE, "{}", reply.text);

    state.store.lock().unwrap().bootstrap_human_token("owner", "cli", false, 100).unwrap();
    assert!(is_workspace(&Client::lan().send(&app, "GET", "/", None).await));
    Client::lan().signed_in(&app).await;
}

#[tokio::test]
async fn settings_can_set_change_and_remove_the_password_in_local_mode() {
    let app = router(state_of(ServerMode::Local));
    let owner = Client::lan().signed_in(&app).await;
    let other = Client::lan().signed_in(&app).await;
    let status = || async { owner.send(&app, "GET", "/api/auth/password/status", None).await.json() };

    assert_eq!(
        status().await,
        json!({
            "configured": false, "is_default_password": false, "password_source": "none",
            "passwordless_lan": true, "can_remove_password": false, "updated_at": null,
        })
    );
    let remove = |password: &str| json!({ "current_password": password });
    let none = owner.send(&app, "POST", "/api/auth/password/remove", Some(remove("anything"))).await;
    assert_eq!(none.status, StatusCode::CONFLICT, "{}", none.text);
    let confused = json!({ "current_password": "postbox", "new_password": "first-secret" });
    assert_eq!(owner.send(&app, "POST", "/api/auth/password", Some(confused)).await.status, StatusCode::BAD_REQUEST);

    // Set: the caller stays signed in, every other browser is out.
    let set = owner.send(&app, "POST", "/api/auth/password", Some(json!({ "new_password": "first-secret" }))).await;
    assert_eq!(set.status, StatusCode::OK, "{}", set.text);
    let configured = status().await;
    assert_eq!(configured["configured"], true);
    assert_eq!(configured["password_source"], "stored");
    assert_eq!(configured["passwordless_lan"], false);
    assert_eq!(configured["can_remove_password"], true);
    assert_eq!(configured["is_default_password"], false);
    assert!(configured["updated_at"].as_u64().is_some());
    assert_eq!(other.send(&app, "GET", "/api/threads", None).await.status, StatusCode::UNAUTHORIZED);
    assert!(is_landing(&other.send(&app, "GET", "/", None).await));
    assert!(is_landing(&Client::lan().send(&app, "GET", "/", None).await));
    assert_eq!(Client::lan().lan_session(&app).await.status, StatusCode::FORBIDDEN);
    assert_eq!(other.lan_session(&app).await.status, StatusCode::FORBIDDEN);

    // Change.
    let blind = json!({ "new_password": "second-secret" });
    assert_eq!(owner.send(&app, "POST", "/api/auth/password", Some(blind)).await.status, StatusCode::UNAUTHORIZED);
    let change = json!({ "current_password": "first-secret", "new_password": "second-secret" });
    assert_eq!(owner.send(&app, "POST", "/api/auth/password", Some(change)).await.status, StatusCode::OK);

    // Remove: only with the current password, then the LAN is open again.
    for (body, expected) in [
        (json!({}), StatusCode::UNAUTHORIZED),
        (remove(""), StatusCode::UNAUTHORIZED),
        (remove("first-secret"), StatusCode::UNAUTHORIZED),
    ] {
        let reply = owner.send(&app, "POST", "/api/auth/password/remove", Some(body)).await;
        assert_eq!(reply.status, expected, "{}", reply.text);
    }
    assert_eq!(
        Client::lan().send(&app, "POST", "/api/auth/password/remove", Some(remove("second-secret"))).await.status,
        StatusCode::UNAUTHORIZED
    );
    let removed = owner.send(&app, "POST", "/api/auth/password/remove", Some(remove("second-secret"))).await;
    assert_eq!(removed.status, StatusCode::OK, "{}", removed.text);
    assert_eq!(removed.json(), json!({ "ok": true, "configured": false, "passwordless_lan": true }));
    assert_eq!(status().await["passwordless_lan"], true);
    assert!(is_workspace(&Client::lan().send(&app, "GET", "/", None).await));
    Client::lan().signed_in(&app).await;
}

#[tokio::test]
async fn password_removal_refuses_agents() {
    let state = state_of(ServerMode::Local);
    let agent = {
        let mut store = state.store.lock().unwrap();
        store.set_password("kept-secret", 100).unwrap();
        store.issue_scoped_token("agent", "agent-1", "agent", 100).unwrap().1
    };
    let app = router(state.clone());
    let client = Client::lan().with("authorization", &format!("Bearer {agent}"));
    let body = json!({ "current_password": "kept-secret" });
    let reply = client.send(&app, "POST", "/api/auth/password/remove", Some(body)).await;
    assert_eq!(reply.status, StatusCode::FORBIDDEN);
    assert!(state.store.lock().unwrap().get_admin_password_hash().unwrap().is_some());
}

/// A caller that is revoked, or a password that changes, while PBKDF2 runs must not remove the password.
#[tokio::test]
async fn password_removal_is_atomic_against_revocation_and_rotation() {
    #[derive(Debug, Clone, Copy)]
    enum Race {
        CallerRevoked,
        PasswordChanged,
    }
    for (race, expected) in [
        (Race::CallerRevoked, StatusCode::UNAUTHORIZED),
        (Race::PasswordChanged, StatusCode::CONFLICT),
    ] {
        let state = state_of(ServerMode::Local);
        let (caller, raw) = {
            let mut store = state.store.lock().unwrap();
            store.set_password("race-secret", 100).unwrap();
            store.issue_scoped_token("human", "owner", "caller", 100).unwrap()
        };
        let app = router(state.clone());
        let client = Client::lan().with("authorization", &format!("Bearer {raw}"));
        let mut permits = Vec::new();
        for _ in 0..state.password_limiter.available_hash_permits() {
            permits.push(state.password_limiter.acquire_hash_permit().await.unwrap());
        }
        let task_app = app.clone();
        let removal = tokio::spawn(async move {
            let body = json!({ "current_password": "race-secret" });
            client.send(&task_app, "POST", "/api/auth/password/remove", Some(body)).await
        });
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        assert!(!removal.is_finished(), "{race:?}: the removal must wait for a PBKDF2 permit");
        {
            let mut store = state.store.lock().unwrap();
            match race {
                Race::CallerRevoked => {
                    store.revoke_token(&caller.id, 101).unwrap();
                }
                Race::PasswordChanged => {
                    store.set_password("new-race-secret", 101).unwrap();
                }
            }
        }
        drop(permits);
        let reply = removal.await.unwrap();
        assert_eq!(reply.status, expected, "{race:?}: {}", reply.text);
        assert!(state.store.lock().unwrap().get_admin_password_hash().unwrap().is_some(), "{race:?}");
    }
}

/// Sessions that browsers open while the owner sets a password end with that password.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_lan_session_survives_a_concurrent_password_set() {
    let state = state_of(ServerMode::Local);
    // Not a LAN session, so the storm below cannot push it out of the bounded set.
    let (_, raw) = state.store.lock().unwrap().issue_scoped_token("human", "owner", "owner", 100).unwrap();
    let owner = Client::lan().with("authorization", &format!("Bearer {raw}"));
    let app = router(state);
    let minting: Vec<_> = (0..4)
        .map(|_| {
            let app = app.clone();
            tokio::spawn(async move {
                let mut cookies = Vec::new();
                loop {
                    let reply = Client::lan().lan_session(&app).await;
                    if reply.status != StatusCode::OK {
                        return cookies;
                    }
                    cookies.push(reply.session_cookie().unwrap());
                    tokio::task::yield_now().await;
                }
            })
        })
        .collect();
    let set = owner.send(&app, "POST", "/api/auth/password", Some(json!({ "new_password": "storm-secret" }))).await;
    assert_eq!(set.status, StatusCode::OK, "{}", set.text);
    for task in minting {
        for cookie in task.await.unwrap() {
            let reply = Client::lan().with("cookie", &cookie).send(&app, "GET", "/api/threads", None).await;
            assert_eq!(reply.status, StatusCode::UNAUTHORIZED, "a session outlived the password");
        }
    }
    assert_eq!(owner.send(&app, "GET", "/api/threads", None).await.status, StatusCode::OK);
}

#[tokio::test]
async fn lan_sessions_are_reused_and_bounded() {
    let state = state_of(ServerMode::Local);
    let app = router(state.clone());
    let owner = Client::lan().signed_in(&app).await;
    for _ in 0..3 {
        let again = owner.lan_session(&app).await;
        assert_eq!(again.status, StatusCode::OK);
        assert!(again.session_cookie().is_none(), "a valid session needs no new cookie");
    }
    assert_eq!(state.store.lock().unwrap().list_tokens().unwrap().len(), 1);

    let mut newest = owner.clone();
    for _ in 0..postbox_store::auth_settings::MAX_LAN_SESSIONS + 5 {
        newest = Client::lan().signed_in(&app).await;
    }
    let stored = state.store.lock().unwrap().list_tokens().unwrap().len();
    assert_eq!(stored, postbox_store::auth_settings::MAX_LAN_SESSIONS);
    assert_eq!(newest.send(&app, "GET", "/api/threads", None).await.status, StatusCode::OK);
    // The oldest session made room. Its browser gets a new one with the next lan-session call.
    assert_eq!(owner.send(&app, "GET", "/api/threads", None).await.status, StatusCode::UNAUTHORIZED);
    owner.signed_in(&app).await;
}

/// A hub that restarts with LAN access off, or with a password from the environment or the CLI,
/// must not keep the sessions that nobody signed in for.
#[tokio::test]
async fn a_password_from_another_process_ends_the_cached_lan_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("outside.db");
    let open = || Store::open(&db, Config::default()).unwrap();
    let state = AppState::new_with_config(open(), ServerMode::Local, None);
    let app = router(Arc::clone(&state));
    let owner = Client::lan().signed_in(&app).await;
    assert_eq!(owner.send(&app, "GET", "/api/threads", None).await.status, StatusCode::OK, "the server caches the token");

    let hash = hash_password("outside-secret").unwrap();
    let (_, revoked) = open().store_password_hash_local_atomic(&hash, false, 100).unwrap();
    assert_eq!(revoked, 1);
    state.sweep_liveness(101).await;
    assert_eq!(owner.send(&app, "GET", "/api/threads", None).await.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_restart_without_lan_access_ends_the_lan_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("restart.db");
    let open = || Store::open(&db, Config::default()).unwrap();

    let app = router(AppState::new_with_config(open(), ServerMode::Local, None));
    let owner = Client::lan().signed_in(&app).await;
    drop(app);
    let app = router(AppState::new_with_config(open(), ServerMode::Local, None));
    assert_eq!(owner.send(&app, "GET", "/api/threads", None).await.status, StatusCode::OK, "a plain restart keeps it");
    drop(app);
    let app = router(AppState::new_with_config(open(), ServerMode::Hub, None));
    assert_eq!(owner.send(&app, "GET", "/api/threads", None).await.status, StatusCode::UNAUTHORIZED);
    drop(app);

    // The browser that set the password proved that it is the owner's: it stays signed in.
    let app = router(AppState::new_with_config(open(), ServerMode::Local, None));
    let owner = Client::lan().signed_in(&app).await;
    let set = owner.send(&app, "POST", "/api/auth/password", Some(json!({ "new_password": "restart-secret" }))).await;
    assert_eq!(set.status, StatusCode::OK, "{}", set.text);
    drop(app);
    let app = router(AppState::new_with_config(open(), ServerMode::Local, None));
    assert_eq!(owner.send(&app, "GET", "/api/threads", None).await.status, StatusCode::OK);
}
