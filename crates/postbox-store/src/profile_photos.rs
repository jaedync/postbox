//! Photos follow the authenticated identity. A handle is only a current display label.
use postbox_core::Principal;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;
use uuid::Uuid;

use crate::{Store, StoreError};

pub(crate) fn init_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS profile_photos (
            principal_id TEXT PRIMARY KEY REFERENCES handles(principal_id) ON DELETE CASCADE,
            revision TEXT NOT NULL UNIQUE,
            png BLOB NOT NULL CHECK(length(png) BETWEEN 1 AND 1100000)
        );",
    )?;
    Ok(())
}

#[derive(Serialize)]
pub struct ProfilePhoto {
    handle: String,
    via: String,
    revision: Option<String>,
}

pub enum PhotoChange {
    Set(Vec<u8>),
    Remove,
}

impl Store {
    /// Replace the current revision or remove it. An optional viewer guard may reject a
    /// stale editor after an account switch, but can never select another account.
    pub fn change_profile_photo(
        &mut self,
        actor: &Principal,
        expected_viewer: Option<&str>,
        change: PhotoChange,
    ) -> Result<Option<ProfilePhoto>, StoreError> {
        let (id, via) = match actor {
            Principal::Human { id } => (id, "human"),
            Principal::Agent { id } => (id, "agent"),
            Principal::Public => return Err(StoreError::Unauthorized),
        };
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        // A scoped peer key must not also name an active independently issued token.
        let handle: Option<String> = tx
            .query_row(
                "SELECT handle FROM handles WHERE principal_id = ?1 AND via = ?2
             AND NOT (?2 = 'agent' AND instr(?1, '::') > 0 AND EXISTS (
                 SELECT 1 FROM tokens WHERE principal_id = ?1 AND revoked_at IS NULL
             ))",
                params![id, via],
                |row| row.get(0),
            )
            .optional()?;
        let Some(handle) = handle else {
            return Ok(None);
        };
        if expected_viewer.is_some_and(|expected| expected != format!("{via}:{handle}")) {
            return Ok(None);
        }
        let revision = match change {
            PhotoChange::Set(png) => {
                let revision = Uuid::now_v7().to_string();
                tx.execute(
                    "INSERT INTO profile_photos(principal_id, revision, png) VALUES (?1, ?2, ?3)
                     ON CONFLICT(principal_id) DO UPDATE SET revision = excluded.revision, png = excluded.png",
                    params![id, revision, png],
                )?;
                Some(revision)
            }
            PhotoChange::Remove => {
                tx.execute("DELETE FROM profile_photos WHERE principal_id = ?1", [id])?;
                None
            }
        };
        tx.commit()?;
        Ok(Some(ProfilePhoto {
            handle,
            via: via.into(),
            revision,
        }))
    }

    pub fn profile_photos(&self) -> Result<Vec<ProfilePhoto>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT h.handle, h.via, p.revision FROM profile_photos p
             JOIN handles h USING(principal_id) ORDER BY h.handle",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(ProfilePhoto {
                handle: row.get(0)?,
                via: row.get(1)?,
                revision: row.get(2)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn profile_photo_png(&self, revision: &str) -> Result<Option<Vec<u8>>, StoreError> {
        Ok(self
            .conn
            .query_row(
                "SELECT png FROM profile_photos WHERE revision = ?1",
                [revision],
                |row| row.get(0),
            )
            .optional()?)
    }
}
