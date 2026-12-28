//! A private, bounded record per wire address. Never retain credentials, workspace,
//! conversation content, or a principal ID. History does not reserve a handle.

use std::collections::VecDeque;

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::{Store, StoreError};

pub const MAX_EVENTS: usize = 24;
const MAX_CLOSED: usize = 4096;

pub(crate) fn init_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS session_history (
            id INTEGER PRIMARY KEY,
            peer TEXT NOT NULL UNIQUE,
            handle TEXT NOT NULL,
            last_seen_at INTEGER,
            events TEXT NOT NULL,
            active INTEGER NOT NULL CHECK(active IN (0, 1))
        );
        CREATE INDEX IF NOT EXISTS session_history_handle ON session_history(handle, id DESC);
        CREATE INDEX IF NOT EXISTS session_history_active ON session_history(active, id DESC);",
    )?;
    Ok(())
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Fact {
    Registered,
    Heartbeat,
    HeartbeatOverdue,
    HeartbeatExpired,
    Disconnected,
    Returned,
    HubRestarted,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct SessionEvent {
    pub kind: Fact,
    pub at: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SessionHistory {
    pub peer: String,
    pub handle: String,
    pub last_seen_at: Option<u64>,
    pub events: VecDeque<SessionEvent>,
}

impl SessionHistory {
    pub fn active(&self) -> bool {
        matches!(
            self.events.front().map(|event| event.kind),
            Some(Fact::Registered | Fact::Heartbeat | Fact::Returned | Fact::HeartbeatOverdue)
        )
    }
}

pub enum SessionLookup<'a> {
    Peer(&'a str),
    Handle(&'a str),
}

fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<SessionHistory> {
    let events = serde_json::from_str(&row.get::<_, String>(3)?).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(e))
    })?;
    Ok(SessionHistory {
        peer: row.get(0)?,
        handle: row.get(1)?,
        last_seen_at: row.get(2)?,
        events,
    })
}

impl Store {
    pub fn session_history(
        &self,
        lookup: SessionLookup<'_>,
    ) -> Result<Option<SessionHistory>, StoreError> {
        let (sql, key) = match lookup {
            SessionLookup::Peer(peer) => (
                "SELECT peer, handle, last_seen_at, events FROM session_history WHERE peer=?1",
                peer,
            ),
            SessionLookup::Handle(handle) => (
                "SELECT peer, handle, last_seen_at, events FROM session_history WHERE handle=?1 ORDER BY id DESC LIMIT 1",
                handle,
            ),
        };
        Ok(self.conn.query_row(sql, [key], read).optional()?)
    }

    /// Only the hub startup path reads all previously open records.
    pub fn open_session_histories(&self) -> Result<Vec<SessionHistory>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT peer, handle, last_seen_at, events FROM session_history WHERE active=1 ORDER BY id",
        )?;
        Ok(stmt.query_map([], read)?.collect::<Result<_, _>>()?)
    }

    /// One commit per batch, even when many heartbeat deadlines coincide.
    pub fn save_session_histories(
        &mut self,
        records: &[SessionHistory],
        checkpoints: &[(String, u64)],
    ) -> Result<(), StoreError> {
        if records.is_empty() && checkpoints.is_empty() {
            return Ok(());
        }
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        // A checkpoint must not rewrite the event list or change the handle index order.
        if !checkpoints.is_empty() {
            let mut save = tx.prepare_cached(
                "UPDATE session_history SET last_seen_at=?2 WHERE peer=?1 AND active=1",
            )?;
            for (peer, seen_at) in checkpoints {
                if save.execute(params![peer, seen_at])? != 1 {
                    return Err(StoreError::InvalidInput(
                        "session checkpoint missing".into(),
                    ));
                }
            }
        }
        let mut closed = false;
        if !records.is_empty() {
            let mut put = tx.prepare_cached(
                "INSERT OR REPLACE INTO session_history(peer, handle, last_seen_at, events, active)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            for row in records {
                if row.events.is_empty() || row.events.len() > MAX_EVENTS {
                    return Err(StoreError::InvalidInput(
                        "invalid session history size".into(),
                    ));
                }
                closed |= !row.active();
                put.execute(params![
                    row.peer,
                    row.handle,
                    row.last_seen_at,
                    serde_json::to_string(&row.events)?,
                    row.active()
                ])?;
            }
        }
        if closed {
            tx.execute(
                "DELETE FROM session_history WHERE active=0 AND id <= (
                    SELECT id FROM session_history WHERE active=0 ORDER BY id DESC LIMIT 1 OFFSET ?1
                )",
                [MAX_CLOSED],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_recent_closed_peers_without_evicting_an_open_peer() {
        let mut store = Store::open_in_memory(Default::default()).unwrap();
        let mut records: Vec<_> = (0..MAX_CLOSED + 8)
            .map(|n| SessionHistory {
                peer: format!("worker-{n}@lab"),
                handle: "worker".into(),
                last_seen_at: Some(n as u64),
                events: VecDeque::from([SessionEvent {
                    kind: Fact::Disconnected,
                    at: n as u64,
                }]),
            })
            .collect();
        records[0].events[0].kind = Fact::Registered;
        store.save_session_histories(&records, &[]).unwrap();
        let count: usize = store
            .conn
            .query_row("SELECT COUNT(*) FROM session_history", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, MAX_CLOSED + 1);
        assert_eq!(store.open_session_histories().unwrap(), records[..1]);
        assert_eq!(
            store
                .session_history(SessionLookup::Handle("worker"))
                .unwrap()
                .as_ref(),
            records.last()
        );
        assert_eq!(
            store
                .session_history(SessionLookup::Peer("worker-1@lab"))
                .unwrap(),
            None
        );
    }

    #[test]
    fn save_session_histories_uses_begin_immediate() {
        use rusqlite::trace::{TraceEvent, TraceEventCodes};
        use std::cell::RefCell;

        thread_local! {
            static STMTS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
        }
        fn record(event: TraceEvent<'_>) {
            if let TraceEvent::Stmt(_, sql) = event {
                STMTS.with_borrow_mut(|all| all.push(sql.trim().to_ascii_uppercase()));
            }
        }

        STMTS.with_borrow_mut(Vec::clear);
        let mut store = Store::open_in_memory(Default::default()).unwrap();
        store
            .conn
            .trace_v2(TraceEventCodes::SQLITE_TRACE_STMT, Some(record));
        let record_row = SessionHistory {
            peer: "worker-imm@lab".into(),
            handle: "worker".into(),
            last_seen_at: Some(42),
            events: VecDeque::from([SessionEvent {
                kind: Fact::Registered,
                at: 42,
            }]),
        };
        store.save_session_histories(&[record_row], &[]).unwrap();
        store.conn.trace_v2(TraceEventCodes::empty(), None);

        let seen = STMTS.with_borrow(Clone::clone);
        assert!(
            seen.iter().any(|s| s == "BEGIN IMMEDIATE"),
            "save_session_histories must open BEGIN IMMEDIATE transaction, saw: {seen:?}"
        );
    }
}
