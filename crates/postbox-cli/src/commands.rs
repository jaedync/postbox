//! CLI power commands: `postbox publish`, `postbox trash`, and `postbox backup`.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use clap::{Subcommand, ValueEnum};
use postbox_core::Config;
use postbox_store::Store;

use crate::client::{api_json, parse_duration_secs, url_encode};

/// Closed artifact kind enum accepted by `postbox publish --kind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum PublishKind {
    Markdown,
    Form,
    Diff,
    Gallery,
    Dashboard,
    Html,
}

impl PublishKind {
    pub fn as_str(self) -> &'static str {
        match self {
            PublishKind::Markdown => "markdown",
            PublishKind::Form => "form",
            PublishKind::Diff => "diff",
            PublishKind::Gallery => "gallery",
            PublishKind::Dashboard => "dashboard",
            PublishKind::Html => "html",
        }
    }

    fn is_structured_json(self) -> bool {
        matches!(
            self,
            PublishKind::Form | PublishKind::Gallery | PublishKind::Dashboard
        )
    }
}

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

pub struct PublishArgs {
    pub path: Option<PathBuf>,
    pub file: Option<PathBuf>,
    pub kind: Option<PublishKind>,
    pub title: Option<String>,
    pub thread: Option<String>,
    pub private: bool,
    pub expires: String,
    pub json: bool,
}

fn read_publish_source(
    path: Option<PathBuf>,
    file: Option<PathBuf>,
) -> Result<(String, String, Option<String>), Box<dyn std::error::Error>> {
    if path.is_some() && file.is_some() {
        return Err("specify either positional <path> or --file, not both".into());
    }
    let chosen = file.or(path);
    match chosen {
        Some(p) if p.as_os_str() != "-" => {
            let content = std::fs::read_to_string(&p)?;
            let default_title = p
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("artifact")
                .to_string();
            let ext = p
                .extension()
                .and_then(|s| s.to_str())
                .map(|s| s.to_ascii_lowercase());
            Ok((content, default_title, ext))
        }
        _ => {
            let mut buf = String::new();
            std::io::stdin().read_to_string(&mut buf)?;
            Ok((buf, "stdin-artifact".to_string(), None))
        }
    }
}

fn infer_publish_kind(ext: Option<&str>, content: &str) -> PublishKind {
    match ext {
        Some("html" | "htm") => PublishKind::Html,
        Some("diff" | "patch") => PublishKind::Diff,
        Some("json") => {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(content)
                && let Some(k) = parsed.get("kind").and_then(|v| v.as_str())
            {
                return match k {
                    "gallery" => PublishKind::Gallery,
                    "dashboard" => PublishKind::Dashboard,
                    _ => PublishKind::Form,
                };
            }
            PublishKind::Form
        }
        _ => PublishKind::Markdown,
    }
}

pub async fn run_publish(
    server: &str,
    bearer: Option<&str>,
    args: PublishArgs,
) -> Result<(), Box<dyn std::error::Error>> {
    let expires_secs = parse_duration_secs(&args.expires)?;
    let (content, default_title, ext) = read_publish_source(args.path, args.file)?;
    let kind = args
        .kind
        .unwrap_or_else(|| infer_publish_kind(ext.as_deref(), &content));
    let title = args
        .title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or(default_title);

    let mut payload = serde_json::json!({
        "title": title,
        "kind": kind.as_str(),
        "private": args.private,
        "expires_secs": expires_secs,
    });
    if let Some(tid) = args.thread.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        payload["thread_id"] = serde_json::Value::String(tid);
    }

    if kind.is_structured_json() {
        let parsed: serde_json::Value = serde_json::from_str(&content)
            .map_err(|e| format!("kind `{}` requires valid JSON input: {e}", kind.as_str()))?;
        let inner_payload = if parsed.get("kind").is_some() && parsed.get("payload").is_some() {
            parsed["payload"].clone()
        } else {
            parsed
        };
        payload["payload"] = inner_payload;
    } else {
        payload["body"] = serde_json::Value::String(content);
    }

    let out = api_json("POST", server, "/api/artifacts", bearer, Some(payload)).await?;
    if args.json {
        println!("{}", serde_json::to_string_pretty(&out)?);
    } else {
        let id = out["artifact"]["id"].as_str().unwrap_or("?");
        let rev = out["artifact"]["current_rev"].as_u64().unwrap_or(1);
        let art_title = out["artifact"]["title"].as_str().unwrap_or("");
        println!(
            "Published {} artifact {} (rev {}): {}",
            kind.as_str(),
            id,
            rev,
            art_title
        );
    }
    Ok(())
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

struct StagingDirGuard(PathBuf);

impl Drop for StagingDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Perform an atomic, WAL-safe SQLite backup via `VACUUM INTO` inside a private `0700` staging dir,
/// apply `0600` permissions, fsync, and atomically rename to `dest_path`.
pub fn run_backup(data_dir: &Path, dest_path: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let src_path = data_dir.join("postbox.db");
    if !src_path.is_file() {
        return Err(format!("source database not found at {}", src_path.display()).into());
    }
    if dest_path.is_dir() {
        return Err(format!(
            "backup destination {} is a directory; provide a file path",
            dest_path.display()
        )
        .into());
    }
    if dest_path.exists()
        && let (Ok(src_canon), Ok(dst_canon)) = (src_path.canonicalize(), dest_path.canonicalize())
        && src_canon == dst_canon
    {
        return Err("backup destination must not be the live source database".into());
    }

    let dest_parent = dest_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(dest_parent)?;

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let staging_dir = dest_parent.join(format!(".postbox-backup-{}-{nanos}", std::process::id()));
    let mut dir_builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dir_builder.mode(0o700);
    }
    dir_builder.create(&staging_dir)?;
    let _guard = StagingDirGuard(staging_dir.clone());

    let staged_file = staging_dir.join("backup.db");
    let store = Store::open(&src_path, Config::default())?;
    store.backup_to(&staged_file)?;
    drop(store);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&staged_file, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::File::open(&staged_file)?.sync_all()?;
    std::fs::rename(&staged_file, dest_path)?;

    let bytes = std::fs::metadata(dest_path)?.len();
    println!(
        "{}",
        serde_json::to_string_pretty(&serde_json::json!({
            "ok": true,
            "source": src_path.display().to_string(),
            "destination": dest_path.display().to_string(),
            "bytes": bytes,
        }))?
    );
    Ok(())
}
