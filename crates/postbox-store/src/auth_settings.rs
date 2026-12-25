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
pub const DEFAULT_ADMIN_PASSWORD: &str = "postbox";

pub const PBKDF2_ITERATIONS: u32 = 210_000;
pub const SALT_LEN: usize = 16;
pub const DK_LEN: usize = 32;
pub const MIN_PASSWORD_LEN: usize = 6;
pub const MAX_PASSWORD_LEN: usize = 256;

const HASH_SCHEME: &str = "pbkdf2_sha256";
const SHA256_BLOCK_SIZE: usize = 64;
const SHA256_OUTPUT_LEN: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PasswordStatus {
    pub is_default_password: bool,
    pub updated_at: Option<u64>,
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

/// Verify a candidate password against either a persisted PBKDF2 hash, `POSTBOX_ADMIN_PASSWORD`,
/// or (only when `allow_default` is explicitly true) the legacy local-only default `"postbox"`.
pub fn verify_password_against(
    stored_hash: Option<&str>,
    candidate: &str,
    allow_default: bool,
) -> bool {
    match stored_hash {
        Some(hash) => verify_stored_hash(hash, candidate),
        None => {
            if let Some(env_pw) = env_admin_password() {
                ct_eq_secret(candidate, &env_pw)
            } else if allow_default {
                ct_eq_secret(candidate, DEFAULT_ADMIN_PASSWORD)
            } else {
                false
            }
        }
    }
}

impl Store {
    /// Return the stored `(hash, updated_at)` tuple for the admin password, if custom password is set.
    pub fn get_admin_password_hash(&self) -> Result<Option<(String, u64)>, StoreError> {
        let row: Option<(String, i64)> = self
            .conn
            .query_row(
                "SELECT value, updated_at FROM auth_settings WHERE key = ?1",
                params![ADMIN_PASSWORD_HASH_KEY],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        Ok(row.map(|(v, ts)| (v, ts.max(0) as u64)))
    }

    /// True only when no custom password hash exists in SQLite AND `POSTBOX_ADMIN_PASSWORD` is unset.
    pub fn is_default_password(&self) -> Result<bool, StoreError> {
        let has_custom = self.get_admin_password_hash()?.is_some();
        Ok(!has_custom && env_admin_password().is_none())
    }

    /// Return default-password flag and last update timestamp (if custom password has been persisted).
    pub fn admin_password_status(&self) -> Result<PasswordStatus, StoreError> {
        let stored = self.get_admin_password_hash()?;
        let updated_at = stored.as_ref().map(|(_, ts)| *ts);
        let is_default_password = stored.is_none() && env_admin_password().is_none();
        Ok(PasswordStatus {
            is_default_password,
            updated_at,
        })
    }

    /// Verify a candidate admin password against SQLite hash, `POSTBOX_ADMIN_PASSWORD`,
    /// or (only before any human token has been issued) the local default `"postbox"`.
    pub fn verify_admin_password(&self, candidate: &str) -> Result<bool, StoreError> {
        let stored = self.get_admin_password_hash()?.map(|(h, _)| h);
        let allow_default = !self.has_any_human_token()?;
        Ok(verify_password_against(
            stored.as_deref(),
            candidate,
            allow_default,
        ))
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
            assert!(store.is_default_password().unwrap());
            assert!(store.verify_admin_password("postbox").unwrap());
            assert!(!store.verify_admin_password("wrong").unwrap());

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
            assert!(!status.is_default_password);
            assert_eq!(status.updated_at, Some(1234));
        }

        // Reopen SQLite database: custom salted password persists permanently.
        let reopened = Store::open(&db, Config::default()).unwrap();
        let status = reopened.admin_password_status().unwrap();
        assert!(!status.is_default_password);
        assert_eq!(status.updated_at, Some(1234));
        assert!(reopened
            .verify_admin_password("correct-horse-battery")
            .unwrap());
        assert!(!reopened.verify_admin_password("postbox").unwrap());
    }
}
