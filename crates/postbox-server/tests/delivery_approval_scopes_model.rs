//! Replay the at-sync ITF corpus against the Axum router and SQLite, including hidden rows.

use std::collections::BTreeSet;
use std::io::{BufRead, BufReader};
use std::sync::Arc;

use axum::body::{Body, to_bytes};
use axum::http::{Request, header};
use flate2::read::GzDecoder;
use postbox_core::{Command, Config, Principal};
use postbox_server::{AppState, router};
use postbox_store::rusqlite::{Connection, OptionalExtension, params};
use postbox_store::{Store, StoreError, backfill_answered_forms};
use serde_json::{Value, json};
use tower::ServiceExt;

const PEOPLE: [&str; 3] = ["reviewer", "alpha", "bravo"];
const RECORD: &str = include_str!("../../../formal/delivery-and-approval-scopes/fv.json");
const CORPUS: &[u8] = include_bytes!("../../../formal/delivery-and-approval-scopes/traces.itf.jsonl.gz");

fn number(v: &Value) -> i64 {
    v["#bigint"].as_str().unwrap().parse().unwrap()
}
fn index(v: &Value) -> usize {
    usize::try_from(number(v)).unwrap()
}
fn tag(v: &Value) -> &str {
    v["tag"].as_str().unwrap()
}
fn pick<'a>(st: &'a Value, key: &str) -> &'a Value {
    let p = &st["mbt::nondetPicks"][key];
    assert_eq!(tag(p), "Some", "missing pick {key}");
    &p["value"]
}
fn slot(map: &Value, id: usize) -> &Value {
    &map["#map"].as_array().unwrap().iter().find(|v| index(&v[0]) == id).unwrap()[1]
}
fn stage(v: &Value) -> &'static str {
    match tag(v) {
        "WaitingHuman" => "waiting_human",
        "Sent" => "sent",
        "Delivered" => "delivered",
        "PickedUp" => "picked_up",
        other => panic!("unknown stage {other}"),
    }
}
fn schema() -> Value {
    json!({"fields":[
        {"type":"text", "id":"note", "label":"Reason", "required":true},
        {"type":"confirm", "id":"first", "label":"Confirm the plan"},
        {"type":"confirm", "id":"last", "label":"Confirm the time"}
    ]})
}

struct Lab {
    app: axum::Router,
    state: Arc<AppState>,
    db: Connection,
    _dir: Option<tempfile::TempDir>,
    thread: String,
    ids: [String; 3],
    tokens: [String; 3],
    handles: [String; 3],
    at: String,
}

impl Lab {
    fn on_disk() -> Self {
        Self::new(Some(tempfile::tempdir().unwrap()))
    }

    fn new(dir: Option<tempfile::TempDir>) -> Self {
        // A second SQLite connection observes committed rows, even for the in-memory walks.
        let path = match &dir {
            Some(d) => d.path().join("scope.sqlite"),
            None => format!("file:scope-{}?mode=memory&cache=shared", uuid::Uuid::now_v7()).into(),
        };
        let mut store = Store::open(&path, Config::default()).unwrap();
        let tokens = std::array::from_fn(|i| {
            let scope = if i == 0 { "human" } else { "agent" };
            store.issue_scoped_token(scope, PEOPLE[i], "test", 1).unwrap().1
        });
        let handles = PEOPLE.map(|p| store.lookup_handle(p).unwrap().unwrap());
        let thread = store.create_thread("form", "Decision", Store::target_any(), [], 1).unwrap().id;
        let state = AppState::new(store);
        Self {
            app: router(state.clone()),
            state,
            db: Connection::open(path).unwrap(),
            _dir: dir,
            thread,
            ids: Default::default(),
            tokens,
            handles,
            at: "live case".into(),
        }
    }

    async fn post(&self, who: usize, path: &str, body: Value, status: u16) -> Value {
        let req = Request::post(path)
            .header(header::AUTHORIZATION, format!("Bearer {}", self.tokens[who]))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let res = self.app.clone().oneshot(req).await.unwrap();
        let got = res.status().as_u16();
        let bytes = to_bytes(res.into_body(), 1 << 20).await.unwrap();
        assert_eq!(got, status, "MISMATCH {} POST {path}: {}", self.at, String::from_utf8_lossy(&bytes));
        if status >= 400 {
            if status == 409 && path.ends_with("/delivery/ack") {
                assert_eq!(bytes.as_ref(), StoreError::StaleDelivery.to_string().as_bytes(), "MISMATCH {}", self.at);
            }
            return Value::Null;
        }
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn publish(&mut self, i: usize) {
        let mut body = json!({"slug":format!("form-{i}"), "title":"Decision", "kind":"form",
            "thread_id":self.thread, "payload":schema()});
        if !self.ids[i].is_empty() {
            body["artifact_id"] = json!(self.ids[i]);
        }
        let res = self.post(1, "/api/artifacts", body, 201).await;
        let id = res["artifact"]["id"].as_str().unwrap();
        if self.ids[i].is_empty() {
            self.ids[i] = id.to_owned();
        }
        assert_eq!(self.ids[i], id, "MISMATCH {} publication", self.at);
    }

    async fn command(&self, action: &str) {
        let path = format!("/api/threads/{}/command", self.thread);
        self.post(1, &path, json!({"action":action}), 200).await;
    }

    async fn trash(&self, i: usize, hide: bool) {
        let (kind, id) = if i == 0 { ("threads", &self.thread) } else { ("artifacts", &self.ids[i]) };
        let op = if hide { "trash" } else { "restore" };
        let res = self.post(0, &format!("/api/{kind}/{id}/{op}"), json!({}), 200).await;
        assert_eq!(res["id"], *id, "MISMATCH {} trash", self.at);
    }

    async fn submit(&self, i: usize, rev: i64, server: i64, input: &str, status: u16) -> Value {
        let mut answers = json!({"note":"Reviewed", "first":true, "last":true});
        match input {
            "No" | "PartialNo" | "UnboundNo" => answers["last"] = json!(false),
            "Omitted" | "UnboundOmitted" => {
                answers.as_object_mut().unwrap().remove("last");
            }
            "Yes" | "UnboundYes" | "Partial" => (),
            other => panic!("unknown input {other}"),
        }
        let partial = input.starts_with("Partial");
        if partial {
            answers.as_object_mut().unwrap().remove("note");
        }
        let mut body = json!({"server_rev":server, "answers":answers, "allow_partial":partial});
        if !input.starts_with("Unbound") {
            body["artifact_rev"] = json!(rev);
        }
        let path = format!("/api/artifacts/{}/answers", self.ids[i]);
        let out = self.post(0, &path, body, status).await;
        if status == 200 {
            assert_eq!(out["via"], "human", "MISMATCH {} actor", self.at);
            assert_eq!(out["answers"], answers, "MISMATCH {} values", self.at);
            assert_eq!(out["artifact_rev"], rev, "MISMATCH {} revision", self.at);
            assert_eq!(out["server_rev"], server + 1, "MISMATCH {} version", self.at);
            if partial {
                assert_eq!(out["unanswered"], json!(["note"]), "MISMATCH {} partial", self.at);
            }
        }
        out
    }

    async fn answer(&self, prev: &Value, st: &Value, rejected: bool) {
        let id = index(pick(st, if rejected { "badId" } else { "form" }));
        let f = slot(&prev["s"]["forms"], id);
        let (rev, server) = (number(&f["rev"]), number(&f["server"]));
        let result = tag(&st["result"]);
        if rejected {
            let old = pick(st, "oldRevision").as_bool().unwrap();
            let status = if result == "NotFound" { 404 } else { 409 };
            self.submit(id, rev - i64::from(old), (server - i64::from(!old)).max(0), "Yes", status).await;
            return;
        }
        let out = self.submit(id, rev, server, tag(pick(st, "input")), 200).await;
        assert_eq!(out["id"], number(&st["s"]["seq"]), "MISMATCH {} answer id", self.at);
        assert_eq!(out["gate_decision"], result.to_lowercase(), "MISMATCH {} gate", self.at);
        if tag(&st["s"]["thread"]) == "Active" {
            self.compare_view(&out["delivery"], &st["view"]);
            assert_eq!(out["thread"]["delivery"], out["delivery"], "MISMATCH {} receipt", self.at);
        } else {
            assert!(out.get("thread").is_none(), "MISMATCH {} hidden thread", self.at);
        }
    }

    async fn ack(&self, prev: &Value, st: &Value) {
        let v = &prev["view"];
        let server = number(&v["server"]);
        let t = tag(pick(st, "target"));
        let who = index(pick(st, "who"));
        let id = index(&v["id"]).max(1);
        let mut body = json!({"stage":stage(pick(st,"stage"))});
        if t != "Current" {
            let i = if t.starts_with("Other") { 3 - id } else { id };
            body["artifact_id"] = json!(self.ids[i]);
        }
        if t.ends_with("Answer") {
            body["server_rev"] = json!(server - i64::from(t == "OldAnswer"));
        }
        let status = match tag(&st["result"]) {
            "Invalid" => 400,
            "Missing" => 404,
            "Stale" => 409,
            "Same" | "Advanced" => 200,
            other => panic!("unknown ack result {other}"),
        };
        let path = format!("/api/threads/{}/delivery/ack", self.thread);
        let cursor = self.state.event_journal.head_seq();
        let out = self.post(who, &path, body, status).await;
        let advanced = tag(&st["result"]) == "Advanced";
        assert_eq!(self.state.event_journal.head_seq(), cursor + u64::from(advanced), "MISMATCH {} event", self.at);
        if status == 200 {
            self.compare_view(&out["delivery"], &st["view"]);
        }
    }

    fn auto_mark(&self, prev: &Value, st: &Value) {
        let t = tag(pick(st, "automatic"));
        let v = &prev["view"];
        let mut store = self.state.store.lock().unwrap();
        let (pid, handle) = (PEOPLE[2], &self.handles[2]);
        let marked = if t == "Current" {
            store.mark_delivery_picked_up(&self.thread, pid, handle, 5)
        } else {
            let server = index(&v["server"]) as u64 - u64::from(t == "OldAnswer");
            store.mark_delivery_delivered(&self.thread, &self.ids[index(&v["id"]).max(1)], server, pid, handle, 5)
        }
        .unwrap();
        assert_eq!(marked.is_some(), tag(&st["result"]) == "Marked", "MISMATCH {} automatic", self.at);
        if let Some(m) = marked {
            self.compare_view(&json!(m), &st["view"]);
        }
    }

    // Construct a legacy database without a delivery or scope. Use the real command audit,
    // including the insertion order when the answer and the next ask share a second.
    fn legacy_ask(&self, at: u64) {
        let agent = PEOPLE[1].to_owned();
        let actor = Principal::Agent { id: agent.clone() };
        let mut store = self.state.store.lock().unwrap();
        for cmd in [Command::AgentClaim { agent: agent.clone() }, Command::AgentAskHuman { agent }] {
            store.apply_command(&self.thread, &cmd, &actor, at).unwrap();
        }
        self.db.execute("DELETE FROM approval_scopes WHERE thread_id=?1", [&self.thread]).unwrap();
    }

    fn seed_legacy(&mut self, data: &str, request: &str, reply: bool) {
        if request == "Earlier" {
            self.legacy_ask(9);
        }
        self.ids[1] = "legacy".into();
        let raw = match data {
            "Malformed" => "{".into(),
            "Accepted" | "Rejected" => json!({"note":"OK","first":true,"last":data=="Accepted"}).to_string(),
            _ => panic!("unknown legacy data"),
        };
        self.db.execute("INSERT INTO artifacts(id,slug,title,kind,private,current_rev,server_rev,thread_id,author,via,created_at,updated_at)
            VALUES('legacy','legacy','Legacy','form',1,1,1,?1,'alpha','agent',1,10)", [&self.thread]).unwrap();
        self.db.execute("INSERT INTO artifact_revisions(artifact_id,rev,title,body_text,payload_json,content_hash,author,via,created_at,private)
            VALUES('legacy',1,'Legacy','',?1,'legacy','alpha','agent',1,1)", [schema().to_string()]).unwrap();
        self.db.execute("INSERT INTO artifact_form_answers(artifact_id,artifact_rev,server_rev,via,principal_id,answers_json,created_at)
            VALUES('legacy',1,1,'human','reviewer',?1,10)", [raw]).unwrap();
        if reply {
            self.db
                .execute(
                    "INSERT INTO messages(id,thread_id,via,author,kind,body,created_at)
                VALUES('reply',?1,'agent','alpha','comment','Received',10)",
                    [&self.thread],
                )
                .unwrap();
        }
        match request {
            "Earlier" => (),
            "SameSecond" => self.legacy_ask(10),
            "Later" => self.legacy_ask(11),
            _ => panic!("unknown request time"),
        }
    }

    async fn step(&mut self, prev: &Value, st: &Value) {
        match st["mbt::actionTaken"].as_str().unwrap() {
            "publish" => self.publish(index(pick(st, "pubId"))).await,
            "claim" => self.command("claim").await,
            "ask" => self.command("ask_human").await,
            "words" => {
                let path = format!("/api/threads/{}/messages", self.thread);
                self.post(0, &path, json!({"kind":"message", "body":"Yes"}), 201).await;
            }
            "answer" => self.answer(prev, st, false).await,
            "reject" => self.answer(prev, st, true).await,
            "changeTrash" => {
                let i = index(pick(st, "trashId"));
                let life = if i == 0 { &prev["s"]["thread"] } else { &slot(&prev["s"]["forms"], i)["life"] };
                self.trash(i, tag(life) == "Active").await;
            }
            "ack" => self.ack(prev, st).await,
            "autoMark" => self.auto_mark(prev, st),
            "seedLegacy" => {
                self.seed_legacy(tag(pick(st, "data")), tag(pick(st, "request")), pick(st, "reply").as_bool().unwrap())
            }
            "backfill" => {
                let count = backfill_answered_forms(&self.db).unwrap();
                assert_eq!(count, usize::from(tag(&st["result"]) == "Migrated"), "MISMATCH {} migration", self.at);
            }
            "inspect" => (), // compare() reads the same state again at the walk bound.
            op => panic!("unknown action {op}"),
        }
    }

    fn compare_view(&self, got: &Value, v: &Value) {
        let id = index(&v["id"]);
        if id == 0 {
            assert!(got.is_null(), "MISMATCH {} expected no live delivery: {got}", self.at);
            return;
        }
        assert_eq!(got["artifact_id"], self.ids[id], "MISMATCH {} live form", self.at);
        assert_eq!(got["server_rev"], number(&v["server"]), "MISMATCH {} version", self.at);
        assert_eq!(got["stage"], stage(&v["stage"]), "MISMATCH {} stage", self.at);
        for (field, key) in [("delivered_to_handle", "delivered"), ("picked_up_by_handle", "picked")] {
            let who = index(&v[key]);
            let want = (who != 0).then_some(self.handles[who].as_str());
            assert_eq!(got[field].as_str(), want, "MISMATCH {} {field}", self.at);
        }
    }

    fn receipt(&self, r: &Value) -> Option<Value> {
        let id = index(&r["id"]);
        let d = index(&r["delivered"]);
        let p = index(&r["picked"]);
        (id != 0).then(|| {
            json!([
                self.ids[id],
                number(&r["server"]),
                stage(&r["stage"]),
                (d != 0).then_some(PEOPLE[d]),
                (d != 0).then_some(&self.handles[d]),
                (p != 0).then_some(PEOPLE[p]),
                (p != 0).then_some(&self.handles[p]),
                i32::from(tag(&r["stage"]) != "WaitingHuman"),
                i32::from(d != 0),
                i32::from(p != 0)
            ])
        })
    }

    fn compare_rows(&self, s: &Value) {
        let rows = |table: &str| {
            let sql = format!("SELECT json_array(artifact_id, server_rev, stage, delivered_to, delivered_to_handle,
                picked_up_by, picked_up_by_handle, answered_at IS NOT NULL, delivered_at IS NOT NULL,
                picked_up_at IS NOT NULL) FROM {table} WHERE thread_id=?1 ORDER BY artifact_id");
            self.db.prepare_cached(&sql).unwrap()
                .query_map([&self.thread], |r| r.get::<_, String>(0)).unwrap()
                .map(|row| serde_json::from_str::<Value>(&row.unwrap()).unwrap())
                .collect::<Vec<_>>()
        };
        let mut expected: Vec<_> = self.receipt(&s["row"]).into_iter().collect();
        assert_eq!(rows("form_deliveries"), expected, "MISMATCH {} rollback row", self.at);
        expected.extend(self.receipt(&s["reserve"]));
        expected.sort_by(|a, b| a[0].as_str().cmp(&b[0].as_str()));
        assert_eq!(rows("form_delivery_receipts"), expected, "MISMATCH {} per-form receipts", self.at);
    }

    fn compare_forms(&self, s: &Value) {
        for i in 1..=2 {
            let f = slot(&s["forms"], i);
            let got = self.db.query_row("SELECT current_rev,server_rev,trashed_at IS NOT NULL,
                (SELECT COALESCE(MIN(id),0) FROM artifact_form_answers WHERE artifact_id=a.id AND artifact_rev=a.current_rev)
                FROM artifacts a WHERE a.id=?1 AND a.thread_id=?2", params![self.ids[i], self.thread],
                |r| Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,bool>(2)?,r.get::<_,i64>(3)?)))
                .optional().unwrap();
            let want = (tag(&f["life"]) != "Absent")
                .then(|| (number(&f["rev"]), number(&f["server"]), tag(&f["life"]) == "Trashed", number(&f["first"])));
            assert_eq!(got, want, "MISMATCH {} form {i}", self.at);
        }
        let count: i64 = self.db.query_row("SELECT COUNT(*) FROM artifact_form_answers", [], |r| r.get(0)).unwrap();
        assert_eq!(count, number(&s["seq"]), "MISMATCH {} answer count", self.at);
    }

    fn compare_gate(&self, s: &Value, store: &Store) {
        let g = &s["gate"];
        let i = index(&g["id"]);
        let stamp = (i != 0).then(|| (self.ids[i].clone(), index(&g["rev"]) as u64));
        assert_eq!(store.approval_scope(&self.thread).unwrap(), stamp, "MISMATCH {} scope", self.at);
        let scope: Option<(i64, Option<String>, Option<u64>)> = self.db.query_row(
            "SELECT answer_floor,approved_artifact_id,approved_artifact_rev FROM approval_scopes WHERE thread_id=?1",
            [&self.thread], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().unwrap();
        let floor = number(&g["floor"]);
        let (artifact, rev) = stamp.unzip();
        assert_eq!(scope, (floor >= 0).then_some((floor, artifact, rev)), "MISMATCH {} raw scope", self.at);
        let (raw, phase, hidden): (String, String, bool) = self
            .db
            .query_row("SELECT state_json,phase,trashed_at IS NOT NULL FROM threads WHERE id=?1", [&self.thread], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .unwrap();
        let rec: Value = serde_json::from_str(&raw).unwrap();
        let expected = match tag(&g["phase"]) {
            "WaitingAgent" => "waiting_agent",
            "Inbox" => "inbox",
            "Working" => "working",
            _ => panic!("unknown phase"),
        };
        assert_eq!(hidden, tag(&s["thread"]) == "Trashed", "MISMATCH {} visibility", self.at);
        assert_eq!(phase, expected, "MISMATCH {} phase", self.at);
        assert_eq!(rec["state"]["phase"], expected, "MISMATCH {} record", self.at);
        assert_eq!(rec["approval"]["pending"], g["pending"], "MISMATCH {} pending", self.at);
        let owner = g["approved"].as_bool().unwrap().then_some("human");
        assert_eq!(rec["approval"]["approved_by"].as_str(), owner, "MISMATCH {} consent", self.at);
    }

    fn compare(&self, st: &Value) {
        let s = &st["s"];
        let store = self.state.store.lock().unwrap();
        self.compare_forms(s);
        self.compare_gate(s, &store);
        self.compare_rows(s);
        let id = index(&st["view"]["id"]);
        let live = (id != 0).then(|| self.ids[id].clone());
        assert_eq!(store.latest_live_form_id(&self.thread).unwrap(), live, "MISMATCH {} order", self.at);
        let view = store.get_delivery(&self.thread).unwrap();
        self.compare_view(&json!(view), &st["view"]);
        let summary = store.get_thread(&self.thread);
        if tag(&s["thread"]) == "Trashed" {
            assert!(matches!(summary, Err(StoreError::ThreadNotFound(_))), "MISMATCH {} hidden", self.at);
        } else {
            let thread = summary.unwrap();
            assert_eq!(thread.delivery, view, "MISMATCH {} thread view", self.at);
            if thread.record.approval.pending {
                assert_eq!(thread.artifact_id, live, "MISMATCH {} inbox", self.at);
            }
        }
    }
}

fn witness(name: &str, prev: &Value, st: &Value) -> bool {
    let s = &st["s"];
    let g = &s["gate"];
    let v = &st["view"];
    let id = index(&v["id"]);
    let result = tag(&st["result"]);
    let target = || tag(pick(st, "target"));
    let input = || tag(pick(st, "input"));
    let form = || index(pick(st, "form"));
    let approved = g["approved"] == true;
    let migrated = result == "Migrated";
    match name {
        "witnessRevise" => result == "Revised",
        "witnessClaim" => result == "Claimed",
        "witnessAsk" => result == "Asked",
        "witnessBound" => result == "Approved" && input() == "Yes",
        "witnessDecline" => result == "Declined",
        "witnessIncomplete" => result == "Answered" && input() == "Partial",
        "witnessUnbound" => result == "Answered" && input() == "UnboundYes",
        "witnessWithdrawal" => result == "Withdrawn",
        "witnessReask" => {
            result == "Unchanged"
                && g["pending"] == true
                && index(&s["asks"]) == 2
                && id == form()
                && number(&slot(&s["forms"], id)["first"]) <= number(&g["floor"])
        }
        "witnessSuperseded" => result == "Unchanged" && g["pending"] == true && form() != id,
        "witnessRevisionClearsApproval" => {
            result == "Revised"
                && prev["s"]["gate"]["approved"] == true
                && !approved
                && index(&g["id"]) == 0
        }
        "witnessOtherForm" => approved && input() == "No" && form() != index(&g["id"]),
        "witnessOlderWithdrawal" => result == "Withdrawn" && id != form(),
        "witnessStamp" => result == "Approved" && index(&g["rev"]) == 2,
        "witnessSwitchBack" => result == "RestoredForm" && index(&prev["view"]["id"]) == 1 && id == 2,
        "witnessPickupReturn" => {
            result == "HiddenForm" && index(&prev["view"]["id"]) == 2 && id == 1 && index(&v["picked"]) != 0
        }
        "witnessHiddenEdit" => {
            result == "RestoredThread" && tag(&prev["result"]) == "Withdrawn"
                && tag(&prev["s"]["thread"]) == "Trashed" && !approved
        }
        "witnessHiddenAck" => result == "Missing",
        "witnessStale" => result == "Stale" && target() == "OldAnswer",
        "witnessOtherAnswer" => result == "Stale" && target() == "OtherAnswer",
        "witnessAnswerAck" => result == "Advanced" && target() == "Answer",
        "witnessArtifactAck" => result == "Advanced" && target() == "Artifact",
        "witnessWaiting" => result == "Invalid" && id != 0,
        "witnessConflict" => result == "Conflict",
        "witnessTrashReject" => result == "NotFound",
        "witnessDelivered" => result == "Advanced" && tag(&v["stage"]) == "Delivered",
        "witnessDirectPickup" => result == "Advanced" && index(&v["picked"]) != 0 && index(&v["delivered"]) == 0,
        "witnessBothAgents" => index(&v["picked"]) != 0 && index(&v["delivered"]) != 0 && v["picked"] != v["delivered"],
        "witnessAuto" => result == "Marked",
        "witnessRetry" => result == "Same" && tag(&v["stage"]) == "PickedUp",
        "witnessAutomaticStale" => result == "Ignored" && tag(pick(st, "automatic")) == "OldAnswer",
        "witnessInspect" => result == "Observed",
        "witnessWords" => {
            result == "Worded" && prev["s"]["gate"]["pending"] == true && g["pending"] == false && !approved
        }
        "witnessWordsFormWaits" => {
            st["mbt::actionTaken"] == "words" && g["pending"] == true && tag(&v["stage"]) == "WaitingHuman" && id != 0
        }
        "witnessBackfill" => result == "Skipped",
        "witnessLegacyDecline" => migrated && tag(&s["data"]) == "Rejected",
        "witnessLegacyLater" => migrated && tag(&s["request"]) == "Later" && tag(&s["data"]) == "Accepted",
        "witnessOldWrite" => result == "Revised" && id == 2 && index(pick(st, "pubId")) == 1,
        "witnessRestoredPickup" => {
            result == "RestoredForm" && index(&prev["view"]["id"]) == 1 && id == 2 && index(&v["picked"]) != 0
        }
        "witnessEqualVersions" => {
            id == 2 && tag(&v["stage"]) == "Sent" && index(&s["reserve"]["id"]) == 1
                && s["reserve"]["server"] == v["server"] && index(&s["reserve"]["picked"]) != 0
        }
        "witnessLegacyTie" => {
            migrated && tag(&s["request"]) == "SameSecond" && tag(&s["data"]) == "Accepted" && g["pending"] == true
        }
        "witnessLegacyMalformed" => migrated && tag(&s["data"]) == "Malformed" && tag(&s["request"]) == "Earlier",
        _ => panic!("unknown witness {name}"),
    }
}

#[tokio::test]
async fn replay_quint() {
    let manifest: Value = serde_json::from_str(RECORD).unwrap();
    let cfg = &manifest["traces"];
    let mut actions = BTreeSet::new();
    let mut witnesses = BTreeSet::new();
    let (mut walks, mut steps) = (0, 0);
    for (trace, line) in BufReader::new(GzDecoder::new(CORPUS)).lines().enumerate() {
        let doc: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let meta = &doc["#meta"];
        assert_eq!(meta["check"], cfg["check"]);
        assert_eq!(meta["seed"], cfg["seed"]);
        assert_eq!(meta["source"], manifest["spec"]);
        let states = doc["states"].as_array().unwrap();
        let mut lab = Lab::new(None);
        assert_eq!(states[0]["mbt::actionTaken"], "init");
        assert_eq!(pick(&states[0], "fixture"), &states[0]["s"]["fixture"]);
        lab.at = format!("trace {trace} init");
        lab.compare(&states[0]);
        for (n, pair) in states.windows(2).enumerate() {
            let action = pair[1]["mbt::actionTaken"].as_str().unwrap();
            actions.insert(action.to_string());
            lab.at = format!("trace {trace} step {} {action}", n + 1);
            lab.step(&pair[0], &pair[1]).await;
            lab.compare(&pair[1]);
            steps += 1;
        }
        if let Some(w) = meta["witness"].as_str() {
            assert!(witnesses.insert(w.to_owned()));
            assert!(witness(w, &states[states.len() - 2], states.last().unwrap()), "trace {trace} misses {w}");
        } else {
            assert_eq!(meta["index"], walks);
            assert_eq!(cfg["steps"], states.len() - 1);
            walks += 1;
        }
    }
    assert_eq!(cfg["n"], walks);
    assert!(walks >= 200);
    assert_eq!(witnesses, serde_json::from_value(cfg["witnesses"].clone()).unwrap());
    let expected = [
        "publish",
        "claim",
        "ask",
        "words",
        "answer",
        "reject",
        "changeTrash",
        "ack",
        "autoMark",
        "seedLegacy",
        "backfill",
        "inspect",
    ];
    assert_eq!(actions, expected.map(String::from).into_iter().collect());
    println!("{walks} random walks, {} witnesses, {steps} steps, {} actions", witnesses.len(), actions.len());
}

// Replay the original counterexamples on disk, independently of the generated corpus.
#[tokio::test]
async fn pickup_after_switch_at_sync() {
    let mut lab = Lab::on_disk();
    lab.publish(1).await;
    lab.submit(1, 1, 0, "Yes", 200).await;
    lab.command("claim").await;
    let first = lab.state.store.lock().unwrap().get_delivery(&lab.thread).unwrap().unwrap();
    assert_eq!(first.stage.as_str(), "picked_up");
    assert_eq!(first.picked_up_by_handle.as_ref(), Some(&lab.handles[1]));
    lab.publish(2).await;
    lab.trash(2, true).await;
    let restored = lab.state.store.lock().unwrap().get_delivery(&lab.thread).unwrap().unwrap();
    assert_eq!((&first.artifact_id, first.server_rev), (&restored.artifact_id, restored.server_rev));
    assert_eq!(restored, first);
}

#[tokio::test]
async fn withdrawal_during_thread_trash_at_sync() {
    let mut lab = Lab::on_disk();
    lab.publish(1).await;
    lab.command("claim").await;
    lab.command("ask_human").await;
    assert_eq!(lab.submit(1, 1, 0, "Yes", 200).await["gate_decision"], "approved");
    lab.trash(0, true).await;
    let saved = lab.submit(1, 1, 1, "No", 200).await;
    assert_eq!(saved["gate_decision"], "withdrawn");
    assert!(saved.get("thread").is_none());
    let decision: String = lab.db.query_row(
        "SELECT decision_json FROM form_answer_events WHERE answer_id=?1 AND seq=?2",
        params![saved["id"].as_i64().unwrap(), saved["event_seq"].as_i64().unwrap()], |r| r.get(0),
    ).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&decision).unwrap(), "withdrawn");
    lab.trash(0, false).await;
    let thread = lab.state.store.lock().unwrap().get_thread(&lab.thread).unwrap();
    assert!(thread.record.approval.approved_by.is_none());
    assert_eq!(thread.delivery.unwrap().server_rev, 2);
}

#[tokio::test]
async fn same_second_legacy_reask_at_sync() {
    let mut lab = Lab::on_disk();
    lab.seed_legacy("Accepted", "SameSecond", false);
    let approval = || lab.state.store.lock().unwrap().get_thread(&lab.thread).unwrap().record.approval;
    assert!(approval().pending);
    assert_eq!(backfill_answered_forms(&lab.db).unwrap(), 1);
    assert!(approval().pending);
    assert_eq!(lab.state.store.lock().unwrap().get_thread_phase(&lab.thread).unwrap(), "inbox");
    assert!(approval().approved_by.is_none());
    assert_eq!(backfill_answered_forms(&lab.db).unwrap(), 0);
}
