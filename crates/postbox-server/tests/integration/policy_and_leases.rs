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

async fn req_with_headers(
    app: &axum::Router,
    method: &str,
    uri: &str,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut b = Request::builder().method(method).uri(uri);
    for (k, v) in extra_headers {
        b = b.header(*k, *v);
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
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into()))
    };
    (st, v)
}

#[tokio::test]
async fn r1_h2_transfer_tears_down_prior_owner_live_record_history_and_asks() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store.issue_scoped_token("human", "owner", "owner-web", 1).unwrap();
    let (_, agent1_tok) = store.issue_scoped_token("agent", "agent-1", "a1", 2).unwrap();
    let (_, agent2_tok) = store.issue_scoped_token("agent", "agent-2", "a2", 3).unwrap();
    let (_, asker_tok) = store.issue_scoped_token("agent", "agent-3", "a3", 4).unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Register dev@host-a under agent-1 and asker@host-a under agent-3.
    let (st, reg1) = req(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent1_tok),
        None,
        Some(json!({
            "peer": "dev@host-a",
            "cwd": "/tmp/agent-1",
            "model": "model-1",
            "harness": "harness-1",
            "forum_listening": true,
            "forum_receipts": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{reg1}");
    let (st, _) = req(
        &app,
        "POST",
        "/api/peers/register",
        Some(&asker_tok),
        None,
        Some(json!({ "peer": "asker@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Queue a message and open a pending non-blocking ask targeting dev@host-a.
    let (st, _) = req(
        &app,
        "POST",
        "/api/peers/send",
        Some(&human_tok),
        None,
        Some(json!({ "from": "owner@host-a", "to": "dev@host-a", "text": "private to agent-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let before_seq = state.event_journal.head_seq();
    let (st, ask_out) = req(
        &app,
        "POST",
        "/api/peers/ask",
        Some(&asker_tok),
        None,
        Some(json!({
            "from": "asker@host-a",
            "to": "dev@host-a",
            "text": "need status",
            "correlation_id": "xfer-ask-1",
            "timeout_ms": 60000,
            "wait": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::ACCEPTED, "{ask_out}");

    // Transfer dev@host-a from agent-1 -> agent-2 (owner_changed == true).
    let (st, xfer) = req(
        &app,
        "POST",
        "/api/peers/transfer",
        Some(&human_tok),
        None,
        Some(json!({ "peer": "dev@host-a", "principal_id": "agent-2" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{xfer}");
    assert_eq!(xfer["transferred"], true);
    assert_eq!(xfer["previous_owner"], "agent-1");
    assert_eq!(xfer["owner_principal_id"], "agent-2");
    assert_eq!(
        xfer["failed_asks"], 1,
        "transfer must fail pending asks targeting the transferred peer"
    );

    // Prior owner's live FederatedPeerRecord must be torn down from inner.peers.
    let (st, peers_list) = req(&app, "GET", "/api/peers", Some(&human_tok), None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !peers_list
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["address"] == "dev@host-a"),
        "transfer with owner_changed must remove prior owner's live peer record: {peers_list}"
    );

    // Session history must record Observation::Disconnect.
    let (st, hist) = req(
        &app,
        "GET",
        "/api/peers/history?peer=dev@host-a",
        Some(&human_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{hist}");
    assert_eq!(
        hist["events"][0]["kind"], "disconnected",
        "transfer teardown must record Observation::Disconnect: {hist}"
    );

    // Event journal must publish ask_failed for xfer-ask-1.
    let (st, replay) = req(
        &app,
        "GET",
        &format!("/api/events/replay?since={before_seq}"),
        Some(&human_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{replay}");
    let saw_ask_failed = replay["events"]
        .as_array()
        .unwrap()
        .iter()
        .any(|ev| ev["kind"] == "ask_failed" && ev["ask_id"] == "xfer-ask-1");
    assert!(
        saw_ask_failed,
        "transfer teardown must publish ask_failed to event journal: {replay}"
    );

    // Inbox was purged.
    let (st, inbox) = req(
        &app,
        "POST",
        "/api/peers/inbox/dev@host-a",
        Some(&agent2_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(inbox.as_array().unwrap().len(), 0);

    // Now agent-2 registers cleanly and receives a message + pending ask.
    let (st, reg2) = req(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent2_tok),
        None,
        Some(json!({ "peer": "dev@host-a", "cwd": "/tmp/agent-2" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{reg2}");
    let (st, _) = req(
        &app,
        "POST",
        "/api/peers/send",
        Some(&human_tok),
        None,
        Some(json!({ "from": "owner@host-a", "to": "dev@host-a", "text": "hello agent-2" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Idempotent transfer to the SAME owner (owner_changed == false) must keep live record & inbox.
    let (st, same_xfer) = req(
        &app,
        "POST",
        "/api/peers/transfer",
        Some(&human_tok),
        None,
        Some(json!({ "peer": "dev@host-a", "principal_id": "agent-2" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{same_xfer}");
    assert_eq!(same_xfer["failed_asks"], 0);
    let (st, peers_after_same) = req(&app, "GET", "/api/peers", Some(&human_tok), None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        peers_after_same
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["address"] == "dev@host-a"),
        "idempotent transfer to same owner must keep live peer online: {peers_after_same}"
    );
    let (st, inbox_same) = req(
        &app,
        "POST",
        "/api/peers/inbox/dev@host-a",
        Some(&agent2_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        inbox_same.as_array().unwrap().len(),
        1,
        "idempotent transfer to same owner must preserve inbox"
    );
}

#[tokio::test]
async fn r1_m1_release_404_unowned_does_not_purge_queued_inbox() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store.issue_scoped_token("human", "owner", "owner-web", 1).unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Queue a message to an unregistered, unowned peer address.
    let (st, sent) = req(
        &app,
        "POST",
        "/api/peers/send",
        Some(&human_tok),
        None,
        Some(json!({
            "from": "owner@host-a",
            "to": "unowned-q@host-a",
            "text": "keep me"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sent}");

    // Releasing an unowned peer returns 404 and MUST NOT drop its queued inbox.
    let (st, rel) = req(
        &app,
        "POST",
        "/api/peers/release",
        Some(&human_tok),
        None,
        Some(json!({ "peer": "unowned-q@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND, "{rel}");

    let (st, inbox) = req(
        &app,
        "POST",
        "/api/peers/inbox/unowned-q@host-a",
        Some(&human_tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{inbox}");
    let msgs = inbox.as_array().unwrap();
    assert_eq!(
        msgs.len(),
        1,
        "404 release on unowned peer must never purge queued inbox messages: {inbox}"
    );
    assert_eq!(msgs[0]["text"], "keep me");
}

#[tokio::test]
async fn r1_m2_remote_http_409_and_cookie_csrf_on_release_and_transfer() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store.issue_scoped_token("human", "owner", "owner-web", 1).unwrap();
    let (_, agent1_tok) = store.issue_scoped_token("agent", "agent-1", "a1", 2).unwrap();
    let state = AppState::new(store);
    state.federation.set_allow_local_federation(true);
    let app = router(Arc::clone(&state));

    // 1. Register a RemoteHttp route; release and transfer must both return 409 Conflict.
    let (st, reg_remote) = req(
        &app,
        "POST",
        "/api/peers/register",
        Some(&human_tok),
        None,
        Some(json!({
            "peer": "remote-box@host-r",
            "endpoint": "http://127.0.0.1:19992"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{reg_remote}");

    let (st, rel_remote) = req(
        &app,
        "POST",
        "/api/peers/release",
        Some(&human_tok),
        None,
        Some(json!({ "peer": "remote-box@host-r" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "{rel_remote}");

    let (st, xfer_remote) = req(
        &app,
        "POST",
        "/api/peers/transfer",
        Some(&human_tok),
        None,
        Some(json!({ "peer": "remote-box@host-r", "principal_id": "agent-2" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "{xfer_remote}");

    // Remote route stays intact in SQLite and in memory.
    assert!(
        state
            .store
            .lock()
            .unwrap()
            .get_remote_route("remote-box@host-r")
            .unwrap()
            .is_some()
    );
    let (st, peers_after) = req(&app, "GET", "/api/peers", Some(&human_tok), None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        peers_after
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["address"] == "remote-box@host-r")
    );

    // 2. Cookie CSRF enforcement on POST /api/peers/transfer and POST /api/peers/release.
    let (st, _) = req(
        &app,
        "POST",
        "/api/peers/register",
        Some(&agent1_tok),
        None,
        Some(json!({ "peer": "csrf-peer@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let cookie = format!("postbox_session={human_tok}");
    for (path, body) in [
        (
            "/api/peers/transfer",
            json!({ "peer": "csrf-peer@host-a", "principal_id": "agent-2" }),
        ),
        (
            "/api/peers/release",
            json!({ "peer": "csrf-peer@host-a" }),
        ),
    ] {
        // Cross-origin rejected with 403.
        let (st, resp) = req_with_headers(
            &app,
            "POST",
            path,
            &[
                ("cookie", &cookie),
                ("host", "127.0.0.1:7740"),
                ("origin", "https://evil.example"),
            ],
            Some(body.clone()),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{path} cross-origin: {resp}");

        // Missing same-origin proof rejected with 403.
        let (st, resp) = req_with_headers(
            &app,
            "POST",
            path,
            &[("cookie", &cookie), ("host", "127.0.0.1:7740")],
            Some(body),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{path} no CSRF headers: {resp}");
    }

    // Same-origin cookie request succeeds for transfer and then release.
    let (st, xfer_ok) = req_with_headers(
        &app,
        "POST",
        "/api/peers/transfer",
        &[
            ("cookie", &cookie),
            ("host", "127.0.0.1:7740"),
            ("origin", "http://127.0.0.1:7740"),
            ("sec-fetch-site", "same-origin"),
        ],
        Some(json!({ "peer": "csrf-peer@host-a", "principal_id": "agent-2" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "same-origin cookie transfer: {xfer_ok}");

    let (st, rel_ok) = req_with_headers(
        &app,
        "POST",
        "/api/peers/release",
        &[
            ("cookie", &cookie),
            ("host", "127.0.0.1:7740"),
            ("origin", "http://127.0.0.1:7740"),
            ("sec-fetch-site", "same-origin"),
        ],
        Some(json!({ "peer": "csrf-peer@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "same-origin cookie release: {rel_ok}");
}

#[tokio::test]
async fn r1_m2_revision_clearing_preserves_answer_floor_and_clears_on_diff_and_gallery() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("postbox.db");
    let mut store = Store::open(&db_path, Config::default()).unwrap();
    let (_, human_tok) = store.issue_scoped_token("human", "owner", "owner-web", 1).unwrap();
    let (_, agent_tok) = store.issue_scoped_token("agent", "agent-a", "worker-a", 2).unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    let read_scope = |tid: &str| -> (i64, Option<String>, Option<i64>) {
        let conn = postbox_store::rusqlite::Connection::open(&db_path).unwrap();
        conn.query_row(
            "SELECT answer_floor, approved_artifact_id, approved_artifact_rev FROM approval_scopes WHERE thread_id = ?1",
            postbox_store::rusqlite::params![tid],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap()
    };

    // Create a prior answer row on a dummy form so answer_floor is strictly > 0 when our gate opens.
    let (st, seed_form) = req(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "slug": "seed-form",
            "title": "Seed",
            "kind": "form",
            "payload": { "fields": [{ "type": "confirm", "id": "ok", "label": "Ok?", "required": true }] }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{seed_form}");
    let seed_id = seed_form["artifact"]["id"].as_str().unwrap();
    let (st, _) = req(
        &app,
        "POST",
        &format!("/api/artifacts/{seed_id}/answers"),
        Some(&human_tok),
        None,
        Some(json!({ "server_rev": 0, "artifact_rev": 1, "answers": { "ok": true } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Create thread, open gate, publish form rev 1, and approve.
    let (st, created) = req(
        &app,
        "POST",
        "/api/threads",
        Some(&agent_tok),
        None,
        Some(json!({ "slug": "floor-check", "title": "Floor check" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = created["id"].as_str().unwrap().to_string();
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
    let (st, f1) = req(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "slug": "floor-form",
            "title": "Approve",
            "kind": "form",
            "thread_id": tid,
            "payload": { "fields": [{ "type": "confirm", "id": "go", "label": "Go?", "required": true }] }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{f1}");
    let form_id = f1["artifact"]["id"].as_str().unwrap().to_string();
    let (st, ans1) = req(
        &app,
        "POST",
        &format!("/api/artifacts/{form_id}/answers"),
        Some(&human_tok),
        None,
        Some(json!({ "server_rev": 0, "artifact_rev": 1, "answers": { "go": true } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{ans1}");
    assert_eq!(ans1["gate_decision"], "approved");

    let (floor1, app_id1, app_rev1) = read_scope(&tid);
    assert!(floor1 > 0, "expected non-zero answer_floor, got {floor1}");
    assert_eq!(app_id1.as_deref(), Some(form_id.as_str()));
    assert_eq!(app_rev1, Some(1));

    // 1. Linked diff rev 1 keeps approval; diff rev 2 clears approval while preserving answer_floor.
    let (st, d1) = req(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "slug": "patch-diff",
            "title": "Patch v1",
            "kind": "diff",
            "thread_id": tid,
            "body": "--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-old\n+new\n"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{d1}");
    let diff_id = d1["artifact"]["id"].as_str().unwrap().to_string();
    let (_, th) = req(&app, "GET", &format!("/api/threads/{tid}"), Some(&human_tok), None, None).await;
    assert_eq!(th["record"]["approval"]["approved_by"], "human");

    let (st, d2) = req(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "artifact_id": diff_id,
            "title": "Patch v2",
            "kind": "diff",
            "body": "--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-old\n+newer\n"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{d2}");
    let (_, th) = req(&app, "GET", &format!("/api/threads/{tid}"), Some(&human_tok), None, None).await;
    assert!(
        th["record"]["approval"]["approved_by"].is_null(),
        "diff rev 2 must clear prior human approval: {th}"
    );
    let (floor_after_diff, app_id_diff, app_rev_diff) = read_scope(&tid);
    assert_eq!(
        floor_after_diff, floor1,
        "clearing approval on diff rev 2 must preserve answer_floor"
    );
    assert_eq!(app_id_diff, None);
    assert_eq!(app_rev_diff, None);

    // 2. Re-approve on form rev 2, then linked gallery rev 1 keeps approval and rev 2 clears it.
    let (st, f2) = req(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "artifact_id": form_id,
            "title": "Approve v2",
            "kind": "form",
            "payload": { "fields": [{ "type": "confirm", "id": "go", "label": "Go v2?", "required": true }] }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{f2}");
    let f2_srv = f2["artifact"]["server_rev"].as_u64().unwrap();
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
    let (st, ans2) = req(
        &app,
        "POST",
        &format!("/api/artifacts/{form_id}/answers"),
        Some(&human_tok),
        None,
        Some(json!({ "server_rev": f2_srv, "artifact_rev": 2, "answers": { "go": true } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{ans2}");
    assert_eq!(ans2["gate_decision"], "approved");

    let (floor2, app_id2, app_rev2) = read_scope(&tid);
    assert!(floor2 > floor1, "second gate must advance answer_floor ({floor2} > {floor1})");
    assert_eq!(app_id2.as_deref(), Some(form_id.as_str()));
    assert_eq!(app_rev2, Some(2));

    let (st, g1) = req(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "slug": "shot-gallery",
            "title": "Gallery v1",
            "kind": "gallery",
            "thread_id": tid,
            "payload": { "items": [{ "id": "s1", "title": "Shot 1", "src": "https://example.org/1.webp" }] }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{g1}");
    let gal_id = g1["artifact"]["id"].as_str().unwrap().to_string();
    let (_, th) = req(&app, "GET", &format!("/api/threads/{tid}"), Some(&human_tok), None, None).await;
    assert_eq!(th["record"]["approval"]["approved_by"], "human");

    let (st, g2) = req(
        &app,
        "POST",
        "/api/artifacts",
        Some(&agent_tok),
        None,
        Some(json!({
            "artifact_id": gal_id,
            "title": "Gallery v2",
            "kind": "gallery",
            "payload": { "items": [{ "id": "s2", "title": "Shot 2", "src": "https://example.org/2.webp" }] }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{g2}");
    let (_, th) = req(&app, "GET", &format!("/api/threads/{tid}"), Some(&human_tok), None, None).await;
    assert!(
        th["record"]["approval"]["approved_by"].is_null(),
        "gallery rev 2 must clear prior human approval: {th}"
    );
    let (floor_after_gal, app_id_gal, app_rev_gal) = read_scope(&tid);
    assert_eq!(
        floor_after_gal, floor2,
        "clearing approval on gallery rev 2 must preserve answer_floor"
    );
    assert_eq!(app_id_gal, None);
    assert_eq!(app_rev_gal, None);
}

#[tokio::test]
async fn r1_m2_heartbeat_wal_read_pool_fast_skip_does_not_lock_writer() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("postbox.db");
    let mut store = Store::open(&db_path, Config::default()).unwrap();
    let (_, tok_a) = store.issue_scoped_token("agent", "agent-a", "worker-wal", 2).unwrap();
    let state = AppState::new(store);
    assert!(
        state.read_pool.is_some(),
        "file-backed WAL store must initialize read_pool"
    );
    let app = router(Arc::clone(&state));

    // Register peer and run one steady-state heartbeat to warm token cache + session history.
    let (st, reg) = req(
        &app,
        "POST",
        "/api/peers/register",
        Some(&tok_a),
        None,
        Some(json!({ "peer": "worker-wal@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{reg}");
    let (st, warm) = req(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&tok_a),
        None,
        Some(json!({ "peer": "worker-wal@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{warm}");
    assert_eq!(warm["renewed_leases"], 0);

    // Hold the writer mutex on a separate OS thread: with zero active leases, the WAL read-pool
    // fast-skip must complete without ever locking state.store.
    let (locked_tx, locked_rx) = tokio::sync::oneshot::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let store_for_hold = Arc::clone(&state.store);
    let holder = std::thread::spawn(move || {
        let _writer_lock = store_for_hold.lock().unwrap();
        let _ = locked_tx.send(());
        let _ = release_rx.recv();
    });
    locked_rx.await.unwrap();
    let hb_skip_result = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        req(
            &app,
            "POST",
            "/api/peers/heartbeat",
            Some(&tok_a),
            None,
            Some(json!({ "peer": "worker-wal@host-a" })),
        ),
    )
    .await;
    let _ = release_tx.send(());
    holder.join().unwrap();
    let (st, hb_skip) =
        hb_skip_result.expect("WAL read-pool fast-skip heartbeat must not wait on state.store");
    assert_eq!(st, StatusCode::OK, "WAL read-pool fast-skip heartbeat failed: {hb_skip}");
    assert_eq!(hb_skip["renewed_leases"], 0);

    // Now create an active working lease and verify the WAL read pool detects it and renews.
    let now = now_secs();
    let owner_key = "agent-a::worker-wal@host-a";
    let tid = {
        let mut store = state.store.lock().unwrap();
        let tid = store
            .create_thread("wal-lease", "WAL lease", Store::target_any(), [], now - 100)
            .unwrap()
            .id;
        store
            .apply_command(
                &tid,
                &Command::AgentClaim {
                    agent: owner_key.into(),
                },
                &Principal::Agent {
                    id: owner_key.into(),
                },
                now - 60,
            )
            .unwrap();
        tid
    };
    let (st, hb_renew) = req(
        &app,
        "POST",
        "/api/peers/heartbeat",
        Some(&tok_a),
        None,
        Some(json!({ "peer": "worker-wal@host-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{hb_renew}");
    assert_eq!(hb_renew["renewed_leases"], 1);
    let renewed = state.store.lock().unwrap().get_thread(&tid).unwrap();
    match renewed.record.state {
        ThreadState::Working { lease_until, .. } => {
            assert!(
                lease_until >= now + 1800,
                "WAL-backed lease must renew to >= now+1800, got {lease_until}"
            );
        }
        other => panic!("expected Working state, got {other:?}"),
    }
}
