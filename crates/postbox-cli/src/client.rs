//! HTTP API client, duration parsing, URL encoding, and local auth storage for `postbox-cli`.

use std::collections::HashMap;
use std::error::Error as StdError;
use std::fmt;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use flate2::read::MultiGzDecoder;
use postbox_server::federation::HttpResponse;
use postbox_store::sanitize_agent_display_name;
use reqwest::header::{HeaderName, HeaderValue};
use serde_json::Value;

pub const DEFAULT_SERVER_URL: &str = "http://127.0.0.1:7740";
// CLI event envelopes can exceed the federation client's smaller response limit.
const MAX_HTTP_RESPONSE_BYTES: u64 = 32 * 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(50);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// Closed error classification for CLI HTTP/HTTPS requests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RequestError {
    /// Permanent local URL, header, serialization, or missing-binary error (must not retry).
    InvalidRequest(String),
    /// Transient transport, timeout, connection drop, or truncated response error (safe to retry).
    TransientTransport(String),
    /// A TLS validation failure or response size violation cannot be fixed by a retry.
    PermanentTransport(String),
}

impl fmt::Display for RequestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidRequest(msg)
            | Self::TransientTransport(msg)
            | Self::PermanentTransport(msg) => f.write_str(msg),
        }
    }
}

fn shared_http_client() -> Result<&'static reqwest::Client, RequestError> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .min_tls_version(reqwest::tls::Version::TLS_1_2)
                .redirect(reqwest::redirect::Policy::none())
                .no_proxy()
                .pool_idle_timeout(POOL_IDLE_TIMEOUT)
                .connect_timeout(CONNECT_TIMEOUT)
                .build()
                .map_err(|e| format!("failed to initialize HTTP client: {e}"))
        })
        .as_ref()
        .map_err(|e| RequestError::InvalidRequest(e.clone()))
}

fn validate_http_or_https_url(url: &str) -> Result<reqwest::Url, String> {
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("server URL contains disallowed whitespace or control characters".into());
    }
    // Require an explicit `http://` or `https://` prefix with a non-empty authority so
    // WHATWG URL parsing never turns `https:/api/wait` into host `api`.
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .ok_or_else(|| "URL must start with http:// or https://".to_string())?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err("invalid URL: empty host".into());
    }
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("invalid URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("unsupported URL scheme `{}`", parsed.scheme()));
    }
    if parsed.host_str().is_none_or(|h| h.is_empty()) {
        return Err("invalid URL: empty host".into());
    }
    if parsed.port() == Some(0) {
        return Err("invalid URL: port must be greater than zero".into());
    }
    Ok(parsed)
}

fn is_permanent_tls_error(err: &reqwest::Error) -> bool {
    let mut cur: Option<&(dyn StdError + 'static)> = Some(err);
    while let Some(source) = cur {
        let lower = source.to_string().to_ascii_lowercase();
        if lower.contains("invalid peer certificate")
            || lower.contains("unknown issuer")
            || lower.contains("unknownissuer")
            || lower.contains("bad certificate")
            || lower.contains("badcertificate")
            || lower.contains("certificate verify failed")
            || lower.contains("not valid for name")
            || lower.contains("invalid dns name")
            || lower.contains("expired certificate")
            || lower.contains("self signed")
            || lower.contains("self-signed")
            || lower.contains("corruptmessage")
            || lower.contains("corrupt message")
            || lower.contains("invalid contenttype")
            || lower.contains("invalid message")
            || lower.contains("wrong version number")
            || lower.contains("unsupported protocol")
            || lower.contains("protocol version")
            || lower.contains("received fatal alert")
            || lower.contains("handshake failure")
            || lower.contains("invalid record")
            || lower.contains("received corrupt message")
        {
            return true;
        }
        cur = source.source();
    }
    false
}

fn classify_reqwest_error(method: &str, url: &str, err: reqwest::Error) -> RequestError {
    let msg = format!("{method} {url} failed: {err}");
    if err.is_builder() {
        RequestError::InvalidRequest(msg)
    } else if err.is_timeout() {
        RequestError::TransientTransport(msg)
    } else if is_permanent_tls_error(&err) {
        RequestError::PermanentTransport(msg)
    } else {
        RequestError::TransientTransport(msg)
    }
}

#[derive(Debug, Clone)]
pub struct SavedCredentials {
    pub server: String,
    pub token: String,
    pub scope: Option<String>,
}

pub fn credentials_path(data_dir: &Path) -> PathBuf {
    data_dir.join("credentials.json")
}

const MAX_CREDENTIALS_FILE_BYTES: u64 = 64 * 1024;

fn strip_trailing_slashes(path: &Path) -> PathBuf {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::{OsStrExt, OsStringExt};

        let bytes = path.as_os_str().as_bytes();
        let mut end = bytes.len();
        while end > 1 && bytes[end - 1] == b'/' {
            end -= 1;
        }
        PathBuf::from(std::ffi::OsString::from_vec(bytes[..end].to_vec()))
    }
    #[cfg(not(unix))]
    {
        path.to_path_buf()
    }
}

/// Load saved credentials while enforcing Unix ownership, regular-file, symlink, size, and `0600` mode checks.
///
/// Returns `Ok(None)` when the file does not exist or contains invalid/incomplete JSON.
/// Returns `Err` with an actionable message when the path is a symlink, non-regular file,
/// oversized (`> 64 KiB`), owned by a different UID, or has group/world permission bits set
/// (`mode & 0o077 != 0`).
pub fn load_credentials_file_checked(path: &Path) -> Result<Option<SavedCredentials>, String> {
    let raw = {
        #[cfg(unix)]
        {
            use rustix::fs::{Mode, OFlags};
            use std::os::unix::fs::{MetadataExt, PermissionsExt};

            let fd = match rustix::fs::open(
                path,
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
                Mode::empty(),
            ) {
                Ok(fd) => fd,
                Err(rustix::io::Errno::NOENT) => return Ok(None),
                Err(rustix::io::Errno::LOOP | rustix::io::Errno::MLINK) => {
                    return Err(format!(
                        "refusing symlink credentials file {}: replace it with a regular 0600 file",
                        path.display()
                    ));
                }
                Err(other) => {
                    return Err(format!(
                        "cannot open credentials file {}: {other}",
                        path.display()
                    ));
                }
            };
            let file = std::fs::File::from(fd);
            let meta = file
                .metadata()
                .map_err(|e| format!("cannot inspect credentials file {}: {e}", path.display()))?;
            if !meta.file_type().is_file() {
                return Err(format!(
                    "refusing non-regular credentials file {}",
                    path.display()
                ));
            }
            let expected_uid = rustix::process::geteuid().as_raw();
            if meta.uid() != expected_uid {
                return Err(format!(
                    "refusing credentials file {} owned by uid {} (expected uid {})",
                    path.display(),
                    meta.uid(),
                    expected_uid
                ));
            }
            let mode = meta.permissions().mode() & 0o777;
            if (mode & 0o077) != 0 {
                return Err(format!(
                    "refusing credentials file {} with mode {:04o} (looser than 0600); run: chmod 600 \"{}\"",
                    path.display(),
                    mode,
                    path.display()
                ));
            }
            if meta.len() > MAX_CREDENTIALS_FILE_BYTES {
                return Err(format!(
                    "refusing oversized credentials file {} ({} bytes; max {} bytes)",
                    path.display(),
                    meta.len(),
                    MAX_CREDENTIALS_FILE_BYTES
                ));
            }
            let mut bytes = Vec::new();
            file.take(MAX_CREDENTIALS_FILE_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| format!("cannot read credentials file {}: {e}", path.display()))?;
            if bytes.len() as u64 > MAX_CREDENTIALS_FILE_BYTES {
                return Err(format!(
                    "refusing oversized credentials file {} (exceeds {} bytes)",
                    path.display(),
                    MAX_CREDENTIALS_FILE_BYTES
                ));
            }
            String::from_utf8(bytes)
                .map_err(|e| format!("cannot read credentials file {}: {e}", path.display()))?
        }
        #[cfg(not(unix))]
        {
            let file = match std::fs::File::open(path) {
                Ok(f) => f,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(e) => {
                    return Err(format!(
                        "cannot open credentials file {}: {e}",
                        path.display()
                    ));
                }
            };
            let meta = file
                .metadata()
                .map_err(|e| format!("cannot inspect credentials file {}: {e}", path.display()))?;
            if !meta.file_type().is_file() {
                return Err(format!(
                    "refusing non-regular credentials file {}",
                    path.display()
                ));
            }
            if meta.len() > MAX_CREDENTIALS_FILE_BYTES {
                return Err(format!(
                    "refusing oversized credentials file {} ({} bytes; max {} bytes)",
                    path.display(),
                    meta.len(),
                    MAX_CREDENTIALS_FILE_BYTES
                ));
            }
            let mut bytes = Vec::new();
            file.take(MAX_CREDENTIALS_FILE_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| format!("cannot read credentials file {}: {e}", path.display()))?;
            if bytes.len() as u64 > MAX_CREDENTIALS_FILE_BYTES {
                return Err(format!(
                    "refusing oversized credentials file {} (exceeds {} bytes)",
                    path.display(),
                    MAX_CREDENTIALS_FILE_BYTES
                ));
            }
            String::from_utf8(bytes)
                .map_err(|e| format!("cannot read credentials file {}: {e}", path.display()))?
        }
    };

    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return Ok(None);
    };
    let Some(server) = val.get("server").and_then(|v| v.as_str()).map(str::trim) else {
        return Ok(None);
    };
    let Some(token) = val.get("token").and_then(|v| v.as_str()).map(str::trim) else {
        return Ok(None);
    };
    if server.is_empty() || token.is_empty() {
        return Ok(None);
    }
    Ok(Some(SavedCredentials {
        server: server.to_string(),
        token: token.to_string(),
        scope: val
            .get("scope")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
    }))
}

pub fn load_credentials_file(path: &Path) -> Result<Option<SavedCredentials>, String> {
    load_credentials_file_checked(path)
}

pub fn load_credentials(data_dir: &Path) -> Result<Option<SavedCredentials>, String> {
    load_credentials_file(&credentials_path(data_dir))
}

/// Create `dir` with `0700` permissions on Unix, refuse symlinks, shared sticky, and foreign-UID
/// directories, and tighten looser bits via `fchmod`.
pub fn ensure_private_dir(dir: &Path) -> std::io::Result<()> {
    let dir = strip_trailing_slashes(dir);
    match std::fs::symlink_metadata(&dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    format!("refusing symlink data directory {}", dir.display()),
                ));
            }
            if !meta.file_type().is_dir() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::AlreadyExists,
                    format!("{} exists and is not a directory", dir.display()),
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if let Some(parent) = dir.parent().filter(|p| !p.as_os_str().is_empty()) {
                std::fs::create_dir_all(parent)?;
            }
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            match builder.create(&dir) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(err) => return Err(err),
            }
        }
        Err(e) => return Err(e),
    }
    #[cfg(unix)]
    {
        use rustix::fs::{Mode, OFlags};
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let fd = rustix::fs::open(
            &dir,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|e| match e {
            rustix::io::Errno::LOOP | rustix::io::Errno::MLINK => std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("refusing symlink data directory {}", dir.display()),
            ),
            rustix::io::Errno::NOTDIR
                if std::fs::symlink_metadata(&dir)
                    .is_ok_and(|m| m.file_type().is_symlink()) =>
            {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    format!("refusing symlink data directory {}", dir.display()),
                )
            }
            other => std::io::Error::from(other),
        })?;
        let file = std::fs::File::from(fd);
        let meta = file.metadata()?;
        if !meta.file_type().is_dir() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("{} is not a directory", dir.display()),
            ));
        }
        let expected_uid = rustix::process::geteuid().as_raw();
        let raw_mode = meta.permissions().mode();
        let is_shared_sticky = (raw_mode & 0o1002) == 0o1002;
        if is_shared_sticky || meta.uid() != expected_uid {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                format!(
                    "refusing data directory {} owned by uid {} (expected uid {}); use a private 0700 directory",
                    dir.display(),
                    meta.uid(),
                    expected_uid
                ),
            ));
        }
        if (raw_mode & 0o077) != 0 {
            file.set_permissions(std::fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(())
}

/// Atomically pre-create a `0600` regular file on Unix when absent so SQLite never creates a
/// world-readable database file under a permissive umask.
pub fn precreate_private_file(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true).mode(0o600);
        match opts.open(path) {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let meta = std::fs::symlink_metadata(path)?;
                if meta.file_type().is_symlink() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!("refusing symlink database path {}", path.display()),
                    ));
                }
            }
            Err(e) => return Err(e),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

/// Enforce `0600` permissions on `db_path` and its SQLite `-wal` and `-shm` sidecar files on Unix
/// using `O_NOFOLLOW` and `fchmod`, refusing symlinks and non-regular files.
///
/// Call ONLY before opening SQLite on `db_path` in the current process: on POSIX/Linux, closing
/// any file descriptor on an inode releases all `fcntl` WAL locks held by the current process on
/// that inode. Once SQLite is open, call [`enforce_private_open_sqlite_permissions`] instead.
pub fn enforce_private_sqlite_permissions(db_path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use rustix::fs::{Mode, OFlags};
        use std::os::unix::fs::PermissionsExt;

        for suffix in ["", "-wal", "-shm"] {
            let mut os = db_path.as_os_str().to_os_string();
            os.push(suffix);
            let candidate = PathBuf::from(os);
            let fd = match rustix::fs::open(
                &candidate,
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
                Mode::empty(),
            ) {
                Ok(fd) => fd,
                Err(rustix::io::Errno::NOENT) => continue,
                Err(rustix::io::Errno::LOOP) => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!("refusing symlink database path {}", candidate.display()),
                    ));
                }
                Err(e) => return Err(std::io::Error::from(e)),
            };
            let file = std::fs::File::from(fd);
            let meta = file.metadata()?;
            if !meta.file_type().is_file() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    format!("refusing non-regular database path {}", candidate.display()),
                ));
            }
            if (meta.permissions().mode() & 0o077) != 0 {
                file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = db_path;
    }
    Ok(())
}

/// Enforce `0600` permissions on an open SQLite database and its `-wal`/`-shm` sidecars without
/// opening or closing any SQLite file descriptor.
///
/// On POSIX/Linux, opening and closing any descriptor to an open SQLite `.db`, `-wal`, or `-shm`
/// inode drops every `fcntl` lock held by the current process on that inode. Instead, this pins
/// the parent directory via `O_DIRECTORY | O_NOFOLLOW`, verifies it is not group- or
/// world-writable, inspects each file with `fstatat(..., AT_SYMLINK_NOFOLLOW)`, and tightens
/// looser permissions with `fchmodat(dirfd, name, 0o600, 0)`.
pub fn enforce_private_open_sqlite_permissions(db_path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use rustix::fs::{AtFlags, FileType, Mode, OFlags};

        let parent_dir = db_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let base_name = db_path.file_name().ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("database path {} has no file name", db_path.display()),
            )
        })?;

        let dir_fd = rustix::fs::open(
            parent_dir,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|e| match e {
            rustix::io::Errno::LOOP => std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("refusing symlink data directory {}", parent_dir.display()),
            ),
            rustix::io::Errno::NOTDIR
                if std::fs::symlink_metadata(parent_dir)
                    .is_ok_and(|m| m.file_type().is_symlink()) =>
            {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    format!("refusing symlink data directory {}", parent_dir.display()),
                )
            }
            other => std::io::Error::from(other),
        })?;
        let dir_stat = rustix::fs::fstat(&dir_fd).map_err(std::io::Error::from)?;
        if FileType::from_raw_mode(dir_stat.st_mode) != FileType::Directory {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("{} is not a directory", parent_dir.display()),
            ));
        }
        let dir_mode = Mode::from_raw_mode(dir_stat.st_mode);
        if dir_mode.intersects(Mode::WGRP | Mode::WOTH) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!(
                    "refusing open SQLite chmod in group- or world-writable directory {}",
                    parent_dir.display()
                ),
            ));
        }

        let private_file_mode = Mode::RUSR | Mode::WUSR;
        let non_owner_bits = Mode::RWXG | Mode::RWXO;

        for suffix in ["", "-wal", "-shm"] {
            let mut entry_name = base_name.to_os_string();
            entry_name.push(suffix);
            let candidate = parent_dir.join(&entry_name);

            let st = match rustix::fs::statat(&dir_fd, &entry_name, AtFlags::SYMLINK_NOFOLLOW) {
                Ok(st) => st,
                Err(rustix::io::Errno::NOENT) => continue,
                Err(e) => return Err(std::io::Error::from(e)),
            };
            match FileType::from_raw_mode(st.st_mode) {
                FileType::RegularFile => {}
                FileType::Symlink => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!("refusing symlink database path {}", candidate.display()),
                    ));
                }
                _ => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!("refusing non-regular database path {}", candidate.display()),
                    ));
                }
            }
            if Mode::from_raw_mode(st.st_mode).intersects(non_owner_bits) {
                // Linux fchmodat(2) rejects AT_SYMLINK_NOFOLLOW with ENOTSUP, and opening the
                // target fd for fchmod(2) would drop POSIX fcntl WAL locks on close(2). The
                // parent directory is pinned via O_NOFOLLOW and not group/world-writable, and the
                // entry was verified as a RegularFile above via AT_SYMLINK_NOFOLLOW.
                match rustix::fs::chmodat(
                    &dir_fd,
                    &entry_name,
                    private_file_mode,
                    AtFlags::empty(),
                ) {
                    Ok(()) => {}
                    Err(rustix::io::Errno::NOENT) if !suffix.is_empty() => continue,
                    Err(e) => return Err(std::io::Error::from(e)),
                }
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = db_path;
    }
    Ok(())
}

pub fn save_credentials(
    data_dir: &Path,
    server: &str,
    token: &str,
    scope: &str,
) -> std::io::Result<PathBuf> {
    use std::io::Write;

    let data_dir = strip_trailing_slashes(data_dir);
    ensure_private_dir(&data_dir)?;
    let path = credentials_path(&data_dir);
    if std::fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("refusing symlink credentials file {}", path.display()),
        ));
    }
    let payload = serde_json::to_string_pretty(&serde_json::json!({
        "server": server.trim_end_matches('/'),
        "token": token,
        "scope": scope,
    }))?;
    let tmp_name = format!(
        ".credentials.{}.{}.tmp",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    let tmp_path = data_dir.join(tmp_name);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp_path)?;
    let write_res: std::io::Result<()> = (|| {
        file.write_all(payload.as_bytes())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
        file.sync_all()?;
        Ok(())
    })();
    drop(file);
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&tmp_path, &path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(path)
}

/// Compare two server URLs after scheme, host, default-port, and trailing-slash normalization.
pub fn servers_match(a: &str, b: &str) -> bool {
    let norm = |raw: &str| -> Option<(String, String, Option<u16>, String)> {
        let parsed = reqwest::Url::parse(raw.trim()).ok()?;
        let scheme = parsed.scheme().to_ascii_lowercase();
        let host = parsed.host_str()?.to_ascii_lowercase();
        let port = parsed.port_or_known_default();
        let path = parsed.path().trim_end_matches('/').to_string();
        Some((scheme, host, port, path))
    };
    match (norm(a), norm(b)) {
        (Some(na), Some(nb)) => na == nb,
        _ => a.trim().trim_end_matches('/') == b.trim().trim_end_matches('/'),
    }
}

/// Closed credential resolution state for CLI HTTP commands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolvedCredentials {
    /// Target server without a bearer token (explicit server mismatch or no saved credentials).
    Anonymous { server: String },
    /// Explicit bearer token supplied via `--token` or `POSTBOX_TOKEN`.
    Explicit { server: String, token: String },
    /// Saved `(server, token)` pair from `credentials.json` bound to the matching target server.
    SavedFor { server: String, token: String },
}

impl ResolvedCredentials {
    pub fn into_pair(self) -> (String, Option<String>) {
        match self {
            Self::Anonymous { server } => (server, None),
            Self::Explicit { server, token } | Self::SavedFor { server, token } => {
                (server, Some(token))
            }
        }
    }
}

fn non_empty_trimmed(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Resolve one `(server, token)` credential pair from explicit flags, env vars, and saved credentials.
///
/// Saved tokens are bound to their saved server: when an explicit `--server` or `POSTBOX_SERVER`
/// targets a different server (`!servers_match`), the saved token is never attached.
/// Fails closed if `credentials.json` is consulted and violates symlink, regular-file, size,
/// ownership, or `0600` permission checks.
pub fn resolve_credentials_from(
    server_flag: Option<&str>,
    token_flag: Option<&str>,
    data_dir: &Path,
    env_lookup: impl Fn(&str) -> Option<String>,
) -> Result<ResolvedCredentials, String> {
    let explicit_server = non_empty_trimmed(server_flag)
        .or_else(|| non_empty_trimmed(env_lookup("POSTBOX_SERVER").as_deref()));
    let explicit_token = non_empty_trimmed(token_flag)
        .or_else(|| non_empty_trimmed(env_lookup("POSTBOX_TOKEN").as_deref()));
    let saved = if explicit_server.is_some() && explicit_token.is_some() {
        None
    } else {
        load_credentials(data_dir)?
    };

    if let Some(token) = explicit_token {
        let server = explicit_server
            .or_else(|| saved.map(|c| c.server))
            .unwrap_or_else(|| DEFAULT_SERVER_URL.to_string())
            .trim_end_matches('/')
            .to_string();
        return Ok(ResolvedCredentials::Explicit { server, token });
    }

    if let Some(target) = explicit_server {
        let server = target.trim_end_matches('/').to_string();
        if let Some(creds) = saved
            && servers_match(&creds.server, &server)
        {
            return Ok(ResolvedCredentials::SavedFor {
                server,
                token: creds.token,
            });
        }
        return Ok(ResolvedCredentials::Anonymous { server });
    }

    if let Some(creds) = saved {
        return Ok(ResolvedCredentials::SavedFor {
            server: creds.server.trim_end_matches('/').to_string(),
            token: creds.token,
        });
    }

    Ok(ResolvedCredentials::Anonymous {
        server: DEFAULT_SERVER_URL.to_string(),
    })
}

pub fn resolve_server_and_token(
    server_flag: Option<&str>,
    token_flag: Option<&str>,
    data_dir: &Path,
) -> Result<(String, Option<String>), String> {
    resolve_credentials_from(server_flag, token_flag, data_dir, |key| {
        std::env::var(key).ok()
    })
    .map(ResolvedCredentials::into_pair)
}

pub fn url_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

pub fn parse_duration_secs(spec: &str) -> Result<u64, String> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return Err("duration must not be empty".into());
    }
    let (num_part, mult) = if let Some(v) = trimmed.strip_suffix('d') {
        (v, 86_400u64)
    } else if let Some(v) = trimmed.strip_suffix('h') {
        (v, 3_600u64)
    } else if let Some(v) = trimmed.strip_suffix('m') {
        (v, 60u64)
    } else if let Some(v) = trimmed.strip_suffix('s') {
        (v, 1u64)
    } else {
        (trimmed, 1u64)
    };
    let n: u64 = num_part
        .parse()
        .map_err(|_| format!("invalid duration `{spec}` (expected e.g. 30m, 24h, 7d)"))?;
    n.checked_mul(mult)
        .ok_or_else(|| format!("duration `{spec}` overflows u64"))
}

fn validate_http_method(method: &str) -> Result<reqwest::Method, String> {
    if method.is_empty()
        || method.len() > 16
        || !method.bytes().all(|b| b.is_ascii_uppercase())
    {
        return Err(format!("invalid HTTP method `{method}`"));
    }
    reqwest::Method::from_bytes(method.as_bytes())
        .map_err(|_| format!("invalid HTTP method `{method}`"))
}

/// Perform an HTTP or HTTPS JSON request using a shared pooled `reqwest::Client`.
///
/// Uses TLS 1.2+ with `rustls-tls-native-roots` (honoring `SSL_CERT_FILE` / `SSL_CERT_DIR`
/// instead of `CURL_CA_BUNDLE`), disables automatic redirects, reuses keep-alive connections
/// across slices and acks, and caps response bodies at [`MAX_HTTP_RESPONSE_BYTES`].
pub async fn http_or_https_request(
    method: &str,
    url: &str,
    token: Option<&str>,
    body: Option<Value>,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    http_or_https_request_with_headers(method, url, token, &[], body, timeout).await
}

/// Perform an HTTP or HTTPS JSON request with optional extra headers.
pub async fn http_or_https_request_with_headers(
    method: &str,
    url: &str,
    token: Option<&str>,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    http_or_https_request_typed(method, url, token, extra_headers, body, timeout)
        .await
        .map_err(|e| e.to_string())
}

/// Perform an HTTP or HTTPS JSON request returning a classified [`RequestError`].
///
/// TLS verification uses native system roots via `rustls-tls-native-roots` (`SSL_CERT_FILE` /
/// `SSL_CERT_DIR`); `CURL_CA_BUNDLE` is not used because requests do not fork `curl`.
pub async fn http_or_https_request_typed(
    method: &str,
    url: &str,
    token: Option<&str>,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
    timeout: Duration,
) -> Result<HttpResponse, RequestError> {
    let req_method = validate_http_method(method).map_err(RequestError::InvalidRequest)?;
    let parsed_url = validate_http_or_https_url(url).map_err(RequestError::InvalidRequest)?;
    let client = shared_http_client()?;

    let mut builder = client.request(req_method, parsed_url).timeout(timeout);
    if let Some(tok) = token {
        let auth_val = HeaderValue::from_str(&format!("Bearer {tok}")).map_err(|_| {
            RequestError::InvalidRequest("bearer token contains disallowed header characters".into())
        })?;
        builder = builder.header(reqwest::header::AUTHORIZATION, auth_val);
    }
    let mut has_accept_encoding = false;
    for (k, v) in extra_headers {
        if k.eq_ignore_ascii_case("accept-encoding") {
            has_accept_encoding = true;
        }
        let name = HeaderName::from_bytes(k.as_bytes()).map_err(|_| {
            RequestError::InvalidRequest(format!("invalid header name `{k}`"))
        })?;
        let val = HeaderValue::from_str(v).map_err(|_| {
            RequestError::InvalidRequest(format!("invalid header value for `{k}`"))
        })?;
        builder = builder.header(name, val);
    }
    if !has_accept_encoding {
        builder = builder.header(reqwest::header::ACCEPT_ENCODING, "gzip");
    }
    if let Some(v) = body {
        let body_json = serde_json::to_string(&v)
            .map_err(|e| RequestError::InvalidRequest(format!("failed to serialize JSON: {e}")))?;
        builder = builder
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body_json);
    }

    let mut resp = builder
        .send()
        .await
        .map_err(|e| classify_reqwest_error(method, url, e))?;

    let status = resp.status().as_u16();
    let mut headers = HashMap::with_capacity(resp.headers().len());
    for (k, v) in resp.headers() {
        if let Ok(val) = v.to_str() {
            let key = k.as_str().to_ascii_lowercase();
            if key == "content-encoding" {
                headers
                    .entry(key)
                    .and_modify(|cur: &mut String| {
                        cur.push_str(", ");
                        cur.push_str(val);
                    })
                    .or_insert_with(|| val.to_string());
            } else {
                headers.insert(key, val.to_string());
            }
        }
    }

    if let Some(content_len) = resp.content_length()
        && content_len > MAX_HTTP_RESPONSE_BYTES
    {
        return Err(RequestError::PermanentTransport(format!(
            "{method} {url} failed: response body exceeds {MAX_HTTP_RESPONSE_BYTES} byte limit"
        )));
    }

    let mut raw = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| classify_reqwest_error(method, url, e))?
    {
        if (raw.len().saturating_add(chunk.len()) as u64) > MAX_HTTP_RESPONSE_BYTES {
            return Err(RequestError::PermanentTransport(format!(
                "{method} {url} failed: response body exceeds {MAX_HTTP_RESPONSE_BYTES} byte limit"
            )));
        }
        raw.extend_from_slice(&chunk);
    }

    let is_gzip = headers.get("content-encoding").is_some_and(|v| {
        let tokens: Vec<&str> = v
            .split(',')
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .collect();
        tokens.len() == 1
            && (tokens[0].eq_ignore_ascii_case("gzip") || tokens[0].eq_ignore_ascii_case("x-gzip"))
    });
    let decoded = if is_gzip && !raw.is_empty() {
        let mut decoder = MultiGzDecoder::new(raw.as_slice()).take(MAX_HTTP_RESPONSE_BYTES + 1);
        let mut out = Vec::new();
        decoder.read_to_end(&mut out).map_err(|e| {
            RequestError::TransientTransport(format!(
                "{method} {url} failed: invalid gzip response: {e}"
            ))
        })?;
        if (out.len() as u64) > MAX_HTTP_RESPONSE_BYTES {
            return Err(RequestError::PermanentTransport(format!(
                "{method} {url} failed: decompressed response body exceeds {MAX_HTTP_RESPONSE_BYTES} byte limit"
            )));
        }
        out
    } else {
        raw
    };

    let body_str = String::from_utf8_lossy(&decoded).into_owned();
    Ok(HttpResponse {
        status,
        headers,
        body: body_str,
    })
}

fn is_plugin_install_dir(path: &Path) -> bool {
    let norm = path.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    norm.contains("/.gemini/config/plugins/")
        || norm.contains("/.claude/plugins/")
        || norm.ends_with("/plugins/postbox")
}

/// Derive a clean session display name for CLI HTTP headers (`X-Postbox-Name`).
///
/// Priority: explicit flag -> `POSTBOX_NAME` -> harness/Herdr session title env vars ->
/// workspace directory basename (ignoring `$HOME`, `/`, plugin install directories, and reserved names).
pub fn resolve_cli_display_name_from(
    explicit: Option<&str>,
    env_lookup: impl Fn(&str) -> Option<String>,
    cwd: Option<&Path>,
    home: Option<&Path>,
) -> Option<String> {
    if let Some(clean) = explicit.and_then(sanitize_agent_display_name) {
        return Some(clean);
    }
    for key in [
        "POSTBOX_NAME",
        "AGY_CONVERSATION_TITLE",
        "AGY_SESSION_NAME",
        "CLAUDE_SESSION_NAME",
        "HERDR_TAB_NAME",
        "HERDR_SESSION_NAME",
    ] {
        if let Some(clean) = env_lookup(key)
            .as_deref()
            .and_then(sanitize_agent_display_name)
        {
            return Some(clean);
        }
    }
    let dir = cwd?;
    if is_plugin_install_dir(dir) {
        return None;
    }
    if let Some(h) = home
        && dir == h
    {
        return None;
    }
    let base = dir.file_name()?.to_str()?;
    let clean = sanitize_agent_display_name(base)?;
    if let Some(home_base) = home
        .and_then(|h| h.file_name())
        .and_then(|n| n.to_str())
        .and_then(sanitize_agent_display_name)
        && clean == home_base
    {
        return None;
    }
    Some(clean)
}

pub fn resolve_cli_display_name(explicit: Option<&str>) -> Option<String> {
    let cwd = std::env::current_dir().ok();
    let home = std::env::var_os("HOME").map(PathBuf::from);
    resolve_cli_display_name_from(
        explicit,
        |k| std::env::var(k).ok(),
        cwd.as_deref(),
        home.as_deref(),
    )
}

/// The address and the name that this command sends to the hub.
///
/// The hub gives a name without an address to the token, and many sessions share one token. So an
/// automatic name (a folder or a tab) needs an address; `--name` and `POSTBOX_NAME` always count.
pub fn resolve_cli_identity(peer: Option<&str>, name: Option<&str>) -> (Option<String>, Option<String>) {
    let peer = resolve_cli_peer(peer);
    let set = std::env::var("POSTBOX_NAME").ok();
    let name = match &peer {
        Some(_) => resolve_cli_display_name(name),
        None => [name, set.as_deref()].into_iter().flatten().find_map(sanitize_agent_display_name),
    };
    (peer, name)
}

pub fn resolve_cli_peer(explicit: Option<&str>) -> Option<String> {
    if let Some(p) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(p.to_string());
    }
    for key in ["POSTBOX_PEER", "POSTBOX_PEER_NAME"] {
        if let Ok(v) = std::env::var(key) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

pub async fn api_json_response(
    method: &str,
    server: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> Result<HttpResponse, String> {
    let url = format!("{}{}", server.trim_end_matches('/'), path);
    let (peer, display_name) = resolve_cli_identity(None, None);
    let mut extra: Vec<(&str, &str)> = Vec::new();
    if let Some(ref p) = peer {
        extra.push(("X-Postbox-Peer", p.as_str()));
    }
    if let Some(ref n) = display_name {
        extra.push(("X-Postbox-Name", n.as_str()));
    }
    http_or_https_request_with_headers(method, &url, token, &extra, body, DEFAULT_HTTP_TIMEOUT)
        .await
}

pub fn parse_api_json_response(
    method: &str,
    path: &str,
    resp: HttpResponse,
) -> Result<Value, String> {
    if resp.status >= 400 {
        return Err(format!(
            "{method} {path} returned HTTP {}: {}",
            resp.status, resp.body
        ));
    }
    if resp.body.trim().is_empty() {
        return Ok(serde_json::json!({ "status": resp.status }));
    }
    serde_json::from_str(&resp.body)
        .map_err(|e| format!("invalid JSON response from {path}: {e} (body: {})", resp.body))
}

pub async fn api_json(
    method: &str,
    server: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> Result<Value, String> {
    let resp = api_json_response(method, server, path, token, body).await?;
    parse_api_json_response(method, path, resp)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duration_and_url_encoding() {
        assert_eq!(parse_duration_secs("7d").unwrap(), 604_800);
        assert_eq!(parse_duration_secs("2h").unwrap(), 7_200);
        assert_eq!(parse_duration_secs("15m").unwrap(), 900);
        assert_eq!(parse_duration_secs("45s").unwrap(), 45);
        assert_eq!(parse_duration_secs("120").unwrap(), 120);
        assert!(parse_duration_secs("bad").is_err());

        assert_eq!(url_encode("hello world+a"), "hello%20world%2Ba");
    }

    #[test]
    fn resolve_credentials_binds_saved_token_to_matching_server_only() {
        let dir = tempfile::tempdir().unwrap();
        save_credentials(dir.path(), "https://hub-a.example/", "pbx_hub_a_secret", "human")
            .unwrap();

        assert!(servers_match("https://hub-a.example", "https://HUB-A.EXAMPLE:443/"));
        assert!(servers_match("http://127.0.0.1:80/", "http://127.0.0.1"));
        assert!(!servers_match("https://hub-a.example", "http://hub-a.example"));
        assert!(!servers_match("https://hub-a.example", "https://hub-b.example"));
        assert!(!servers_match("http://127.0.0.1:7740", "http://127.0.0.1:18090"));

        // Default (no overrides) uses saved server and token together.
        assert_eq!(
            resolve_credentials_from(None, None, dir.path(), |_| None).unwrap(),
            ResolvedCredentials::SavedFor {
                server: "https://hub-a.example".into(),
                token: "pbx_hub_a_secret".into(),
            }
        );

        // Explicit --server for a different host MUST NOT load hub A's saved token.
        assert_eq!(
            resolve_credentials_from(Some("http://127.0.0.1:18090/"), None, dir.path(), |_| None)
                .unwrap(),
            ResolvedCredentials::Anonymous {
                server: "http://127.0.0.1:18090".into(),
            }
        );

        // POSTBOX_SERVER for a different host MUST NOT load hub A's saved token.
        assert_eq!(
            resolve_credentials_from(None, None, dir.path(), |k| {
                (k == "POSTBOX_SERVER").then(|| "https://hub-b.example".into())
            })
            .unwrap(),
            ResolvedCredentials::Anonymous {
                server: "https://hub-b.example".into(),
            }
        );

        // Normalized matching explicit server loads hub A's saved token.
        assert_eq!(
            resolve_credentials_from(
                Some("https://HUB-A.EXAMPLE:443/"),
                None,
                dir.path(),
                |_| None
            )
            .unwrap(),
            ResolvedCredentials::SavedFor {
                server: "https://HUB-A.EXAMPLE:443".into(),
                token: "pbx_hub_a_secret".into(),
            }
        );

        // Explicit --token always applies to the requested server.
        assert_eq!(
            resolve_credentials_from(
                Some("https://hub-b.example"),
                Some("pbx_hub_b_explicit"),
                dir.path(),
                |_| None
            )
            .unwrap(),
            ResolvedCredentials::Explicit {
                server: "https://hub-b.example".into(),
                token: "pbx_hub_b_explicit".into(),
            }
        );
    }

    #[test]
    fn save_credentials_writes_0600_atomically() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("pbx-creds-{}-{nanos}", std::process::id()));
        let path = save_credentials(&dir, "http://127.0.0.1:7740/", "pbx_test_secret", "agent")
            .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700, "data_dir must have 0700 mode");
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "credentials.json must have 0600 mode");
        }
        let loaded = load_credentials(&dir).unwrap().unwrap();
        assert_eq!(loaded.server, "http://127.0.0.1:7740");
        assert_eq!(loaded.token, "pbx_test_secret");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn ensure_private_dir_and_sqlite_perms_refuse_symlinks() {
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().unwrap();
        let real_dir = root.path().join("real-dir");
        std::fs::create_dir_all(&real_dir).unwrap();
        std::fs::set_permissions(&real_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let sym_dir = root.path().join("sym-data-dir");
        std::os::unix::fs::symlink(&real_dir, &sym_dir).unwrap();

        let err = ensure_private_dir(&sym_dir).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
        // The symlink target directory must stay untouched.
        assert_eq!(
            std::fs::metadata(&real_dir).unwrap().permissions().mode() & 0o777,
            0o755
        );

        let db_dir = root.path().join("db-dir");
        ensure_private_dir(&db_dir).unwrap();
        let outside = root.path().join("outside-file");
        std::fs::write(&outside, b"x").unwrap();
        std::fs::set_permissions(&outside, std::fs::Permissions::from_mode(0o644)).unwrap();
        std::os::unix::fs::symlink(&outside, db_dir.join("postbox.db-shm")).unwrap();

        let db_err = enforce_private_sqlite_permissions(&db_dir.join("postbox.db")).unwrap_err();
        assert_eq!(db_err.kind(), std::io::ErrorKind::InvalidInput);
        assert_eq!(
            std::fs::metadata(&outside).unwrap().permissions().mode() & 0o777,
            0o644
        );

        let open_db_err =
            enforce_private_open_sqlite_permissions(&db_dir.join("postbox.db")).unwrap_err();
        assert_eq!(open_db_err.kind(), std::io::ErrorKind::InvalidInput);
        assert_eq!(
            std::fs::metadata(&outside).unwrap().permissions().mode() & 0o777,
            0o644
        );

        let sym_parent_err =
            enforce_private_open_sqlite_permissions(&sym_dir.join("postbox.db")).unwrap_err();
        assert_eq!(sym_parent_err.kind(), std::io::ErrorKind::InvalidInput);

        let writable_dir = root.path().join("group-writable-dir");
        std::fs::create_dir_all(&writable_dir).unwrap();
        std::fs::set_permissions(&writable_dir, std::fs::Permissions::from_mode(0o770)).unwrap();
        let writable_err =
            enforce_private_open_sqlite_permissions(&writable_dir.join("postbox.db")).unwrap_err();
        assert_eq!(writable_err.kind(), std::io::ErrorKind::InvalidInput);
    }

    #[cfg(unix)]
    #[test]
    fn post_open_sqlite_permissions_preserve_wal_fcntl_locks_across_child_process() {
        use std::os::unix::fs::PermissionsExt;

        const CHILD_DB_ENV: &str = "POSTBOX_TEST_WAL_LOCK_CHILD_DB";
        const CHILD_MODE_ENV: &str = "POSTBOX_TEST_WAL_LOCK_CHILD_MODE";
        if let Some(child_db) = std::env::var_os(CHILD_DB_ENV) {
            let mode = std::env::var(CHILD_MODE_ENV).unwrap_or_else(|_| "write".to_string());
            let mut child_store =
                postbox_store::Store::open(Path::new(&child_db), postbox_core::Config::default())
                    .expect("child process open store");
            if mode == "write" {
                child_store
                    .create_thread(
                        "child-thread",
                        "Child Thread",
                        postbox_store::Store::target_any(),
                        [],
                        2,
                    )
                    .expect("child process write");
                let _ = child_store.list_threads(None).expect("child process read");
            } else {
                let threads = child_store
                    .list_threads(None)
                    .expect("verify child process read");
                assert_eq!(
                    threads.len(),
                    3,
                    "external process must see parent write (not lost in unlinked orphan -wal); saw {} threads",
                    threads.len()
                );
            }
            drop(child_store);
            return;
        }

        let root = tempfile::tempdir().unwrap();
        let db_dir = root.path().join("wal-lock-data");
        ensure_private_dir(&db_dir).unwrap();
        let db_path = db_dir.join("postbox.db");
        precreate_private_file(&db_path).unwrap();
        enforce_private_sqlite_permissions(&db_path).unwrap();

        let mut store =
            postbox_store::Store::open(&db_path, postbox_core::Config::default()).unwrap();
        let read_store =
            postbox_store::Store::open_read_only(&db_path, postbox_core::Config::default())
                .unwrap();
        store
            .create_thread(
                "parent-initial",
                "Parent Initial",
                postbox_store::Store::target_any(),
                [],
                1,
            )
            .unwrap();

        let wal_path = db_dir.join("postbox.db-wal");
        let shm_path = db_dir.join("postbox.db-shm");
        assert!(wal_path.exists(), "expected -wal sidecar after WAL write");
        assert!(shm_path.exists(), "expected -shm sidecar after WAL write");

        // Simulate sidecars created under umask 0022 so the permission-tightening path executes.
        std::fs::set_permissions(&wal_path, std::fs::Permissions::from_mode(0o644)).unwrap();
        std::fs::set_permissions(&shm_path, std::fs::Permissions::from_mode(0o644)).unwrap();

        // Post-open tightening must never open/close the SQLite inodes or drop WAL fcntl locks.
        enforce_private_open_sqlite_permissions(&db_path).unwrap();

        for p in [&db_path, &wal_path, &shm_path] {
            let mode = std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "{} must be 0600, got {mode:04o}", p.display());
        }

        // Separate OS process opens, writes, reads, and closes the same SQLite database.
        let child_out = std::process::Command::new(std::env::current_exe().unwrap())
            .env(CHILD_DB_ENV, &db_path)
            .env(CHILD_MODE_ENV, "write")
            .args([
                "--exact",
                "client::tests::post_open_sqlite_permissions_preserve_wal_fcntl_locks_across_child_process",
                "--nocapture",
            ])
            .output()
            .expect("spawn child sqlite process");
        assert!(
            child_out.status.success(),
            "child sqlite process failed: stdout={}, stderr={}",
            String::from_utf8_lossy(&child_out.stdout),
            String::from_utf8_lossy(&child_out.stderr)
        );

        // Read-only connection reads, writer writes, then read-only connection reads again.
        // When POSIX fcntl locks were dropped, child close unlinked -wal/-shm, parent writes to
        // an unlinked orphan -wal, and the read-only connection fails with SQLITE_IOERR.
        let _ = read_store
            .list_threads(None)
            .expect("read-only store query before parent write failed");
        store
            .create_thread(
                "parent-after-child",
                "Parent After Child",
                postbox_store::Store::target_any(),
                [],
                3,
            )
            .expect("parent write after child process close must not fail with SQLITE_IOERR");
        let ro_threads = read_store
            .list_threads(None)
            .expect("read-only store query after parent write must not fail with SQLITE_IOERR");
        assert_eq!(ro_threads.len(), 3, "expected all 3 threads from read-only store");
        assert!(
            wal_path.exists() && shm_path.exists(),
            "child process close must not unlink -wal/-shm while parent holds WAL locks"
        );

        // Verify a fresh external process also sees the parent's post-child write.
        let verify_out = std::process::Command::new(std::env::current_exe().unwrap())
            .env(CHILD_DB_ENV, &db_path)
            .env(CHILD_MODE_ENV, "verify")
            .args([
                "--exact",
                "client::tests::post_open_sqlite_permissions_preserve_wal_fcntl_locks_across_child_process",
                "--nocapture",
            ])
            .output()
            .expect("spawn verify child sqlite process");
        assert!(
            verify_out.status.success(),
            "verify child sqlite process failed: stdout={}, stderr={}",
            String::from_utf8_lossy(&verify_out.stdout),
            String::from_utf8_lossy(&verify_out.stderr)
        );
    }

    #[tokio::test]
    async fn pooled_reqwest_reuses_keepalive_and_maps_tls_mismatch_to_permanent() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // 1. Keep-alive connection pooling: 3 sequential requests reuse 1 TCP socket.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let accepts = Arc::new(AtomicUsize::new(0));
        let accepts_bg = Arc::clone(&accepts);
        let server = tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                accepts_bg.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    loop {
                        match sock.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(_) => {
                                let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: keep-alive\r\n\r\n{\"ok\":true}";
                                if sock.write_all(resp.as_bytes()).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
            }
        });

        for _ in 0..3 {
            let resp = http_or_https_request_typed(
                "GET",
                &format!("http://{addr}/healthz"),
                None,
                &[],
                None,
                Duration::from_secs(2),
            )
            .await
            .unwrap();
            assert_eq!(resp.status, 200);
            assert_eq!(resp.body, "{\"ok\":true}");
        }
        assert_eq!(
            accepts.load(Ordering::SeqCst),
            1,
            "shared reqwest::Client must reuse keep-alive connection across requests"
        );
        server.abort();

        // 2. Plaintext TCP response on https:// must map to PermanentTransport (never infinite watch retry).
        let tls_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let tls_addr = tls_listener.local_addr().unwrap();
        let plain_srv = tokio::spawn(async move {
            if let Ok((mut sock, _)) = tls_listener.accept().await {
                let mut buf = [0u8; 512];
                let _ = sock.read(&mut buf).await;
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                    .await;
            }
        });
        let tls_err = http_or_https_request_typed(
            "GET",
            &format!("https://{tls_addr}/api/wait"),
            None,
            &[],
            None,
            Duration::from_secs(2),
        )
        .await
        .unwrap_err();
        plain_srv.await.unwrap();
        assert!(
            matches!(tls_err, RequestError::PermanentTransport(_)),
            "plaintext-vs-HTTPS mismatch must classify as PermanentTransport, got: {tls_err:?}"
        );

        // 3. Oversized response body exceeding MAX_HTTP_RESPONSE_BYTES must fail cleanly.
        let big_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let big_addr = big_listener.local_addr().unwrap();
        let big_srv = tokio::spawn(async move {
            if let Ok((mut sock, _)) = big_listener.accept().await {
                let mut buf = [0u8; 512];
                let _ = sock.read(&mut buf).await;
                let over = MAX_HTTP_RESPONSE_BYTES + 1;
                let hdr = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {over}\r\nConnection: close\r\n\r\n"
                );
                let _ = sock.write_all(hdr.as_bytes()).await;
            }
        });
        let cap_err = http_or_https_request_typed(
            "GET",
            &format!("http://{big_addr}/big"),
            None,
            &[],
            None,
            Duration::from_secs(2),
        )
        .await
        .unwrap_err();
        big_srv.await.unwrap();
        assert!(
            matches!(cap_err, RequestError::PermanentTransport(_))
                && cap_err.to_string().contains("byte limit"),
            "oversized response must hit byte cap, got: {cap_err:?}"
        );
    }

    #[test]
    fn resolves_cli_display_name_with_priority_and_plugin_dir_exclusion() {
        let home = Path::new("/home/tester");
        let work = Path::new("/home/tester/dev/crucible");
        let plugin = Path::new("/home/tester/.gemini/config/plugins/postbox");

        // Explicit flag wins over env and cwd.
        assert_eq!(
            resolve_cli_display_name_from(
                Some("Crucible / Soak"),
                |k| (k == "POSTBOX_NAME").then(|| "env-name".into()),
                Some(work),
                Some(home),
            ),
            Some("crucible-soak".into())
        );

        // Env wins over cwd.
        assert_eq!(
            resolve_cli_display_name_from(
                None,
                |k| (k == "HERDR_TAB_NAME").then(|| "kiln-loop".into()),
                Some(work),
                Some(home),
            ),
            Some("kiln-loop".into())
        );

        // Falls back to workspace directory basename.
        assert_eq!(
            resolve_cli_display_name_from(None, |_| None, Some(work), Some(home)),
            Some("crucible".into())
        );

        // Ignores $HOME and plugin install directories.
        assert_eq!(
            resolve_cli_display_name_from(None, |_| None, Some(home), Some(home)),
            None
        );
        assert_eq!(
            resolve_cli_display_name_from(None, |_| None, Some(plugin), Some(home)),
            None
        );
    }

    #[tokio::test]
    async fn typed_request_classifies_invalid_urls_as_invalid_request() {
        for bad_url in [
            "ftp://example.com/api/wait",
            "http://127.0.0.1:99999/api/wait",
            "https://",
            "https://example.com/has space",
            "https://[::1/api/wait",
            "https://[::1]:0/api/wait",
            "https://example.com:0/api/wait",
            "https://example.com:99999/api/wait",
        ] {
            let err = http_or_https_request_typed(
                "GET",
                bad_url,
                None,
                &[],
                None,
                Duration::from_millis(200),
            )
            .await
            .unwrap_err();
            assert!(
                matches!(err, RequestError::InvalidRequest(_)),
                "expected InvalidRequest for `{bad_url}`, got: {err:?}"
            );
        }

        // Connection drop on local loopback TCP listener must classify as TransientTransport.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let dropper = tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            drop(sock);
        });
        let err = http_or_https_request_typed(
            "GET",
            &format!("http://{addr}/api/wait"),
            None,
            &[],
            None,
            Duration::from_secs(1),
        )
        .await
        .unwrap_err();
        dropper.await.unwrap();
        assert!(
            matches!(err, RequestError::TransientTransport(_)),
            "expected TransientTransport for TCP drop, got: {err:?}"
        );
    }

    #[tokio::test]
    async fn w8_cli_client_sends_accept_encoding_gzip_and_decodes_safely() {
        use flate2::write::GzEncoder;
        use flate2::Compression;
        use std::io::Write;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let big_json = serde_json::json!(
            (0..150)
                .map(|i| serde_json::json!({
                    "id": format!("thr-{i:04}"),
                    "title": format!("Thread {i}: review deployment notes and verification metrics"),
                    "phase": "Working"
                }))
                .collect::<Vec<_>>()
        )
        .to_string();
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(big_json.as_bytes()).unwrap();
        let gz_bytes = enc.finish().unwrap();
        assert!(gz_bytes.len() * 10 < big_json.len());

        // 1. Valid gzip response + verify Accept-Encoding: gzip header.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let gz_clone = gz_bytes.clone();
        let srv = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap();
            let req_text = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            assert!(
                req_text.contains("accept-encoding: gzip"),
                "CLI client must send Accept-Encoding: gzip, got:\n{req_text}"
            );
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                gz_clone.len()
            );
            sock.write_all(hdr.as_bytes()).await.unwrap();
            sock.write_all(&gz_clone).await.unwrap();
        });
        let resp = http_or_https_request_typed(
            "GET",
            &format!("http://{addr}/api/threads"),
            None,
            &[],
            None,
            Duration::from_secs(2),
        )
        .await
        .unwrap();
        srv.await.unwrap();
        assert_eq!(resp.status, 200);
        assert_eq!(resp.body, big_json);

        // 2. Gzip bomb (small compressed payload expanding past MAX_HTTP_RESPONSE_BYTES) must fail.
        let mut bomb_enc = GzEncoder::new(Vec::new(), Compression::best());
        bomb_enc
            .write_all(&vec![b'A'; (MAX_HTTP_RESPONSE_BYTES as usize) + 4096])
            .unwrap();
        let bomb_bytes = bomb_enc.finish().unwrap();
        assert!((bomb_bytes.len() as u64) < 64 * 1024);

        let bomb_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bomb_addr = bomb_listener.local_addr().unwrap();
        let bomb_srv = tokio::spawn(async move {
            let (mut sock, _) = bomb_listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf).await;
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                bomb_bytes.len()
            );
            let _ = sock.write_all(hdr.as_bytes()).await;
            let _ = sock.write_all(&bomb_bytes).await;
        });
        let bomb_err = http_or_https_request_typed(
            "GET",
            &format!("http://{bomb_addr}/bomb"),
            None,
            &[],
            None,
            Duration::from_secs(2),
        )
        .await
        .unwrap_err();
        bomb_srv.await.unwrap();
        assert!(
            matches!(bomb_err, RequestError::PermanentTransport(_))
                && bomb_err.to_string().contains("byte limit"),
            "gzip bomb must fail with byte limit error, got: {bomb_err:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn pb5_load_credentials_file_rejects_symlinks_and_loose_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().unwrap();
        let payload = serde_json::json!({
            "server": "https://hub.example.test",
            "token": "pbx_cli_unit_secret",
            "scope": "agent"
        })
        .to_string();

        // 1. 0644 file must be rejected with chmod 600 guidance and zero token leak.
        let path_644 = root.path().join("creds-644.json");
        std::fs::write(&path_644, &payload).unwrap();
        std::fs::set_permissions(&path_644, std::fs::Permissions::from_mode(0o644)).unwrap();
        let err_644 = load_credentials_file_checked(&path_644).unwrap_err();
        assert!(err_644.contains("chmod 600"), "expected chmod 600 guidance, got: {err_644}");
        assert!(!err_644.contains("pbx_cli_unit_secret"), "error must never leak token");
        assert!(
            load_credentials_file(&path_644).is_err(),
            "0644 credentials file must fail closed"
        );

        // 2. 0666 file must be rejected with chmod 600 guidance.
        let path_666 = root.path().join("creds-666.json");
        std::fs::write(&path_666, &payload).unwrap();
        std::fs::set_permissions(&path_666, std::fs::Permissions::from_mode(0o666)).unwrap();
        let err_666 = load_credentials_file_checked(&path_666).unwrap_err();
        assert!(err_666.contains("chmod 600"), "expected chmod 600 guidance, got: {err_666}");
        assert!(
            load_credentials_file(&path_666).is_err(),
            "0666 credentials file must fail closed"
        );

        // 3. Valid 0600 regular file must load cleanly.
        let path_600 = root.path().join("creds-600.json");
        std::fs::write(&path_600, &payload).unwrap();
        std::fs::set_permissions(&path_600, std::fs::Permissions::from_mode(0o600)).unwrap();
        let loaded = load_credentials_file(&path_600)
            .unwrap()
            .expect("0600 regular file must load");
        assert_eq!(loaded.server, "https://hub.example.test");
        assert_eq!(loaded.token, "pbx_cli_unit_secret");

        // 4. Symlink to a valid 0600 file must be rejected.
        let sym_path = root.path().join("creds-sym.json");
        std::os::unix::fs::symlink(&path_600, &sym_path).unwrap();
        let err_sym = load_credentials_file_checked(&sym_path).unwrap_err();
        assert!(err_sym.contains("symlink"), "expected symlink refusal, got: {err_sym}");
        assert!(
            load_credentials_file(&sym_path).is_err(),
            "symlinked credentials file must fail closed"
        );

        // 5. Dangling symlink must be rejected.
        let dangling_path = root.path().join("creds-dangling.json");
        std::os::unix::fs::symlink(root.path().join("missing.json"), &dangling_path).unwrap();
        let err_dangling = load_credentials_file_checked(&dangling_path).unwrap_err();
        assert!(err_dangling.contains("symlink"), "expected symlink refusal, got: {err_dangling}");

        // 6. Directory at credentials path must be rejected.
        let dir_path = root.path().join("creds-dir");
        std::fs::create_dir(&dir_path).unwrap();
        let err_dir = load_credentials_file_checked(&dir_path).unwrap_err();
        assert!(err_dir.contains("non-regular"), "expected non-regular refusal, got: {err_dir}");
        assert!(
            load_credentials_file(&dir_path).is_err(),
            "directory at credentials path must fail closed"
        );

        // 7. save_credentials cleans up temp file when rename fails (target is a directory).
        let fail_dir = root.path().join("save-fail");
        ensure_private_dir(&fail_dir).unwrap();
        std::fs::create_dir(fail_dir.join("credentials.json")).unwrap();
        assert!(save_credentials(&fail_dir, "http://127.0.0.1:7740", "pbx_tmp_secret", "agent").is_err());
        let leftovers: Vec<_> = std::fs::read_dir(&fail_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp credentials files must be removed on rename error: {leftovers:?}");

        // 8. Oversized 0600 credentials file (> 64 KiB) must be rejected.
        let oversized_path = root.path().join("creds-oversized.json");
        let oversized_payload = serde_json::json!({
            "server": "https://hub.example.test",
            "token": "pbx_cli_unit_secret",
            "pad": "x".repeat(70_000),
        })
        .to_string();
        std::fs::write(&oversized_path, oversized_payload).unwrap();
        std::fs::set_permissions(&oversized_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let err_oversized = load_credentials_file_checked(&oversized_path).unwrap_err();
        assert!(
            err_oversized.contains("oversized"),
            "expected oversized credentials refusal, got: {err_oversized}"
        );

        // 9. ensure_private_dir and save_credentials reject trailing-slash symlink dirs and shared /tmp.
        let real_target = root.path().join("real-trailing-dir");
        std::fs::create_dir_all(&real_target).unwrap();
        std::fs::set_permissions(&real_target, std::fs::Permissions::from_mode(0o755)).unwrap();
        let sym_dir = root.path().join("sym-trailing-dir");
        std::os::unix::fs::symlink(&real_target, &sym_dir).unwrap();
        let sym_with_slash = PathBuf::from(format!("{}/", sym_dir.display()));

        let err_trailing = ensure_private_dir(&sym_with_slash).unwrap_err();
        assert_eq!(
            err_trailing.kind(),
            std::io::ErrorKind::InvalidInput,
            "trailing-slash symlink dir must fail with InvalidInput, got: {err_trailing}"
        );
        assert_eq!(
            std::fs::metadata(&real_target).unwrap().permissions().mode() & 0o777,
            0o755,
            "trailing-slash symlink target permissions must remain untouched"
        );
        let err_save_trailing =
            save_credentials(&sym_with_slash, "http://127.0.0.1:7740", "tok-trailing", "agent")
                .unwrap_err();
        assert_eq!(err_save_trailing.kind(), std::io::ErrorKind::InvalidInput);
        assert_eq!(
            std::fs::metadata(&real_target).unwrap().permissions().mode() & 0o777,
            0o755
        );

        let err_tmp = ensure_private_dir(Path::new("/tmp")).unwrap_err();
        assert_eq!(
            err_tmp.kind(),
            std::io::ErrorKind::PermissionDenied,
            "shared sticky /tmp must be refused with PermissionDenied, got: {err_tmp}"
        );
    }
}
