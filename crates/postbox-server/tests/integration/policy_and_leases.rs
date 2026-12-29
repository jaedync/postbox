//! Integration tests for PR A: thread policy defaults, 1800s leases with heartbeat
//! auto-renewal, human-only peer release/transfer, and clearing approval on new revisions.

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use postbox_core::{Command, Config, Principal, ThreadState};
use postbox_server::{now_secs, router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

async fn req(
    app: &axum::Router,
    method: &str,
    uri: &str,
    tok: Option<&str>,
    peer_header: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut b = Request::builder().method(method).uri(uri);
    if let Some(t) = tok {
        b = b.header(header::AUTHORIZATION, format!("Bearer {t}"));
    }
    if let Some(p) = peer_header {
        b = b.header("x-postbox-peer", p);
    }
    let body = match body {
        Some(v) => {
            b = b.header(header::CONTENT_TYPE, "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    let resp = app.clone().oneshot(b.body(body).unwrap()).await.unwrap();
    let st = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let v = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into()))
    };
    (st, v)
}

#[tokio::test]
async fn default_lease_ttl_is_1800_and_heartbeat_auto_renews_active_leases() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store.issue_scoped_token("human", "owner", "owner-web", 1).unwrap();
    let (_, tok_a) = store.issue_scoped_token("agent", "agent-a", "worker-a", 2).unwrap();
    let (_, tok_b) = store.issue_scoped_token("agent", "agent-b", "worker-b", 3).unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Register two peers.
    for (tok, peer) in [(&tok_a, "worker-a@host-a"), (&tok_b, "worker-b@host-a")] {
        let (st, out) = req(
            &app,
            "POST",
            "/api/peers/register",
            Some(tok),
            None,
            Some(json!({ "peer": peer })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "register {peer}: {out}");
    }

    // 1. Fresh HTTP claim uses the 1800s default lease_ttl.
    let (st, created) = req(
        &app,
        "POST",
        "/api/threads",
        Some(&tok_a),
        Some("worker-a@host-a"),
        Some(json!({ "slug": "lease-ttl", "title": "Lease TTL check" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{created}");
    let fresh_tid = created["id"].as_str().unwrap().to_string();

    let (st, claimed) = req(
        &app,
        "POST",
        &format!("/api/threads/{fresh_tid}/command"),
        Some(&tok_a),
        Some("worker-a@host-a"),
        Some(json!({ "action": "claim" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{claimed}");
    let clock = claimed["next"]["clock"].as_u64().unwrap();
    let lease_until = claimed["next"]["state"]["lease_until"].as_u64().unwrap();
    assert_eq!(
        lease_until - clock,
        1800,
        "default claim lease_ttl must be 1800s"
    );

    // 2. Deterministic backdated claims: active lease for A, active lease for B,
    //    bare-principal active lease for A, expired lease for A, and trashed lease for A.
    let now = now_secs();
    let owner_a = "agent-a::worker-a@host-a";
    let owner_b = "agent-b::worker-b@host-a";
    let (active_a_tid, active_b_tid, expired_a_tid, trashed_a_tid, bare_a_tid) = {
        let mut store = state.store.lock().unwrap();
        let t_a = store
            .create_thread("active-a", "Active A", Store::target_any(), [], now - 100)
            .unwrap()
            .id;
        store
            .apply_command(
                &t_a,
                &Command::AgentClaim {
                    agent: owner_a.into(),
                },
                &Principal::Agent {
                    id: owner_a.into(),
                },
                now - 60,
            )
            .unwrap();

        let t_b = store
            .create_thread("active-b", "Active B", Store::target_any(), [], now - 100)
            .unwrap()
            .id;
        store
            .apply_command(
                &t_b,
                &Command::AgentClaim {
                    agent: owner_b.into(),
                },
                &Principal::Agent {
                    id: owner_b.into(),
                },
                now - 60,
            )
            .unwrap();

        let t_exp = store
            .create_thread("expired-a", "Expired A", Store::target_any(), [], now - 2500)
            .unwrap()
            .id;
        store
            .apply_command(
                &t_exp,
                &Command::AgentClaim {
                    agent: owner_a.into(),
                },
                &Principal::Agent {
                    id: owner_a.into(),
                },
                now - 2000,
            )
            .unwrap();

        let t_trash = store
            .create_thread("trashed-a", "Trashed A", Store::target_any(), [], now - 100)
            .unwrap()
            .id;
        store
            .apply_command(
                &t_trash,
                &Command::AgentClaim {
                    agent: owner_a.into(),
                },
                &Principal::Agent {
                    id: owner_a.into(),
                },
                now - 60,
            )
            .unwrap();
        store.trash_thread(&t_trash, "owner", now - 30, 86400).unwrap();

        let t_bare = store
            .create_thread("bare-a", "Bare A", Store::target_any(), [], now - 100)
            .unwrap()
            .id;
        store
            .apply_command(
                &t_bare,
                &Command::AgentClaim {
                    agent: "agent-a".into(),
                },
                &Principal::Agent {
                    id: "agent-a".into(),
                },
                now - 60,
            )
            .unwrap();
        (t_a, t_b, t_exp, t_trash, t_bare)
    };

    let (before_a_updated, before_a_audit_len, before_b_lease, before_exp_lease) = {
        let store = state.store.lock().unwrap();
        let a = store.get_thread(&active_a_tid).unwrap();
        let audit_len = store.list_thread_audit(&active_a_tid).unwrap().len();
        let b_lease = match store.get_thread(&active_b_tid).unwrap().record.state {
            ThreadState::Working { lease_until, .. } => lease_until,
            other => panic!("expected working B, got {other:?}"),
        };
        let exp_lease = match store.get_thread(&expired_a_tid).unwrap().record.state {
            ThreadState::Working { lease_until, .. } => lease_until,
            other => panic!("expected un-swept expired A, got {other:?}"),
        };
        (a.updated_at, audit_len, b_lease, exp_lease)
    };

    // Heartbeat worker-a@host-a -> must auto-renew active_a_tid only.
    let (st, hb) = req(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&tok_a),
        None,
        Some(json!({ "peer": "worker-a@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "heartbeat failed: {hb}");

    {
        let store = state.store.lock().unwrap();
        let a = store.get_thread(&active_a_tid).unwrap();
        match a.record.state {
            ThreadState::Working { owner, lease_until } => {
                assert_eq!(owner, owner_a);
                assert!(
                    lease_until >= now + 1800,
                    "active lease for heartbeating peer must be extended to >= now+1800, got {lease_until} (now={now})"
                );
            }
            other => panic!("expected working A after heartbeat, got {other:?}"),
        }
        assert_eq!(
            a.updated_at, before_a_updated,
            "keepalive heartbeat lease renewal must not bump thread updated_at"
        );
        assert_eq!(
            store.list_thread_audit(&active_a_tid).unwrap().len(),
            before_a_audit_len,
            "keepalive heartbeat lease renewal must not spam thread audit log"
        );

        // Other peer's lease is untouched.
        let b_lease = match store.get_thread(&active_b_tid).unwrap().record.state {
            ThreadState::Working { lease_until, .. } => lease_until,
            other => panic!("expected working B, got {other:?}"),
        };
        assert_eq!(b_lease, before_b_lease, "peer B lease must not be renewed by peer A heartbeat");

        // Expired lease is NEVER resurrected by heartbeat.
        let exp_lease = match store.get_thread(&expired_a_tid).unwrap().record.state {
            ThreadState::Working { lease_until, .. } => lease_until,
            other => panic!("expected un-swept expired A, got {other:?}"),
        };
        assert_eq!(exp_lease, before_exp_lease, "expired lease must never be renewed by heartbeat");

        // Bare-principal lease is isolated from named session worker-a@host-a (different name).
        let bare_lease = match store.get_thread(&bare_a_tid).unwrap().record.state {
            ThreadState::Working { lease_until, .. } => lease_until,
            other => panic!("expected working bare A, got {other:?}"),
        };
        assert_eq!(
            bare_lease,
            (now - 60) + 1800,
            "unrelated session heartbeat must not renew bare-principal lease"
        );
    }

    // Trashed thread's lease must not be renewed either.
    let (st, _) = req(
        &app,
        "POST",
        &format!("/api/threads/{trashed_a_tid}/restore"),
        Some(&human_tok),
        None,
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    {
        let store = state.store.lock().unwrap();
        let restored = store.get_thread(&trashed_a_tid).unwrap();
        match restored.record.state {
            ThreadState::Working { lease_until, .. } => {
                assert_eq!(
                    lease_until,
                    (now - 60) + 1800,
                    "trashed thread lease must not be renewed while trashed"
                );
            }
            other => panic!("expected working restored thread, got {other:?}"),
        }
    }

    // Heartbeating as bare principal `agent-a` (empty body) renews `bare_a_tid`.
    let (st, hb_bare) = req(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&tok_a),
        None,
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{hb_bare}");
    {
        let store = state.store.lock().unwrap();
        let bare = store.get_thread(&bare_a_tid).unwrap();
        match bare.record.state {
            ThreadState::Working { lease_until, .. } => {
                assert!(
                    lease_until >= now + 1800,
                    "bare principal heartbeat must renew bare-principal lease, got {lease_until}"
                );
            }
            other => panic!("expected working bare A, got {other:?}"),
        }
    }
}

#[tokio::test]
async fn peer_release_and_transfer_require_human_scope_and_sync_store_and_memory() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store.issue_scoped_token("human", "owner", "owner-web", 1).unwrap();
    let (_, agent1_tok) = store.issue_scoped_token("agent", "agent-1", "a1", 2).unwrap();
    let (_, agent2_tok) = store.issue_scoped_token("agent", "agent-2", "a2", 3).unwrap();
    let (_, agent3_tok) = store.issue_scoped_token("agent", "agent-3", "a3", 4).unwrap();
    let (_, read_tok) = store.issue_scoped_token("read", "reader", "r1", 5).unwrap();
    let (_, keep_tok) = store.issue_scoped_token("keep", "keeper", "k1", 6).unwrap();
    let (_, relay_tok) = store.issue_scoped_token("relay", "m2", "relay", 7).unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Register dev@host-a under agent-1 and queue a private message to dev@host-a.
    let (st, reg) = req(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent1_tok),
        None,
        Some(json!({ "peer": "dev@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{reg}");

    let (st, sent) = req(
        &app,
        "POST",
        "/api/peers/send",
        Some(&human_tok),
        None,
        Some(json!({ "from": "owner@host-a", "to": "dev@host-a", "text": "secret for agent-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sent}");

    // Unauthenticated callers get 401.
    for (path, body) in [
        ("/api/peers/release", json!({ "peer": "dev@host-a" })),
        (
            "/api/peers/transfer",
            json!({ "peer": "dev@host-a", "principal_id": "agent-2" }),
        ),
    ] {
        let (st, _) = req(&app, "POST", path, None, None, Some(body.clone())).await;
        assert_eq!(st, StatusCode::UNAUTHORIZED, "{path} unauthenticated");

        // Agent, Read, Keep, Relay tokens MUST all receive 403 Forbidden.
        for (label, tok) in [
            ("agent-1", &agent1_tok),
            ("agent-2", &agent2_tok),
            ("read", &read_tok),
            ("keep", &keep_tok),
            ("relay", &relay_tok),
        ] {
            let (st, resp) = req(&app, "POST", path, Some(tok), None, Some(body.clone())).await;
            assert_eq!(
                st,
                StatusCode::FORBIDDEN,
                "{path} with {label} token must return 403, got {st}: {resp}"
            );
        }
    }

    // Human transfers dev@host-a from agent-1 -> agent-2.
    let (st, xfer) = req(
        &app,
        "POST",
        "/api/peers/transfer",
        Some(&human_tok),
        None,
        Some(json!({ "peer": "dev@host-a", "principal_id": "agent-2" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "transfer failed: {xfer}");
    assert_eq!(xfer["transferred"], true);
    assert_eq!(xfer["peer"], "dev@host-a");
    assert_eq!(xfer["previous_owner"], "agent-1");
    assert_eq!(xfer["owner_principal_id"], "agent-2");

    // Durable ownership in SQLite updated immediately.
    {
        let store = state.store.lock().unwrap();
        assert_eq!(
            store.lookup_peer_owner("dev@host-a").unwrap().as_deref(),
            Some("agent-2")
        );
    }

    // Previous owner agent-1 is blocked (403) in memory and DB immediately.
    let (st, _) = req(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent1_tok),
        None,
        Some(json!({ "peer": "dev@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN, "previous owner must get 403 after transfer");

    // New owner agent-2 succeeds immediately, and does NOT inherit agent-1's queued inbox messages.
    let (st, inbox) = req(&app, "POST", "/api/peers/inbox/dev@host-a", Some(&agent2_tok), None, None).await;
    assert_eq!(st, StatusCode::OK, "{inbox}");
    assert_eq!(
        inbox.as_array().unwrap().len(),
        0,
        "transfer must purge previous owner's queued inbox messages"
    );

    // Historical private peer_traffic written before transfer remains isolated to agent-1.
    let (st, act_a2) = req(&app, "GET", "/api/activity", Some(&agent2_tok), None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !act_a2["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|it| it["body"] == "secret for agent-1"),
        "new owner must not see prior owner's historical private peer_traffic: {act_a2}"
    );

    // Invalid empty/control principal_id is rejected with 400.
    let (st, _) = req(
        &app,
        "POST",
        "/api/peers/transfer",
        Some(&human_tok),
        None,
        Some(json!({ "peer": "dev@host-a", "principal_id": "   " })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, hb2) = req(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&agent2_tok),
        None,
        Some(json!({ "peer": "dev@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "new owner heartbeat must succeed: {hb2}");

    // Queue a non-blocking pending ask targeting dev@host-a before releasing; release must fail it.
    let (st, _) = req(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent3_tok),
        None,
        Some(json!({ "peer": "asker@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, ask_res) = req(
        &app,
        "POST",
        "/api/peers/ask",
        Some(&agent3_tok),
        None,
        Some(json!({
            "from": "asker@host-a",
            "to": "dev@host-a",
            "text": "are you there?",
            "correlation_id": "rel-ask-1",
            "timeout_ms": 60000,
            "wait": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::ACCEPTED, "{ask_res}");

    // Human releases dev@host-a.
    let (st, rel) = req(
        &app,
        "POST",
        "/api/peers/release",
        Some(&human_tok),
        None,
        Some(json!({ "peer": "dev@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "release failed: {rel}");
    assert_eq!(rel["released"], true);
    assert_eq!(rel["peer"], "dev@host-a");
    assert_eq!(rel["previous_owner"], "agent-2");
    assert_eq!(rel["failed_asks"], 1);

    // Durable ownership and live registration are both gone.
    {
        let store = state.store.lock().unwrap();
        assert_eq!(store.lookup_peer_owner("dev@host-a").unwrap(), None);
    }

    // Releasing again returns 404 Not Found.
    let (st, _) = req(
        &app,
        "POST",
        "/api/peers/release",
        Some(&human_tok),
        None,
        Some(json!({ "peer": "dev@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // A third agent can now register dev@host-a cleanly.
    let (st, reg3) = req(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent3_tok),
        None,
        Some(json!({ "peer": "dev@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "agent-3 should claim released peer: {reg3}");
}

#[tokio::test]
async fn new_artifact_revision_clears_prior_human_approval() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store.issue_scoped_token("human", "owner", "owner-web", 1).unwrap();
    let (_, agent_tok) = store.issue_scoped_token("agent", "agent-a", "worker-a", 2).unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // 1. Form rev 1 approved -> form rev 2 clears approval and approval_scope.
    let (st, created) = req(
        &app,
        "POST",
        "/api/threads",
        Some(&agent_tok),
        None,
        Some(json!({ "slug": "rev-clear", "title": "Rev clear" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = created["id"].as_str().unwrap().to_string();

    for action in ["claim", "ask_human"] {
        let (st, out) = req(
            &app,
            "POST",
            &format!("/api/threads/{tid}/command"),
            Some(&agent_tok),
            None,
            Some(json!({ "action": action })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{action}: {out}");
    }

    let (st, p1) = req(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "slug": "gate-form",
            "title": "Approve release",
            "kind": "form",
            "thread_id": tid,
            "payload": { "fields": [{ "type": "confirm", "id": "go", "label": "Approve?", "required": true }] }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{p1}");
    let form_id = p1["artifact"]["id"].as_str().unwrap().to_string();

    let (st, ans) = req(
        &app,
        "POST",
        &format!("/api/artifacts/{form_id}/answers"),
        Some(&human_tok),
        None,
        Some(json!({ "server_rev": 0, "artifact_rev": 1, "answers": { "go": true } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{ans}");
    assert_eq!(ans["gate_decision"], "approved");

    let (st, before) = req(&app, "GET", &format!("/api/threads/{tid}"), Some(&human_tok), None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(before["record"]["approval"]["approved_by"], "human");

    // Publishing a brand-new linked artifact (rev 1) must NOT clear existing approval.
    let (st, doc1) = req(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "slug": "plan-doc",
            "title": "Plan",
            "kind": "markdown",
            "thread_id": tid,
            "body": "Initial plan v1"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{doc1}");
    let doc_id = doc1["artifact"]["id"].as_str().unwrap().to_string();
    let (_, still_ok) = req(&app, "GET", &format!("/api/threads/{tid}"), Some(&human_tok), None, None).await;
    assert_eq!(still_ok["record"]["approval"]["approved_by"], "human");

    // Publishing rev 2 of the approved form MUST clear prior human approval immediately.
    let (st, p2) = req(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "artifact_id": form_id,
            "title": "Approve release v2",
            "kind": "form",
            "thread_id": tid,
            "payload": { "fields": [{ "type": "confirm", "id": "go", "label": "Approve v2?", "required": true }] }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{p2}");
    assert_eq!(p2["artifact"]["current_rev"], 2);

    let (_, after_form_rev) = req(&app, "GET", &format!("/api/threads/{tid}"), Some(&human_tok), None, None).await;
    assert!(
        after_form_rev["record"]["approval"]["approved_by"].is_null(),
        "publishing form rev 2 must clear prior human approval: {after_form_rev}"
    );
    assert_eq!(after_form_rev["record"]["approval"]["pending"], false);
    assert_eq!(after_form_rev["record"]["state"]["phase"], "waiting_agent");
    assert_eq!(
        state.store.lock().unwrap().approval_scope(&tid).unwrap(),
        None,
        "approval_scope must be cleared with prior approval"
    );

    // 2. Re-approve via direct human approve on a settled thread, then publish rev 2 of markdown doc.
    for action in ["claim", "ask_human"] {
        let (st, _) = req(
            &app,
            "POST",
            &format!("/api/threads/{tid}/command"),
            Some(&agent_tok),
            None,
            Some(json!({ "action": action })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }
    let (st, _) = req(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&human_tok),
        None,
        Some(json!({ "action": "approve" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, settled_approved) = req(&app, "GET", &format!("/api/threads/{tid}"), Some(&human_tok), None, None).await;
    assert_eq!(settled_approved["record"]["state"]["phase"], "settled");
    assert_eq!(settled_approved["record"]["approval"]["approved_by"], "human");

    let (st, doc2) = req(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "artifact_id": doc_id,
            "title": "Plan v2",
            "kind": "markdown",
            "body": "Changed plan v2"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{doc2}");
    let (_, after_doc_rev) = req(&app, "GET", &format!("/api/threads/{tid}"), Some(&human_tok), None, None).await;
    assert!(
        after_doc_rev["record"]["approval"]["approved_by"].is_null(),
        "publishing linked markdown rev 2 must clear prior human approval: {after_doc_rev}"
    );
    assert_eq!(after_doc_rev["record"]["state"]["phase"], "settled");

    // 3. Re-approve, trash the thread, publish rev 3 of the form while trashed, then restore:
    //    restoring the thread must NOT resurrect stale approval.
    let (st, _) = req(
        &app,
        "POST",
        &format!("/api/threads/{tid}/command"),
        Some(&human_tok),
        None,
        Some(json!({ "action": "handoff", "next_target": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    for action in ["claim", "ask_human"] {
        let (st, _) = req(
            &app,
            "POST",
            &format!("/api/threads/{tid}/command"),
            Some(&agent_tok),
            None,
            Some(json!({ "action": action })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }
    let srv_before_trash = p2["artifact"]["server_rev"].as_u64().unwrap();
    let (st, ans2) = req(
        &app,
        "POST",
        &format!("/api/artifacts/{form_id}/answers"),
        Some(&human_tok),
        None,
        Some(json!({ "server_rev": srv_before_trash, "artifact_rev": 2, "answers": { "go": true } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{ans2}");
    assert_eq!(ans2["gate_decision"], "approved");

    let (st, _) = req(&app, "POST", &format!("/api/threads/{tid}/trash"), Some(&human_tok), None, Some(json!({}))).await;
    assert_eq!(st, StatusCode::OK);

    let (st, p3) = req(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "artifact_id": form_id,
            "title": "Approve release v3",
            "kind": "form",
            "payload": { "fields": [{ "type": "confirm", "id": "go", "label": "Approve v3?", "required": true }] }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{p3}");

    let (st, _) = req(&app, "POST", &format!("/api/threads/{tid}/restore"), Some(&human_tok), None, Some(json!({}))).await;
    assert_eq!(st, StatusCode::OK);
    let (_, after_restore) = req(&app, "GET", &format!("/api/threads/{tid}"), Some(&human_tok), None, None).await;
    assert!(
        after_restore["record"]["approval"]["approved_by"].is_null(),
        "revising an artifact while parent thread is trashed must clear prior approval: {after_restore}"
    );
}

#[tokio::test]
async fn default_handoffs_do_not_cap_wakes_or_hops() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, tok_a) = store.issue_scoped_token("agent", "agent-a", "a", 1).unwrap();
    let (_, tok_b) = store.issue_scoped_token("agent", "agent-b", "b", 2).unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    let (st, created) = req(
        &app,
        "POST",
        "/api/threads",
        Some(&tok_a),
        None,
        Some(json!({
            "slug": "uncapped-handoffs",
            "title": "Uncapped handoffs",
            "subscribers": [["agent-a", "wake"], ["agent-b", "wake"]]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{created}");
    let tid = created["id"].as_str().unwrap().to_string();

    for round in 0..70u32 {
        let (cur_tok, next_agent) = if round % 2 == 0 {
            (&tok_a, "agent-b")
        } else {
            (&tok_b, "agent-a")
        };
        let (st, _) = req(
            &app,
            "POST",
            &format!("/api/threads/{tid}/command"),
            Some(cur_tok),
            None,
            Some(json!({ "action": "claim" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let (st, out) = req(
            &app,
            "POST",
            &format!("/api/threads/{tid}/command"),
            Some(cur_tok),
            None,
            Some(json!({ "action": "handoff", "next_target": { "agent": next_agent } })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "round {round}: {out}");
        assert_eq!(
            out["deliveries"],
            json!([{ "agent": next_agent, "kind": "wake" }]),
            "round {round} must emit Wake with default uncapped config"
        );
    }
}
