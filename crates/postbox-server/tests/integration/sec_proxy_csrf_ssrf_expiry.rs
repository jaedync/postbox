//! Security regression tests for PR 5 (M2, M3, M5, M6, L1):
//! - M2: Caddyfile Host preservation & scoped X-Frame-Options; SAMEORIGIN on /a/* and /viewer/*
//! - M3: Cookie CSRF trusted_https in --mode hub and peer-gated X-Forwarded-Host
//! - M5: Expanded federation SSRF IPv4/IPv6 blocklists, HTTPS enforcement, and forward replay guard
//! - M6: Explicit POSTBOX_TRUST_PROXY_CIDRS override, strict right-to-left XFF parsing,
//!   bounded browser session Max-Age, and SQLite token expires_at enforcement
//! - L1: Tightened HTML artifact CSP sandbox (no allow-popups-to-escape-sandbox)

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, HeaderMap, Request, StatusCode};
use postbox_core::{Config, Principal};
use postbox_server::federation::{http_request_pinned, sha256_hex};
use postbox_server::lan_access::LanPolicy;
use postbox_server::{now_secs, router, AppState, ServerMode};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::file_support::{base, Hub};

async fn send_req(
    app: &axum::Router,
    method: &str,
    uri: &str,
    peer_ip: Option<IpAddr>,
    headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, HeaderMap, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    for (k, v) in headers {
        builder = builder.header(*k, *v);
    }
    let mut req = match body {
        Some(v) => builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(v.to_string()))
            .unwrap(),
        None => builder.body(Body::empty()).unwrap(),
    };
    if let Some(ip) = peer_ip {
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from((ip, 51234))));
    }
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let resp_headers = resp.headers().clone();
    let bytes = axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
        .await
        .unwrap();
    let parsed = serde_json::from_slice::<Value>(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()));
    (status, resp_headers, parsed)
}

fn extract_session_cookie_pair(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::SET_COOKIE)?.to_str().ok()?;
    Some(raw.split(';').next()?.trim().to_string())
}

#[tokio::test]
async fn m2_caddyfiles_preserve_host_and_scope_framing_matching_embedded_routes() {
    let repo_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let caddy = std::fs::read_to_string(repo_root.join("deploy/Caddyfile.example")).unwrap();
    let tailnet =
        std::fs::read_to_string(repo_root.join("deploy/Caddyfile.tailnet.example")).unwrap();

    // 1. Caddyfile.example must NOT rewrite Host to {upstream_hostport}.
    assert!(
        !caddy.contains("header_up Host {upstream_hostport}"),
        "Caddyfile.example must preserve original Host header"
    );

    // 2. Neither Caddyfile may apply unconditional global X-Frame-Options DENY to /a/* or /viewer/*.
    for (name, content) in [
        ("Caddyfile.example", &caddy),
        ("Caddyfile.tailnet.example", &tailnet),
    ] {
        assert!(
            content.contains("/a/*") && content.contains("/viewer/*"),
            "{name} must explicitly scope framing headers for /a/* and /viewer/*"
        );
        assert!(
            content.contains("SAMEORIGIN"),
            "{name} must allow SAMEORIGIN framing for embedded artifact and viewer routes"
        );
    }

    // 3. Postbox itself emits X-Frame-Options: SAMEORIGIN on /a/{cap}/* and /viewer/*
    //    matching its frame-ancestors {origin} CSP.
    let hub = Hub::new();
    let created = hub
        .publish(&[("index.html", b"<!doctype html><h1>Hi</h1>")], json!({}))
        .await;
    let artifact_reply = hub.open(&format!("{}index.html", base(&created)), &[]).await;
    assert_eq!(artifact_reply.status, StatusCode::OK);
    assert_eq!(artifact_reply.header("x-frame-options"), "SAMEORIGIN");

    let viewer_reply = hub.open("/viewer/pdf.html", &[]).await;
    assert_eq!(viewer_reply.status, StatusCode::OK);
    assert_eq!(viewer_reply.header("x-frame-options"), "SAMEORIGIN");
}

#[tokio::test]
async fn m3_hub_mode_cookie_csrf_enforces_trusted_https_and_gates_x_forwarded_host() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    store.set_password("hub-csrf-secret", 100).unwrap();
    // Standard --mode hub: passwordless_lan is false and lan_policy is empty.
    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(Arc::clone(&state));
    let loopback: IpAddr = "127.0.0.1".parse().unwrap();
    let untrusted: IpAddr = "203.0.113.55".parse().unwrap();

    // Sign in behind a trusted loopback HTTPS proxy.
    let (st, hdrs, _) = send_req(
        &app,
        "POST",
        "/api/auth/login",
        Some(loopback),
        &[
            ("x-forwarded-for", "198.51.100.10"),
            ("x-forwarded-proto", "https"),
        ],
        Some(json!({ "password": "hub-csrf-secret" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let cookie = extract_session_cookie_pair(&hdrs).expect("session cookie");

    // 1. In --mode hub behind trusted HTTPS proxy, an HTTP Origin downgrade MUST be rejected (403).
    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/threads",
        Some(loopback),
        &[
            ("cookie", &cookie),
            ("host", "postbox.example.com"),
            ("x-forwarded-proto", "https"),
            ("origin", "http://postbox.example.com"),
        ],
        Some(json!({ "slug": "downgrade", "title": "Downgrade" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "M3: --mode hub trusted HTTPS must reject http:// Origin downgrade, got {st}: {body}"
    );

    // 1b. Same HTTPS enforcement applies to Referer when Origin is absent.
    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/threads",
        Some(loopback),
        &[
            ("cookie", &cookie),
            ("host", "postbox.example.com"),
            ("x-forwarded-proto", "https"),
            ("referer", "http://postbox.example.com/"),
        ],
        Some(json!({ "slug": "ref-downgrade", "title": "Ref Downgrade" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "M3: --mode hub trusted HTTPS must reject http:// Referer downgrade, got {st}: {body}"
    );

    // 2. In --mode hub behind trusted HTTPS proxy, Host with explicit :443 matches https:// Origin without port.
    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/threads",
        Some(loopback),
        &[
            ("cookie", &cookie),
            ("host", "postbox.example.com:443"),
            ("x-forwarded-proto", "https"),
            ("origin", "https://postbox.example.com"),
        ],
        Some(json!({ "slug": "tls-port", "title": "TLS default port" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "M3: --mode hub trusted HTTPS must match Host:443 with https Origin, got {st}: {body}"
    );

    // 3. Untrusted peer (public IP or None) MUST NOT bypass Host check via spoofed X-Forwarded-Host.
    for peer in [Some(untrusted), None] {
        let (st, _, body) = send_req(
            &app,
            "POST",
            "/api/threads",
            peer,
            &[
                ("cookie", &cookie),
                ("host", "postbox.example.com"),
                ("x-forwarded-host", "evil.example"),
                ("origin", "http://evil.example"),
            ],
            Some(json!({ "slug": "xfh-spoof", "title": "XFH Spoof" })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "M3: untrusted peer {peer:?} must not trust spoofed X-Forwarded-Host, got {st}: {body}"
        );
    }

    // 4. Duplicate Host headers must be rejected on cookie-authenticated writes.
    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/threads",
        Some(loopback),
        &[
            ("cookie", &cookie),
            ("host", "postbox.example.com"),
            ("host", "evil.example"),
            ("origin", "https://postbox.example.com"),
            ("x-forwarded-proto", "https"),
        ],
        Some(json!({ "slug": "dup-host", "title": "Dup Host" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "M3: duplicate Host headers must fail closed, got {st}: {body}"
    );

    // 5. Trusted proxy over non-HTTPS may still match X-Forwarded-Host when Host is the upstream address.
    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/threads",
        Some(loopback),
        &[
            ("cookie", &cookie),
            ("host", "127.0.0.1:7740"),
            ("x-forwarded-host", "postbox.example.com"),
            ("origin", "http://postbox.example.com"),
        ],
        Some(json!({ "slug": "trusted-xfh", "title": "Trusted XFH" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CREATED,
        "M3: trusted proxy X-Forwarded-Host should work on HTTP proxy, got {st}: {body}"
    );
}

#[tokio::test]
async fn m5_federation_ssrf_blocklists_https_enforcement_and_replay_protection() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "admin", 1)
        .unwrap();
    let (_, relay_m9) = store
        .issue_scoped_token("relay", "m9", "relay-m9", 1)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));
    let auth = format!("Bearer {human}");

    // 1. Expanded IPv4 & IPv6 SSRF blocklists must reject every newly blocked CIDR even over https://.
    for blocked_ep in [
        "https://0.1.2.3:7740",
        "https://192.0.0.1:7740",
        "https://198.18.0.1:7740",
        "https://198.19.255.254:7740",
        "https://192.0.2.1:7740",
        "https://198.51.100.1:7740",
        "https://203.0.113.1:7740",
        "https://[::127.0.0.1]:7740",
        "https://[::93.184.216.34]:7740",
        "https://[64:ff9b::127.0.0.1]:7740",
        "https://[64:ff9b:1::1]:7740",
        "https://[2002:7f00:0001::1]:7740",
        "https://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]:7740",
        "https://[2001:db8::1]:7740",
    ] {
        let (st, _, body) = send_req(
            &app,
            "POST",
            "/api/peers/register",
            None,
            &[("authorization", &auth)],
            Some(json!({
                "peer": "ssrf@m9",
                "endpoint": blocked_ep,
                "bearer_token": "pbx_x"
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "M5: blocked SSRF endpoint `{blocked_ep}` must return 403, got {st}: {body}"
        );
    }

    // 2. Cleartext http:// to a public non-loopback IP MUST be rejected (403), while https:// is allowed.
    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/peers/register",
        None,
        &[("authorization", &auth)],
        Some(json!({
            "peer": "plain@m9",
            "endpoint": "http://93.184.216.34:7740",
            "bearer_token": "pbx_x"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "M5: cleartext http:// non-loopback endpoint must be rejected, got {st}: {body}"
    );

    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/peers/register",
        None,
        &[("authorization", &auth)],
        Some(json!({
            "peer": "tls@m9",
            "endpoint": "https://93.184.216.34:7740",
            "bearer_token": "pbx_x"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "M5: public https:// federation endpoint must be accepted, got {st}: {body}"
    );

    // 3. Even with allow_local_federation enabled, non-loopback cleartext http:// MUST stay rejected.
    state.federation.set_allow_local_federation(true);
    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/peers/register",
        None,
        &[("authorization", &auth)],
        Some(json!({
            "peer": "plain-remote@m9",
            "endpoint": "http://93.184.216.34:7740",
            "bearer_token": "pbx_x"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "M5: non-loopback http:// must remain blocked even when allow_local_federation=true, got {st}: {body}"
    );

    // Register local loopback target peer for replay tests.
    let (st, _, _) = send_req(
        &app,
        "POST",
        "/api/peers/register",
        None,
        &[("authorization", &auth)],
        Some(json!({
            "peer": "far@m9",
            "endpoint": "http://127.0.0.1:19991",
            "bearer_token": "pbx_x"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 4. Replay protection on POST /api/federation/forward.
    let relay_auth = format!("Bearer {relay_m9}");
    let now = now_secs();
    let stale_ts = now.saturating_sub(600).to_string();
    let future_ts = now.saturating_add(600).to_string();
    let fresh_ts = now.to_string();

    // 4a. Stale timestamp rejected (400).
    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/federation/forward",
        None,
        &[
            ("authorization", &relay_auth),
            ("x-postbox-timestamp", &stale_ts),
            ("x-postbox-nonce", "nonce-stale-1"),
        ],
        Some(json!({
            "kind": "peer_send",
            "correlation_id": "replay-stale-1",
            "from": "far@m9",
            "to": "local@m1",
            "text": "stale"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::BAD_REQUEST,
        "M5: stale timestamp must be rejected, got {st}: {body}"
    );

    // 4b. Far-future timestamp rejected (400).
    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/federation/forward",
        None,
        &[
            ("authorization", &relay_auth),
            ("x-postbox-timestamp", &future_ts),
            ("x-postbox-nonce", "nonce-future-1"),
        ],
        Some(json!({
            "kind": "peer_send",
            "correlation_id": "replay-future-1",
            "from": "far@m9",
            "to": "local@m1",
            "text": "future"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::BAD_REQUEST,
        "M5: far-future timestamp must be rejected, got {st}: {body}"
    );

    // 4c. Nonce without timestamp rejected (400).
    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/federation/forward",
        None,
        &[
            ("authorization", &relay_auth),
            ("x-postbox-nonce", "nonce-no-ts"),
        ],
        Some(json!({
            "kind": "peer_send",
            "correlation_id": "replay-no-ts",
            "from": "far@m9",
            "to": "local@m1",
            "text": "no-ts"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::BAD_REQUEST,
        "M5: nonce without timestamp must be rejected, got {st}: {body}"
    );

    // 4d. Fresh timestamp + nonce accepted once; replayed nonce rejected with 409 Conflict.
    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/federation/forward",
        None,
        &[
            ("authorization", &relay_auth),
            ("x-postbox-timestamp", &fresh_ts),
            ("x-postbox-nonce", "nonce-once-1"),
        ],
        Some(json!({
            "kind": "peer_send",
            "correlation_id": "replay-ok-1",
            "from": "far@m9",
            "to": "local@m1",
            "text": "once"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "first fresh nonce must succeed: {body}");

    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/federation/forward",
        None,
        &[
            ("authorization", &relay_auth),
            ("x-postbox-timestamp", &fresh_ts),
            ("x-postbox-nonce", "nonce-once-1"),
        ],
        Some(json!({
            "kind": "peer_send",
            "correlation_id": "replay-ok-2",
            "from": "far@m9",
            "to": "local@m1",
            "text": "replay"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CONFLICT,
        "M5: replayed nonce must be rejected with 409, got {st}: {body}"
    );

    // 4e. Replayed PeerSend correlation_id (even without nonce headers) rejected with 409 Conflict.
    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/federation/forward",
        None,
        &[("authorization", &relay_auth)],
        Some(json!({
            "kind": "peer_send",
            "correlation_id": "replay-ok-1",
            "from": "far@m9",
            "to": "local@m1",
            "text": "dup-corr"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CONFLICT,
        "M5: replayed peer_send correlation_id must be rejected with 409, got {st}: {body}"
    );

    // 5. Outbound http_request_pinned to /api/federation/forward attaches replay headers automatically.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen_req = Arc::new(std::sync::Mutex::new(String::new()));
    let seen_clone = Arc::clone(&seen_req);
    let srv = tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 4096];
        let n = sock.read(&mut buf).await.unwrap();
        *seen_clone.lock().unwrap() = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
        let _ = sock
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
            .await;
    });
    let resp = http_request_pinned(
        "POST",
        &format!("http://{addr}/api/federation/forward"),
        &[addr],
        Some("pbx_test"),
        &[],
        Some(json!({"kind":"peer_send"})),
        Duration::from_secs(2),
    )
    .await
    .unwrap();
    srv.await.unwrap();
    assert_eq!(resp.status, 200);
    let raw_req = seen_req.lock().unwrap().clone();
    assert!(
        raw_req.contains("x-postbox-timestamp:") && raw_req.contains("x-postbox-nonce:"),
        "M5: outbound federation forward must send timestamp and nonce headers:\n{raw_req}"
    );

    // 6. Pinned HTTPS client validates HTTPS URLs and routes via TLS (not rejected as plain HTTP-only).
    let closed_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_addr = closed_listener.local_addr().unwrap();
    drop(closed_listener);
    let tls_err = http_request_pinned(
        "POST",
        "https://remote.example.test:7740/api/federation/forward",
        &[closed_addr],
        Some("pbx_test"),
        &[],
        Some(json!({"kind":"peer_send"})),
        Duration::from_secs(2),
    )
    .await
    .expect_err("connection to closed pinned addr should fail with I/O error");
    assert!(
        !matches!(tls_err, postbox_server::federation::HttpClientError::InvalidUrl(_)),
        "M5: http_request_pinned must accept https:// URLs instead of InvalidUrl, got: {tls_err:?}"
    );
}

#[tokio::test]
async fn m6_strict_xff_parsing_prevents_trailing_unknown_and_x_real_ip_bypass() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    store.set_password("strict-xff-secret", 100).unwrap();
    let app = router(AppState::new_with_config(store, ServerMode::Hub, None));
    let loopback: IpAddr = "127.0.0.1".parse().unwrap();

    // Attacker rotates leftmost XFF + X-Real-IP while proxy appends `unknown` as rightmost XFF hop.
    // Strict right-to-left parsing must NOT skip `unknown` to pick attacker's spoofed IP,
    // and must NOT fall back to spoofed X-Real-IP; it must fail closed to peer_ip and hit 429.
    for i in 1..=5 {
        let xff = format!("198.51.100.{i}, unknown");
        let real_ip = format!("198.51.100.{}", 100 + i);
        let (st, _, _) = send_req(
            &app,
            "POST",
            "/api/auth/login",
            Some(loopback),
            &[("x-forwarded-for", &xff), ("x-real-ip", &real_ip)],
            Some(json!({ "password": "wrong-password" })),
        )
        .await;
        assert_eq!(st, StatusCode::UNAUTHORIZED);
    }

    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/auth/login",
        Some(loopback),
        &[
            ("x-forwarded-for", "198.51.100.250, unknown"),
            ("x-real-ip", "198.51.100.251"),
        ],
        Some(json!({ "password": "strict-xff-secret" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::TOO_MANY_REQUESTS,
        "M6: malformed rightmost XFF hop must fail closed to peer_ip and enforce 429, got {st}: {body}"
    );
}

#[tokio::test]
async fn m6_explicit_trust_proxy_cidrs_disables_unconditional_loopback_trust() {
    // Isolate process-wide env var from parallel integration tests via subprocess re-exec.
    let sentinel = "172.21.0.2";
    if std::env::var("POSTBOX_TRUST_PROXY_CIDRS").as_deref() != Ok(sentinel) {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .env_clear()
            .env("POSTBOX_TRUST_PROXY_CIDRS", sentinel)
            .arg("m6_explicit_trust_proxy_cidrs_disables_unconditional_loopback_trust")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "subprocess failed:\nstdout: {}\nstderr: {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
        return;
    }

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    store.set_password("explicit-proxy-pw", 100).unwrap();
    let app = router(AppState::new_with_config(store, ServerMode::Hub, None));
    let loopback: IpAddr = "127.0.0.1".parse().unwrap();
    let configured_proxy: IpAddr = "172.21.0.2".parse().unwrap();

    // With POSTBOX_TRUST_PROXY_CIDRS=172.21.0.2, loopback is NOT trusted:
    // X-Forwarded-Proto: https from loopback must NOT mark cookie Secure, and
    // rotating X-Forwarded-For from loopback must NOT bypass rate limiting.
    for i in 1..=5 {
        let xff = format!("198.51.100.{i}");
        let (st, _, _) = send_req(
            &app,
            "POST",
            "/api/auth/login",
            Some(loopback),
            &[("x-forwarded-for", &xff)],
            Some(json!({ "password": "wrong" })),
        )
        .await;
        assert_eq!(st, StatusCode::UNAUTHORIZED);
    }
    let (st, _, _) = send_req(
        &app,
        "POST",
        "/api/auth/login",
        Some(loopback),
        &[("x-forwarded-for", "198.51.100.99")],
        Some(json!({ "password": "explicit-proxy-pw" })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::TOO_MANY_REQUESTS,
        "M6: loopback must not bypass rate limit when POSTBOX_TRUST_PROXY_CIDRS excludes loopback"
    );

    // Configured proxy 172.21.0.2 IS trusted, and multi-hop XFF strips trusted proxy hop 172.21.0.2.
    let (st, hdrs, _) = send_req(
        &app,
        "POST",
        "/api/auth/login",
        Some(configured_proxy),
        &[
            ("x-forwarded-for", "198.51.100.1, 203.0.113.88, 172.21.0.2"),
            ("x-forwarded-proto", "https"),
        ],
        Some(json!({ "password": "explicit-proxy-pw" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let set_cookie = hdrs[header::SET_COOKIE].to_str().unwrap();
    assert!(
        set_cookie.contains("; Secure"),
        "configured proxy should trigger Secure cookie: {set_cookie}"
    );
}

#[tokio::test]
async fn m6_session_cookie_max_age_and_token_expiry_enforced_with_legacy_compat() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("expiry.db");

    // 1. Seed a pre-migration legacy database whose `tokens` table lacks `expires_at`.
    {
        let conn = postbox_store::rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE tokens (
                id TEXT PRIMARY KEY,
                hash TEXT UNIQUE NOT NULL,
                via TEXT NOT NULL CHECK (via IN ('human', 'agent')),
                principal_id TEXT NOT NULL,
                scope TEXT NOT NULL DEFAULT 'agent',
                label TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                revoked_at INTEGER
            );",
        )
        .unwrap();
        let legacy_hash = sha256_hex(b"pbx_legacy_no_expiry");
        conn.execute(
            "INSERT INTO tokens(id, hash, via, principal_id, scope, label, created_at)
             VALUES('tok-legacy', ?1, 'agent', 'legacy-agent', 'agent', 'legacy', 1)",
            postbox_store::rusqlite::params![legacy_hash],
        )
        .unwrap();
    }

    let mut store = Store::open(&db_path, Config::default()).unwrap();
    store.set_password("session-expiry-pw", 100).unwrap();
    let (_, human_tok) = store
        .bootstrap_human_token("owner", "admin", false, 100)
        .unwrap();
    let state = AppState::new_with_lan_policy(
        store,
        ServerMode::Local,
        None,
        false,
        LanPolicy::default(),
    );
    let app = router(Arc::clone(&state));
    let loopback: IpAddr = "127.0.0.1".parse().unwrap();

    // 2. Legacy pre-migration NULL-expiry token MUST remain valid after migration.
    let (st, _, _) = send_req(
        &app,
        "GET",
        "/api/threads",
        Some(loopback),
        &[("authorization", "Bearer pbx_legacy_no_expiry")],
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "M6: pre-migration NULL-expiry token must remain valid"
    );

    // 3. Password login issues a session cookie with bounded Max-Age=2592000 (30 days)
    //    and persists a non-null expires_at on the backing SQLite token.
    let (st, hdrs, login_body) = send_req(
        &app,
        "POST",
        "/api/auth/login",
        Some(loopback),
        &[("x-forwarded-for", "198.51.100.70")],
        Some(json!({ "password": "session-expiry-pw" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let set_cookie = hdrs[header::SET_COOKIE].to_str().unwrap();
    assert!(
        set_cookie.contains("Max-Age=2592000"),
        "M6: session cookie must include bounded Max-Age=2592000, got: {set_cookie}"
    );
    let session_tok = login_body["token"].as_str().unwrap().to_string();
    assert!(
        login_body["expires_at"].as_u64().is_some(),
        "M6: login response should include expires_at: {login_body}"
    );

    // 4. POST /api/tokens accepts optional `expires_in`, enforces expiry even after cache warm-up.
    let human_auth = format!("Bearer {human_tok}");
    let (st, _, created_tok) = send_req(
        &app,
        "POST",
        "/api/tokens",
        Some(loopback),
        &[("authorization", &human_auth)],
        Some(json!({
            "scope": "agent",
            "label": "short-lived",
            "expires_in": 2
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "create expiring token: {created_tok}");
    let short_secret = created_tok["token"].as_str().unwrap().to_string();
    let short_id = created_tok["id"].as_str().unwrap().to_string();
    let short_exp = created_tok["expires_at"]
        .as_u64()
        .expect("expiring token must return expires_at");
    assert!(short_exp > now_secs());

    // Warm up TokenAuthCache while unexpired.
    let short_auth = format!("Bearer {short_secret}");
    let (st, _, _) = send_req(
        &app,
        "GET",
        "/api/threads",
        Some(loopback),
        &[("authorization", &short_auth)],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "unexpired token must authenticate");

    // Force-expire the session token in SQLite (simulating time passing past expires_at)
    // WITHOUT revoking it, while keeping it cached in TokenAuthCache.
    {
        let conn = postbox_store::rusqlite::Connection::open(&db_path).unwrap();
        let past = now_secs().saturating_sub(10) as i64;
        conn.execute(
            "UPDATE tokens SET expires_at = ?1 WHERE id = ?2",
            postbox_store::rusqlite::params![past, short_id],
        )
        .unwrap();
    }
    // Also force-expire the cached session token via a second fresh token whose expires_at is already in the past.
    let (st, _, expired_tok) = send_req(
        &app,
        "POST",
        "/api/tokens",
        Some(loopback),
        &[("authorization", &human_auth)],
        Some(json!({
            "scope": "agent",
            "label": "instant-expiry",
            "expires_in": 1
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let exp_secret = expired_tok["token"].as_str().unwrap().to_string();
    let exp_id = expired_tok["id"].as_str().unwrap().to_string();
    {
        let conn = postbox_store::rusqlite::Connection::open(&db_path).unwrap();
        let past = now_secs().saturating_sub(5) as i64;
        conn.execute(
            "UPDATE tokens SET expires_at = ?1 WHERE id = ?2",
            postbox_store::rusqlite::params![past, exp_id],
        )
        .unwrap();
    }
    let exp_auth = format!("Bearer {exp_secret}");
    let (st, _, _) = send_req(
        &app,
        "GET",
        "/api/threads",
        Some(loopback),
        &[("authorization", &exp_auth)],
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNAUTHORIZED,
        "M6: expired SQLite token must be rejected with 401"
    );

    // Wait for the cached short-lived token's natural 2s expiry (no arbitrary sleep: poll until now >= short_exp).
    while now_secs() < short_exp {
        tokio::task::yield_now().await;
    }
    let (st, _, _) = send_req(
        &app,
        "GET",
        "/api/threads",
        Some(loopback),
        &[("authorization", &short_auth)],
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNAUTHORIZED,
        "M6: cached token must be rejected with 401 once expires_at elapses"
    );

    // Verify login session token also recorded non-null expires_at in SQLite.
    let session_exp: Option<i64> = {
        let conn = postbox_store::rusqlite::Connection::open(&db_path).unwrap();
        let hash = sha256_hex(session_tok.as_bytes());
        conn.query_row(
            "SELECT expires_at FROM tokens WHERE hash = ?1",
            postbox_store::rusqlite::params![hash],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert!(
        session_exp.is_some(),
        "M6: browser session token must store non-null expires_at"
    );

    // 5. LAN session cookie also includes Max-Age=2592000 and persists expires_at in SQLite.
    let lan_store = Store::open_in_memory(Config::default()).unwrap();
    let lan_state = AppState::new_with_config(lan_store, ServerMode::Local, None);
    let lan_app = router(Arc::clone(&lan_state));
    let (st, lan_hdrs, _) = send_req(
        &lan_app,
        "POST",
        "/api/auth/lan-session",
        Some("192.168.1.20".parse().unwrap()),
        &[
            ("host", "192.168.1.10:7740"),
            ("origin", "http://192.168.1.10:7740"),
        ],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let lan_cookie = lan_hdrs[header::SET_COOKIE].to_str().unwrap();
    assert!(
        lan_cookie.contains("Max-Age=2592000"),
        "M6: LAN session cookie must include Max-Age=2592000, got: {lan_cookie}"
    );
    let lan_tokens = lan_state.store.lock().unwrap().list_tokens().unwrap();
    assert_eq!(lan_tokens.len(), 1);
    assert!(
        lan_tokens[0].expires_at.is_some(),
        "M6: LAN session token must store non-null expires_at"
    );
}

#[tokio::test]
async fn l1_artifact_html_csp_omits_popups_to_escape_sandbox() {
    let hub = Hub::new();
    let created = hub
        .publish(&[("index.html", b"<!doctype html><h1>Sandboxed</h1>")], json!({}))
        .await;
    let reply = hub.open(&format!("{}index.html", base(&created)), &[]).await;
    assert_eq!(reply.status, StatusCode::OK);
    let csp = reply.header("content-security-policy");
    assert!(
        csp.starts_with("sandbox allow-scripts "),
        "artifact CSP must keep sandbox: {csp}"
    );
    assert!(
        !csp.contains("allow-popups-to-escape-sandbox"),
        "L1: untrusted HTML artifact CSP must not grant allow-popups-to-escape-sandbox: {csp}"
    );
}

#[tokio::test]
async fn r1_h1_expired_cached_token_rejected_on_web_assets_without_flushing_other_sessions() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    store.set_password("web-asset-secret", 100).unwrap();
    let now = now_secs();
    let short_exp = now + 2;
    let (_, short_tok) = store
        .issue_scoped_token_with_expiry("human", "owner", "short-web", now, Some(short_exp))
        .unwrap();
    let (_, active_tok) = store
        .issue_scoped_token_with_expiry("human", "owner", "long-web", now, Some(now + 3600))
        .unwrap();

    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(Arc::clone(&state));
    let loopback: IpAddr = "127.0.0.1".parse().unwrap();
    let short_cookie = format!("postbox_session={short_tok}");
    let active_cookie = format!("postbox_session={active_tok}");

    // Warm TokenAuthCache for both human sessions via GET / (non-/api/* route).
    let (st, hdrs, _) = send_req(
        &app,
        "GET",
        "/",
        Some(loopback),
        &[("cookie", &short_cookie)],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let ui_ver = hdrs
        .get("x-postbox-ui-version")
        .expect("authenticated workspace GET / must set x-postbox-ui-version")
        .to_str()
        .unwrap()
        .to_string();

    let (st, active_hdrs, _) = send_req(
        &app,
        "GET",
        "/",
        Some(loopback),
        &[("cookie", &active_cookie)],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(active_hdrs.contains_key("x-postbox-ui-version"));

    let app_js_path = format!("/ui/{ui_ver}/src/app.js");
    let (st, _, _) = send_req(
        &app,
        "GET",
        &app_js_path,
        Some(loopback),
        &[("cookie", &short_cookie)],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, _) = send_req(
        &app,
        "GET",
        "/paintings/manifest.json",
        Some(loopback),
        &[("cookie", &short_cookie)],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let gen_before = state.federation.token_cache_generation();

    // Advance past short_tok's expires_at, then hit ONLY non-/api/* web_assets routes first.
    while now_secs() < short_exp {
        tokio::task::yield_now().await;
    }

    let (st, root_hdrs, root_body) = send_req(
        &app,
        "GET",
        "/",
        Some(loopback),
        &[("cookie", &short_cookie)],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !root_hdrs.contains_key("x-postbox-ui-version"),
        "H1: expired cached token must receive landing page, not authenticated workspace"
    );
    assert_eq!(
        root_hdrs
            .get(header::X_FRAME_OPTIONS)
            .and_then(|v| v.to_str().ok()),
        Some("DENY"),
        "H1: landing page response must carry X-Frame-Options: DENY"
    );
    assert!(
        root_body
            .as_str()
            .is_some_and(|html| html.contains("password-input")),
        "H1: expired cached token on GET / must see sign-in landing HTML"
    );

    let (st, _, _) = send_req(
        &app,
        "GET",
        &app_js_path,
        Some(loopback),
        &[("cookie", &short_cookie)],
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNAUTHORIZED,
        "H1: expired cached token must get 401 on /ui/<ver>/src/app.js without calling /api/*"
    );

    let (st, _, _) = send_req(
        &app,
        "GET",
        "/paintings/manifest.json",
        Some(loopback),
        &[("cookie", &short_cookie)],
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNAUTHORIZED,
        "H1: expired cached token must get 401 on /paintings/manifest.json without calling /api/*"
    );

    // Evicting one expired token must NOT flush unrelated active sessions via invalidate_all().
    assert_eq!(
        state.federation.token_cache_generation(),
        gen_before,
        "H1: evicting a single expired token must not bump token_cache generation"
    );

    let (st, active_after_hdrs, _) = send_req(
        &app,
        "GET",
        "/",
        Some(loopback),
        &[("cookie", &active_cookie)],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        active_after_hdrs.contains_key("x-postbox-ui-version"),
        "H1: unrelated active session must remain authenticated"
    );
}

#[tokio::test]
async fn r1_m2_pinned_https_client_ignores_proxy_env_vars() {
    if let Ok(pinned_raw) = std::env::var("POSTBOX_R1_M2_PINNED_ADDR") {
        let pinned_addr: SocketAddr = pinned_raw.parse().unwrap();
        let url = format!(
            "https://pinned.example.test:{}/api/federation/forward",
            pinned_addr.port()
        );
        let _ = http_request_pinned(
            "POST",
            &url,
            &[pinned_addr],
            None,
            &[],
            Some(json!({"kind": "peer_send"})),
            Duration::from_secs(2),
        )
        .await;
        return;
    }

    use std::sync::atomic::{AtomicBool, Ordering};
    let proxy_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_addr = proxy_listener.local_addr().unwrap();
    let pinned_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let pinned_addr = pinned_listener.local_addr().unwrap();

    let proxy_hit = Arc::new(AtomicBool::new(false));
    let pinned_hit = Arc::new(AtomicBool::new(false));
    let proxy_hit_c = Arc::clone(&proxy_hit);
    let pinned_hit_c = Arc::clone(&pinned_hit);

    let proxy_task = tokio::spawn(async move {
        if let Ok((sock, _)) = proxy_listener.accept().await {
            proxy_hit_c.store(true, Ordering::SeqCst);
            drop(sock);
        }
    });
    let pinned_task = tokio::spawn(async move {
        if let Ok((sock, _)) = pinned_listener.accept().await {
            pinned_hit_c.store(true, Ordering::SeqCst);
            drop(sock);
        }
    });

    let proxy_url = format!("http://{proxy_addr}");
    let output = tokio::task::spawn_blocking(move || {
        std::process::Command::new(std::env::current_exe().unwrap())
            .env_clear()
            .env("HTTPS_PROXY", &proxy_url)
            .env("https_proxy", &proxy_url)
            .env("ALL_PROXY", &proxy_url)
            .env("all_proxy", &proxy_url)
            .env("POSTBOX_R1_M2_PINNED_ADDR", pinned_addr.to_string())
            .arg("sec_proxy_csrf_ssrf_expiry::r1_m2_pinned_https_client_ignores_proxy_env_vars")
            .arg("--exact")
            .arg("--nocapture")
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "child process did not run expected test:\nstdout:\n{stdout}\nstderr:\n{stderr}"
    );

    proxy_task.abort();
    pinned_task.abort();
    assert!(
        !proxy_hit.load(Ordering::SeqCst),
        "M2: pinned HTTPS client must ignore HTTPS_PROXY/ALL_PROXY env vars"
    );
    assert!(
        pinned_hit.load(Ordering::SeqCst),
        "M2: pinned HTTPS client must connect directly to pinned_addrs"
    );
}

#[tokio::test]
async fn r1_m3_event_ticket_expiry_clamped_to_backing_token_expiry() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let now = now_secs();
    let short_exp = now + 2;
    let (_, short_tok) = store
        .issue_scoped_token_with_expiry("human", "owner", "short-sse", now, Some(short_exp))
        .unwrap();
    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(Arc::clone(&state));
    let auth = format!("Bearer {short_tok}");

    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/events/ticket",
        None,
        &[("authorization", &auth)],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "short-lived token must mint ticket: {body}");
    let ticket_exp = body["expires_at"]
        .as_u64()
        .expect("ticket response must include expires_at");
    assert!(
        ticket_exp <= short_exp,
        "M3: event ticket expires_at ({ticket_exp}) must not exceed token expires_at ({short_exp})"
    );
    let ticket_in = body["expires_in"]
        .as_u64()
        .expect("ticket response must include expires_in");
    assert!(
        ticket_in <= 2,
        "M3: clamped ticket expires_in ({ticket_in}) must reflect clamped TTL"
    );

    // Once backing token expires, minting a new ticket must fail with 401.
    while now_secs() < short_exp {
        tokio::task::yield_now().await;
    }
    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/events/ticket",
        None,
        &[("authorization", &auth)],
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::UNAUTHORIZED,
        "M3: expired backing token must get 401 on POST /api/events/ticket, got {st}: {body}"
    );
}

#[tokio::test]
async fn r1_l1_forward_replay_header_symmetry_and_empty_correlation_id() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "owner", 100)
        .unwrap();
    let (_, relay_m9) = store
        .issue_scoped_token("relay", "m9", "relay-m9", 100)
        .unwrap();

    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    state.federation.set_allow_local_federation(true);
    let app = router(Arc::clone(&state));
    let human_auth = format!("Bearer {human_tok}");
    let relay_auth = format!("Bearer {relay_m9}");

    let (st, _, _) = send_req(
        &app,
        "POST",
        "/api/peers/register",
        None,
        &[("authorization", &human_auth)],
        Some(json!({"name": "local", "machine": "m1"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_req(
        &app,
        "POST",
        "/api/peers/register",
        None,
        &[("authorization", &human_auth)],
        Some(json!({
            "name": "far",
            "machine": "m9",
            "endpoint": "http://127.0.0.1:19999",
            "bearer_token": "pbx_remote"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Timestamp without nonce must fail closed with 400 (header symmetry).
    let fresh_ts = now_secs().to_string();
    let (st, _, body) = send_req(
        &app,
        "POST",
        "/api/federation/forward",
        None,
        &[
            ("authorization", &relay_auth),
            ("x-postbox-timestamp", &fresh_ts),
        ],
        Some(json!({
            "kind": "peer_send",
            "correlation_id": "sym-1",
            "from": "far@m9",
            "to": "local@m1",
            "text": "ts-without-nonce"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::BAD_REQUEST,
        "L1: X-Postbox-Timestamp without X-Postbox-Nonce must return 400, got {st}: {body}"
    );

    // Empty or whitespace PeerSend correlation_id must be rejected with 400 (cannot bypass dedup).
    for bad_corr in ["", "   ", "\t\n"] {
        let (st, _, body) = send_req(
            &app,
            "POST",
            "/api/federation/forward",
            None,
            &[("authorization", &relay_auth)],
            Some(json!({
                "kind": "peer_send",
                "correlation_id": bad_corr,
                "from": "far@m9",
                "to": "local@m1",
                "text": "empty-corr"
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::BAD_REQUEST,
            "L1: blank PeerSend correlation_id `{bad_corr:?}` must return 400, got {st}: {body}"
        );
    }
}

#[tokio::test]
async fn r1_l2_list_tokens_exposes_expires_at_and_expired_status() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let now = now_secs();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "owner-legacy", now)
        .unwrap();
    let future_exp = now + 3600;
    let past_exp = now.saturating_sub(60);
    let (active_exp_rec, _) = store
        .issue_scoped_token_with_expiry("agent", "bot-a", "active-exp", now, Some(future_exp))
        .unwrap();
    let (expired_rec, _) = store
        .issue_scoped_token_with_expiry("agent", "bot-b", "expired-tok", now.saturating_sub(120), Some(past_exp))
        .unwrap();

    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(Arc::clone(&state));
    let auth = format!("Bearer {human_tok}");

    let (st, _, body) = send_req(
        &app,
        "GET",
        "/api/tokens",
        None,
        &[("authorization", &auth)],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "list tokens failed: {body}");
    let items = body.as_array().expect("GET /api/tokens must return array");

    let legacy = items
        .iter()
        .find(|t| t["label"] == "owner-legacy")
        .expect("legacy token in list");
    assert_eq!(legacy["status"], "active");
    assert!(
        legacy.get("expires_at").is_none(),
        "L2: non-expiring token should omit expires_at: {legacy}"
    );

    let active_exp = items
        .iter()
        .find(|t| t["id"] == active_exp_rec.id)
        .expect("active expiring token in list");
    assert_eq!(active_exp["status"], "active");
    assert_eq!(
        active_exp["expires_at"].as_u64(),
        Some(future_exp),
        "L2: active expiring token must expose expires_at: {active_exp}"
    );

    let expired = items
        .iter()
        .find(|t| t["id"] == expired_rec.id)
        .expect("expired unrevoked token in list");
    assert_eq!(
        expired["status"], "expired",
        "L2: expired unrevoked token must report status=expired, got: {expired}"
    );
    assert_eq!(
        expired["expires_at"].as_u64(),
        Some(past_exp),
        "L2: expired token must expose expires_at: {expired}"
    );
}

#[tokio::test]
async fn r1_l4_cookie_csrf_rejects_duplicate_or_non_utf8_sec_fetch_origin_referer() {
    use axum::http::HeaderValue;

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "owner", 100)
        .unwrap();
    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(Arc::clone(&state));
    let cookie = format!("postbox_session={human_tok}");
    let payload = json!({ "slug": "csrf-dup-test", "title": "CSRF dup test" }).to_string();

    let send_raw = |mut req: Request<Body>| {
        let app = app.clone();
        async move {
            req.extensions_mut()
                .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 51234))));
            app.oneshot(req).await.unwrap().status()
        }
    };

    // 1. Duplicate Sec-Fetch-Site headers (same-origin + cross-site).
    let req = Request::builder()
        .method("POST")
        .uri("/api/threads")
        .header(header::COOKIE, &cookie)
        .header(header::HOST, "hub.example")
        .header("sec-fetch-site", "same-origin")
        .header("sec-fetch-site", "cross-site")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(payload.clone()))
        .unwrap();
    assert_eq!(
        send_raw(req).await,
        StatusCode::FORBIDDEN,
        "L4: duplicate Sec-Fetch-Site must be rejected with 403"
    );

    // 2. Non-UTF-8 Sec-Fetch-Site header alongside valid Origin.
    let mut req = Request::builder()
        .method("POST")
        .uri("/api/threads")
        .header(header::COOKIE, &cookie)
        .header(header::HOST, "hub.example")
        .header(header::ORIGIN, "http://hub.example")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(payload.clone()))
        .unwrap();
    req.headers_mut().insert(
        "sec-fetch-site",
        HeaderValue::from_bytes(b"same-\xfforigin").unwrap(),
    );
    assert_eq!(
        send_raw(req).await,
        StatusCode::FORBIDDEN,
        "L4: non-UTF-8 Sec-Fetch-Site must be rejected with 403"
    );

    // 3. Duplicate Origin headers (valid + evil).
    let req = Request::builder()
        .method("POST")
        .uri("/api/threads")
        .header(header::COOKIE, &cookie)
        .header(header::HOST, "hub.example")
        .header(header::ORIGIN, "http://hub.example")
        .header(header::ORIGIN, "http://evil.example")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(payload.clone()))
        .unwrap();
    assert_eq!(
        send_raw(req).await,
        StatusCode::FORBIDDEN,
        "L4: duplicate Origin must be rejected with 403"
    );

    // 4. Duplicate Referer headers (valid + evil).
    let req = Request::builder()
        .method("POST")
        .uri("/api/threads")
        .header(header::COOKIE, &cookie)
        .header(header::HOST, "hub.example")
        .header(header::REFERER, "http://hub.example/a")
        .header(header::REFERER, "http://evil.example/b")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(payload.clone()))
        .unwrap();
    assert_eq!(
        send_raw(req).await,
        StatusCode::FORBIDDEN,
        "L4: duplicate Referer must be rejected with 403"
    );

    // 5. Non-UTF-8 Referer header even when Origin is valid.
    let mut req = Request::builder()
        .method("POST")
        .uri("/api/threads")
        .header(header::COOKIE, &cookie)
        .header(header::HOST, "hub.example")
        .header(header::ORIGIN, "http://hub.example")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(payload))
        .unwrap();
    req.headers_mut().insert(
        header::REFERER,
        HeaderValue::from_bytes(b"http://hub.example/\xff").unwrap(),
    );
    assert_eq!(
        send_raw(req).await,
        StatusCode::FORBIDDEN,
        "L4: non-UTF-8 Referer must be rejected with 403"
    );
}

/// A hub with the local peer local@m1, the remote peer far@m9 and a relay token for m9.
struct ForwardHub {
    app: axum::Router,
    state: Arc<AppState>,
    human: String,
    relay: String,
}

impl ForwardHub {
    async fn new() -> Self {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let human = store
            .issue_token(&Principal::Human { id: "owner".into() }, "owner", 1)
            .unwrap();
        let (_, relay) = store
            .issue_scoped_token("relay", "m9", "relay-m9", 1)
            .unwrap();
        let state = AppState::new(store);
        state.federation.set_allow_local_federation(true);
        let hub = Self {
            app: router(Arc::clone(&state)),
            state,
            human: format!("Bearer {human}"),
            relay: format!("Bearer {relay}"),
        };
        for peer in [
            json!({ "peer": "local@m1" }),
            json!({ "peer": "far@m9", "endpoint": "http://127.0.0.1:19991" }),
        ] {
            let (st, body) = hub.post("/api/peers/register", &hub.human, None, peer).await;
            assert_eq!(st, StatusCode::OK, "{body}");
        }
        hub
    }

    async fn post(
        &self,
        uri: &str,
        auth: &str,
        nonce: Option<&str>,
        body: Value,
    ) -> (StatusCode, Value) {
        let now = now_secs().to_string();
        let mut headers = vec![("authorization", auth)];
        if let Some(nonce) = nonce {
            headers.push(("x-postbox-timestamp", &now));
            headers.push(("x-postbox-nonce", nonce));
        }
        let (st, _, body) = send_req(&self.app, "POST", uri, None, &headers, Some(body)).await;
        (st, body)
    }

    async fn forward(&self, auth: &str, nonce: Option<&str>, body: Value) -> (StatusCode, Value) {
        self.post("/api/federation/forward", auth, nonce, body).await
    }

    /// Take the messages of local@m1.
    async fn take_inbox(&self) -> Vec<Value> {
        let headers = [("authorization", self.human.as_str())];
        let uri = "/api/peers/inbox/local@m1";
        let (st, _, body) = send_req(&self.app, "GET", uri, None, &headers, None).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        body.as_array().unwrap().clone()
    }

    fn thread_count(&self) -> usize {
        self.state.store.lock().unwrap().list_threads(None).unwrap().len()
    }
}

#[tokio::test]
async fn s7_f2_endpoints_with_port_zero_or_a_backslash_get_400_on_each_route() {
    let hub = ForwardHub::new().await;
    for allow_local in [false, true] {
        hub.state.federation.set_allow_local_federation(allow_local);
        for (n, endpoint) in [
            "https://93.184.216.34:0",
            "https://[2606:2800:220:1:248:1893:25c8:1946]:0",
            "http://127.0.0.1:0",
            r"https://93.184.216.34\foo:443",
            r"https://127.0.0.1\@93.184.216.34:443",
            r"https://93.184.216.34:443/base\path",
        ]
        .into_iter()
        .enumerate()
        {
            for (route, body) in [
                (
                    "/api/peers/register",
                    json!({ "peer": "bad@m9", "endpoint": endpoint }),
                ),
                (
                    "/api/peers/ask",
                    json!({
                        "from": "local@m1",
                        "to": "far@m9",
                        "text": "status?",
                        "correlation_id": format!("ask-{allow_local}-{n}"),
                        "reply_endpoint": endpoint,
                        "wait": false
                    }),
                ),
                (
                    "/api/federation/forward",
                    json!({
                        "kind": "peer_ask",
                        "correlation_id": format!("forward-{allow_local}-{n}"),
                        "from": "far@m9",
                        "to": "local@m1",
                        "text": "status?",
                        "reply_endpoint": endpoint
                    }),
                ),
            ] {
                let (st, body) = hub.post(route, &hub.human, None, body).await;
                assert_eq!(
                    st,
                    StatusCode::BAD_REQUEST,
                    "{route} {endpoint} allow_local={allow_local}: {body}"
                );
            }
        }
    }
    assert!(hub.take_inbox().await.is_empty(), "a refused ask must not reach its target");
}

#[tokio::test]
async fn s7_f3_forwarded_ids_and_text_are_checked_before_the_nonce_is_used() {
    let hub = ForwardHub::new().await;
    let ask = |id: &str, text: &str| {
        json!({
            "kind": "peer_ask", "correlation_id": id, "from": "far@m9", "to": "local@m1", "text": text
        })
    };
    let long_id = "a".repeat(129);
    for bad_id in ["", "   ", "\t\n", "a\nb", "a\u{7f}b", &long_id] {
        for kind in ["peer_send", "peer_ask", "peer_reply"] {
            let mut body = ask(bad_id, "status?");
            body["kind"] = json!(kind);
            let (st, reply) = hub.forward(&hub.relay, Some("nonce-ask"), body).await;
            assert_eq!(st, StatusCode::BAD_REQUEST, "{kind} {bad_id:?}: {reply}");
        }
    }
    let (st, reply) = hub.forward(&hub.relay, Some("nonce-ask"), ask("ask-1", "  ")).await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{reply}");

    // No refused request used the nonce, and the id is stored without its padding.
    let (st, reply) = hub.forward(&hub.relay, Some("nonce-ask"), ask("  ask-trim-1  ", "status?")).await;
    assert_eq!(st, StatusCode::OK, "{reply}");
    assert_eq!(reply["correlation_id"], "ask-trim-1");
    assert_eq!(hub.take_inbox().await[0]["correlation_id"], "ask-trim-1");
    let (st, reply) = hub.forward(&hub.relay, Some("nonce-ask"), ask("ask-2", "status?")).await;
    assert_eq!(st, StatusCode::CONFLICT, "a used nonce must not work again: {reply}");
    for (nonce, id) in [("nonce-dup-1", "ask-trim-1"), ("nonce-dup-2", "\task-trim-1 ")] {
        let (st, reply) = hub.forward(&hub.relay, Some(nonce), ask(id, "status?")).await;
        assert_eq!(st, StatusCode::CONFLICT, "{id:?} must be a duplicate: {reply}");
    }
    let longest = "b".repeat(128);
    let (st, reply) = hub.forward(&hub.relay, Some("nonce-long"), ask(&longest, "status?")).await;
    assert_eq!(st, StatusCode::OK, "{reply}");
}

#[tokio::test]
async fn s7_f3_forwarded_reply_uses_its_nonce_only_after_the_checks() {
    let hub = ForwardHub::new().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let remote_app = axum::Router::new().fallback(|| async { (StatusCode::OK, "{}") });
    let remote = tokio::spawn(async move { axum::serve(listener, remote_app).await });
    let peer = json!({ "peer": "far@m9", "endpoint": endpoint });
    let (st, body) = hub.post("/api/peers/register", &hub.human, None, peer).await;
    assert_eq!(st, StatusCode::OK, "{body}");
    let ask = json!({
        "from": "local@m1", "to": "far@m9", "text": "status?", "correlation_id": "out-1", "wait": false
    });
    let (st, body) = hub.post("/api/peers/ask", &hub.human, None, ask).await;
    assert_eq!(st, StatusCode::ACCEPTED, "{body}");
    remote.abort();

    let reply = |from: &str, text: &str| {
        json!({ "kind": "peer_reply", "correlation_id": " out-1 ", "from": from, "text": text })
    };
    let (st, body) = hub.forward(&hub.relay, Some("nonce-reply"), reply("far", " ")).await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
    let (st, body) = hub.forward(&hub.human, Some("nonce-reply"), reply("  ", "ok")).await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "a human reply needs a sender: {body}");
    let (st, body) = hub.forward(&hub.relay, Some("nonce-reply"), reply(" far ", "ok")).await;
    assert_eq!(st, StatusCode::OK, "{body}");
    assert_eq!(body["correlation_id"], "out-1");
    let (st, body) = hub.forward(&hub.relay, Some("nonce-reply"), reply("far", "ok")).await;
    assert_eq!(st, StatusCode::CONFLICT, "{body}");
}

#[tokio::test]
async fn s7_f3_thread_handoff_requires_replay_headers_and_runs_once() {
    let hub = ForwardHub::new().await;
    let handoff = |machine: &str, slug: &str, title: &str, text: &str| {
        json!({
            "kind": "thread_handoff", "source_machine": machine, "slug": slug, "title": title, "body": text
        })
    };
    let valid = || handoff("m9", "release", "Release", "ready");

    for auth in [&hub.relay, &hub.human] {
        let (st, body) = hub.forward(auth, None, valid()).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "a handoff without replay headers: {body}");
    }
    let (st, body) = hub.forward(&hub.relay, None, handoff("m8", "release", "Release", "ready")).await;
    assert_eq!(st, StatusCode::FORBIDDEN, "the machine check comes first: {body}");
    let long_text = "x".repeat(1024 * 1024 + 1);
    for (body, expected) in [
        (handoff("m9", "bad slug!", "Release", "ready"), StatusCode::BAD_REQUEST),
        (handoff("m9", "release", " ", "ready"), StatusCode::BAD_REQUEST),
        (handoff("m9", "release", "Release", ""), StatusCode::BAD_REQUEST),
        (handoff("m9", "release", "Release", &long_text), StatusCode::PAYLOAD_TOO_LARGE),
    ] {
        let (st, reply) = hub.forward(&hub.relay, Some("nonce-handoff"), body).await;
        assert_eq!(st, expected, "{reply}");
    }
    assert_eq!(hub.thread_count(), 0);

    let (st, body) = hub.forward(&hub.relay, Some("nonce-handoff"), valid()).await;
    assert_eq!(st, StatusCode::CREATED, "no refused handoff used the nonce: {body}");
    let (st, body) = hub.forward(&hub.relay, Some("nonce-handoff"), valid()).await;
    assert_eq!(st, StatusCode::CONFLICT, "{body}");
    let (st, body) = hub.forward(&hub.relay, None, valid()).await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "a replay without the headers: {body}");
    assert_eq!(hub.thread_count(), 1);
}

#[tokio::test]
async fn s7_f3_forwarded_sender_is_trimmed_and_never_blank() {
    let hub = ForwardHub::new().await;
    for (label, auth) in [("human", &hub.human), ("relay", &hub.relay)] {
        for kind in ["peer_send", "peer_ask"] {
            let message = |id: &str, from: &str| {
                json!({
                    "kind": kind,
                    "correlation_id": format!("{label}-{kind}-{id}"),
                    "from": from,
                    "to": "local@m1",
                    "text": "hello"
                })
            };
            let (st, body) = hub.forward(auth, None, message("blank", " \t ")).await;
            assert_eq!(st, StatusCode::BAD_REQUEST, "{label} {kind}: {body}");
            assert!(hub.take_inbox().await.is_empty());

            let (st, body) = hub.forward(auth, None, message("padded", "  far@m9  ")).await;
            assert_eq!(st, StatusCode::OK, "{label} {kind}: {body}");
            let inbox = hub.take_inbox().await;
            assert_eq!(inbox.len(), 1, "{inbox:?}");
            assert_eq!(inbox[0]["from"], "far@m9", "{label} {kind}");
        }
    }
}
