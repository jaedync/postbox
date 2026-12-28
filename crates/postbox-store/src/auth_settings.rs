//! Permanent salted admin password authentication backed by SQLite `auth_settings`.
//!
//! Uses a zero-extra-dependency RFC 2898 PBKDF2-HMAC-SHA256 derivation (`210_000`
//! iterations, 16-byte random salt, constant-time digest comparison).

use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{Store, StoreError};

pub const AUTH_SETTINGS_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS auth_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
"#;

pub const ADMIN_PASSWORD_HASH_KEY: &str = "admin_password_hash";
pub const ADMIN_PASSWORD_ENV: &str = "POSTBOX_ADMIN_PASSWORD";

/// Label of the sessions that `POST /api/auth/lan-session` issues without a password.
pub const LAN_SESSION_LABEL: &str = "lan-browser";
/// Label of a browser session whose owner proved the password.
pub const PASSWORD_SESSION_LABEL: &str = "web-password-login";
/// Upper bound of stored LAN sessions. The oldest one makes room for a new one.
pub const MAX_LAN_SESSIONS: usize = 64;

pub const PBKDF2_ITERATIONS: u32 = 210_000;
pub const SALT_LEN: usize = 16;
pub const DK_LEN: usize = 32;
pub const MIN_PASSWORD_LEN: usize = 6;
pub const MAX_PASSWORD_LEN: usize = 256;

const HASH_SCHEME: &str = "pbkdf2_sha256";
const SHA256_BLOCK_SIZE: usize = 64;
const SHA256_OUTPUT_LEN: usize = 32;

/// Where the active admin password comes from. A stored hash takes precedence over the environment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PasswordSource {
    Stored,
    Env,
    None,
}

impl PasswordSource {
    pub fn resolve(has_stored_hash: bool, has_env_password: bool) -> Self {
        match (has_stored_hash, has_env_password) {
            (true, _) => Self::Stored,
            (false, true) => Self::Env,
            (false, false) => Self::None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PasswordStatus {
    pub source: PasswordSource,
    pub updated_at: Option<u64>,
}

/// Error returned by [`Store::rotate_password_hash_atomic`] and [`Store::clear_password_hash_atomic`].
#[derive(Debug)]
pub enum PasswordRotateError {
    /// Caller's human token was revoked or no longer matches an active human session.
    CallerRevoked,
    /// `admin_password_hash` changed concurrently between verification and commit.
    HashMismatch,
    /// Underlying SQLite or store error.
    Store(StoreError),
}

impl From<StoreError> for PasswordRotateError {
    fn from(err: StoreError) -> Self {
        Self::Store(err)
    }
}

impl From<rusqlite::Error> for PasswordRotateError {
    fn from(err: rusqlite::Error) -> Self {
        Self::Store(StoreError::Sql(err))
    }
}

pub fn init_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(AUTH_SETTINGS_SCHEMA)?;
    Ok(())
}

/// Constant-time byte slice comparison (returns false on length mismatch without short-circuiting).
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= std::hint::black_box(x ^ y);
    }
    std::hint::black_box(diff) == 0
}

/// RFC 2104 HMAC-SHA256 over `sha2::Sha256`.
pub fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; SHA256_OUTPUT_LEN] {
    let mut key_block = [0u8; SHA256_BLOCK_SIZE];
    if key.len() > SHA256_BLOCK_SIZE {
        let hashed = Sha256::digest(key);
        key_block[..SHA256_OUTPUT_LEN].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; SHA256_BLOCK_SIZE];
    let mut opad = [0x5cu8; SHA256_BLOCK_SIZE];
    for i in 0..SHA256_BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(msg);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let out = outer.finalize();

    let mut result = [0u8; SHA256_OUTPUT_LEN];
    result.copy_from_slice(&out);
    result
}

/// RFC 2898 PBKDF2-HMAC-SHA256 key derivation.
pub fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32, dk_len: usize) -> Vec<u8> {
    assert!(iterations >= 1, "PBKDF2 iterations must be at least 1");
    if dk_len == 0 {
        return Vec::new();
    }

    // Precompute inner/outer padded key blocks once for all iterations.
    let mut key_block = [0u8; SHA256_BLOCK_SIZE];
    if password.len() > SHA256_BLOCK_SIZE {
        let hashed = Sha256::digest(password);
        key_block[..SHA256_OUTPUT_LEN].copy_from_slice(&hashed);
    } else {
        key_block[..password.len()].copy_from_slice(password);
    }
    let mut ipad = [0x36u8; SHA256_BLOCK_SIZE];
    let mut opad = [0x5cu8; SHA256_BLOCK_SIZE];
    for i in 0..SHA256_BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner_base = Sha256::new();
    inner_base.update(ipad);
    let mut outer_base = Sha256::new();
    outer_base.update(opad);

    let hmac_precomputed = |data: &[u8]| -> [u8; SHA256_OUTPUT_LEN] {
        let mut inner = inner_base.clone();
        inner.update(data);
        let inner_digest = inner.finalize();

        let mut outer = outer_base.clone();
        outer.update(inner_digest);
        let digest = outer.finalize();

        let mut out = [0u8; SHA256_OUTPUT_LEN];
        out.copy_from_slice(&digest);
        out
    };

    let block_count = dk_len.div_ceil(SHA256_OUTPUT_LEN);
    let mut derived = Vec::with_capacity(block_count * SHA256_OUTPUT_LEN);
    let mut salt_and_idx = Vec::with_capacity(salt.len() + 4);
    salt_and_idx.extend_from_slice(salt);
    salt_and_idx.extend_from_slice(&[0u8; 4]);

    for block_idx in 1..=(block_count as u32) {
        let tail = salt_and_idx.len() - 4;
        salt_and_idx[tail..].copy_from_slice(&block_idx.to_be_bytes());

        let mut u = hmac_precomputed(&salt_and_idx);
        let mut t = u;
        for _ in 1..iterations {
            u = hmac_precomputed(&u);
            for (dst, src) in t.iter_mut().zip(u.iter()) {
                *dst ^= *src;
            }
        }
        derived.extend_from_slice(&t);
    }

    derived.truncate(dk_len);
    derived
}

pub fn validate_new_password(password: &str) -> Result<(), StoreError> {
    let len = password.len();
    if !(MIN_PASSWORD_LEN..=MAX_PASSWORD_LEN).contains(&len) {
        return Err(StoreError::InvalidInput(format!(
            "password must be between {MIN_PASSWORD_LEN} and {MAX_PASSWORD_LEN} bytes"
        )));
    }
    Ok(())
}

/// Hash a new password using a fresh 16-byte random salt and `PBKDF2_ITERATIONS`.
pub fn hash_password(password: &str) -> Result<String, StoreError> {
    validate_new_password(password)?;
    let mut salt = [0u8; SALT_LEN];
    rand::rng().fill_bytes(&mut salt);
    let dk = pbkdf2_hmac_sha256(password.as_bytes(), &salt, PBKDF2_ITERATIONS, DK_LEN);
    Ok(format!(
        "{HASH_SCHEME}${PBKDF2_ITERATIONS}${}${}",
        hex::encode(salt),
        hex::encode(dk)
    ))
}

/// Verify a candidate password against a stored `pbkdf2_sha256$<iters>$<salt_hex>$<dk_hex>` hash.
pub fn verify_stored_hash(stored: &str, candidate: &str) -> bool {
    let mut parts = stored.split('$');
    let Some(scheme) = parts.next() else {
        return false;
    };
    let Some(iters_raw) = parts.next() else {
        return false;
    };
    let Some(salt_hex) = parts.next() else {
        return false;
    };
    let Some(dk_hex) = parts.next() else {
        return false;
    };
    if parts.next().is_some() || scheme != HASH_SCHEME {
        return false;
    }
    let Ok(iters) = iters_raw.parse::<u32>() else {
        return false;
    };
    if iters == 0 {
        return false;
    }
    let Ok(salt) = hex::decode(salt_hex) else {
        return false;
    };
    let Ok(expected_dk) = hex::decode(dk_hex) else {
        return false;
    };
    if salt.is_empty() || expected_dk.is_empty() {
        return false;
    }
    let actual_dk = pbkdf2_hmac_sha256(candidate.as_bytes(), &salt, iters, expected_dk.len());
    ct_eq(&actual_dk, &expected_dk)
}

/// Read non-empty `POSTBOX_ADMIN_PASSWORD` from environment if configured.
pub fn env_admin_password() -> Option<String> {
    std::env::var(ADMIN_PASSWORD_ENV)
        .ok()
        .filter(|v| !v.is_empty())
}

/// Constant-time check of two plaintext secrets by comparing their SHA-256 digests.
fn ct_eq_secret(a: &str, b: &str) -> bool {
    let da = Sha256::digest(a.as_bytes());
    let db = Sha256::digest(b.as_bytes());
    ct_eq(&da, &db)
}

/// Verify a candidate password against the persisted PBKDF2 hash, or against
/// `POSTBOX_ADMIN_PASSWORD` when no hash is stored. Without either, no candidate is valid.
pub fn verify_password_against(stored_hash: Option<&str>, candidate: &str) -> bool {
    match stored_hash {
        Some(hash) => verify_stored_hash(hash, candidate),
        None => env_admin_password().is_some_and(|env_pw| ct_eq_secret(candidate, &env_pw)),
    }
}

/// PB-FV03: Inside the write transaction, re-verify that the caller's human token is unrevoked,
/// unexpired, and that the password hash is still the one that was verified before PBKDF2 ran.
fn verify_caller_and_hash(
    tx: &rusqlite::Transaction<'_>,
    caller_hash: &str,
    expected_principal_id: &str,
    expected_hash: Option<(&str, u64)>,
    now: u64,
) -> Result<(), PasswordRotateError> {
    let caller_row: Option<(String, String, Option<i64>, Option<i64>)> = tx
        .query_row(
            "SELECT CASE WHEN via = 'human' AND scope = 'agent' THEN 'human' ELSE scope END,
                    principal_id,
                    revoked_at,
                    expires_at
             FROM tokens
             WHERE hash = ?1",
            params![caller_hash],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((scope, principal_id, revoked_at, expires_at)) = caller_row else {
        return Err(PasswordRotateError::CallerRevoked);
    };
    let expired = expires_at.is_some_and(|exp| now >= exp.max(0) as u64);
    if revoked_at.is_some() || expired || scope != "human" || principal_id != expected_principal_id {
        return Err(PasswordRotateError::CallerRevoked);
    }
    let current_row = stored_password_hash(tx)?;
    let current_ref = current_row.as_ref().map(|(h, ts)| (h.as_str(), *ts));
    if current_ref != expected_hash {
        return Err(PasswordRotateError::HashMismatch);
    }
    Ok(())
}

fn stored_password_hash(conn: &Connection) -> Result<Option<(String, u64)>, rusqlite::Error> {
    conn.query_row(
        "SELECT value, updated_at FROM auth_settings WHERE key = ?1",
        params![ADMIN_PASSWORD_HASH_KEY],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?.max(0) as u64)),
    )
    .optional()
}

/// The operator must name an existing database. Do not create or migrate a file on a path error.
pub fn clear_password_hash_local(path: &std::path::Path) -> Result<(), StoreError> {
    if env_admin_password().is_some() {
        return Err(StoreError::InvalidInput("Unset POSTBOX_ADMIN_PASSWORD before you remove the password.".into()));
    }
    let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    let changed = conn.execute(
        "DELETE FROM auth_settings WHERE key = ?1",
        params![ADMIN_PASSWORD_HASH_KEY],
    )?;
    if changed == 0 {
        return Err(StoreError::InvalidInput("This database has no stored password.".into()));
    }
    Ok(())
}

impl Store {
    /// Return the stored `(hash, updated_at)` tuple for the admin password, if custom password is set.
    pub fn get_admin_password_hash(&self) -> Result<Option<(String, u64)>, StoreError> {
        Ok(stored_password_hash(&self.conn)?)
    }

    /// Return the source of the active password and when the stored hash last changed.
    pub fn admin_password_status(&self) -> Result<PasswordStatus, StoreError> {
        let stored = self.get_admin_password_hash()?;
        Ok(PasswordStatus {
            source: PasswordSource::resolve(stored.is_some(), env_admin_password().is_some()),
            updated_at: stored.map(|(_, ts)| ts),
        })
    }

    /// Verify a candidate admin password against the SQLite hash or `POSTBOX_ADMIN_PASSWORD`.
    pub fn verify_admin_password(&self, candidate: &str) -> Result<bool, StoreError> {
        let stored = self.get_admin_password_hash()?.map(|(h, _)| h);
        Ok(verify_password_against(stored.as_deref(), candidate))
    }

    /// Issue a human session for a LAN browser, or `None` when a password hash is stored.
    ///
    /// The password check and the insert share one `IMMEDIATE` transaction, so a password that
    /// another process stores (`postbox password set --local-db`) cannot slip between them. At most
    /// [`MAX_LAN_SESSIONS`] rows exist: revoked and expired ones go first, then the oldest ones.
    pub fn issue_lan_session(
        &mut self,
        principal_id: &str,
        now: u64,
    ) -> Result<Option<String>, StoreError> {
        self.issue_lan_session_with_expiry(principal_id, now, None)
    }

    /// Issue a bounded-lifetime human session for a LAN browser, or `None` when a password hash is stored.
    pub fn issue_lan_session_with_expiry(
        &mut self,
        principal_id: &str,
        now: u64,
        expires_at: Option<u64>,
    ) -> Result<Option<String>, StoreError> {
        let raw_secret = crate::generate_token_secret();
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if stored_password_hash(&tx)?.is_some() {
            return Ok(None);
        }
        tx.execute(
            "DELETE FROM tokens
             WHERE label = ?1 AND scope = 'human'
               AND (revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?2))",
            params![LAN_SESSION_LABEL, now as i64],
        )?;
        let ended: Vec<String> = {
            let mut stmt = tx.prepare(
                "DELETE FROM tokens WHERE id IN (
                    SELECT id FROM tokens WHERE label = ?1 AND scope = 'human'
                    ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?2
                 ) RETURNING id",
            )?;
            let ids = stmt.query_map(params![LAN_SESSION_LABEL, (MAX_LAN_SESSIONS - 1) as i64], |r| r.get(0))?;
            ids.collect::<Result<_, _>>()?
        };
        let exp_sql = expires_at.map(|v| v.min(i64::MAX as u64) as i64);
        tx.execute(
            "INSERT INTO tokens(id, hash, via, principal_id, scope, label, created_at, expires_at)
             VALUES(?1, ?2, 'human', ?3, 'human', ?4, ?5, ?6)",
            params![
                uuid::Uuid::now_v7().to_string(),
                crate::hash_secret(&raw_secret),
                principal_id,
                LAN_SESSION_LABEL,
                now as i64,
                exp_sql
            ],
        )?;
        crate::forum::ensure_handle_on_conn(&tx, principal_id, "human", now)?;
        tx.commit()?;
        if !ended.is_empty() {
            self.notify_token_revoked(&ended);
        }
        Ok(Some(raw_secret))
    }

    /// Revoke every LAN session. A hub that no longer has passwordless LAN access calls it at startup.
    pub fn revoke_lan_sessions(&mut self, now: u64) -> Result<usize, StoreError> {
        let revoked: Vec<String> = {
            let mut stmt = self.conn.prepare(
                "UPDATE tokens SET revoked_at = ?1
                 WHERE label = ?2 AND scope = 'human' AND revoked_at IS NULL
                 RETURNING id",
            )?;
            let ids = stmt.query_map(params![now as i64, LAN_SESSION_LABEL], |r| r.get(0))?;
            ids.collect::<Result<_, _>>()?
        };
        if !revoked.is_empty() {
            self.notify_token_revoked(&revoked);
        }
        Ok(revoked.len())
    }

    /// Atomically re-verify the caller and the expected password hash inside one `IMMEDIATE`
    /// transaction, then delete the stored hash.
    pub fn clear_password_hash_atomic(
        &mut self,
        caller_raw_token: &str,
        expected_principal_id: &str,
        expected_hash: (&str, u64),
    ) -> Result<(), PasswordRotateError> {
        let caller_hash = crate::hash_secret(caller_raw_token);
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        verify_caller_and_hash(
            &tx,
            &caller_hash,
            expected_principal_id,
            Some(expected_hash),
            crate::current_unix_secs(),
        )?;
        tx.execute(
            "DELETE FROM auth_settings WHERE key = ?1",
            params![ADMIN_PASSWORD_HASH_KEY],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Validate, hash (PBKDF2-HMAC-SHA256, 210,000 iters, 16-byte random salt), and persist a new password.
    pub fn set_password(&mut self, new_password: &str, now: u64) -> Result<u64, StoreError> {
        let hash = hash_password(new_password)?;
        self.conn.execute(
            "INSERT INTO auth_settings(key, value, updated_at)
             VALUES(?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET
               value = excluded.value,
               updated_at = excluded.updated_at",
            params![ADMIN_PASSWORD_HASH_KEY, hash, now as i64],
        )?;
        Ok(now)
    }

    /// Persist a pre-computed password hash (used when hashing outside the store mutex).
    pub fn store_password_hash(&mut self, encoded_hash: &str, now: u64) -> Result<u64, StoreError> {
        self.conn.execute(
            "INSERT INTO auth_settings(key, value, updated_at)
             VALUES(?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET
               value = excluded.value,
               updated_at = excluded.updated_at",
            params![ADMIN_PASSWORD_HASH_KEY, encoded_hash, now as i64],
        )?;
        Ok(now)
    }

    /// Atomically store `admin_password_hash` and revoke the LAN sessions, or with
    /// `revoke_human_sessions` all active human tokens, inside one `IMMEDIATE` SQLite transaction
    /// (used by `postbox password set --local-db`).
    pub fn store_password_hash_local_atomic(
        &mut self,
        encoded_hash: &str,
        revoke_human_sessions: bool,
        now: u64,
    ) -> Result<(u64, usize), StoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO auth_settings(key, value, updated_at)
             VALUES(?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET
               value = excluded.value,
               updated_at = excluded.updated_at",
            params![ADMIN_PASSWORD_HASH_KEY, encoded_hash, now as i64],
        )?;
        let revoked_ids: Vec<String> = {
            let mut stmt = tx.prepare(
                "UPDATE tokens
                 SET revoked_at = ?1
                 WHERE (scope = 'human' OR via = 'human')
                   AND revoked_at IS NULL
                   AND (?2 OR label = ?3)
                 RETURNING id",
            )?;
            let ids = stmt.query_map(params![now as i64, revoke_human_sessions, LAN_SESSION_LABEL], |r| r.get(0))?;
            ids.collect::<Result<_, _>>()?
        };
        tx.commit()?;
        if !revoked_ids.is_empty() {
            self.notify_token_revoked(&revoked_ids);
        }
        Ok((now, revoked_ids.len()))
    }

    /// Atomically re-verify caller human token non-revocation and expected `admin_password_hash`
    /// CAS inside a single `IMMEDIATE` SQLite transaction, store the new password hash, and revoke
    /// all other active human tokens.
    pub fn rotate_password_hash_atomic(
        &mut self,
        caller_raw_token: &str,
        expected_principal_id: &str,
        expected_hash: Option<(&str, u64)>,
        new_encoded_hash: &str,
        now: u64,
    ) -> Result<(u64, usize), PasswordRotateError> {
        let caller_hash = crate::hash_secret(caller_raw_token);
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;

        verify_caller_and_hash(&tx, &caller_hash, expected_principal_id, expected_hash, now)?;

        tx.execute(
            "INSERT INTO auth_settings(key, value, updated_at)
             VALUES(?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET
               value = excluded.value,
               updated_at = excluded.updated_at",
            params![ADMIN_PASSWORD_HASH_KEY, new_encoded_hash, now as i64],
        )?;
        // The caller set the password, so its LAN session is now a session of the owner.
        tx.execute(
            "UPDATE tokens SET label = ?1 WHERE hash = ?2 AND label = ?3",
            params![PASSWORD_SESSION_LABEL, caller_hash, LAN_SESSION_LABEL],
        )?;

        let revoked_ids: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT id FROM tokens
                 WHERE (scope = 'human' OR via = 'human')
                   AND revoked_at IS NULL
                   AND hash != ?1",
            )?;
            let mapped = stmt.query_map(params![caller_hash], |r| r.get::<_, String>(0))?;
            mapped.collect::<Result<Vec<_>, _>>()?
        };
        let changed = tx.execute(
            "UPDATE tokens
             SET revoked_at = ?1
             WHERE (scope = 'human' OR via = 'human')
               AND revoked_at IS NULL
               AND hash != ?2",
            params![now as i64, caller_hash],
        )?;

        tx.commit()?;
        if changed > 0 {
            self.notify_token_revoked(&revoked_ids);
        }
        Ok((now, changed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use postbox_core::Config;

    #[test]
    fn pbkdf2_hmac_sha256_matches_official_test_vectors() {
        // RFC 6070 / NIST SP 800-132 PBKDF2-HMAC-SHA256 vectors.
        let v1 = pbkdf2_hmac_sha256(b"password", b"salt", 1, 32);
        assert_eq!(
            hex::encode(v1),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );

        let v2 = pbkdf2_hmac_sha256(b"password", b"salt", 2, 32);
        assert_eq!(
            hex::encode(v2),
            "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
        );

        let v3 = pbkdf2_hmac_sha256(b"password", b"salt", 4096, 32);
        assert_eq!(
            hex::encode(v3),
            "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"
        );

        let v4 = pbkdf2_hmac_sha256(
            b"passwordPASSWORDpassword",
            b"saltSALTsaltSALTsaltSALTsaltSALTsalt",
            4096,
            40,
        );
        assert_eq!(
            hex::encode(v4),
            "348c89dbcbd32b2f32d814b8116e84cf2b17347ebc1800181c4e2a1fb8dd53e1c635518c7dac47e9"
        );

        let v5 = pbkdf2_hmac_sha256(b"pass\0word", b"sa\0lt", 4096, 16);
        assert_eq!(hex::encode(v5), "89b69d0516f829893c696226650a8687");
    }

    #[test]
    fn salted_hash_validates_length_uniqueness_and_persistence() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("auth.db");

        {
            let mut store = Store::open(&db, Config::default()).unwrap();
            let status = store.admin_password_status().unwrap();
            assert_eq!((status.source, status.updated_at), (PasswordSource::None, None));
            assert!(!store.verify_admin_password("postbox").unwrap());
            assert!(!store.verify_admin_password("").unwrap());

            // Length boundaries.
            assert!(matches!(
                store.set_password("short", 100),
                Err(StoreError::InvalidInput(_))
            ));
            let too_long = "x".repeat(257);
            assert!(matches!(
                store.set_password(&too_long, 100),
                Err(StoreError::InvalidInput(_))
            ));

            // Two hashes of the same password use different random salts.
            let h1 = hash_password("correct-horse-battery").unwrap();
            let h2 = hash_password("correct-horse-battery").unwrap();
            assert_ne!(h1, h2);
            assert!(verify_stored_hash(&h1, "correct-horse-battery"));
            assert!(verify_stored_hash(&h2, "correct-horse-battery"));
            assert!(!verify_stored_hash(&h1, "wrong-horse-battery"));

            store.set_password("correct-horse-battery", 1234).unwrap();
            let status = store.admin_password_status().unwrap();
            assert_eq!(status.source, PasswordSource::Stored);
            assert_eq!(status.updated_at, Some(1234));
        }

        // Reopen SQLite database: custom salted password persists permanently.
        let reopened = Store::open(&db, Config::default()).unwrap();
        let status = reopened.admin_password_status().unwrap();
        assert_eq!(status.source, PasswordSource::Stored);
        assert_eq!(status.updated_at, Some(1234));
        assert!(reopened
            .verify_admin_password("correct-horse-battery")
            .unwrap());
        assert!(!reopened.verify_admin_password("postbox").unwrap());
    }

    #[test]
    fn rotate_password_hash_atomic_enforces_caller_liveness_and_hash_cas() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("rotate_atomic.db");
        let mut store = Store::open(&db, Config::default()).unwrap();

        let (h1_rec, h1_tok) = store
            .issue_scoped_token("human", "owner", "primary", 100)
            .unwrap();
        let (h2_rec, h2_tok) = store
            .issue_scoped_token("human", "owner", "secondary", 100)
            .unwrap();
        let (_a1_rec, a1_tok) = store
            .issue_scoped_token("agent", "agent-1", "agent", 100)
            .unwrap();

        store.set_password("initial-secret", 100).unwrap();
        let initial_row = store.get_admin_password_hash().unwrap().unwrap();
        let new_hash = hash_password("rotated-secret").unwrap();

        // 1. Agent token cannot rotate password.
        assert!(matches!(
            store.rotate_password_hash_atomic(
                &a1_tok,
                "agent-1",
                Some((initial_row.0.as_str(), initial_row.1)),
                &new_hash,
                101,
            ),
            Err(PasswordRotateError::CallerRevoked)
        ));

        // 2. Stale expected hash fails CAS without mutating password or revoking tokens.
        assert!(matches!(
            store.rotate_password_hash_atomic(
                &h1_tok,
                "owner",
                Some(("stale-hash", 99)),
                &new_hash,
                101,
            ),
            Err(PasswordRotateError::HashMismatch)
        ));
        assert!(store.authenticate_scoped(&h2_tok).is_ok());
        assert_eq!(store.get_admin_password_hash().unwrap(), Some(initial_row.clone()));

        // 3. Revoked human token fails with CallerRevoked without mutating password or revoking h1.
        store.revoke_token(&h2_rec.id, 102).unwrap();
        assert!(matches!(
            store.rotate_password_hash_atomic(
                &h2_tok,
                "owner",
                Some((initial_row.0.as_str(), initial_row.1)),
                &new_hash,
                103,
            ),
            Err(PasswordRotateError::CallerRevoked)
        ));
        assert!(store.authenticate_scoped(&h1_tok).is_ok());
        assert_eq!(store.get_admin_password_hash().unwrap(), Some(initial_row.clone()));

        // 4. Valid active human token + matching CAS atomically updates hash and revokes other human tokens.
        let (_h3_rec, h3_tok) = store
            .issue_scoped_token("human", "owner", "other-active", 104)
            .unwrap();
        let (updated_at, revoked) = store
            .rotate_password_hash_atomic(
                &h1_tok,
                "owner",
                Some((initial_row.0.as_str(), initial_row.1)),
                &new_hash,
                105,
            )
            .unwrap();
        assert_eq!(updated_at, 105);
        assert_eq!(revoked, 1);
        assert_eq!(store.get_admin_password_hash().unwrap(), Some((new_hash, 105)));
        assert!(store.authenticate_scoped(&h1_tok).is_ok());
        assert!(store.authenticate_scoped(&h3_tok).is_err());
        assert!(store.authenticate_scoped(&a1_tok).is_ok());
        let _ = h1_rec;
    }

    #[test]
    fn store_password_hash_local_atomic_updates_hash_and_revokes_in_one_tx() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("local_atomic.db");
        let mut store = Store::open(&db, Config::default()).unwrap();

        let (_, h1_tok) = store
            .issue_scoped_token("human", "owner", "h1", 100)
            .unwrap();
        let (_, h2_tok) = store
            .issue_scoped_token("human", "owner", "h2", 100)
            .unwrap();
        let (_, a1_tok) = store
            .issue_scoped_token("agent", "agent-1", "agent", 100)
            .unwrap();

        let h1 = hash_password("local-first-pw").unwrap();
        let (ts1, rev1) = store
            .store_password_hash_local_atomic(&h1, false, 200)
            .unwrap();
        assert_eq!((ts1, rev1), (200, 0));
        assert!(store.verify_admin_password("local-first-pw").unwrap());
        assert!(store.authenticate_scoped(&h1_tok).is_ok());
        assert!(store.authenticate_scoped(&h2_tok).is_ok());

        let h2 = hash_password("local-second-pw").unwrap();
        let (ts2, rev2) = store
            .store_password_hash_local_atomic(&h2, true, 201)
            .unwrap();
        assert_eq!((ts2, rev2), (201, 2));
        assert!(store.verify_admin_password("local-second-pw").unwrap());
        assert!(store.authenticate_scoped(&h1_tok).is_err());
        assert!(store.authenticate_scoped(&h2_tok).is_err());
        assert!(store.authenticate_scoped(&a1_tok).is_ok());
    }

    #[test]
    fn password_source_prefers_the_stored_hash() {
        assert_eq!(PasswordSource::resolve(true, true), PasswordSource::Stored);
        assert_eq!(PasswordSource::resolve(true, false), PasswordSource::Stored);
        assert_eq!(PasswordSource::resolve(false, true), PasswordSource::Env);
        assert_eq!(PasswordSource::resolve(false, false), PasswordSource::None);
    }

    #[test]
    fn clear_password_hash_atomic_enforces_caller_liveness_and_hash_cas() {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let (_, owner) = store.issue_scoped_token("human", "owner", "owner", 100).unwrap();
        let (ended, ended_raw) = store.issue_scoped_token("human", "owner", "ended", 100).unwrap();
        let (_, agent) = store.issue_scoped_token("agent", "agent-1", "agent", 100).unwrap();
        store.set_password("clear-secret", 100).unwrap();
        store.revoke_token(&ended.id, 101).unwrap();
        let (hash, at) = store.get_admin_password_hash().unwrap().unwrap();

        for (token, principal) in [(&agent, "agent-1"), (&ended_raw, "owner"), (&owner, "someone-else")] {
            assert!(matches!(
                store.clear_password_hash_atomic(token, principal, (&hash, at)),
                Err(PasswordRotateError::CallerRevoked)
            ));
        }
        for stale in [("stale-hash", at), (hash.as_str(), at + 1)] {
            assert!(matches!(
                store.clear_password_hash_atomic(&owner, "owner", stale),
                Err(PasswordRotateError::HashMismatch)
            ));
        }
        assert!(store.verify_admin_password("clear-secret").unwrap());

        store.clear_password_hash_atomic(&owner, "owner", (&hash, at)).unwrap();
        assert!(store.get_admin_password_hash().unwrap().is_none());
        assert!(!store.verify_admin_password("clear-secret").unwrap());
        assert!(matches!(
            store.clear_password_hash_atomic(&owner, "owner", (&hash, at)),
            Err(PasswordRotateError::HashMismatch)
        ));
    }

    #[test]
    fn lan_sessions_are_bounded_and_end_with_a_password() {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let (_, agent) = store.issue_scoped_token("agent", "agent-1", LAN_SESSION_LABEL, 1).unwrap();
        let first = store.issue_lan_session("owner", 100).unwrap().unwrap();
        for i in 1..MAX_LAN_SESSIONS as u64 {
            store.issue_lan_session("owner", 100 + i).unwrap().unwrap();
        }
        assert!(store.authenticate_scoped(&first).is_ok());
        let caller = store.issue_lan_session("owner", 1000).unwrap().unwrap();
        assert!(store.authenticate_scoped(&first).is_err(), "the oldest session makes room");
        assert_eq!(store.list_tokens().unwrap().len(), MAX_LAN_SESSIONS + 1);

        // Setting a password ends the other LAN sessions and keeps the caller's as an owner session.
        let hash = hash_password("lan-secret").unwrap();
        let (_, ended) = store.rotate_password_hash_atomic(&caller, "owner", None, &hash, 1001).unwrap();
        assert_eq!(ended, MAX_LAN_SESSIONS - 1);
        assert_eq!(store.authenticate_scoped(&caller).unwrap().label, PASSWORD_SESSION_LABEL);
        assert!(store.issue_lan_session("owner", 1002).unwrap().is_none());
        assert_eq!(store.revoke_lan_sessions(1003).unwrap(), 0);

        // The rows of the ended sessions go away with the next LAN session.
        store.clear_password_hash_atomic(&caller, "owner", (&hash, 1001)).unwrap();
        let lan = store.issue_lan_session("owner", 1004).unwrap().unwrap();
        assert_eq!(store.list_tokens().unwrap().len(), 3);
        assert_eq!(store.revoke_lan_sessions(1005).unwrap(), 1);
        assert!(store.authenticate_scoped(&lan).is_err());
        assert!(store.authenticate_scoped(&caller).is_ok());
        assert!(store.authenticate_scoped(&agent).is_ok());

        // Bounded-expiry LAN sessions expire at `expires_at` and cannot rotate passwords past expiry.
        let expiring_lan = store
            .issue_lan_session_with_expiry("owner", 2000, Some(2500))
            .unwrap()
            .unwrap();
        assert!(store.authenticate_scoped_at(&expiring_lan, 2499).is_ok());
        assert!(store.authenticate_scoped_at(&expiring_lan, 2500).is_err());
        let new_hash = hash_password("after-expiry").unwrap();
        assert!(matches!(
            store.rotate_password_hash_atomic(&expiring_lan, "owner", None, &new_hash, 2500),
            Err(PasswordRotateError::CallerRevoked)
        ));
    }

    #[test]
    fn a_lan_session_does_not_block_the_first_bootstrap_token() {
        let mut store = Store::open_in_memory(crate::Config::default()).unwrap();
        store.issue_lan_session("owner", 1).unwrap().unwrap();
        assert!(store.bootstrap_human_token("owner", "boot", false, 2).is_ok());
        assert!(matches!(
            store.bootstrap_human_token("owner", "boot", false, 3),
            Err(StoreError::HumanTokenAlreadyExists)
        ));
    }
}
