//! Deterministic concurrent TDD integration tests for Wave 12C formal-verification TOCTOU fixes:
//! - PB-FV01: revoked token cannot mint a live event ticket across lock release
//! - PB-FV02: in-flight login with old password (or local default password) rejected after change
//! - PB-FV03: revoked human token or stale concurrent rotation cannot overwrite admin password

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use postbox_core::Config;
use postbox_server::federation::AuthContext;
use postbox_server::{router, AppState, ServerMode};
use postbox_store::Store;
use tokio::sync::Barrier;
use tower::ServiceExt;

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock after unix epoch")
        .as_secs()
}

async fn send_json(
    app: &axum::Router,
    method: &str,
    uri: &str,
    bearer: Option<&str>,
    body: Option<serde_json::Value>,
) -> (StatusCode, serde_json::Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = bearer {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    let req_body = if let Some(json) = body {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
        Body::from(serde_json::to_vec(&json).expect("serialize request body"))
    } else {
        Body::empty()
    };
    let resp = app
        .clone()
        .oneshot(builder.body(req_body).expect("build request"))
        .await
        .expect("oneshot request");
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .expect("read response body");
    let parsed = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
    (status, parsed)
}

async fn acquire_n_hash_permits(
    state: &Arc<AppState>,
    n: usize,
) -> Vec<tokio::sync::OwnedSemaphorePermit> {
    let mut permits = Vec::with_capacity(n);
    for _ in 0..n {
        permits.push(
            state
                .password_limiter
                .acquire_hash_permit()
                .await
                .expect("acquire pbkdf2 permit"),
        );
    }
    permits
}

/// PB-FV01: Concurrent HTTP storm + deterministic interleaving prove a revoked token can never
/// mint an event ticket that survives revocation.
#[tokio::test]
async fn pb_fv01_revoked_token_cannot_mint_live_event_ticket() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db_path = dir.path().join("fv01.db");
    let mut store = Store::open(&db_path, Config::default()).expect("open store");
    let now = now_secs();

    let (_owner_rec, owner_tok) = store
        .issue_scoped_token("human", "owner", "owner-primary", now)
        .expect("issue owner token");
    let (victim_rec, victim_tok) = store
        .issue_scoped_token("human", "owner", "victim-session", now)
        .expect("issue victim token");
    let (bystander_rec, bystander_tok) = store
        .issue_scoped_token("agent", "bystander", "bystander-agent", now)
        .expect("issue bystander token");

    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(state.clone());

    // Part A: Exact TOCTOU interleaving.
    // Step 1: Snapshot generation and resolve active victim token before revocation
    // (mirrors POST /api/events/ticket).
    let gen_before = state.federation.token_cache_generation();
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        format!("Bearer {victim_tok}")
            .parse()
            .expect("auth header"),
    );
    let auth_ctx = state
        .federation
        .resolve_auth(&state.store, &headers)
        .expect("victim resolves before revocation");
    let AuthContext::Scoped {
        scope,
        principal_id,
    } = auth_ctx
    else {
        panic!("expected scoped auth");
    };

    // Step 2: Owner revokes victim via real HTTP DELETE /api/tokens/{id}.
    let (revoke_st, _) = send_json(
        &app,
        "DELETE",
        &format!("/api/tokens/{}", victim_rec.id),
        Some(&owner_tok),
        None,
    )
    .await;
    assert_eq!(revoke_st, StatusCode::OK);

    // Step 3: In-flight mint resumes after revocation; must fail closed with 401.
    let mint_res = state.federation.mint_event_ticket(
        victim_rec.id.clone(),
        scope,
        principal_id,
        now + 1,
        gen_before,
    );
    assert_eq!(
        mint_res,
        Err(StatusCode::UNAUTHORIZED),
        "PB-FV01: in-flight mint_event_ticket must fail closed after revocation"
    );

    // Part B: Unrelated revocation must not prevent an active token from minting a working ticket.
    let (bystander_ticket_st, bystander_body) =
        send_json(&app, "POST", "/api/events/ticket", Some(&bystander_tok), None).await;
    assert_eq!(bystander_ticket_st, StatusCode::OK);
    let bystander_ticket = bystander_body["ticket"]
        .as_str()
        .expect("bystander ticket");
    let (bystander_replay_st, _) = send_json(
        &app,
        "GET",
        &format!("/api/events/replay?since=0&ticket={bystander_ticket}"),
        None,
        None,
    )
    .await;
    assert_eq!(bystander_replay_st, StatusCode::OK);

    // Part C: Concurrent HTTP storm: revoke a fresh token while parallel tasks request tickets.
    let (storm_rec, storm_tok) = {
        let mut s = state.store.lock().expect("lock store");
        s.issue_scoped_token("human", "owner", "storm-session", now + 2)
            .expect("issue storm token")
    };
    let barrier = Arc::new(Barrier::new(9));
    let mut mint_tasks = Vec::new();
    for _ in 0..8 {
        let app_c = app.clone();
        let tok_c = storm_tok.clone();
        let b_c = Arc::clone(&barrier);
        mint_tasks.push(tokio::spawn(async move {
            b_c.wait().await;
            send_json(&app_c, "POST", "/api/events/ticket", Some(&tok_c), None).await
        }));
    }
    let revoke_app = app.clone();
    let owner_c = owner_tok.clone();
    let storm_id = storm_rec.id.clone();
    let b_rev = Arc::clone(&barrier);
    let revoke_task = tokio::spawn(async move {
        b_rev.wait().await;
        send_json(
            &revoke_app,
            "DELETE",
            &format!("/api/tokens/{storm_id}"),
            Some(&owner_c),
            None,
        )
        .await
    });

    let (storm_rev_st, _) = revoke_task.await.expect("join revoke");
    assert_eq!(storm_rev_st, StatusCode::OK);
    for task in mint_tasks {
        let (st, body) = task.await.expect("join mint");
        if st == StatusCode::OK {
            let ticket = body["ticket"].as_str().expect("minted ticket");
            let (replay_st, _) = send_json(
                &app,
                "GET",
                &format!("/api/events/replay?since=0&ticket={ticket}"),
                None,
                None,
            )
            .await;
            assert_eq!(
                replay_st,
                StatusCode::UNAUTHORIZED,
                "PB-FV01: no ticket minted concurrently with revocation may survive"
            );
        } else {
            assert_eq!(st, StatusCode::UNAUTHORIZED);
        }
    }

    // Revoking bystander leaves owner unaffected.
    let (b_rev_st, _) = send_json(
        &app,
        "DELETE",
        &format!("/api/tokens/{}", bystander_rec.id),
        Some(&owner_tok),
        None,
    )
    .await;
    assert_eq!(b_rev_st, StatusCode::OK);
}

/// PB-FV02: In-flight `POST /api/auth/login` verified against the pre-rotation password hash
/// must be rejected with HTTP 401 when `POST /api/auth/password` rotates the password before
/// login issues a token.
#[tokio::test]
async fn pb_fv02_in_flight_login_with_old_password_rejected_after_rotation() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db_path = dir.path().join("fv02.db");
    let mut store = Store::open(&db_path, Config::default()).expect("open store");
    let now = now_secs();

    store
        .set_password("old-secret-password", now)
        .expect("set initial password");
    let (_owner_rec, owner_tok) = store
        .issue_scoped_token("human", "owner", "owner-browser", now)
        .expect("issue owner token");

    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(state.clone());

    // Warm token cache so owner auth in POST /api/auth/password does not hop to blocking I/O.
    let (warm_st, _) = send_json(
        &app,
        "GET",
        "/api/auth/password/status",
        Some(&owner_tok),
        None,
    )
    .await;
    assert_eq!(warm_st, StatusCode::OK);

    // Hold 3 of 4 PBKDF2 permits so rotation occupies the 1 free permit and login deterministically
    // reads the old password hash and queues behind rotation on the semaphore with zero sleeps.
    let total_permits = state.password_limiter.available_hash_permits();
    assert!(total_permits >= 1, "expected at least one PBKDF2 permit");
    let held_permits = acquire_n_hash_permits(&state, total_permits - 1).await;

    let app_rot = app.clone();
    let owner_c = owner_tok.clone();
    let rot_task = tokio::spawn(async move {
        send_json(
            &app_rot,
            "POST",
            "/api/auth/password",
            Some(&owner_c),
            Some(serde_json::json!({
                "current_password": "old-secret-password",
                "new_password": "rotated-new-password",
            })),
        )
        .await
    });

    // Wait deterministically until rotation holds the sole free PBKDF2 permit.
    while state.password_limiter.available_hash_permits() > 0 {
        tokio::task::yield_now().await;
    }
    assert!(
        !rot_task.is_finished(),
        "rotation must still be hashing when login starts"
    );

    let app_login = app.clone();
    let login_task = tokio::spawn(async move {
        send_json(
            &app_login,
            "POST",
            "/api/auth/login",
            None,
            Some(serde_json::json!({
                "password": "old-secret-password",
                "label": "raced-login",
            })),
        )
        .await
    });

    // Drive login past its synchronous store read of the old hash into `acquire_hash_permit().await`.
    tokio::task::yield_now().await;
    tokio::task::yield_now().await;
    assert!(
        !rot_task.is_finished(),
        "login must have read the pre-rotation hash while rotation is still in flight"
    );
    assert!(
        !login_task.is_finished(),
        "login must be queued behind rotation on PBKDF2 permit"
    );

    let (rot_st, _) = rot_task.await.expect("join rotation");
    assert_eq!(rot_st, StatusCode::OK);

    drop(held_permits);

    let (login_st, login_body) = login_task.await.expect("join login");
    assert_eq!(
        login_st,
        StatusCode::UNAUTHORIZED,
        "PB-FV02: in-flight login against rotated hash must fail with 401, got body: {login_body}"
    );
    assert!(
        login_body.get("token").is_none(),
        "PB-FV02: rejected login must not return a token"
    );

    // New password still logs in cleanly.
    let (new_login_st, new_login_body) = send_json(
        &app,
        "POST",
        "/api/auth/login",
        None,
        Some(serde_json::json!({
            "password": "rotated-new-password",
            "label": "post-rotation-login",
        })),
    )
    .await;
    assert_eq!(new_login_st, StatusCode::OK);
    let new_tok = new_login_body["token"]
        .as_str()
        .expect("new human token");
    let (check_st, _) = send_json(
        &app,
        "GET",
        "/api/auth/password/status",
        Some(new_tok),
        None,
    )
    .await;
    assert_eq!(check_st, StatusCode::OK);
}

/// PB-FV02 (Local mode default-password race): Two concurrent default `"postbox"` logins before any
/// human token exists must issue at most one human token; the second must be rejected with 401.
#[tokio::test]
async fn pb_fv02_concurrent_default_password_login_issues_at_most_one_token() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db_path = dir.path().join("fv02-default.db");
    let store = Store::open(&db_path, Config::default()).expect("open store");
    let state = AppState::new_with_config(store, ServerMode::Local, None);
    let app = router(state.clone());

    // Park both logins after they synchronously observe `has_any_human_token == false`.
    let total_permits = state.password_limiter.available_hash_permits();
    let held_permits = acquire_n_hash_permits(&state, total_permits).await;

    let app_a = app.clone();
    let login_a = tokio::spawn(async move {
        send_json(
            &app_a,
            "POST",
            "/api/auth/login",
            None,
            Some(serde_json::json!({ "password": "postbox", "label": "first" })),
        )
        .await
    });
    let app_b = app.clone();
    let login_b = tokio::spawn(async move {
        send_json(
            &app_b,
            "POST",
            "/api/auth/login",
            None,
            Some(serde_json::json!({ "password": "postbox", "label": "second" })),
        )
        .await
    });

    tokio::task::yield_now().await;
    tokio::task::yield_now().await;
    assert!(!login_a.is_finished());
    assert!(!login_b.is_finished());

    drop(held_permits);

    let (res_a, res_b) = tokio::join!(login_a, login_b);
    let (st_a, _) = res_a.expect("join a");
    let (st_b, _) = res_b.expect("join b");
    let mut statuses = [st_a, st_b];
    statuses.sort_by_key(|s| s.as_u16());
    assert_eq!(
        statuses,
        [StatusCode::OK, StatusCode::UNAUTHORIZED],
        "PB-FV02: only one concurrent default-password login may succeed"
    );
}

/// PB-FV03: A secondary human session revoked while its `POST /api/auth/password` is awaiting
/// PBKDF2 must be rejected with HTTP 401 and must never overwrite `admin_password_hash` or
/// revoke the owner's primary session.
#[tokio::test]
async fn pb_fv03_revoked_human_token_cannot_rotate_password_or_lock_out_owner() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db_path = dir.path().join("fv03-revoke.db");
    let mut store = Store::open(&db_path, Config::default()).expect("open store");
    let now = now_secs();

    store
        .set_password("owner-initial-password", now)
        .expect("set initial password");
    let (_th1_rec, th1_tok) = store
        .issue_scoped_token("human", "owner", "owner-primary", now)
        .expect("issue th1");
    let (th2_rec, th2_tok) = store
        .issue_scoped_token("human", "owner", "compromised-session", now)
        .expect("issue th2");

    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(state.clone());

    // Warm cache for th2 so POST /api/auth/password advances synchronously to acquire_hash_permit().
    let (warm_st, _) = send_json(
        &app,
        "GET",
        "/api/auth/password/status",
        Some(&th2_tok),
        None,
    )
    .await;
    assert_eq!(warm_st, StatusCode::OK);

    // Hold all PBKDF2 permits so th2 passes `require_human` and reads the stored hash, then parks.
    let total_permits = state.password_limiter.available_hash_permits();
    let held_permits = acquire_n_hash_permits(&state, total_permits).await;

    let app_rot = app.clone();
    let th2_c = th2_tok.clone();
    let rot_task = tokio::spawn(async move {
        send_json(
            &app_rot,
            "POST",
            "/api/auth/password",
            Some(&th2_c),
            Some(serde_json::json!({
                "current_password": "owner-initial-password",
                "new_password": "attacker-takeover-pw",
            })),
        )
        .await
    });

    tokio::task::yield_now().await;
    tokio::task::yield_now().await;
    assert!(
        !rot_task.is_finished(),
        "th2 password change must be parked at PBKDF2 permit"
    );

    // Owner revokes th2 via real HTTP DELETE /api/tokens/{th2.id}.
    let (revoke_st, _) = send_json(
        &app,
        "DELETE",
        &format!("/api/tokens/{}", th2_rec.id),
        Some(&th1_tok),
        None,
    )
    .await;
    assert_eq!(revoke_st, StatusCode::OK);

    // Release permits so revoked th2 finishes PBKDF2 and attempts to commit.
    drop(held_permits);

    let (rot_st, rot_body) = rot_task.await.expect("join th2 password change");
    assert_eq!(
        rot_st,
        StatusCode::UNAUTHORIZED,
        "PB-FV03: revoked human token must fail with 401, got body: {rot_body}"
    );

    // Owner primary token must remain active.
    let (owner_st, _) = send_json(
        &app,
        "GET",
        "/api/auth/password/status",
        Some(&th1_tok),
        None,
    )
    .await;
    assert_eq!(owner_st, StatusCode::OK);

    // Attacker password must NOT work; original owner password must still work.
    let (attacker_st, _) = send_json(
        &app,
        "POST",
        "/api/auth/login",
        None,
        Some(serde_json::json!({
            "password": "attacker-takeover-pw",
            "label": "attacker-check",
        })),
    )
    .await;
    assert_eq!(attacker_st, StatusCode::UNAUTHORIZED);

    let (owner_login_st, _) = send_json(
        &app,
        "POST",
        "/api/auth/login",
        None,
        Some(serde_json::json!({
            "password": "owner-initial-password",
            "label": "owner-check",
        })),
    )
    .await;
    assert_eq!(owner_login_st, StatusCode::OK);
}

/// PB-FV03 (CAS conflict): Two concurrent `POST /api/auth/password` calls from the same active
/// human token verify against the same old hash; the first commits with HTTP 200 and the second
/// must be rejected with HTTP 409 Conflict instead of silently overwriting the first rotation.
#[tokio::test]
async fn pb_fv03_concurrent_password_rotations_cas_rejects_stale_second() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db_path = dir.path().join("fv03-cas.db");
    let mut store = Store::open(&db_path, Config::default()).expect("open store");
    let now = now_secs();

    store
        .set_password("initial-password", now)
        .expect("set initial password");
    let (_th1_rec, th1_tok) = store
        .issue_scoped_token("human", "owner", "owner-primary", now)
        .expect("issue th1");

    let state = AppState::new_with_config(store, ServerMode::Hub, None);
    let app = router(state.clone());

    // Warm cache for th1.
    let (warm_st, _) = send_json(
        &app,
        "GET",
        "/api/auth/password/status",
        Some(&th1_tok),
        None,
    )
    .await;
    assert_eq!(warm_st, StatusCode::OK);

    // Hold 3 of 4 permits so rot1 takes the 1 free permit and rot2 reads H(initial) and queues behind rot1.
    let total_permits = state.password_limiter.available_hash_permits();
    let held_permits = acquire_n_hash_permits(&state, total_permits - 1).await;

    let app_1 = app.clone();
    let tok_1 = th1_tok.clone();
    let rot1 = tokio::spawn(async move {
        send_json(
            &app_1,
            "POST",
            "/api/auth/password",
            Some(&tok_1),
            Some(serde_json::json!({
                "current_password": "initial-password",
                "new_password": "winner-password-v2",
            })),
        )
        .await
    });

    while state.password_limiter.available_hash_permits() > 0 {
        tokio::task::yield_now().await;
    }
    assert!(!rot1.is_finished());

    let app_2 = app.clone();
    let tok_2 = th1_tok.clone();
    let rot2 = tokio::spawn(async move {
        send_json(
            &app_2,
            "POST",
            "/api/auth/password",
            Some(&tok_2),
            Some(serde_json::json!({
                "current_password": "initial-password",
                "new_password": "stale-password-v3",
            })),
        )
        .await
    });

    tokio::task::yield_now().await;
    tokio::task::yield_now().await;
    assert!(!rot1.is_finished(), "rot2 must observe initial hash while rot1 is in flight");
    assert!(!rot2.is_finished(), "rot2 must queue behind rot1");

    let (st1, _) = rot1.await.expect("join rot1");
    assert_eq!(st1, StatusCode::OK);

    drop(held_permits);

    let (st2, body2) = rot2.await.expect("join rot2");
    assert_eq!(
        st2,
        StatusCode::CONFLICT,
        "PB-FV03: stale concurrent rotation must fail CAS with 409 Conflict, got body: {body2}"
    );

    // Password must remain winner-password-v2, not stale-password-v3.
    let (win_st, _) = send_json(
        &app,
        "POST",
        "/api/auth/login",
        None,
        Some(serde_json::json!({
            "password": "winner-password-v2",
            "label": "verify-winner",
        })),
    )
    .await;
    assert_eq!(win_st, StatusCode::OK);

    let (stale_st, _) = send_json(
        &app,
        "POST",
        "/api/auth/login",
        None,
        Some(serde_json::json!({
            "password": "stale-password-v3",
            "label": "verify-stale",
        })),
    )
    .await;
    assert_eq!(stale_st, StatusCode::UNAUTHORIZED);
}
