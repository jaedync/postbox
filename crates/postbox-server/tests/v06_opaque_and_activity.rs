//! Integration tests for v0.6 backend deliverables:
//! 1. Opaque landing page (`web/landing.html`) & HttpOnly `postbox_session` cookie auth + logout
//! 2. Auth-gated `/src/*`, `/styles.css`, `/paintings/*` vs public PWA assets
//! 3. Real agent read/write `last_activity_at` tracking (separate from keepalive heartbeats)
//!    on `GET /api/peers`, `GET /api/activity`, and live `peer_activity` events.

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, HeaderMap, Request, StatusCode};
use postbox_core::{Config, Principal};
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
    let req = match body {
        Some(v) => b
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(v.to_string()))
            .unwrap(),
        None => b.body(Body::empty()).unwrap(),
    };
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
    for path in ["/", "/index.html"] {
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

        // Verify opaque landing page essentials.
        assert!(html.contains("<title>Postbox</title>"));
        assert!(html.contains("type=\"password\""));
        assert!(html.contains("autocomplete=\"current-password\""));
        assert!(html.contains("/api/auth/login"));
        assert!(html.contains("postbox_api_token"));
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

    // 2. Unauthenticated internal JS/CSS/paintings return 401 Unauthorized.
    for gated in [
        "/src/app.js",
        "/src/agents-view.js",
        "/styles.css",
        "/paintings/manifest.json",
        "/paintings/aic-113100.webp",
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

    let store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
    let state = AppState::new_with_config(store, ServerMode::Hub, Some(paintings_dir));
    let app = router(state);

    // 1. Login over HTTP: sets HttpOnly; SameSite=Lax; Path=/ (without Secure).
    let (st, hdrs, login_body) = json_req(
        &app,
        "POST",
        "/api/auth/login",
        &[("x-forwarded-for", "198.51.100.21")],
        Some(json!({ "password": "postbox" })),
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
        Some(json!({ "password": "postbox" })),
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

    // 3. Authenticated GET / with session cookie serves full index.html.
    let (st, _, html) = raw_req(&app, "GET", "/", &[("cookie", &cookie_header)], None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(html.contains("./src/app.js"));
    assert!(html.contains("command-palette"));
    assert!(html.contains("Mail"));

    // 4. Authenticated GET /src/app.js, /paintings/manifest.json, /paintings/aic-113100.webp, and /api/threads succeed with cookie.
    for path in [
        "/src/app.js",
        "/styles.css",
        "/paintings/manifest.json",
        "/paintings/aic-113100.webp",
        "/api/threads",
    ] {
        let (st, _, _) = raw_req(&app, "GET", path, &[("cookie", &cookie_header)], None).await;
        assert_eq!(
            st,
            StatusCode::OK,
            "expected 200 with session cookie for {path}"
        );
    }

    // 5. POST /api/auth/logout revokes the token and clears the cookie.
    let (st, logout_hdrs, logout_body) = json_req(
        &app,
        "POST",
        "/api/auth/logout",
        &[("cookie", &cookie_header)],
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

    // 6. Revoked cookie/bearer fails closed on API + /src/app.js and restores opaque landing.html on GET /.
    let (st_api, _, _) =
        raw_req(&app, "GET", "/api/threads", &[("cookie", &cookie_header)], None).await;
    assert_eq!(st_api, StatusCode::UNAUTHORIZED);

    let bearer = format!("Bearer {raw_token}");
    let (st_bearer, _, _) =
        raw_req(&app, "GET", "/api/threads", &[("authorization", &bearer)], None).await;
    assert_eq!(st_bearer, StatusCode::UNAUTHORIZED);

    let (st_js, _, _) =
        raw_req(&app, "GET", "/src/app.js", &[("cookie", &cookie_header)], None).await;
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
        Some(json!({ "password": "postbox" })),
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
