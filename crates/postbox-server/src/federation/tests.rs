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
    assert!(require_forum_listener(&state, "worker@one", expires - 1).is_ok());
    assert!(require_forum_listener(&state, "worker@one", expires).is_err());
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
    use super::state::{MAX_INBOX_MESSAGES_PER_PEER, MAX_TOTAL_PEERS};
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

    // 3. Stale pending_remote_replies older than 300s are swept during liveness ticks.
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
                phase: RemoteReplyPhase::Pending,
            },
        );
    }
    fed.tick_and_snapshot_peers(401, 60, 180);
    {
        let inner = fed.inner.lock().unwrap();
        assert!(!inner.pending_remote_replies.contains_key("stale-ask"));
        assert!(inner.pending_remote_replies.contains_key("fresh-ask"));
    }

    // 4. Federation inbox caps both per-peer (256) and total distinct peers (1,024).
    {
        let mut inner = fed.inner.lock().unwrap();
        for p in 0..(MAX_TOTAL_PEERS + 10) {
            inner.push_inbox(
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
            );
        }
        assert_eq!(inner.inboxes.len(), MAX_TOTAL_PEERS);

        for m in 0..(MAX_INBOX_MESSAGES_PER_PEER + 20) {
            inner.push_inbox(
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
            );
        }
        let q = inner.inboxes.get("hot@m1").unwrap();
        assert_eq!(q.len(), MAX_INBOX_MESSAGES_PER_PEER);
        assert_eq!(q.front().unwrap().text, "body-20");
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
        forum_opt_in: false,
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
