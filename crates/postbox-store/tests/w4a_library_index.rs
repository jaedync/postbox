//! Wave 4A TDD tests for B36 (`library_type` denormalization, partial covering indexes,
//! and SQL-pushed cursor pagination for `GET /api/library`).

use postbox_artifacts::bundle::BundleFile;
use postbox_artifacts::scanner::PublishPolicy;
use postbox_artifacts::ArtifactKind;
use postbox_core::{Config, Principal};
use postbox_store::artifacts::{
    BlobRecord, BundleInput, LibraryQuery, LibraryType, PublishArtifactInput,
};
use postbox_store::Store;

fn doc_input(slug: &str, title: &str, kind: ArtifactKind) -> PublishArtifactInput {
    PublishArtifactInput {
        artifact_id: None,
        slug: slug.into(),
        title: title.into(),
        kind,
        body: match kind {
            ArtifactKind::Markdown => Some(format!("# {title}\nbody")),
            ArtifactKind::Html => Some(format!("<p>{title}</p>")),
            ArtifactKind::Diff => Some("--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n+b\n".into()),
            _ => None,
        },
        payload: match kind {
            ArtifactKind::Form => Some(serde_json::json!({
                "fields": [{ "id": "q", "type": "text", "label": "Q" }]
            })),
            ArtifactKind::Dashboard => Some(serde_json::json!({
                "metrics": [{ "label": "m", "value": "1" }]
            })),
            ArtifactKind::Gallery => Some(serde_json::json!({
                "items": [{ "id": "i1", "title": "one", "src": "https://example.com/1.png" }]
            })),
            ArtifactKind::Card => Some(serde_json::json!({ "body": "hi" })),
            _ => None,
        },
        thread_id: None,
        create_thread: false,
        thread_slug: None,
        initial_phase: Default::default(),
        policy: PublishPolicy::default(),
        custom_infra_patterns: vec![],
    }
}

#[test]
fn b36_migration_backfills_library_type_and_explain_plan_uses_covering_indexes() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("b36_legacy.db");

    // Seed a database, then simulate a pre-B36 state by dropping the indexes & nulling library_type
    // on a legacy table snapshot before reopening with Store::open.
    let human = Principal::Human { id: "owner".into() };
    let bundle_sha = "1".repeat(64);
    {
        let mut store = Store::open(&db, Config::default()).unwrap();
        store
            .record_blob(&bundle_sha, BlobRecord { size: 128, crc32: 0 }, 100)
            .unwrap();
        store
            .publish_artifact(doc_input("md-1", "Doc One", ArtifactKind::Markdown), &human, 100)
            .unwrap();
        store
            .publish_artifact(doc_input("html-1", "Page One", ArtifactKind::Html), &human, 101)
            .unwrap();
        store
            .publish_artifact(doc_input("form-1", "Form One", ArtifactKind::Form), &human, 102)
            .unwrap();
        store
            .publish_artifact(doc_input("diff-1", "Diff One", ArtifactKind::Diff), &human, 103)
            .unwrap();
        store
            .publish_bundle(
                PublishArtifactInput {
                    artifact_id: None,
                    slug: "bundle-img".into(),
                    title: "Hero Shot".into(),
                    kind: ArtifactKind::Files,
                    body: None,
                    payload: None,
                    thread_id: None,
                    create_thread: false,
                    thread_slug: None,
                    initial_phase: Default::default(),
                    policy: PublishPolicy::default(),
                    custom_infra_patterns: vec![],
                },
                BundleInput {
                    files: vec![BundleFile {
                        path: "hero.png".into(),
                        sha256: bundle_sha.clone(),
                        size: 128,
                        mime: "image/png".into(),
                    }],
                    entry: Some("hero.png".into()),
                    search_text: String::new(),
                    warnings: Vec::new(),
                    scanner: None,
                },
                &human,
                104,
            )
            .unwrap();
    }

    // Null out library_type and drop the indexes to verify idempotent backfill on reopen.
    {
        let conn = postbox_store::rusqlite::Connection::open(&db).unwrap();
        let _ = conn.execute("UPDATE artifacts SET library_type = NULL", []);
        let _ = conn.execute("DROP INDEX IF EXISTS idx_artifacts_live_updated", []);
        let _ = conn.execute("DROP INDEX IF EXISTS idx_artifacts_live_type_updated", []);
    }

    // Reopen must backfill every NULL library_type and recreate both partial covering indexes.
    let store = Store::open(&db, Config::default()).unwrap();
    let page = store
        .library(&LibraryQuery {
            words: vec![],
            library_type: None,
            before: None,
            limit: 60,
        })
        .unwrap();
    assert_eq!(page.all, 5);
    assert_eq!(page.counts.get(&LibraryType::Document), Some(&1));
    assert_eq!(page.counts.get(&LibraryType::Page), Some(&1));
    assert_eq!(page.counts.get(&LibraryType::Form), Some(&1));
    assert_eq!(page.counts.get(&LibraryType::Diff), Some(&1));
    assert_eq!(page.counts.get(&LibraryType::Image), Some(&1));

    // Verify both covering indexes exist and EXPLAIN QUERY PLAN uses them with zero temp B-trees.
    let conn = postbox_store::rusqlite::Connection::open(&db).unwrap();
    let null_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM artifacts WHERE library_type IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(null_count, 0, "migration must backfill every library_type");

    let plan_lines = |sql: &str| -> Vec<String> {
        let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        stmt.query_map([], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };

    // 1. Unfiltered paginated page query uses idx_artifacts_live_updated with no temp B-tree sort.
    let page_plan = plan_lines(
        "SELECT a.id, a.updated_at, a.library_type
         FROM artifacts a
         LEFT JOIN threads t ON t.id = a.thread_id
         WHERE a.trashed_at IS NULL AND t.trashed_at IS NULL
           AND (a.updated_at, a.id) < (200, 'zzz')
         ORDER BY a.updated_at DESC, a.id DESC
         LIMIT 61",
    );
    assert!(
        page_plan
            .iter()
            .any(|l| l.contains("COVERING INDEX idx_artifacts_live_updated")),
        "unfiltered page query must use COVERING INDEX idx_artifacts_live_updated: {page_plan:?}"
    );
    assert!(
        !page_plan.iter().any(|l| l.contains("TEMP B-TREE")),
        "unfiltered page query must not build a temp B-tree: {page_plan:?}"
    );

    // 2. Filtered-by-type paginated page query uses idx_artifacts_live_type_updated with no temp B-tree.
    let typed_plan = plan_lines(
        "SELECT a.id, a.updated_at, a.library_type
         FROM artifacts a
         LEFT JOIN threads t ON t.id = a.thread_id
         WHERE a.trashed_at IS NULL AND t.trashed_at IS NULL
           AND a.library_type = 'image'
           AND (a.updated_at, a.id) < (200, 'zzz')
         ORDER BY a.updated_at DESC, a.id DESC
         LIMIT 61",
    );
    assert!(
        typed_plan
            .iter()
            .any(|l| l.contains("COVERING INDEX idx_artifacts_live_type_updated")),
        "type-filtered page query must use COVERING INDEX idx_artifacts_live_type_updated: {typed_plan:?}"
    );
    assert!(
        !typed_plan.iter().any(|l| l.contains("TEMP B-TREE")),
        "type-filtered page query must not build a temp B-tree: {typed_plan:?}"
    );

    // 3. Counts GROUP BY query uses COVERING INDEX idx_artifacts_live_type_updated with no temp B-tree.
    let counts_plan = plan_lines(
        "SELECT a.library_type, COUNT(*)
         FROM artifacts a
         LEFT JOIN threads t ON t.id = a.thread_id
         WHERE a.trashed_at IS NULL AND t.trashed_at IS NULL
         GROUP BY a.library_type",
    );
    assert!(
        counts_plan
            .iter()
            .any(|l| l.contains("COVERING INDEX idx_artifacts_live_type_updated")),
        "counts query must use covering index idx_artifacts_live_type_updated: {counts_plan:?}"
    );
    assert!(
        !counts_plan.iter().any(|l| l.contains("TEMP B-TREE")),
        "counts query must not build a temp B-tree: {counts_plan:?}"
    );
}

#[test]
fn b36_pushed_pagination_handles_ties_republishes_trashed_threads_and_search() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = Principal::Human { id: "owner".into() };
    let sha = "2".repeat(64);
    store
        .record_blob(&sha, BlobRecord { size: 64, crc32: 0 }, 500)
        .unwrap();

    // Publish 5 items at the exact same timestamp to test tie-breaking by id DESC.
    let mut expected_ids = Vec::new();
    for i in 0..5 {
        let res = store
            .publish_artifact(
                doc_input(&format!("tie-{i}"), &format!("Alpha Doc {i}"), ArtifactKind::Markdown),
                &human,
                500,
            )
            .unwrap();
        expected_ids.push(res.artifact.id);
    }

    // Publish a file bundle initially as image (.png), then republish as data (.csv) -> library_type updates!
    let bundle = store
        .publish_bundle(
            PublishArtifactInput {
                artifact_id: None,
                slug: "morph".into(),
                title: "Morphing Bundle".into(),
                kind: ArtifactKind::Files,
                body: None,
                payload: None,
                thread_id: None,
                create_thread: false,
                thread_slug: None,
                initial_phase: Default::default(),
                policy: PublishPolicy::default(),
                custom_infra_patterns: vec![],
            },
            BundleInput {
                files: vec![BundleFile {
                    path: "shot.png".into(),
                    sha256: sha.clone(),
                    size: 64,
                    mime: "image/png".into(),
                }],
                entry: Some("shot.png".into()),
                search_text: String::new(),
                warnings: Vec::new(),
                scanner: None,
            },
            &human,
            501,
        )
        .unwrap();
    assert_eq!(
        store
            .library(&LibraryQuery {
                words: vec![],
                library_type: Some(LibraryType::Image),
                before: None,
                limit: 10,
            })
            .unwrap()
            .items
            .len(),
        1
    );
    store
        .publish_bundle(
            PublishArtifactInput {
                artifact_id: Some(bundle.artifact.id.clone()),
                slug: "morph".into(),
                title: "Morphing Bundle".into(),
                kind: ArtifactKind::Files,
                body: None,
                payload: None,
                thread_id: None,
                create_thread: false,
                thread_slug: None,
                initial_phase: Default::default(),
                policy: PublishPolicy::default(),
                custom_infra_patterns: vec![],
            },
            BundleInput {
                files: vec![BundleFile {
                    path: "metrics.csv".into(),
                    sha256: sha.clone(),
                    size: 64,
                    mime: "text/csv".into(),
                }],
                entry: Some("metrics.csv".into()),
                search_text: String::new(),
                warnings: Vec::new(),
                scanner: None,
            },
            &human,
            502,
        )
        .unwrap();
    expected_ids.push(bundle.artifact.id.clone());

    // Publish an artifact on a thread and trash the thread -> must be excluded from both pages and counts!
    let mut linked = doc_input("hidden", "Hidden Thread Doc", ArtifactKind::Html);
    linked.create_thread = true;
    let linked_res = store.publish_artifact(linked, &human, 503).unwrap();
    let trashed_tid = linked_res.artifact.thread_id.unwrap();
    store.trash_thread(&trashed_tid, "owner", 504, 3600).unwrap();

    // Walk all pages with limit = 2 and verify exact deduplication, counts, and ordering.
    let mut cursor = None;
    let mut seen = Vec::new();
    loop {
        let page = store
            .library(&LibraryQuery {
                words: vec![],
                library_type: None,
                before: cursor,
                limit: 2,
            })
            .unwrap();
        assert_eq!(page.all, 6);
        assert_eq!(page.counts.get(&LibraryType::Document), Some(&5));
        assert_eq!(page.counts.get(&LibraryType::Data), Some(&1));
        assert_eq!(page.counts.get(&LibraryType::Image), None);
        assert_eq!(page.counts.get(&LibraryType::Page), None);
        for item in &page.items {
            seen.push((item.record.updated_at, item.record.id.clone(), item.library_type));
        }
        cursor = page.next;
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(seen.len(), 6);
    assert_eq!(seen[0].1, bundle.artifact.id);
    assert_eq!(seen[0].2, LibraryType::Data);
    for w in seen.windows(2) {
        assert!(
            (w[0].0, &w[0].1) > (w[1].0, &w[1].1),
            "items must be strictly descending by (updated_at, id)"
        );
    }

    // Filtered by library_type = Document with limit = 2 walks all 5 documents cleanly.
    let mut doc_cursor = None;
    let mut docs_seen = 0usize;
    loop {
        let page = store
            .library(&LibraryQuery {
                words: vec![],
                library_type: Some(LibraryType::Document),
                before: doc_cursor,
                limit: 2,
            })
            .unwrap();
        assert_eq!(page.all, 6);
        assert!(page.items.iter().all(|i| i.library_type == LibraryType::Document));
        docs_seen += page.items.len();
        doc_cursor = page.next;
        if doc_cursor.is_none() {
            break;
        }
    }
    assert_eq!(docs_seen, 5);

    // Search (`words`) path still filters title/author and computes matching counts.
    let search_page = store
        .library(&LibraryQuery {
            words: vec!["morphing".into()],
            library_type: None,
            before: None,
            limit: 10,
        })
        .unwrap();
    assert_eq!(search_page.all, 1);
    assert_eq!(search_page.items[0].library_type, LibraryType::Data);

    // M2 regression: a cursor timestamp exceeding i64::MAX must not wrap to negative in SQLite.
    let huge_cursor = postbox_store::artifacts::LibraryCursor::parse("18446744073709551615.a").unwrap();
    let unbounded_page = store
        .library(&LibraryQuery {
            words: vec![],
            library_type: None,
            before: Some(huge_cursor),
            limit: 10,
        })
        .unwrap();
    assert_eq!(unbounded_page.items.len(), 6);
}
