use postbox_artifacts::bundle::BundleFile;
use postbox_artifacts::scanner::PublishPolicy;
use postbox_artifacts::{AnchorKind, ArtifactKind};
use postbox_core::{Config, Principal};

use crate::Store;

use super::*;

#[test]
fn report_read_migration_backfills_only_the_revisions_present_at_upgrade() {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    migrate(&db).unwrap();
    db.execute_batch(
        "DROP TABLE IF EXISTS artifact_reads;
         INSERT INTO artifacts(id, slug, title, kind, current_rev, author, via, created_at, updated_at)
         VALUES ('a', 'a', 'A', 'markdown', 3, 'worker', 'agent', 1, 1),
                ('b', 'b', 'B', 'html', 1, 'worker', 'agent', 2, 2);",
    ).unwrap();
    migrate(&db).unwrap();
    db.execute_batch(
        "UPDATE artifacts SET current_rev = 4 WHERE id = 'a';
         INSERT INTO artifacts(id, slug, title, kind, current_rev, author, via, created_at, updated_at)
         VALUES ('c', 'c', 'C', 'markdown', 1, 'worker', 'agent', 3, 3);",
    ).unwrap();
    migrate(&db).unwrap();
    let mut stmt = db.prepare("SELECT artifact_id, artifact_rev FROM artifact_reads ORDER BY artifact_id").unwrap();
    let markers = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?)))
        .unwrap().collect::<Result<Vec<_>, _>>().unwrap();
    assert_eq!(markers, vec![("a".into(), 3), ("b".into(), 1)]);
}

/// Tables of the release before artifact files, as that release created them.
const PREVIOUS_ARTIFACT_TABLES: &str = "
CREATE TABLE artifacts (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL, title TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('markdown','html','form','diff','gallery','dashboard','motion','card')),
    private INTEGER NOT NULL DEFAULT 0, current_rev INTEGER NOT NULL DEFAULT 1,
    server_rev INTEGER NOT NULL DEFAULT 0, thread_id TEXT, author TEXT NOT NULL,
    via TEXT NOT NULL CHECK (via IN ('human','agent','public')),
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE artifact_revisions (
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    rev INTEGER NOT NULL, title TEXT NOT NULL, body_text TEXT NOT NULL, payload_json TEXT NOT NULL,
    rendered_html TEXT, content_hash TEXT NOT NULL, author TEXT NOT NULL,
    via TEXT NOT NULL CHECK (via IN ('human','agent','public')),
    created_at INTEGER NOT NULL, private INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (artifact_id, rev)
);";

/// Write of the previous release: it names its columns, and it knows no file tables.
const PREVIOUS_REVISION_INSERT: &str =
    "INSERT INTO artifact_revisions(artifact_id, rev, title, body_text, payload_json, rendered_html, content_hash, author, via, created_at, private)
     VALUES(?1, ?2, 'Old', 'body', '{}', '<p>body</p>', 'h', 'worker', 'agent', 1, 1)";

#[test]
fn inline_html_rejects_case_and_folder_collisions_with_index_html() {
    let input = PublishArtifactInput {
        artifact_id: None, slug: "page".into(), title: "Page".into(),
        kind: ArtifactKind::Html, body: Some("<p>Page</p>".into()), payload: None,
        thread_id: None, create_thread: false, thread_slug: None,
        initial_phase: Default::default(), policy: PublishPolicy::default(),
        custom_infra_patterns: vec![],
    };
    let prepare = |paths: &[&str]| {
        let files = paths.iter().map(|path| BundleFile {
            path: (*path).into(), sha256: "ab".repeat(32), size: 1, mime: "text/plain".into(),
        }).collect();
        let bundle = BundleInput { files, ..Default::default() };
        content::prepare_artifact_content("page", 1, "worker", &input, &bundle)
    };
    for path in ["INDEX.HTML", "Index.html", "index.html/a.js", "INDEX.HTML/a.js"] {
        assert!(matches!(prepare(&[path]), Err(ArtifactStoreError::Artifact(_))), "{path}");
    }
    for paths in [["Docs", "docs/a.txt"], ["A", "a"], ["a", "a"], ["a", "../b"]] {
        assert!(matches!(prepare(&paths), Err(ArtifactStoreError::Artifact(_))), "{paths:?}");
    }
    let page = prepare(&["sub/index.html", "index.html.bak"]).unwrap();
    assert_eq!(page.entry.as_deref(), Some("index.html"));
}

#[test]
fn files_migration_keeps_old_rows_and_lets_the_previous_release_write() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("postbox.db");
    let old = rusqlite::Connection::open(&path).unwrap();
    old.execute_batch(PREVIOUS_ARTIFACT_TABLES).unwrap();
    old.execute_batch(
        "INSERT INTO artifacts(id, slug, title, kind, author, via, created_at, updated_at)
         VALUES ('a', 'a', 'A', 'html', 'worker', 'agent', 1, 1);",
    ).unwrap();
    old.execute(PREVIOUS_REVISION_INSERT, rusqlite::params!["a", 1]).unwrap();
    drop(old);

    let agent = Principal::Agent { id: "worker".into() };
    let publish = |store: &mut Store, artifact_id: Option<&str>, kind, body: Option<&str>, files: &[BundleFile]| {
        let input = PublishArtifactInput {
            artifact_id: artifact_id.map(String::from),
            slug: "s".into(),
            title: "T".into(),
            kind,
            body: body.map(String::from),
            payload: None,
            thread_id: None,
            create_thread: false,
            thread_slug: None,
            initial_phase: Default::default(),
            policy: PublishPolicy::default(),
            custom_infra_patterns: vec![],
        };
        let bundle = BundleInput { files: files.to_vec(), ..Default::default() };
        store.publish_bundle(input, bundle, &agent, 5)
    };
    let mut store = Store::open(&path, Config::default()).unwrap();
    drop(Store::open(&path, Config::default()).unwrap());
    let kept = store.get_artifact("a", None).unwrap();
    assert_eq!((kept.revision.kind, kept.revision.body_text.as_str()), (ArtifactKind::Html, "body"));

    let sha256 = "ab".repeat(32);
    let file = BundleFile { path: "m.glb".into(), sha256: sha256.clone(), size: 4, mime: "model/gltf-binary".into() };
    let files = std::slice::from_ref(&file);
    let refused = publish(&mut store, None, ArtifactKind::Files, None, files);
    assert!(matches!(refused, Err(ArtifactStoreError::MissingBlobs(m)) if m == [sha256.clone()]));
    assert_eq!(store.list_artifacts(None, true, 10).unwrap().len(), 1, "a refusal leaves no row");
    store.record_blob(&sha256, BlobRecord { size: 4, crc32: 1 }, 5).unwrap();
    let fresh = publish(&mut store, None, ArtifactKind::Files, None, files).unwrap().artifact;
    publish(&mut store, Some("a"), ArtifactKind::Files, None, files).unwrap();
    let first = store.get_artifact("a", Some(1)).unwrap().revision;
    assert_eq!((first.kind, first.rendered_html.is_some()), (ArtifactKind::Html, true));
    drop(store);

    // The previous release reads only kinds that it knows, and its constraints still hold.
    let old = rusqlite::Connection::open(&path).unwrap();
    old.pragma_update(None, "foreign_keys", true).unwrap();
    let kinds: Vec<String> = old
        .prepare("SELECT kind FROM artifacts ORDER BY id").unwrap()
        .query_map([], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
    assert_eq!(kinds, ["markdown", "markdown"]);
    let shown: String = old
        .query_row("SELECT rendered_html FROM artifact_revisions WHERE artifact_id = ?1", [&fresh.id], |r| r.get(0))
        .unwrap();
    assert!(shown.contains("m.glb"));
    old.execute(PREVIOUS_REVISION_INSERT, rusqlite::params![fresh.id, 2]).unwrap();
    old.execute("UPDATE artifacts SET current_rev = 2 WHERE id = ?1", [&fresh.id]).unwrap();
    assert!(old.execute("DELETE FROM blobs", []).is_err(), "a blob in use cannot go away");
    old.execute("DELETE FROM artifacts WHERE id = 'a'", []).unwrap();
    assert!(old.query_row("PRAGMA foreign_key_check", [], |_| Ok(())).is_err(), "no broken reference");
    drop(old);

    let store = Store::open(&path, Config::default()).unwrap();
    let back = store.get_artifact(&fresh.id, None).unwrap();
    assert_eq!((back.artifact.kind, back.revision.kind), (ArtifactKind::Markdown, ArtifactKind::Markdown));
    assert_eq!(store.get_artifact(&fresh.id, Some(1)).unwrap().revision.kind, ArtifactKind::Files);
    assert_eq!(store.revision_files(&fresh.id, 1).unwrap(), files);
    assert!(store.revision_files("a", 2).unwrap().is_empty());
}

#[test]
fn migration_keeps_legacy_answer_keys_and_wire_shape() {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    db.execute_batch(
        r#"CREATE TABLE artifact_form_answers (
            id INTEGER PRIMARY KEY, artifact_id TEXT, artifact_rev INTEGER, server_rev INTEGER,
            via TEXT, principal_id TEXT, answers_json TEXT, created_at INTEGER
        );
        INSERT INTO artifact_form_answers VALUES
            (1, 'form', 1, 1, 'human', 'owner', '{"feedback":"old field","unanswered":false}', 10);"#,
    ).unwrap();
    migrate(&db).unwrap();
    migrate(&db).unwrap();
    let old = db.query_row("SELECT * FROM artifact_form_answers", [], StoredFormAnswer::from_row).unwrap();
    let wire = serde_json::to_value(&old).unwrap();
    assert_eq!(wire["answers"], serde_json::json!({"feedback":"old field", "unanswered":false}));
    assert!(wire.get("feedback").is_none());
    assert!(wire.get("unanswered").is_none());
    serde_json::from_value::<StoredFormAnswer>(wire).unwrap();
}

#[test]
fn property_push_reservations_follow_the_current_form_across_edits_and_restores() {
    use std::collections::HashSet;

    use crate::DeliveryStage;
    use postbox_core::ThreadState;
    use rand::{rngs::StdRng, Rng, SeedableRng};

    let mut rng = StdRng::seed_from_u64(0x5055_5348);
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent = Principal::Agent { id: "worker".into() };
    let human = Principal::Human { id: "owner".into() };
    let (token, _) = store.issue_scoped_token("human", "owner", "web", 1).unwrap();
    for endpoint in ["https://example.org/one", "https://example.org/two"] {
        store.upsert_push_subscription(endpoint, "point", "auth", None, &token, 1).unwrap();
    }
    let tid = store.create_thread("task", "Task", ThreadState::Inbox, [], 1).unwrap().id;
    let mut published = Vec::new();
    let mut trashed = Vec::new();
    let mut seen = HashSet::new();
    let mut last = None;
    for step in 0..150 {
        let at = 1 + step / 4; // Same-second mutations must not alias a different request.
        let action = rng.random_range(0..7);
        let index = rng.random_range(0..published.len().max(1));
        match action {
            0 if !published.is_empty() => {
                let id: String = published.swap_remove(index);
                store.trash_artifact(&id, "owner", at, 3600).unwrap();
                trashed.push(id);
            }
            1 if !trashed.is_empty() => {
                let id = trashed.pop().unwrap();
                store.restore_artifact(&id, "owner", at).unwrap();
                published.push(id);
            }
            2 if !published.is_empty() => {
                let id = &published[index];
                let form = store.get_artifact(id, None).unwrap().artifact;
                let answers = [("go".into(), serde_json::json!(true))].into();
                store.submit_form_answer(id, form.server_rev, Some(form.current_rev), answers, &human, at).unwrap();
            }
            3 => {
                store.append_message(&tid, &agent, "comment", "Update", at).unwrap();
            }
            _ => {
                let artifact_id = if action == 4 { published.get(index).cloned() } else { None };
                let input = PublishArtifactInput {
                    artifact_id,
                    slug: "form".into(),
                    title: "Question".into(),
                    kind: ArtifactKind::Form,
                    body: None,
                    payload: Some(serde_json::json!({
                        "fields":[{"id":"go", "type":"confirm", "label":"Go?"}]
                    })),
                    thread_id: Some(tid.clone()),
                    create_thread: false,
                    thread_slug: None,
                    initial_phase: Default::default(),
                    policy: PublishPolicy::default(),
                    custom_infra_patterns: vec![],
                };
                let form = store.publish_artifact(input, &agent, at).unwrap().artifact;
                if form.current_rev == 1 {
                    published.push(form.id);
                }
            }
        }
        let thread = store.get_thread(&tid).unwrap();
        let current = thread.delivery.filter(|d| {
            d.stage == DeliveryStage::WaitingHuman && Some(&d.artifact_id) == thread.artifact_id.as_ref()
        }).map(|d| (d.artifact_id, d.server_rev));
        if let Some((version, job)) = &last {
            assert_eq!(store.push_target(job).unwrap().is_some(), current.as_ref() == Some(version));
        }
        let fresh = current.as_ref().is_some_and(|version| seen.insert(version.clone()));
        let jobs = store.reserve_pushes(&tid, "owner").unwrap();
        assert_eq!(jobs.len(), if fresh { 2 } else { 0 }, "step {step}");
        if let Some(job) = jobs.first() {
            assert_ne!(job.subscription_id, jobs[1].subscription_id);
            last = Some((current.unwrap(), job.clone()));
        }
        assert!(store.reserve_pushes(&tid, "owner").unwrap().is_empty());
    }
}

#[test]
fn legacy_html_renders_again_from_immutable_source_on_every_read_path() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let source = "<!doctype html><style>main{color:red}</style><main><svg><circle r='3'/></svg></main><script>probe()</script>";
    let input = PublishArtifactInput {
        artifact_id: None,
        slug: "prototype".into(),
        title: "Prototype".into(),
        kind: ArtifactKind::Html,
        body: Some(source.into()),
        payload: None,
        thread_id: None,
        create_thread: false,
        thread_slug: None,
        initial_phase: Default::default(),
        policy: PublishPolicy::default(),
        custom_infra_patterns: vec![],
    };
    let agent = Principal::Agent { id: "worker".into() };
    let published = store.publish_artifact(input, &agent, 42).unwrap();
    let id = &published.artifact.id;
    let legacy = postbox_artifacts::markdown::sanitize_html(source);
    assert!(!legacy.contains("<style") && !legacy.contains("<svg"));
    store.conn.execute(
        "UPDATE artifact_revisions SET rendered_html = ? WHERE artifact_id = ?",
        (&legacy, id),
    ).unwrap();
    for revision in [
        store.get_artifact(id, None).unwrap().revision,
        store.get_artifact(id, Some(1)).unwrap().revision,
        store.list_artifact_revisions(id).unwrap().remove(0),
    ] {
        let html = revision.rendered_html.as_deref().unwrap();
        assert!(html.contains("<style>main{color:red}</style>"), "{html}");
        assert!(html.contains("<svg>"), "{html}");
        assert!(!html.contains("probe()"));
        assert_eq!(revision.body_text, source);
        assert_eq!(revision.content_hash, published.revision.content_hash);
        assert_eq!(revision.rendered_html, published.revision.rendered_html);
        assert_eq!((revision.rev, revision.created_at), (1, 42));
    }
}

#[test]
fn immutable_revisions_comments_fts_and_push_subscriptions_round_trip() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = Principal::Human { id: "owner".into() };
    let agent = Principal::Agent { id: "a1".into() };

    let rev1 = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "bench-report".into(),
                title: "Latency report".into(),
                kind: ArtifactKind::Markdown,
                body: Some("# Summary\nMeasured p99 at 12ms.".into()),
                payload: None,
                thread_id: None,
                create_thread: false,
                thread_slug: None,
                initial_phase: Default::default(),
                policy: PublishPolicy::default(),
                custom_infra_patterns: vec![],
            },
            &agent,
            100,
        )
        .unwrap();
    assert_eq!(rev1.artifact.current_rev, 1);

    let rev2 = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: Some(rev1.artifact.id.clone()),
                slug: "bench-report".into(),
                title: "Latency report v2".into(),
                kind: ArtifactKind::Markdown,
                body: Some("# Updated\nMeasured p99 at 8ms.".into()),
                payload: None,
                thread_id: None,
                create_thread: false,
                thread_slug: None,
                initial_phase: Default::default(),
                policy: PublishPolicy::default(),
                custom_infra_patterns: vec![],
            },
            &agent,
            110,
        )
        .unwrap();
    assert_eq!(rev2.artifact.current_rev, 2);

    let all_revs = store.list_artifact_revisions(&rev1.artifact.id).unwrap();
    assert_eq!(all_revs.len(), 2);
    assert!(all_revs[0].body_text.contains("12ms"));
    assert!(all_revs[1].body_text.contains("8ms"));

    store
        .add_artifact_comment(
            AddCommentInput {
                artifact_id: &rev1.artifact.id,
                anchor_kind: AnchorKind::Heading,
                anchor_target: "updated",
                body: "Verified quantum_flux_calibration regression fix",
                allow_infra: false,
            },
            &human,
            120,
        )
        .unwrap();

    let pub_hits = store
        .search_artifacts("quantum_flux_calibration", false, 10)
        .unwrap();
    assert!(pub_hits.is_empty());

    let hits = store
        .search_artifacts("quantum_flux_calibration", true, 10)
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].source_kind, "comment");

    let token = |store: &mut Store, principal: &Principal| {
        let raw = store.issue_token(principal, "browser", 129).unwrap();
        store.authenticate_scoped(&raw).unwrap()
    };
    let owner = token(&mut store, &human);
    let worker = token(&mut store, &agent);
    let sub = store
        .upsert_push_subscription(
            "https://push.example.org/sub/1",
            "p256dh-key",
            "auth-secret",
            Some("PostboxTest/1.0"),
            &owner,
            130,
        )
        .unwrap();
    assert!(matches!(
        store.delete_push_subscription(&sub.id, &worker),
        Err(ArtifactStoreError::Forbidden(_))
    ));
    let other = token(&mut store, &Principal::Human { id: "other".into() });
    assert!(matches!(
        store.upsert_push_subscription(&sub.endpoint, "other", "other", None, &other, 131),
        Err(ArtifactStoreError::Forbidden(_))
    ));
    assert!(matches!(
        store.delete_push_subscription(&sub.id, &other),
        Err(ArtifactStoreError::Forbidden(_))
    ));
    assert!(matches!(
        store.upsert_push_subscription(&sub.endpoint, "agent", "agent", None, &worker, 132),
        Err(ArtifactStoreError::Forbidden(_))
    ));
    store.delete_push_subscription(&sub.id, &owner).unwrap();
}

fn legacy_artifact_db() -> rusqlite::Connection {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch(
        r#"
        PRAGMA foreign_keys = ON;
        CREATE TABLE artifacts (
            id TEXT PRIMARY KEY,
            slug TEXT NOT NULL,
            title TEXT NOT NULL,
            kind TEXT NOT NULL,
            private INTEGER NOT NULL DEFAULT 0,
            current_rev INTEGER NOT NULL DEFAULT 1,
            server_rev INTEGER NOT NULL DEFAULT 0,
            thread_id TEXT,
            author TEXT NOT NULL,
            via TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE artifact_revisions (
            artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
            rev INTEGER NOT NULL,
            title TEXT NOT NULL,
            body_text TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            rendered_html TEXT,
            content_hash TEXT NOT NULL,
            author TEXT NOT NULL,
            via TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (artifact_id, rev)
        );
        CREATE TABLE artifact_hunk_reviews (
            artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
            hunk_id TEXT NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('pending','accepted','rejected')),
            note TEXT,
            via TEXT NOT NULL CHECK (via = 'human'),
            principal_id TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (artifact_id, hunk_id)
        );
        CREATE TABLE artifact_gallery_decisions (
            artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
            item_id TEXT NOT NULL,
            decision TEXT NOT NULL CHECK (decision IN ('unreviewed','picked','removed')),
            via TEXT NOT NULL CHECK (via = 'human'),
            principal_id TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (artifact_id, item_id)
        );
        INSERT INTO artifacts VALUES ('a-priv','p','Priv','diff',1,2,0,NULL,'owner','human',1,2);
        INSERT INTO artifact_revisions VALUES ('a-priv',1,'Priv','body','{}',NULL,'h1','owner','human',1);
        INSERT INTO artifact_hunk_reviews VALUES ('a-priv','f0-h0','accepted','ok','human','owner',2);
        INSERT INTO artifacts VALUES ('a-gal','g','Gal','gallery',0,3,0,NULL,'owner','human',1,3);
        INSERT INTO artifact_revisions VALUES ('a-gal',1,'Gal','','{}',NULL,'h2','owner','human',1);
        INSERT INTO artifact_gallery_decisions VALUES ('a-gal','shot-0','picked','human','owner',3);
        "#,
    )
    .unwrap();

    conn
}

#[test]
fn artifact_schema_migrations_use_begin_immediate_and_rollback_cleanly() {
    use crate::tests::{assert_in_immediate, trace_migration};
    let conn = legacy_artifact_db();
    conn.execute_batch(
        "CREATE TABLE artifact_form_answers(id INTEGER PRIMARY KEY, artifact_id TEXT, server_rev INTEGER);
         CREATE TABLE push_subscriptions(id TEXT PRIMARY KEY);
         CREATE TRIGGER fail_private BEFORE UPDATE ON artifact_revisions
         BEGIN SELECT RAISE(ABORT, 'boom'); END;",
    ).unwrap();
    let sql = trace_migration(&conn, || {
        assert!(schema::migrate(&conn).unwrap_err().to_string().contains("boom"));
    });
    assert!(!schema::table_has_column(&conn, "artifact_revisions", "private").unwrap());
    for prefix in [
        "ALTER TABLE ARTIFACTS ADD COLUMN SESSION",
        "ALTER TABLE ARTIFACT_FORM_ANSWERS ADD COLUMN FEEDBACK",
        "ALTER TABLE ARTIFACT_FORM_ANSWERS ADD COLUMN UNANSWERED_JSON",
        "ALTER TABLE PUSH_SUBSCRIPTIONS ADD COLUMN TOKEN_ID",
        "ALTER TABLE ARTIFACT_REVISIONS ADD COLUMN PRIVATE",
    ] {
        assert_in_immediate(&sql, prefix);
    }
    conn.execute_batch(
        "DROP TRIGGER fail_private;
         PRAGMA ignore_check_constraints = ON;
         UPDATE artifact_hunk_reviews SET state = 'invalid';
         PRAGMA ignore_check_constraints = OFF;",
    ).unwrap();
    let sql = trace_migration(&conn, || {
        assert!(schema::migrate(&conn).unwrap_err().to_string().contains("CHECK constraint"));
    });
    assert_in_immediate(&sql, "INSERT INTO ARTIFACT_HUNK_REVIEWS_V2");
    assert!(!schema::table_has_column(&conn, "artifact_hunk_reviews", "artifact_rev").unwrap());
    assert!(!schema::table_has_column(&conn, "artifact_hunk_reviews_v2", "artifact_rev").unwrap());
    conn.execute_batch("UPDATE artifact_hunk_reviews SET state = 'accepted'").unwrap();
    let sql = trace_migration(&conn, || schema::migrate(&conn).unwrap());
    assert_in_immediate(&sql, "DROP TABLE ARTIFACT_HUNK_REVIEWS");
    assert_in_immediate(&sql, "DROP TABLE ARTIFACT_GALLERY_DECISIONS");
}

#[test]
fn migrates_legacy_artifact_schema_preserving_privacy_and_rev_bound_reviews() {
    let conn = legacy_artifact_db();
    // Run migration twice to confirm idempotency.
    super::schema::migrate(&conn).unwrap();
    super::schema::migrate(&conn).unwrap();

    let priv_flag: i64 = conn
        .query_row(
            "SELECT private FROM artifact_revisions WHERE artifact_id = 'a-priv' AND rev = 1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(priv_flag, 1);

    let gal_priv_flag: i64 = conn
        .query_row(
            "SELECT private FROM artifact_revisions WHERE artifact_id = 'a-gal' AND rev = 1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(gal_priv_flag, 0);

    let hunk_rev: i64 = conn
        .query_row(
            "SELECT artifact_rev FROM artifact_hunk_reviews WHERE artifact_id = 'a-priv' AND hunk_id = 'f0-h0'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(hunk_rev, 2);

    let gal_rev: i64 = conn
        .query_row(
            "SELECT artifact_rev FROM artifact_gallery_decisions WHERE artifact_id = 'a-gal' AND item_id = 'shot-0'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(gal_rev, 3);
}

#[test]
fn agent_with_same_id_as_human_cannot_republish_human_artifact() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = Principal::Human { id: "owner".into() };
    let spoofed_agent = Principal::Agent { id: "owner".into() };

    let rev1 = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "human-doc".into(),
                title: "Human doc".into(),
                kind: ArtifactKind::Markdown,
                body: Some("authored by human".into()),
                payload: None,
                thread_id: None,
                create_thread: false,
                thread_slug: None,
                initial_phase: Default::default(),
                policy: PublishPolicy {
                    private: true,
                    allow_infra: false,
                },
                custom_infra_patterns: vec![],
            },
            &human,
            100,
        )
        .unwrap();

    let err = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: Some(rev1.artifact.id),
                slug: "human-doc".into(),
                title: "Spoofed".into(),
                kind: ArtifactKind::Markdown,
                body: Some("spoof".into()),
                payload: None,
                thread_id: None,
                create_thread: false,
                thread_slug: None,
                initial_phase: Default::default(),
                policy: PublishPolicy {
                    private: true,
                    allow_infra: false,
                },
                custom_infra_patterns: vec![],
            },
            &spoofed_agent,
            110,
        )
        .unwrap_err();
    assert!(matches!(err, ArtifactStoreError::Forbidden(_)));
}

#[test]
fn atomic_create_thread_leaves_zero_orphan_threads_on_scanner_or_validation_failure() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent = Principal::Agent {
        id: "agent-server::crucible@host".into(),
    };

    // 1. Secret refusal must create zero threads.
    let synthetic_token = format!("{}{}", "ghp_", "0123456789abcdef0123456789abcdef0123");
    let secret_err = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "bad-secret-form".into(),
                title: "Leaky form".into(),
                kind: ArtifactKind::Form,
                body: None,
                payload: Some(serde_json::json!({
                    "description": format!("token {synthetic_token}"),
                    "fields": [{ "id": "ok", "type": "confirm", "label": "Proceed?" }]
                })),
                thread_id: None,
                create_thread: true,
                thread_slug: Some("leaky-form-slug".into()),
                initial_phase: Default::default(),
                policy: PublishPolicy::default(),
                custom_infra_patterns: vec![],
            },
            &agent,
            100,
        )
        .unwrap_err();
    assert!(matches!(secret_err, ArtifactStoreError::ScanRefused { .. }));
    assert!(
        store.list_threads(None).unwrap().is_empty(),
        "rejected secret publish must not leave an orphan thread"
    );

    // 2. Invalid form schema must create zero threads.
    let bad_form_err = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "bad-schema-form".into(),
                title: "Broken form".into(),
                kind: ArtifactKind::Form,
                body: None,
                payload: Some(serde_json::json!({ "fields": [] })),
                thread_id: None,
                create_thread: true,
                thread_slug: Some("broken-form-slug".into()),
                initial_phase: Default::default(),
                policy: PublishPolicy::default(),
                custom_infra_patterns: vec![],
            },
            &agent,
            101,
        )
        .unwrap_err();
    assert!(matches!(bad_form_err, ArtifactStoreError::Artifact(_)));
    assert!(
        store.list_threads(None).unwrap().is_empty(),
        "invalid form publish must not leave an orphan thread"
    );

    // 3. Valid form with create_thread=true creates thread + artifact + delivery atomically.
    let ok = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "valid-form".into(),
                title: "Approve soak".into(),
                kind: ArtifactKind::Form,
                body: None,
                payload: Some(serde_json::json!({
                    "fields": [{ "id": "ok", "type": "confirm", "label": "Run soak?" }]
                })),
                thread_id: None,
                create_thread: true,
                thread_slug: Some("approve-soak-slug".into()),
                initial_phase: Default::default(),
                policy: PublishPolicy::default(),
                custom_infra_patterns: vec![],
            },
            &agent,
            102,
        )
        .unwrap();
    let tid = ok
        .artifact
        .thread_id
        .as_deref()
        .expect("atomic publish must populate thread_id");
    let threads = store.list_threads(None).unwrap();
    assert_eq!(threads.len(), 1);
    assert_eq!(threads[0].id, tid);
    assert_eq!(threads[0].slug, "approve-soak-slug");
    assert_eq!(threads[0].artifact_id.as_deref(), Some(ok.artifact.id.as_str()));
    assert_eq!(
        threads[0].delivery.as_ref().map(|d| d.stage.as_str()),
        Some("waiting_human")
    );

    // 4. Report with initial_phase=Inbox creates an Inbox thread without an approval gate.
    let report = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "nightly-audit".into(),
                title: "Nightly audit".into(),
                kind: ArtifactKind::Markdown,
                body: Some("# Nightly Audit\nAll green.".into()),
                payload: None,
                thread_id: None,
                create_thread: true,
                thread_slug: Some("nightly-audit".into()),
                initial_phase: super::types::InitialThreadPhase::Inbox,
                policy: PublishPolicy::default(),
                custom_infra_patterns: vec![],
            },
            &agent,
            103,
        )
        .unwrap();
    let report_tid = report.artifact.thread_id.as_deref().unwrap();
    let report_thread = store.get_thread(report_tid).unwrap();
    assert!(matches!(
        report_thread.record.state,
        postbox_core::ThreadState::Inbox
    ));
    assert!(!report_thread.record.approval.pending);
    assert!(report_thread.delivery.is_none());
}

#[test]
fn r1_m1_expired_human_token_cannot_enroll_or_receive_push_jobs() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let now = crate::current_unix_secs();
    let (expired_tok, _) = store
        .issue_scoped_token_with_expiry(
            "human",
            "owner",
            "expired-push",
            now.saturating_sub(120),
            Some(now.saturating_sub(5)),
        )
        .unwrap();
    assert!(
        matches!(
            store.upsert_push_subscription(
                "https://push.example.org/sub/expired",
                "p256dh-key",
                "auth-secret",
                None,
                &expired_tok,
                now,
            ),
            Err(ArtifactStoreError::Forbidden(_))
        ),
        "M1: expired human token must not enroll push subscription"
    );

    let (live_tok, _) = store
        .issue_scoped_token_with_expiry("human", "owner", "live-push", now, Some(now + 3600))
        .unwrap();
    let sub = store
        .upsert_push_subscription(
            "https://push.example.org/sub/live",
            "p256dh-key",
            "auth-secret",
            None,
            &live_tok,
            now,
        )
        .unwrap();

    let agent = Principal::Agent { id: "worker".into() };
    let t1 = store
        .create_thread("push-exp-1", "Push Exp 1", Store::target_any(), [], now)
        .unwrap();
    store
        .apply_command(
            &t1.id,
            &postbox_core::Command::AgentClaim { agent: "worker".into() },
            &agent,
            now,
        )
        .unwrap();
    store
        .apply_command(
            &t1.id,
            &postbox_core::Command::AgentAskHuman { agent: "worker".into() },
            &agent,
            now,
        )
        .unwrap();
    let jobs = store.reserve_pushes(&t1.id, "owner").unwrap();
    assert_eq!(jobs.len(), 1);
    assert!(store.push_target(&jobs[0]).unwrap().is_some());

    // Expire the backing human token without revoking it.
    store
        .conn
        .execute(
            "UPDATE tokens SET expires_at = ?1 WHERE id = ?2",
            rusqlite::params![now.saturating_sub(5) as i64, live_tok.id],
        )
        .unwrap();

    assert!(
        store.push_target(&jobs[0]).unwrap().is_none(),
        "M1: push_target must return None once backing token expires"
    );

    let t2 = store
        .create_thread("push-exp-2", "Push Exp 2", Store::target_any(), [], now)
        .unwrap();
    store
        .apply_command(
            &t2.id,
            &postbox_core::Command::AgentClaim { agent: "worker".into() },
            &agent,
            now,
        )
        .unwrap();
    store
        .apply_command(
            &t2.id,
            &postbox_core::Command::AgentAskHuman { agent: "worker".into() },
            &agent,
            now,
        )
        .unwrap();
    assert!(
        store.reserve_pushes(&t2.id, "owner").unwrap().is_empty(),
        "M1: reserve_pushes must not reserve jobs for expired human tokens"
    );

    let mut expired_live = live_tok.clone();
    expired_live.expires_at = Some(now.saturating_sub(5));
    assert!(
        matches!(
            store.delete_push_subscription(&sub.id, &expired_live),
            Err(ArtifactStoreError::Forbidden(_))
        ),
        "M1: expired human token must not delete push subscriptions"
    );
}

#[test]
fn pb_m3_publish_scans_and_prepares_before_begin_immediate() {
    use rusqlite::trace::{TraceEvent, TraceEventCodes};

    thread_local! {
        static TRACE_SQL: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
    }
    fn record_sql(event: TraceEvent<'_>) {
        if let TraceEvent::Stmt(_, sql) = event {
            TRACE_SQL.with_borrow_mut(|log| {
                log.push(sql.trim().trim_end_matches(';').to_ascii_uppercase());
            });
        }
    }
    fn trace_store(store: &mut Store, run: impl FnOnce(&mut Store)) -> Vec<String> {
        TRACE_SQL.with_borrow_mut(Vec::clear);
        store
            .conn
            .trace_v2(TraceEventCodes::SQLITE_TRACE_STMT, Some(record_sql));
        run(store);
        store.conn.trace_v2(TraceEventCodes::empty(), None);
        TRACE_SQL.take()
    }

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent = Principal::Agent {
        id: "worker".into(),
    };
    let secret_val = format!("{}{}", "Sup3rS3c", "ret99");

    // 1. Scanner refusal (PrivateInfra on public HTML) must never open BEGIN IMMEDIATE.
    let sql = trace_store(&mut store, |store| {
        let err = store
            .publish_artifact(
                PublishArtifactInput {
                    artifact_id: None,
                    slug: "pub-ip".into(),
                    title: "Public IP leak".into(),
                    kind: ArtifactKind::Html,
                    body: Some("<p>host 192.168.42.10</p>".into()),
                    payload: None,
                    thread_id: None,
                    create_thread: false,
                    thread_slug: None,
                    initial_phase: Default::default(),
                    policy: PublishPolicy {
                        private: false,
                        allow_infra: false,
                    },
                    custom_infra_patterns: vec![],
                },
                &agent,
                100,
            )
            .unwrap_err();
        assert!(matches!(err, ArtifactStoreError::ScanRefused { .. }));
    });
    assert!(
        !sql.iter().any(|s| s.starts_with("BEGIN")),
        "PB-M3: scan refusal must never open BEGIN IMMEDIATE, saw SQL: {sql:?}"
    );

    // 2. Secret refusal must never open BEGIN IMMEDIATE.
    let sql = trace_store(&mut store, |store| {
        let err = store
            .publish_artifact(
                PublishArtifactInput {
                    artifact_id: None,
                    slug: "secret-doc".into(),
                    title: "Secret doc".into(),
                    kind: ArtifactKind::Markdown,
                    body: Some(format!("db_password = \"{secret_val}\"")),
                    payload: None,
                    thread_id: None,
                    create_thread: false,
                    thread_slug: None,
                    initial_phase: Default::default(),
                    policy: PublishPolicy::default(),
                    custom_infra_patterns: vec![],
                },
                &agent,
                101,
            )
            .unwrap_err();
        assert!(matches!(
            err,
            ArtifactStoreError::ScanRefused {
                secret_blocked: true,
                ..
            }
        ));
    });
    assert!(
        !sql.iter().any(|s| s.starts_with("BEGIN")),
        "PB-M3: secret refusal must never open BEGIN IMMEDIATE, saw SQL: {sql:?}"
    );

    // 3. Content validation refusal (empty form fields) must never open BEGIN IMMEDIATE.
    let sql = trace_store(&mut store, |store| {
        let err = store
            .publish_artifact(
                PublishArtifactInput {
                    artifact_id: None,
                    slug: "bad-form".into(),
                    title: "Bad form".into(),
                    kind: ArtifactKind::Form,
                    body: None,
                    payload: Some(serde_json::json!({ "fields": [] })),
                    thread_id: None,
                    create_thread: false,
                    thread_slug: None,
                    initial_phase: Default::default(),
                    policy: PublishPolicy::default(),
                    custom_infra_patterns: vec![],
                },
                &agent,
                102,
            )
            .unwrap_err();
        assert!(matches!(err, ArtifactStoreError::Artifact(_)));
    });
    assert!(
        !sql.iter().any(|s| s.starts_with("BEGIN")),
        "PB-M3: content validation refusal must never open BEGIN IMMEDIATE, saw SQL: {sql:?}"
    );

    // 4. For a valid HTML publish, both scan_publish_input and prepare_artifact_content must
    //    complete BEFORE SQLite executes BEGIN IMMEDIATE.
    thread_local! {
        static COUNTS_AT_BEGIN: std::cell::Cell<Option<(u64, u64)>> = const { std::cell::Cell::new(None) };
    }
    fn on_sql(event: TraceEvent<'_>) {
        if let TraceEvent::Stmt(_, sql) = event
            && sql
                .trim()
                .to_ascii_uppercase()
                .starts_with("BEGIN IMMEDIATE")
        {
            COUNTS_AT_BEGIN.with(|slot| {
                if slot.get().is_none() {
                    slot.set(Some(content::test_scan_and_prepare_counts()));
                }
            });
        }
    }
    content::reset_test_scan_and_prepare_counts();
    COUNTS_AT_BEGIN.with(|slot| slot.set(None));
    store
        .conn
        .trace_v2(TraceEventCodes::SQLITE_TRACE_STMT, Some(on_sql));
    let published = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "valid-html".into(),
                title: "Valid HTML".into(),
                kind: ArtifactKind::Html,
                body: Some(
                    "<!doctype html><style>p{color:green}</style><p>Safe</p><script>x()</script>"
                        .into(),
                ),
                payload: None,
                thread_id: None,
                create_thread: false,
                thread_slug: None,
                initial_phase: Default::default(),
                policy: PublishPolicy::default(),
                custom_infra_patterns: vec![],
            },
            &agent,
            103,
        )
        .unwrap();
    store.conn.trace_v2(TraceEventCodes::empty(), None);
    let at_begin = COUNTS_AT_BEGIN
        .with(std::cell::Cell::get)
        .expect("valid publish must execute BEGIN IMMEDIATE");
    assert_eq!(
        at_begin,
        (1, 1),
        "PB-M3: scan_publish_input and prepare_artifact_content must complete before BEGIN IMMEDIATE, got counts {at_begin:?}"
    );
    assert!(
        published
            .revision
            .rendered_html
            .as_deref()
            .is_some_and(|h| h.contains("<style>p{color:green}</style>") && !h.contains("script")),
        "HTML sanitization output must remain intact"
    );
}

#[test]
fn revision_clear_approval_clamps_u64_max_timestamp() {
    use postbox_core::Command;
    use rusqlite::params;

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let agent = Principal::Agent {
        id: "agent-clamp".into(),
    };
    let human = Principal::Human {
        id: "owner".into(),
    };
    let tid = store
        .create_thread("clamp-rev", "Clamp rev", Store::target_any(), [], 10)
        .unwrap()
        .id;
    store
        .apply_command(
            &tid,
            &Command::AgentClaim {
                agent: "agent-clamp".into(),
            },
            &agent,
            11,
        )
        .unwrap();
    store
        .apply_command(
            &tid,
            &Command::AgentAskHuman {
                agent: "agent-clamp".into(),
            },
            &agent,
            12,
        )
        .unwrap();
    store
        .apply_command(
            &tid,
            &Command::HumanApprove {
                principal: human.clone(),
            },
            &human,
            13,
        )
        .unwrap();

    let rev1 = store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: None,
                slug: "clamp-doc".into(),
                title: "Clamp doc v1".into(),
                kind: ArtifactKind::Markdown,
                body: Some("v1".into()),
                payload: None,
                thread_id: Some(tid.clone()),
                create_thread: false,
                thread_slug: None,
                initial_phase: Default::default(),
                policy: PublishPolicy::default(),
                custom_infra_patterns: vec![],
            },
            &agent,
            14,
        )
        .unwrap();

    store
        .publish_artifact(
            PublishArtifactInput {
                artifact_id: Some(rev1.artifact.id),
                slug: "clamp-doc".into(),
                title: "Clamp doc v2".into(),
                kind: ArtifactKind::Markdown,
                body: Some("v2".into()),
                payload: None,
                thread_id: Some(tid.clone()),
                create_thread: false,
                thread_slug: None,
                initial_phase: Default::default(),
                policy: PublishPolicy::default(),
                custom_infra_patterns: vec![],
            },
            &agent,
            u64::MAX,
        )
        .unwrap();

    let updated_at: i64 = store
        .conn
        .query_row(
            "SELECT updated_at FROM threads WHERE id = ?1",
            params![tid],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        updated_at,
        i64::MAX,
        "clear_thread_approval_on_tx must clamp threads.updated_at to i64::MAX"
    );

    let audit_at: i64 = store
        .conn
        .query_row(
            "SELECT at FROM audit WHERE thread_id = ?1 ORDER BY id DESC LIMIT 1",
            params![tid],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        audit_at,
        i64::MAX,
        "clear_thread_approval_on_tx must clamp audit.at to i64::MAX"
    );
}
