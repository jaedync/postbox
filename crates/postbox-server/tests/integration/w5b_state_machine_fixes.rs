//! Wave 5B state machine fixes & deterministic randomized event-order property tests.
//! Covers P-03 (residual), P-04, P-06, P-11, P-12, P-17, P-18, P-19 and PRAGMA synchronous = FULL.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use postbox_artifacts::diff::HunkReviewAction;
use postbox_artifacts::gallery::GalleryAction;
use postbox_artifacts::scanner::PublishPolicy;
use postbox_artifacts::{AnchorKind, ArtifactKind};
use postbox_core::{Config, Principal, ThreadState};
use postbox_server::federation::{
    DeviceAuthCommand, DeviceAuthState, TokenScope, transition_device_auth,
};
use postbox_server::password_auth::LoginRateLimiter;
use postbox_server::{router, AppState};
use postbox_store::artifacts::{
    AddCommentInput, ArtifactStoreError, InitialThreadPhase, PublishArtifactInput, ReviewHunkInput,
    SubmitAnswerInput,
};
use postbox_store::profile_photos::PhotoChange;
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

struct XorShift64(u64);

impl XorShift64 {
    fn new(seed: u64) -> Self {
        Self(seed.max(1))
    }

    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn range(&mut self, upper: usize) -> usize {
        (self.next() as usize) % upper
    }
}

async fn api_req(
    app: &axum::Router,
    method: &str,
    uri: &str,
    token: &str,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, axum::http::HeaderMap, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {token}"));
    for (k, v) in extra_headers {
        builder = builder.header(*k, *v);
    }
    let body = match body {
        Some(v) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    let resp = app.clone().oneshot(builder.body(body).unwrap()).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let parsed = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    (status, headers, parsed)
}

#[tokio::test]
async fn p03_residual_out_of_scope_answer_emits_no_thread_state_changed() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (sync_mode, _) = store.pragma_synchronous_and_temp_store().unwrap();
    assert_eq!(sync_mode, 2, "PRAGMA synchronous must remain FULL (2)");

    let (_, human) = store
        .issue_scoped_token("human", "owner", "web", 1000)
        .unwrap();
    let (_, agent) = store
        .issue_scoped_token("agent", "agent-a", "worker", 1001)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    let (st, _, created) = api_req(
        &app,
        "POST",
        "/api/threads",
        &agent,
        &[],
        Some(json!({ "slug": "p03-scope", "title": "P03 Scope" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = created["id"].as_str().unwrap().to_string();

    for action in ["claim", "ask_human"] {
        let (st, _, _) = api_req(
            &app,
            "POST",
            &format!("/api/threads/{tid}/command"),
            &agent,
            &[],
            Some(json!({ "action": action })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    let fields = json!([{ "type": "confirm", "id": "go", "label": "Approve?", "required": true }]);
    let (st, _, old_p) = api_req(
        &app,
        "POST",
        "/api/artifacts",
        &agent,
        &[],
        Some(json!({
            "slug": "old-form", "title": "Old", "kind": "form", "thread_id": tid,
            "payload": { "fields": fields }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let old_id = old_p["artifact"]["id"].as_str().unwrap().to_string();
    let old_rev = old_p["artifact"]["current_rev"].as_u64().unwrap();

    let (st, _, _) = api_req(
        &app,
        "POST",
        "/api/artifacts",
        &agent,
        &[],
        Some(json!({
            "slug": "new-form", "title": "New", "kind": "form", "thread_id": tid,
            "payload": { "fields": fields }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let before_seq = state.event_journal.head_seq();
    let (st, _, resp) = api_req(
        &app,
        "POST",
        &format!("/api/artifacts/{old_id}/answers"),
        &human,
        &[],
        Some(json!({ "server_rev": 0, "artifact_rev": old_rev, "answers": { "go": true } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{resp}");
    assert_eq!(resp["gate_decision"], "unchanged");
    assert_eq!(resp["thread"]["record"]["approval"]["pending"], true);

    let after_seq = state.event_journal.head_seq();
    assert_eq!(
        after_seq,
        before_seq + 1,
        "out-of-scope answer must publish only FormAnswered and zero ThreadStateChanged events"
    );
}

#[tokio::test]
async fn p04_referenced_agent_and_human_handles_are_immutable_across_all_upsert_paths() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human) = store
        .issue_scoped_token("human", "owner", "web", 1000)
        .unwrap();
    let (_, agent) = store
        .issue_scoped_token("agent", "tok", "worker", 1001)
        .unwrap();

    // Ensure human handle exists.
    let human_handle = store.ensure_handle("owner", "human", 1000).unwrap();
    // Agent upsert targeting a human principal_id must NEVER overwrite or mutate it.
    let kept_human = store
        .upsert_agent_handle("owner", Some("hijacked-bot"), 1005)
        .unwrap();
    assert_eq!(kept_human, human_handle);
    assert_eq!(store.lookup_handle("owner").unwrap().as_deref(), Some(human_handle.as_str()));

    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Agent establishes handle `worker-a` via GET /api/me, then posts a message (becoming referenced).
    let (st, _, me1) = api_req(
        &app,
        "GET",
        "/api/me",
        &agent,
        &[("x-postbox-peer", "p1@box"), ("x-postbox-name", "worker-a")],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me1["handle"], "worker-a");

    let (st, _, created) = api_req(
        &app,
        "POST",
        "/api/threads",
        &agent,
        &[("x-postbox-peer", "p1@box"), ("x-postbox-name", "worker-a")],
        Some(json!({ "slug": "p04-immut", "title": "P04", "body": "first message" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = created["id"].as_str().unwrap().to_string();

    // Now try renaming via GET /api/me and POST /api/threads/{id}/messages with X-Postbox-Name: worker-b.
    let (st, _, me2) = api_req(
        &app,
        "GET",
        "/api/me",
        &agent,
        &[("x-postbox-peer", "p1@box"), ("x-postbox-name", "worker-b")],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        me2["handle"], "worker-a",
        "referenced agent handle must not mutate via GET /api/me"
    );

    let (st, _, msg) = api_req(
        &app,
        "POST",
        &format!("/api/threads/{tid}/messages"),
        &agent,
        &[("x-postbox-peer", "p1@box"), ("x-postbox-name", "worker-c")],
        Some(json!({ "kind": "message", "body": "second message" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{msg}");
    assert_eq!(
        msg["author_handle"], "worker-a",
        "referenced agent handle must not mutate via POST /messages"
    );

    // Unused human check to verify human token works.
    let (st, _, me_h) = api_req(&app, "GET", "/api/me", &human, &[], None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me_h["handle"], human_handle);
}

#[test]
fn p04_property_randomized_event_order_preserves_uniqueness_immutability_and_created_at() {
    let mut rng = XorShift64::new(0x5042_0004);
    let names = ["alpha", "beta", "gamma", "delta", "owner", "system"];

    for seed_idx in 0..80u64 {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let tid = store
            .create_thread("prop", "Prop", ThreadState::Inbox, Vec::new(), 100)
            .unwrap()
            .id;

        let human_pid = "owner";
        let human_handle = store.ensure_handle(human_pid, "human", 100).unwrap();
        let agent_pids: Vec<String> = (0..5)
            .map(|i| format!("tok::s{seed_idx}-{i}@box"))
            .collect();

        let mut locked_handles: HashMap<String, String> = HashMap::new();
        let mut locked_created_at: HashMap<String, u64> = HashMap::new();
        let mut active: HashSet<String> = HashSet::new();

        for step in 0..30u64 {
            let now = 200 + step * 5;
            let op = rng.range(6);
            match op {
                0 => {
                    // Direct upsert_agent_handle
                    let pid = &agent_pids[rng.range(agent_pids.len())];
                    let pref = if rng.range(3) == 0 {
                        None
                    } else {
                        Some(names[rng.range(names.len())])
                    };
                    let h = store.upsert_agent_handle(pid, pref, now).unwrap();
                    if let Some(expected) = locked_handles.get(pid) {
                        assert_eq!(&h, expected, "referenced handle mutated via upsert_agent_handle");
                    }
                    active.insert(pid.clone());
                }
                1 => {
                    // Reclaiming upsert
                    let pid = &agent_pids[rng.range(agent_pids.len())];
                    let pref = if rng.range(3) == 0 {
                        None
                    } else {
                        Some(names[rng.range(names.len())])
                    };
                    let offline: HashSet<String> = agent_pids
                        .iter()
                        .filter(|p| !active.contains(*p))
                        .cloned()
                        .collect();
                    let h = store
                        .upsert_agent_handle_reclaiming_with_offline(pid, pref, &active, &offline, now)
                        .unwrap();
                    if let Some(expected) = locked_handles.get(pid) {
                        assert_eq!(
                            &h, expected,
                            "referenced handle mutated via upsert_agent_handle_reclaiming"
                        );
                    }
                    active.insert(pid.clone());
                }
                2 => {
                    // Post message -> locks current handle immutably
                    let pid = &agent_pids[rng.range(agent_pids.len())];
                    let current = store.upsert_agent_handle(pid, None, now).unwrap();
                    store
                        .append_message(
                            &tid,
                            &Principal::Agent { id: pid.clone() },
                            "comment",
                            "durable ref",
                            now,
                        )
                        .unwrap();
                    locked_handles.entry(pid.clone()).or_insert(current);
                }
                3 => {
                    // Try hijacking human handle via both upsert paths
                    let h1 = store.upsert_agent_handle(human_pid, Some("evil"), now).unwrap();
                    let h2 = store
                        .upsert_agent_handle_reclaiming(human_pid, Some("evil2"), &active, now)
                        .unwrap();
                    assert_eq!(h1, human_handle);
                    assert_eq!(h2, human_handle);
                }
                4 => {
                    // Toggle active set
                    let pid = &agent_pids[rng.range(agent_pids.len())];
                    if active.contains(pid) {
                        active.remove(pid);
                    } else {
                        active.insert(pid.clone());
                    }
                }
                _ => {
                    // Prune old ephemeral handles
                    let _ = store.prune_unreferenced_ephemeral_handles(&active, 20, now);
                }
            }

            let rows = store.list_handles().unwrap();
            let unique: HashSet<&str> = rows.iter().map(|r| r.handle.as_str()).collect();
            assert_eq!(unique.len(), rows.len(), "handle uniqueness violated");
            for row in &rows {
                if let Some(expected) = locked_handles.get(&row.principal_id) {
                    assert_eq!(&row.handle, expected);
                    let recorded = *locked_created_at
                        .entry(row.principal_id.clone())
                        .or_insert(row.created_at);
                    assert_eq!(
                        row.created_at, recorded,
                        "referenced handle created_at must remain immutable"
                    );
                }
            }
            for (pid, expected) in &locked_handles {
                assert_eq!(
                    store.lookup_handle(pid).unwrap().as_deref(),
                    Some(expected.as_str()),
                    "referenced handle must never be pruned or renamed"
                );
            }
        }
    }
}

#[tokio::test]
async fn p06_read_and_keep_tokens_never_write_handles_on_get_and_revoked_tokens_do_not_block_photos() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "agent-a", "worker", 1000)
        .unwrap();
    let (_, read_tok) = store
        .issue_scoped_token("read", "reader-bot", "read-only", 1001)
        .unwrap();
    let (_, keep_tok) = store
        .issue_scoped_token("keep", "keeper-bot", "keep-only", 1002)
        .unwrap();

    // Part B: revoking an independently issued token for a scoped peer key must NOT block profile_photos.
    let (revoked_rec, _) = store
        .issue_scoped_token("agent", "node::scoped-worker", "old-tok", 1003)
        .unwrap();
    store
        .upsert_agent_handle("node::scoped-worker", Some("scoped-worker"), 1004)
        .unwrap();
    let blocked = store
        .change_profile_photo(
            &Principal::Agent {
                id: "node::scoped-worker".into(),
            },
            None,
            PhotoChange::Set(vec![1, 2, 3, 4]),
        )
        .unwrap();
    assert!(blocked.is_none(), "active independent token must still block scoped peer photo");

    store.revoke_token(&revoked_rec.id, 1005).unwrap();
    let allowed = store
        .change_profile_photo(
            &Principal::Agent {
                id: "node::scoped-worker".into(),
            },
            None,
            PhotoChange::Set(vec![1, 2, 3, 4]),
        )
        .unwrap();
    assert!(
        allowed.is_some(),
        "revoked token must not permanently block scoped peer profile photo updates"
    );

    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    let (st, _, created) = api_req(
        &app,
        "POST",
        "/api/threads",
        &agent_tok,
        &[],
        Some(json!({ "slug": "p06-read", "title": "P06" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = created["id"].as_str().unwrap().to_string();

    let handles_before = state.store.lock().unwrap().list_handles().unwrap();

    for (tok, name, peer) in [
        (&read_tok, "spoof-read", "r1@box"),
        (&keep_tok, "spoof-keep", "k1@box"),
    ] {
        let (st, _, me) = api_req(
            &app,
            "GET",
            "/api/me",
            tok,
            &[("x-postbox-name", name), ("x-postbox-peer", peer)],
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{me}");

        let (st, _, tl) = api_req(
            &app,
            "GET",
            &format!("/api/threads/{tid}/timeline"),
            tok,
            &[("x-postbox-name", name), ("x-postbox-peer", peer)],
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{tl}");
    }

    let handles_after = state.store.lock().unwrap().list_handles().unwrap();
    assert_eq!(
        handles_before, handles_after,
        "GET /api/me and GET /timeline with read/keep tokens must perform zero writes to handles"
    );
}

#[tokio::test]
async fn p11_trashed_artifacts_and_threads_reject_all_write_paths() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human) = store
        .issue_scoped_token("human", "owner", "web", 1000)
        .unwrap();
    let (_, agent) = store
        .issue_scoped_token("agent", "agent-a", "worker", 1001)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Create thread + form, diff, gallery, markdown artifacts.
    let (st, _, thr) = api_req(
        &app,
        "POST",
        "/api/threads",
        &agent,
        &[],
        Some(json!({ "slug": "p11-thr", "title": "P11" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tid = thr["id"].as_str().unwrap().to_string();

    let (st, _, form_p) = api_req(
        &app,
        "POST",
        "/api/artifacts",
        &agent,
        &[],
        Some(json!({
            "slug": "p11-form", "title": "Form", "kind": "form",
            "payload": { "fields": [{ "type": "confirm", "id": "ok", "label": "OK?", "required": true }] }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let form_id = form_p["artifact"]["id"].as_str().unwrap().to_string();

    let (st, _, diff_p) = api_req(
        &app,
        "POST",
        "/api/artifacts",
        &agent,
        &[],
        Some(json!({
            "slug": "p11-diff", "title": "Diff", "kind": "diff",
            "body": "--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-old\n+new\n"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{diff_p}");
    let diff_id = diff_p["artifact"]["id"].as_str().unwrap().to_string();
    let hunk_id = diff_p["revision"]["payload"]["files"][0]["hunks"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let (st, _, gal_p) = api_req(
        &app,
        "POST",
        "/api/artifacts",
        &agent,
        &[],
        Some(json!({
            "slug": "p11-gal", "title": "Gal", "kind": "gallery",
            "payload": { "items": [{ "id": "img-1", "title": "One", "src": "https://example.com/1.png" }] }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{gal_p}");
    let gal_id = gal_p["artifact"]["id"].as_str().unwrap().to_string();

    // Soft-trash all three artifacts + the thread.
    for aid in [&form_id, &diff_id, &gal_id] {
        let (st, _, _) = api_req(
            &app,
            "POST",
            &format!("/api/artifacts/{aid}/trash"),
            &human,
            &[],
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }
    let (st, _, _) = api_req(
        &app,
        "POST",
        &format!("/api/threads/{tid}/trash"),
        &human,
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let seq_before = state.event_journal.head_seq();

    // 1. Form answers -> 404
    let (st, _, _) = api_req(
        &app,
        "POST",
        &format!("/api/artifacts/{form_id}/answers"),
        &human,
        &[],
        Some(json!({ "server_rev": 0, "artifact_rev": 1, "answers": { "ok": true } })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // 2. Comments -> 404
    let (st, _, _) = api_req(
        &app,
        "POST",
        &format!("/api/artifacts/{form_id}/comments"),
        &human,
        &[],
        Some(json!({ "anchor_kind": "heading", "anchor_target": "h1", "body": "should fail" })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // 3. Diff hunk review -> 404
    let (st, _, _) = api_req(
        &app,
        "POST",
        &format!("/api/artifacts/{diff_id}/hunks/{hunk_id}/review"),
        &human,
        &[],
        Some(json!({ "action": "accept" })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // 4. Gallery item decide -> 404
    let (st, _, _) = api_req(
        &app,
        "POST",
        &format!("/api/artifacts/{gal_id}/items/img-1/decide"),
        &human,
        &[],
        Some(json!({ "action": "pick" })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // 5. Publishing a new artifact onto a trashed thread -> 404
    let (st, _, _) = api_req(
        &app,
        "POST",
        "/api/artifacts",
        &agent,
        &[],
        Some(json!({
            "slug": "on-trashed", "title": "Nope", "kind": "markdown",
            "thread_id": tid, "body": "hello"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    assert_eq!(
        state.event_journal.head_seq(),
        seq_before,
        "failed writes on trashed artifacts must publish zero events"
    );
}

#[test]
fn p11_property_randomized_trash_restore_write_sequence() {
    let mut rng = XorShift64::new(0x5042_0011);
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = Principal::Human { id: "owner".into() };
    let agent = Principal::Agent { id: "bot".into() };

    let form = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "prop-form".into(),
                title: "Prop Form".into(),
                kind: ArtifactKind::Form,
                body: None,
                payload: Some(json!({ "fields": [{ "type": "confirm", "id": "ok", "label": "OK?", "required": true }] })),
                thread_id: None,
                create_thread: false,
                thread_slug: None,
                initial_phase: InitialThreadPhase::default(),
                policy: PublishPolicy {
                    private: true,
                    allow_infra: false,
                },
                custom_infra_patterns: Vec::new(),
            },
            &agent,
            100,
        )
        .unwrap()
        .artifact
        .id;
    let diff = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "prop-diff".into(),
                title: "Prop Diff".into(),
                kind: ArtifactKind::Diff,
                body: Some("--- a/a.rs\n+++ b/a.rs\n@@ -1 +1 @@\n-a\n+b\n".into()),
                payload: None,
                thread_id: None,
                create_thread: false,
                thread_slug: None,
                initial_phase: InitialThreadPhase::default(),
                policy: PublishPolicy {
                    private: true,
                    allow_infra: false,
                },
                custom_infra_patterns: Vec::new(),
            },
            &agent,
            101,
        )
        .unwrap();
    let diff_id = diff.artifact.id;
    let hunk_id = diff.revision.payload["files"][0]["hunks"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let gal_id = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "prop-gal".into(),
                title: "Prop Gal".into(),
                kind: ArtifactKind::Gallery,
                body: None,
                payload: Some(json!({ "items": [{ "id": "g1", "title": "G1", "src": "https://example.com/g1.png" }] })),
                thread_id: None,
                create_thread: false,
                thread_slug: None,
                initial_phase: InitialThreadPhase::default(),
                policy: PublishPolicy {
                    private: true,
                    allow_infra: false,
                },
                custom_infra_patterns: Vec::new(),
            },
            &agent,
            102,
        )
        .unwrap()
        .artifact
        .id;

    let mut trashed = [false, false, false];
    let mut form_server_rev = 0u64;
    let mut comment_count = 0usize;

    for step in 0..80u64 {
        let now = 200 + step;
        let idx = rng.range(3);
        let op = rng.range(4);
        let id = [&form, &diff_id, &gal_id][idx];
        match op {
            0 => {
                if !trashed[idx] {
                    store.trash_artifact(id, "owner", now, 86_400).unwrap();
                    trashed[idx] = true;
                } else {
                    store.restore_artifact(id, "owner", now).unwrap();
                    trashed[idx] = false;
                }
            }
            1 => {
                // Comment write
                let res = store.add_artifact_comment(
                    AddCommentInput {
                        artifact_id: id,
                        anchor_kind: AnchorKind::Heading,
                        anchor_target: "top",
                        body: "note",
                        allow_infra: false,
                    },
                    &human,
                    now,
                );
                if trashed[idx] {
                    assert!(matches!(res, Err(ArtifactStoreError::NotFound(_))));
                } else {
                    res.unwrap();
                    if idx == 0 {
                        comment_count += 1;
                    }
                }
            }
            _ => {
                // Kind-specific write
                match idx {
                    0 => {
                        let res = store.submit_form_response(
                            &form,
                            SubmitAnswerInput {
                                expected_rev: form_server_rev,
                                expected_artifact_rev: Some(1),
                                answers: serde_json::from_value(json!({ "ok": true })).unwrap(),
                                feedback: String::new(),
                                allow_partial: false,
                            },
                            &human,
                            now,
                        );
                        if trashed[0] {
                            assert!(matches!(res, Err(ArtifactStoreError::NotFound(_))));
                        } else {
                            let saved = res.unwrap();
                            form_server_rev = saved.server_rev;
                        }
                    }
                    1 => {
                        let res = store.review_diff_hunk(
                            ReviewHunkInput {
                                artifact_id: &diff_id,
                                hunk_id: &hunk_id,
                                action: HunkReviewAction::Accept,
                                note: None,
                                expected_artifact_rev: Some(1),
                            },
                            &human,
                            now,
                        );
                        if trashed[1] {
                            assert!(matches!(res, Err(ArtifactStoreError::NotFound(_))));
                        } else {
                            res.unwrap();
                        }
                    }
                    _ => {
                        let res = store.decide_gallery_item(
                            &gal_id,
                            "g1",
                            GalleryAction::Pick,
                            Some(1),
                            &human,
                            now,
                        );
                        if trashed[2] {
                            assert!(matches!(res, Err(ArtifactStoreError::NotFound(_))));
                        } else {
                            res.unwrap();
                        }
                    }
                }
            }
        }

        if !trashed[0] {
            let env = store.list_form_answers(&form, true).unwrap();
            assert_eq!(env.server_rev, form_server_rev);
            assert_eq!(
                store.list_artifact_comments(&form, None, None, true).unwrap().len(),
                comment_count
            );
        }
    }
}

#[tokio::test]
async fn p12_approved_device_token_survives_original_pending_expiry_sweep() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human) = store
        .issue_scoped_token("human", "owner", "web", 1000)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    // Start device login with a short pending TTL and approve immediately.
    let (st, _, started) = api_req(
        &app,
        "POST",
        "/api/auth/device/start",
        &human,
        &[],
        Some(json!({ "scope": "agent", "label": "near-expiry", "expires_in": 30 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{started}");
    let device_code = started["device_code"].as_str().unwrap().to_string();
    let user_code = started["user_code"].as_str().unwrap().to_string();

    let (st, _, approved) = api_req(
        &app,
        "POST",
        "/api/auth/device/approve",
        &human,
        &[],
        Some(json!({ "user_code": user_code })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{approved}");

    // Trigger a sweep via GET /api/auth/devices and verify poll collects the one-time token.
    let (st, _, _) = api_req(&app, "GET", "/api/auth/devices", &human, &[], None).await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, polled) = api_req(
        &app,
        "POST",
        "/api/auth/device/poll",
        &human,
        &[],
        Some(json!({ "device_code": device_code })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{polled}");
    assert_eq!(polled["status"], "approved");
    assert!(
        polled["token"].as_str().is_some_and(|t| !t.is_empty()),
        "approved token must be collectable on poll: {polled}"
    );

    // Property check on transition_device_auth: terminal states never regress.
    let mut rng = XorShift64::new(0x5042_0012);
    for _ in 0..100 {
        let mut s = DeviceAuthState::Pending { expires_at: 100 };
        for step in 0..12 {
            let now = 90 + step * 3;
            let cmd = match rng.range(3) {
                0 => DeviceAuthCommand::Approve {
                    token_id: "t1".into(),
                    scope: TokenScope::Agent,
                },
                1 => DeviceAuthCommand::Deny,
                _ => DeviceAuthCommand::Expire,
            };
            let was_terminal = !matches!(s, DeviceAuthState::Pending { .. });
            let res = transition_device_auth(&s, cmd, now);
            if was_terminal {
                assert!(res.is_err());
            } else if let Ok(next) = res {
                s = next;
            }
        }
    }
}

#[tokio::test]
async fn p17_private_artifact_queries_hide_earlier_public_revs_and_expired_cap_uses_invalid_csp() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = Principal::Human { id: "owner".into() };
    let agent = Principal::Agent { id: "bot".into() };

    // Publish rev 1 public form with answer and comment, then republish rev 2 private.
    let pub1 = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "p17-priv".into(),
                title: "Public v1".into(),
                kind: ArtifactKind::Form,
                body: None,
                payload: Some(json!({ "fields": [{ "type": "confirm", "id": "ok", "label": "OK?", "required": true }] })),
                thread_id: None,
                create_thread: false,
                thread_slug: None,
                initial_phase: InitialThreadPhase::default(),
                policy: PublishPolicy {
                    private: false,
                    allow_infra: false,
                },
                custom_infra_patterns: Vec::new(),
            },
            &agent,
            100,
        )
        .unwrap();
    let aid = pub1.artifact.id;

    store
        .submit_form_response(
            &aid,
            SubmitAnswerInput {
                expected_rev: 0,
                expected_artifact_rev: Some(1),
                answers: serde_json::from_value(json!({ "ok": true })).unwrap(),
                feedback: String::new(),
                allow_partial: false,
            },
            &human,
            101,
        )
        .unwrap();
    store
        .add_artifact_comment(
            AddCommentInput {
                artifact_id: &aid,
                anchor_kind: AnchorKind::Heading,
                anchor_target: "top",
                body: "v1 comment",
                allow_infra: false,
            },
            &human,
            102,
        )
        .unwrap();

    // Republish rev 2 as private.
    store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: Some(aid.clone()),
                slug: "p17-priv".into(),
                title: "Private v2".into(),
                kind: ArtifactKind::Form,
                body: None,
                payload: Some(json!({ "fields": [{ "type": "confirm", "id": "ok", "label": "OK?", "required": true }] })),
                thread_id: None,
                create_thread: false,
                thread_slug: None,
                initial_phase: InitialThreadPhase::default(),
                policy: PublishPolicy {
                    private: true,
                    allow_infra: false,
                },
                custom_infra_patterns: Vec::new(),
            },
            &agent,
            103,
        )
        .unwrap();

    assert!(
        store.list_form_answers(&aid, false).unwrap().answers.is_empty(),
        "include_private=false must return zero answers when artifacts.private = 1"
    );
    assert!(
        store
            .list_artifact_comments(&aid, None, None, false)
            .unwrap()
            .is_empty(),
        "include_private=false must return zero comments when artifacts.private = 1"
    );
    assert_eq!(store.list_form_answers(&aid, true).unwrap().answers.len(), 1);
    assert_eq!(
        store
            .list_artifact_comments(&aid, None, None, true)
            .unwrap()
            .len(),
        1
    );

    // Expired capability link must return 410 Gone and put "invalid" (never the expired cap) in CSP.
    let state = AppState::new(store);
    let (expired_cap, _) = state.links.sign(&aid, 1, 0).unwrap();
    let app = router(Arc::clone(&state));
    let req = Request::builder()
        .method("GET")
        .uri(format!("/a/{expired_cap}/index.html"))
        .header(header::HOST, "127.0.0.1:8080")
        .body(Body::empty())
        .unwrap();
    let resp = app.oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::GONE);
    let csp = resp
        .headers()
        .get(header::CONTENT_SECURITY_POLICY)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    assert!(
        !csp.contains(&expired_cap),
        "expired capability must not be reflected in CSP header: {csp}"
    );
}

#[test]
fn p18_rate_limiter_check_limit_matches_in_flight_and_eviction_preserves_locked_keys() {
    let limiter = LoginRateLimiter::new();

    // 1. Five concurrent in-flight reservations with zero recorded failures must cause check_limit to Err.
    let guards: Vec<_> = (0..5)
        .map(|_| limiter.reserve_attempt("fresh-ip", 100).unwrap())
        .collect();
    assert!(limiter.reserve_attempt("fresh-ip", 100).is_err());
    assert!(
        limiter.check_limit("fresh-ip", 100).is_err(),
        "check_limit must reject pure in-flight lockouts"
    );
    drop(guards);
    assert!(limiter.check_limit("fresh-ip", 100).is_ok());

    // 2. Eviction at capacity must never drop an actively locked-out key while non-locked keys exist.
    let limiter2 = LoginRateLimiter::new();
    for _ in 0..5 {
        limiter2.record_failure("attacker-ip", 100);
    }
    assert!(limiter2.check_limit("attacker-ip", 105).is_err());
    for i in 0..1030 {
        limiter2.record_failure(&format!("noise-{i}"), 101);
    }
    assert!(
        limiter2.check_limit("attacker-ip", 105).is_err(),
        "locked-out key must not be evicted while non-locked keys exist"
    );
    assert!(limiter2.reserve_attempt("attacker-ip", 105).is_err());

    // 3. Deterministic randomized property test: check_limit matches reserve_attempt admission.
    let limiter3 = LoginRateLimiter::new();
    let mut rng = XorShift64::new(0x5042_0018);
    let keys = ["k0", "k1", "k2"];
    let mut active_guards = Vec::new();
    let mut now = 1000u64;
    for _ in 0..150 {
        now += rng.next() % 12;
        let k = keys[rng.range(keys.len())];
        let check_ok = limiter3.check_limit(k, now).is_ok();
        match rng.range(4) {
            0 => {
                let res = limiter3.reserve_attempt(k, now);
                assert_eq!(check_ok, res.is_ok(), "check_limit diverged from reserve_attempt");
                if let Ok(g) = res {
                    active_guards.push(g);
                }
            }
            1 if !active_guards.is_empty() => {
                let idx = rng.range(active_guards.len());
                let g = active_guards.swap_remove(idx);
                g.mark_failure(now);
            }
            2 if !active_guards.is_empty() => {
                let idx = rng.range(active_guards.len());
                let g = active_guards.swap_remove(idx);
                g.mark_success();
            }
            _ if !active_guards.is_empty() => {
                let idx = rng.range(active_guards.len());
                let g = active_guards.swap_remove(idx);
                drop(g);
            }
            _ => {}
        }
    }
}

#[test]
fn p19_push_subscription_checks_token_liveness_inside_sqlite_transaction() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (stale_tok, _) = store
        .issue_scoped_token("human", "owner", "web-session", 1000)
        .unwrap();
    assert!(stale_tok.revoked_at.is_none());

    // Create a valid subscription while token is live.
    let sub = store
        .upsert_push_subscription(
            "https://push.example/sub1",
            "p256dh-val",
            "auth-val",
            Some("Safari"),
            &stale_tok,
            1001,
        )
        .unwrap();

    // Concurrently revoke the token in SQLite while caller still holds the stale StoredToken struct.
    store.revoke_token(&stale_tok.id, 1002).unwrap();

    // Upsert with stale in-memory StoredToken must fail with Forbidden and write zero new rows.
    let err = store
        .upsert_push_subscription(
            "https://push.example/sub2",
            "p256dh-2",
            "auth-2",
            None,
            &stale_tok,
            1003,
        )
        .unwrap_err();
    assert!(
        matches!(err, ArtifactStoreError::Forbidden(_)),
        "expected Forbidden for revoked token, got {err:?}"
    );

    // Delete with stale in-memory StoredToken must also fail with Forbidden.
    let del_err = store
        .delete_push_subscription(&sub.id, &stale_tok)
        .unwrap_err();
    assert!(
        matches!(del_err, ArtifactStoreError::Forbidden(_)),
        "expected Forbidden on delete with revoked token, got {del_err:?}"
    );
}

#[tokio::test]
async fn w5b_p13_qualified_from_short_to_detects_wait_cycle() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let tok_a = store
        .issue_token(&Principal::Agent { id: "alpha".into() }, "alpha", 1000)
        .unwrap();
    let tok_b = store
        .issue_token(&Principal::Agent { id: "beta".into() }, "beta", 1000)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));

    let (st_reg_a, _, _) = api_req(
        &app,
        "POST",
        "/api/peers/register",
        &tok_a,
        &[],
        Some(json!({ "peer": "alpha@host1", "cwd": "." })),
    )
    .await;
    assert_eq!(st_reg_a, StatusCode::OK);
    let (st_reg_b, _, _) = api_req(
        &app,
        "POST",
        "/api/peers/register",
        &tok_b,
        &[],
        Some(json!({ "peer": "beta@host1", "cwd": "." })),
    )
    .await;
    assert_eq!(st_reg_b, StatusCode::OK);

    // 1. Direct self-deadlock with qualified `from` and unqualified short `to`.
    let (st_self, _, body_self) = api_req(
        &app,
        "POST",
        "/api/peers/ask",
        &tok_a,
        &[],
        Some(json!({
            "from": "alpha@host1",
            "to": "alpha",
            "text": "self cycle",
            "correlation_id": "w5b-self-cycle",
            "timeout_ms": 5000
        })),
    )
    .await;
    assert_eq!(st_self, StatusCode::CONFLICT, "expected 409: {body_self}");
    assert_eq!(body_self["code"], "wait_cycle_detected");
    assert_eq!(body_self["cycle"], json!(["alpha@host1", "alpha@host1"]));

    // 2. Two-hop cycle: alpha@host1 asks short "beta", then beta@host1 asks short "alpha".
    let (st_ab, _, body_ab) = api_req(
        &app,
        "POST",
        "/api/peers/ask",
        &tok_a,
        &[],
        Some(json!({
            "from": "alpha@host1",
            "to": "beta",
            "text": "first hop",
            "correlation_id": "w5b-hop-ab",
            "timeout_ms": 5000,
            "wait": false
        })),
    )
    .await;
    assert_eq!(st_ab, StatusCode::ACCEPTED, "expected 202: {body_ab}");

    let (st_ba, _, body_ba) = api_req(
        &app,
        "POST",
        "/api/peers/ask",
        &tok_b,
        &[],
        Some(json!({
            "from": "beta@host1",
            "to": "alpha",
            "text": "cycle hop",
            "correlation_id": "w5b-hop-ba",
            "timeout_ms": 5000,
            "wait": false
        })),
    )
    .await;
    assert_eq!(st_ba, StatusCode::CONFLICT, "expected 409: {body_ba}");
    assert_eq!(body_ba["code"], "wait_cycle_detected");
    assert_eq!(
        body_ba["cycle"],
        json!(["beta@host1", "alpha@host1", "beta@host1"])
    );
}
