//! The library: every live artifact that a reader may see, newest first, with its type
//! and the start of its content for a preview. Read-only.

use std::collections::{BTreeMap, HashMap};

use postbox_artifacts::bundle::{viewer_for, Viewer};
use postbox_artifacts::preview::SOURCE_BYTES;
use postbox_artifacts::ArtifactKind;
use serde::Serialize;

use crate::Store;

use super::publish::{artifact_columns, author_name, row_to_artifact};
use super::types::{ArtifactRecord, ArtifactStoreError};

/// Larger form and dashboard payloads get no preview: they are rare, and reading one costs time.
const PAYLOAD_BYTES: usize = 64 * 1024;
const MAX_CURSOR_ID: usize = 128;

/// What a reader sees an artifact as. It follows the kind, and for a bundle the viewer of its entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LibraryType {
    Document,
    Page,
    Form,
    Image,
    Video,
    Audio,
    Model,
    Data,
    Diff,
    Other,
}

impl LibraryType {
    pub const ALL: [Self; 10] = [
        Self::Document, Self::Page, Self::Form, Self::Image, Self::Video,
        Self::Audio, Self::Model, Self::Data, Self::Diff, Self::Other,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Document => "document",
            Self::Page => "page",
            Self::Form => "form",
            Self::Image => "image",
            Self::Video => "video",
            Self::Audio => "audio",
            Self::Model => "model",
            Self::Data => "data",
            Self::Diff => "diff",
            Self::Other => "other",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|t| t.as_str() == raw)
    }

    /// Type of a revision. Only a bundle reads its entry, as `RevisionFilesSummary::view` does.
    pub fn of(kind: ArtifactKind, entry: Option<&str>) -> Self {
        match kind {
            ArtifactKind::Markdown => Self::Document,
            ArtifactKind::Html => Self::Page,
            ArtifactKind::Form => Self::Form,
            ArtifactKind::Gallery => Self::Image,
            ArtifactKind::Motion => Self::Video,
            ArtifactKind::Dashboard => Self::Data,
            ArtifactKind::Diff => Self::Diff,
            ArtifactKind::Card => Self::Other,
            ArtifactKind::Files => Self::of_viewer(entry.map_or(Viewer::Folder, viewer_for)),
        }
    }

    fn of_viewer(viewer: Viewer) -> Self {
        match viewer {
            Viewer::Markdown | Viewer::Text | Viewer::Pdf => Self::Document,
            Viewer::Page => Self::Page,
            Viewer::Image => Self::Image,
            Viewer::Video => Self::Video,
            Viewer::Audio => Self::Audio,
            Viewer::Model => Self::Model,
            Viewer::Table => Self::Data,
            Viewer::Folder | Viewer::Download => Self::Other,
        }
    }
}

/// Place in the list: the last item of a page. The id breaks ties of the same second.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct LibraryCursor {
    pub updated_at: u64,
    pub id: String,
}

impl LibraryCursor {
    /// Parse "<updated_at>.<id>". None for anything else.
    pub fn parse(raw: &str) -> Option<Self> {
        let (time, id) = raw.split_once('.')?;
        let valid_id = (1..=MAX_CURSOR_ID).contains(&id.len())
            && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'));
        let valid_time = (1..=20).contains(&time.len()) && time.bytes().all(|b| b.is_ascii_digit());
        if !valid_id || !valid_time {
            return None;
        }
        Some(Self { updated_at: time.parse().ok()?, id: id.to_string() })
    }
}

impl std::fmt::Display for LibraryCursor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}", self.updated_at, self.id)
    }
}

/// One request for a page of the library.
#[derive(Debug, Clone, Default)]
pub struct LibraryQuery {
    /// Lower-case words. Each must be in the title or in the author name.
    pub words: Vec<String>,
    pub library_type: Option<LibraryType>,
    pub before: Option<LibraryCursor>,
    pub limit: usize,
}

/// The start of the content that a preview reads. The server reads stored files itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreviewSource {
    None,
    Markdown(Vec<u8>),
    Diff(Vec<u8>),
    Form(String),
    Dashboard(String),
    File { sha256: String, viewer: Viewer },
}

#[derive(Debug, Clone)]
pub struct LibraryItem {
    pub record: ArtifactRecord,
    pub library_type: LibraryType,
    pub source: PreviewSource,
}

#[derive(Debug, Clone)]
pub struct LibraryPage {
    pub items: Vec<LibraryItem>,
    /// Items that match the words, of all types. The type filter does not apply.
    pub all: u64,
    pub counts: BTreeMap<LibraryType, u64>,
    pub next: Option<LibraryCursor>,
}

/// One row of the scan: enough to filter, count and place an item.
struct Entry {
    cursor: LibraryCursor,
    library_type: LibraryType,
}

/// Indexed page queries for the default (non-`words`) path. Each uses either
/// `idx_artifacts_live_updated` or `idx_artifacts_live_type_updated` with zero temp B-tree sorts.
const PAGE_ALL_SQL: &str = "SELECT a.id, a.updated_at, a.library_type
     FROM artifacts a
     LEFT JOIN threads t ON t.id = a.thread_id
     WHERE a.trashed_at IS NULL AND t.trashed_at IS NULL
     ORDER BY a.updated_at DESC, a.id DESC
     LIMIT ?1";

const PAGE_ALL_BEFORE_SQL: &str = "SELECT a.id, a.updated_at, a.library_type
     FROM artifacts a
     LEFT JOIN threads t ON t.id = a.thread_id
     WHERE a.trashed_at IS NULL AND t.trashed_at IS NULL
       AND (a.updated_at, a.id) < (?1, ?2)
     ORDER BY a.updated_at DESC, a.id DESC
     LIMIT ?3";

const PAGE_TYPE_SQL: &str = "SELECT a.id, a.updated_at, a.library_type
     FROM artifacts a
     LEFT JOIN threads t ON t.id = a.thread_id
     WHERE a.trashed_at IS NULL AND t.trashed_at IS NULL
       AND a.library_type = ?1
     ORDER BY a.updated_at DESC, a.id DESC
     LIMIT ?2";

const PAGE_TYPE_BEFORE_SQL: &str = "SELECT a.id, a.updated_at, a.library_type
     FROM artifacts a
     LEFT JOIN threads t ON t.id = a.thread_id
     WHERE a.trashed_at IS NULL AND t.trashed_at IS NULL
       AND a.library_type = ?1
       AND (a.updated_at, a.id) < (?2, ?3)
     ORDER BY a.updated_at DESC, a.id DESC
     LIMIT ?4";

/// Per-type counts across live artifacts using covering index `idx_artifacts_live_type_updated`.
const COUNTS_SQL: &str = "SELECT a.library_type, COUNT(*)
     FROM artifacts a
     LEFT JOIN threads t ON t.id = a.thread_id
     WHERE a.trashed_at IS NULL AND t.trashed_at IS NULL
     GROUP BY a.library_type";

/// Search scan used only when `words` is non-empty. Reads denormalized `a.library_type`
/// directly without correlated `artifact_files` / `artifact_revisions` subqueries.
const SEARCH_SCAN_SQL: &str = "SELECT a.id, a.updated_at, a.library_type, a.kind,
        a.title, a.via, COALESCE(a.session, a.author), h.handle
     FROM artifacts a
     LEFT JOIN handles h ON h.principal_id = COALESCE(a.session, a.author)
     LEFT JOIN threads t ON t.id = a.thread_id
     WHERE a.trashed_at IS NULL AND t.trashed_at IS NULL
     ORDER BY a.updated_at DESC, a.id DESC";

fn matches(query: &LibraryQuery, title: &str, author: &str) -> bool {
    let title = title.to_lowercase();
    let author = author.to_lowercase();
    query.words.iter().all(|word| title.contains(word.as_str()) || author.contains(word.as_str()))
}

fn decode_library_type(raw: Option<String>, fallback_kind: Option<String>) -> rusqlite::Result<LibraryType> {
    if let Some(ref s) = raw
        && let Some(t) = LibraryType::parse(s)
    {
        return Ok(t);
    }
    if let Some(ref k) = fallback_kind
        && let Ok(kind) = ArtifactKind::parse(k)
    {
        return Ok(LibraryType::of(kind, None));
    }
    Ok(LibraryType::Other)
}

fn page_entry_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Entry> {
    let library_type = decode_library_type(r.get::<_, Option<String>>(2)?, None)?;
    let cursor = LibraryCursor {
        updated_at: r.get(1)?,
        id: r.get(0)?,
    };
    Ok(Entry { cursor, library_type })
}

fn scan_row(query: &LibraryQuery, r: &rusqlite::Row<'_>) -> rusqlite::Result<Option<Entry>> {
    let library_type = decode_library_type(
        r.get::<_, Option<String>>(2)?,
        r.get::<_, Option<String>>(3)?,
    )?;
    if !query.words.is_empty() {
        let author = author_name(r.get(7)?, &r.get::<_, String>(6)?, &r.get::<_, String>(5)?);
        if !matches(query, &r.get::<_, String>(4)?, &author) {
            return Ok(None);
        }
    }
    let cursor = LibraryCursor { updated_at: r.get(1)?, id: r.get(0)? };
    Ok(Some(Entry { cursor, library_type }))
}

impl Store {
    /// One page of the library, and the count of each type. It has the private items too,
    /// and not the artifact of a thread in the trash.
    pub fn library(&self, query: &LibraryQuery) -> Result<LibraryPage, ArtifactStoreError> {
        if query.words.is_empty() {
            return self.library_indexed(query);
        }
        let mut stmt = self.conn.prepare_cached(SEARCH_SCAN_SQL)?;
        let mut rows = stmt.query([])?;
        let (mut all, mut counts) = (0, BTreeMap::new());
        let (mut page, mut next) = (Vec::new(), None);
        while let Some(row) = rows.next()? {
            let Some(entry) = scan_row(query, row)? else { continue };
            all += 1;
            *counts.entry(entry.library_type).or_insert(0) += 1;
            let wanted = query.library_type.is_none_or(|t| t == entry.library_type)
                && query.before.as_ref().is_none_or(|before| entry.cursor < *before);
            if !wanted || next.is_some() {
                continue;
            }
            if page.len() == query.limit {
                next = page.last().map(|last: &Entry| last.cursor.clone());
                continue;
            }
            page.push(entry);
        }
        let items = self.library_items(page)?;
        Ok(LibraryPage { items, all, counts, next })
    }

    fn library_indexed(&self, query: &LibraryQuery) -> Result<LibraryPage, ArtifactStoreError> {
        let mut counts = BTreeMap::new();
        let mut all = 0u64;
        {
            let mut stmt = self.conn.prepare_cached(COUNTS_SQL)?;
            let rows = stmt.query_map([], |r| {
                Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?))
            })?;
            for row in rows {
                let (raw_type, cnt) = row?;
                let count = cnt.max(0) as u64;
                if count == 0 {
                    continue;
                }
                let lib_type = decode_library_type(raw_type, None)?;
                *counts.entry(lib_type).or_insert(0) += count;
                all += count;
            }
        }

        if query.limit == 0 {
            return Ok(LibraryPage {
                items: Vec::new(),
                all,
                counts,
                next: None,
            });
        }

        let fetch_limit = query.limit.saturating_add(1) as i64;
        // SQLite stores timestamps as signed 64-bit integers; a cursor above `i64::MAX`
        // exceeds every stored timestamp and therefore acts as unbounded.
        let bounded_before = query
            .before
            .as_ref()
            .filter(|b| b.updated_at <= i64::MAX as u64);
        let mut page: Vec<Entry> = match (query.library_type, bounded_before) {
            (None, None) => {
                let mut stmt = self.conn.prepare_cached(PAGE_ALL_SQL)?;
                stmt.query_map(rusqlite::params![fetch_limit], page_entry_row)?
                    .collect::<Result<_, _>>()?
            }
            (None, Some(before)) => {
                let mut stmt = self.conn.prepare_cached(PAGE_ALL_BEFORE_SQL)?;
                stmt.query_map(
                    rusqlite::params![before.updated_at as i64, before.id.as_str(), fetch_limit],
                    page_entry_row,
                )?
                .collect::<Result<_, _>>()?
            }
            (Some(lib_type), None) => {
                let mut stmt = self.conn.prepare_cached(PAGE_TYPE_SQL)?;
                stmt.query_map(
                    rusqlite::params![lib_type.as_str(), fetch_limit],
                    page_entry_row,
                )?
                .collect::<Result<_, _>>()?
            }
            (Some(lib_type), Some(before)) => {
                let mut stmt = self.conn.prepare_cached(PAGE_TYPE_BEFORE_SQL)?;
                stmt.query_map(
                    rusqlite::params![
                        lib_type.as_str(),
                        before.updated_at as i64,
                        before.id.as_str(),
                        fetch_limit
                    ],
                    page_entry_row,
                )?
                .collect::<Result<_, _>>()?
            }
        };

        let next = if page.len() > query.limit {
            page.truncate(query.limit);
            page.last().map(|last| last.cursor.clone())
        } else {
            None
        };
        let items = self.library_items(page)?;
        Ok(LibraryPage { items, all, counts, next })
    }

    /// Records and preview sources of the items on one page, in page order.
    fn library_items(&self, page: Vec<Entry>) -> Result<Vec<LibraryItem>, ArtifactStoreError> {
        let ids: Vec<&str> = page.iter().map(|e| e.cursor.id.as_str()).collect();
        let ids_json = serde_json::to_string(&ids)?;
        let mut stmt = self.conn.prepare_cached(&format!(
            "SELECT {} FROM artifacts WHERE id IN (SELECT value FROM json_each(?1))",
            artifact_columns()
        ))?;
        let mut records: HashMap<String, ArtifactRecord> = stmt
            .query_map([&ids_json], row_to_artifact)?
            .map(|row| row.map(|record| (record.id.clone(), record)))
            .collect::<Result<_, _>>()?;
        let mut sources = self.preview_sources(&ids_json)?;
        let mut items = Vec::with_capacity(page.len());
        for entry in page {
            let Some(record) = records.remove(&entry.cursor.id) else { continue };
            let source = sources.remove(&entry.cursor.id).unwrap_or(PreviewSource::None);
            items.push(LibraryItem { record, library_type: entry.library_type, source });
        }
        Ok(items)
    }
}

/// Only the start of a body leaves SQLite, and a payload only when it is small.
const SOURCE_SQL: &str = "SELECT a.id, COALESCE(r.kind, a.kind), r.entry,
        CASE WHEN COALESCE(r.kind, a.kind) IN ('markdown', 'diff')
             THEN substr(CAST(r.body_text AS BLOB), 1, ?2) END,
        CASE WHEN COALESCE(r.kind, a.kind) IN ('form', 'dashboard') AND octet_length(r.payload_json) <= ?3
             THEN r.payload_json END,
        (SELECT f.sha256 FROM artifact_files f
          WHERE f.artifact_id = r.artifact_id AND f.rev = r.rev AND f.path = r.entry)
     FROM artifacts a
     JOIN artifact_revisions r ON r.artifact_id = a.id AND r.rev = a.current_rev
     WHERE a.id IN (SELECT value FROM json_each(?1))";

/// Viewers of a stored entry file that give a preview.
fn file_previews(viewer: Viewer) -> bool {
    matches!(viewer, Viewer::Markdown | Viewer::Text | Viewer::Table)
}

fn source_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<(String, PreviewSource)> {
    let kind: String = r.get(1)?;
    let kind = ArtifactKind::parse(&kind).map_err(|_| rusqlite::Error::InvalidQuery)?;
    let head = || r.get::<_, Option<Vec<u8>>>(3);
    let payload = || r.get::<_, Option<String>>(4);
    let source = match kind {
        ArtifactKind::Markdown => head()?.map(PreviewSource::Markdown),
        ArtifactKind::Diff => head()?.map(PreviewSource::Diff),
        ArtifactKind::Form => payload()?.map(PreviewSource::Form),
        ArtifactKind::Dashboard => payload()?.map(PreviewSource::Dashboard),
        ArtifactKind::Files => {
            let viewer = r.get::<_, Option<String>>(2)?.map_or(Viewer::Folder, |e| viewer_for(&e));
            let sha256: Option<String> = r.get(5)?;
            sha256.filter(|_| file_previews(viewer)).map(|sha256| PreviewSource::File { sha256, viewer })
        }
        ArtifactKind::Html | ArtifactKind::Gallery | ArtifactKind::Motion | ArtifactKind::Card => None,
    };
    Ok((r.get(0)?, source.unwrap_or(PreviewSource::None)))
}

impl Store {
    fn preview_sources(&self, ids_json: &str) -> Result<HashMap<String, PreviewSource>, ArtifactStoreError> {
        let mut stmt = self.conn.prepare_cached(SOURCE_SQL)?;
        let rows = stmt
            .query_map(rusqlite::params![ids_json, SOURCE_BYTES as i64, PAYLOAD_BYTES as i64], source_row)?
            .collect::<Result<_, _>>()?;
        Ok(rows)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn library_types_follow_the_kind_and_the_entry_of_a_bundle() {
        let of = LibraryType::of;
        assert_eq!(of(ArtifactKind::Markdown, Some("m.glb")), LibraryType::Document);
        assert_eq!(of(ArtifactKind::Html, None), LibraryType::Page);
        assert_eq!(of(ArtifactKind::Card, None), LibraryType::Other);
        for (entry, expected) in [
            (Some("a.md"), LibraryType::Document), (Some("a.txt"), LibraryType::Document),
            (Some("a.pdf"), LibraryType::Document), (Some("a.html"), LibraryType::Page),
            (Some("a.png"), LibraryType::Image), (Some("a.mp4"), LibraryType::Video),
            (Some("a.mp3"), LibraryType::Audio), (Some("a.glb"), LibraryType::Model),
            (Some("a.csv"), LibraryType::Data), (Some("a.bin"), LibraryType::Other),
            (None, LibraryType::Other),
        ] {
            assert_eq!(of(ArtifactKind::Files, entry), expected, "{entry:?}");
        }
        assert!(LibraryType::ALL.iter().all(|t| LibraryType::parse(t.as_str()) == Some(*t)));
    }

    #[test]
    fn library_cursors_parse_only_their_own_form() {
        let cursor = LibraryCursor::parse("17.0190-ab").unwrap();
        assert_eq!((cursor.updated_at, cursor.id.as_str(), cursor.to_string()), (17, "0190-ab", "17.0190-ab".into()));
        for bad in ["", "17", "17.", ".id", "x.id", "1.a b", "1.a%", "99999999999999999999999.a"] {
            assert_eq!(LibraryCursor::parse(bad), None, "{bad}");
        }
        assert_eq!(LibraryCursor::parse(&format!("1.{}", "a".repeat(129))), None);
    }
}
