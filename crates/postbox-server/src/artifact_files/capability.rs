//! Capability links: `/a/<artifact_id>.<rev>.<exp>.<mac>/`. The link itself is the
//! permission, so a sandboxed page can load its own files without a cookie.
//! Never log a capability.

use std::io;
use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};

use postbox_store::auth_settings::{ct_eq, hmac_sha256};
use rand::RngCore;

use crate::blobs::write_private_file;

const KEY_FILE: &str = "artifact-link.key";
const KEY_BYTES: usize = 32;
const MAC_BYTES: usize = 16;
const DOMAIN: &str = "postbox/artifact-link/v1";
const HOUR_SECS: u64 = 3600;
/// Whole hours from the start of the current hour: a link lives for 12 to 13 hours.
const LIFETIME_HOURS: u64 = 13;

/// A verified link.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Capability {
    pub artifact_id: String,
    pub rev: u64,
    pub expires_at: u64,
}

/// Closed result of a link check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkCheck {
    Valid(Capability),
    /// The signature is correct, but the time is over.
    Expired,
    Invalid,
}

enum KeySource {
    File(PathBuf),
    /// An in-memory hub has no data folder; its links end with the process.
    Memory,
}

/// Signs and checks links with a secret from the data folder.
pub struct LinkSigner {
    source: KeySource,
    key: Mutex<Option<[u8; KEY_BYTES]>>,
}

fn random_key() -> [u8; KEY_BYTES] {
    let mut key = [0u8; KEY_BYTES];
    rand::rng().fill_bytes(&mut key);
    key
}

fn read_key(path: &std::path::Path) -> io::Result<Option<[u8; KEY_BYTES]>> {
    match std::fs::read(path) {
        Ok(bytes) => bytes.try_into().map(Some).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("{KEY_FILE} must have {KEY_BYTES} bytes; delete it to make a new one"),
            )
        }),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn load_or_create(path: &std::path::Path) -> io::Result<[u8; KEY_BYTES]> {
    if let Some(key) = read_key(path)? {
        return Ok(key);
    }
    let key = random_key();
    let tmp = path.with_extension(format!("key.{}.tmp", uuid::Uuid::now_v7()));
    write_private_file(&tmp, &key)?;
    // A hard link never replaces the key of another process.
    let linked = std::fs::hard_link(&tmp, path);
    std::fs::remove_file(&tmp)?;
    match linked {
        Ok(()) => Ok(key),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            read_key(path)?.ok_or_else(|| io::Error::other(format!("{KEY_FILE} disappeared")))
        }
        Err(e) => Err(e),
    }
}

impl LinkSigner {
    pub fn new(data_dir: Option<PathBuf>) -> Self {
        let source = match data_dir {
            Some(dir) => KeySource::File(dir.join(KEY_FILE)),
            None => KeySource::Memory,
        };
        Self { source, key: Mutex::new(None) }
    }

    /// Read or make the key now. Later calls use the copy in memory, also under the store lock.
    /// After an error, the next link tries again.
    pub fn load(&self) -> io::Result<()> {
        self.key().map(|_| ())
    }

    fn key(&self) -> io::Result<[u8; KEY_BYTES]> {
        let mut slot = self.key.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(key) = *slot {
            return Ok(key);
        }
        let key = match &self.source {
            KeySource::File(path) => load_or_create(path)?,
            KeySource::Memory => random_key(),
        };
        *slot = Some(key);
        Ok(key)
    }

    fn mac(&self, artifact_id: &str, rev: u64, expires_at: u64) -> io::Result<String> {
        let message = format!("{DOMAIN}\0{artifact_id}\0{rev}\0{expires_at}");
        let digest = hmac_sha256(&self.key()?, message.as_bytes());
        Ok(digest[..MAC_BYTES].iter().map(|b| format!("{b:02x}")).collect())
    }

    /// Make a link for one revision. The same hour gives the same link, so caches work.
    pub fn sign(&self, artifact_id: &str, rev: u64, now: u64) -> io::Result<(String, u64)> {
        let expires_at = (now / HOUR_SECS + LIFETIME_HOURS) * HOUR_SECS;
        let mac = self.mac(artifact_id, rev, expires_at)?;
        Ok((format!("{artifact_id}.{rev}.{expires_at}.{mac}"), expires_at))
    }

    pub fn check(&self, raw: &str, now: u64) -> io::Result<LinkCheck> {
        let parts: Vec<&str> = raw.split('.').collect();
        let [artifact_id, rev, expires_at, mac] = parts[..] else {
            return Ok(LinkCheck::Invalid);
        };
        let id_is_safe = !artifact_id.is_empty()
            && artifact_id.len() <= 64
            && artifact_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
        let (Ok(rev_no), Ok(expires_no)) = (rev.parse::<u64>(), expires_at.parse::<u64>()) else {
            return Ok(LinkCheck::Invalid);
        };
        // One link has one spelling: refuse "+1" and "01".
        if !id_is_safe || rev_no.to_string() != rev || expires_no.to_string() != expires_at {
            return Ok(LinkCheck::Invalid);
        }
        let expected = self.mac(artifact_id, rev_no, expires_no)?;
        if !ct_eq(expected.as_bytes(), mac.as_bytes()) {
            return Ok(LinkCheck::Invalid);
        }
        if expires_no <= now {
            return Ok(LinkCheck::Expired);
        }
        Ok(LinkCheck::Valid(Capability {
            artifact_id: artifact_id.to_string(),
            rev: rev_no,
            expires_at: expires_no,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "01a00000-0000-7000-8000-000000000001";

    #[test]
    fn link_is_stable_for_an_hour_and_lives_12_to_13_hours() {
        let signer = LinkSigner::new(None);
        let base = 1_800_000_000 / 3600 * 3600;
        let (first, exp) = signer.sign(ID, 2, base).unwrap();
        assert_eq!(signer.sign(ID, 2, base + 3599).unwrap(), (first.clone(), exp));
        assert_ne!(signer.sign(ID, 2, base + 3600).unwrap().0, first);
        assert_eq!(exp % 3600, 0);
        assert_eq!(exp - base, 13 * 3600);
        assert!(exp - (base + 3599) > 12 * 3600);
        let valid = Capability { artifact_id: ID.into(), rev: 2, expires_at: exp };
        assert_eq!(signer.check(&first, exp - 1).unwrap(), LinkCheck::Valid(valid));
        assert_eq!(signer.check(&first, exp).unwrap(), LinkCheck::Expired);
    }

    #[test]
    fn every_changed_character_makes_the_link_invalid() {
        let signer = LinkSigner::new(None);
        let (cap, _) = signer.sign(ID, 1, 1_800_000_000).unwrap();
        for i in 0..cap.len() {
            for replacement in *b"01a.+" {
                let mut bytes = cap.clone().into_bytes();
                if bytes[i] == replacement {
                    continue;
                }
                bytes[i] = replacement;
                let changed = String::from_utf8(bytes).unwrap();
                assert_eq!(signer.check(&changed, 1).unwrap(), LinkCheck::Invalid, "{i}");
            }
        }
        for bad in ["", "...", "a.1.2", &format!("{cap}.x"), &cap.to_uppercase(), &cap[..cap.len() - 1]] {
            assert_eq!(signer.check(bad, 1).unwrap(), LinkCheck::Invalid);
        }
        let other = LinkSigner::new(None);
        assert_eq!(other.check(&cap, 1).unwrap(), LinkCheck::Invalid);
    }

    #[test]
    fn key_file_is_private_and_survives_a_restart() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let (cap, _) = LinkSigner::new(Some(dir.path().into())).sign(ID, 1, 0).unwrap();
        let meta = std::fs::metadata(dir.path().join(KEY_FILE)).unwrap();
        assert_eq!((meta.permissions().mode() & 0o777, meta.len()), (0o600, 32));
        let again = LinkSigner::new(Some(dir.path().into()));
        assert!(matches!(again.check(&cap, 1).unwrap(), LinkCheck::Valid(_)));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        std::fs::write(dir.path().join(KEY_FILE), b"short").unwrap();
        assert!(LinkSigner::new(Some(dir.path().into())).sign(ID, 1, 0).is_err());
    }
}
