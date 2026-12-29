//! CLI power commands: `postbox trash` and `postbox backup`.

use std::ffi::OsStr;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use clap::{Subcommand, ValueEnum};
use postbox_store::Store;

use crate::client::{api_json, url_encode};

/// Closed trash item kind enum accepted by `postbox trash restore|purge --kind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum TrashKind {
    Thread,
    Artifact,
}

#[derive(Subcommand)]
pub enum TrashCmd {
    /// List all trashed threads and artifacts.
    List,
    /// Restore a trashed thread or artifact by ID.
    Restore {
        /// Thread or artifact ID to restore.
        id: String,
        /// Explicit item kind (auto-detected from /api/trash when omitted).
        #[arg(long, value_enum)]
        kind: Option<TrashKind>,
    },
    /// Permanently purge a trashed thread or artifact by ID.
    Purge {
        /// Thread or artifact ID to permanently purge.
        id: String,
        /// Explicit item kind (auto-detected from /api/trash when omitted).
        #[arg(long, value_enum)]
        kind: Option<TrashKind>,
        /// Force immediate purge of an active thread (`?now=1`).
        #[arg(long)]
        now: bool,
    },
}

async fn resolve_trash_kind(
    server: &str,
    bearer: Option<&str>,
    id: &str,
    explicit: Option<TrashKind>,
) -> Result<TrashKind, Box<dyn std::error::Error>> {
    if let Some(k) = explicit {
        return Ok(k);
    }
    let listing = api_json("GET", server, "/api/trash", bearer, None).await?;
    let in_threads = listing["threads"]
        .as_array()
        .is_some_and(|arr| arr.iter().any(|t| t["id"].as_str() == Some(id)));
    if in_threads {
        return Ok(TrashKind::Thread);
    }
    let in_artifacts = listing["artifacts"]
        .as_array()
        .is_some_and(|arr| arr.iter().any(|a| a["id"].as_str() == Some(id)));
    if in_artifacts {
        return Ok(TrashKind::Artifact);
    }
    Err(format!("item `{id}` not found in trash; pass --kind thread|artifact").into())
}

pub async fn run_trash_cmd(
    action: TrashCmd,
    server: &str,
    bearer: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        TrashCmd::List => {
            let out = api_json("GET", server, "/api/trash", bearer, None).await?;
            println!("{}", serde_json::to_string_pretty(&out)?);
        }
        TrashCmd::Restore { id, kind } => {
            let resolved = resolve_trash_kind(server, bearer, &id, kind).await?;
            let path = match resolved {
                TrashKind::Thread => format!("/api/threads/{}/restore", url_encode(&id)),
                TrashKind::Artifact => format!("/api/artifacts/{}/restore", url_encode(&id)),
            };
            let out = api_json("POST", server, &path, bearer, None).await?;
            println!("{}", serde_json::to_string_pretty(&out)?);
        }
        TrashCmd::Purge { id, kind, now } => {
            let resolved = resolve_trash_kind(server, bearer, &id, kind).await?;
            let path = match resolved {
                TrashKind::Thread => {
                    if now {
                        format!("/api/threads/{}?now=1", url_encode(&id))
                    } else {
                        format!("/api/threads/{}", url_encode(&id))
                    }
                }
                TrashKind::Artifact => {
                    if now {
                        format!("/api/artifacts/{}?now=1", url_encode(&id))
                    } else {
                        format!("/api/artifacts/{}", url_encode(&id))
                    }
                }
            };
            let out = api_json("DELETE", server, &path, bearer, None).await?;
            println!("{}", serde_json::to_string_pretty(&out)?);
        }
    }
    Ok(())
}

type BackupResult<T> = Result<T, Box<dyn std::error::Error>>;
const STAGED_DB: &str = "backup.db";

fn check_source(src: &Path) -> BackupResult<()> {
    match fs::symlink_metadata(src) {
        Ok(meta) if meta.is_file() => Ok(()),
        Ok(_) => Err(format!(
            "source database {} must be a regular file, not a directory, symbolic link or special file",
            src.display()
        ).into()),
        Err(e) if e.kind() == ErrorKind::NotFound => {
            Err(format!("source database not found at {}", src.display()).into())
        }
        Err(e) => Err(e.into()),
    }
}

fn check_destination(dest: &Path) -> BackupResult<&OsStr> {
    let raw = dest.as_os_str().as_encoded_bytes();
    let name = dest.file_name()
        .filter(|_| !raw.ends_with(b"/") && !raw.ends_with(b"/."))
        .ok_or("provide a file path for the backup destination")?;
    match fs::symlink_metadata(dest) {
        Ok(meta) if meta.is_file() => Ok(name),
        Ok(meta) if meta.is_dir() => Err(format!(
            "backup destination {} is a directory; provide a file path", dest.display()
        ).into()),
        Ok(_) => Err(format!(
            "backup destination {} must be a regular file, not a symbolic link or special file",
            dest.display()
        ).into()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(name),
        Err(e) => Err(e.into()),
    }
}

fn reserved_backup_path(root: &Path, target: &Path) -> bool {
    const RESERVED: [&str; 6] = [
        "serve.lock", "local.sock", "postbox.db", "postbox.db-wal", "postbox.db-shm", "postbox.db-journal",
    ];
    let Ok(relative) = target.strip_prefix(root) else {
        return false;
    };
    // A case-insensitive volume can resolve a different spelling to the same live file.
    // Check the first component so a missing sidecar cannot become a directory either.
    relative.iter().next().is_some_and(|first| {
        RESERVED.iter().any(|name| first.eq_ignore_ascii_case(OsStr::new(name)))
    })
}

fn backup_parent(src: &Path, data_dir: &Path, dest: &Path, name: &OsStr) -> BackupResult<PathBuf> {
    let data = data_dir.canonicalize()?;
    let source = src.canonicalize()?;
    let source_parent = source.parent().ok_or("missing source database directory")?;
    let check = |parent: &Path| -> BackupResult<()> {
        let target = parent.join(name);
        if reserved_backup_path(&data, &target)
            || (source_parent != data && reserved_backup_path(source_parent, &target))
        {
            return Err("Postbox reserves this path for the database, its sidecars, the server lock or the local socket".into());
        }
        Ok(())
    };
    // Resolve existing symlinks before creating folders. Even a missing WAL name is reserved.
    let mut dir = dest.parent().unwrap_or(Path::new(""));
    let mut missing = Vec::new();
    while !dir.as_os_str().is_empty() && !dir.try_exists()? {
        missing.push(dir.file_name().ok_or("invalid backup directory")?);
        dir = dir.parent().ok_or("missing backup directory")?;
    }
    let existing = if dir.as_os_str().is_empty() { Path::new(".") } else { dir };
    let mut parent = existing.canonicalize()?;
    if !missing.is_empty() {
        parent.extend(missing.into_iter().rev());
        check(&parent)?;
        fs::create_dir_all(&parent)?;
        parent = parent.canonicalize()?;
    }
    check(&parent)?;
    Ok(parent)
}

fn staging_dir(parent: &Path) -> std::io::Result<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(".postbox-backup-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    builder.tempdir_in(parent)
}

#[cfg(unix)]
fn install_backup(src: &Path, parent: &Path, name: &OsStr) -> BackupResult<u64> {
    use rustix::fs::{self as unix, AtFlags, FileType, Mode, OFlags};
    use rustix::io::Errno;

    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let parent_fd = unix::open(parent, flags | OFlags::DIRECTORY, Mode::empty())?;
    let check = || -> BackupResult<()> {
        match unix::statat(&parent_fd, name, AtFlags::SYMLINK_NOFOLLOW) {
            Err(Errno::NOENT) => Ok(()),
            Ok(st) if FileType::from_raw_mode(st.st_mode) == FileType::RegularFile => Ok(()),
            Ok(_) => Err("backup destination must be a regular file".into()),
            Err(e) => Err(e.into()),
        }
    };
    check()?;
    let staging = staging_dir(parent)?;
    let staging_name = staging.path().file_name().ok_or("missing staging directory name")?;
    let staging_fd = unix::openat(&parent_fd, staging_name, flags | OFlags::DIRECTORY, Mode::empty())?;
    Store::backup_file(src, &staging.path().join(STAGED_DB))?;
    let staged = unix::openat(&staging_fd, STAGED_DB, flags | OFlags::NONBLOCK, Mode::empty())?;
    let st = unix::fstat(&staged)?;
    if FileType::from_raw_mode(st.st_mode) != FileType::RegularFile {
        return Err("staged backup must be a regular file".into());
    }
    unix::fchmod(&staged, Mode::RUSR | Mode::WUSR)?;
    unix::fsync(&staged)?;
    let bytes = u64::try_from(st.st_size)?;
    drop(staged);
    check()?;
    unix::renameat(&staging_fd, STAGED_DB, &parent_fd, name)?;
    unix::fsync(&parent_fd)?;
    staging.close()?;
    Ok(bytes)
}

#[cfg(not(unix))]
fn install_backup(src: &Path, parent: &Path, name: &OsStr) -> BackupResult<u64> {
    let staging = staging_dir(parent)?;
    let staged = staging.path().join(STAGED_DB);
    Store::backup_file(src, &staged)?;
    let file = fs::File::open(&staged)?;
    file.sync_all()?;
    let bytes = file.metadata()?.len();
    drop(file);
    let target = parent.join(name);
    check_destination(&target)?;
    fs::rename(staged, target)?;
    fs::File::open(parent)?.sync_all()?;
    staging.close()?;
    Ok(bytes)
}

/// Install a complete WAL snapshot only after syncing its contents and permissions.
pub fn run_backup(data_dir: &Path, dest_path: &Path) -> BackupResult<()> {
    let src_path = data_dir.join("postbox.db");
    check_source(&src_path)?;
    let name = check_destination(dest_path)?;
    let parent = backup_parent(&src_path, data_dir, dest_path, name)?;
    let bytes = install_backup(&src_path, &parent, name)?;
    println!(
        "{}",
        serde_json::to_string_pretty(&serde_json::json!({
            "ok": true,
            "source": src_path.display().to_string(),
            "destination": dest_path.display().to_string(),
            "bytes": bytes,
        }))?
    );
    let blobs = data_dir.join("blobs");
    if blobs.is_dir() {
        eprintln!(
            "This copy has the database only. Copy the artifact files too: {}",
            blobs.display()
        );
    }
    Ok(())
}
