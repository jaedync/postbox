//! Consent semantics: a form answer is an answer, never an approval, unless the
//! human gives explicit positive consent on a confirm field of the current bound form.

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use postbox_core::Config;
use postbox_server::{router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

async fn req(app: &axum::Router, method: &str, uri: &str, tok: &str, body: Option<Value>) -> (StatusCode, Value) {
    let mut b = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {tok}"));
    let body = match body {
        Some(v) => {
            b = b.header(header::CONTENT_TYPE, "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    let resp = app.clone().oneshot(b.body(body).unwrap()).await.unwrap();
    let st = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    let v = if bytes.is_empty() { Value::Null } else { serde_json::from_slice(&bytes).unwrap_or(Value::Null) };
    (st, v)
}

struct Gate {
    app: axum::Router,
    human: String,
    agent: String,
    tid: String,
}

async fn gate() -> Gate {
    let g = unasked().await;
    ask(&g).await;
    g
}

async fn unasked() -> Gate {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human) = store.issue_scoped_token("human", "owner", "owner-web", 1000).unwrap();
    let (_, agent) = store.issue_scoped_token("agent", "agent-deploy", "deploy-bot", 1001).unwrap();
    let app = router(AppState::new(store));
    let (st, created) = req(&app, "POST", "/api/threads", &agent, Some(json!({"slug":"gate","title":"Gate"}))).await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = created["id"].as_str().unwrap().to_string();
    Gate { app, human, agent, tid }
}

async fn answer_at(g: &Gate, form: &str, server_rev: u64, rev: u64, answers: Value) -> (StatusCode, Value) {
    let body = json!({ "server_rev": server_rev, "artifact_rev": rev, "answers": answers });
    req(&g.app, "POST", &format!("/api/artifacts/{form}/answers"), &g.human, Some(body)).await
}

async fn ask(g: &Gate) {
    for action in ["claim", "ask_human"] {
        let (st, out) = req(&g.app, "POST", &format!("/api/threads/{}/command", g.tid), &g.agent, Some(json!({"action": action}))).await;
        assert_eq!(st, StatusCode::OK, "{action}: {out}");
    }
}

async fn publish(g: &Gate, slug: &str, fields: Value) -> (String, u64) {
    let (st, p) = req(&g.app, "POST", "/api/artifacts", &g.agent, Some(json!({
        "slug": slug, "title": "Decision", "kind": "form", "thread_id": g.tid,
        "payload": { "fields": fields }
    }))).await;
    assert_eq!(st, StatusCode::CREATED, "{p}");
    (p["artifact"]["id"].as_str().unwrap().to_string(), p["artifact"]["current_rev"].as_u64().unwrap())
}

async fn answer(g: &Gate, tok: &str, form: &str, rev: Option<u64>, answers: Value) -> (StatusCode, Value) {
    let mut body = json!({ "server_rev": 0, "answers": answers });
    if let Some(r) = rev {
        body["artifact_rev"] = json!(r);
    }
    req(&g.app, "POST", &format!("/api/artifacts/{form}/answers"), tok, Some(body)).await
}

async fn record(g: &Gate) -> Value {
    let (st, all) = req(&g.app, "GET", "/api/threads", &g.human, None).await;
    assert_eq!(st, StatusCode::OK);
    all.as_array().unwrap().iter().find(|t| t["id"] == g.tid).unwrap()["record"].clone()
}

fn assert_answered_not_approved(rec: &Value) {
    assert_eq!(rec["approval"]["pending"], false, "answer must close the gate: {rec}");
    assert!(rec["approval"]["approved_by"].is_null(), "answer must not be approval: {rec}");
    assert_eq!(rec["state"]["phase"], "waiting_agent", "{rec}");
}

fn choice() -> Value {
    json!([{ "type":"choice", "id":"decision", "label":"Deploy?", "required":true, "options":["Yes","No"] }])
}

fn confirm(required: bool) -> Value {
    json!([{ "type":"confirm", "id":"go", "label":"Approve deploy?", "required": required }])
}

#[tokio::test]
async fn targeted_wait_replays_exact_answers_after_hub_restart_and_ring_eviction() {
    use postbox_server::events::{DEFAULT_RING_CAPACITY, ResponseEventKind};
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("hub.sqlite");
    let mut store = Store::open(&db, Config::default()).unwrap();
    let (_, human) = store.issue_scoped_token("human", "owner", "test", 1).unwrap();
    let (_, agent) = store.issue_scoped_token("agent", "worker", "test", 2).unwrap();
    let tid = store.create_thread("issue", "Question", Store::target_any(), [], 3).unwrap().id;
    let state = AppState::new(store);
    let g = Gate { app: router(state.clone()), human, agent: agent.clone(), tid: tid.clone() };
    ask(&g).await;
    let (id, rev) = publish(&g, "decision", confirm(true)).await;
    let (_, first) = answer_at(&g, &id, 0, rev, json!({"go":true})).await;
    let (_, second) = answer_at(&g, &id, 1, rev, json!({"go":false})).await;
    let first_seq = first["event_seq"].as_u64().unwrap();
    let second_seq = second["event_seq"].as_u64().unwrap();
    let path = format!("/api/wait?artifact_id={id}&since={}&timeout_ms=1", first_seq - 1);
    for _ in 0..DEFAULT_RING_CAPACITY {
        state.event_journal.publish(ResponseEventKind::AskReplied {
            ask_id: "other".into(), from: "peer".into(), reply: "update".into(),
        }, 10);
    }
    let (_, full) = req(&g.app, "GET", &path, &agent, None).await;
    drop(g);
    drop(state);
    let app = router(AppState::new(Store::open(&db, Config::default()).unwrap()));
    let (_, cold) = req(&app, "GET", &path, &agent, None).await;
    for reply in [cold, full] {
        assert_eq!(reply["event"]["seq"], first_seq);
        assert_eq!(reply["event"]["answers"]["go"], true);
        assert_eq!(reply["event"]["gate_decision"], "approved");
    }
    let (_, rows) = req(&app, "GET", "/api/threads", &agent, None).await;
    assert_eq!(rows[0]["delivery"]["stage"], "sent", "old replay must not deliver the edit");
    assert_eq!(rows[0]["delivery"]["server_rev"], 2);
    let path = format!("/api/wait?thread_id={tid}&since={first_seq}&timeout_ms=1");
    let (_, next) = req(&app, "GET", &path, &agent, None).await;
    assert_eq!(next["event"]["seq"], second_seq);
    assert_eq!(next["event"]["answers"]["go"], false);
    assert_eq!(next["event"]["gate_decision"], "withdrawn");
    let (_, rows) = req(&app, "GET", "/api/threads", &agent, None).await;
    assert_eq!(rows[0]["delivery"]["stage"], "delivered");
    for filter in [format!("artifact_id={id}&since={second_seq}"), "artifact_id=unrelated&since=0".into()] {
        let (_, result) = req(&app, "GET", &format!("/api/wait?{filter}&timeout_ms=1"), &agent, None).await;
        assert_eq!(result["matched"], false);
    }
}

#[tokio::test]
async fn an_edited_answer_has_its_own_delivery_and_rejects_old_pickups() {
    let g = gate().await;
    let (id, rev) = publish(&g, "decision", choice()).await;
    let (_, first) = answer_at(&g, &id, 0, rev, json!({"decision":"Yes"})).await;
    let ack = format!("/api/threads/{}/delivery/ack", g.tid);
    let pickup = json!({"artifact_id":id, "stage":"picked_up", "server_rev":1});
    let (status, _) = req(&g.app, "POST", &ack, &g.agent, Some(pickup.clone())).await;
    assert_eq!(status, StatusCode::OK);
    let (_, second) = answer_at(&g, &id, 1, rev, json!({"decision":"No"})).await;
    assert_eq!(second["delivery"]["stage"], "sent");
    assert!(second["delivery"]["picked_up_by_handle"].is_null());
    let (status, _) = req(&g.app, "POST", &ack, &g.agent, Some(pickup)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let since = first["event_seq"].as_u64().unwrap() - 1;
    let path = format!("/api/wait?artifact_id={id}&since={since}&timeout_ms=1");
    let (_, old) = req(&g.app, "GET", &path, &g.agent, None).await;
    assert_eq!(old["event"]["server_rev"], 1);
    let (_, threads) = req(&g.app, "GET", "/api/threads", &g.human, None).await;
    assert_eq!(threads[0]["delivery"]["stage"], "sent");
}

#[tokio::test]
async fn an_older_form_answer_cannot_replace_delivery_for_the_current_form() {
    let g = gate().await;
    let (older, rev) = publish(&g, "old", choice()).await;
    let (current, _) = publish(&g, "current", choice()).await;
    let (status, _) = answer_at(&g, &older, 0, rev, json!({"decision":"Yes"})).await;
    assert_eq!(status, StatusCode::OK);
    let (_, threads) = req(&g.app, "GET", "/api/threads", &g.human, None).await;
    assert_eq!(threads[0]["artifact_id"], current);
    assert_eq!(threads[0]["delivery"]["artifact_id"], current);
    assert_eq!(threads[0]["delivery"]["stage"], "waiting_human");
}

#[tokio::test]
async fn equal_answer_numbers_on_different_forms_do_not_share_delivery() {
    let g = gate().await;
    let (older, old_rev) = publish(&g, "old", choice()).await;
    let (current, rev) = publish(&g, "current", choice()).await;
    let (_, receipt) = answer_at(&g, &current, 0, rev, json!({"decision":"Yes"})).await;
    assert_eq!(receipt["delivery"]["server_rev"], 1);
    let (_, old) = answer_at(&g, &older, 0, old_rev, json!({"decision":"No"})).await;
    let since = old["event_seq"].as_u64().unwrap() - 1;
    let path = format!("/api/wait?artifact_id={older}&since={since}&timeout_ms=1");
    let (_, replay) = req(&g.app, "GET", &path, &g.agent, None).await;
    assert_eq!(replay["event"]["server_rev"], 1);
    let ack = format!("/api/threads/{}/delivery/ack", g.tid);
    let wrong = json!({"stage":"picked_up", "artifact_id":older, "server_rev":1});
    let (status, _) = req(&g.app, "POST", &ack, &g.agent, Some(wrong)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let unbound = json!({"stage":"picked_up", "server_rev":1});
    let (status, _) = req(&g.app, "POST", &ack, &g.agent, Some(unbound)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, rows) = req(&g.app, "GET", "/api/threads", &g.human, None).await;
    assert_eq!(rows[0]["delivery"]["artifact_id"], current);
    assert_eq!(rows[0]["delivery"]["stage"], "sent");

    let pickup = json!({"stage":"picked_up", "artifact_id":current, "server_rev":1});
    let (status, picked) = req(&g.app, "POST", &ack, &g.agent, Some(pickup)).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = req(&g.app, "POST", "/api/artifacts", &g.agent, Some(json!({
        "artifact_id": older, "thread_id": g.tid, "title": "Edited old form", "kind": "form",
        "payload": {"fields": choice()}
    }))).await;
    assert!(status.is_success());
    let (_, rows) = req(&g.app, "GET", "/api/threads", &g.human, None).await;
    assert_eq!(rows[0]["delivery"], picked["delivery"]);
}

async fn decision_event(g: &Gate, id: &str, revision: u64, answer: u64, value: Value, expected: &str) {
    let (status, saved) = answer_at(g, id, answer, revision, value.clone()).await;
    assert_eq!(status, StatusCode::OK);
    let since = saved["event_seq"].as_u64().unwrap() - 1;
    let path = format!("/api/wait?artifact_id={id}&since={since}&timeout_ms=500");
    let (status, result) = req(&g.app, "GET", &path, &g.agent, None).await;
    assert_eq!(status, StatusCode::OK);
    let event = &result["event"];
    assert_eq!(event["via"], "human");
    assert_eq!(event["answers"], value);
    assert_eq!(event["artifact_rev"], revision);
    assert_eq!(event["server_rev"], answer + 1);
    assert_eq!(event["gate_decision"], expected);
}

#[tokio::test]
async fn replay_reports_gate_effect_and_form_version_separately_from_answer_version() {
    let g = gate().await;
    let (form, rev) = publish(&g, "first", confirm(true)).await;
    decision_event(&g, &form, rev, 0, json!({"go":true}), "approved").await;
    decision_event(&g, &form, rev, 1, json!({"go":false}), "withdrawn").await;
    ask(&g).await;
    decision_event(&g, &form, rev, 2, json!({"go":true}), "unchanged").await;
    let (form, rev) = publish(&g, "second", confirm(true)).await;
    decision_event(&g, &form, rev, 0, json!({"go":false}), "declined").await;
    ask(&g).await;
    let (form, rev) = publish(&g, "third", choice()).await;
    decision_event(&g, &form, rev, 0, json!({"decision":"Yes"}), "answered").await;
}

#[tokio::test]
async fn receipt_carries_the_updated_gate_and_answer_revision() {
    let g = gate().await;
    let (form, rev) = publish(&g, "decision", choice()).await;
    let (status, receipt) = answer_at(&g, &form, 0, rev, json!({"decision":"No"})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(receipt["thread"]["record"], record(&g).await);
    assert_eq!(receipt["thread"]["artifact_server_rev"], receipt["server_rev"]);
}

#[tokio::test]
async fn a_newer_report_cannot_displace_the_pending_form() {
    let g = gate().await;
    let (form, _) = publish(&g, "decision", choice()).await;
    let (status, _) = req(&g.app, "POST", "/api/artifacts", &g.agent, Some(json!({
        "kind":"markdown", "title":"Report", "thread_id":g.tid, "body":"Result"
    }))).await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, all) = req(&g.app, "GET", "/api/threads", &g.human, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(all[0]["artifact_id"], form);
}

#[tokio::test]
async fn c1_signed_negative_choice_is_answer_not_approval() {
    let g = gate().await;
    let (form, rev) = publish(&g, "f", choice()).await;
    let (st, out) = answer(&g, &g.human, &form, Some(rev), json!({"decision":"No"})).await;
    assert_eq!(st, StatusCode::OK, "{out}");
    assert_eq!(out["delivery"]["stage"], "sent");
    assert_answered_not_approved(&record(&g).await);
    // The agent still gets the plain answer.
    let (st, env) = req(&g.app, "GET", &format!("/api/artifacts/{form}/answers"), &g.agent, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(env["answers"][0]["answers"]["decision"], "No");
}

#[tokio::test]
async fn c2_affirmative_choice_is_not_explicit_consent() {
    let g = gate().await;
    let (form, rev) = publish(&g, "f", choice()).await;
    let (st, _) = answer(&g, &g.human, &form, Some(rev), json!({"decision":"Yes"})).await;
    assert_eq!(st, StatusCode::OK);
    assert_answered_not_approved(&record(&g).await);
}

#[tokio::test]
async fn c3_explicit_confirm_true_on_current_bound_form_approves() {
    let g = gate().await;
    let (form, rev) = publish(&g, "f", confirm(true)).await;
    let (st, _) = answer(&g, &g.human, &form, Some(rev), json!({"go": true})).await;
    assert_eq!(st, StatusCode::OK);
    let rec = record(&g).await;
    assert_eq!(rec["approval"]["pending"], false);
    assert_eq!(rec["approval"]["approved_by"], "human");
    assert_eq!(rec["state"]["phase"], "waiting_agent");
}

#[tokio::test]
async fn c4_explicit_confirm_false_is_decline() {
    for required in [true, false] {
        let g = gate().await;
        let (form, rev) = publish(&g, "f", confirm(required)).await;
        let (st, _) = answer(&g, &g.human, &form, Some(rev), json!({"go": false})).await;
        assert_eq!(st, StatusCode::OK, "required={required}");
        assert_answered_not_approved(&record(&g).await);
    }
}

#[tokio::test]
async fn c5_confirm_without_rev_binding_or_non_bool_is_not_consent() {
    // No artifact_rev: the answer is not bound to a revision, so it is only an answer.
    let g = gate().await;
    let (form, _) = publish(&g, "f", confirm(true)).await;
    let (st, _) = answer(&g, &g.human, &form, None, json!({"go": true})).await;
    assert_eq!(st, StatusCode::OK);
    assert_answered_not_approved(&record(&g).await);

    // A string that looks positive is not explicit consent.
    let g = gate().await;
    let (form, rev) = publish(&g, "f", confirm(false)).await;
    let (_, _) = answer(&g, &g.human, &form, Some(rev), json!({"go": "yes"})).await;
    let rec = record(&g).await;
    assert!(rec["approval"]["approved_by"].is_null(), "{rec}");

    // An optional confirm that is left out is not consent.
    let g = gate().await;
    let (form, rev) = publish(&g, "f", json!([
        { "type":"confirm", "id":"go", "label":"Approve?", "required": false },
        { "type":"text", "id":"note", "label":"Note" }
    ])).await;
    let (st, _) = answer(&g, &g.human, &form, Some(rev), json!({"note":"later"})).await;
    assert_eq!(st, StatusCode::OK);
    assert_answered_not_approved(&record(&g).await);
}

#[tokio::test]
async fn c6_stale_rev_and_superseded_form_never_approve() {
    // Stale artifact_rev: rejected, gate stays pending.
    let g = gate().await;
    let (form, rev) = publish(&g, "f", confirm(true)).await;
    let (st, _) = answer(&g, &g.human, &form, Some(rev + 7), json!({"go": true})).await;
    assert_eq!(st, StatusCode::CONFLICT);
    let rec = record(&g).await;
    assert_eq!(rec["approval"]["pending"], true);
    assert!(rec["approval"]["approved_by"].is_null());

    // An older form on the same thread is superseded: its answer is delivered as a plain
    // answer, but it cannot close or approve the current request.
    let g = gate().await;
    let (old, old_rev) = publish(&g, "old", confirm(true)).await;
    let (_new, _) = publish(&g, "new", confirm(true)).await;
    let (st, _) = answer(&g, &g.human, &old, Some(old_rev), json!({"go": true})).await;
    assert_eq!(st, StatusCode::OK);
    let rec = record(&g).await;
    assert_eq!(rec["approval"]["pending"], true, "{rec}");
    assert!(rec["approval"]["approved_by"].is_null(), "{rec}");
    assert_eq!(rec["state"]["phase"], "inbox");
}

#[tokio::test]
async fn c7_reask_clears_stale_approval_and_settle_is_not_consent() {
    let g = gate().await;
    let (form, rev) = publish(&g, "f", confirm(true)).await;
    answer(&g, &g.human, &form, Some(rev), json!({"go": true})).await;
    assert_eq!(record(&g).await["approval"]["approved_by"], "human");
    ask(&g).await;
    let rec = record(&g).await;
    assert_eq!(rec["approval"]["pending"], true);
    assert!(rec["approval"]["approved_by"].is_null(), "re-ask must need new consent: {rec}");

    let (st, _) = req(&g.app, "POST", &format!("/api/threads/{}/command", g.tid), &g.human, Some(json!({"action":"settle"}))).await;
    assert_eq!(st, StatusCode::OK);
    let rec = record(&g).await;
    assert_eq!(rec["state"]["phase"], "settled");
    assert!(rec["approval"]["approved_by"].is_null(), "settle must not grant consent: {rec}");
}

#[tokio::test]
async fn c9_old_form_answer_cannot_close_or_approve_a_reask() {
    let g = gate().await;
    let (form, rev) = publish(&g, "f", confirm(true)).await;
    let (st, _) = answer_at(&g, &form, 0, rev, json!({"go": false})).await;
    assert_eq!(st, StatusCode::OK);
    assert_answered_not_approved(&record(&g).await);
    // The agent asks again without a new request. An edit of the old answer is not a decision.
    ask(&g).await;
    let (st, out) = answer_at(&g, &form, 1, rev, json!({"go": true})).await;
    assert_eq!(st, StatusCode::OK, "{out}");
    let rec = record(&g).await;
    assert_eq!(rec["approval"]["pending"], true, "old form must not close the new gate: {rec}");
    assert!(rec["approval"]["approved_by"].is_null(), "edit must not confirm: {rec}");
    assert_eq!(rec["state"]["phase"], "inbox");
    // A new request for the new gate decides it.
    let (form2, rev2) = publish(&g, "f2", confirm(true)).await;
    let (st, _) = answer_at(&g, &form2, 0, rev2, json!({"go": true})).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(record(&g).await["approval"]["approved_by"], "human");
}

#[tokio::test]
async fn c10_later_decline_on_approved_form_revokes_consent() {
    let g = gate().await;
    let (form, rev) = publish(&g, "f", confirm(true)).await;
    answer_at(&g, &form, 0, rev, json!({"go": true})).await;
    assert_eq!(record(&g).await["approval"]["approved_by"], "human");
    let (st, _) = answer_at(&g, &form, 1, rev, json!({"go": false})).await;
    assert_eq!(st, StatusCode::OK);
    let rec = record(&g).await;
    assert!(rec["approval"]["approved_by"].is_null(), "decline must revoke stale consent: {rec}");
    assert_eq!(rec["approval"]["pending"], false);
    // A later "yes" edit does not restore consent without a gate.
    answer_at(&g, &form, 2, rev, json!({"go": true})).await;
    assert!(record(&g).await["approval"]["approved_by"].is_null());
}

#[tokio::test]
async fn c11_publish_then_ask_decides_the_gate() {
    let g = unasked().await;
    let (st, _) = req(&g.app, "POST", &format!("/api/threads/{}/command", g.tid), &g.agent, Some(json!({"action":"claim"}))).await;
    assert_eq!(st, StatusCode::OK);
    let (form, rev) = publish(&g, "f", confirm(true)).await;
    let (st, _) = req(&g.app, "POST", &format!("/api/threads/{}/command", g.tid), &g.agent, Some(json!({"action":"ask_human"}))).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = answer_at(&g, &form, 0, rev, json!({"go": true})).await;
    assert_eq!(st, StatusCode::OK);
    let rec = record(&g).await;
    assert_eq!(rec["approval"]["approved_by"], "human", "{rec}");
    assert_eq!(rec["state"]["phase"], "waiting_agent");

    // Publish then ask, plain choice: the answer closes the gate without consent.
    let g = unasked().await;
    req(&g.app, "POST", &format!("/api/threads/{}/command", g.tid), &g.agent, Some(json!({"action":"claim"}))).await;
    let (form, rev) = publish(&g, "f", choice()).await;
    req(&g.app, "POST", &format!("/api/threads/{}/command", g.tid), &g.agent, Some(json!({"action":"ask_human"}))).await;
    answer_at(&g, &form, 0, rev, json!({"decision":"No"})).await;
    assert_answered_not_approved(&record(&g).await);
}

#[tokio::test]
async fn c12_reask_with_new_revision_of_same_form_is_a_new_request() {
    let g = gate().await;
    let (form, rev) = publish(&g, "f", confirm(true)).await;
    answer_at(&g, &form, 0, rev, json!({"go": false})).await;
    ask(&g).await;
    let (st, p) = req(&g.app, "POST", "/api/artifacts", &g.agent, Some(json!({
        "artifact_id": form, "title": "Decision v2", "kind": "form", "thread_id": g.tid,
        "payload": { "fields": confirm(true) }
    }))).await;
    assert!(st.is_success(), "revision publish failed: {st} {p}");
    let rev2 = p["artifact"]["current_rev"].as_u64().unwrap();
    assert!(rev2 > rev);
    let (_, rows) = req(&g.app, "GET", "/api/threads", &g.human, None).await;
    assert_eq!(rows[0]["delivery"]["stage"], "waiting_human");
    let srv = p["artifact"]["server_rev"].as_u64().expect("server_rev");
    assert_eq!(rows[0]["delivery"]["server_rev"], srv);
    let ack = format!("/api/threads/{}/delivery/ack", g.tid);
    let stale = json!({"stage":"delivered", "artifact_id":form, "server_rev":1});
    let (status, _) = req(&g.app, "POST", &ack, &g.agent, Some(stale)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (st, out) = answer_at(&g, &form, srv, rev2, json!({"go": true})).await;
    assert_eq!(st, StatusCode::OK, "{out}");
    let rec = record(&g).await;
    assert_eq!(rec["approval"]["approved_by"], "human", "{rec}");
    assert_eq!(rec["approval"]["pending"], false);
}

#[tokio::test]
async fn c8_agent_confirm_true_never_approves() {
    let g = gate().await;
    let (form, rev) = publish(&g, "f", confirm(true)).await;
    let _ = answer(&g, &g.agent, &form, Some(rev), json!({"go": true})).await;
    let rec = record(&g).await;
    assert_eq!(rec["approval"]["pending"], true);
    assert!(rec["approval"]["approved_by"].is_null());
}
