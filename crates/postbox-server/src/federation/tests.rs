use super::http_client::{decode_chunked_body, parse_http_url};
use super::*;

#[test]
fn sha256_matches_nist_test_vectors() {
    assert_eq!(
        sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(
        sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    );
}

#[test]
fn chunked_decoder_and_url_parser() {
    let decoded = decode_chunked_body(b"5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n").unwrap();
    assert_eq!(decoded, b"hello world");

    let (h, p, path) = parse_http_url("http://127.0.0.1:7740/api/search?q=test").unwrap();
    assert_eq!(
        (h.as_str(), p, path.as_str()),
        ("127.0.0.1", 7740, "/api/search?q=test")
    );

    assert!(parse_http_url("https://example.com/api").is_err());
}

fn assert_malformed_chunked(raw: &[u8]) {
    let decoded = decode_chunked_body(raw).map(|body| body.len());
    assert!(
        matches!(decoded, Err(HttpClientError::MalformedResponse(_))),
        "{:?} must be a malformed chunked body, got {decoded:?}",
        String::from_utf8_lossy(&raw[..raw.len().min(80)])
    );
}

#[test]
fn s7_f1_chunked_decoder_rejects_sizes_that_overflow_the_cursor() {
    assert_malformed_chunked(b"fffffffffffffffe\r\nabc\r\n0\r\n\r\n");
    assert_malformed_chunked(b"ffffffffffffffff\r\n");
    assert_malformed_chunked(b"5\r\nhello\r\nfffffffffffffff0\r\nabc\r\n0\r\n\r\n");
}

#[test]
fn s7_f1_chunked_decoder_rejects_bad_sizes_and_missing_framing() {
    for raw in [
        b"+5\r\nhello\r\n0\r\n\r\n".as_slice(),
        b"-0\r\n\r\n",
        b"0x5\r\nhello\r\n0\r\n\r\n",
        b"\r\nhello\r\n0\r\n\r\n",
        b";ext=1\r\nhello\r\n0\r\n\r\n",
        b"5\r\nhelloXX0\r\n\r\n",
        b"5\r\nhello\r\n",
        b"",
        b"0\r\n",
        b"5\r\nhello\r\n0\r\n",
        b"5\r\nhello\r\n0\r\nX-Check: 1\r\n",
        b"5\r\nhello\r\n0\r\nno-colon\r\n\r\n",
        b"5\r\nhello\r\n0\r\nX-Bad: \xff\r\n\r\n",
        b"5\r\nhello\r\n0\r\n\r\nextra",
    ] {
        assert_malformed_chunked(raw);
    }
}

#[test]
fn s7_f1_chunked_decoder_accepts_extensions_trailers_and_the_size_limit() {
    for raw in [
        b"5\r\nhello\r\n0\r\nX-Check: 1\r\n\r\n".as_slice(),
        b"5;name=value\r\nhello\r\n0;last\r\nX-A: 1\r\nX-B:\r\n\r\n",
        b"2\r\nhe\r\n3\r\nllo\r\n000\r\n\r\n",
    ] {
        assert_eq!(decode_chunked_body(raw).unwrap(), b"hello");
    }
    assert_eq!(decode_chunked_body(b"0\r\n\r\n").unwrap(), b"");

    let limit = MAX_HTTP_RESPONSE_BYTES as usize;
    let chunked = |sizes: &[usize]| {
        let mut raw = Vec::new();
        for size in sizes {
            raw.extend_from_slice(format!("{size:X}\r\n").as_bytes());
            raw.resize(raw.len() + size, b'A');
            raw.extend_from_slice(b"\r\n");
        }
        raw.extend_from_slice(b"0\r\n\r\n");
        raw
    };
    assert_eq!(decode_chunked_body(&chunked(&[limit - 1, 1])).unwrap().len(), limit);
    assert_malformed_chunked(&chunked(&[limit + 1]));
    assert_malformed_chunked(&chunked(&[limit - 1, 2]));
}

#[test]
fn s7_f1_property_chunked_decoder_round_trips_and_rejects_every_truncation() {
    let mut seed: u64 = 0x0dec_0de5_eed5_0001;
    let mut next = |bound: usize| {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (seed >> 33) as usize % bound
    };
    for _ in 0..200 {
        let mut body = Vec::new();
        let mut raw = Vec::new();
        for _ in 0..next(4) {
            // CR, LF and hex digits in the data must not confuse the framing.
            let chunk: Vec<u8> = (0..=next(9)).map(|_| b"\r\n0a5;:"[next(7)]).collect();
            raw.extend_from_slice(format!("{:x}\r\n", chunk.len()).as_bytes());
            raw.extend_from_slice(&chunk);
            raw.extend_from_slice(b"\r\n");
            body.extend_from_slice(&chunk);
        }
        raw.extend_from_slice(b"0\r\n");
        for n in 0..next(3) {
            raw.extend_from_slice(format!("X-T{n}: v\r\n").as_bytes());
        }
        raw.extend_from_slice(b"\r\n");

        assert_eq!(decode_chunked_body(&raw).unwrap(), body);
        for end in 0..raw.len() {
            assert_malformed_chunked(&raw[..end]);
        }
        // Any one changed byte gives a result and never a panic.
        let mut changed = raw.clone();
        let at = next(changed.len());
        changed[at] = next(256) as u8;
        let _ = decode_chunked_body(&changed);
    }
}

#[test]
fn s7_f1_http_url_parser_rejects_ambiguous_authorities_and_port_zero() {
    for url in [
        r"http://127.0.0.1\evil/x",
        r"http://127.0.0.1\@93.184.216.34/x",
        "http://user@127.0.0.1/x",
        "http://user:pw@127.0.0.1:80/x",
        "http://127.0.0.1:0/x",
        "http://127.0.0.1:+80/x",
        "http://127.0.0.1:/x",
        "http://:80/x",
        "http://::1/x",
        "http://::1:80/x",
        "http://a[b:80/x",
        "http://a]b/x",
        "http://[::1]junk/x",
        "http://[::1]:0/x",
        "http://[::1]:+80/x",
        "http://[::1]:/x",
        "http://[]:80/x",
        "http://[[::1]:80/x",
        "http://[::1]]:80/x",
        "http://[::1/x",
    ] {
        let parsed = parse_http_url(url);
        assert!(
            matches!(parsed, Err(HttpClientError::InvalidUrl(_))),
            "{url} must be an invalid URL, got {parsed:?}"
        );
    }
    for (url, host, port) in [
        ("http://[::1]/x", "::1", 80),
        ("http://[::1]:7740/x", "::1", 7740),
        ("http://localhost/x", "localhost", 80),
        ("http://127.0.0.1:65535/x", "127.0.0.1", 65535),
    ] {
        assert_eq!(
            parse_http_url(url).unwrap(),
            (host.to_string(), port, "/x".to_string())
        );
    }
}

#[test]
fn s7_f2_endpoint_parser_rejects_ambiguous_authorities_and_port_zero_with_400() {
    use super::validation::parse_endpoint_host_port;
    use axum::http::StatusCode;

    for endpoint in [
        "https://93.184.216.34:0",
        "https://[2606:2800:220:1:248:1893:25c8:1946]:0",
        "http://127.0.0.1:0",
        "https://93.184.216.34:+443",
        "https://93.184.216.34:",
        r"https://93.184.216.34\foo:443",
        r"https://127.0.0.1\@93.184.216.34:443",
        r"https://hub.example.com\foo",
        "https://user@93.184.216.34",
        "https://",
        "https://:443",
        "https://::1:443",
        "https://a[b:443",
        "https://a]b",
        "https://[]:443",
        "https://[[::1]:443",
        "https://[::1]]:443",
        "https://[::1]junk",
    ] {
        let parsed = parse_endpoint_host_port(endpoint).map_err(|(status, _)| status);
        assert_eq!(parsed, Err(StatusCode::BAD_REQUEST), "{endpoint}");
    }
    for (endpoint, host, port) in [
        ("https://hub.example.com", "hub.example.com", 443),
        ("https://hub.example.com:8443/base", "hub.example.com", 8443),
        ("http://127.0.0.1", "127.0.0.1", 80),
        ("https://[::1]", "::1", 443),
        ("https://[::1]:7740", "::1", 7740),
    ] {
        assert_eq!(
            parse_endpoint_host_port(endpoint).unwrap(),
            (host.to_string(), port)
        );
    }
}

/// The only thread of the blocking pool is busy, so an async DNS lookup cannot finish in the first
/// poll. A lookup that blocks the async worker does finish in it, and stalls every other request.
#[test]
fn s7_f2_endpoint_dns_lookup_does_not_block_the_async_worker() {
    use axum::{extract::State, http::{HeaderMap, StatusCode}, Json};
    use postbox_store::Store;
    use std::future::{poll_fn, Future};
    use std::task::Poll;

    let mut store = Store::open_in_memory(Default::default()).unwrap();
    let (_, token) = store.issue_scoped_token("human", "owner", "owner", 1).unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
    let body = serde_json::json!({
        "peer": "ghost@remote",
        "endpoint": "https://postbox-hub.invalid:7740"
    });

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(async {
        let state = AppState::new(store);
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let busy = tokio::task::spawn_blocking(move || {
            started_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        });
        started_rx.await.unwrap();

        let mut registration = std::pin::pin!(peers::register_peer(
            State(state.clone()),
            CachedAuth(None),
            headers,
            Json(serde_json::from_value(body).unwrap()),
        ));
        let waits = poll_fn(|cx| Poll::Ready(registration.as_mut().poll(cx).is_pending())).await;
        release_tx.send(()).unwrap();
        busy.await.unwrap();
        assert!(waits, "the DNS lookup of an endpoint must not block the async worker");

        let Err((status, message)) = registration.await else {
            panic!("a hostname without an address must fail closed");
        };
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(message, "endpoint hostname could not be resolved");
    });
}

#[tokio::test]
async fn s7_f3_forwarded_ask_keeps_the_trimmed_sender_and_id_in_its_reply_route() {
    use axum::{extract::State, http::HeaderMap, Json};
    use postbox_store::Store;

    let mut store = Store::open_in_memory(Default::default()).unwrap();
    let (_, human) = store.issue_scoped_token("human", "owner", "owner", 1).unwrap();
    let (_, relay) = store.issue_scoped_token("relay", "m9", "relay-m9", 1).unwrap();
    let state = AppState::new(store);
    state.federation.set_allow_local_federation(true);
    let bearer = |token: &str| {
        let mut headers = HeaderMap::new();
        headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
        headers
    };
    for peer in [
        serde_json::json!({ "peer": "local@m1" }),
        serde_json::json!({ "peer": "far@m9", "endpoint": "http://127.0.0.1:19991" }),
    ] {
        let _ = peers::register_peer(
            State(state.clone()),
            CachedAuth(None),
            bearer(&human),
            Json(serde_json::from_value(peer).unwrap()),
        )
        .await
        .unwrap();
    }

    for (token, id) in [(&human, "route-human"), (&relay, "route-relay")] {
        let ask = serde_json::json!({
            "kind": "peer_ask",
            "correlation_id": format!("  {id}\t"),
            "from": "  far@m9  ",
            "to": "local@m1",
            "text": "status?"
        });
        let _ = super::forward::federation_forward(
            State(state.clone()),
            bearer(token),
            Json(serde_json::from_value(ask).unwrap()),
        )
        .await
        .unwrap();
        let inner = state.federation.inner.lock().unwrap();
        let route = inner
            .pending_remote_replies
            .get(id)
            .unwrap_or_else(|| panic!("no reply route for the trimmed id {id}"));
        assert_eq!(route.reply_to_peer, "far@m9");
    }
}

#[tokio::test]
async fn forum_notification_checks_the_heartbeat_age_before_the_next_sweep() {
    use axum::{body::Bytes, extract::State, http::HeaderMap};
    use postbox_store::Store;

    let mut store = Store::open_in_memory(Default::default()).unwrap();
    let (_, token) = store.issue_scoped_token("agent", "worker", "pi", 1).unwrap();
    let state = AppState::new(store);
    let mut headers = HeaderMap::new();
    headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
    let body = Bytes::from_static(
        br#"{"peer":"worker@one","forum_listening":true,"forum_receipts":true}"#,
    );
    let reply = peers::heartbeat_peer(State(state.clone()), CachedAuth(None), headers, body)
        .await
        .unwrap()
        .0;
    let expires = reply["last_seen_at"].as_u64().unwrap() + PEER_STALE_AFTER_SECS;
    let mut updates = state.subscribe_events();
    let listens = |sender, now| require_forum_listener(&state, "worker@one", sender, now).is_ok();
    assert!(listens(ForumSender::Person, expires - 1));
    assert!(!listens(ForumSender::Agent, expires - 1), "an older client does not show the post of an agent");
    assert!(!listens(ForumSender::Person, expires));
    // Reading the expired status must not consume the event for other browsers.
    state.sweep_liveness(expires).await;
    assert_eq!(updates.try_recv().unwrap().kind, "peer_updated");
    assert!(updates.is_empty());
}

#[test]
fn token_lifecycle_transitions_are_closed() {
    let active = TokenStatus::Active;
    let expired = transition_token(active, TokenCommand::Expire, 400).unwrap();
    assert_eq!(expired, TokenStatus::Expired);
    let revoked = transition_token(active, TokenCommand::Revoke, 500).unwrap();
    assert_eq!(revoked, TokenStatus::Revoked { revoked_at: 500 });
    assert_eq!(
        transition_token(expired, TokenCommand::Revoke, 500),
        Ok(TokenStatus::Revoked { revoked_at: 500 })
    );
    assert_eq!(
        transition_token(revoked, TokenCommand::Revoke, 501),
        Err(TokenTransitionError::AlreadyRevoked)
    );
    assert_eq!(
        transition_token(revoked, TokenCommand::Expire, 501),
        Err(TokenTransitionError::AlreadyRevoked)
    );
}

#[test]
fn token_auth_cache_evicts_only_expired_entry_without_flushing_active_entries() {
    let fed = FederationState::new();
    let cache = fed.token_cache();
    let gen0 = cache.generation();
    let now = crate::now_secs();
    let short = postbox_store::StoredToken {
        id: "t-short".into(),
        scope: "human".into(),
        principal_id: "owner".into(),
        handle: None,
        label: "short".into(),
        created_at: now,
        revoked_at: None,
        expires_at: Some(now + 10),
    };
    let long = postbox_store::StoredToken {
        id: "t-long".into(),
        scope: "human".into(),
        principal_id: "owner".into(),
        handle: None,
        label: "long".into(),
        created_at: now,
        revoked_at: None,
        expires_at: Some(now + 3600),
    };
    cache.insert_if_fresh("raw-short", short, gen0);
    cache.insert_if_fresh("raw-long", long, gen0);
    assert!(cache.get_at("raw-short", now + 9).is_some());
    assert!(cache.get_at("raw-short", now + 10).is_none());
    assert_eq!(cache.generation(), gen0, "evicting expired entry must not bump generation");
    assert!(
        cache.get_at("raw-long", now + 10).is_some(),
        "unrelated active entry must remain cached"
    );
}

#[test]
fn property_fuzz_device_auth_and_peer_status_invariants() {
    // Deterministic LCG fuzzing 500 random event sequences to verify closed-state invariants.
    let mut seed: u64 = 0x5eed_cafe_1234_5678;
    let mut next_u64 = || {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        seed
    };

    for _ in 0..500 {
        let mut state = DeviceAuthState::Pending { expires_at: 100 };
        let mut now = 50u64;
        let mut terminal_reached = false;
        for _ in 0..12 {
            now += (next_u64() % 20) + 1;
            let cmd = match next_u64() % 3 {
                0 => DeviceAuthCommand::Approve {
                    token_id: "t".into(),
                    scope: TokenScope::Agent,
                },
                1 => DeviceAuthCommand::Deny,
                _ => DeviceAuthCommand::Expire,
            };
            match transition_device_auth(&state, cmd, now) {
                Ok(next) => {
                    assert!(!terminal_reached, "terminal state must never transition again");
                    if matches!(
                        next,
                        DeviceAuthState::Approved { .. }
                            | DeviceAuthState::Denied
                            | DeviceAuthState::Expired
                    ) {
                        terminal_reached = true;
                    }
                    state = next;
                }
                Err(_) => {
                    // Rejections must never mutate state.
                }
            }
        }

        let mut p_status = PeerStatus::Online;
        let mut last_seen = 100u64;
        let mut p_now = 100u64;
        for _ in 0..15 {
            p_now += (next_u64() % 80) + 1;
            p_status = match next_u64() % 4 {
                0 => {
                    last_seen = p_now;
                    transition_peer_status(p_status, PeerEvent::Heartbeat { now: p_now }, p_now)
                }
                1 => transition_peer_status(p_status, PeerEvent::Disconnect, p_now),
                _ => transition_peer_status(
                    p_status,
                    PeerEvent::Tick {
                        last_seen_at: last_seen,
                        stale_after: 60,
                        offline_after: 180,
                    },
                    p_now,
                ),
            };
            if p_now.saturating_sub(last_seen) >= 180 {
                assert_eq!(p_status, PeerStatus::Offline);
            }
        }
    }
}

#[test]
fn principal_matches_peer_and_ssrf_ip_filters() {
    use std::net::IpAddr;
    use super::validation::is_blocked_ip;

    assert!(principal_matches_peer("worker-1", "worker-1"));
    assert!(principal_matches_peer("worker-1", "worker-1@m1"));
    assert!(principal_matches_peer("alpha@machine-a", "alpha@machine-a"));
    assert!(principal_matches_peer("alpha@machine-a", "alpha"));
    assert!(!principal_matches_peer("alpha@machine-a", "alpha@machine-b"));
    assert!(!principal_matches_peer("worker-1", "worker-2@m1"));
    assert!(!principal_matches_peer("worker-1", "owner"));

    for blocked in [
        "127.0.0.1",
        "10.0.0.1",
        "172.16.0.5",
        "192.168.1.10",
        "169.254.169.254",
        "100.64.1.5",
        "0.0.0.0",
        "::1",
        "fc00::1",
        "fe80::1",
        "::ffff:127.0.0.1",
        "::ffff:169.254.169.254",
    ] {
        let ip: IpAddr = blocked.parse().unwrap();
        assert!(is_blocked_ip(ip), "{blocked} must be blocked");
    }

    for allowed in ["93.184.216.34", "1.1.1.1", "2606:2800:220:1:248:1893:25c8:1946"] {
        let ip: IpAddr = allowed.parse().unwrap();
        assert!(!is_blocked_ip(ip), "{allowed} must be allowed");
    }
}

#[tokio::test]
async fn http_client_caps_response_reads_at_1_mib() {
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut req_buf = [0u8; 1024];
            let _ = sock.read(&mut req_buf).await;
            let body = vec![b'A'; (MAX_HTTP_RESPONSE_BYTES as usize) + 4096];
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = sock.write_all(head.as_bytes()).await;
            let _ = sock.write_all(&body).await;
        }
    });

    let err = http_request(
        "GET",
        &format!("http://127.0.0.1:{port}/huge"),
        None,
        None,
        Duration::from_secs(3),
    )
    .await
    .expect_err("response over 1 MiB must be rejected");
    assert!(
        matches!(err, HttpClientError::MalformedResponse(ref m) if m.contains("byte limit")),
        "unexpected error: {err:?}"
    );
    srv.abort();
}

#[test]
fn m5_sweeps_expired_device_codes_and_stale_remote_replies_and_caps_tickets() {
    use super::auth::sweep_expired_devices;
    use super::state::{MAX_INBOX_MESSAGES_PER_PEER, MAX_TOTAL_PEERS, REMOTE_REPLY_TTL_SECS};
    use super::types::{DeviceAuthRecord, RemoteReplyRoute};

    let fed = FederationState::new();

    // 1. SSE tickets cap at 2,048 and expired tickets are swept on mint.
    let token_gen = fed.token_cache_generation();
    for _ in 0..2048 {
        fed.mint_event_ticket("tok-1".into(), TokenScope::Read, "r1".into(), None, 100, token_gen)
            .expect("mint under cap");
    }
    assert_eq!(
        fed.mint_event_ticket("tok-1".into(), TokenScope::Read, "r1".into(), None, 100, token_gen),
        Err(axum::http::StatusCode::TOO_MANY_REQUESTS)
    );
    // After TTL (60s), minting sweeps expired tickets and succeeds.
    assert!(fed
        .mint_event_ticket("tok-1".into(), TokenScope::Read, "r1".into(), None, 200, token_gen)
        .is_ok());
    // Backing token expiry clamps ticket expiry and rejects already-expired tokens.
    let (_, clamped_exp) = fed
        .mint_event_ticket(
            "tok-exp".into(),
            TokenScope::Read,
            "r1".into(),
            Some(205),
            200,
            token_gen,
        )
        .expect("unexpired token mints clamped ticket");
    assert_eq!(clamped_exp, 205);
    assert_eq!(
        fed.mint_event_ticket(
            "tok-exp".into(),
            TokenScope::Read,
            "r1".into(),
            Some(205),
            205,
            token_gen,
        ),
        Err(axum::http::StatusCode::UNAUTHORIZED)
    );

    // 2. Expired device codes (including approved/pending past expires_at) are swept immediately.
    {
        let mut inner = fed.inner.lock().unwrap();
        inner.device_by_code.insert(
            "dev-old".into(),
            DeviceAuthRecord {
                user_code: "OLD-1".into(),
                client_key: "default".into(),
                requested_scope: TokenScope::Agent,
                label: "old".into(),
                created_at: 10,
                expires_at: 100,
                state: DeviceAuthState::Pending { expires_at: 100 },
                plaintext_token: None,
            },
        );
        inner.device_code_by_user.insert("OLD-1".into(), "dev-old".into());
        inner.device_by_code.insert(
            "dev-fresh".into(),
            DeviceAuthRecord {
                user_code: "NEW-1".into(),
                client_key: "default".into(),
                requested_scope: TokenScope::Agent,
                label: "fresh".into(),
                created_at: 50,
                expires_at: 300,
                state: DeviceAuthState::Pending { expires_at: 300 },
                plaintext_token: None,
            },
        );
        inner.device_code_by_user.insert("NEW-1".into(), "dev-fresh".into());
        sweep_expired_devices(&mut inner, 100);
        assert!(!inner.device_by_code.contains_key("dev-old"));
        assert!(!inner.device_code_by_user.contains_key("OLD-1"));
        assert!(inner.device_by_code.contains_key("dev-fresh"));
        assert!(inner.device_code_by_user.contains_key("NEW-1"));

        // P-12: Approving at expires_at - 1 extends pickup window so sweeping at original expires_at
        // keeps the uncollected token available until pickup_until.
        use super::auth::APPROVED_TOKEN_PICKUP_WINDOW_SECS;
        let orig_expiry = 300u64;
        let approve_at = orig_expiry - 1;
        let approved_state = transition_device_auth(
            &DeviceAuthState::Pending {
                expires_at: orig_expiry,
            },
            DeviceAuthCommand::Approve {
                token_id: "tok-pickup".into(),
                scope: TokenScope::Agent,
            },
            approve_at,
        )
        .unwrap();
        let extended_expiry = orig_expiry.max(approve_at + APPROVED_TOKEN_PICKUP_WINDOW_SECS);
        inner.device_by_code.insert(
            "dev-approved".into(),
            DeviceAuthRecord {
                user_code: "APP-1".into(),
                client_key: "default".into(),
                requested_scope: TokenScope::Agent,
                label: "pickup".into(),
                created_at: 100,
                expires_at: extended_expiry,
                state: approved_state,
                plaintext_token: Some("pb_one_time_secret".into()),
            },
        );
        inner
            .device_code_by_user
            .insert("APP-1".into(), "dev-approved".into());
        sweep_expired_devices(&mut inner, orig_expiry);
        assert!(
            inner.device_by_code.contains_key("dev-approved"),
            "approved uncollected token must survive sweep at original pending expiry"
        );
        sweep_expired_devices(&mut inner, extended_expiry);
        assert!(
            !inner.device_by_code.contains_key("dev-approved"),
            "approved record is swept once extended pickup window elapses"
        );
    }

    // 3. Stale pending_remote_replies older than their TTL (default 7 days) are swept during liveness ticks.
    {
        let mut inner = fed.inner.lock().unwrap();
        inner.pending_remote_replies.insert(
            "stale-ask".into(),
            RemoteReplyRoute {
                reply_to_peer: "a@m1".into(),
                asked_peer: "worker@m2".into(),
                reply_endpoint: None,
                reply_token: None,
                created_at: 100,
                ttl_secs: REMOTE_REPLY_TTL_SECS,
                phase: RemoteReplyPhase::Pending,
            },
        );
        inner.pending_remote_replies.insert(
            "fresh-ask".into(),
            RemoteReplyRoute {
                reply_to_peer: "b@m1".into(),
                asked_peer: "worker@m2".into(),
                reply_endpoint: None,
                reply_token: None,
                created_at: 350,
                ttl_secs: REMOTE_REPLY_TTL_SECS,
                phase: RemoteReplyPhase::Pending,
            },
        );
        inner.pending_remote_replies.insert(
            "long-ask".into(),
            RemoteReplyRoute {
                reply_to_peer: "c@m1".into(),
                asked_peer: "worker@m2".into(),
                reply_endpoint: None,
                reply_token: None,
                created_at: 100,
                ttl_secs: REMOTE_REPLY_TTL_SECS + 3600,
                phase: RemoteReplyPhase::Pending,
            },
        );
    }
    fed.tick_and_snapshot_peers(100 + REMOTE_REPLY_TTL_SECS, 60, 180);
    {
        let inner = fed.inner.lock().unwrap();
        assert!(!inner.pending_remote_replies.contains_key("stale-ask"));
        assert!(inner.pending_remote_replies.contains_key("fresh-ask"));
        assert!(inner.pending_remote_replies.contains_key("long-ask"));
    }

    // 4. Federation inbox caps both per-peer (4,096 with 429 backpressure) and total distinct peers (1,024).
    {
        let mut inner = fed.inner.lock().unwrap();
        for p in 0..(MAX_TOTAL_PEERS + 10) {
            inner
                .push_inbox(
                    format!("peer-{p}@m1"),
                    RelayMessage {
                        id: format!("id-{p}"),
                        correlation_id: format!("c-{p}"),
                        from: "sender@m1".into(),
                        to: format!("peer-{p}@m1"),
                        text: "hi".into(),
                        thread_id: None,
                        kind: "send".into(),
                        at: p as u64,
                    },
                )
                .unwrap();
        }
        assert_eq!(inner.inboxes.len(), MAX_TOTAL_PEERS);

        for m in 0..MAX_INBOX_MESSAGES_PER_PEER {
            inner
                .push_inbox(
                    "hot@m1".into(),
                    RelayMessage {
                        id: format!("m-{m}"),
                        correlation_id: format!("mc-{m}"),
                        from: "sender@m1".into(),
                        to: "hot@m1".into(),
                        text: format!("body-{m}"),
                        thread_id: None,
                        kind: "send".into(),
                        at: 10_000 + m as u64,
                    },
                )
                .unwrap();
        }
        for m in MAX_INBOX_MESSAGES_PER_PEER..(MAX_INBOX_MESSAGES_PER_PEER + 20) {
            let err = inner
                .push_inbox(
                    "hot@m1".into(),
                    RelayMessage {
                        id: format!("m-{m}"),
                        correlation_id: format!("mc-{m}"),
                        from: "sender@m1".into(),
                        to: "hot@m1".into(),
                        text: format!("body-{m}"),
                        thread_id: None,
                        kind: "send".into(),
                        at: 10_000 + m as u64,
                    },
                )
                .unwrap_err();
            assert_eq!(err.0, axum::http::StatusCode::TOO_MANY_REQUESTS);
        }
        let q = inner.inboxes.get("hot@m1").unwrap();
        assert_eq!(q.len(), MAX_INBOX_MESSAGES_PER_PEER);
        assert_eq!(q.front().unwrap().text, "body-0");
    }
}

#[tokio::test]
async fn h1_unticked_offline_peer_reclaimed_by_register_cannot_use_heartbeat_fast_path() {
    use axum::{body::Bytes, extract::State, http::HeaderMap, Json};
    use postbox_store::Store;

    let mut store = Store::open_in_memory(Default::default()).unwrap();
    let (_, token_a) = store
        .issue_scoped_token("agent", "agent-server-a", "host-a", 1)
        .unwrap();
    let (_, token_b) = store
        .issue_scoped_token("agent", "agent-server-b", "host-b", 2)
        .unwrap();
    let state = AppState::new(store);
    let mut headers_a = HeaderMap::new();
    headers_a.insert("authorization", format!("Bearer {token_a}").parse().unwrap());
    let mut headers_b = HeaderMap::new();
    headers_b.insert("authorization", format!("Bearer {token_b}").parse().unwrap());

    // 1. Register peer A -> gets `worker`.
    let reg_a = peers::register_peer(
        State(state.clone()),
        CachedAuth(None),
        headers_a.clone(),
        Json(serde_json::from_value(serde_json::json!({
            "peer": "worker-1111@host",
            "cwd": "/work"
        })).unwrap()),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(serde_json::to_value(&reg_a).unwrap()["handle"], "worker");

    // 2. Age peer A's `last_seen_at` past PEER_OFFLINE_AFTER_SECS while keeping `last_db_touch_at` fresh.
    {
        let mut inner = state.federation.inner.lock().unwrap();
        let rec = inner.peers.get_mut("worker-1111@host").unwrap();
        rec.last_seen_at = rec.last_seen_at.saturating_sub(PEER_OFFLINE_AFTER_SECS + 10);
    }

    // 3. Peer B (under a second token) registers -> reclaims `worker` and deletes peer A's handle row in SQLite.
    let reg_b = peers::register_peer(
        State(state.clone()),
        CachedAuth(None),
        headers_b,
        Json(serde_json::from_value(serde_json::json!({
            "peer": "worker-2222@host",
            "cwd": "/work"
        })).unwrap()),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(serde_json::to_value(&reg_b).unwrap()["handle"], "worker");

    // Simulate an unticked `rec.status = Online` alongside aged `last_seen_at` (matching H1).
    {
        let mut inner = state.federation.inner.lock().unwrap();
        let rec = inner.peers.get_mut("worker-1111@host").unwrap();
        rec.status = PeerStatus::Online;
    }

    // 4. Peer A heartbeats -> must compute wall-clock `effective_status == Offline`, skip fast path,
    //    re-sync SQLite, and allocate distinct handle `worker-2`.
    let hb_a = peers::heartbeat_peer(
        State(state.clone()),
        CachedAuth(None),
        headers_a,
        Bytes::from_static(br#"{"peer":"worker-1111@host"}"#),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(
        hb_a["handle"], "worker-2",
        "peer A must take slow path and allocate distinct handle"
    );
    let persisted = state
        .store
        .lock()
        .unwrap()
        .lookup_handle("agent-server-a::worker-1111@host")
        .unwrap();
    assert_eq!(persisted.as_deref(), Some("worker-2"));
}

#[tokio::test]
async fn w8_b20_numbered_peer_upgrades_when_holder_goes_unticked_offline() {
    use axum::{body::Bytes, extract::State, http::HeaderMap, Json};
    use postbox_store::Store;

    let mut store = Store::open_in_memory(Default::default()).unwrap();
    let (_, token_a) = store
        .issue_scoped_token("agent", "agent-server-a", "host-a", 1)
        .unwrap();
    let (_, token_b) = store
        .issue_scoped_token("agent", "agent-server-b", "host-b", 2)
        .unwrap();
    let state = AppState::new(store);
    let mut headers_a = HeaderMap::new();
    headers_a.insert("authorization", format!("Bearer {token_a}").parse().unwrap());
    let mut headers_b = HeaderMap::new();
    headers_b.insert("authorization", format!("Bearer {token_b}").parse().unwrap());

    // 1. Peer A registers -> gets `worker`.
    let reg_a = peers::register_peer(
        State(state.clone()),
        CachedAuth(None),
        headers_a,
        Json(serde_json::from_value(serde_json::json!({
            "peer": "worker-1111@host",
            "cwd": "/work"
        })).unwrap()),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(serde_json::to_value(&reg_a).unwrap()["handle"], "worker");

    // 2. Peer B registers -> gets `worker-2`.
    let reg_b = peers::register_peer(
        State(state.clone()),
        CachedAuth(None),
        headers_b.clone(),
        Json(serde_json::from_value(serde_json::json!({
            "peer": "worker-2222@host",
            "cwd": "/work"
        })).unwrap()),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(serde_json::to_value(&reg_b).unwrap()["handle"], "worker-2");

    // 3. Peer A ages past PEER_OFFLINE_AFTER_SECS without any sweep ticking its status or offline_epoch.
    {
        let mut inner = state.federation.inner.lock().unwrap();
        let rec = inner.peers.get_mut("worker-1111@host").unwrap();
        rec.last_seen_at = rec.last_seen_at.saturating_sub(PEER_OFFLINE_AFTER_SECS + 10);
    }

    // 4. Peer B heartbeats -> must detect Peer A's unticked wall-clock Offline state and upgrade to `worker`.
    let hb_b = peers::heartbeat_peer(
        State(state.clone()),
        CachedAuth(None),
        headers_b,
        Bytes::from_static(br#"{"peer":"worker-2222@host"}"#),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(
        hb_b["handle"], "worker",
        "numbered peer B must upgrade to `worker` when peer A goes unticked wall-clock offline"
    );
}

#[tokio::test]
async fn w8_b20_disk_full_sync_heartbeat_fast_path_skips_sqlite_writes() {
    use axum::{body::Bytes, extract::State, http::HeaderMap, Json};
    use postbox_store::Store;

    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("b20.db");
    let mut store = Store::open(&db_path, Default::default()).unwrap();
    let (sync_mode, _) = store.pragma_synchronous_and_temp_store().unwrap();
    assert_eq!(sync_mode, 2, "PRAGMA synchronous must stay FULL (2)");
    let (_, token_a) = store
        .issue_scoped_token("agent", "agent-server-a", "host-a", 1)
        .unwrap();
    let (_, token_b) = store
        .issue_scoped_token("agent", "agent-server-b", "host-b", 2)
        .unwrap();
    let state = AppState::new(store);
    let mut headers_a = HeaderMap::new();
    headers_a.insert("authorization", format!("Bearer {token_a}").parse().unwrap());
    let mut headers_b = HeaderMap::new();
    headers_b.insert("authorization", format!("Bearer {token_b}").parse().unwrap());

    // Register peer A (`worker`) and peer B (`worker-2`).
    let reg_a = peers::register_peer(
        State(state.clone()),
        CachedAuth(None),
        headers_a,
        Json(serde_json::from_value(serde_json::json!({
            "peer": "worker-1111@host",
            "cwd": "/work"
        })).unwrap()),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(serde_json::to_value(&reg_a).unwrap()["handle"], "worker");

    let reg_b = peers::register_peer(
        State(state.clone()),
        CachedAuth(None),
        headers_b.clone(),
        Json(serde_json::from_value(serde_json::json!({
            "peer": "worker-2222@host",
            "cwd": "/work"
        })).unwrap()),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(serde_json::to_value(&reg_b).unwrap()["handle"], "worker-2");

    // Record Peer B's `last_db_touch_at` immediately after registration, then set it back by 10s
    // (still well inside HEARTBEAT_HANDLE_TOUCH_SECS=300s).
    let expected_touch = {
        let mut inner = state.federation.inner.lock().unwrap();
        let rec = inner.peers.get_mut("worker-2222@host").unwrap();
        rec.last_db_touch_at = rec.last_db_touch_at.saturating_sub(10);
        rec.last_db_touch_at
    };

    // Steady-state heartbeat for numbered peer B must stay on the 0-SQLite fast path (no DB touch).
    let hb_b = peers::heartbeat_peer(
        State(state.clone()),
        CachedAuth(None),
        headers_b,
        Bytes::from_static(br#"{"peer":"worker-2222@host"}"#),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(hb_b["handle"], "worker-2");

    let after_touch = state
        .federation
        .inner
        .lock()
        .unwrap()
        .peers
        .get("worker-2222@host")
        .unwrap()
        .last_db_touch_at;
    assert_eq!(
        after_touch, expected_touch,
        "steady-state heartbeat must skip SQLite touch and stay on memory fast path"
    );
}

#[tokio::test]
async fn w8_h1_regression_snapshot_peer_views_bumps_offline_epoch_for_numbered_upgrade() {
    use axum::{body::Bytes, extract::State, http::HeaderMap, Json};
    use postbox_store::Store;

    let mut store = Store::open_in_memory(Default::default()).unwrap();
    let (_, token_a) = store
        .issue_scoped_token("agent", "agent-server-a", "host-a", 1)
        .unwrap();
    let (_, token_b) = store
        .issue_scoped_token("agent", "agent-server-b", "host-b", 2)
        .unwrap();
    let state = AppState::new(store);
    let mut headers_a = HeaderMap::new();
    headers_a.insert("authorization", format!("Bearer {token_a}").parse().unwrap());
    let mut headers_b = HeaderMap::new();
    headers_b.insert("authorization", format!("Bearer {token_b}").parse().unwrap());

    // 1. Register Peer A (`worker`) and Peer B (`worker-2`).
    let reg_a = peers::register_peer(
        State(state.clone()),
        CachedAuth(None),
        headers_a,
        Json(serde_json::from_value(serde_json::json!({
            "peer": "worker-1111@host",
            "cwd": "/work"
        })).unwrap()),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(serde_json::to_value(&reg_a).unwrap()["handle"], "worker");

    let reg_b = peers::register_peer(
        State(state.clone()),
        CachedAuth(None),
        headers_b.clone(),
        Json(serde_json::from_value(serde_json::json!({
            "peer": "worker-2222@host",
            "cwd": "/work"
        })).unwrap()),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(serde_json::to_value(&reg_b).unwrap()["handle"], "worker-2");

    // 2. Age Peer A past PEER_OFFLINE_AFTER_SECS, then call snapshot_peer_views_with_owners
    //    (matching GET /api/agents) which flips Peer A's status to Offline and MUST bump offline_epoch.
    let now = crate::now_secs();
    {
        let mut inner = state.federation.inner.lock().unwrap();
        let rec = inner.peers.get_mut("worker-1111@host").unwrap();
        rec.last_seen_at = now.saturating_sub(PEER_OFFLINE_AFTER_SECS + 10);
    }
    let views = state.federation.snapshot_peer_views_with_owners(
        now,
        peers::PEER_STALE_AFTER_SECS,
        PEER_OFFLINE_AFTER_SECS,
    );
    assert!(views.iter().any(|(v, _)| v.address == "worker-1111@host" && v.status == PeerStatus::Offline));

    // 3. Peer B heartbeats -> offline_epoch incremented, so Peer B must bypass fast path and upgrade to `worker`.
    let hb_b = peers::heartbeat_peer(
        State(state.clone()),
        CachedAuth(None),
        headers_b,
        Bytes::from_static(br#"{"peer":"worker-2222@host"}"#),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(
        hb_b["handle"], "worker",
        "numbered peer B must upgrade to `worker` after snapshot_peer_views_with_owners ticks Peer A offline"
    );
}

#[test]
fn precheck_liveness_peers_rejects_foreign_and_full_cap_before_sqlite() {
    use axum::http::StatusCode;
    use super::state::MAX_TOTAL_PEERS;
    use super::types::{FederatedPeerRecord, PeerStatus, PeerTransport};

    let make_record = |addr: &str, name: &str, machine: &str, owner: &str| FederatedPeerRecord {
        address: addr.to_string(),
        name: name.to_string(),
        machine: machine.to_string(),
        handle: name.to_string(),
        label: None,
        owner_principal_id: owner.to_string(),
        status: PeerStatus::Online,
        rpc_idle: false,
        forum_opt_in: super::types::ForumOptIn::Nobody,
        transport: PeerTransport::LocalUnix,
        endpoint: None,
        bearer_token: None,
        cwd: ".".to_string(),
        model: None,
        harness: None,
        last_seen_at: 1_700_000_000,
        last_handle_sync_epoch: 0,
        last_preferred_name: None,
        last_db_touch_at: 0,
    };

    let fed = FederationState::new();
    let mut inner = fed.inner.lock().unwrap();
    inner.peers.insert(
        "victim@host-a".to_string(),
        make_record("victim@host-a", "victim", "host-a", "agent-a"),
    );

    // Foreign agent match returns 403 for both qualified and unqualified targets.
    let err_qual =
        peers::precheck_liveness_peers(&inner, "victim@host-a", true, "agent-b", false)
            .unwrap_err();
    assert_eq!(err_qual.0, StatusCode::FORBIDDEN);
    let err_short =
        peers::precheck_liveness_peers(&inner, "victim", false, "victim", false).unwrap_err();
    assert_eq!(err_short.0, StatusCode::FORBIDDEN);

    // Human caller matches any existing peer, including agent-owned peers.
    assert!(peers::precheck_liveness_peers(&inner, "victim@host-a", true, "owner", true).unwrap());

    // Owned match returns Ok(true), and coexisting foreign peer on another host does not block it.
    inner.peers.insert(
        "victim@host-b".to_string(),
        make_record("victim@host-b", "victim", "host-b", "victim"),
    );
    assert!(peers::precheck_liveness_peers(&inner, "victim", false, "victim", false).unwrap());

    // Unmatched target under capacity returns Ok(false) so SQLite insert preparation runs.
    assert!(
        !peers::precheck_liveness_peers(&inner, "new-peer@host", true, "new-peer", false).unwrap()
    );

    // Fill to MAX_TOTAL_PEERS and confirm unmatched agent and human requests return 429,
    // while foreign match still returns 403 and existing owned match returns Ok(true).
    for i in 0..(MAX_TOTAL_PEERS - inner.peers.len()) {
        let addr = format!("filler-{i}@host");
        let name = format!("filler-{i}");
        inner
            .peers
            .insert(addr.clone(), make_record(&addr, &name, "host", "filler"));
    }
    assert_eq!(inner.peers.len(), MAX_TOTAL_PEERS);

    let err_cap_agent =
        peers::precheck_liveness_peers(&inner, "ghost@host", true, "ghost", false).unwrap_err();
    assert_eq!(err_cap_agent.0, StatusCode::TOO_MANY_REQUESTS);
    let err_cap_human =
        peers::precheck_liveness_peers(&inner, "ghost@host", true, "owner", true).unwrap_err();
    assert_eq!(err_cap_human.0, StatusCode::TOO_MANY_REQUESTS);
    let err_foreign_at_cap =
        peers::precheck_liveness_peers(&inner, "victim@host-a", true, "agent-b", false)
            .unwrap_err();
    assert_eq!(err_foreign_at_cap.0, StatusCode::FORBIDDEN);
    assert!(peers::precheck_liveness_peers(&inner, "victim@host-a", true, "agent-a", false).unwrap());
}

#[tokio::test]
async fn pb_m4_device_poll_rejects_expired_approved_session_without_prior_sweep() {
    use axum::body::{to_bytes, Body};
    use axum::http::{Request, StatusCode};
    use postbox_store::Store;
    use tower::ServiceExt;

    let mut store = Store::open_in_memory(Default::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "owner", 1)
        .unwrap();
    let state = AppState::new(store);
    let app = crate::router(Arc::clone(&state));

    // 1. Start device login.
    let start_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/device/start")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"scope":"agent","label":"pb-m4"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(start_resp.status(), StatusCode::OK);
    let start_bytes = to_bytes(start_resp.into_body(), 1024 * 1024).await.unwrap();
    let started: serde_json::Value = serde_json::from_slice(&start_bytes).unwrap();
    let device_code = started["device_code"].as_str().unwrap().to_string();
    let user_code = started["user_code"].as_str().unwrap().to_string();

    // 2. Approve the device session as human.
    let approve_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/device/approve")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {human_tok}"))
                .body(Body::from(
                    serde_json::json!({ "user_code": user_code }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(approve_resp.status(), StatusCode::OK);

    // 3. Advance `rec.expires_at` into the past without calling `device_start` or `list_devices`.
    {
        let mut inner = state.federation.inner.lock().unwrap();
        let rec = inner.device_by_code.get_mut(&device_code).unwrap();
        assert!(matches!(rec.state, DeviceAuthState::Approved { .. }));
        assert!(rec.plaintext_token.is_some());
        rec.expires_at = crate::now_secs().saturating_sub(1);
    }

    // 4. Polling must NOT return the plaintext bearer token; it must expire and scrub the session.
    let poll_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/device/poll")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({ "device_code": device_code }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(poll_resp.status(), StatusCode::OK);
    let poll_bytes = to_bytes(poll_resp.into_body(), 1024 * 1024).await.unwrap();
    let polled: serde_json::Value = serde_json::from_slice(&poll_bytes).unwrap();
    assert_eq!(
        polled["status"], "expired",
        "expired Approved session must report expired, got: {polled}"
    );
    assert!(
        polled.get("token").is_none(),
        "expired Approved session must never return plaintext bearer token: {polled}"
    );
    {
        let inner = state.federation.inner.lock().unwrap();
        assert!(
            !inner.device_by_code.contains_key(&device_code),
            "expired Approved session must be scrubbed from device_by_code"
        );
        assert!(
            !inner.device_code_by_user.contains_key(&user_code),
            "expired Approved session must be scrubbed from device_code_by_user"
        );
    }
}

#[test]
fn pb_m2_validate_endpoint_dns_lookup_times_out() {
    use axum::http::StatusCode;
    use std::time::Duration;

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();

    runtime.block_on(async {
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

        // While the sole blocking thread is parked, DNS lookup cannot finish and must time out
        // inside `validate_endpoint_with` rather than hanging indefinitely.
        let res = tokio::time::timeout(
            Duration::from_secs(6),
            validation::validate_endpoint_with("https://hanging-dns.invalid:7740", false),
        )
        .await;

        drop(release_guard);
        busy.await.unwrap();

        let inner_res = res.expect("validate_endpoint_with must enforce its own DNS lookup timeout");
        let Err((status, msg)) = inner_res else {
            panic!("hanging DNS lookup must fail closed");
        };
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(
            msg.contains("timed out"),
            "expected DNS timeout message, got: {msg}"
        );
    });
}

#[test]
fn pb_m2_outbound_dns_lookup_timeout_fails_with_502() {
    use axum::http::StatusCode;
    use std::time::Duration;

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();

    runtime.block_on(async {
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

        let err = validation::ensure_outbound_host_allowed_with_timeout(
            "https://hanging-dns.invalid:7740",
            false,
            Duration::from_millis(30),
        )
        .await
        .expect_err("hanging outbound DNS lookup must time out");

        drop(release_guard);
        busy.await.unwrap();

        assert_eq!(err.0, StatusCode::BAD_GATEWAY);
        assert!(err.1.contains("timed out"), "unexpected error: {}", err.1);
    });
}

#[test]
fn pb1_property_device_start_limiter_and_poll_expiry_invariants() {
    use super::auth::{
        admit_device_start, poll_device_session, sweep_expired_devices,
        APPROVED_TOKEN_PICKUP_WINDOW_SECS, DEVICE_START_WINDOW_SECS,
        MAX_ACTIVE_DEVICE_SESSIONS_PER_IP, MAX_DEVICE_STARTS_PER_IP_WINDOW,
        MAX_PENDING_DEVICE_SESSIONS, MAX_TRACKED_DEVICE_START_KEYS,
    };
    use super::types::DeviceAuthRecord;
    use std::collections::{HashMap, HashSet};

    // Deterministic LCG fuzzing across multiple IPs, short/long TTLs, approvals, polls, and sweeps.
    let mut seed: u64 = 0x5042_0001_cafe_babe;
    let mut next_u64 = || {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        seed
    };

    let fed = FederationState::new();
    let mut inner = fed.inner.lock().unwrap();
    let mut now = 1_000u64;
    let mut seq = 0u64;
    let mut tracked_codes: Vec<String> = Vec::new();
    let mut delivered_tokens: HashSet<String> = HashSet::new();
    let mut window_starts: HashMap<String, Vec<u64>> = HashMap::new();

    for _ in 0..800 {
        now += next_u64() % 15;
        let op = next_u64() % 5;
        match op {
            0 | 1 => {
                // Device start from one of 8 simulated client IPs.
                let ip = format!("198.51.100.{}", (next_u64() % 8) + 1);
                let ttl = match next_u64() % 3 {
                    0 => 5,
                    1 => 120,
                    _ => 900,
                };
                match admit_device_start(&mut inner, &ip, now) {
                    Ok(()) => {
                        seq += 1;
                        let dev_code = format!("dev-{seq}");
                        let user_code = format!("USR-{seq}");
                        let expires_at = now + ttl;
                        inner.device_code_by_user.insert(user_code.clone(), dev_code.clone());
                        inner.device_by_code.insert(
                            dev_code.clone(),
                            DeviceAuthRecord {
                                user_code,
                                client_key: ip.clone(),
                                requested_scope: TokenScope::Agent,
                                label: format!("cli-{seq}"),
                                created_at: now,
                                expires_at,
                                state: DeviceAuthState::Pending { expires_at },
                                plaintext_token: None,
                            },
                        );
                        tracked_codes.push(dev_code);
                        let history = window_starts.entry(ip.clone()).or_default();
                        let cutoff = now.saturating_sub(DEVICE_START_WINDOW_SECS);
                        history.retain(|&ts| ts > cutoff);
                        history.push(now);
                        assert!(
                            history.len() <= MAX_DEVICE_STARTS_PER_IP_WINDOW,
                            "sliding window exceeded for {ip}"
                        );
                    }
                    Err((retry_after, _)) => {
                        assert!(retry_after >= 1, "retry_after must always be positive");
                    }
                }
            }
            2 => {
                // Approve a random existing pending session.
                if !tracked_codes.is_empty() {
                    let idx = (next_u64() as usize) % tracked_codes.len();
                    let code = &tracked_codes[idx];
                    if let Some(rec) = inner.device_by_code.get_mut(code)
                        && let Ok(approved) = transition_device_auth(
                            &rec.state,
                            DeviceAuthCommand::Approve {
                                token_id: format!("tok-{code}"),
                                scope: TokenScope::Agent,
                            },
                            now,
                        )
                    {
                        rec.state = approved;
                        rec.plaintext_token = Some(format!("pbx_secret_{code}"));
                        rec.expires_at = rec
                            .expires_at
                            .max(now.saturating_add(APPROVED_TOKEN_PICKUP_WINDOW_SECS));
                    }
                }
            }
            3 => {
                // Poll a random tracked device code.
                if !tracked_codes.is_empty() {
                    let idx = (next_u64() as usize) % tracked_codes.len();
                    let code = tracked_codes[idx].clone();
                    let was_expired_before = inner
                        .device_by_code
                        .get(&code)
                        .is_some_and(|r| now >= r.expires_at);
                    match poll_device_session(&mut inner, &code, now) {
                        Ok(val) => {
                            if was_expired_before {
                                assert_eq!(val["status"], "expired");
                                assert!(
                                    val.get("token").is_none(),
                                    "expired session must never return token: {val}"
                                );
                                assert!(!inner.device_by_code.contains_key(&code));
                            }
                            if let Some(tok) = val.get("token").and_then(|v| v.as_str()) {
                                assert!(
                                    delivered_tokens.insert(tok.to_string()),
                                    "plaintext token must never be returned twice: {tok}"
                                );
                            }
                        }
                        Err((status, _)) => {
                            assert_eq!(status, axum::http::StatusCode::NOT_FOUND);
                        }
                    }
                }
            }
            _ => {
                sweep_expired_devices(&mut inner, now);
            }
        }

        // Core safety invariants after every single step:
        assert!(inner.device_by_code.len() <= MAX_PENDING_DEVICE_SESSIONS);
        assert!(inner.device_start_attempts.len() <= MAX_TRACKED_DEVICE_START_KEYS);
        let mut counts_by_ip: HashMap<&str, usize> = HashMap::new();
        for rec in inner.device_by_code.values() {
            *counts_by_ip.entry(rec.client_key.as_str()).or_default() += 1;
        }
        for (ip, count) in counts_by_ip {
            assert!(
                count <= MAX_ACTIVE_DEVICE_SESSIONS_PER_IP,
                "client {ip} exceeded per-IP active session cap: {count}"
            );
        }
        for dev_code in inner.device_code_by_user.values() {
            assert!(
                inner.device_by_code.contains_key(dev_code),
                "device_code_by_user contains dangling code {dev_code}"
            );
        }
    }
}

#[tokio::test]
async fn r1_h1_release_and_transfer_hold_inbox_gate_when_purging_inboxes() {
    use axum::{extract::State, http::HeaderMap, Json};
    use postbox_store::Store;
    use std::future::{poll_fn, Future};
    use std::task::Poll;

    let mut store = Store::open_in_memory(Default::default()).unwrap();
    let (_, human_tok) = store.issue_scoped_token("human", "owner", "owner", 1).unwrap();
    let (_, agent1_tok) = store.issue_scoped_token("agent", "agent-1", "a1", 2).unwrap();
    let (_, agent2_tok) = store.issue_scoped_token("agent", "agent-2", "a2", 3).unwrap();
    let state = AppState::new(store);
    let bearer = |tok: &str| {
        let mut h = HeaderMap::new();
        h.insert("authorization", format!("Bearer {tok}").parse().unwrap());
        h
    };

    let _ = peers::register_peer(
        State(state.clone()),
        CachedAuth(None),
        bearer(&agent1_tok),
        Json(serde_json::from_value(serde_json::json!({ "peer": "gated@host-a" })).unwrap()),
    )
    .await
    .unwrap();
    {
        let mut inner = state.federation.inner.lock().unwrap();
        inner
            .push_inbox(
                "gated@host-a".into(),
                RelayMessage {
                    id: "m-xfer".into(),
                    correlation_id: "c-xfer".into(),
                    from: "owner@host-a".into(),
                    to: "gated@host-a".into(),
                    text: "for agent-1".into(),
                    thread_id: None,
                    kind: "send".into(),
                    at: 10,
                },
            )
            .unwrap();
    }

    // Hold state.inbox_gate -> transfer_peer must reach the DB write, then wait on inbox_gate
    // without purging inner.inboxes until the gate is dropped.
    let gate = state.inbox_gate.lock().await;
    let mut xfer = std::pin::pin!(peers::transfer_peer(
        State(state.clone()),
        CachedAuth(None),
        bearer(&human_tok),
        Json(
            serde_json::from_value(serde_json::json!({
                "peer": "gated@host-a",
                "principal_id": "agent-2"
            }))
            .unwrap()
        ),
    ));
    let mut completed_early = false;
    for _ in 0..200 {
        if !poll_fn(|cx| Poll::Ready(xfer.as_mut().poll(cx).is_pending())).await {
            completed_early = true;
            break;
        }
        if state
            .store
            .lock()
            .unwrap()
            .lookup_peer_owner("gated@host-a")
            .unwrap()
            .as_deref()
            == Some("agent-2")
        {
            // DB step finished; one more poll proves it is parked specifically on inbox_gate.
            assert!(
                poll_fn(|cx| Poll::Ready(xfer.as_mut().poll(cx).is_pending())).await,
                "transfer_peer must remain Pending on state.inbox_gate after DB transfer"
            );
            break;
        }
        tokio::task::yield_now().await;
    }
    assert!(
        !completed_early,
        "transfer_peer must wait on state.inbox_gate before purging inner.inboxes"
    );
    assert_eq!(
        state
            .federation
            .inner
            .lock()
            .unwrap()
            .inboxes
            .get("gated@host-a")
            .map(|q| q.len())
            .unwrap_or(0),
        1,
        "queued inbox message must not be purged while state.inbox_gate is held"
    );
    drop(gate);
    let _ = xfer.await.unwrap();
    assert!(
        !state
            .federation
            .inner
            .lock()
            .unwrap()
            .inboxes
            .contains_key("gated@host-a"),
        "transfer_peer must purge inbox once state.inbox_gate is acquired"
    );

    // Re-register under agent-2 and verify release_peer also waits on state.inbox_gate.
    let _ = peers::register_peer(
        State(state.clone()),
        CachedAuth(None),
        bearer(&agent2_tok),
        Json(serde_json::from_value(serde_json::json!({ "peer": "gated@host-a" })).unwrap()),
    )
    .await
    .unwrap();
    {
        let mut inner = state.federation.inner.lock().unwrap();
        inner
            .push_inbox(
                "gated@host-a".into(),
                RelayMessage {
                    id: "m-rel".into(),
                    correlation_id: "c-rel".into(),
                    from: "owner@host-a".into(),
                    to: "gated@host-a".into(),
                    text: "for agent-2".into(),
                    thread_id: None,
                    kind: "send".into(),
                    at: 11,
                },
            )
            .unwrap();
    }

    let gate = state.inbox_gate.lock().await;
    let mut rel = std::pin::pin!(peers::release_peer(
        State(state.clone()),
        CachedAuth(None),
        bearer(&human_tok),
        Json(serde_json::from_value(serde_json::json!({ "peer": "gated@host-a" })).unwrap()),
    ));
    let mut completed_early = false;
    for _ in 0..200 {
        if !poll_fn(|cx| Poll::Ready(rel.as_mut().poll(cx).is_pending())).await {
            completed_early = true;
            break;
        }
        if state
            .store
            .lock()
            .unwrap()
            .lookup_peer_owner("gated@host-a")
            .unwrap()
            .is_none()
        {
            assert!(
                poll_fn(|cx| Poll::Ready(rel.as_mut().poll(cx).is_pending())).await,
                "release_peer must remain Pending on state.inbox_gate after DB release"
            );
            break;
        }
        tokio::task::yield_now().await;
    }
    assert!(
        !completed_early,
        "release_peer must wait on state.inbox_gate before purging inner.inboxes"
    );
    assert_eq!(
        state
            .federation
            .inner
            .lock()
            .unwrap()
            .inboxes
            .get("gated@host-a")
            .map(|q| q.len())
            .unwrap_or(0),
        1,
        "queued inbox message must not be purged while state.inbox_gate is held"
    );
    drop(gate);
    let _ = rel.await.unwrap();
    assert!(
        !state
            .federation
            .inner
            .lock()
            .unwrap()
            .inboxes
            .contains_key("gated@host-a"),
        "release_peer must purge inbox once state.inbox_gate is acquired"
    );
}

#[tokio::test]
async fn r1_h1_peer_ownership_gate_serializes_all_ownership_mutations() {
    use axum::{
        body::Body,
        extract::{Path as AxumPath, State},
        http::{header, HeaderMap, Request, StatusCode},
        Json,
    };
    use postbox_store::Store;
    use std::future::{poll_fn, Future};
    use std::task::Poll;
    use tower::ServiceExt;

    let mut store = Store::open_in_memory(Default::default()).unwrap();
    let (_, human_tok) = store.issue_scoped_token("human", "owner", "owner", 1).unwrap();
    let (_, agent1_tok) = store.issue_scoped_token("agent", "agent-1", "a1", 2).unwrap();
    let (_, agent2_tok) = store.issue_scoped_token("agent", "agent-2", "a2", 3).unwrap();
    let state = AppState::new(store);
    state.federation.set_allow_local_federation(true);
    let app = crate::router(state.clone());
    let bearer = |tok: &str| {
        let mut h = HeaderMap::new();
        h.insert("authorization", format!("Bearer {tok}").parse().unwrap());
        h
    };

    // Seed one steady-state peer for fast-path heartbeat check, and one remote route for remove_remote_route.
    let _ = peers::register_peer(
        State(state.clone()),
        CachedAuth(None),
        bearer(&agent1_tok),
        Json(serde_json::from_value(serde_json::json!({ "peer": "steady@host-a" })).unwrap()),
    )
    .await
    .unwrap();
    let _ = peers::register_peer(
        State(state.clone()),
        CachedAuth(None),
        bearer(&human_tok),
        Json(
            serde_json::from_value(serde_json::json!({
                "peer": "rem@host-r",
                "endpoint": "http://127.0.0.1:19995"
            }))
            .unwrap(),
        ),
    )
    .await
    .unwrap();

    // 1. Hold peer_ownership_gate -> steady-state fast-path heartbeat MUST still complete immediately.
    {
        let _gate = state.federation.peer_ownership_gate.lock().await;
        let fast_hb = peers::heartbeat_peer(
            State(state.clone()),
            CachedAuth(None),
            bearer(&agent1_tok),
            axum::body::Bytes::from_static(br#"{"peer":"steady@host-a"}"#),
        )
        .await
        .expect("steady-state fast-path heartbeat must not block on peer_ownership_gate");
        assert_eq!(fast_hb.0["status"], "online");
    }

    // 2. register_peer blocks while peer_ownership_gate is held.
    let gate = state.federation.peer_ownership_gate.lock().await;
    let mut reg_fut = std::pin::pin!(peers::register_peer(
        State(state.clone()),
        CachedAuth(None),
        bearer(&agent1_tok),
        Json(serde_json::from_value(serde_json::json!({ "peer": "reg-gate@host-a" })).unwrap()),
    ));
    assert!(
        poll_fn(|cx| Poll::Ready(reg_fut.as_mut().poll(cx).is_pending())).await,
        "register_peer must wait on peer_ownership_gate"
    );
    drop(gate);
    let _ = reg_fut.await.unwrap();

    // 3. transfer_peer blocks while peer_ownership_gate is held and bumps offline_epoch on teardown.
    let epoch_before = state.federation.inner.lock().unwrap().offline_epoch;
    let gate = state.federation.peer_ownership_gate.lock().await;
    let mut xfer_fut = std::pin::pin!(peers::transfer_peer(
        State(state.clone()),
        CachedAuth(None),
        bearer(&human_tok),
        Json(
            serde_json::from_value(serde_json::json!({
                "peer": "reg-gate@host-a",
                "principal_id": "agent-2"
            }))
            .unwrap()
        ),
    ));
    assert!(
        poll_fn(|cx| Poll::Ready(xfer_fut.as_mut().poll(cx).is_pending())).await,
        "transfer_peer must wait on peer_ownership_gate"
    );
    drop(gate);
    let _ = xfer_fut.await.unwrap();
    assert!(
        state.federation.inner.lock().unwrap().offline_epoch > epoch_before,
        "transfer_peer teardown must bump offline_epoch"
    );

    // 4. release_peer blocks while peer_ownership_gate is held.
    let gate = state.federation.peer_ownership_gate.lock().await;
    let mut rel_fut = std::pin::pin!(peers::release_peer(
        State(state.clone()),
        CachedAuth(None),
        bearer(&human_tok),
        Json(serde_json::from_value(serde_json::json!({ "peer": "reg-gate@host-a" })).unwrap()),
    ));
    assert!(
        poll_fn(|cx| Poll::Ready(rel_fut.as_mut().poll(cx).is_pending())).await,
        "release_peer must wait on peer_ownership_gate"
    );
    drop(gate);
    let _ = rel_fut.await.unwrap();

    // 5. remove_remote_route blocks while peer_ownership_gate is held.
    let gate = state.federation.peer_ownership_gate.lock().await;
    let mut rm_fut = std::pin::pin!(peers::remove_remote_route(
        State(state.clone()),
        CachedAuth(None),
        bearer(&human_tok),
        AxumPath("rem@host-r".to_string()),
    ));
    assert!(
        poll_fn(|cx| Poll::Ready(rm_fut.as_mut().poll(cx).is_pending())).await,
        "remove_remote_route must wait on peer_ownership_gate"
    );
    drop(gate);
    let _ = rm_fut.await.unwrap();

    // 6. Slow-path heartbeat_peer ownership claim blocks while peer_ownership_gate is held.
    let gate = state.federation.peer_ownership_gate.lock().await;
    let mut hb_fut = std::pin::pin!(peers::heartbeat_peer(
        State(state.clone()),
        CachedAuth(None),
        bearer(&agent2_tok),
        axum::body::Bytes::from_static(br#"{"peer":"agent-2@host-a"}"#),
    ));
    assert!(
        poll_fn(|cx| Poll::Ready(hb_fut.as_mut().poll(cx).is_pending())).await,
        "slow-path heartbeat_peer must wait on peer_ownership_gate"
    );
    drop(gate);
    let _ = hb_fut.await.unwrap();

    // 7. HTTP POST /api/rpc Register (authorize_rpc_register + register_rpc_peer) blocks on peer_ownership_gate.
    let rpc_req = Request::builder()
        .method("POST")
        .uri("/api/rpc")
        .header(header::AUTHORIZATION, format!("Bearer {agent2_tok}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::json!({
                "op": "register",
                "id": "rpc-1",
                "name": "agent-2",
                "machine": "host-b",
                "cwd": "."
            })
            .to_string(),
        ))
        .unwrap();
    let gate = state.federation.peer_ownership_gate.lock().await;
    let mut rpc_fut = std::pin::pin!(app.clone().oneshot(rpc_req));
    assert!(
        poll_fn(|cx| Poll::Ready(rpc_fut.as_mut().poll(cx).is_pending())).await,
        "HTTP POST /api/rpc Register must wait on peer_ownership_gate"
    );
    drop(gate);
    let rpc_resp = rpc_fut.await.unwrap();
    assert_eq!(rpc_resp.status(), StatusCode::OK);

    // 8. disconnect_peer blocks while peer_ownership_gate is held.
    let gate = state.federation.peer_ownership_gate.lock().await;
    let mut disc_fut = std::pin::pin!(peers::disconnect_peer(
        State(state.clone()),
        CachedAuth(None),
        bearer(&agent2_tok),
        axum::body::Bytes::from_static(br#"{"peer":"agent-2@host-a"}"#),
    ));
    assert!(
        poll_fn(|cx| Poll::Ready(disc_fut.as_mut().poll(cx).is_pending())).await,
        "disconnect_peer must wait on peer_ownership_gate"
    );
    drop(gate);
    let _ = disc_fut.await.unwrap();
}

#[tokio::test]
async fn r1_h1_concurrent_ownership_mutations_preserve_store_memory_and_remote_route_invariants() {
    use axum::{
        body::Body,
        extract::{Path as AxumPath, State},
        http::{header, HeaderMap, Request},
        Json,
    };
    use postbox_store::Store;
    use tower::ServiceExt;

    let mut store = Store::open_in_memory(Default::default()).unwrap();
    let (_, human_tok) = store.issue_scoped_token("human", "owner", "owner", 1).unwrap();
    let (_, agent1_tok) = store.issue_scoped_token("agent", "agent-1", "a1", 2).unwrap();
    let (_, agent2_tok) = store.issue_scoped_token("agent", "agent-2", "a2", 3).unwrap();
    let state = AppState::new(store);
    state.federation.set_allow_local_federation(true);
    let app = crate::router(state.clone());
    let bearer = |tok: &str| {
        let mut h = HeaderMap::new();
        h.insert("authorization", format!("Bearer {tok}").parse().unwrap());
        h
    };

    for round in 0..20usize {
        let peer = "race@host-a";
        let rpc_req = Request::builder()
            .method("POST")
            .uri("/api/rpc")
            .header(header::AUTHORIZATION, format!("Bearer {agent1_tok}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                serde_json::json!({
                    "op": "register",
                    "id": format!("r-{round}"),
                    "name": "race",
                    "machine": "host-a",
                    "cwd": "."
                })
                .to_string(),
            ))
            .unwrap();
        let target_owner = if round % 2 == 0 { "agent-2" } else { "agent-1" };
        let (_, _, _, _, _, _) = tokio::join!(
            peers::register_peer(
                State(state.clone()),
                CachedAuth(None),
                bearer(&agent1_tok),
                Json(serde_json::from_value(serde_json::json!({ "peer": peer })).unwrap()),
            ),
            peers::transfer_peer(
                State(state.clone()),
                CachedAuth(None),
                bearer(&human_tok),
                Json(
                    serde_json::from_value(serde_json::json!({
                        "peer": peer,
                        "principal_id": target_owner
                    }))
                    .unwrap()
                ),
            ),
            peers::release_peer(
                State(state.clone()),
                CachedAuth(None),
                bearer(&human_tok),
                Json(serde_json::from_value(serde_json::json!({ "peer": peer })).unwrap()),
            ),
            peers::heartbeat_peer(
                State(state.clone()),
                CachedAuth(None),
                bearer(&agent2_tok),
                axum::body::Bytes::from_static(br#"{"peer":"race@host-a"}"#),
            ),
            peers::disconnect_peer(
                State(state.clone()),
                CachedAuth(None),
                bearer(&agent1_tok),
                axum::body::Bytes::from_static(br#"{"peer":"race@host-a"}"#),
            ),
            app.clone().oneshot(rpc_req),
        );

        // Hard invariant after every concurrent round: in-memory LocalUnix owner == SQLite owner.
        let mem_owner = state
            .federation
            .inner
            .lock()
            .unwrap()
            .peers
            .get(peer)
            .map(|r| (r.transport, r.owner_principal_id.clone()));
        let db_owner = state.store.lock().unwrap().lookup_peer_owner(peer).unwrap();
        if let Some((PeerTransport::LocalUnix, owner)) = mem_owner {
            assert_eq!(
                db_owner.as_deref(),
                Some(owner.as_str()),
                "round {round}: in-memory peer owner `{owner}` diverged from SQLite `{db_owner:?}`"
            );
        }

        // Also race RemoteHttp registration against release/transfer/remove_remote_route/disconnect.
        let rpeer = "race-rem@host-r";
        let (_, _, _, _, _) = tokio::join!(
            peers::register_peer(
                State(state.clone()),
                CachedAuth(None),
                bearer(&human_tok),
                Json(
                    serde_json::from_value(serde_json::json!({
                        "peer": rpeer,
                        "endpoint": "http://127.0.0.1:19996"
                    }))
                    .unwrap()
                ),
            ),
            peers::release_peer(
                State(state.clone()),
                CachedAuth(None),
                bearer(&human_tok),
                Json(serde_json::from_value(serde_json::json!({ "peer": rpeer })).unwrap()),
            ),
            peers::transfer_peer(
                State(state.clone()),
                CachedAuth(None),
                bearer(&human_tok),
                Json(
                    serde_json::from_value(serde_json::json!({
                        "peer": rpeer,
                        "principal_id": "agent-2"
                    }))
                    .unwrap()
                ),
            ),
            peers::disconnect_peer(
                State(state.clone()),
                CachedAuth(None),
                bearer(&human_tok),
                axum::body::Bytes::from_static(br#"{"peer":"race-rem@host-r"}"#),
            ),
            peers::remove_remote_route(
                State(state.clone()),
                CachedAuth(None),
                bearer(&human_tok),
                AxumPath(rpeer.to_string()),
            ),
        );
        let mem_remote = state
            .federation
            .inner
            .lock()
            .unwrap()
            .peers
            .get(rpeer)
            .map(|r| r.transport);
        let db_remote = state
            .store
            .lock()
            .unwrap()
            .get_remote_route(rpeer)
            .unwrap()
            .is_some();
        assert_eq!(
            mem_remote == Some(PeerTransport::RemoteHttp),
            db_remote,
            "round {round}: RemoteHttp memory state ({mem_remote:?}) diverged from SQLite ({db_remote})"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r2_l1_fast_path_heartbeat_never_regresses_concurrent_handle_update() {
    use axum::{extract::State, http::HeaderMap, Json};
    use postbox_store::Store;
    use std::sync::atomic::{AtomicBool, Ordering};

    let mut store = Store::open_in_memory(Default::default()).unwrap();
    let (_, agent_tok) = store.issue_scoped_token("agent", "agent-1", "a1", 1).unwrap();
    let state = AppState::new(store);
    let bearer = |tok: &str| {
        let mut h = HeaderMap::new();
        h.insert("authorization", format!("Bearer {tok}").parse().unwrap());
        h
    };

    let _ = peers::register_peer(
        State(state.clone()),
        CachedAuth(None),
        bearer(&agent_tok),
        Json(serde_json::from_value(serde_json::json!({ "peer": "fast-ren@host-a" })).unwrap()),
    )
    .await
    .unwrap();
    {
        let mut inner = state.federation.inner.lock().unwrap();
        let rec = inner.peers.get_mut("fast-ren@host-a").unwrap();
        rec.handle = "h-0".into();
        rec.last_preferred_name = None;
    }

    let stop = Arc::new(AtomicBool::new(false));
    let stop_hb = Arc::clone(&stop);
    let state_hb = state.clone();
    let hb_headers = bearer(&agent_tok);
    let hb_task = tokio::spawn(async move {
        while !stop_hb.load(Ordering::Relaxed) {
            let res = peers::heartbeat_peer(
                State(state_hb.clone()),
                CachedAuth(None),
                hb_headers.clone(),
                axum::body::Bytes::from_static(br#"{"peer":"fast-ren@host-a"}"#),
            )
            .await
            .unwrap();
            assert!(
                res.0["handle"].as_str().unwrap_or("").starts_with("h-"),
                "unexpected handle from fast-path heartbeat: {}",
                res.0
            );
        }
    });

    for i in 0..400usize {
        let expected = format!("h-{i}");
        let next = format!("h-{}", i + 1);
        {
            let _hist = state.federation.sessions.lock().unwrap();
            let mut inner = state.federation.inner.lock().unwrap();
            let rec = inner.peers.get_mut("fast-ren@host-a").unwrap();
            assert_eq!(
                rec.handle, expected,
                "fast-path heartbeat overwrote live rec.handle with a stale snapshot value at step {i}"
            );
            rec.handle = next;
        }
        tokio::task::yield_now().await;
    }

    stop.store(true, Ordering::Relaxed);
    hb_task.await.unwrap();
}
