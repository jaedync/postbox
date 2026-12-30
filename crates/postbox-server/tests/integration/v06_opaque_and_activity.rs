//! Integration tests for v0.6 backend deliverables:
//! 1. Opaque landing page (`web/landing.html`) & HttpOnly `postbox_session` cookie auth + logout
//! 2. Auth-gated `/ui/<version>/*`, `/paintings/*` vs public PWA assets
//! 3. Real agent read/write `last_activity_at` tracking (separate from keepalive heartbeats)
//!    on `GET /api/peers`, `GET /api/activity`, and live `peer_activity` events.

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, HeaderMap, Request, StatusCode};
use postbox_core::{Config, Principal};
use postbox_server::web_assets::ui_version;
use postbox_server::{router, AppState, ServerMode};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

async fn raw_req(
    app: &axum::Router,
    method: &str,
    uri: &str,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, HeaderMap, String) {
    let mut b = Request::builder().method(method).uri(uri);
    for (k, v) in extra_headers {
        b = b.header(*k, *v);
    }
    let mut req = match body {
        Some(v) => b
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(v.to_string()))
            .unwrap(),
        None => b.body(Body::empty()).unwrap(),
    };
    // Simulate a local reverse proxy peer so X-Forwarded-* tests exercise trusted loopback proxy logic.
    req.extensions_mut().insert(axum::extract::ConnectInfo(
        std::net::SocketAddr::from(([127, 0, 0, 1], 12345)),
    ));
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
        .await
        .unwrap();
    (status, headers, String::from_utf8_lossy(&bytes).to_string())
}

async fn json_req(
    app: &axum::Router,
    method: &str,
    uri: &str,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, HeaderMap, Value) {
    let (status, headers, text) = raw_req(app, method, uri, extra_headers, body).await;
    let parsed = serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text));
    (status, headers, parsed)
}

fn extract_cookie_pair(headers: &HeaderMap, name: &str) -> Option<String> {
    let prefix = format!("{name}=");
    for val in headers.get_all(header::SET_COOKIE) {
        if let Ok(s) = val.to_str()
            && let Some(first) = s.split(';').next()
            && first.trim().starts_with(&prefix)
        {
            return Some(first.trim().to_string());
        }
    }
    None
}

#[tokio::test]
async fn opaque_landing_page_and_asset_auth_gates_in_hub_mode() {
    let dir = tempfile::tempdir().unwrap();
    let paintings_dir = dir.path().join("paintings");
    std::fs::create_dir_all(&paintings_dir).unwrap();
    let webp_stub = b"RIFF\x1a\x00\x00\x00WEBPVP8L\x0d\x00\x00\x00\x2f\x00\x00\x00\x10\x07\x10\x11\x11\x88\x88\xfe\x07\x00";
    std::fs::write(paintings_dir.join("aic-113100.webp"), webp_stub).unwrap();

    let store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
    let state = AppState::new_with_config(store, ServerMode::Hub, Some(paintings_dir));
    let app = router(state);

    // 1. Unauthenticated GET / and GET /index.html serve opaque landing.html with strict headers.
    for path in ["/", "/index.html", "/mail"] {
        let (st, hdrs, html) = raw_req(&app, "GET", path, &[], None).await;
        assert_eq!(st, StatusCode::OK, "expected 200 landing page for {path}");
        assert_eq!(
            hdrs.get(header::CACHE_CONTROL).and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        assert_eq!(
            hdrs.get(header::X_CONTENT_TYPE_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            hdrs.get(header::X_FRAME_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("DENY")
        );
        assert_eq!(
            hdrs.get(header::REFERRER_POLICY)
                .and_then(|v| v.to_str().ok()),
            Some("no-referrer")
        );
        let csp = hdrs
            .get(header::CONTENT_SECURITY_POLICY)
            .and_then(|v| v.to_str().ok())
            .expect("missing Content-Security-Policy header");
        assert!(csp.contains("default-src 'none'"));
        assert!(csp.contains("frame-ancestors 'none'"));

        // Verify opaque landing page essentials and HttpOnly-only cookie flow (no localStorage token write).
        assert!(html.contains("<title>Postbox</title>"));
        assert!(html.contains("type=\"password\""));
        assert!(html.contains("autocomplete=\"current-password\""));
        assert!(html.contains("/api/auth/login"));
        assert!(!html.contains("postbox_api_token"));
        assert!(!html.contains("localStorage.setItem"));
        assert!(html.contains("/manifest.webmanifest"));
        assert!(html.contains("/apple-touch-icon.png"));

        // Verify ZERO leaked workspace structure.
        for forbidden in [
            "Mail",
            "Agents",
            "Settings",
            "app.js",
            "agents-view",
            "command-palette",
            "new-thread",
        ] {
            assert!(
                !html.contains(forbidden),
                "opaque landing page {path} leaked forbidden string `{forbidden}`"
            );
        }
    }

    // 2. Unauthenticated internal JS/CSS/paintings and /api/calm/current return 401 Unauthorized.
    let ui = format!("/ui/{}", ui_version());
    for gated in [
        format!("{ui}/src/app.js").as_str(),
        &format!("{ui}/src/agents-view.js"),
        &format!("{ui}/styles.css"),
        &format!("{ui}/fonts/instrument-sans-latin.woff2"),
        "/ui/0123456789abcdef/src/app.js",
        "/paintings/manifest.json",
        "/paintings/aic-113100.webp",
        "/api/calm/current",
    ] {
        let (st, _, _) = raw_req(&app, "GET", gated, &[], None).await;
        assert_eq!(
            st,
            StatusCode::UNAUTHORIZED,
            "expected 401 for unauthenticated {gated}"
        );
    }

    // 3. Browser/PWA registration assets and deep-link redirect stay accessible.
    for public_ok in [
        "/manifest.webmanifest",
        "/apple-touch-icon.png",
        "/icon.svg",
        "/favicon.ico",
        "/favicon-32.png",
        "/icon-192.png",
        "/icon-512.png",
        "/icon-maskable-512.png",
        "/sw.js",
        "/fonts/instrument-sans-latin.woff2",
        "/fonts/ibm-plex-mono-400-latin.woff2",
    ] {
        let (st, _, _) = raw_req(&app, "GET", public_ok, &[], None).await;
        assert_eq!(
            st,
            StatusCode::OK,
            "expected 200 for public PWA asset {public_ok}"
        );
    }
    let (st_deeplink, hdrs_deeplink, _) =
        raw_req(&app, "GET", "/a/art-1234", &[], None).await;
    assert_eq!(st_deeplink, StatusCode::FOUND);
    assert_eq!(
        hdrs_deeplink
            .get(header::LOCATION)
            .and_then(|v| v.to_str().ok()),
        Some("/?artifact=art-1234")
    );
}

#[tokio::test]
async fn login_sets_httponly_cookie_unlocks_shell_and_logout_revokes_and_restores_landing() {
    let dir = tempfile::tempdir().unwrap();
    let paintings_dir = dir.path().join("paintings");
    std::fs::create_dir_all(&paintings_dir).unwrap();
    let webp_stub = b"RIFF\x1a\x00\x00\x00WEBPVP8L\x0d\x00\x00\x00\x2f\x00\x00\x00\x10\x07\x10\x11\x11\x88\x88\xfe\x07\x00";
    std::fs::write(paintings_dir.join("aic-113100.webp"), webp_stub).unwrap();

    let mut store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
    store.set_password("test-hub-pass", 100).unwrap();
    let state = AppState::new_with_config(store, ServerMode::Hub, Some(paintings_dir));
    let app = router(state);

    // 1. Login over HTTP: sets HttpOnly; SameSite=Lax; Path=/ (without Secure).
    let (st, hdrs, login_body) = json_req(
        &app,
        "POST",
        "/api/auth/login",
        &[("x-forwarded-for", "198.51.100.21")],
        Some(json!({ "password": "test-hub-pass" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "login failed: {login_body}");
    let raw_token = login_body["token"].as_str().unwrap().to_string();
    assert!(raw_token.starts_with("pbx_"));
    assert_eq!(login_body["scope"], "human");
    assert_eq!(login_body["principal_id"], "owner");

    let set_cookie = hdrs
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .expect("login response must set Set-Cookie header");
    assert!(set_cookie.contains(&format!("postbox_session={raw_token}")));
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("SameSite=Lax"));
    assert!(set_cookie.contains("Path=/"));
    assert!(!set_cookie.contains("Secure"));

    let cookie_header = extract_cookie_pair(&hdrs, "postbox_session").unwrap();

    // 2. Login behind HTTPS proxy (`X-Forwarded-Proto: https`) appends `; Secure`.
    let (st_tls, hdrs_tls, _) = json_req(
        &app,
        "POST",
        "/api/auth/login",
        &[
            ("x-forwarded-for", "198.51.100.22"),
            ("x-forwarded-proto", "https"),
        ],
        Some(json!({ "password": "test-hub-pass" })),
    )
    .await;
    assert_eq!(st_tls, StatusCode::OK);
    let tls_cookie = hdrs_tls
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .unwrap();
    assert!(
        tls_cookie.contains("Secure"),
        "expected Secure flag under X-Forwarded-Proto: https: {tls_cookie}"
    );

    // 3. Authenticated GET / with session cookie serves the app, and GET /mail serves Mail.
    let ui = format!("/ui/{}", ui_version());
    for (address, script, mark) in [("/", "channels.js", "side-list"), ("/mail", "app.js", "command-palette")] {
        let (st, _, html) = raw_req(&app, "GET", address, &[("cookie", &cookie_header)], None).await;
        assert_eq!(st, StatusCode::OK, "{address}");
        assert!(html.contains(&format!("\".{ui}/src/{script}\"")), "{address}");
        assert!(html.contains(mark), "{address}");
        assert!(!html.contains("data-session=\"none\""), "{address} has a session");
        for path in ["src/", "styles.css", "agents.css", "channels.css", "fonts/"] {
            assert!(!html.contains(&format!("\"./{path}")), "{address}: {path} has no version");
        }
    }

    // 4. Authenticated GET /ui/<version>/*, /paintings/*, /api/calm/current, and /api/threads succeed with cookie.
    let immutable = Some("private, max-age=31536000, immutable");
    for (path, expected_cc) in [
        (format!("{ui}/src/app.js").as_str(), immutable),
        (&format!("{ui}/styles.css"), immutable),
        (&format!("{ui}/agents.css"), immutable),
        (&format!("{ui}/fonts/ibm-plex-mono-400-latin.woff2"), immutable),
        ("/paintings/manifest.json", Some("private, no-cache")),
        (
            "/paintings/aic-113100.webp",
            Some("private, max-age=31536000, immutable"),
        ),
        ("/api/calm/current", None),
        ("/api/threads", None),
    ] {
        let (st, resp_hdrs, _) =
            raw_req(&app, "GET", path, &[("cookie", &cookie_header)], None).await;
        assert_eq!(
            st,
            StatusCode::OK,
            "expected 200 with session cookie for {path}"
        );
        if let Some(cc) = expected_cc {
            assert_eq!(
                resp_hdrs
                    .get(header::CACHE_CONTROL)
                    .and_then(|v| v.to_str().ok()),
                Some(cc),
                "unexpected Cache-Control for {path}"
            );
            assert_eq!(
                resp_hdrs.get(header::VARY).and_then(|v| v.to_str().ok()),
                Some("Cookie, Authorization"),
                "missing Vary header for {path}"
            );
        }
    }

    // A file of another release, or without a release, is never answered with a file of this one.
    for path in [
        "/ui/0123456789abcdef/src/app.js",
        &format!("{ui}/src/absent.js"),
        &format!("{ui}/index.html"),
        "/src/app.js",
        "/styles.css",
    ] {
        let (st, resp_hdrs, _) =
            raw_req(&app, "GET", path, &[("cookie", &cookie_header)], None).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{path}");
        let cache = resp_hdrs.get(header::CACHE_CONTROL);
        assert!(
            !path.starts_with("/ui/") || cache.is_some_and(|value| value == "no-store"),
            "{path} must not stay in a cache: {cache:?}"
        );
    }

    // 5. POST /api/auth/logout with same-origin proof revokes the token and clears the cookie.
    let (st, logout_hdrs, logout_body) = json_req(
        &app,
        "POST",
        "/api/auth/logout",
        &[
            ("cookie", &cookie_header),
            ("host", "postbox.test"),
            ("origin", "https://postbox.test"),
            ("sec-fetch-site", "same-origin"),
        ],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "logout failed: {logout_body}");
    assert_eq!(logout_body["ok"], true);
    let cleared = logout_hdrs
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .expect("logout must send clearing Set-Cookie");
    assert!(cleared.contains("postbox_session="));
    assert!(cleared.contains("Max-Age=0"));
    assert!(cleared.contains("HttpOnly"));
    assert!(cleared.contains("SameSite=Lax"));
    assert!(cleared.contains("Path=/"));

    // 6. Revoked cookie/bearer fails closed on API + app.js and restores opaque landing.html on GET /.
    let (st_api, _, _) =
        raw_req(&app, "GET", "/api/threads", &[("cookie", &cookie_header)], None).await;
    assert_eq!(st_api, StatusCode::UNAUTHORIZED);

    let bearer = format!("Bearer {raw_token}");
    let (st_bearer, _, _) =
        raw_req(&app, "GET", "/api/threads", &[("authorization", &bearer)], None).await;
    assert_eq!(st_bearer, StatusCode::UNAUTHORIZED);

    let (st_js, _, _) =
        raw_req(&app, "GET", &format!("{ui}/src/app.js"), &[("cookie", &cookie_header)], None).await;
    assert_eq!(st_js, StatusCode::UNAUTHORIZED);

    let (st_root, _, landing_again) =
        raw_req(&app, "GET", "/", &[("cookie", &cookie_header)], None).await;
    assert_eq!(st_root, StatusCode::OK);
    assert!(!landing_again.contains("app.js"));
    assert!(!landing_again.contains("command-palette"));
    assert!(landing_again.contains("type=\"password\""));

    // 7. Browser sending the stale/revoked cookie can still log back in cleanly.
    let (st_relogin, _, relogin_body) = json_req(
        &app,
        "POST",
        "/api/auth/login",
        &[
            ("cookie", &cookie_header),
            ("x-forwarded-for", "198.51.100.23"),
        ],
        Some(json!({ "password": "test-hub-pass" })),
    )
    .await;
    assert_eq!(
        st_relogin,
        StatusCode::OK,
        "stale cookie must not block re-login: {relogin_body}"
    );
}

#[tokio::test]
async fn real_agent_activity_ignores_heartbeats_and_tracks_reads_and_writes() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let alice = store
        .issue_token(&Principal::Agent { id: "alice".into() }, "alice-tok", 1)
        .unwrap();
    let bob = store
        .issue_token(&Principal::Agent { id: "bob".into() }, "bob-tok", 1)
        .unwrap();
    let carol = store
        .issue_token(&Principal::Agent { id: "carol".into() }, "carol-tok", 1)
        .unwrap();
    let dave = store
        .issue_token(&Principal::Agent { id: "dave".into() }, "dave-tok", 1)
        .unwrap();

    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(Arc::clone(&state));
    let mut hub_rx = state.subscribe_events();

    let human_auth = format!("Bearer {human}");
    let alice_auth = format!("Bearer {alice}");
    let bob_auth = format!("Bearer {bob}");
    let carol_auth = format!("Bearer {carol}");
    let dave_auth = format!("Bearer {dave}");

    // Register four peers and send multiple keepalive heartbeats + healthz checks.
    for (auth, peer, name) in [
        (&alice_auth, "alice@m1", "alice-bot"),
        (&bob_auth, "bob@m1", "bob-bot"),
        (&carol_auth, "carol@m1", "carol-bot"),
        (&dave_auth, "dave@m1", "dave-bot"),
    ] {
        let (st, _, reg) = json_req(
            &app,
            "POST",
            "/api/peers/register",
            &[("authorization", auth)],
            Some(json!({ "peer": peer, "display_name": name, "cwd": "/work" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert!(
            reg.get("last_activity_at").is_none(),
            "register must not set last_activity_at: {reg}"
        );

        for _ in 0..3 {
            let (st_hb, _, _) = json_req(
                &app,
                "POST",
                "/api/peers/heartbeat",
                &[("authorization", auth)],
                Some(json!({ "peer": peer })),
            )
            .await;
            assert_eq!(st_hb, StatusCode::OK);
        }
    }
    let (st_hz, _, _) = json_req(&app, "GET", "/healthz", &[], None).await;
    assert_eq!(st_hz, StatusCode::OK);

    // None of the four agents have `last_activity_at` after register + heartbeats + healthz.
    let (st, _, peers) =
        json_req(&app, "GET", "/api/peers", &[("authorization", &human_auth)], None).await;
    assert_eq!(st, StatusCode::OK);
    for peer_obj in peers.as_array().unwrap() {
        assert!(
            peer_obj.get("last_activity_at").is_none(),
            "heartbeat must never populate last_activity_at: {peer_obj}"
        );
    }

    let (st, _, act) =
        json_req(&app, "GET", "/api/activity", &[("authorization", &human_auth)], None).await;
    assert_eq!(st, StatusCode::OK);
    for node in act["graph"]["nodes"].as_array().unwrap() {
        assert!(
            node.get("last_activity_at").is_none(),
            "heartbeat must never populate graph node last_activity_at: {node}"
        );
    }

    // Drain any events before testing real read/write activity.
    while hub_rx.try_recv().is_ok() {}

    // Human creates a thread for read/write tests.
    let (st, _, thread) = json_req(
        &app,
        "POST",
        "/api/threads",
        &[("authorization", &human_auth)],
        Some(json!({ "slug": "act-test", "title": "Activity Test", "body": "hello agents" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = thread["id"].as_str().unwrap().to_string();

    // 1. Alice performs a real WRITE: post_message.
    let (st, _, _) = json_req(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages"),
        &[
            ("authorization", &alice_auth),
            ("x-postbox-peer", "alice@m1"),
        ],
        Some(json!({ "kind": "comment", "body": "alice write" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    // Confirm `peer_activity` HubEvent was broadcast with Alice's handle.
    let mut saw_alice_activity = false;
    while let Ok(ev) = hub_rx.try_recv() {
        if ev.kind == "peer_activity" && ev.actor_handle.as_deref() == Some("alice-bot") {
            assert_eq!(ev.phase.as_deref(), Some("alice-bot"));
            saw_alice_activity = true;
        }
    }
    assert!(
        saw_alice_activity,
        "expected peer_activity HubEvent with actor_handle=`alice-bot`"
    );

    // 2. Bob performs a real READ: mark_read + GET /api/threads/{id}/messages.
    let (st, _, _) = json_req(
        &app,
        "POST",
        &format!("/api/threads/{tid}/read"),
        &[
            ("authorization", &bob_auth),
            ("x-postbox-peer", "bob@m1"),
        ],
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 3. Carol performs a real WRITE: publish_artifact + peer_send.
    let (st, _, _) = json_req(
        &app,
        "POST",
        "/api/artifacts",
        &[
            ("authorization", &carol_auth),
            ("x-postbox-peer", "carol@m1"),
        ],
        Some(json!({
            "title": "Carol Note",
            "kind": "markdown",
            "body": "all good"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _, _) = json_req(
        &app,
        "POST",
        "/api/peers/send",
        &[("authorization", &carol_auth)],
        Some(json!({
            "from": "carol@m1",
            "to": "dave@m1",
            "text": "ping for dave"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 4. Dave still has NO activity yet (receiving a message without reading it is NOT Dave's activity).
    let (st, _, peers_mid) =
        json_req(&app, "GET", "/api/peers", &[("authorization", &human_auth)], None).await;
    assert_eq!(st, StatusCode::OK);
    let find_peer = |list: &Value, addr: &str| {
        list.as_array()
            .unwrap()
            .iter()
            .find(|p| p["address"] == addr)
            .unwrap()
            .clone()
    };
    assert!(find_peer(&peers_mid, "alice@m1")["last_activity_at"].as_u64().is_some());
    assert!(find_peer(&peers_mid, "bob@m1")["last_activity_at"].as_u64().is_some());
    assert!(find_peer(&peers_mid, "carol@m1")["last_activity_at"].as_u64().is_some());
    assert!(
        find_peer(&peers_mid, "dave@m1")
            .get("last_activity_at")
            .is_none(),
        "dave has not read or written yet"
    );

    // 5. Dave times out on `/api/wait` -> must NOT record activity!
    let (st_to, _, _) = json_req(
        &app,
        "GET",
        "/api/wait?peer=dave@m1&timeout_ms=20",
        &[
            ("authorization", &dave_auth),
            ("x-postbox-peer", "dave@m1"),
        ],
        None,
    )
    .await;
    assert_eq!(st_to, StatusCode::REQUEST_TIMEOUT);
    let (_, _, peers_after_to) =
        json_req(&app, "GET", "/api/peers", &[("authorization", &human_auth)], None).await;
    assert!(
        find_peer(&peers_after_to, "dave@m1")
            .get("last_activity_at")
            .is_none(),
        "timed-out /api/wait must not record activity"
    );

    // 6. Dave receives a matched event on `/api/wait?peer=dave@m1&since=0` -> records real read activity!
    let (st_wait, _, wait_body) = json_req(
        &app,
        "GET",
        "/api/wait?peer=dave@m1&since=0&timeout_ms=500",
        &[
            ("authorization", &dave_auth),
            ("x-postbox-peer", "dave@m1"),
        ],
        None,
    )
    .await;
    assert_eq!(st_wait, StatusCode::OK, "wait match failed: {wait_body}");
    assert_eq!(wait_body["matched"], true);

    // 7. Verify `last_activity_at` appears for all four agents on BOTH `/api/peers` and `/api/activity`.
    let (st, _, peers_final) =
        json_req(&app, "GET", "/api/peers", &[("authorization", &human_auth)], None).await;
    assert_eq!(st, StatusCode::OK);
    for addr in ["alice@m1", "bob@m1", "carol@m1", "dave@m1"] {
        let pv = find_peer(&peers_final, addr);
        assert!(
            pv["last_activity_at"].as_u64().is_some(),
            "expected last_activity_at on /api/peers for {addr}: {pv}"
        );
    }

    let (st, _, act_final) =
        json_req(&app, "GET", "/api/activity", &[("authorization", &human_auth)], None).await;
    assert_eq!(st, StatusCode::OK);
    let nodes = act_final["graph"]["nodes"].as_array().unwrap();
    for addr in ["alice@m1", "bob@m1", "carol@m1", "dave@m1"] {
        let node = nodes
            .iter()
            .find(|n| n["id"] == addr)
            .unwrap_or_else(|| panic!("missing graph node for {addr}: {nodes:?}"));
        assert!(
            node["last_activity_at"].as_u64().is_some(),
            "expected last_activity_at on /api/activity graph node for {addr}: {node}"
        );
    }

    // 8. Verify GET /api/threads/{id}/messages also records real read activity for an agent without prior activity.
    let eve = {
        let mut st_guard = state.store.lock().unwrap();
        st_guard
            .issue_token(&Principal::Agent { id: "eve".into() }, "eve-tok", 1)
            .unwrap()
    };
    let eve_auth = format!("Bearer {eve}");
    let (st, _, _) = json_req(
        &app,
        "POST",
        "/api/peers/register",
        &[("authorization", &eve_auth)],
        Some(json!({ "peer": "eve@m1", "display_name": "eve-bot", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = json_req(
        &app,
        "GET",
        &format!("/api/threads/{tid}/messages"),
        &[
            ("authorization", &eve_auth),
            ("x-postbox-peer", "eve@m1"),
        ],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, peers_eve) =
        json_req(&app, "GET", "/api/peers", &[("authorization", &human_auth)], None).await;
    assert!(
        find_peer(&peers_eve, "eve@m1")["last_activity_at"]
            .as_u64()
            .is_some(),
        "GET /api/threads/{{id}}/messages must record agent read activity"
    );

    // 9. Disconnect does NOT touch last_activity_at for an idle peer.
    let frank = {
        let mut st_guard = state.store.lock().unwrap();
        st_guard
            .issue_token(&Principal::Agent { id: "frank".into() }, "frank-tok", 1)
            .unwrap()
    };
    let frank_auth = format!("Bearer {frank}");
    let (st, _, _) = json_req(
        &app,
        "POST",
        "/api/peers/register",
        &[("authorization", &frank_auth)],
        Some(json!({ "peer": "frank@m1", "display_name": "frank-bot", "cwd": "/work" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = json_req(
        &app,
        "POST",
        "/api/peers/disconnect",
        &[("authorization", &frank_auth)],
        Some(json!({ "peer": "frank@m1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, peers_frank) =
        json_req(&app, "GET", "/api/peers", &[("authorization", &human_auth)], None).await;
    assert!(
        find_peer(&peers_frank, "frank@m1")
            .get("last_activity_at")
            .is_none(),
        "disconnect must not record last_activity_at"
    );
}

#[tokio::test]
async fn cookie_csrf_protection_destructive_get_block_raw_logout_and_rightmost_proto() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
    store.set_password("test-csrf-pass", 100).unwrap();
    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(Arc::clone(&state));

    // 1. Login and verify rightmost X-Forwarded-Proto precedence (`https, http` -> NOT Secure; `http, https` -> Secure).
    let (st_http_last, hdrs_http_last, _) = json_req(
        &app,
        "POST",
        "/api/auth/login",
        &[
            ("x-forwarded-for", "198.51.100.41"),
            ("x-forwarded-proto", "https, http"),
        ],
        Some(json!({ "password": "test-csrf-pass" })),
    )
    .await;
    assert_eq!(st_http_last, StatusCode::OK);
    let sc_http = hdrs_http_last
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .unwrap();
    assert!(
        !sc_http.contains("Secure"),
        "rightmost http must not mark cookie Secure: {sc_http}"
    );

    let (st_https_last, hdrs_https_last, login_body) = json_req(
        &app,
        "POST",
        "/api/auth/login",
        &[
            ("x-forwarded-for", "198.51.100.42"),
            ("x-forwarded-proto", "http, https"),
        ],
        Some(json!({ "password": "test-csrf-pass" })),
    )
    .await;
    assert_eq!(st_https_last, StatusCode::OK);
    let sc_https = hdrs_https_last
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .unwrap();
    assert!(
        sc_https.contains("Secure"),
        "rightmost https must mark cookie Secure: {sc_https}"
    );

    let cookie_header = extract_cookie_pair(&hdrs_https_last, "postbox_session").unwrap();
    let raw_token = login_body["token"].as_str().unwrap().to_string();

    // 2. Cookie-authenticated writes reject cross-site, cross-origin, null-origin, and missing-proof requests with 403.
    let thread_body = json!({ "slug": "csrf-test", "title": "CSRF test" });
    for (label, extra) in [
        (
            "cross-site Sec-Fetch-Site",
            vec![
                ("cookie", cookie_header.as_str()),
                ("host", "postbox.test"),
                ("sec-fetch-site", "cross-site"),
            ],
        ),
        (
            "cross-origin Origin",
            vec![
                ("cookie", cookie_header.as_str()),
                ("host", "postbox.test"),
                ("origin", "https://evil.example"),
            ],
        ),
        (
            "null Origin",
            vec![
                ("cookie", cookie_header.as_str()),
                ("host", "postbox.test"),
                ("origin", "null"),
            ],
        ),
        (
            "missing same-origin proof",
            vec![("cookie", cookie_header.as_str()), ("host", "postbox.test")],
        ),
    ] {
        let (st, _, body) =
            json_req(&app, "POST", "/api/threads", &extra, Some(thread_body.clone())).await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "expected 403 for {label}, got {st}: {body}"
        );
    }

    // 3. Same-origin cookie-authenticated write succeeds.
    let (st_ok, _, _) = json_req(
        &app,
        "POST",
        "/api/threads",
        &[
            ("cookie", cookie_header.as_str()),
            ("host", "postbox.test"),
            ("origin", "https://postbox.test"),
            ("sec-fetch-site", "same-origin"),
        ],
        Some(thread_body),
    )
    .await;
    assert_eq!(st_ok, StatusCode::CREATED);

    // 4. Cookie-authenticated GET /api/peers/inbox/{peer} is blocked with 403 (preventing destructive-GET CSRF).
    let (st_inbox_cookie, _, _) = json_req(
        &app,
        "GET",
        "/api/peers/inbox/owner",
        &[("cookie", cookie_header.as_str())],
        None,
    )
    .await;
    assert_eq!(st_inbox_cookie, StatusCode::FORBIDDEN);

    // 5. Raw `Authorization: <tok>` (without `Bearer ` prefix) revokes cleanly on POST /api/auth/logout.
    let (st_logout, _, _) = json_req(
        &app,
        "POST",
        "/api/auth/logout",
        &[("authorization", raw_token.as_str())],
        None,
    )
    .await;
    assert_eq!(st_logout, StatusCode::OK);

    let (st_after, _, _) = json_req(
        &app,
        "GET",
        "/api/threads",
        &[("authorization", raw_token.as_str())],
        None,
    )
    .await;
    assert_eq!(
        st_after,
        StatusCode::UNAUTHORIZED,
        "raw Authorization token must be revoked by logout"
    );
}

#[tokio::test]
async fn ui_version_fingerprint_propagates_across_index_healthz_api_and_sse_hello() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "web-ver", 1_700_000_000)
        .unwrap();
    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(state);

    // 1. /healthz exposes ui_version in JSON and X-Postbox-UI-Version header.
    let (st_h, hdrs_h, body_h) = json_req(&app, "GET", "/healthz", &[], None).await;
    assert_eq!(st_h, StatusCode::OK);
    let ui_ver = body_h["ui_version"]
        .as_str()
        .expect("healthz must include ui_version")
        .to_string();
    assert_eq!(ui_ver.len(), 16);
    assert!(ui_ver.bytes().all(|b| b.is_ascii_hexdigit()));
    assert_eq!(
        hdrs_h
            .get("x-postbox-ui-version")
            .and_then(|v| v.to_str().ok()),
        Some(ui_ver.as_str())
    );

    // 2. Authenticated GET / injects the exact ui_version into <meta name="postbox-ui-version"> and header.
    let cookie = format!("postbox_session={human_tok}");
    let (st_idx, hdrs_idx, html) = raw_req(&app, "GET", "/", &[("cookie", &cookie)], None).await;
    assert_eq!(st_idx, StatusCode::OK);
    assert!(html.contains(&format!(
        "<meta name=\"postbox-ui-version\" content=\"{ui_ver}\">"
    )));
    assert!(!html.contains("__POSTBOX_UI_VERSION__"));
    assert_eq!(
        hdrs_idx
            .get("x-postbox-ui-version")
            .and_then(|v| v.to_str().ok()),
        Some(ui_ver.as_str())
    );

    // 3. Authenticated API responses carry X-Postbox-UI-Version.
    let auth = format!("Bearer {human_tok}");
    let (st_api, hdrs_api, _) =
        json_req(&app, "GET", "/api/threads", &[("authorization", &auth)], None).await;
    assert_eq!(st_api, StatusCode::OK);
    assert_eq!(
        hdrs_api
            .get("x-postbox-ui-version")
            .and_then(|v| v.to_str().ok()),
        Some(ui_ver.as_str())
    );

    // 4. SSE stream response carries X-Postbox-UI-Version header without injecting synthetic events.
    let req = Request::builder()
        .method("GET")
        .uri("/api/events")
        .header(header::AUTHORIZATION, &auth)
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get("x-postbox-ui-version")
            .and_then(|v| v.to_str().ok()),
        Some(ui_ver.as_str())
    );
    assert_eq!(
        resp.headers()
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-cache, no-transform")
    );
    assert_eq!(
        resp.headers()
            .get("x-accel-buffering")
            .and_then(|v| v.to_str().ok()),
        Some("no")
    );
}

#[tokio::test]
async fn sse_expired_ticket_falls_back_to_valid_session_cookie_and_fails_closed_otherwise() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (tok_rec, human_tok) = store
        .issue_scoped_token("human", "owner", "sse-cookie-test", 1000)
        .unwrap();
    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(Arc::clone(&state));
    let cookie = format!("postbox_session={human_tok}");

    // 1. Expired/unknown `?ticket=` WITH valid `postbox_session` cookie succeeds (200 OK).
    let req_fallback = Request::builder()
        .method("GET")
        .uri("/api/events?ticket=expired-or-unknown-ticket")
        .header(header::COOKIE, &cookie)
        .body(Body::empty())
        .unwrap();
    let resp_fallback = app.clone().oneshot(req_fallback).await.unwrap();
    assert_eq!(
        resp_fallback.status(),
        StatusCode::OK,
        "expired SSE ticket must fall back cleanly to valid HttpOnly session cookie"
    );

    // 2. Expired/unknown `?ticket=` WITHOUT cookie still fails closed with 401.
    let req_no_cookie = Request::builder()
        .method("GET")
        .uri("/api/events?ticket=expired-or-unknown-ticket")
        .body(Body::empty())
        .unwrap();
    let resp_no_cookie = app.clone().oneshot(req_no_cookie).await.unwrap();
    assert_eq!(resp_no_cookie.status(), StatusCode::UNAUTHORIZED);

    // 3. Expired/unknown `?ticket=` WITH invalid cookie still fails closed with 401.
    let req_bad_cookie = Request::builder()
        .method("GET")
        .uri("/api/events?ticket=expired-or-unknown-ticket")
        .header(header::COOKIE, "postbox_session=pb_invalid_session_cookie")
        .body(Body::empty())
        .unwrap();
    let resp_bad_cookie = app.clone().oneshot(req_bad_cookie).await.unwrap();
    assert_eq!(resp_bad_cookie.status(), StatusCode::UNAUTHORIZED);

    // 4. Revoking the session token causes expired ticket + revoked cookie to fail closed with 401.
    {
        let mut store = state.store.lock().unwrap();
        store.revoke_token(&tok_rec.id, 1010).unwrap();
    }
    let req_revoked = Request::builder()
        .method("GET")
        .uri("/api/events?ticket=expired-or-unknown-ticket")
        .header(header::COOKIE, &cookie)
        .body(Body::empty())
        .unwrap();
    let resp_revoked = app.clone().oneshot(req_revoked).await.unwrap();
    assert_eq!(resp_revoked.status(), StatusCode::UNAUTHORIZED);
}
