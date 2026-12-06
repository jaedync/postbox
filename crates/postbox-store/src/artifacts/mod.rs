//! SQLite persistence and FTS5 indexing for immutable Postbox artifacts,
//! form answers, diff hunk reviews, gallery decisions, anchored comments,
//! and Web Push subscriptions.

mod comments;
mod content;
mod forms;
mod publish;
mod push;
mod reviews;
mod schema;
mod types;

#[cfg(test)]
mod tests;

pub(crate) use schema::migrate;
pub use types::*;
