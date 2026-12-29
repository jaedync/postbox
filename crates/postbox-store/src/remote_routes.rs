//! Durable SQLite storage for human-configured remote daemon routes (`RemoteHttp`).
//!
//! Remote routes are independent of live session presence timers: they survive 60 s stale
//! checks, 300 s offline prunes, and hub restarts until explicitly removed by a human.

use std::fmt;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::{Store, StoreError};

pub const REMOTE_ROUTES_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS remote_routes (
    address TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    machine TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    bearer_token TEXT,
    owner_principal_id TEXT NOT NULL,
    handle TEXT NOT NULL,
    cwd TEXT NOT NULL DEFAULT '.',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
"#;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteRouteRecord {
    pub address: String,
    pub name: String,
    pub machine: String,
    pub endpoint: String,
    pub bearer_token: Option<String>,
    pub owner_principal_id: String,
    pub handle: String,
    pub cwd: String,
    pub created_at: u64,
    pub updated_at: u64,
}

impl fmt::Debug for RemoteRouteRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RemoteRouteRecord")
            .field("address", &self.address)
            .field("name", &self.name)
            .field("machine", &self.machine)
            .field("endpoint", &self.endpoint)
            .field("bearer_token", &self.bearer_token.as_ref().map(|_| "[REDACTED]"))
            .field("owner_principal_id", &self.owner_principal_id)
            .field("handle", &self.handle)
            .field("cwd", &self.cwd)
            .field("created_at", &self.created_at)
            .field("updated_at", &self.updated_at)
            .finish()
    }
}

pub fn init_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(REMOTE_ROUTES_SCHEMA)?;
    Ok(())
}

fn row_to_record(r: &rusqlite::Row<'_>) -> rusqlite::Result<RemoteRouteRecord> {
    Ok(RemoteRouteRecord {
        address: r.get(0)?,
        name: r.get(1)?,
        machine: r.get(2)?,
        endpoint: r.get(3)?,
        bearer_token: r.get(4)?,
        owner_principal_id: r.get(5)?,
        handle: r.get(6)?,
        cwd: r.get(7)?,
        created_at: r.get::<_, i64>(8)?.max(0) as u64,
        updated_at: r.get::<_, i64>(9)?.max(0) as u64,
    })
}

impl Store {
    /// Insert or update a human-configured remote route in SQLite.
    pub fn upsert_remote_route(&mut self, route: &RemoteRouteRecord) -> Result<(), StoreError> {
        let tx = self.begin_write()?;
        tx.execute(
            "INSERT INTO remote_routes(
                 address, name, machine, endpoint, bearer_token,
                 owner_principal_id, handle, cwd, created_at, updated_at
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(address) DO UPDATE SET
                 name = excluded.name,
                 machine = excluded.machine,
                 endpoint = excluded.endpoint,
                 bearer_token = COALESCE(excluded.bearer_token, remote_routes.bearer_token),
                 owner_principal_id = excluded.owner_principal_id,
                 handle = excluded.handle,
                 cwd = excluded.cwd,
                 updated_at = excluded.updated_at",
            params![
                route.address,
                route.name,
                route.machine,
                route.endpoint,
                route.bearer_token,
                route.owner_principal_id,
                route.handle,
                route.cwd,
                route.created_at as i64,
                route.updated_at as i64,
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Delete a durable remote route by canonical `name@machine` address. Returns `true` if removed.
    pub fn remove_remote_route(&mut self, address: &str) -> Result<bool, StoreError> {
        let tx = self.begin_write()?;
        let changed = tx.execute(
            "DELETE FROM remote_routes WHERE address = ?1",
            params![address.trim()],
        )?;
        tx.commit()?;
        Ok(changed > 0)
    }

    /// Load all configured remote routes ordered by address.
    pub fn list_remote_routes(&self) -> Result<Vec<RemoteRouteRecord>, StoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT address, name, machine, endpoint, bearer_token,
                    owner_principal_id, handle, cwd, created_at, updated_at
             FROM remote_routes
             ORDER BY address ASC",
        )?;
        let rows = stmt
            .query_map([], row_to_record)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Look up one configured remote route by canonical `name@machine` address.
    pub fn get_remote_route(&self, address: &str) -> Result<Option<RemoteRouteRecord>, StoreError> {
        self.conn
            .prepare_cached(
                "SELECT address, name, machine, endpoint, bearer_token,
                        owner_principal_id, handle, cwd, created_at, updated_at
                 FROM remote_routes
                 WHERE address = ?1",
            )?
            .query_row(params![address.trim()], row_to_record)
            .optional()
            .map_err(Into::into)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_route_record_debug_redacts_bearer_token() {
        let with_tok = RemoteRouteRecord {
            address: "beta@m9".into(),
            name: "beta".into(),
            machine: "m9".into(),
            endpoint: "https://remote.example".into(),
            bearer_token: Some("dummy-bearer-value".into()),
            owner_principal_id: "owner".into(),
            handle: "beta".into(),
            cwd: ".".into(),
            created_at: 1,
            updated_at: 1,
        };
        let rendered = format!("{with_tok:?}");
        assert!(
            rendered.contains("[REDACTED]"),
            "Debug output must indicate redaction: {rendered}"
        );
        assert!(
            !rendered.contains("dummy-bearer-value"),
            "Debug output must never expose bearer_token: {rendered}"
        );

        let without_tok = RemoteRouteRecord {
            bearer_token: None,
            ..with_tok
        };
        assert!(
            format!("{without_tok:?}").contains("bearer_token: None"),
            "Debug output must show None when unset"
        );
    }
}
