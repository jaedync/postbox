use rusqlite::{Connection, Transaction, TransactionBehavior};

use crate::StoreError;

const ARTIFACT_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('markdown','html','form','diff','gallery','dashboard','motion','card')),
    private INTEGER NOT NULL DEFAULT 0,
    current_rev INTEGER NOT NULL DEFAULT 1,
    server_rev INTEGER NOT NULL DEFAULT 0,
    thread_id TEXT,
    author TEXT NOT NULL,
    via TEXT NOT NULL CHECK (via IN ('human','agent','public')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_kind_updated ON artifacts(kind, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifacts_thread ON artifacts(thread_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS artifact_revisions (
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    rev INTEGER NOT NULL,
    title TEXT NOT NULL,
    body_text TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    rendered_html TEXT,
    content_hash TEXT NOT NULL,
    author TEXT NOT NULL,
    via TEXT NOT NULL CHECK (via IN ('human','agent','public')),
    created_at INTEGER NOT NULL,
    private INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (artifact_id, rev)
);

CREATE TABLE IF NOT EXISTS artifact_form_answers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    artifact_rev INTEGER NOT NULL,
    server_rev INTEGER NOT NULL,
    via TEXT NOT NULL CHECK (via = 'human'),
    principal_id TEXT NOT NULL,
    answers_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    feedback TEXT,
    unanswered_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_form_answers_artifact ON artifact_form_answers(artifact_id, server_rev DESC);

CREATE TABLE IF NOT EXISTS form_answer_events (
    seq INTEGER PRIMARY KEY,
    answer_id INTEGER NOT NULL UNIQUE REFERENCES artifact_form_answers(id) ON DELETE CASCADE,
    decision_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifact_hunk_reviews (
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    artifact_rev INTEGER NOT NULL,
    hunk_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','accepted','rejected')),
    note TEXT,
    via TEXT NOT NULL CHECK (via = 'human'),
    principal_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, artifact_rev, hunk_id)
);

CREATE TABLE IF NOT EXISTS artifact_gallery_decisions (
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    artifact_rev INTEGER NOT NULL,
    item_id TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('unreviewed','picked','removed')),
    via TEXT NOT NULL CHECK (via = 'human'),
    principal_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, artifact_rev, item_id)
);

CREATE TABLE IF NOT EXISTS artifact_comments (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    artifact_rev INTEGER NOT NULL,
    anchor_kind TEXT NOT NULL CHECK (anchor_kind IN ('artifact','line','hunk','field','item','heading','selection')),
    anchor_target TEXT NOT NULL,
    body TEXT NOT NULL,
    author TEXT NOT NULL,
    via TEXT NOT NULL CHECK (via IN ('human','agent','public')),
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifact_comments_artifact ON artifact_comments(artifact_id, created_at ASC);

CREATE TABLE IF NOT EXISTS push_subscriptions (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    via TEXT NOT NULL CHECK (via IN ('human','agent')),
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth_key TEXT NOT NULL,
    user_agent TEXT,
    created_at INTEGER NOT NULL,
    token_id TEXT
);

CREATE TABLE IF NOT EXISTS push_deliveries (
    subscription_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    request_seq INTEGER NOT NULL,
    PRIMARY KEY (subscription_id, thread_id, request_seq)
);

-- A form can have no approval gate (approval_seq = 0), or a new gate on the same revision.
CREATE TABLE IF NOT EXISTS push_form_deliveries (
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    server_rev INTEGER NOT NULL,
    approval_seq INTEGER NOT NULL,
    subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
    PRIMARY KEY (artifact_id, server_rev, approval_seq, subscription_id)
);
CREATE INDEX IF NOT EXISTS idx_push_form_deliveries_sub ON push_form_deliveries(subscription_id);

-- The post of a thread that a device got last: the id of a message or of a file. The next one waits until it is read.
CREATE TABLE IF NOT EXISTS push_posts (
    subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    post_id TEXT NOT NULL,
    PRIMARY KEY (subscription_id, thread_id)
);

CREATE VIRTUAL TABLE IF NOT EXISTS fts_artifacts USING fts5(
    artifact_id UNINDEXED,
    source_kind UNINDEXED,
    title,
    body,
    tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS fts_artifact_revs (
    fts_rowid INTEGER PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    artifact_rev INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fts_artifact_revs_artifact ON fts_artifact_revs(artifact_id);
"#;

pub(super) fn table_has_column(conn: &Connection, table: &str, column: &str) -> Result<bool, StoreError> {
    let pragma = format!("PRAGMA table_info({table})");
    let mut stmt = conn.prepare(&pragma)?;
    let cols = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(cols.iter().any(|name| name == column))
}

// Another opener can finish the migration between the fast check and the write lock.
fn migrate_missing_column(
    conn: &Connection,
    table: &str,
    column: &str,
    sql: &str,
) -> Result<(), StoreError> {
    if table_has_column(conn, table, column)? {
        return Ok(());
    }
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    if !table_has_column(&tx, table, column)? {
        tx.execute_batch(sql)?;
    }
    tx.commit()?;
    Ok(())
}

/// Old subscriptions have no login token. They stay inert until the human subscribes again.
fn migrate_push_token_column(conn: &Connection) -> Result<(), StoreError> {
    migrate_missing_column(
        conn, "push_subscriptions", "token_id",
        "ALTER TABLE push_subscriptions ADD COLUMN token_id TEXT",
    )
}

/// The session key contains a host and a folder, so it never leaves the store.
fn migrate_session_column(conn: &Connection) -> Result<(), StoreError> {
    migrate_missing_column(conn, "artifacts", "session", "ALTER TABLE artifacts ADD COLUMN session TEXT")
}

fn migrate_revisions_private_column(conn: &Connection) -> Result<(), StoreError> {
    migrate_missing_column(
        conn, "artifact_revisions", "private",
        "ALTER TABLE artifact_revisions ADD COLUMN private INTEGER NOT NULL DEFAULT 0;
             UPDATE artifact_revisions
               SET private = COALESCE(
                 (SELECT a.private FROM artifacts a WHERE a.id = artifact_revisions.artifact_id),
                 0
               );",
    )
}

fn migrate_hunk_reviews_rev_pk(conn: &Connection) -> Result<(), StoreError> {
    migrate_missing_column(
        conn, "artifact_hunk_reviews", "artifact_rev",
        "CREATE TABLE artifact_hunk_reviews_v2 (
                 artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
                 artifact_rev INTEGER NOT NULL,
                 hunk_id TEXT NOT NULL,
                 state TEXT NOT NULL CHECK (state IN ('pending','accepted','rejected')),
                 note TEXT,
                 via TEXT NOT NULL CHECK (via = 'human'),
                 principal_id TEXT NOT NULL,
                 updated_at INTEGER NOT NULL,
                 PRIMARY KEY (artifact_id, artifact_rev, hunk_id)
             );
             INSERT INTO artifact_hunk_reviews_v2(
                 artifact_id, artifact_rev, hunk_id, state, note, via, principal_id, updated_at
             )
             SELECT r.artifact_id, COALESCE(a.current_rev, 1), r.hunk_id, r.state, r.note, r.via, r.principal_id, r.updated_at
             FROM artifact_hunk_reviews r
             LEFT JOIN artifacts a ON a.id = r.artifact_id;
             DROP TABLE artifact_hunk_reviews;
             ALTER TABLE artifact_hunk_reviews_v2 RENAME TO artifact_hunk_reviews;",
    )
}

fn migrate_gallery_decisions_rev_pk(conn: &Connection) -> Result<(), StoreError> {
    migrate_missing_column(
        conn, "artifact_gallery_decisions", "artifact_rev",
        "CREATE TABLE artifact_gallery_decisions_v2 (
                 artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
                 artifact_rev INTEGER NOT NULL,
                 item_id TEXT NOT NULL,
                 decision TEXT NOT NULL CHECK (decision IN ('unreviewed','picked','removed')),
                 via TEXT NOT NULL CHECK (via = 'human'),
                 principal_id TEXT NOT NULL,
                 updated_at INTEGER NOT NULL,
                 PRIMARY KEY (artifact_id, artifact_rev, item_id)
             );
             INSERT INTO artifact_gallery_decisions_v2(
                 artifact_id, artifact_rev, item_id, decision, via, principal_id, updated_at
             )
             SELECT d.artifact_id, COALESCE(a.current_rev, 1), d.item_id, d.decision, d.via, d.principal_id, d.updated_at
             FROM artifact_gallery_decisions d
             LEFT JOIN artifacts a ON a.id = d.artifact_id;
             DROP TABLE artifact_gallery_decisions;
             ALTER TABLE artifact_gallery_decisions_v2 RENAME TO artifact_gallery_decisions;",
    )
}

/// The empty principal is reserved for the pre-upgrade baseline, not an identity.
/// Check and create in one write transaction: a second opener must not mark new reports read.
fn migrate_report_reads(conn: &Connection) -> Result<(), StoreError> {
    let has_idx = |c: &Connection| -> Result<bool, StoreError> {
        Ok(c.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='index' AND name='idx_artifact_reads_artifact')",
            [],
            |r| r.get(0),
        )?)
    };
    if table_has_column(conn, "artifact_reads", "artifact_rev")? && has_idx(conn)? {
        return Ok(());
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    if !table_has_column(&tx, "artifact_reads", "artifact_rev")? {
        tx.execute_batch(
            "CREATE TABLE artifact_reads (
                 principal_id TEXT NOT NULL,
                 artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
                 artifact_rev INTEGER NOT NULL CHECK (artifact_rev > 0),
                 PRIMARY KEY (principal_id, artifact_id)
             );
             INSERT INTO artifact_reads(principal_id, artifact_id, artifact_rev)
             SELECT '', id, current_rev FROM artifacts WHERE kind != 'form';",
        )?;
    }
    if !has_idx(&tx)? {
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_artifact_reads_artifact ON artifact_reads(artifact_id);",
        )?;
    }
    tx.commit()?;
    Ok(())
}

fn migrate_form_answer_columns(conn: &Connection) -> Result<(), StoreError> {
    if table_has_column(conn, "artifact_form_answers", "feedback")?
        && table_has_column(conn, "artifact_form_answers", "unanswered_json")?
    {
        return Ok(());
    }
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    if !table_has_column(&tx, "artifact_form_answers", "feedback")? {
        tx.execute("ALTER TABLE artifact_form_answers ADD COLUMN feedback TEXT", [])?;
    }
    if !table_has_column(&tx, "artifact_form_answers", "unanswered_json")? {
        tx.execute(
            "ALTER TABLE artifact_form_answers ADD COLUMN unanswered_json TEXT NOT NULL DEFAULT '[]'",
            [],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub(crate) fn migrate(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(ARTIFACT_SCHEMA)?;
    migrate_session_column(conn)?;
    migrate_form_answer_columns(conn)?;
    migrate_report_reads(conn)?;
    migrate_push_token_column(conn)?;
    migrate_revisions_private_column(conn)?;
    migrate_hunk_reviews_rev_pk(conn)?;
    migrate_gallery_decisions_rev_pk(conn)?;
    super::files::migrate(conn)?;
    Ok(())
}

/// Denormalize `library_type` on `artifacts` and add partial covering indexes for `GET /api/library`.
/// Runs after `trash::migrate` so `artifacts.trashed_at` is already present.
pub(crate) fn migrate_library_index(conn: &Connection) -> Result<(), StoreError> {
    let has_index = |c: &Connection, name: &str| -> Result<bool, StoreError> {
        Ok(c.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?1)",
            [name],
            |r| r.get(0),
        )?)
    };
    let has_col = table_has_column(conn, "artifacts", "library_type")?;
    let has_live_idx = has_index(conn, "idx_artifacts_live_updated")?;
    let has_type_idx = has_index(conn, "idx_artifacts_live_type_updated")?;
    let has_nulls = if has_col {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM artifacts WHERE library_type IS NULL)",
            [],
            |r| r.get::<_, bool>(0),
        )?
    } else {
        true
    };
    if has_col && has_live_idx && has_type_idx && !has_nulls {
        return Ok(());
    }

    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    if !table_has_column(&tx, "artifacts", "library_type")? {
        tx.execute("ALTER TABLE artifacts ADD COLUMN library_type TEXT", [])?;
    }

    let rows: Vec<(String, String, Option<String>)> = {
        let mut stmt = tx.prepare(
            "SELECT a.id, COALESCE(r.kind, a.kind), r.entry
             FROM artifacts a
             LEFT JOIN artifact_revisions r ON r.artifact_id = a.id AND r.rev = a.current_rev
             WHERE a.library_type IS NULL",
        )?;
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<Vec<_>, _>>()?
    };
    if !rows.is_empty() {
        let mut upd = tx.prepare("UPDATE artifacts SET library_type = ?1 WHERE id = ?2")?;
        for (id, kind_raw, entry) in rows {
            let lib_type = postbox_artifacts::ArtifactKind::parse(&kind_raw)
                .map(|k| super::library::LibraryType::of(k, entry.as_deref()))
                .unwrap_or(super::library::LibraryType::Other);
            upd.execute(rusqlite::params![lib_type.as_str(), id])?;
        }
    }

    if !has_index(&tx, "idx_artifacts_live_updated")? {
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_artifacts_live_updated
             ON artifacts(updated_at DESC, id DESC, library_type, thread_id, trashed_at)
             WHERE trashed_at IS NULL;",
        )?;
    }
    if !has_index(&tx, "idx_artifacts_live_type_updated")? {
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_artifacts_live_type_updated
             ON artifacts(library_type, updated_at DESC, id DESC, thread_id, trashed_at)
             WHERE trashed_at IS NULL;",
        )?;
    }
    tx.commit()?;
    Ok(())
}
