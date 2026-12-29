//! Regression tests for Postbox audit batch PR PB-1:
//! - PB-H1: `HEAD /api/peers/inbox/{peer}` blocks cookie auth and never drains queued messages.
//! - PB-H3: `POST /api/auth/device/start` enforces per-IP rate limits and active-session quotas.
//! - PB-M2: `reply_endpoint` checks registered peers before DNS lookup and avoids error oracles.

use std::future::{poll_fn, Future};
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::task::Poll;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, HeaderMap, Request, StatusCode};
use postbox_core::{Config, Principal};
use postbox_server::{router, AppState, ServerMode};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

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
async fn pb_h1_head_peer_inbox_blocks_cookie_auth_and_never_drains_messages() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    store.set_password("pb-h1-secret", 100).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "human", 100)
        .unwrap();
    let worker_tok = store
        .issue_token(&Principal::Agent { id: "worker".into() }, "worker", 100)
        .unwrap();
    let sender_tok = store
        .issue_token(&Principal::Agent { id: "sender".into() }, "sender", 100)
        .unwrap();
    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(Arc::clone(&state));
    let client_ip: IpAddr = "203.0.113.11".parse().unwrap();

    // Sign in to obtain a real `postbox_session` human cookie.
    let (st_login, hdrs_login, _) = send_req(
        &app,
        "POST",
        "/api/auth/login",
        Some(client_ip),
        &[],
        Some(json!({ "password": "pb-h1-secret" })),
    )
    .await;
    assert_eq!(st_login, StatusCode::OK);
    let cookie = extract_session_cookie_pair(&hdrs_login).expect("login must set session cookie");

    // Enqueue one message for `worker@node`.
    let sender_auth = format!("Bearer {sender_tok}");
    let (st_send, _, body_send) = send_req(
        &app,
        "POST",
        "/api/peers/send",
        Some(client_ip),
        &[("authorization", sender_auth.as_str())],
        Some(json!({
            "from": "sender@node",
            "to": "worker@node",
            "text": "do-not-drain-on-head"
        })),
    )
    .await;
    assert_eq!(st_send, StatusCode::OK, "{body_send}");

    // 1. Unauthenticated HEAD fails closed with 401.
    let (st_unauth, _, _) = send_req(
        &app,
        "HEAD",
        "/api/peers/inbox/worker@node",
        Some(client_ip),
        &[],
        None,
    )
    .await;
    assert_eq!(st_unauth, StatusCode::UNAUTHORIZED);

    // 2. Cookie-authenticated HEAD without Origin/Sec-Fetch-Site is blocked with 403 (matching GET).
    let (st_cookie_head, _, _) = send_req(
        &app,
        "HEAD",
        "/api/peers/inbox/worker@node",
        Some(client_ip),
        &[("cookie", cookie.as_str())],
        None,
    )
    .await;
    assert_eq!(
        st_cookie_head,
        StatusCode::FORBIDDEN,
        "cookie-authenticated HEAD on peer inbox must be rejected with 403"
    );

    // 3. Cookie-authenticated HEAD even with same-origin headers is still blocked with 403.
    let (st_cookie_same_origin, _, _) = send_req(
        &app,
        "HEAD",
        "/api/peers/inbox/worker@node",
        Some(client_ip),
        &[
            ("cookie", cookie.as_str()),
            ("host", "postbox.test"),
            ("origin", "https://postbox.test"),
            ("sec-fetch-site", "same-origin"),
        ],
        None,
    )
    .await;
    assert_eq!(st_cookie_same_origin, StatusCode::FORBIDDEN);

    // 4. Cookie-authenticated GET remains blocked with 403.
    let (st_cookie_get, _, _) = send_req(
        &app,
        "GET",
        "/api/peers/inbox/worker@node",
        Some(client_ip),
        &[("cookie", cookie.as_str())],
        None,
    )
    .await;
    assert_eq!(st_cookie_get, StatusCode::FORBIDDEN);

    // 5. Bearer-authenticated HEAD (agent or human) returns 405 Method Not Allowed and never drains.
    let worker_auth = format!("Bearer {worker_tok}");
    let human_auth = format!("Bearer {human_tok}");
    for auth in [&worker_auth, &human_auth] {
        let (st_head, hdrs_head, _) = send_req(
            &app,
            "HEAD",
            "/api/peers/inbox/worker@node",
            Some(client_ip),
            &[("authorization", auth.as_str())],
            None,
        )
        .await;
        assert_eq!(
            st_head,
            StatusCode::METHOD_NOT_ALLOWED,
            "bearer HEAD on peer inbox must return 405 Method Not Allowed"
        );
        let allow = hdrs_head
            .get(header::ALLOW)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(
            !allow.contains("HEAD"),
            "Allow header must not advertise HEAD: {allow}"
        );
    }

    // 6. Follow-up POST still receives the queued message intact.
    let (st_post, _, inbox) = send_req(
        &app,
        "POST",
        "/api/peers/inbox/worker@node",
        Some(client_ip),
        &[("authorization", worker_auth.as_str())],
        None,
    )
    .await;
    assert_eq!(st_post, StatusCode::OK, "{inbox}");
    let msgs = inbox.as_array().expect("inbox response must be a JSON array");
    assert_eq!(msgs.len(), 1, "HEAD requests must never drain queued messages: {inbox}");
    assert_eq!(msgs[0]["text"], "do-not-drain-on-head");
}

#[tokio::test]
async fn pb_h3_device_start_per_ip_limit_prevents_global_lockout() {
    let store = Store::open_in_memory(Config::default()).unwrap();
    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(Arc::clone(&state));

    let attacker_ip: IpAddr = "203.0.113.10".parse().unwrap();
    let victim_ip: IpAddr = "203.0.113.20".parse().unwrap();

    // 1. One attacker IP requesting max-TTL sessions hits its per-IP quota well below 1,024.
    let mut admitted = 0usize;
    let mut blocked_headers = None;
    for i in 0..64usize {
        let (st, hdrs, _) = send_req(
            &app,
            "POST",
            "/api/auth/device/start",
            Some(attacker_ip),
            &[],
            Some(json!({ "label": format!("flood-{i}"), "expires_in": 900 })),
        )
        .await;
        if st == StatusCode::TOO_MANY_REQUESTS {
            blocked_headers = Some(hdrs);
            break;
        }
        assert_eq!(st, StatusCode::OK, "admitted start #{i} must return 200");
        admitted += 1;
    }
    assert!(
        (4..=32).contains(&admitted),
        "per-IP cap must allow short bursts and block well below 1,024; admitted {admitted}"
    );
    let blocked_hdrs = blocked_headers.expect("attacker IP must hit 429 Too Many Requests");
    assert!(
        blocked_hdrs
            .get(header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .is_some_and(|secs| secs >= 1),
        "429 response must include a positive Retry-After header"
    );

    // 2. A distinct client IP is unaffected and succeeds immediately.
    let (st_victim, _, body_victim) = send_req(
        &app,
        "POST",
        "/api/auth/device/start",
        Some(victim_ip),
        &[],
        Some(json!({ "label": "legit-cli", "expires_in": 300 })),
    )
    .await;
    assert_eq!(
        st_victim,
        StatusCode::OK,
        "other IPs must not be locked out by attacker IP: {body_victim}"
    );

    // 3. When ConnectInfo is absent (`None`), rotating X-Forwarded-For fails closed under one key.
    let mut none_blocked = false;
    for i in 0..64usize {
        let xff = format!("198.51.100.{}", (i % 250) + 1);
        let (st, _, _) = send_req(
            &app,
            "POST",
            "/api/auth/device/start",
            None,
            &[("x-forwarded-for", xff.as_str())],
            Some(json!({ "label": format!("none-{i}"), "expires_in": 900 })),
        )
        .await;
        if st == StatusCode::TOO_MANY_REQUESTS {
            none_blocked = true;
            break;
        }
        assert_eq!(st, StatusCode::OK);
    }
    assert!(
        none_blocked,
        "absent peer_ip must fail closed and ignore rotating X-Forwarded-For"
    );

    // 4. Behind a trusted loopback proxy, spoofed left XFF entries share the rightmost client IP,
    //    while a distinct downstream client behind the same proxy still succeeds.
    let loopback: IpAddr = "127.0.0.1".parse().unwrap();
    let mut proxied_blocked = false;
    for i in 0..64usize {
        let xff = format!("198.51.100.{}, 192.0.2.50", (i % 200) + 1);
        let (st, _, _) = send_req(
            &app,
            "POST",
            "/api/auth/device/start",
            Some(loopback),
            &[("x-forwarded-for", xff.as_str())],
            Some(json!({ "label": format!("proxy-{i}"), "expires_in": 900 })),
        )
        .await;
        if st == StatusCode::TOO_MANY_REQUESTS {
            proxied_blocked = true;
            break;
        }
        assert_eq!(st, StatusCode::OK);
    }
    assert!(
        proxied_blocked,
        "spoofed left X-Forwarded-For entries must not bypass per-IP device start limit"
    );

    let (st_proxy_other, _, body_proxy_other) = send_req(
        &app,
        "POST",
        "/api/auth/device/start",
        Some(loopback),
        &[("x-forwarded-for", "192.0.2.51")],
        Some(json!({ "label": "proxy-legit", "expires_in": 300 })),
    )
    .await;
    assert_eq!(
        st_proxy_other,
        StatusCode::OK,
        "other downstream IP behind loopback proxy must succeed: {body_proxy_other}"
    );
}

#[test]
fn pb_m2_reply_endpoint_checks_registered_peers_before_dns_and_uses_uniform_403() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "owner", 1)
        .unwrap();
    let agent_tok = store
        .issue_token(&Principal::Agent { id: "worker".into() }, "worker", 1)
        .unwrap();
    let (_, relay_tok) = store
        .issue_scoped_token("relay", "m9", "relay-m9", 1)
        .unwrap();

    // Single blocking thread parked for the entire check: any `tokio::net::lookup_host` call
    // would stay `Poll::Pending` instead of completing immediately.
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();

    runtime.block_on(async {
        let state = AppState::new(store);
        assert!(
            !state.federation.allows_local_federation(),
            "test requires allow_local_federation=false"
        );
        let app = router(Arc::clone(&state));

        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let busy = tokio::task::spawn_blocking(move || {
            let _ = started_tx.send(());
            let _ = release_rx.recv();
        });
        started_rx.await.unwrap();

        struct ReleaseOnDrop(Option<std::sync::mpsc::Sender<()>>);
        impl Drop for ReleaseOnDrop {
            fn drop(&mut self) {
                if let Some(tx) = self.0.take() {
                    let _ = tx.send(());
                }
            }
        }
        let release_guard = ReleaseOnDrop(Some(release_tx));

        let endpoints = [
            "https://nonexistent.invalid:7740",
            "https://127.0.0.1:7740",
            "https://localhost:7740",
            "https://93.184.216.34:7740",
        ];

        // 1. POST /api/peers/ask with Agent token must reject all unregistered endpoints
        //    immediately (zero DNS lookup) with the exact same 403 error message.
        let agent_auth = format!("Bearer {agent_tok}");
        let agent_hdrs = [("authorization", agent_auth.as_str())];
        let mut ask_errors = Vec::new();
        for (i, ep) in endpoints.iter().enumerate() {
            let mut fut = std::pin::pin!(send_req(
                &app,
                "POST",
                "/api/peers/ask",
                None,
                &agent_hdrs,
                Some(json!({
                    "from": "worker@m1",
                    "to": "target@m1",
                    "text": "ping",
                    "correlation_id": format!("pb-m2-ask-{i}"),
                    "reply_endpoint": ep,
                    "wait": false
                })),
            ));
            let immediate = poll_fn(|cx| Poll::Ready(fut.as_mut().poll(cx))).await;
            let Poll::Ready((st, _, body)) = immediate else {
                panic!("POST /api/peers/ask triggered async DNS for unregistered endpoint `{ep}`");
            };
            assert_eq!(st, StatusCode::FORBIDDEN, "ask endpoint `{ep}`: {body}");
            ask_errors.push(body["error"].as_str().unwrap_or("").to_string());
        }
        assert!(
            ask_errors
                .iter()
                .all(|e| e == "reply_endpoint must match a registered peer endpoint"),
            "all unregistered ask reply_endpoints must return the same 403 error, got: {ask_errors:?}"
        );

        // 2. POST /api/federation/forward (`peer_ask`) with Human token must reject all
        //    unregistered endpoints immediately (zero DNS lookup) with the exact same 403 error.
        let human_auth = format!("Bearer {human_tok}");
        let human_hdrs = [("authorization", human_auth.as_str())];
        let mut fwd_errors = Vec::new();
        for (i, ep) in endpoints.iter().enumerate() {
            let mut fut = std::pin::pin!(send_req(
                &app,
                "POST",
                "/api/federation/forward",
                None,
                &human_hdrs,
                Some(json!({
                    "kind": "peer_ask",
                    "correlation_id": format!("pb-m2-fwd-{i}"),
                    "from": "far@m9",
                    "to": "worker@m1",
                    "text": "ping",
                    "reply_endpoint": ep
                })),
            ));
            let immediate = poll_fn(|cx| Poll::Ready(fut.as_mut().poll(cx))).await;
            let Poll::Ready((st, _, body)) = immediate else {
                panic!("POST /api/federation/forward triggered async DNS for unregistered endpoint `{ep}`");
            };
            assert_eq!(st, StatusCode::FORBIDDEN, "forward endpoint `{ep}`: {body}");
            fwd_errors.push(body.as_str().unwrap_or("").to_string());
        }
        assert!(
            fwd_errors
                .iter()
                .all(|e| e == "reply_endpoint must match a registered peer endpoint"),
            "all unregistered forward reply_endpoints must return the same 403 error, got: {fwd_errors:?}"
        );

        // 3. Malformed reply_endpoint still returns 400 Bad Request immediately without DNS.
        let mut bad_fut = std::pin::pin!(send_req(
            &app,
            "POST",
            "/api/peers/ask",
            None,
            &agent_hdrs,
            Some(json!({
                "from": "worker@m1",
                "to": "target@m1",
                "text": "ping",
                "correlation_id": "pb-m2-bad-port",
                "reply_endpoint": "https://93.184.216.34:0",
                "wait": false
            })),
        ));
        let bad_immediate = poll_fn(|cx| Poll::Ready(bad_fut.as_mut().poll(cx))).await;
        let Poll::Ready((st_bad, _, body_bad)) = bad_immediate else {
            panic!("malformed reply_endpoint must not trigger DNS");
        };
        assert_eq!(st_bad, StatusCode::BAD_REQUEST, "{body_bad}");

        // 4. Register a remote peer on m9 with a public IP, then confirm a Relay token for m9
        //    still gets immediate uniform 403 for unregistered endpoints without DNS.
        let _ = send_req(
            &app,
            "POST",
            "/api/peers/register",
            None,
            &[("authorization", human_auth.as_str())],
            Some(json!({
                "peer": "far@m9",
                "endpoint": "https://93.184.216.34:7740"
            })),
        )
        .await;
        let relay_auth = format!("Bearer {relay_tok}");
        let relay_hdrs = [("authorization", relay_auth.as_str())];
        let mut relay_fut = std::pin::pin!(send_req(
            &app,
            "POST",
            "/api/federation/forward",
            None,
            &relay_hdrs,
            Some(json!({
                "kind": "peer_ask",
                "correlation_id": "pb-m2-relay-unreg",
                "from": "far@m9",
                "to": "worker@m1",
                "text": "ping",
                "reply_endpoint": "https://nonexistent.invalid:7740"
            })),
        ));
        let relay_immediate = poll_fn(|cx| Poll::Ready(relay_fut.as_mut().poll(cx))).await;
        let Poll::Ready((st_relay, _, body_relay)) = relay_immediate else {
            panic!("relay forward triggered async DNS for unregistered reply_endpoint");
        };
        assert_eq!(st_relay, StatusCode::FORBIDDEN, "{body_relay}");
        assert_eq!(
            body_relay.as_str().unwrap_or(""),
            "reply_endpoint must match a registered peer endpoint"
        );

        drop(release_guard);
        busy.await.unwrap();
    });
}
