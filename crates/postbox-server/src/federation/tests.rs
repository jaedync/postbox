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

#[test]
fn token_lifecycle_transitions_are_closed() {
    let active = TokenStatus::Active;
    let revoked = transition_token(active, TokenCommand::Revoke, 500).unwrap();
    assert_eq!(revoked, TokenStatus::Revoked { revoked_at: 500 });
    assert_eq!(
        transition_token(revoked, TokenCommand::Revoke, 501),
        Err(TokenTransitionError::AlreadyRevoked)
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
