//! What went wrong in a browser. A page sends the place and the error, never the content of a thread, so an agent
//! finds a fault before its reader has to describe it. Equal errors of one release share one row with a count.
use rusqlite::{params, Connection, Row};
use serde::Serialize;

use crate::{Store, StoreError};

/// The newest rows of each reader stay, so one of them cannot push out the errors of the others.
const MAX_ROWS: u32 = 500;
const MAX_LISTED: u32 = 200;
const MAX_NAME_CHARS: usize = 80;
const MAX_TEXT_CHARS: usize = 400;

pub(crate) fn init_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS client_errors (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            reader TEXT NOT NULL,
            area TEXT NOT NULL,
            step TEXT NOT NULL,
            name TEXT NOT NULL,
            message TEXT NOT NULL,
            source TEXT NOT NULL,
            device TEXT NOT NULL,
            ui_version TEXT NOT NULL,
            count INTEGER NOT NULL DEFAULT 1,
            first_at INTEGER NOT NULL,
            last_at INTEGER NOT NULL,
            UNIQUE(reader, area, step, name, message, source, device, ui_version)
        );
        CREATE INDEX IF NOT EXISTS idx_client_errors_last ON client_errors(last_at);",
    )?;
    Ok(())
}

#[derive(Debug, Clone, Default)]
pub struct NewClientError {
    /// The part of the app, for example `push`, and what it did, for example `subscribe`.
    pub area: String,
    pub step: String,
    pub name: String,
    pub message: String,
    /// The first lines of the stack.
    pub source: String,
    pub device: String,
    pub ui_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ClientError {
    pub id: i64,
    pub reader: String,
    pub area: String,
    pub step: String,
    pub name: String,
    pub message: String,
    pub source: String,
    pub device: String,
    pub ui_version: String,
    pub count: u64,
    pub first_at: u64,
    pub last_at: u64,
}

/// One line of plain text. The text comes from a browser, and it goes to logs and to agents.
fn clean(text: &str, max: usize) -> String {
    let words: Vec<&str> = text.split(|c: char| c.is_whitespace() || c.is_control()).filter(|word| !word.is_empty()).collect();
    words.join(" ").chars().take(max).collect()
}

fn row(r: &Row<'_>) -> rusqlite::Result<ClientError> {
    Ok(ClientError {
        id: r.get(0)?,
        reader: r.get(1)?,
        area: r.get(2)?,
        step: r.get(3)?,
        name: r.get(4)?,
        message: r.get(5)?,
        source: r.get(6)?,
        device: r.get(7)?,
        ui_version: r.get(8)?,
        count: r.get(9)?,
        first_at: r.get(10)?,
        last_at: r.get(11)?,
    })
}

const COLUMNS: &str = "id, reader, area, step, name, message, source, device, ui_version, count, first_at, last_at";

impl Store {
    pub fn record_client_error(&mut self, reader: &str, error: &NewClientError, now: u64) -> Result<ClientError, StoreError> {
        let name = |text: &str| clean(text, MAX_NAME_CHARS);
        let long = |text: &str| clean(text, MAX_TEXT_CHARS);
        let saved = self.conn.query_row(
            &format!(
                "INSERT INTO client_errors(reader, area, step, name, message, source, device, ui_version, first_at, last_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?9)
                 ON CONFLICT(reader, area, step, name, message, source, device, ui_version)
                 DO UPDATE SET count = count + 1, last_at = MAX(last_at, excluded.last_at)
                 RETURNING {COLUMNS}"
            ),
            params![reader, name(&error.area), name(&error.step), name(&error.name), long(&error.message), long(&error.source), name(&error.device), name(&error.ui_version), now],
            row,
        )?;
        self.conn.execute(
            "DELETE FROM client_errors WHERE reader = ?1
             AND id NOT IN (SELECT id FROM client_errors WHERE reader = ?1 ORDER BY last_at DESC, id DESC LIMIT ?2)",
            params![reader, MAX_ROWS],
        )?;
        Ok(saved)
    }

    /// The errors that came at `since` or later, newest first.
    pub fn list_client_errors(&self, since: u64) -> Result<Vec<ClientError>, StoreError> {
        let mut query = self.conn.prepare(&format!(
            "SELECT {COLUMNS} FROM client_errors WHERE last_at >= ?1 ORDER BY last_at DESC, id DESC LIMIT {MAX_LISTED}"
        ))?;
        let rows = query.query_map([since], row)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use postbox_core::Config;

    fn error(step: &str) -> NewClientError {
        NewClientError { area: "push".into(), step: step.into(), name: "HttpError".into(), message: "400".into(), device: "iPhone".into(), ..Default::default() }
    }

    #[test]
    fn equal_errors_count_up_and_only_the_newest_rows_stay() {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        for at in [10, 30, 20] {
            store.record_client_error("human:owner", &error("save"), at).unwrap();
        }
        let listed = store.list_client_errors(0).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!((listed[0].count, listed[0].first_at, listed[0].last_at), (3, 10, 30));
        for n in 0..u64::from(MAX_ROWS) + 5 {
            store.record_client_error("human:owner", &error(&format!("step {n}")), 100 + n).unwrap();
        }
        let left: u32 = store.conn.query_row("SELECT count(*) FROM client_errors", [], |r| r.get(0)).unwrap();
        assert_eq!(left, MAX_ROWS);
        store.record_client_error("agent:mira", &error("other"), 1).unwrap();
        store.record_client_error("human:owner", &error("last"), 700).unwrap();
        let kept: u32 = store.conn.query_row("SELECT count(*) FROM client_errors WHERE reader = 'agent:mira'", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, 1, "the limit is for each reader");
        let newest = store.list_client_errors(600).unwrap();
        assert_eq!((newest.len(), newest[0].step.as_str(), newest[1].step.as_str()), (6, "last", "step 504"));
    }

    #[test]
    fn a_text_of_a_browser_is_one_short_line() {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let bad = NewClientError { message: format!("line\none\u{1b}[2J {}", "x".repeat(900)), ..error("a\0b") };
        let saved = store.record_client_error("human:owner", &bad, 1).unwrap();
        assert_eq!(saved.step, "a b");
        assert!(saved.message.starts_with("line one [2J x"));
        assert_eq!(saved.message.chars().count(), MAX_TEXT_CHARS);
    }
}
