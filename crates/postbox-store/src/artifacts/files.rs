//! Files of artifact revisions, and the index of the content-addressed blob store.
//! The bytes live outside SQLite; only the server touches them.

use std::collections::HashMap;
use std::sync::Arc;

use postbox_artifacts::bundle::{viewer_for, BundleFile, Viewer, INDEX_HTML, POSTER_PATH};
use postbox_artifacts::ArtifactKind;
use postbox_core::Principal;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};

use crate::{Store, StoreError, ThreadSummary};

use super::types::{principal_identity, ArtifactStoreError};

const BLOB_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS blobs (
    sha256 TEXT PRIMARY KEY CHECK (length(sha256) = 64),
    size INTEGER NOT NULL CHECK (size >= 0),
    crc32 INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_blobs_last_used ON blobs(last_used_at);

-- The reference to blobs has no ON DELETE action: SQLite refuses to drop a blob in use.
CREATE TABLE IF NOT EXISTS artifact_files (
    artifact_id TEXT NOT NULL,
    rev INTEGER NOT NULL,
    path TEXT NOT NULL,
    sha256 TEXT NOT NULL REFERENCES blobs(sha256),
    size INTEGER NOT NULL,
    mime TEXT NOT NULL,
    PRIMARY KEY (artifact_id, rev, path),
    FOREIGN KEY (artifact_id, rev) REFERENCES artifact_revisions(artifact_id, rev) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_artifact_files_blob ON artifact_files(sha256);
"#;

/// Kind stored in `artifacts.kind`. The column has a closed CHECK list and older
/// releases refuse unknown values, so a `files` artifact is stored there as Markdown.
/// `artifact_revisions.kind` holds the real kind.
pub(super) fn legacy_kind(kind: ArtifactKind) -> ArtifactKind {
    match kind {
        ArtifactKind::Files => ArtifactKind::Markdown,
        other => other,
    }
}

/// SQL expression for the real kind of the artifact row `alias`.
pub(crate) fn effective_kind_sql(alias: &str) -> String {
    format!(
        "COALESCE((SELECT kr.kind FROM artifact_revisions kr
                   WHERE kr.artifact_id = {alias}.id AND kr.rev = {alias}.current_rev), {alias}.kind)"
    )
}

pub(super) fn migrate(conn: &Connection) -> Result<(), StoreError> {
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    tx.execute_batch(BLOB_SCHEMA)?;
    for (column, kind) in [("kind", "TEXT"), ("entry", "TEXT")] {
        if !super::schema::table_has_column(&tx, "artifact_revisions", column)? {
            tx.execute(&format!("ALTER TABLE artifact_revisions ADD COLUMN {column} {kind}"), [])?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// One complete blob in the index.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BlobRecord {
    pub size: u64,
    pub crc32: u32,
}

/// Sizes and entry of one revision, without the file list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevisionFilesSummary {
    pub kind: ArtifactKind,
    pub entry: Option<String>,
    /// Size of the inline body, for an HTML revision without its own page file.
    pub body_bytes: u64,
    pub file_count: u64,
    pub file_bytes: u64,
    pub poster_sha256: Option<String>,
}

/// What a reader opens first, and the size of everything.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevisionView {
    pub viewer: Viewer,
    pub entry: Option<String>,
    pub file_count: u64,
    pub total_bytes: u64,
}

impl RevisionFilesSummary {
    /// An HTML revision with a body serves that body as its index.html. The publish stores
    /// a body of only spaces as empty.
    pub fn has_inline_page(&self) -> bool {
        self.kind == ArtifactKind::Html && self.body_bytes > 0
    }

    /// None for a revision without files: a form, a diff or plain Markdown.
    pub fn view(&self) -> Option<RevisionView> {
        let inline = self.has_inline_page();
        if !self.kind.is_document() || (self.file_count == 0 && !inline) {
            return None;
        }
        let entry = if inline { Some(INDEX_HTML.to_string()) } else { self.entry.clone() };
        let viewer = match self.kind {
            ArtifactKind::Html => Viewer::Page,
            ArtifactKind::Markdown => Viewer::Markdown,
            _ => entry.as_deref().map_or(Viewer::Folder, viewer_for),
        };
        Some(RevisionView {
            viewer,
            entry,
            file_count: self.file_count + u64::from(inline),
            total_bytes: self.file_bytes + if inline { self.body_bytes } else { 0 },
        })
    }
}

/// Short view for one row of a thread list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadArtifactView {
    pub viewer: Viewer,
    pub poster_url: Option<String>,
    pub file_count: u64,
    pub total_bytes: u64,
}

pub(crate) type PosterLink = Arc<dyn Fn(&str, u64, &str) -> Option<String> + Send + Sync>;

/// Columns of [`row_to_summary`], for `artifact_revisions r` and `artifacts a`. "~poster" is `POSTER_PATH`.
const SUMMARY_COLUMNS: &str = "COALESCE(r.kind, a.kind), r.entry, octet_length(r.body_text),
    (SELECT COUNT(*) FROM artifact_files f
      WHERE f.artifact_id = r.artifact_id AND f.rev = r.rev AND f.path != '~poster'),
    (SELECT COALESCE(SUM(f.size), 0) FROM artifact_files f
      WHERE f.artifact_id = r.artifact_id AND f.rev = r.rev AND f.path != '~poster'),
    (SELECT f.sha256 FROM artifact_files f
      WHERE f.artifact_id = r.artifact_id AND f.rev = r.rev AND f.path = '~poster')";

fn row_to_summary(r: &rusqlite::Row<'_>, at: usize) -> rusqlite::Result<RevisionFilesSummary> {
    let raw: String = r.get(at)?;
    Ok(RevisionFilesSummary {
        kind: ArtifactKind::parse(&raw).map_err(|_| rusqlite::Error::InvalidQuery)?,
        entry: r.get(at + 1)?,
        body_bytes: r.get(at + 2)?,
        file_count: r.get(at + 3)?,
        file_bytes: r.get(at + 4)?,
        poster_sha256: r.get(at + 5)?,
    })
}

/// Target of a capability link. A trashed or purged artifact has none.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveRevision {
    pub slug: String,
    pub summary: RevisionFilesSummary,
}

fn row_to_file(r: &rusqlite::Row<'_>) -> rusqlite::Result<BundleFile> {
    Ok(BundleFile {
        path: r.get(0)?,
        sha256: r.get(1)?,
        size: r.get(2)?,
        mime: r.get(3)?,
    })
}

/// Store the files of a new revision. Every blob must be complete.
pub(super) fn insert_files(
    tx: &Transaction<'_>,
    artifact_id: &str,
    rev: u64,
    files: &[BundleFile],
    now: u64,
) -> Result<(), ArtifactStoreError> {
    let mut touch = tx.prepare("UPDATE blobs SET last_used_at = MAX(last_used_at, ?2) WHERE sha256 = ?1")?;
    let mut missing: Vec<String> = Vec::new();
    for file in files {
        if touch.execute(params![file.sha256, now])? == 0 && !missing.contains(&file.sha256) {
            missing.push(file.sha256.clone());
        }
    }
    if !missing.is_empty() {
        return Err(ArtifactStoreError::MissingBlobs(missing));
    }
    let mut insert = tx.prepare(
        "INSERT INTO artifact_files(artifact_id, rev, path, sha256, size, mime) VALUES(?1,?2,?3,?4,?5,?6)",
    )?;
    for file in files {
        insert.execute(params![artifact_id, rev, file.path, file.sha256, file.size, file.mime])?;
    }
    Ok(())
}

impl Store {
    /// Record a complete blob, or renew its 24-hour grace period.
    pub fn record_blob(
        &self, sha256: &str, blob: BlobRecord, now: u64,
    ) -> Result<(), ArtifactStoreError> {
        self.conn.execute(
            "INSERT INTO blobs(sha256, size, crc32, created_at, last_used_at) VALUES(?1,?2,?3,?4,?4)
             ON CONFLICT(sha256) DO UPDATE SET size = excluded.size, crc32 = excluded.crc32,
               last_used_at = MAX(last_used_at, excluded.last_used_at)",
            params![sha256, blob.size, blob.crc32, now],
        )?;
        Ok(())
    }

    /// Return the blob and renew its grace period: the caller is about to use it.
    pub fn touch_blob(
        &self, sha256: &str, now: u64,
    ) -> Result<Option<BlobRecord>, ArtifactStoreError> {
        Ok(self
            .conn
            .query_row(
                "UPDATE blobs SET last_used_at = MAX(last_used_at, ?2) WHERE sha256 = ?1
                 RETURNING size, crc32",
                params![sha256, now],
                |r| Ok(BlobRecord { size: r.get(0)?, crc32: r.get(1)? }),
            )
            .optional()?)
    }

    pub fn blob(&self, sha256: &str) -> Result<Option<BlobRecord>, ArtifactStoreError> {
        Ok(self
            .conn
            .query_row(
                "SELECT size, crc32 FROM blobs WHERE sha256 = ?1",
                [sha256],
                |r| Ok(BlobRecord { size: r.get(0)?, crc32: r.get(1)? }),
            )
            .optional()?)
    }

    /// Blobs that no revision uses and that nobody touched since `cutoff`.
    pub fn unused_blobs(&self, cutoff: u64) -> Result<Vec<String>, ArtifactStoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT sha256 FROM blobs b WHERE b.last_used_at < ?1
               AND NOT EXISTS (SELECT 1 FROM artifact_files f WHERE f.sha256 = b.sha256)",
        )?;
        let rows = stmt.query_map([cutoff], |r| r.get(0))?.collect::<Result<_, _>>()?;
        Ok(rows)
    }

    /// Drop one index row if the blob is still unused. The caller then deletes the file.
    pub fn delete_unused_blob(
        &self, sha256: &str, cutoff: u64,
    ) -> Result<bool, ArtifactStoreError> {
        Ok(self.conn.execute(
            "DELETE FROM blobs WHERE sha256 = ?1 AND last_used_at < ?2
               AND NOT EXISTS (SELECT 1 FROM artifact_files f WHERE f.sha256 = blobs.sha256)",
            params![sha256, cutoff],
        )? == 1)
    }

    /// Files of a revision in path order, without the poster.
    pub fn revision_files(
        &self, artifact_id: &str, rev: u64,
    ) -> Result<Vec<BundleFile>, ArtifactStoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT path, sha256, size, mime FROM artifact_files
             WHERE artifact_id = ?1 AND rev = ?2 AND path != ?3 ORDER BY path",
        )?;
        let rows = stmt
            .query_map(params![artifact_id, rev, POSTER_PATH], row_to_file)?
            .collect::<Result<_, _>>()?;
        Ok(rows)
    }

    /// One file by its exact path. `POSTER_PATH` returns the poster.
    pub fn revision_file(
        &self, artifact_id: &str, rev: u64, path: &str,
    ) -> Result<Option<BundleFile>, ArtifactStoreError> {
        Ok(self
            .conn
            .query_row(
                "SELECT path, sha256, size, mime FROM artifact_files
                 WHERE artifact_id = ?1 AND rev = ?2 AND path = ?3",
                params![artifact_id, rev, path],
                row_to_file,
            )
            .optional()?)
    }

    /// Raw source of a revision, for a page with an inline body.
    pub fn revision_body(
        &self, artifact_id: &str, rev: u64,
    ) -> Result<Option<String>, ArtifactStoreError> {
        Ok(self
            .conn
            .query_row(
                "SELECT body_text FROM artifact_revisions WHERE artifact_id = ?1 AND rev = ?2",
                params![artifact_id, rev],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Summaries of many live revisions in one query, by artifact and revision.
    pub fn revision_summaries(
        &self, wanted: &[(&str, u64)],
    ) -> Result<HashMap<(String, u64), RevisionFilesSummary>, ArtifactStoreError> {
        if wanted.is_empty() {
            return Ok(HashMap::new());
        }
        let mut stmt = self.conn.prepare(&format!(
            "SELECT r.artifact_id, r.rev, {SUMMARY_COLUMNS}
             FROM json_each(?1) w
             JOIN artifact_revisions r ON r.artifact_id = json_extract(w.value, '$[0]')
                                      AND r.rev = json_extract(w.value, '$[1]')
             JOIN artifacts a ON a.id = r.artifact_id
             WHERE a.trashed_at IS NULL"
        ))?;
        let rows = stmt
            .query_map([serde_json::to_string(wanted)?], |r| {
                Ok(((r.get(0)?, r.get(1)?), row_to_summary(r, 2)?))
            })?
            .collect::<Result<_, _>>()?;
        Ok(rows)
    }

    /// The live revision behind a capability link.
    pub fn live_revision(
        &self, artifact_id: &str, rev: u64,
    ) -> Result<Option<LiveRevision>, ArtifactStoreError> {
        Ok(self
            .conn
            .query_row(
                &format!(
                    "SELECT a.slug, {SUMMARY_COLUMNS}
                     FROM artifact_revisions r JOIN artifacts a ON a.id = r.artifact_id
                     WHERE r.artifact_id = ?1 AND r.rev = ?2 AND a.trashed_at IS NULL"
                ),
                params![artifact_id, rev],
                |r| Ok(LiveRevision { slug: r.get(0)?, summary: row_to_summary(r, 1)? }),
            )
            .optional()?)
    }

    /// Set the function that signs poster links. The store has no signing key.
    pub fn on_poster_link(
        &mut self,
        link: impl Fn(&str, u64, &str) -> Option<String> + Send + Sync + 'static,
    ) {
        self.poster_link = Some(Arc::new(link));
    }

    pub(crate) fn set_poster_link_arc(&mut self, link: PosterLink) {
        self.poster_link = Some(link);
    }

    /// Add `artifact_view` to all rows of a thread list with one query.
    pub(crate) fn load_artifact_views(&self, rows: &mut [ThreadSummary]) -> Result<(), StoreError> {
        let wanted: Vec<(&str, u64)> = rows
            .iter()
            .filter_map(|row| Some((row.artifact_id.as_deref()?, row.artifact_rev?)))
            .collect();
        let mut summaries = self.revision_summaries(&wanted).map_err(|e| match e {
            ArtifactStoreError::Sql(e) => StoreError::Sql(e),
            ArtifactStoreError::Json(e) => StoreError::Json(e),
            other => StoreError::InvalidInput(other.to_string()),
        })?;
        for row in rows {
            let (Some(id), Some(rev)) = (row.artifact_id.clone(), row.artifact_rev) else {
                continue;
            };
            row.artifact_view = summaries.remove(&(id.clone(), rev)).and_then(|summary| {
                let view = summary.view()?;
                let poster = summary.poster_sha256.as_deref();
                Some(ThreadArtifactView {
                    viewer: view.viewer,
                    poster_url: poster.and_then(|sha| self.poster_link.as_ref()?(&id, rev, sha)),
                    file_count: view.file_count,
                    total_bytes: view.total_bytes,
                })
            });
        }
        Ok(())
    }

    /// Verify that `principal` may set the poster of a live `(artifact_id, rev)` (M7).
    /// Call before writing poster bytes to the blob store so rejected callers leave no orphan blobs.
    pub fn authorize_poster_target(
        &self,
        artifact_id: &str,
        rev: Option<u64>,
        principal: &Principal,
    ) -> Result<u64, ArtifactStoreError> {
        let (author, via) = principal_identity(principal)?;
        let (owner, owner_via, current) = self
            .conn
            .query_row(
                "SELECT author, via, current_rev FROM artifacts WHERE id = ?1 AND trashed_at IS NULL",
                [artifact_id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, u64>(2)?)),
            )
            .optional()?
            .ok_or_else(|| ArtifactStoreError::NotFound(artifact_id.to_string()))?;
        if !matches!(principal, Principal::Human { .. }) && (owner != author || owner_via != via) {
            return Err(ArtifactStoreError::Forbidden(
                "only the artifact author or a human may set its poster".into(),
            ));
        }
        let rev = rev.unwrap_or(current);
        let exists: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM artifact_revisions WHERE artifact_id = ?1 AND rev = ?2)",
            params![artifact_id, rev],
            |r| r.get(0),
        )?;
        if !exists {
            return Err(ArtifactStoreError::TargetNotFound(
                format!("rev {rev}"),
                artifact_id.into(),
            ));
        }
        Ok(rev)
    }

    /// Set the poster of one live revision. Only its author or a human can do this.
    /// Returns the revision and the linked thread.
    pub fn set_poster(
        &mut self,
        artifact_id: &str,
        rev: Option<u64>,
        poster: &BundleFile,
        principal: &Principal,
        now: u64,
    ) -> Result<(u64, Option<String>), ArtifactStoreError> {
        let (author, via) = principal_identity(principal)?;
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (owner, owner_via, current, thread_id) = tx
            .query_row(
                "SELECT author, via, current_rev, thread_id FROM artifacts WHERE id = ?1 AND trashed_at IS NULL",
                [artifact_id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, u64>(2)?, r.get(3)?)),
            )
            .optional()?
            .ok_or_else(|| ArtifactStoreError::NotFound(artifact_id.to_string()))?;
        if !matches!(principal, Principal::Human { .. }) && (owner != author || owner_via != via) {
            return Err(ArtifactStoreError::Forbidden(
                "only the artifact author or a human may set its poster".into(),
            ));
        }
        let rev = rev.unwrap_or(current);
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM artifact_revisions WHERE artifact_id = ?1 AND rev = ?2)",
            params![artifact_id, rev],
            |r| r.get(0),
        )?;
        if !exists {
            return Err(ArtifactStoreError::TargetNotFound(format!("rev {rev}"), artifact_id.into()));
        }
        tx.execute(
            "DELETE FROM artifact_files WHERE artifact_id = ?1 AND rev = ?2 AND path = ?3",
            params![artifact_id, rev, POSTER_PATH],
        )?;
        insert_files(&tx, artifact_id, rev, std::slice::from_ref(poster), now)?;
        tx.commit()?;
        Ok((rev, thread_id))
    }

    /// Folder of the database file. None for an in-memory store.
    pub fn data_dir(&self) -> Option<std::path::PathBuf> {
        let path = self.conn.path().filter(|p| !p.is_empty())?;
        let parent = std::path::Path::new(path).parent()?;
        Some(if parent.as_os_str().is_empty() { ".".into() } else { parent.to_path_buf() })
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;
    use crate::artifacts::{BundleInput, PublishArtifactInput};
    use postbox_core::Config;
    use rusqlite::trace::{TraceEvent, TraceEventCodes};

    thread_local! {
        static STATEMENTS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    }

    fn record(event: TraceEvent<'_>) {
        if let TraceEvent::Stmt(_, sql) = event {
            STATEMENTS.with_borrow_mut(|all| all.push(sql.to_string()));
        }
    }

    #[test]
    fn a_thread_list_reads_all_artifact_views_in_one_query() {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let agent = Principal::Agent { id: "worker".into() };
        let sha256 = "ab".repeat(32);
        store.record_blob(&sha256, BlobRecord { size: 4, crc32: 1 }, 1).unwrap();
        store.on_poster_link(|id, rev, sha| Some(format!("/{id}/{rev}/{}", &sha[..2])));
        let file = |path: &str| BundleFile {
            path: path.into(), sha256: sha256.clone(), size: 4, mime: String::new(),
        };
        for i in 0..200 {
            let kind = if i % 2 == 0 { ArtifactKind::Files } else { ArtifactKind::Markdown };
            let input: PublishArtifactInput = serde_json::from_value(serde_json::json!({
                "slug": "s", "title": format!("T{i}"), "kind": kind, "body": "text", "create_thread": true,
                "policy": {}, "custom_infra_patterns": [],
            })).unwrap();
            let files = if i % 2 == 0 { vec![file("m.glb"), file("b.txt")] } else { vec![] };
            let bundle = BundleInput { files, entry: (i % 2 == 0).then(|| "m.glb".into()), ..Default::default() };
            let artifact = store.publish_bundle(input, bundle, &agent, i).unwrap().artifact;
            if i % 4 == 0 {
                store.set_poster(&artifact.id, None, &file(POSTER_PATH), &agent, i).unwrap();
            }
        }
        store.conn.trace_v2(TraceEventCodes::SQLITE_TRACE_STMT, Some(record));
        let rows = store.list_threads(None).unwrap();
        store.conn.trace_v2(TraceEventCodes::empty(), None);
        let queries = STATEMENTS.with_borrow(|all| all.iter().filter(|sql| sql.contains("artifact_files")).count());
        assert_eq!((rows.len(), queries), (200, 1));
        for row in rows {
            let i: u64 = row.title[1..].parse().unwrap();
            let id = row.artifact_id.unwrap();
            let expected = i.is_multiple_of(2).then(|| ThreadArtifactView {
                viewer: Viewer::Model,
                poster_url: i.is_multiple_of(4).then(|| format!("/{id}/1/ab")),
                file_count: 2,
                total_bytes: 8,
            });
            assert_eq!(row.artifact_view, expected, "{i}");
        }
        assert_eq!(POSTER_PATH, "~poster", "SUMMARY_COLUMNS holds this name");
    }
}
