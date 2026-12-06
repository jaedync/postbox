use postbox_artifacts::scanner::PublishPolicy;
use postbox_artifacts::{AnchorKind, ArtifactKind};
use postbox_core::{Config, Principal};

use crate::Store;

use super::*;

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

    let hits = store
        .search_artifacts("quantum_flux_calibration", false, 10)
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].source_kind, "comment");

    let sub = store
        .upsert_push_subscription(
            "https://push.example.org/sub/1",
            "p256dh-key",
            "auth-secret",
            Some("PostboxTest/1.0"),
            &human,
            130,
        )
        .unwrap();
    assert!(matches!(
        store.delete_push_subscription(&sub.id, &agent),
        Err(ArtifactStoreError::Forbidden(_))
    ));
    store.delete_push_subscription(&sub.id, &human).unwrap();
}

#[test]
fn migrates_legacy_artifact_schema_preserving_privacy_and_rev_bound_reviews() {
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
