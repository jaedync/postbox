//! SQLite persistence and FTS5 indexing for immutable Postbox artifacts,
//! form answers, diff hunk reviews, gallery decisions, anchored comments,
//! and Web Push subscriptions.

mod answer_events;
mod comments;
mod content;
mod files;
mod forms;
mod library;
mod publish;
mod push;
mod reads;
mod reviews;
mod schema;
mod types;

#[cfg(test)]
mod tests;

pub(crate) use files::effective_kind_sql;
pub(crate) use schema::{migrate, migrate_library_index};
pub(crate) use publish::author_name;
pub use content::{prepare_publish, PreparedPublish};
pub use forms::MAX_FORM_FEEDBACK_CHARS;
pub use publish::{watch_html_read_sanitizations, ArtifactCardRecord, HtmlReadSanitizeProbe};
pub use answer_events::{AnswerEvent, AnswerTarget, GateDecision};
pub(crate) use files::PosterLink;
pub use library::{LibraryCursor, LibraryItem, LibraryPage, LibraryQuery, LibraryType, PreviewSource};
pub use files::{BlobRecord, LiveRevision, RevisionFilesSummary, RevisionView, ThreadArtifactView};
pub use push::{PushJob, PushTarget};
pub use reads::ArtifactReadReceipt;
pub use types::*;
