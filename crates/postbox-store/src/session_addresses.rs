//! Which window of which session has an address. The rules are in `postbox_core::address`.

use postbox_core::address::{AddressRecord, Holder, LastUse};
use rusqlite::{Connection, params};

use crate::{Store, StoreError};

pub(crate) fn init_schema(conn: &Connection) -> Result<(), StoreError> {
    // A record without a window is a name that the user chose.
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS session_addresses (
            address TEXT PRIMARY KEY,
            principal_id TEXT NOT NULL,
            session_key TEXT NOT NULL,
            window_id TEXT,
            held INTEGER NOT NULL CHECK(held IN (0, 1) AND (held = 0 OR window_id IS NOT NULL)),
            since_seq INTEGER NOT NULL,
            used_at INTEGER -- NULL while its stream is open
        );
        CREATE TABLE IF NOT EXISTS journal_identity (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            journal TEXT NOT NULL
        );",
    )?;
    conn.execute(
        "INSERT OR IGNORE INTO journal_identity(id, journal) VALUES (1, ?1)",
        [uuid::Uuid::now_v7().to_string()],
    )?;
    Ok(())
}

impl Store {
    /// A database that starts again at event 1 has another identity.
    pub fn journal_identity(&self) -> Result<String, StoreError> {
        Ok(self.conn.query_row("SELECT journal FROM journal_identity WHERE id = 1", [], |r| r.get(0))?)
    }

    pub fn session_addresses(&self) -> Result<Vec<AddressRecord>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT address, principal_id, session_key, window_id, held, since_seq, used_at FROM session_addresses",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(AddressRecord {
                address: r.get(0)?,
                principal: r.get(1)?,
                session: r.get(2)?,
                holder: match (r.get::<_, Option<String>>(3)?, r.get::<_, bool>(4)?) {
                    (None, _) => Holder::Shared,
                    (Some(window), true) => Holder::Held { window },
                    (Some(window), false) => Holder::Released { window },
                },
                since: r.get(5)?,
                used_at: r.get::<_, Option<u64>>(6)?.map_or(LastUse::Now, LastUse::At),
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn save_session_address(&self, record: &AddressRecord) -> Result<(), StoreError> {
        let (window, held) = match &record.holder {
            Holder::Shared => (None, false),
            Holder::Released { window } => (Some(window), false),
            Holder::Held { window } => (Some(window), true),
        };
        let used_at = match record.used_at {
            LastUse::At(at) => Some(at),
            LastUse::Now => None,
        };
        self.conn.execute(
            "INSERT OR REPLACE INTO session_addresses
                (address, principal_id, session_key, window_id, held, since_seq, used_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![record.address, record.principal, record.session, window, held, record.since, used_at],
        )?;
        Ok(())
    }

    pub fn save_session_addresses(&self, records: &[AddressRecord]) -> Result<(), StoreError> {
        let tx = self.conn.unchecked_transaction()?;
        for record in records {
            self.save_session_address(record)?;
        }
        Ok(tx.commit()?)
    }

    pub fn delete_session_address(&self, address: &str) -> Result<(), StoreError> {
        self.conn.execute("DELETE FROM session_addresses WHERE address = ?1", [address])?;
        Ok(())
    }
}
