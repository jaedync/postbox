use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use postbox_artifacts::{ArtifactError, ArtifactKind};
use postbox_core::{apply, Command, Config, Principal, Target, ThreadRecord, ThreadState};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::Store;

use super::content::{
    compute_content_hash, finalize_card_content, prepare_publish, PreparedContent, PreparedPublish,
};
use super::files::{effective_kind_sql, insert_files, legacy_kind};
use super::types::{
    principal_identity, ArtifactMeta, ArtifactRecord, ArtifactRevision, ArtifactSearchHit,
    ArtifactStoreError, ArtifactWithRevision, BundleInput, InitialThreadPhase,
    PublishArtifactInput, PublishArtifactResult,
};

/// Lightweight current-revision card projection read without HTML re-sanitization (PB-M3).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactCardRecord {
    pub id: String,
    pub title: String,
    pub kind: ArtifactKind,
    pub rev: u64,
    pub author: String,
    pub private: bool,
    pub revision_private: bool,
    pub description: String,
    pub tags: Vec<String>,
}

/// Columns of [`row_to_artifact`], from the table `artifacts` without an alias.
pub(super) fn artifact_columns() -> String {
    format!(
        "id, slug, title, {}, private, current_rev, server_rev, thread_id, author, via, created_at, updated_at,
         COALESCE(session, author),
         (SELECT handle FROM handles WHERE principal_id = COALESCE(artifacts.session, artifacts.author))",
        effective_kind_sql("artifacts")
    )
}

/// Columns of [`row_to_revision`].
const REVISION_COLUMNS: &str = "artifact_id, rev, title, body_text, payload_json, rendered_html, \
     content_hash, author, via, created_at, private, kind, entry";

/// The name that the hub gave to `key`, or the name that it would give.
pub(crate) fn author_name(handle: Option<String>, key: &str, via: &str) -> String {
    handle.filter(|h| !h.is_empty()).unwrap_or_else(|| match via {
        "agent" => crate::forum::candidate_agent_handle(key, 0),
        _ => crate::forum::sanitize_human_handle(key),
    })
}

pub(super) fn row_to_artifact(r: &rusqlite::Row<'_>) -> Result<ArtifactRecord, rusqlite::Error> {
    let kind_raw: String = r.get(3)?;
    let via: String = r.get(9)?;
    let kind = ArtifactKind::parse(&kind_raw).map_err(|_| rusqlite::Error::InvalidQuery)?;
    Ok(ArtifactRecord {
        id: r.get(0)?,
        slug: r.get(1)?,
        title: r.get(2)?,
        kind,
        private: r.get::<_, i64>(4)? != 0,
        current_rev: r.get::<_, i64>(5)? as u64,
        server_rev: r.get::<_, i64>(6)? as u64,
        thread_id: r.get(7)?,
        author: r.get(8)?,
        author_handle: author_name(r.get(13)?, &r.get::<_, String>(12)?, &via),
        via,
        created_at: r.get::<_, i64>(10)? as u64,
        updated_at: r.get::<_, i64>(11)? as u64,
    })
}

static HTML_READ_SANITIZE_WATCHERS_ACTIVE: AtomicBool = AtomicBool::new(false);

fn html_read_sanitize_watchers() -> &'static Mutex<HashMap<String, Arc<AtomicU64>>> {
    static WATCHERS: OnceLock<Mutex<HashMap<String, Arc<AtomicU64>>>> = OnceLock::new();
    WATCHERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn record_html_read_sanitization(artifact_id: &str) {
    if !HTML_READ_SANITIZE_WATCHERS_ACTIVE.load(Ordering::Relaxed) {
        return;
    }
    let map = html_read_sanitize_watchers()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(counter) = map.get(artifact_id) {
        counter.fetch_add(1, Ordering::Relaxed);
    }
}

/// Scoped diagnostic probe counting `sanitize_document` calls inside `row_to_revision` for one
/// specific `artifact_id`. Zero-cost when inactive; automatically unregisters on drop.
pub struct HtmlReadSanitizeProbe {
    artifact_id: String,
    count: Arc<AtomicU64>,
}

impl HtmlReadSanitizeProbe {
    pub fn count(&self) -> u64 {
        self.count.load(Ordering::Relaxed)
    }
}

impl Drop for HtmlReadSanitizeProbe {
    fn drop(&mut self) {
        let mut map = html_read_sanitize_watchers()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.remove(&self.artifact_id);
        if map.is_empty() {
            HTML_READ_SANITIZE_WATCHERS_ACTIVE.store(false, Ordering::Relaxed);
        }
    }
}

/// Observe `sanitize_document` invocations on `row_to_revision` reads of `artifact_id`.
pub fn watch_html_read_sanitizations(artifact_id: &str) -> HtmlReadSanitizeProbe {
    let count = Arc::new(AtomicU64::new(0));
    let mut map = html_read_sanitize_watchers()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.insert(artifact_id.to_string(), Arc::clone(&count));
    HTML_READ_SANITIZE_WATCHERS_ACTIVE.store(true, Ordering::Relaxed);
    HtmlReadSanitizeProbe {
        artifact_id: artifact_id.to_string(),
        count,
    }
}

fn row_to_revision(
    r: &rusqlite::Row<'_>,
    artifact_kind: ArtifactKind,
) -> Result<ArtifactRevision, rusqlite::Error> {
    let artifact_id: String = r.get(0)?;
    // Revisions from an older release have no kind of their own.
    let kind = match r.get::<_, Option<String>>(11)? {
        Some(raw) => ArtifactKind::parse(&raw).map_err(|_| rusqlite::Error::InvalidQuery)?,
        None => artifact_kind,
    };
    let body_text: String = r.get(3)?;
    // Legacy HTML caches lost all styles and SVG. Apply today's policy to the immutable
    // source, including historical revisions. Do not rewrite the source or its hash.
    let rendered_html = match kind {
        ArtifactKind::Files => None,
        ArtifactKind::Html if body_text.is_empty() => None,
        ArtifactKind::Html => {
            record_html_read_sanitization(&artifact_id);
            Some(postbox_artifacts::html::sanitize_document(&body_text))
        }
        _ => r.get(5)?,
    };
    let payload_raw: String = r.get(4)?;
    let payload: serde_json::Value =
        serde_json::from_str(&payload_raw).unwrap_or_else(|_| serde_json::json!({}));
    Ok(ArtifactRevision {
        artifact_id,
        rev: r.get::<_, i64>(1)? as u64,
        title: r.get(2)?,
        body_text,
        payload,
        rendered_html,
        content_hash: r.get(6)?,
        author: r.get(7)?,
        via: r.get(8)?,
        created_at: r.get::<_, i64>(9)? as u64,
        private: r.get::<_, i64>(10)? != 0,
        kind,
        entry: r.get(12)?,
    })
}

struct TargetRevision {
    artifact_id: String,
    slug: String,
    thread_id: Option<String>,
    owner_author: String,
    owner_via: String,
    next_rev: u64,
    created_at: u64,
    server_rev: u64,
}

fn resolve_target_revision(
    tx: &Transaction<'_>,
    input: &PublishArtifactInput,
    principal: &Principal,
    author: &str,
    via: &str,
    now: u64,
) -> Result<TargetRevision, ArtifactStoreError> {
    let Some(existing_id) = &input.artifact_id else {
        if let Some(ref tid) = input.thread_id {
            let trashed: Option<Option<i64>> = tx
                .query_row(
                    "SELECT trashed_at FROM threads WHERE id = ?1",
                    params![tid],
                    |r| r.get(0),
                )
                .optional()?;
            if matches!(trashed, Some(Some(_))) {
                return Err(ArtifactStoreError::NotFound(tid.clone()));
            }
        }
        return Ok(TargetRevision {
            artifact_id: Uuid::now_v7().to_string(),
            slug: input.slug.clone(),
            thread_id: input.thread_id.clone(),
            owner_author: author.to_string(),
            owner_via: via.to_string(),
            next_rev: 1,
            created_at: now,
            server_rev: 0,
        });
    };

    type ExistingRow = (
        String,
        String,
        Option<String>,
        i64,
        i64,
        i64,
        i64,
        String,
        String,
    );
    let row: Option<ExistingRow> = tx
        .query_row(
            &format!(
                "SELECT {}, slug, thread_id, private, current_rev, created_at, server_rev, author, via
                 FROM artifacts WHERE id = ?1 AND trashed_at IS NULL",
                effective_kind_sql("artifacts")
            ),
            params![existing_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                ))
            },
        )
        .optional()?;
    let (
        existing_kind,
        existing_slug,
        existing_thread_id,
        existing_private_int,
        cur_rev,
        created_at,
        server_rev,
        existing_author,
        existing_via,
    ) = row.ok_or_else(|| ArtifactStoreError::NotFound(existing_id.clone()))?;

    let is_human = matches!(principal, Principal::Human { .. });
    let is_owner = existing_author == author && existing_via == via;
    if !is_human && !is_owner {
        return Err(ArtifactStoreError::Forbidden(
            "only the artifact author or a human may republish this artifact".into(),
        ));
    }
    if existing_private_int != 0 && !input.policy.private && !is_human {
        return Err(ArtifactStoreError::Forbidden(
            "only a human may change a private artifact to public".into(),
        ));
    }
    let existing = ArtifactKind::parse(&existing_kind)?;
    if !existing.can_become(input.kind) {
        return Err(ArtifactStoreError::WrongKind(
            existing_id.clone(),
            input.kind.as_str(),
            existing_kind,
        ));
    }
    // Revisions without a kind use the kind of the artifact, which can change now.
    tx.execute(
        "UPDATE artifact_revisions SET kind = ?2 WHERE artifact_id = ?1 AND kind IS NULL",
        params![existing_id, existing.as_str()],
    )?;

    // Forms advance server_rev on every republish so answers from earlier revisions conflict.
    let next_server_rev = if input.kind == ArtifactKind::Form {
        (server_rev as u64) + 1
    } else {
        server_rev as u64
    };

    Ok(TargetRevision {
        artifact_id: existing_id.clone(),
        slug: existing_slug,
        thread_id: existing_thread_id,
        owner_author: existing_author,
        owner_via: existing_via,
        next_rev: (cur_rev as u64) + 1,
        created_at: created_at as u64,
        server_rev: next_server_rev,
    })
}

#[allow(clippy::too_many_arguments)]
fn write_artifact_rows(
    tx: &Transaction<'_>,
    target: &TargetRevision,
    input: &PublishArtifactInput,
    prepared: &PreparedContent,
    payload_json: &str,
    content_hash: &str,
    author: &str,
    via: &str,
    now: u64,
) -> Result<(), ArtifactStoreError> {
    let private_int: i64 = if input.policy.private { 1 } else { 0 };
    let library_type = super::library::LibraryType::of(input.kind, prepared.entry.as_deref()).as_str();
    if target.next_rev == 1 {
        tx.execute(
            "INSERT INTO artifacts(id, slug, title, kind, private, current_rev, server_rev, thread_id, author, via, created_at, updated_at, library_type)
             VALUES(?1,?2,?3,?4,?5,1,0,?6,?7,?8,?9,?10,?11)",
            params![
                target.artifact_id,
                input.slug,
                input.title,
                legacy_kind(input.kind).as_str(),
                private_int,
                target.thread_id,
                author,
                via,
                now as i64,
                now as i64,
                library_type
            ],
        )?;
    } else if input.kind == ArtifactKind::Form {
        tx.execute(
            "UPDATE artifacts SET title = ?1, private = ?2, current_rev = ?3, server_rev = server_rev + 1, updated_at = ?4, library_type = ?6 WHERE id = ?5",
            params![
                input.title,
                private_int,
                target.next_rev as i64,
                now as i64,
                target.artifact_id,
                library_type
            ],
        )?;
    } else {
        tx.execute(
            "UPDATE artifacts SET title = ?1, private = ?2, current_rev = ?3, updated_at = ?4, kind = ?6, library_type = ?7 WHERE id = ?5",
            params![
                input.title,
                private_int,
                target.next_rev as i64,
                now as i64,
                target.artifact_id,
                legacy_kind(input.kind).as_str(),
                library_type
            ],
        )?;
    }

    tx.execute(
        "INSERT INTO artifact_revisions(artifact_id, rev, title, body_text, payload_json, rendered_html, content_hash, author, via, created_at, private, kind, entry)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
        params![
            target.artifact_id,
            target.next_rev as i64,
            input.title,
            prepared.body_text,
            payload_json,
            prepared.rendered_html,
            content_hash,
            author,
            via,
            now as i64,
            private_int,
            input.kind.as_str(),
            prepared.entry
        ],
    )?;

    tx.execute(
        "INSERT INTO fts_artifacts(artifact_id, source_kind, title, body) VALUES(?1, 'artifact', ?2, ?3)",
        params![target.artifact_id, input.title, prepared.fts_body],
    )?;
    let fts_rowid = tx.last_insert_rowid();
    tx.execute(
        "INSERT INTO fts_artifact_revs(fts_rowid, artifact_id, artifact_rev) VALUES(?1, ?2, ?3)",
        params![fts_rowid, target.artifact_id, target.next_rev as i64],
    )?;
    if input.kind == ArtifactKind::Form
        && let Some(ref tid) = target.thread_id
    {
        crate::delivery::sync_form_delivery_on_conn(tx, tid, &target.artifact_id)?;
    }
    Ok(())
}

/// Clear any prior human approval stamp on `thread_id` (even when the parent thread is trashed)
/// through `postbox_core::apply(Command::ClearApproval)` inside the publish transaction.
fn clear_thread_approval_on_tx(
    tx: &Transaction<'_>,
    cfg: Config,
    thread_id: &str,
    principal: &Principal,
    now: u64,
) -> Result<bool, ArtifactStoreError> {
    let row: Option<(String, bool)> = tx
        .query_row(
            "SELECT state_json, trashed_at IS NOT NULL FROM threads WHERE id = ?1",
            params![thread_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((raw, trashed)) = row else {
        return Ok(false);
    };
    let current: ThreadRecord = serde_json::from_str(&raw)?;
    if current.approval.pending || current.approval.approved_by.is_none() {
        return Ok(false);
    }
    let outcome = apply(&current, &Command::ClearApproval, cfg)
        .map_err(|e| ArtifactStoreError::Artifact(ArtifactError::Validation(e.to_string())))?;
    let next_json = serde_json::to_string(&outcome.next)?;
    let next_phase = crate::phase_label(&outcome.next.state);
    let next_due = crate::next_due_at(&outcome.next.state);
    let now_i64 = now.min(i64::MAX as u64) as i64;
    tx.execute(
        "UPDATE threads SET state_json = ?1, phase = ?2, next_due_at = ?3,
             updated_at = CASE WHEN ?4 THEN updated_at ELSE ?5 END
         WHERE id = ?6",
        params![next_json, next_phase, next_due, trashed, now_i64, thread_id],
    )?;
    let detail = serde_json::to_string(&Command::ClearApproval)?;
    let actor_id = match principal {
        Principal::Human { id } | Principal::Agent { id } => id.as_str(),
        Principal::Public => "public",
    };
    tx.execute(
        "INSERT INTO audit(at, thread_id, via, actor, action, detail) VALUES(?1,?2,?3,?4,'command',?5)",
        params![now_i64, thread_id, principal.via_label(), actor_id, detail],
    )?;
    tx.execute(
        "UPDATE approval_scopes SET approved_artifact_id = NULL, approved_artifact_rev = NULL WHERE thread_id = ?1",
        params![thread_id],
    )?;
    Ok(true)
}

fn map_artifact_fts5_err(err: rusqlite::Error) -> ArtifactStoreError {
    if crate::is_fts5_query_error(&err) {
        ArtifactError::Validation("invalid search query".into()).into()
    } else {
        ArtifactStoreError::Sql(err)
    }
}

impl Store {
    /// Publish a new artifact (rev 1) or append an immutable revision (rev N+1).
    pub fn publish_artifact(
        &mut self,
        input: PublishArtifactInput,
        principal: &Principal,
        now: u64,
    ) -> Result<PublishArtifactResult, ArtifactStoreError> {
        self.publish_bundle(input, BundleInput::default(), principal, now)
    }

    /// Publish a revision with files. Every blob must be complete in the blob index.
    pub fn publish_bundle(
        &mut self,
        input: PublishArtifactInput,
        bundle: BundleInput,
        principal: &Principal,
        now: u64,
    ) -> Result<PublishArtifactResult, ArtifactStoreError> {
        self.publish_from(input, bundle, principal, None, now)
    }

    /// Publish from one session of a token. `principal` has the rights. `session` is the key of the
    /// session, which only gives the artifact its name.
    pub fn publish_from(
        &mut self,
        input: PublishArtifactInput,
        bundle: BundleInput,
        principal: &Principal,
        session: Option<&str>,
        now: u64,
    ) -> Result<PublishArtifactResult, ArtifactStoreError> {
        let prepared = prepare_publish(input, bundle, principal)?;
        self.commit_prepared_publish(prepared, principal, session, now)
    }

    /// Commit a pre-scanned, pre-rendered [`PreparedPublish`] inside a short `BEGIN IMMEDIATE`
    /// transaction without running scanner regexes or HTML/Markdown sanitization under the lock.
    pub fn commit_prepared_publish(
        &mut self,
        prepared: PreparedPublish,
        principal: &Principal,
        session: Option<&str>,
        now: u64,
    ) -> Result<PublishArtifactResult, ArtifactStoreError> {
        let (author, via) = principal_identity(principal)?;
        let PreparedPublish {
            input,
            bundle,
            warnings,
            prepared: pre_content,
            finalized,
        } = prepared;

        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut target = resolve_target_revision(&tx, &input, principal, author, via, now)?;

        let (prepared, payload_json, content_hash) = match finalized {
            Some(fin) => (pre_content, fin.payload_json, fin.content_hash),
            None => {
                let content = finalize_card_content(
                    &target.artifact_id,
                    target.next_rev,
                    author,
                    &input,
                    pre_content.body_text,
                    pre_content.payload,
                )?;
                let payload_json = serde_json::to_string(&content.payload)?;
                let content_hash = compute_content_hash(
                    &input.title,
                    &content.body_text,
                    &payload_json,
                    &bundle.files,
                );
                (content, payload_json, content_hash)
            }
        };

        // Create the linked thread only after scanner + schema validation succeed so rejected
        // publishes never leave empty orphan threads behind.
        if input.create_thread && target.thread_id.is_none() && input.artifact_id.is_none() {
            let thread_slug = input
                .thread_slug
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&input.slug);
            let initial_state = match input.initial_phase {
                InitialThreadPhase::Inbox => ThreadState::Inbox,
                InitialThreadPhase::WaitingAgent => ThreadState::WaitingAgent {
                    target: Target::Any,
                },
            };
            let (new_tid, _) = crate::insert_thread_on_tx(
                &tx,
                thread_slug,
                &input.title,
                initial_state,
                std::iter::empty(),
                now,
            )
            .map_err(|e| match e {
                crate::StoreError::Sql(sql) => ArtifactStoreError::Sql(sql),
                crate::StoreError::Json(j) => ArtifactStoreError::Json(j),
                other => ArtifactStoreError::Artifact(ArtifactError::Validation(other.to_string())),
            })?;
            target.thread_id = Some(new_tid);
        }

        write_artifact_rows(
            &tx,
            &target,
            &input,
            &prepared,
            &payload_json,
            &content_hash,
            author,
            via,
            now,
        )?;
        if target.next_rev == 1 {
            tx.execute("UPDATE artifacts SET session = ?2 WHERE id = ?1", params![target.artifact_id, session])?;
        } else if let Some(ref tid) = target.thread_id {
            clear_thread_approval_on_tx(&tx, self.cfg, tid, principal, now)?;
        }
        insert_files(&tx, &target.artifact_id, target.next_rev, &bundle.files, now)?;
        tx.commit()?;

        let artifact = ArtifactRecord {
            id: target.artifact_id.clone(),
            slug: target.slug,
            title: input.title.clone(),
            kind: input.kind,
            private: input.policy.private,
            current_rev: target.next_rev,
            server_rev: target.server_rev,
            thread_id: target.thread_id,
            author_handle: self.artifact_author_handle(&target.artifact_id)?,
            author: target.owner_author,
            via: target.owner_via,
            created_at: target.created_at,
            updated_at: now,
        };
        let revision = ArtifactRevision {
            artifact_id: target.artifact_id,
            rev: target.next_rev,
            title: input.title,
            body_text: prepared.body_text,
            payload: prepared.payload,
            rendered_html: prepared.rendered_html.filter(|_| input.kind != ArtifactKind::Files),
            content_hash,
            author: author.to_string(),
            via: via.to_string(),
            created_at: now,
            private: input.policy.private,
            kind: input.kind,
            entry: prepared.entry,
        };
        Ok(PublishArtifactResult {
            artifact,
            revision,
            warnings,
        })
    }

    /// The name of the session that published an artifact first.
    pub fn artifact_author_handle(&self, artifact_id: &str) -> Result<String, ArtifactStoreError> {
        let name = self.conn.query_row(
            "SELECT COALESCE(a.session, a.author), a.via, h.handle FROM artifacts a
             LEFT JOIN handles h ON h.principal_id = COALESCE(a.session, a.author) WHERE a.id = ?1",
            [artifact_id],
            |r| Ok(author_name(r.get(2)?, &r.get::<_, String>(0)?, &r.get::<_, String>(1)?)),
        )?;
        Ok(name)
    }

    pub fn list_artifacts(
        &self,
        kind: Option<ArtifactKind>,
        include_private: bool,
        limit: usize,
    ) -> Result<Vec<ArtifactRecord>, ArtifactStoreError> {
        self.list_artifacts_page(kind, include_private, limit, 0)
            .map(|(rows, _)| rows)
    }

    /// Paginated list of live artifacts ordered deterministically (`updated_at DESC, id DESC`).
    /// Returns `(page_rows, has_more)`.
    pub fn list_artifacts_page(
        &self,
        kind: Option<ArtifactKind>,
        include_private: bool,
        limit: usize,
        offset: usize,
    ) -> Result<(Vec<ArtifactRecord>, bool), ArtifactStoreError> {
        let lim = limit.clamp(1, 200);
        let Ok(offset_i64) = i64::try_from(offset) else {
            return Ok((Vec::new(), false));
        };
        let fetch_lim = (lim + 1) as i64;
        let kind_sql = effective_kind_sql("artifacts");
        let kind_filter = if kind.is_some() {
            format!("AND {kind_sql} = ?3")
        } else {
            String::new()
        };
        let private_filter = if include_private { "" } else { "AND private = 0" };
        let sql = format!(
            "SELECT {} FROM artifacts WHERE trashed_at IS NULL {kind_filter} {private_filter}
             ORDER BY updated_at DESC, id DESC LIMIT ?1 OFFSET ?2",
            artifact_columns()
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let mut rows = match kind {
            Some(k) => stmt
                .query_map(params![fetch_lim, offset_i64, k.as_str()], row_to_artifact)?
                .collect::<Result<Vec<_>, _>>()?,
            None => stmt
                .query_map(params![fetch_lim, offset_i64], row_to_artifact)?
                .collect::<Result<Vec<_>, _>>()?,
        };
        let has_more = rows.len() > lim;
        if has_more {
            rows.truncate(lim);
        }
        Ok((rows, has_more))
    }

    /// Live artifacts linked to one thread (its attachments), newest first.
    /// The kind filter runs before the limit.
    pub fn list_thread_artifacts(
        &self,
        thread_id: &str,
        kind: Option<ArtifactKind>,
        include_private: bool,
        limit: usize,
    ) -> Result<Vec<ArtifactRecord>, ArtifactStoreError> {
        self.list_thread_artifacts_page(thread_id, kind, include_private, limit, 0)
            .map(|(rows, _)| rows)
    }

    /// Paginated live artifacts linked to one thread (`updated_at DESC, id DESC`).
    /// Returns `(page_rows, has_more)`.
    pub fn list_thread_artifacts_page(
        &self,
        thread_id: &str,
        kind: Option<ArtifactKind>,
        include_private: bool,
        limit: usize,
        offset: usize,
    ) -> Result<(Vec<ArtifactRecord>, bool), ArtifactStoreError> {
        let lim = limit.clamp(1, 200);
        let Ok(offset_i64) = i64::try_from(offset) else {
            return Ok((Vec::new(), false));
        };
        let fetch_lim = (lim + 1) as i64;
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {} FROM artifacts WHERE trashed_at IS NULL AND thread_id = ?1 AND (?2 OR private = 0)
               AND (?3 IS NULL OR {} = ?3)
             ORDER BY updated_at DESC, id DESC LIMIT ?4 OFFSET ?5",
            artifact_columns(),
            effective_kind_sql("artifacts")
        ))?;
        let mut rows = stmt
            .query_map(
                params![
                    thread_id,
                    include_private,
                    kind.map(|k| k.as_str()),
                    fetch_lim,
                    offset_i64,
                ],
                row_to_artifact,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        let has_more = rows.len() > lim;
        if has_more {
            rows.truncate(lim);
        }
        Ok((rows, has_more))
    }

    pub fn search_artifacts(
        &self,
        query: &str,
        include_private: bool,
        limit: usize,
    ) -> Result<Vec<ArtifactSearchHit>, ArtifactStoreError> {
        self.search_artifacts_page(query, include_private, limit, 0)
            .map(|(hits, _)| hits)
    }

    /// Paginated FTS5 artifact search with deterministic ordering (`bm25`, `updated_at DESC`, `rowid DESC`).
    /// Returns `(page_hits, has_more)`.
    pub fn search_artifacts_page(
        &self,
        query: &str,
        include_private: bool,
        limit: usize,
        offset: usize,
    ) -> Result<(Vec<ArtifactSearchHit>, bool), ArtifactStoreError> {
        // Enforce the unified structural FTS5 validator before any public-row short-circuit so
        // malformed or abusive queries always return 400 without scanning private rows.
        let trimmed = crate::validate_fts5_artifact_query(query)?;

        // PB-B05: Short-circuit unauthenticated searches when zero public artifacts exist
        // so anonymous callers cannot trigger full FTS5 scans across private rows.
        if !include_private {
            let has_public: bool = self.conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM artifacts WHERE trashed_at IS NULL AND private = 0 LIMIT 1)",
                [],
                |r| r.get(0),
            )?;
            if !has_public {
                return Ok((Vec::new(), false));
            }
        }

        let lim = limit.clamp(1, 100);
        let Ok(offset_i64) = i64::try_from(offset) else {
            return Ok((Vec::new(), false));
        };
        let fetch_lim = (lim + 1) as i64;
        let kind_sql = effective_kind_sql("a");
        let sql = if include_private {
            format!("SELECT f.artifact_id, a.title, {kind_sql}, f.source_kind, snippet(fts_artifacts, 3, '[', ']', '...', 16)
             FROM fts_artifacts f
             JOIN artifacts a ON a.id = f.artifact_id
             WHERE a.trashed_at IS NULL
               AND fts_artifacts MATCH ?1
             ORDER BY bm25(fts_artifacts), a.updated_at DESC, f.rowid DESC
             LIMIT ?2 OFFSET ?3")
        } else {
            format!("SELECT f.artifact_id, a.title, {kind_sql}, f.source_kind, snippet(fts_artifacts, 3, '[', ']', '...', 16)
             FROM fts_artifacts f
             JOIN artifacts a ON a.id = f.artifact_id
             WHERE a.trashed_at IS NULL
               AND a.private = 0
               AND NOT EXISTS (
                   SELECT 1 FROM fts_artifact_revs fr
                   JOIN artifact_revisions r
                     ON r.artifact_id = fr.artifact_id AND r.rev = fr.artifact_rev
                   WHERE fr.fts_rowid = f.rowid AND r.private = 1
               )
               AND fts_artifacts MATCH ?1
             ORDER BY bm25(fts_artifacts), a.updated_at DESC, f.rowid DESC
             LIMIT ?2 OFFSET ?3")
        };
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt
            .query_map(params![trimmed, fetch_lim, offset_i64], |r| {
                let kind_raw: String = r.get(2)?;
                let kind =
                    ArtifactKind::parse(&kind_raw).map_err(|_| rusqlite::Error::InvalidQuery)?;
                Ok(ArtifactSearchHit {
                    artifact_id: r.get(0)?,
                    title: r.get(1)?,
                    kind,
                    source_kind: r.get(3)?,
                    snippet: r.get(4)?,
                })
            })
            .map_err(map_artifact_fts5_err)?;
        let mut hits = Vec::new();
        for row in rows {
            hits.push(row.map_err(map_artifact_fts5_err)?);
        }
        let has_more = hits.len() > lim;
        if has_more {
            hits.truncate(lim);
        }
        Ok((hits, has_more))
    }

    pub fn get_artifact(
        &self,
        artifact_id: &str,
        rev: Option<u64>,
    ) -> Result<ArtifactWithRevision, ArtifactStoreError> {
        let artifact = self
            .conn
            .query_row(
                &format!(
                    "SELECT {} FROM artifacts WHERE id = ?1 AND trashed_at IS NULL",
                    artifact_columns()
                ),
                params![artifact_id],
                row_to_artifact,
            )
            .optional()?
            .ok_or_else(|| ArtifactStoreError::NotFound(artifact_id.to_string()))?;

        let target_rev = rev.unwrap_or(artifact.current_rev);
        let revision = self
            .conn
            .query_row(
                &format!(
                    "SELECT {REVISION_COLUMNS} FROM artifact_revisions WHERE artifact_id = ?1 AND rev = ?2"
                ),
                params![artifact_id, target_rev as i64],
                |r| row_to_revision(r, artifact.kind),
            )
            .optional()?
            .ok_or_else(|| {
                ArtifactStoreError::TargetNotFound(format!("rev {target_rev}"), artifact_id.into())
            })?;

        Ok(ArtifactWithRevision { artifact, revision })
    }

    /// Lightweight metadata lookup for a live artifact and its current revision's privacy flag,
    /// avoiding `body_text` reads, payload JSON parsing, and HTML re-sanitization.
    pub fn get_artifact_meta(
        &self,
        artifact_id: &str,
    ) -> Result<ArtifactMeta, ArtifactStoreError> {
        let sql = format!(
            "SELECT {}, (
                 SELECT r.private FROM artifact_revisions r
                 WHERE r.artifact_id = artifacts.id AND r.rev = artifacts.current_rev
             )
             FROM artifacts
             WHERE artifacts.id = ?1 AND artifacts.trashed_at IS NULL",
            artifact_columns()
        );
        let row: Option<(ArtifactRecord, Option<i64>)> = self
            .conn
            .query_row(&sql, params![artifact_id], |r| {
                let artifact = row_to_artifact(r)?;
                let rev_private: Option<i64> = r.get(14)?;
                Ok((artifact, rev_private))
            })
            .optional()?;
        let (artifact, rev_private) =
            row.ok_or_else(|| ArtifactStoreError::NotFound(artifact_id.to_string()))?;
        let rev_private = rev_private.ok_or_else(|| {
            ArtifactStoreError::TargetNotFound(
                format!("rev {}", artifact.current_rev),
                artifact_id.into(),
            )
        })?;
        Ok(ArtifactMeta {
            artifact,
            revision_private: rev_private != 0,
        })
    }

    /// Lightweight current-revision card lookup without HTML re-sanitization (`sanitize_document`).
    pub fn get_artifact_card(
        &self,
        artifact_id: &str,
    ) -> Result<ArtifactCardRecord, ArtifactStoreError> {
        let sql = format!(
            "SELECT a.id, a.title, {}, a.private, a.current_rev, a.author,
                    r.private, r.payload_json, r.body_text
             FROM artifacts a
             LEFT JOIN artifact_revisions r
               ON r.artifact_id = a.id AND r.rev = a.current_rev
             WHERE a.id = ?1 AND a.trashed_at IS NULL",
            effective_kind_sql("a")
        );
        type CardRow = (
            String,
            String,
            String,
            i64,
            i64,
            String,
            Option<i64>,
            Option<String>,
            Option<String>,
        );
        let row: Option<CardRow> = self
            .conn
            .query_row(&sql, params![artifact_id], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                ))
            })
            .optional()?;
        let (
            id,
            title,
            kind_raw,
            private_int,
            current_rev,
            author,
            rev_private,
            payload_raw,
            body_text,
        ) = row.ok_or_else(|| ArtifactStoreError::NotFound(artifact_id.to_string()))?;
        let kind = ArtifactKind::parse(&kind_raw)?;
        let rev = current_rev as u64;
        let (Some(rev_private), Some(payload_raw), Some(body_text)) =
            (rev_private, payload_raw, body_text)
        else {
            return Err(ArtifactStoreError::TargetNotFound(
                format!("rev {rev}"),
                artifact_id.into(),
            ));
        };
        let payload: serde_json::Value =
            serde_json::from_str(&payload_raw).unwrap_or_else(|_| serde_json::json!({}));
        let description = payload
            .get("description")
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_else(|| {
                body_text
                    .lines()
                    .find(|l| !l.trim().is_empty())
                    .unwrap_or("Postbox artifact")
                    .to_string()
            });
        let tags: Vec<String> = payload
            .get("tags")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        Ok(ArtifactCardRecord {
            id,
            title,
            kind,
            rev,
            author,
            private: private_int != 0,
            revision_private: rev_private != 0,
            description,
            tags,
        })
    }

    pub fn list_artifact_revisions(
        &self,
        artifact_id: &str,
    ) -> Result<Vec<ArtifactRevision>, ArtifactStoreError> {
        let kind = self.get_artifact(artifact_id, None)?.artifact.kind;
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {REVISION_COLUMNS} FROM artifact_revisions WHERE artifact_id = ?1 ORDER BY rev ASC"
        ))?;
        let revs = stmt
            .query_map(params![artifact_id], |r| row_to_revision(r, kind))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(revs)
    }
}
