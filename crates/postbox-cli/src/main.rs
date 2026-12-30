//! Single-binary Postbox CLI and daemon (`postbox`).

mod channels;
mod client;
mod commands;
mod doctor;
mod password;
mod publish;
mod watch;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use clap::{Parser, Subcommand, ValueEnum};
use postbox_core::rpc::RpcRequest;
use postbox_core::{Config, Target};
use postbox_server::events::ResponseEventKind;
use postbox_server::federation::TokenScope;
use postbox_server::lan_access::LanPolicy;
use postbox_server::{now_secs, router, unix_rpc_call, AppState, ServerMode};
use postbox_store::Store;

use crate::channels::{ChannelsCmd, run_channels_cmd};
use crate::client::{
    api_json, api_json_response, enforce_private_open_sqlite_permissions,
    enforce_private_sqlite_permissions, ensure_private_dir, parse_api_json_response,
    parse_duration_secs, precreate_private_file, resolve_server_and_token, save_credentials,
    url_encode,
};
use crate::commands::{TrashCmd, run_backup, run_trash_cmd};
use crate::password::{PasswordCmd, run_password_cmd};
use crate::publish::{PublishArgs, PublishKind, PublishOutput, run_check, run_publish};

#[derive(Parser)]
#[command(name = "postbox", version, about = "State-machine-first human and agent inbox")]
struct Cli {
    /// Directory for local SQLite database, credentials, and Unix socket.
    #[arg(long, global = true)]
    data_dir: Option<PathBuf>,

    /// Remote or local Postbox HTTP server URL (defaults to POSTBOX_SERVER or http://127.0.0.1:7740).
    #[arg(long, global = true)]
    server: Option<String>,

    /// Bearer token for authenticated HTTP commands (defaults to POSTBOX_TOKEN or credentials.json).
    #[arg(long, global = true)]
    token: Option<String>,

    #[command(subcommand)]
    cmd: Cmd,
}

/// Closed operating mode enum for `postbox serve`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
enum ServeMode {
    /// Single-machine loopback server with local Unix domain socket (`local.sock`).
    Local,
    /// Central hub server over HTTP/HTTPS (skips Unix socket unless `--unix-socket` is passed).
    Hub,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run the Postbox daemon (local single-machine or central hub mode).
    Serve {
        /// Server operating mode: `local` (default) or `hub`.
        #[arg(long, value_enum)]
        mode: Option<ServeMode>,
        /// Shorthand for `--mode local` binding only to 127.0.0.1.
        #[arg(long)]
        local: bool,
        /// TCP listen address.
        #[arg(long, default_value = "127.0.0.1:7740")]
        addr: String,
        /// Optional Unix domain socket path (enabled by default in `--mode local`; disabled in `--mode hub` unless set).
        #[arg(long)]
        unix_socket: Option<PathBuf>,
        /// Let LAN browsers open a hub without a password until you set one. Local mode enables this by default.
        #[arg(long)]
        passwordless_lan: bool,
        /// Trust only these proxy peers for LAN access. Separate IP addresses or networks with commas.
        #[arg(long, env = "POSTBOX_PASSWORDLESS_LAN_TRUST_PROXY_CIDRS", value_name = "CIDR,...", hide_env_values = true)]
        passwordless_lan_trust_proxy_cidrs: Option<String>,
        /// Allow these additional lowercase hostnames for LAN access. Omit ports and separate names with commas.
        #[arg(long, env = "POSTBOX_PASSWORDLESS_LAN_HOSTS", value_name = "HOST,...", hide_env_values = true)]
        passwordless_lan_hosts: Option<String>,
    },
    /// Send a fast local RPC message over the Unix socket.
    Send {
        #[arg(long)]
        from: String,
        #[arg(long)]
        to: String,
        #[arg(long)]
        text: String,
        #[arg(long)]
        thread: Option<String>,
    },
    /// Send a blocking ask over the local Unix socket and wait for a reply.
    Ask {
        #[arg(long)]
        from: String,
        #[arg(long)]
        to: String,
        #[arg(long)]
        text: String,
        #[arg(long, default_value_t = 30000)]
        timeout_ms: u64,
    },
    /// List registered peers on the local daemon.
    Peers,
    /// Manage peer address ownership (human-only): release or transfer a peer address.
    Peer {
        #[command(subcommand)]
        action: PeerCmd,
    },
    /// Ping the local daemon over the Unix socket.
    Ping,
    /// Authenticate this CLI with device-code login and save a scoped token.
    Login {
        /// Server base URL (overrides global --server).
        #[arg(long)]
        server: Option<String>,
        /// Requested token scope: human, agent, read, or keep.
        #[arg(long, default_value = "agent")]
        scope: TokenScope,
        /// Human-readable label for the issued token.
        #[arg(long, default_value = "postbox-cli")]
        label: String,
        /// Optional principal identifier.
        #[arg(long)]
        principal: Option<String>,
        /// Maximum seconds to wait for approval before timing out.
        #[arg(long, default_value_t = 120)]
        timeout_secs: u64,
        /// Start login and print codes without polling.
        #[arg(long)]
        no_poll: bool,
    },
    /// Approve a pending device-code login request (requires human token).
    Approve {
        /// Short human-typeable code shown by `postbox login` (e.g. ABCD-1234).
        user_code: String,
        /// Optional scope override (human, agent, read, keep). Required to grant `human`.
        #[arg(long)]
        scope: Option<TokenScope>,
        /// Optional principal identifier assigned to the issued token.
        #[arg(long)]
        principal: Option<String>,
        /// Skip interactive confirmation prompt after inspecting the pending request.
        #[arg(long)]
        yes: bool,
    },
    /// Manage scoped bearer tokens (human-only).
    Token {
        #[command(subcommand)]
        action: TokenCmd,
    },
    /// Manage the admin password over HTTP (human-only) or directly in local SQLite.
    Password {
        #[command(subcommand)]
        action: PasswordCmd,
    },
    /// Give the threads of an existing hub their channels.
    Channels {
        #[command(subcommand)]
        action: ChannelsCmd,
    },
    /// List threads as JSON or run a thread command.
    ///
    /// `postbox threads` and `postbox thread list` show all threads outside Trash.
    /// Use `postbox threads --phase waiting_agent` to find work.
    #[command(visible_alias = "threads")]
    Thread {
        #[command(flatten)]
        list: ThreadListArgs,
        #[command(subcommand)]
        action: Option<ThreadCmd>,
    },
    /// Search threads and messages using SQLite FTS5.
    Search {
        /// Full-text search query.
        query: String,
        /// Maximum hits to return (1..=100).
        #[arg(long, default_value_t = 20)]
        limit: usize,
    },
    /// Create a thread with an interactive form and request human input.
    AskHuman {
        /// Thread title shown in the human inbox.
        title: String,
        /// Path to a JSON form definition file.
        #[arg(long)]
        form: PathBuf,
        /// Optional thread slug (derived from title when omitted).
        #[arg(long)]
        slug: Option<String>,
        /// Optional summary body attached before asking the human.
        #[arg(long)]
        body: Option<String>,
    },
    /// Publish any file, folder or list of files, and print the link.
    ///
    /// HTML runs with its scripts. Images, video, audio, 3D models and PDF files keep
    /// their original quality. An HTML or Markdown file also takes the local files that it
    /// refers to. Use --json --summary for a short receipt.
    Publish {
        /// Files or folders to publish (omit or pass '-' to read from stdin).
        paths: Vec<PathBuf>,
        /// Path to one file to publish (same as the positional path).
        #[arg(long)]
        file: Option<PathBuf>,
        /// Artifact kind (inferred from the file; stdin defaults to markdown).
        #[arg(long, value_enum)]
        kind: Option<PublishKind>,
        /// Artifact title (default: page title, first Markdown heading, or file name).
        #[arg(long)]
        title: Option<String>,
        /// File that opens first (default: index.html, the only page or file, or README.md).
        #[arg(long)]
        entry: Option<String>,
        /// Publish a new revision of this artifact ID or link. The link stays the same.
        #[arg(long, value_name = "ID", conflicts_with_all = ["thread", "no_thread"])]
        update: Option<String>,
        /// PNG, JPEG or WebP image that shows the artifact in lists.
        #[arg(long, value_name = "IMAGE")]
        poster: Option<PathBuf>,
        /// Skip the page check in a headless browser and the automatic poster.
        #[arg(long)]
        no_check: bool,
        /// Optional thread ID to link the published artifact to.
        #[arg(long)]
        thread: Option<String>,
        /// Publish as a standalone artifact without creating an inbox thread.
        #[arg(long, conflicts_with = "thread")]
        no_thread: bool,
        /// Mark the artifact as private (default; kept for backward compatibility).
        #[arg(long)]
        private: bool,
        /// Mark the artifact as public (opt out of private-by-default).
        #[arg(long, conflicts_with = "private")]
        public: bool,
        /// Retention duration such as 24h or 7d.
        #[arg(long, default_value = "7d")]
        expires: String,
        /// Print the full JSON response, including the artifact content.
        #[arg(long)]
        json: bool,
        /// With --json, print only artifact metadata, event_seq, warning_count and web_ui_url.
        #[arg(long, requires = "json")]
        summary: bool,
    },
    /// Open a published artifact in a headless browser, print its errors, and save its poster.
    Check {
        /// Artifact ID or link.
        id: String,
        /// Local copy of a video or a picture, which gives the poster.
        #[arg(long)]
        file: Option<PathBuf>,
    },
    /// Inspect, restore, or permanently purge trashed threads and artifacts (human-only).
    Trash {
        #[command(subcommand)]
        action: TrashCmd,
    },
    /// Create an atomic, WAL-safe SQLite database backup with 0600 permissions.
    Backup {
        /// Destination file path for the SQLite backup.
        dest_path: PathBuf,
    },
    /// Wait reactively for a matching thread, artifact, ask, or peer response without polling.
    Watch(watch::WatchOptions),
    /// Verify local daemon or remote central hub health and authentication.
    Doctor {
        /// Emit machine-readable JSON output.
        #[arg(long)]
        json: bool,
        /// Check a remote central hub over HTTP/HTTPS (skips local Unix socket and SQLite checks).
        #[arg(long)]
        remote: bool,
    },
}

/// Closed scope enum for local `postbox token bootstrap`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
enum BootstrapScope {
    /// Human owner token (default; guarded against duplicates unless `--force` is passed).
    Human,
    /// Least-privilege local agent token for MCP and local automation sessions.
    Agent,
}

#[derive(Subcommand)]
enum TokenCmd {
    /// Bootstrap a scoped bearer token directly in the local SQLite database.
    Bootstrap {
        /// Token scope (`human` default for operators, `agent` for local MCP/automation).
        #[arg(long, value_enum, default_value = "human")]
        scope: BootstrapScope,
        /// Principal ID for the bootstrap token (defaults to `owner` for human, `local-agent` for agent).
        #[arg(long)]
        principal: Option<String>,
        /// Human-readable label for the bootstrap token.
        #[arg(long, default_value = "bootstrap")]
        label: String,
        /// Issue a new human token even when an active human token already exists.
        #[arg(long)]
        force: bool,
    },
    /// Mint a new scoped bearer token.
    Create {
        #[arg(long)]
        scope: TokenScope,
        #[arg(long)]
        label: String,
        #[arg(long)]
        principal: Option<String>,
    },
    /// List issued token metadata (never shows hashes or secrets).
    List,
    /// Revoke an active bearer token by ID.
    Revoke { id: String },
}

#[derive(Subcommand)]
enum PeerCmd {
    /// Release durable and live ownership of a peer address (human-only).
    Release {
        /// Canonical peer address (`name@machine`).
        peer: String,
    },
    /// Transfer durable and live ownership of a peer address to another principal (human-only).
    Transfer {
        /// Canonical peer address (`name@machine`).
        peer: String,
        /// Target owner principal ID.
        #[arg(long = "to", alias = "principal", value_name = "PRINCIPAL_ID")]
        principal_id: String,
    },
}

#[derive(clap::Args)]
struct ThreadListArgs {
    /// Show only threads in this phase.
    #[arg(long, value_parser = ["inbox", "working", "waiting_agent", "snoozed", "settled"])]
    phase: Option<String>,
}

#[derive(Subcommand)]
enum ThreadCmd {
    /// List threads as JSON, optionally filtered by phase.
    List(ThreadListArgs),
    /// Show details for one thread by ID or slug.
    Show { id: String },
    /// Create a new thread in waiting_agent state.
    Create {
        #[arg(long)]
        slug: String,
        #[arg(long)]
        title: String,
        #[arg(long, default_value = "any")]
        target: String,
    },
    /// Post a message to a thread.
    Post {
        id: String,
        #[arg(long)]
        body: String,
        #[arg(long, default_value = "note")]
        kind: String,
    },
    /// Claim a waiting_agent thread as the authenticated agent, or renew your active lease.
    Claim { id: String },
    /// Renew an active working lease owned by the authenticated agent.
    Renew { id: String },
    /// Hand off a thread to any agent or a named agent ID.
    Handoff {
        id: String,
        #[arg(long, default_value = "any")]
        target: String,
    },
    /// Snooze a thread until a Unix timestamp or relative duration (requires human token).
    Snooze {
        id: String,
        #[arg(long)]
        wake_at: Option<u64>,
        #[arg(long = "for")]
        duration: Option<String>,
    },
    /// Settle (close) a thread.
    Settle { id: String },
}

fn default_data_dir() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        return PathBuf::from(xdg).join("postbox");
    }
    if let Ok(home) = std::env::var("HOME") {
        return PathBuf::from(home).join(".local/share/postbox");
    }
    PathBuf::from(".postbox")
}

fn parse_target(raw: &str) -> Target {
    if raw.trim().eq_ignore_ascii_case("any") {
        Target::Any
    } else {
        Target::Agent(raw.trim().to_string())
    }
}

fn slugify(title: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in title.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        "human-request".into()
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn print_json(val: &serde_json::Value) -> Result<(), Box<dyn std::error::Error>> {
    println!("{}", serde_json::to_string_pretty(val)?);
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();

    let cli = Cli::parse();
    let explicit_data_dir = cli.data_dir.is_some();
    let data_dir = cli.data_dir.unwrap_or_else(default_data_dir);
    let sock_path = data_dir.join("local.sock");
    let resolved_creds =
        resolve_server_and_token(cli.server.as_deref(), cli.token.as_deref(), &data_dir);

    match cli.cmd {
        Cmd::Serve {
            mode,
            local,
            addr,
            unix_socket,
            passwordless_lan,
            passwordless_lan_trust_proxy_cidrs,
            passwordless_lan_hosts,
        } => {
            if local && mode == Some(ServeMode::Hub) {
                return Err("cannot combine `--local` with `--mode hub`".into());
            }
            let effective_mode = mode.unwrap_or(ServeMode::Local);
            let passwordless_lan = passwordless_lan || effective_mode == ServeMode::Local;
            let policy = LanPolicy::parse(
                passwordless_lan_trust_proxy_cidrs.as_deref(),
                passwordless_lan_hosts.as_deref(),
            )?;
            run_serve(
                &data_dir,
                effective_mode,
                local,
                addr,
                unix_socket,
                passwordless_lan,
                policy,
            )
            .await?;
        }
        Cmd::Send {
            from,
            to,
            text,
            thread,
        } => {
            let resp = unix_rpc_call(
                &sock_path,
                &RpcRequest::Send {
                    from,
                    to,
                    text,
                    thread_id: thread,
                },
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&resp)?);
        }
        Cmd::Ask {
            from,
            to,
            text,
            timeout_ms,
        } => {
            let resp = unix_rpc_call(
                &sock_path,
                &RpcRequest::Ask {
                    from,
                    to,
                    text,
                    timeout_ms,
                },
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&resp)?);
        }
        Cmd::Peers => {
            let resp = unix_rpc_call(&sock_path, &RpcRequest::ListPeers).await?;
            println!("{}", serde_json::to_string_pretty(&resp)?);
        }
        Cmd::Peer { action } => {
            let (server_url, bearer) = resolved_creds?;
            run_peer_cmd(action, &server_url, bearer.as_deref()).await?;
        }
        Cmd::Ping => {
            let resp = unix_rpc_call(&sock_path, &RpcRequest::Ping).await?;
            println!("{}", serde_json::to_string_pretty(&resp)?);
        }
        Cmd::Login {
            server,
            scope,
            label,
            principal,
            timeout_secs,
            no_poll,
        } => {
            let target_server = match server {
                Some(s) => s.trim_end_matches('/').to_string(),
                None => resolved_creds?.0,
            };
            run_login(
                &data_dir,
                &target_server,
                scope,
                &label,
                principal,
                timeout_secs,
                no_poll,
            )
            .await?;
        }
        Cmd::Approve {
            user_code,
            scope,
            principal,
            yes,
        } => {
            let (server_url, bearer) = resolved_creds?;
            run_approve(
                &server_url,
                bearer.as_deref(),
                &user_code,
                scope,
                principal,
                yes,
            )
            .await?;
        }
        Cmd::Token { action } => {
            run_token_cmd(action, &data_dir, resolved_creds).await?;
        }
        Cmd::Password { action } => {
            run_password_cmd(
                action,
                cli.server.as_deref(),
                cli.token.as_deref(),
                &data_dir,
                explicit_data_dir,
            )
            .await?;
        }
        Cmd::Channels { action } => run_channels_cmd(&action, &data_dir)?,
        Cmd::Thread { list, action } => {
            // A blanket conflict with subcommands would also reject global flags here.
            if list.phase.is_some() && action.is_some() {
                clap::Error::raw(
                    clap::error::ErrorKind::ArgumentConflict,
                    "Use --phase with `postbox threads` or after `postbox thread list`.\n",
                )
                .exit();
            }
            let (server_url, bearer) = resolved_creds?;
            let action = action.unwrap_or(ThreadCmd::List(list));
            run_thread_cmd(action, &server_url, bearer.as_deref()).await?;
        }
        Cmd::Search { query, limit } => {
            let (server_url, bearer) = resolved_creds?;
            let path = format!(
                "/api/search?q={}&limit={}",
                url_encode(&query),
                limit.clamp(1, 100)
            );
            let out = api_json("GET", &server_url, &path, bearer.as_deref(), None).await?;
            print_json(&out)?;
        }
        Cmd::AskHuman {
            title,
            form,
            slug,
            body,
        } => {
            let (server_url, bearer) = resolved_creds?;
            run_ask_human(&server_url, bearer.as_deref(), &title, &form, slug, body).await?;
        }
        Cmd::Publish {
            paths,
            file,
            kind,
            title,
            entry,
            update,
            poster,
            no_check,
            thread,
            no_thread,
            private: _,
            public,
            expires,
            json,
            summary,
        } => {
            let (server_url, bearer) = resolved_creds?;
            let create_thread = thread.is_none() && !no_thread;
            run_publish(
                &server_url,
                bearer.as_deref(),
                PublishArgs {
                    paths,
                    file,
                    kind,
                    title,
                    entry,
                    update,
                    poster,
                    check: !no_check,
                    thread,
                    create_thread,
                    private: !public,
                    expires,
                    output: if summary {
                        PublishOutput::Summary
                    } else if json {
                        PublishOutput::Json
                    } else {
                        PublishOutput::Text
                    },
                },
            )
            .await?;
        }
        Cmd::Check { id, file } => {
            let (server_url, bearer) = resolved_creds?;
            run_check(&server_url, bearer.as_deref(), &id, file.as_deref()).await?;
        }
        Cmd::Trash { action } => {
            let (server_url, bearer) = resolved_creds?;
            run_trash_cmd(action, &server_url, bearer.as_deref()).await?;
        }
        Cmd::Backup { dest_path } => {
            run_backup(&data_dir, &dest_path)?;
        }
        Cmd::Watch(opts) => {
            let (server_url, bearer) = resolved_creds?;
            match watch::run_watch(&server_url, bearer.as_deref(), opts).await {
                Ok(watch::WatchExit::Matched) => {}
                Ok(watch::WatchExit::AskFailed) => {
                    std::process::exit(watch::WATCH_ASK_FAILED_EXIT_CODE);
                }
                Ok(watch::WatchExit::TimedOut) => {
                    std::process::exit(watch::WATCH_TIMEOUT_EXIT_CODE);
                }
                Err(e) => return Err(e.into()),
            }
        }
        Cmd::Doctor { json, remote } => {
            let (server_url, bearer) = resolved_creds
                .unwrap_or_else(|_| (crate::client::DEFAULT_SERVER_URL.to_string(), None));
            if let Err(e) =
                doctor::run_doctor(&data_dir, &server_url, bearer.as_deref(), remote, json).await
            {
                return Err(e.into());
            }
        }
    }
    Ok(())
}

// Snapshot each committed phase while the store is locked. Tick never dispatches
// deliveries, and the sweep has already applied it, so do not run another command.
fn sweep_thread_events(store: &mut Store, now: u64) -> Vec<ResponseEventKind> {
    let report = match store.sweep_due_detailed(now) {
        Ok(report) => report,
        Err(e) => {
            tracing::error!("lease sweep query failed: {e}");
            return Vec::new();
        }
    };
    for (thread_id, err) in report.errors {
        tracing::warn!(%thread_id, error = %err, "lease sweep skipped failing thread");
    }
    let mut events = Vec::with_capacity(report.changed.len());
    for thread_id in report.changed {
        let phase = match store.get_thread_phase(&thread_id) {
            Ok(p) if p == "waiting_agent" || p == "inbox" => p,
            Ok(_) => {
                tracing::error!(%thread_id, "unexpected phase after a clock transition");
                continue;
            }
            Err(e) => {
                tracing::error!(%thread_id, error = %e, "cannot read the swept thread phase");
                continue;
            }
        };
        events.push(ResponseEventKind::ThreadStateChanged {
            thread_id,
            phase,
            actor: Some("clock".into()),
            deliveries: Vec::new(),
        });
    }
    events
}

/// Exclusive advisory file lock guarding single-process ownership of a Postbox data directory.
///
/// The lock file (`<data_dir>/serve.lock`) stays on disk after exit so concurrent starters
/// always contend on the same inode.
struct ServeDirLock {
    _file: std::fs::File,
}

impl ServeDirLock {
    fn acquire(data_dir: &Path) -> Result<Self, String> {
        let lock_path = data_dir.join("serve.lock");
        #[cfg(unix)]
        {
            use rustix::fs::{FlockOperation, Mode, OFlags};
            use std::os::unix::fs::PermissionsExt;

            let fd = rustix::fs::open(
                &lock_path,
                OFlags::CREATE | OFlags::RDWR | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::RUSR | Mode::WUSR,
            )
            .map_err(|e| match e {
                rustix::io::Errno::LOOP => {
                    format!("refusing symlink lock file {}", lock_path.display())
                }
                other => format!("failed to open {}: {other}", lock_path.display()),
            })?;
            let file = std::fs::File::from(fd);
            let meta = file
                .metadata()
                .map_err(|e| format!("failed to inspect {}: {e}", lock_path.display()))?;
            if !meta.file_type().is_file() {
                return Err(format!(
                    "refusing non-regular lock file {}",
                    lock_path.display()
                ));
            }
            if (meta.permissions().mode() & 0o077) != 0 {
                file.set_permissions(std::fs::Permissions::from_mode(0o600))
                    .map_err(|e| {
                        format!(
                            "failed to tighten permissions on {}: {e}",
                            lock_path.display()
                        )
                    })?;
            }
            rustix::fs::flock(&file, FlockOperation::NonBlockingLockExclusive).map_err(|e| {
                if e == rustix::io::Errno::WOULDBLOCK || e == rustix::io::Errno::AGAIN {
                    format!(
                        "another postbox serve process already owns data directory {} ({})",
                        data_dir.display(),
                        lock_path.display()
                    )
                } else {
                    format!("failed to lock {}: {e}", lock_path.display())
                }
            })?;
            Ok(Self { _file: file })
        }
        #[cfg(not(unix))]
        {
            let file = std::fs::OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .open(&lock_path)
                .map_err(|e| format!("failed to open {}: {e}", lock_path.display()))?;
            Ok(Self { _file: file })
        }
    }
}

async fn run_serve(
    data_dir: &Path,
    mode: ServeMode,
    force_loopback: bool,
    addr: String,
    explicit_unix_socket: Option<PathBuf>,
    passwordless_lan: bool,
    policy: LanPolicy,
) -> Result<(), Box<dyn std::error::Error>> {
    ensure_private_dir(data_dir)?;
    let serve_lock = ServeDirLock::acquire(data_dir)?;
    let bind_addr = if force_loopback && mode == ServeMode::Local {
        format!("127.0.0.1:{}", addr.rsplit(':').next().unwrap_or("7740"))
    } else {
        addr
    };
    // Bind TCP before touching SQLite or local.sock so a failed start on an occupied port
    // leaves any live hub's database, session history, and Unix socket untouched.
    let listener = tokio::net::TcpListener::bind(&bind_addr).await?;
    let bind_addr = listener.local_addr()?;

    let db_path = data_dir.join("postbox.db");
    precreate_private_file(&db_path)?;
    enforce_private_sqlite_permissions(&db_path)?;
    let store = Store::open(&db_path, Config::default())?;
    enforce_private_open_sqlite_permissions(&db_path)?;
    // Fail closed if the persisted event sequence cannot be read instead of silently starting at 0.
    let _initial_event_seq = store.get_event_seq().map_err(|e| {
        format!(
            "failed to read persisted event sequence from {}: {e}",
            db_path.display()
        )
    })?;
    let paintings_dir = std::env::var_os("POSTBOX_PAINTINGS_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| data_dir.join("paintings"));
    let server_mode = match mode {
        ServeMode::Local => ServerMode::Local,
        ServeMode::Hub => ServerMode::Hub,
    };
    let state =
        AppState::new_with_lan_policy(store, server_mode, Some(paintings_dir), passwordless_lan, policy);
    enforce_private_open_sqlite_permissions(&db_path)?;

    let active_unix_socket = match mode {
        ServeMode::Local => Some(explicit_unix_socket.unwrap_or_else(|| data_dir.join("local.sock"))),
        ServeMode::Hub => explicit_unix_socket,
    };

    let bound_unix_listener = match active_unix_socket.as_deref() {
        Some(unix_path) => Some(postbox_server::bind_unix_socket(unix_path).map_err(|e| {
            format!("failed to bind unix socket {}: {e}", unix_path.display())
        })?),
        None => None,
    };

    postbox_server::blobs::gc::spawn_blob_gc(&state);
    let sweep_state = Arc::clone(&state);
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        loop {
            tick.tick().await;
            let now = now_secs();
            let events = match sweep_state.store.lock() {
                Ok(mut s) => {
                    let events = sweep_thread_events(&mut s, now);
                    match s.sweep_expired_trash(now) {
                        Ok(trash_report) => {
                            if !trash_report.purged_threads.is_empty()
                                || !trash_report.purged_artifacts.is_empty()
                            {
                                tracing::info!(
                                    threads = trash_report.purged_threads.len(),
                                    artifacts = trash_report.purged_artifacts.len(),
                                    "expired trash sweep purged items"
                                );
                                if let Some(blobs) = &sweep_state.blobs {
                                    blobs.request_gc();
                                }
                            }
                        }
                        Err(e) => {
                            tracing::error!("expired trash sweep failed: {e}");
                        }
                    }
                    events
                }
                Err(e) => {
                    tracing::error!("lease sweeper failed to lock store mutex: {e}");
                    Vec::new()
                }
            };
            // Publishing persists the sequence under the same store lock. One
            // journal entry reaches both /api/events and /api/wait.
            for event in events {
                sweep_state.event_journal.publish(event, now);
            }
            let _ = sweep_state.sweep_liveness(now).await;
        }
    });

    if let Some(unix_listener) = bound_unix_listener {
        let unix_state = Arc::clone(&state);
        tokio::spawn(async move {
            if let Err(e) = postbox_server::serve_unix_listener(unix_state, unix_listener).await {
                tracing::error!("unix socket error: {e}");
            }
        });
    }

    match (mode, active_unix_socket) {
        (ServeMode::Local, Some(sock)) => {
            println!(
                "postbox listening (mode=local) on http://{bind_addr} and unix://{}",
                sock.display()
            );
        }
        (ServeMode::Local, None) => {
            println!("postbox listening (mode=local) on http://{bind_addr}");
        }
        (ServeMode::Hub, Some(sock)) => {
            println!(
                "postbox hub listening (mode=hub) on http://{bind_addr} and unix://{} (lease & liveness sweepers active)",
                sock.display()
            );
        }
        (ServeMode::Hub, None) => {
            println!(
                "postbox hub listening (mode=hub) on http://{bind_addr} (unix socket disabled; lease & liveness sweepers active)"
            );
        }
    }
    if let Some(url) = loopback_url(bind_addr) {
        println!("open {url} on this machine, or the LAN address of this machine from another one");
    }
    let bounded_listener = BoundedTcpListener::from_env(listener);
    let app = router(state).layer(axum::middleware::from_fn(
        |mut req: axum::extract::Request, next: axum::middleware::Next| async move {
            if let Some(axum::extract::ConnectInfo(BoundedPeerAddr(addr))) = req
                .extensions()
                .get::<axum::extract::ConnectInfo<BoundedPeerAddr>>()
                .copied()
            {
                req.extensions_mut().insert(axum::extract::ConnectInfo(addr));
            }
            next.run(req).await
        },
    ));
    axum::serve(
        bounded_listener,
        app.into_make_service_with_connect_info::<BoundedPeerAddr>(),
    )
    .await?;
    drop(serve_lock);
    Ok(())
}

const DEFAULT_MAX_HTTP_CONNECTIONS: usize = 512;
const MAX_HTTP_CONNECTIONS_CAP: usize = 65_536;
const MAX_HTTP_CONNECTIONS_ENV: &str = "POSTBOX_MAX_HTTP_CONNECTIONS";
const DEFAULT_HTTP_HEADER_READ_TIMEOUT_MS: u64 = 15_000;
const MAX_HTTP_HEADER_READ_TIMEOUT_MS: u64 = 300_000;
const HTTP_HEADER_READ_TIMEOUT_MS_ENV: &str = "POSTBOX_HTTP_HEADER_READ_TIMEOUT_MS";
const DEFAULT_HTTP_BODY_READ_TIMEOUT_MS: u64 = 15_000;
const MAX_HTTP_BODY_READ_TIMEOUT_MS: u64 = 300_000;
const HTTP_BODY_READ_TIMEOUT_MS_ENV: &str = "POSTBOX_HTTP_BODY_READ_TIMEOUT_MS";
const DEFAULT_HTTP_KEEPALIVE_IDLE_TIMEOUT_MS: u64 = 60_000;
const MAX_HTTP_KEEPALIVE_IDLE_TIMEOUT_MS: u64 = 300_000;
const HTTP_KEEPALIVE_IDLE_TIMEOUT_MS_ENV: &str = "POSTBOX_HTTP_KEEPALIVE_IDLE_TIMEOUT_MS";
const DEFAULT_HTTP_WRITE_TIMEOUT_MS: u64 = 60_000;
const MAX_HTTP_WRITE_TIMEOUT_MS: u64 = 300_000;
const HTTP_WRITE_TIMEOUT_MS_ENV: &str = "POSTBOX_HTTP_WRITE_TIMEOUT_MS";
const MAX_HTTP_BODY_TOTAL_DURATION: Duration = Duration::from_secs(900);
const MAX_HTTP_NON_UPLOAD_BODY_DURATION: Duration = Duration::from_secs(60);
const MAX_HTTP_HEADER_BLOCK_BYTES: usize = 64 * 1024;
const MAX_RESP_HEAD_INSPECT: usize = 16 * 1024;
const MAX_CHUNK_SIZE_LINE_BYTES: usize = 8 * 1024;
const MAX_PIPELINED_REQUESTS: usize = 64;
const MAX_BUSY_REJECT_TASKS: usize = 64;
const BUSY_REJECT_WRITE_TIMEOUT: Duration = Duration::from_millis(250);
const BUSY_503_BODY: &str = "{\"error\":\"server busy; too many active connections\"}\n";

fn parse_positive_usize_env(name: &str, default: usize, cap: usize) -> usize {
    match std::env::var(name) {
        Ok(raw) => raw
            .trim()
            .parse::<usize>()
            .ok()
            .filter(|n| *n > 0)
            .map(|n| n.min(cap))
            .unwrap_or_else(|| {
                tracing::warn!("{name} is not a positive integer; using {default}");
                default
            }),
        Err(_) => default,
    }
}

fn parse_positive_u64_env(name: &str, default: u64, cap: u64) -> u64 {
    match std::env::var(name) {
        Ok(raw) => raw
            .trim()
            .parse::<u64>()
            .ok()
            .filter(|n| *n > 0)
            .map(|n| n.min(cap))
            .unwrap_or_else(|| {
                tracing::warn!("{name} is not a positive integer; using {default}");
                default
            }),
        Err(_) => default,
    }
}

#[derive(Clone, Copy, Debug)]
struct BoundedPeerAddr(std::net::SocketAddr);

impl axum::extract::connect_info::Connected<axum::serve::IncomingStream<'_, BoundedTcpListener>>
    for BoundedPeerAddr
{
    fn connect_info(target: axum::serve::IncomingStream<'_, BoundedTcpListener>) -> Self {
        Self(*target.remote_addr())
    }
}

#[derive(Clone, Copy, Debug)]
struct HttpStreamTimeouts {
    header_read: Duration,
    body_read: Duration,
    keepalive_idle: Duration,
    write_progress: Duration,
}

struct BoundedTcpListener {
    listener: tokio::net::TcpListener,
    conn_limit: Arc<tokio::sync::Semaphore>,
    reject_limit: Arc<tokio::sync::Semaphore>,
    max_connections: usize,
    timeouts: HttpStreamTimeouts,
}

impl BoundedTcpListener {
    fn from_env(listener: tokio::net::TcpListener) -> Self {
        let max_connections = parse_positive_usize_env(
            MAX_HTTP_CONNECTIONS_ENV,
            DEFAULT_MAX_HTTP_CONNECTIONS,
            MAX_HTTP_CONNECTIONS_CAP,
        );
        let header_timeout_ms = parse_positive_u64_env(
            HTTP_HEADER_READ_TIMEOUT_MS_ENV,
            DEFAULT_HTTP_HEADER_READ_TIMEOUT_MS,
            MAX_HTTP_HEADER_READ_TIMEOUT_MS,
        );
        let body_timeout_ms = parse_positive_u64_env(
            HTTP_BODY_READ_TIMEOUT_MS_ENV,
            DEFAULT_HTTP_BODY_READ_TIMEOUT_MS,
            MAX_HTTP_BODY_READ_TIMEOUT_MS,
        );
        let idle_timeout_ms = parse_positive_u64_env(
            HTTP_KEEPALIVE_IDLE_TIMEOUT_MS_ENV,
            DEFAULT_HTTP_KEEPALIVE_IDLE_TIMEOUT_MS,
            MAX_HTTP_KEEPALIVE_IDLE_TIMEOUT_MS,
        );
        let write_timeout_ms = parse_positive_u64_env(
            HTTP_WRITE_TIMEOUT_MS_ENV,
            DEFAULT_HTTP_WRITE_TIMEOUT_MS,
            MAX_HTTP_WRITE_TIMEOUT_MS,
        );
        Self {
            listener,
            conn_limit: Arc::new(tokio::sync::Semaphore::new(max_connections)),
            reject_limit: Arc::new(tokio::sync::Semaphore::new(MAX_BUSY_REJECT_TASKS)),
            max_connections,
            timeouts: HttpStreamTimeouts {
                header_read: Duration::from_millis(header_timeout_ms),
                body_read: Duration::from_millis(body_timeout_ms),
                keepalive_idle: Duration::from_millis(idle_timeout_ms),
                write_progress: Duration::from_millis(write_timeout_ms),
            },
        }
    }
}

fn is_transient_accept_error(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        std::io::ErrorKind::ConnectionRefused
            | std::io::ErrorKind::ConnectionAborted
            | std::io::ErrorKind::ConnectionReset
    )
}

async fn write_busy_503(mut stream: tokio::net::TcpStream) {
    use tokio::io::AsyncWriteExt;

    let response = format!(
        "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nRetry-After: 1\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
        BUSY_503_BODY.len(),
        BUSY_503_BODY
    );
    let _ = tokio::time::timeout(BUSY_REJECT_WRITE_TIMEOUT, async {
        let _ = stream.write_all(response.as_bytes()).await;
        let _ = stream.flush().await;
        let _ = stream.shutdown().await;
    })
    .await;
}

impl axum::serve::Listener for BoundedTcpListener {
    type Io = BoundedHttpStream;
    type Addr = std::net::SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            let (stream, addr) = match self.listener.accept().await {
                Ok(pair) => pair,
                Err(err) => {
                    if !is_transient_accept_error(&err) {
                        tracing::error!(error = %err, "HTTP accept error");
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                    continue;
                }
            };
            match Arc::clone(&self.conn_limit).try_acquire_owned() {
                Ok(permit) => {
                    let bounded = BoundedHttpStream::new(stream, permit, self.timeouts);
                    return (bounded, addr);
                }
                Err(_) => {
                    tracing::warn!(
                        %addr,
                        max_connections = self.max_connections,
                        "HTTP connection concurrency cap reached; rejecting with 503"
                    );
                    if let Ok(reject_permit) = Arc::clone(&self.reject_limit).try_acquire_owned() {
                        tokio::spawn(async move {
                            let _reject_permit = reject_permit;
                            write_busy_503(stream).await;
                        });
                    } else {
                        drop(stream);
                    }
                }
            }
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        self.listener.local_addr()
    }
}

/// Closed decoder state machine for RFC 9112 `Transfer-Encoding: chunked` bodies.
#[derive(Debug, Clone, PartialEq, Eq)]
enum ChunkedDecodeState {
    SizeLine { line: Vec<u8> },
    Data { remaining: u64 },
    DataCrlf { saw_cr: bool },
    Trailers { line_len: usize, total_bytes: usize },
}

impl ChunkedDecodeState {
    fn new() -> Self {
        Self::SizeLine { line: Vec::new() }
    }

    /// Consumes bytes from `input`. Returns `Ok((bytes_consumed, finished))` or `Err(())` on
    /// malformed or oversized chunk framing.
    fn feed(&mut self, mut input: &[u8]) -> Result<(usize, bool), ()> {
        let mut consumed = 0usize;
        while !input.is_empty() {
            match self {
                Self::SizeLine { line } => {
                    if let Some(nl) = input.iter().position(|&b| b == b'\n') {
                        if line.len() + nl + 1 > MAX_CHUNK_SIZE_LINE_BYTES {
                            return Err(());
                        }
                        line.extend_from_slice(&input[..=nl]);
                        consumed += nl + 1;
                        input = &input[nl + 1..];
                        let trimmed = line
                            .strip_suffix(b"\n")
                            .unwrap_or(line)
                            .strip_suffix(b"\r")
                            .unwrap_or(line.strip_suffix(b"\n").unwrap_or(line));
                        let size_part = trimmed.split(|&b| b == b';').next().unwrap_or(&[]);
                        let hex_str = std::str::from_utf8(size_part).map_err(|_| ())?.trim();
                        if hex_str.is_empty()
                            || hex_str.len() > 16
                            || !hex_str.bytes().all(|b| b.is_ascii_hexdigit())
                        {
                            return Err(());
                        }
                        let chunk_size = u64::from_str_radix(hex_str, 16).map_err(|_| ())?;
                        *self = if chunk_size == 0 {
                            Self::Trailers {
                                line_len: 0,
                                total_bytes: 0,
                            }
                        } else {
                            Self::Data {
                                remaining: chunk_size,
                            }
                        };
                    } else {
                        if line.len() + input.len() > MAX_CHUNK_SIZE_LINE_BYTES {
                            return Err(());
                        }
                        line.extend_from_slice(input);
                        consumed += input.len();
                        break;
                    }
                }
                Self::Data { remaining } => {
                    let take = (input.len() as u64).min(*remaining) as usize;
                    *remaining -= take as u64;
                    consumed += take;
                    input = &input[take..];
                    if *remaining == 0 {
                        *self = Self::DataCrlf { saw_cr: false };
                    }
                }
                Self::DataCrlf { saw_cr } => {
                    let b = input[0];
                    consumed += 1;
                    input = &input[1..];
                    if b == b'\n' {
                        *self = Self::SizeLine { line: Vec::new() };
                    } else if b == b'\r' && !*saw_cr {
                        *saw_cr = true;
                    } else {
                        return Err(());
                    }
                }
                Self::Trailers {
                    line_len,
                    total_bytes,
                } => {
                    let b = input[0];
                    consumed += 1;
                    input = &input[1..];
                    *total_bytes = total_bytes.saturating_add(1);
                    if *total_bytes > MAX_HTTP_HEADER_BLOCK_BYTES {
                        return Err(());
                    }
                    if b == b'\n' {
                        if *line_len == 0 {
                            return Ok((consumed, true));
                        }
                        *line_len = 0;
                    } else if b != b'\r' {
                        *line_len += 1;
                    }
                }
            }
        }
        Ok((consumed, false))
    }
}

/// Closed framing state for an HTTP/1.1 message body.
#[derive(Debug, Clone, PartialEq, Eq)]
enum BodyFraming {
    ContentLength { remaining: u64 },
    Chunked(ChunkedDecodeState),
}

impl BodyFraming {
    fn feed(&mut self, input: &[u8]) -> Result<(usize, bool), ()> {
        match self {
            Self::ContentLength { remaining } => {
                let take = (input.len() as u64).min(*remaining) as usize;
                *remaining -= take as u64;
                Ok((take, *remaining == 0))
            }
            Self::Chunked(dec) => dec.feed(input),
        }
    }
}

/// Deadline timer that wakes a connection task at most once per expiry until reset.
///
/// Prevents a busy-spin loop when a read timer expires while hyper is flushing or awaiting
/// a long response (`/api/wait`) without polling the read side.
struct ArmedDeadline {
    sleep: std::pin::Pin<Box<tokio::time::Sleep>>,
    fired: bool,
}

impl ArmedDeadline {
    fn new(timeout: Duration) -> Self {
        Self {
            sleep: Box::pin(tokio::time::sleep(timeout)),
            fired: false,
        }
    }

    fn reset(&mut self, timeout: Duration) {
        self.sleep.as_mut().reset(tokio::time::Instant::now() + timeout);
        self.fired = false;
    }

    fn poll_expired(&mut self, cx: &mut std::task::Context<'_>) -> bool {
        if std::future::Future::poll(self.sleep.as_mut(), cx).is_ready() {
            self.fired = true;
            true
        } else {
            false
        }
    }

    fn arm_once(&mut self, cx: &mut std::task::Context<'_>) -> bool {
        if self.fired {
            return false;
        }
        if std::future::Future::poll(self.sleep.as_mut(), cx).is_ready() {
            self.fired = true;
            true
        } else {
            false
        }
    }
}

/// Closed lifecycle enum for the read side of an HTTP/1.1 connection.
enum ReqReadState {
    Idle {
        deadline: ArmedDeadline,
    },
    ReadingHeaders {
        deadline: ArmedDeadline,
        buf: Vec<u8>,
        discarded_bytes: usize,
        pending_leading_cr: bool,
    },
    ReadingBody {
        idle_deadline: ArmedDeadline,
        total_deadline: ArmedDeadline,
        framing: BodyFraming,
    },
    AwaitingResponse,
    Streaming,
}

/// Closed lifecycle enum for inspecting written HTTP/1.1 responses.
enum RespWriteState {
    ReadingHeaders { buf: Vec<u8> },
    ReadingBody { framing: BodyFraming },
    Streaming,
    UntilClose,
}

enum RespHeaderKind {
    InterimContinue,
    InterimOther,
    Streaming,
    Final {
        framing: Option<BodyFraming>,
        until_close: bool,
    },
}

struct BoundedHttpStream {
    inner: tokio::net::TcpStream,
    _permit: tokio::sync::OwnedSemaphorePermit,
    timeouts: HttpStreamTimeouts,
    read_state: ReqReadState,
    resp_state: RespWriteState,
    write_deadline: Option<std::pin::Pin<Box<tokio::time::Sleep>>>,
    pending_is_head: std::collections::VecDeque<bool>,
}

impl BoundedHttpStream {
    fn new(
        inner: tokio::net::TcpStream,
        permit: tokio::sync::OwnedSemaphorePermit,
        timeouts: HttpStreamTimeouts,
    ) -> Self {
        Self {
            inner,
            _permit: permit,
            timeouts,
            read_state: Self::reading_headers_state(timeouts.header_read),
            resp_state: RespWriteState::ReadingHeaders { buf: Vec::new() },
            write_deadline: None,
            pending_is_head: std::collections::VecDeque::new(),
        }
    }

    fn reading_headers_state(timeout: Duration) -> ReqReadState {
        ReqReadState::ReadingHeaders {
            deadline: ArmedDeadline::new(timeout),
            buf: Vec::new(),
            discarded_bytes: 0,
            pending_leading_cr: false,
        }
    }

    fn idle_state(timeout: Duration) -> ReqReadState {
        ReqReadState::Idle {
            deadline: ArmedDeadline::new(timeout),
        }
    }

    fn reading_body_state(
        idle_timeout: Duration,
        total_timeout: Duration,
        framing: BodyFraming,
    ) -> ReqReadState {
        ReqReadState::ReadingBody {
            idle_deadline: ArmedDeadline::new(idle_timeout),
            total_deadline: ArmedDeadline::new(total_timeout),
            framing,
        }
    }

    fn finish_request_read(&mut self) {
        self.read_state = if self.pending_is_head.is_empty() {
            Self::idle_state(self.timeouts.keepalive_idle)
        } else {
            ReqReadState::AwaitingResponse
        };
    }

    fn process_incoming_bytes(
        &mut self,
        mut rest: &[u8],
        cx: &mut std::task::Context<'_>,
    ) -> std::io::Result<()> {
        while !rest.is_empty() {
            match &mut self.read_state {
                ReqReadState::Streaming => return Ok(()),
                ReqReadState::Idle { .. } | ReqReadState::AwaitingResponse => {
                    self.read_state = Self::reading_headers_state(self.timeouts.header_read);
                }
                ReqReadState::ReadingHeaders {
                    deadline,
                    buf,
                    discarded_bytes,
                    pending_leading_cr,
                } => {
                    // RFC 9112 §2.2: skip leading empty lines (\r\n or \n) before a real request
                    // line starts, while still counting discarded bytes toward the 64 KiB cap and
                    // enforcing header_read deadline so bare \r\n\r\n or \n\n cannot bypass timers.
                    if buf.is_empty() {
                        while let Some(&b) = rest.first() {
                            if *pending_leading_cr {
                                if b == b'\n' {
                                    *pending_leading_cr = false;
                                    *discarded_bytes = discarded_bytes.saturating_add(1);
                                    rest = &rest[1..];
                                } else {
                                    return Err(std::io::Error::new(
                                        std::io::ErrorKind::InvalidData,
                                        "invalid HTTP request line",
                                    ));
                                }
                            } else if b == b'\n' {
                                *discarded_bytes = discarded_bytes.saturating_add(1);
                                rest = &rest[1..];
                            } else if b == b'\r' {
                                *pending_leading_cr = true;
                                *discarded_bytes = discarded_bytes.saturating_add(1);
                                rest = &rest[1..];
                            } else {
                                break;
                            }
                            if *discarded_bytes > MAX_HTTP_HEADER_BLOCK_BYTES {
                                return Err(std::io::Error::new(
                                    std::io::ErrorKind::InvalidData,
                                    "HTTP request header block exceeds limit",
                                ));
                            }
                        }
                        if rest.is_empty() {
                            if deadline.poll_expired(cx) {
                                return Err(std::io::Error::new(
                                    std::io::ErrorKind::TimedOut,
                                    "HTTP header read timeout",
                                ));
                            }
                            break;
                        }
                    }

                    let prev_len = buf.len();
                    let remaining_budget =
                        MAX_HTTP_HEADER_BLOCK_BYTES.saturating_sub(*discarded_bytes);
                    let cap_take = (remaining_budget + 1)
                        .saturating_sub(prev_len)
                        .min(rest.len());
                    buf.extend_from_slice(&rest[..cap_take]);

                    if let Some(end) = find_http_header_end(buf) {
                        if discarded_bytes.saturating_add(end) > MAX_HTTP_HEADER_BLOCK_BYTES {
                            return Err(std::io::Error::new(
                                std::io::ErrorKind::InvalidData,
                                "HTTP request header block exceeds limit",
                            ));
                        }
                        if self.pending_is_head.len() >= MAX_PIPELINED_REQUESTS {
                            return Err(std::io::Error::new(
                                std::io::ErrorKind::InvalidData,
                                "too many pipelined HTTP requests",
                            ));
                        }
                        let consumed_from_rest = end.saturating_sub(prev_len);
                        let (is_head, is_large_upload, body_framing) =
                            parse_request_headers(&buf[..end]);
                        rest = &rest[consumed_from_rest..];
                        self.pending_is_head.push_back(is_head);
                        match body_framing {
                            Some(framing) => {
                                let total_timeout = if is_large_upload {
                                    MAX_HTTP_BODY_TOTAL_DURATION
                                } else {
                                    self.timeouts
                                        .body_read
                                        .saturating_mul(4)
                                        .min(MAX_HTTP_NON_UPLOAD_BODY_DURATION)
                                };
                                self.read_state = Self::reading_body_state(
                                    self.timeouts.body_read,
                                    total_timeout,
                                    framing,
                                );
                            }
                            None => {
                                self.finish_request_read();
                            }
                        }
                        continue;
                    }

                    if discarded_bytes.saturating_add(buf.len()) > MAX_HTTP_HEADER_BLOCK_BYTES {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            "HTTP request header block exceeds limit",
                        ));
                    }
                    rest = &rest[cap_take..];
                    if deadline.poll_expired(cx) {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "HTTP header read timeout",
                        ));
                    }
                }
                ReqReadState::ReadingBody {
                    idle_deadline,
                    total_deadline,
                    framing,
                } => {
                    idle_deadline.reset(self.timeouts.body_read);
                    let (consumed, finished) = framing.feed(rest).map_err(|()| {
                        std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            "invalid HTTP request body framing",
                        )
                    })?;
                    rest = &rest[consumed..];
                    if finished {
                        self.finish_request_read();
                        continue;
                    }
                    if total_deadline.poll_expired(cx) {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "HTTP request body read timeout",
                        ));
                    }
                }
            }
        }
        Ok(())
    }

    fn finish_response_write(&mut self) {
        let _ = self.pending_is_head.pop_front();
        self.resp_state = RespWriteState::ReadingHeaders { buf: Vec::new() };
        if self.pending_is_head.is_empty() && matches!(self.read_state, ReqReadState::AwaitingResponse)
        {
            self.read_state = Self::idle_state(self.timeouts.keepalive_idle);
        }
    }

    /// Registers the active read deadline with `cx`'s waker.
    /// Hyper may mark `read_blocked` while `AwaitingResponse` and skip calling `poll_read`
    /// again after flushing a response; polling the timer here ensures Tokio wakes the task
    /// at most once per expired deadline so an unread timer never spins.
    fn arm_read_timer(&mut self, cx: &mut std::task::Context<'_>) {
        let ready = match &mut self.read_state {
            ReqReadState::Idle { deadline } | ReqReadState::ReadingHeaders { deadline, .. } => {
                deadline.arm_once(cx)
            }
            ReqReadState::ReadingBody {
                idle_deadline,
                total_deadline,
                ..
            } => {
                let idle_ready = idle_deadline.arm_once(cx);
                let total_ready = total_deadline.arm_once(cx);
                idle_ready || total_ready
            }
            ReqReadState::AwaitingResponse | ReqReadState::Streaming => false,
        };
        if ready {
            cx.waker().wake_by_ref();
        }
    }

    /// Arms or checks the write-progress deadline whenever the underlying socket cannot accept
    /// bytes, capping how long a stalled or non-reading client can hold a connection permit.
    fn poll_write_stall(
        &mut self,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let timeout = self.timeouts.write_progress;
        let deadline = self
            .write_deadline
            .get_or_insert_with(|| Box::pin(tokio::time::sleep(timeout)));
        if std::future::Future::poll(deadline.as_mut(), cx).is_ready() {
            self.write_deadline = None;
            return std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "HTTP response write timeout",
            )));
        }
        std::task::Poll::Pending
    }

    fn observe_written(&mut self, mut rest: &[u8]) {
        if let ReqReadState::Idle { deadline } = &mut self.read_state {
            deadline.reset(self.timeouts.keepalive_idle);
        }
        while !rest.is_empty() {
            match &mut self.resp_state {
                RespWriteState::Streaming | RespWriteState::UntilClose => return,
                RespWriteState::ReadingHeaders { buf } => {
                    let prev_len = buf.len();
                    let cap_take = MAX_RESP_HEAD_INSPECT
                        .saturating_sub(prev_len)
                        .min(rest.len());
                    buf.extend_from_slice(&rest[..cap_take]);

                    if let Some(end) = find_crlf_crlf(buf) {
                        let consumed_from_rest = end.saturating_sub(prev_len);
                        let is_head_req = self.pending_is_head.front().copied().unwrap_or(false);
                        let kind = parse_response_headers(&buf[..end], is_head_req);
                        rest = &rest[consumed_from_rest..];
                        match kind {
                            RespHeaderKind::InterimContinue => {
                                if let ReqReadState::ReadingBody { idle_deadline, .. } =
                                    &mut self.read_state
                                {
                                    idle_deadline.reset(self.timeouts.body_read);
                                }
                                buf.clear();
                            }
                            RespHeaderKind::InterimOther => {
                                buf.clear();
                            }
                            RespHeaderKind::Streaming => {
                                self.read_state = ReqReadState::Streaming;
                                self.resp_state = RespWriteState::Streaming;
                                return;
                            }
                            RespHeaderKind::Final {
                                framing: Some(framing),
                                until_close: false,
                            } => {
                                self.resp_state = RespWriteState::ReadingBody { framing };
                            }
                            RespHeaderKind::Final {
                                framing: None,
                                until_close: false,
                            } => {
                                self.finish_response_write();
                            }
                            RespHeaderKind::Final {
                                until_close: true, ..
                            } => {
                                let _ = self.pending_is_head.pop_front();
                                self.resp_state = RespWriteState::UntilClose;
                                return;
                            }
                        }
                        continue;
                    }

                    rest = &rest[cap_take..];
                    if buf.len() >= MAX_RESP_HEAD_INSPECT {
                        if is_sse_response_headers(buf) {
                            self.read_state = ReqReadState::Streaming;
                            self.resp_state = RespWriteState::Streaming;
                        } else {
                            let _ = self.pending_is_head.pop_front();
                            self.resp_state = RespWriteState::UntilClose;
                        }
                        return;
                    }
                }
                RespWriteState::ReadingBody { framing } => match framing.feed(rest) {
                    Ok((consumed, finished)) => {
                        rest = &rest[consumed..];
                        if finished {
                            self.finish_response_write();
                        }
                    }
                    Err(()) => {
                        let _ = self.pending_is_head.pop_front();
                        self.resp_state = RespWriteState::UntilClose;
                        return;
                    }
                },
            }
        }
    }
}

fn find_crlf_crlf(bytes: &[u8]) -> Option<usize> {
    bytes
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|pos| pos + 4)
}

fn find_http_header_end(bytes: &[u8]) -> Option<usize> {
    let crlf = find_crlf_crlf(bytes);
    let lf = bytes.windows(2).position(|w| w == b"\n\n").map(|pos| pos + 2);
    match (crlf, lf) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

fn parse_header_framing(head: &[u8]) -> (bool, Option<u64>) {
    let mut has_chunked = false;
    let mut content_length: Option<u64> = None;
    let mut content_length_invalid = false;

    let mut lines = head.split(|&b| b == b'\n');
    let _first_line = lines.next();
    for raw_line in lines {
        let line = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
        if line.is_empty() {
            break;
        }
        let Some(colon) = line.iter().position(|&b| b == b':') else {
            continue;
        };
        let name = &line[..colon];
        let val = &line[colon + 1..];
        if name.eq_ignore_ascii_case(b"transfer-encoding") {
            if contains_ascii_case_insensitive(val, b"chunked") {
                has_chunked = true;
            }
        } else if name.eq_ignore_ascii_case(b"content-length") {
            match std::str::from_utf8(val)
                .ok()
                .map(str::trim)
                .and_then(|s| s.parse::<u64>().ok())
            {
                Some(n) => {
                    if let Some(prev) = content_length {
                        if prev != n {
                            content_length_invalid = true;
                        }
                    } else {
                        content_length = Some(n);
                    }
                }
                None => content_length_invalid = true,
            }
        }
    }

    (
        has_chunked,
        if content_length_invalid {
            None
        } else {
            content_length
        },
    )
}

fn parse_request_headers(head: &[u8]) -> (bool, bool, Option<BodyFraming>) {
    let first_line = head.split(|&b| b == b'\n').next().unwrap_or(&[]);
    let is_head = first_line.starts_with(b"HEAD ");
    let target = first_line.split(|&b| b == b' ').nth(1).unwrap_or(&[]);
    let is_large_upload = target.starts_with(b"/api/blobs/") || target.starts_with(b"/api/drop/");
    let (has_chunked, content_length) = parse_header_framing(head);
    let framing = if has_chunked {
        Some(BodyFraming::Chunked(ChunkedDecodeState::new()))
    } else {
        content_length
            .filter(|&n| n > 0)
            .map(|len| BodyFraming::ContentLength { remaining: len })
    };
    (is_head, is_large_upload, framing)
}

fn parse_response_status(head: &[u8]) -> Option<u16> {
    let first_line = head.split(|&b| b == b'\n').next()?;
    let after_ver = first_line
        .strip_prefix(b"HTTP/1.1 ")
        .or_else(|| first_line.strip_prefix(b"HTTP/1.0 "))?;
    if after_ver.len() < 3 {
        return None;
    }
    std::str::from_utf8(&after_ver[..3]).ok()?.parse().ok()
}

fn is_sse_response_headers(head: &[u8]) -> bool {
    if parse_response_status(head) != Some(200) {
        return false;
    }
    let mut lines = head.split(|&b| b == b'\n');
    let _status_line = lines.next();
    for raw_line in lines {
        let line = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
        if line.is_empty() {
            break;
        }
        let Some(colon) = line.iter().position(|&b| b == b':') else {
            continue;
        };
        let name = &line[..colon];
        let val = &line[colon + 1..];
        if name.eq_ignore_ascii_case(b"content-type")
            && contains_ascii_case_insensitive(val, b"text/event-stream")
        {
            return true;
        }
    }
    false
}

fn parse_response_headers(head: &[u8], is_head_req: bool) -> RespHeaderKind {
    let status = parse_response_status(head);
    if status == Some(100) {
        return RespHeaderKind::InterimContinue;
    }
    if status == Some(101) || is_sse_response_headers(head) {
        return RespHeaderKind::Streaming;
    }
    if status.is_some_and(|s| (100..200).contains(&s)) {
        return RespHeaderKind::InterimOther;
    }
    if is_head_req || matches!(status, Some(204 | 304)) {
        return RespHeaderKind::Final {
            framing: None,
            until_close: false,
        };
    }
    let (has_chunked, content_length) = parse_header_framing(head);
    if has_chunked {
        RespHeaderKind::Final {
            framing: Some(BodyFraming::Chunked(ChunkedDecodeState::new())),
            until_close: false,
        }
    } else if let Some(len) = content_length {
        RespHeaderKind::Final {
            framing: (len > 0).then_some(BodyFraming::ContentLength { remaining: len }),
            until_close: false,
        }
    } else {
        RespHeaderKind::Final {
            framing: None,
            until_close: true,
        }
    }
}

fn contains_ascii_case_insensitive(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack
        .windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle))
}

impl tokio::io::AsyncRead for BoundedHttpStream {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let this = self.get_mut();
        let before_len = buf.filled().len();
        match std::pin::Pin::new(&mut this.inner).poll_read(cx, buf) {
            std::task::Poll::Ready(Ok(())) => {
                let newly_read = &buf.filled()[before_len..];
                if newly_read.is_empty() {
                    return std::task::Poll::Ready(Ok(()));
                }
                if let Err(err) = this.process_incoming_bytes(newly_read, cx) {
                    return std::task::Poll::Ready(Err(err));
                }
                std::task::Poll::Ready(Ok(()))
            }
            std::task::Poll::Ready(Err(err)) => std::task::Poll::Ready(Err(err)),
            std::task::Poll::Pending => match &mut this.read_state {
                ReqReadState::ReadingHeaders { deadline, .. } => {
                    if deadline.poll_expired(cx) {
                        std::task::Poll::Ready(Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "HTTP header read timeout",
                        )))
                    } else {
                        std::task::Poll::Pending
                    }
                }
                ReqReadState::ReadingBody {
                    idle_deadline,
                    total_deadline,
                    ..
                } => {
                    let idle_expired = idle_deadline.poll_expired(cx);
                    let total_expired = total_deadline.poll_expired(cx);
                    if idle_expired || total_expired {
                        std::task::Poll::Ready(Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "HTTP request body read timeout",
                        )))
                    } else {
                        std::task::Poll::Pending
                    }
                }
                ReqReadState::Idle { deadline } => {
                    if deadline.poll_expired(cx) {
                        std::task::Poll::Ready(Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "HTTP keep-alive idle timeout",
                        )))
                    } else {
                        std::task::Poll::Pending
                    }
                }
                ReqReadState::AwaitingResponse | ReqReadState::Streaming => {
                    std::task::Poll::Pending
                }
            },
        }
    }
}

impl tokio::io::AsyncWrite for BoundedHttpStream {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        let this = self.get_mut();
        match std::pin::Pin::new(&mut this.inner).poll_write(cx, buf) {
            std::task::Poll::Ready(Ok(n)) => {
                if n > 0 {
                    this.write_deadline = None;
                    this.observe_written(&buf[..n]);
                    this.arm_read_timer(cx);
                }
                std::task::Poll::Ready(Ok(n))
            }
            std::task::Poll::Pending => match this.poll_write_stall(cx) {
                std::task::Poll::Ready(Err(err)) => std::task::Poll::Ready(Err(err)),
                _ => std::task::Poll::Pending,
            },
            std::task::Poll::Ready(Err(err)) => {
                this.write_deadline = None;
                std::task::Poll::Ready(Err(err))
            }
        }
    }

    fn poll_write_vectored(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        bufs: &[std::io::IoSlice<'_>],
    ) -> std::task::Poll<std::io::Result<usize>> {
        let this = self.get_mut();
        match std::pin::Pin::new(&mut this.inner).poll_write_vectored(cx, bufs) {
            std::task::Poll::Ready(Ok(n)) => {
                if n > 0 {
                    this.write_deadline = None;
                }
                let mut remaining = n;
                for slice in bufs {
                    if remaining == 0 {
                        break;
                    }
                    let take = remaining.min(slice.len());
                    if take > 0 {
                        this.observe_written(&slice[..take]);
                        remaining -= take;
                    }
                }
                if n > 0 {
                    this.arm_read_timer(cx);
                }
                std::task::Poll::Ready(Ok(n))
            }
            std::task::Poll::Pending => match this.poll_write_stall(cx) {
                std::task::Poll::Ready(Err(err)) => std::task::Poll::Ready(Err(err)),
                _ => std::task::Poll::Pending,
            },
            std::task::Poll::Ready(Err(err)) => {
                this.write_deadline = None;
                std::task::Poll::Ready(Err(err))
            }
        }
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let this = self.get_mut();
        match std::pin::Pin::new(&mut this.inner).poll_flush(cx) {
            std::task::Poll::Ready(Ok(())) => {
                this.write_deadline = None;
                this.arm_read_timer(cx);
                std::task::Poll::Ready(Ok(()))
            }
            std::task::Poll::Pending => this.poll_write_stall(cx),
            std::task::Poll::Ready(Err(err)) => {
                this.write_deadline = None;
                std::task::Poll::Ready(Err(err))
            }
        }
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let this = self.get_mut();
        match std::pin::Pin::new(&mut this.inner).poll_shutdown(cx) {
            std::task::Poll::Ready(Ok(())) => {
                this.write_deadline = None;
                std::task::Poll::Ready(Ok(()))
            }
            std::task::Poll::Pending => this.poll_write_stall(cx),
            std::task::Poll::Ready(Err(err)) => {
                this.write_deadline = None;
                std::task::Poll::Ready(Err(err))
            }
        }
    }
}

/// A server on all interfaces has no address that a browser can open, such as `http://0.0.0.0:7740`.
fn loopback_url(bind_addr: std::net::SocketAddr) -> Option<String> {
    bind_addr
        .ip()
        .is_unspecified()
        .then(|| format!("http://127.0.0.1:{}", bind_addr.port()))
}

async fn run_login(
    data_dir: &Path,
    server: &str,
    scope: TokenScope,
    label: &str,
    principal: Option<String>,
    timeout_secs: u64,
    no_poll: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut req = serde_json::json!({
        "scope": scope,
        "label": label,
    });
    if let Some(pid) = principal {
        req["principal_id"] = serde_json::json!(pid);
    }
    let started = api_json("POST", server, "/api/auth/device/start", None, Some(req)).await?;
    let device_code = started["device_code"]
        .as_str()
        .ok_or("server omitted device_code")?
        .to_string();
    let user_code = started["user_code"]
        .as_str()
        .ok_or("server omitted user_code")?
        .to_string();

    if no_poll {
        print_json(&started)?;
        return Ok(());
    }

    eprintln!("Approve this login on a human-authenticated session:");
    eprintln!("  postbox approve {user_code} --server {server}");

    let deadline = Instant::now() + Duration::from_secs(timeout_secs.max(1));
    loop {
        if Instant::now() >= deadline {
            return Err("device login timed out waiting for approval".into());
        }
        let polled = api_json(
            "POST",
            server,
            "/api/auth/device/poll",
            None,
            Some(serde_json::json!({ "device_code": device_code })),
        )
        .await?;
        match polled["status"].as_str().unwrap_or("") {
            "pending" => tokio::time::sleep(Duration::from_millis(500)).await,
            "approved" => {
                let token = polled["token"]
                    .as_str()
                    .ok_or("device login approved but token was already consumed")?;
                let issued_scope = polled["scope"].as_str().unwrap_or("agent");
                let saved = save_credentials(data_dir, server, token, issued_scope)?;
                print_json(&serde_json::json!({
                    "status": "approved",
                    "scope": issued_scope,
                    "token_id": polled["token_id"],
                    "credentials_path": saved.display().to_string(),
                }))?;
                return Ok(());
            }
            "denied" => return Err("device login was denied".into()),
            "expired" => return Err("device login expired".into()),
            other => return Err(format!("unexpected device poll status `{other}`").into()),
        }
    }
}

async fn run_approve(
    server: &str,
    bearer: Option<&str>,
    user_code: &str,
    scope: Option<TokenScope>,
    principal: Option<String>,
    yes: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    use std::io::Write;

    let bearer = bearer.ok_or(
        "human bearer token required for approve; pass --token, set POSTBOX_TOKEN, or save matching credentials",
    )?;
    let normalized = user_code.trim().to_ascii_uppercase();
    let pending_path = format!("/api/auth/device/pending/{}", url_encode(&normalized));
    let pending = api_json("GET", server, &pending_path, Some(bearer), None).await?;

    let requested_scope = pending["requested_scope"].as_str().unwrap_or("agent");
    let granted_scope = scope
        .map(|s| s.to_string())
        .unwrap_or_else(|| requested_scope.to_string());
    let label = pending["label"].as_str().unwrap_or("");
    let age_secs = pending["age_secs"].as_u64().unwrap_or(0);

    eprintln!(
        "Pending login {normalized}: requested_scope={requested_scope}, granted_scope={granted_scope}, label={label}, age={age_secs}s"
    );

    if !yes {
        eprint!("Approve this login? [y/N]: ");
        std::io::stderr().flush()?;
        let mut answer = String::new();
        std::io::stdin().read_line(&mut answer)?;
        let trimmed = answer.trim().to_ascii_lowercase();
        if trimmed != "y" && trimmed != "yes" {
            return Err("device login approval cancelled".into());
        }
    }

    let mut payload = serde_json::json!({ "user_code": normalized });
    if let Some(sc) = scope {
        payload["scope"] = serde_json::json!(sc);
    }
    if let Some(pid) = principal {
        payload["principal_id"] = serde_json::json!(pid);
    }
    let out = api_json("POST", server, "/api/auth/device/approve", Some(bearer), Some(payload)).await?;
    print_json(&out)?;
    Ok(())
}

async fn run_peer_cmd(
    action: PeerCmd,
    server: &str,
    bearer: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    let bearer = bearer.ok_or(
        "human bearer token required for peer admin commands; pass --token, set POSTBOX_TOKEN, or save matching credentials",
    )?;
    let (path, payload) = match action {
        PeerCmd::Release { peer } => (
            "/api/peers/release",
            serde_json::json!({ "peer": peer }),
        ),
        PeerCmd::Transfer { peer, principal_id } => (
            "/api/peers/transfer",
            serde_json::json!({ "peer": peer, "principal_id": principal_id }),
        ),
    };
    let out = api_json("POST", server, path, Some(bearer), Some(payload)).await?;
    print_json(&out)?;
    Ok(())
}

async fn run_token_cmd(
    action: TokenCmd,
    data_dir: &Path,
    resolved_creds: Result<(String, Option<String>), String>,
) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        TokenCmd::Bootstrap {
            scope,
            principal,
            label,
            force,
        } => {
            let label = label.trim();
            if label.is_empty() || label.len() > 128 {
                return Err("label must be 1..=128 chars".into());
            }
            ensure_private_dir(data_dir)?;
            let db_path = data_dir.join("postbox.db");
            precreate_private_file(&db_path)?;
            enforce_private_sqlite_permissions(&db_path)?;
            let mut store = Store::open(&db_path, Config::default())?;
            enforce_private_open_sqlite_permissions(&db_path)?;
            let (meta, raw_token) = match scope {
                BootstrapScope::Human => {
                    let principal_id = principal
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("owner");
                    store.bootstrap_human_token(principal_id, label, force, now_secs())?
                }
                BootstrapScope::Agent => {
                    let principal_id = principal
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("local-agent");
                    if principal_id.eq_ignore_ascii_case("owner") {
                        return Err(
                            "agent bootstrap principal must not use the reserved human principal `owner`"
                                .into(),
                        );
                    }
                    store.issue_scoped_token("agent", principal_id, label, now_secs())?
                }
            };
            enforce_private_open_sqlite_permissions(&db_path)?;
            print_json(&serde_json::json!({
                "id": meta.id,
                "token": raw_token,
                "scope": meta.scope,
                "principal_id": meta.principal_id,
                "label": meta.label,
                "created_at": meta.created_at,
            }))?;
        }
        TokenCmd::Create {
            scope,
            label,
            principal,
        } => {
            let (server, bearer) = resolved_creds?;
            let mut body = serde_json::json!({ "scope": scope, "label": label });
            if let Some(p) = principal {
                body["principal_id"] = serde_json::json!(p);
            }
            let out = api_json("POST", &server, "/api/tokens", bearer.as_deref(), Some(body)).await?;
            print_json(&out)?;
        }
        TokenCmd::List => {
            let (server, bearer) = resolved_creds?;
            let out = api_json("GET", &server, "/api/tokens", bearer.as_deref(), None).await?;
            print_json(&out)?;
        }
        TokenCmd::Revoke { id } => {
            let (server, bearer) = resolved_creds?;
            let path = format!("/api/tokens/{}", url_encode(&id));
            let out = api_json("DELETE", &server, &path, bearer.as_deref(), None).await?;
            print_json(&out)?;
        }
    }
    Ok(())
}

async fn run_thread_cmd(
    action: ThreadCmd,
    server: &str,
    bearer: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        ThreadCmd::List(ThreadListArgs { phase }) => {
            let path = match phase {
                Some(p) => format!("/api/threads?phase={}", url_encode(&p)),
                None => "/api/threads".to_string(),
            };
            let out = api_json("GET", server, &path, bearer, None).await?;
            print_json(&out)?;
        }
        ThreadCmd::Show { id } => {
            let list = api_json("GET", server, "/api/threads", bearer, None).await?;
            let found = list
                .as_array()
                .and_then(|arr| {
                    arr.iter().find(|t| {
                        t.get("id").and_then(|v| v.as_str()) == Some(id.as_str())
                            || t.get("slug").and_then(|v| v.as_str()) == Some(id.as_str())
                    })
                })
                .ok_or_else(|| {
                    format!(
                        "thread `{id}` not found; run `postbox thread list` to check the ID or slug"
                    )
                })?;
            print_json(found)?;
        }
        ThreadCmd::Create {
            slug,
            title,
            target,
        } => {
            let body = serde_json::json!({
                "slug": slug,
                "title": title,
                "target": parse_target(&target),
            });
            let out = api_json("POST", server, "/api/threads", bearer, Some(body)).await?;
            print_json(&out)?;
        }
        ThreadCmd::Post { id, body, kind } => {
            let path = format!("/api/threads/{}/messages", url_encode(&id));
            let out = api_json(
                "POST",
                server,
                &path,
                bearer,
                Some(serde_json::json!({ "kind": kind, "body": body })),
            )
            .await?;
            print_json(&out)?;
        }
        ThreadCmd::Claim { id } => {
            let path = format!("/api/threads/{}/command", url_encode(&id));
            let resp = api_json_response(
                "POST",
                server,
                &path,
                bearer,
                Some(serde_json::json!({ "action": "claim" })),
            )
            .await?;
            let out = if resp.status == 409 {
                api_json(
                    "POST",
                    server,
                    &path,
                    bearer,
                    Some(serde_json::json!({ "action": "renew" })),
                )
                .await?
            } else {
                parse_api_json_response("POST", &path, resp)?
            };
            print_json(&out)?;
        }
        ThreadCmd::Renew { id } => {
            let path = format!("/api/threads/{}/command", url_encode(&id));
            let out = api_json(
                "POST",
                server,
                &path,
                bearer,
                Some(serde_json::json!({ "action": "renew" })),
            )
            .await?;
            print_json(&out)?;
        }
        ThreadCmd::Handoff { id, target } => {
            let path = format!("/api/threads/{}/command", url_encode(&id));
            let out = api_json(
                "POST",
                server,
                &path,
                bearer,
                Some(serde_json::json!({
                    "action": "handoff",
                    "next_target": parse_target(&target),
                })),
            )
            .await?;
            print_json(&out)?;
        }
        ThreadCmd::Snooze {
            id,
            wake_at,
            duration,
        } => {
            let wake = match (wake_at, duration) {
                (Some(ts), _) => ts,
                (None, Some(spec)) => now_secs().saturating_add(parse_duration_secs(&spec)?),
                (None, None) => {
                    return Err("provide either --wake-at <unix_secs> or --for <duration>".into());
                }
            };
            let path = format!("/api/threads/{}/command", url_encode(&id));
            let out = api_json(
                "POST",
                server,
                &path,
                bearer,
                Some(serde_json::json!({ "action": "snooze", "wake_at": wake })),
            )
            .await?;
            print_json(&out)?;
        }
        ThreadCmd::Settle { id } => {
            let path = format!("/api/threads/{}/command", url_encode(&id));
            let out = api_json(
                "POST",
                server,
                &path,
                bearer,
                Some(serde_json::json!({ "action": "settle" })),
            )
            .await?;
            print_json(&out)?;
        }
    }
    Ok(())
}

fn is_safe_watch_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

async fn run_ask_human(
    server: &str,
    bearer: Option<&str>,
    title: &str,
    form_path: &Path,
    slug: Option<String>,
    body: Option<String>,
) -> Result<(), Box<dyn std::error::Error>> {
    let raw_form = std::fs::read_to_string(form_path)?;
    let form_json: serde_json::Value =
        serde_json::from_str(&raw_form).map_err(|e| format!("invalid JSON form file: {e}"))?;
    if !form_json.is_object() {
        return Err("invalid JSON form file: top-level value must be a JSON object".into());
    }

    // Verify caller scope before publishing so non-agent tokens (such as human tokens that
    // cannot claim a thread) fail cleanly without leaving an orphan thread behind.
    let me = api_json("GET", server, "/api/me", bearer, None).await?;
    let caller_scope = me["scope"].as_str().unwrap_or("unknown");
    if caller_scope != "agent" {
        return Err(format!(
            "ask-human requires an agent token (caller scope is `{caller_scope}`)"
        )
        .into());
    }

    let thread_slug = slug.unwrap_or_else(|| slugify(title));
    // Publish the interactive `kind: "form"` artifact with atomic server-side thread creation
    // so invalid form schemas or scanner refusals never leave orphan threads behind.
    let published = api_json(
        "POST",
        server,
        "/api/artifacts",
        bearer,
        Some(serde_json::json!({
            "title": title,
            "slug": thread_slug,
            "kind": "form",
            "payload": form_json,
            "create_thread": true,
            "thread_slug": thread_slug,
            "private": true,
        })),
    )
    .await?;
    let artifact_id = published["artifact"]["id"]
        .as_str()
        .ok_or("server omitted artifact id")?
        .to_string();
    let tid = published["artifact"]["thread_id"]
        .as_str()
        .ok_or("server omitted thread id")?
        .to_string();
    let event_seq = published["event_seq"]
        .as_u64()
        .ok_or("server omitted event_seq")?;

    if let Some(summary_body) = body {
        let msg_path = format!("/api/threads/{}/messages", url_encode(&tid));
        let _ = api_json(
            "POST",
            server,
            &msg_path,
            bearer,
            Some(serde_json::json!({ "kind": "summary", "body": summary_body })),
        )
        .await?;
    }

    let cmd_path = format!("/api/threads/{}/command", url_encode(&tid));
    let _ = api_json(
        "POST",
        server,
        &cmd_path,
        bearer,
        Some(serde_json::json!({ "action": "claim" })),
    )
    .await?;
    let asked = api_json(
        "POST",
        server,
        &cmd_path,
        bearer,
        Some(serde_json::json!({ "action": "ask_human" })),
    )
    .await?;

    let web_ui_url = format!("{}/a/{}", server.trim_end_matches('/'), url_encode(&artifact_id));
    let safe_peer_flag = crate::client::resolve_cli_peer(None)
        .filter(|p| is_safe_peer_flag(p))
        .map(|p| format!(" --as-peer {p}"))
        .unwrap_or_default();
    let watch_command = if is_safe_watch_id(&artifact_id) {
        Some(format!(
            "postbox watch --artifact {artifact_id} --since {event_seq}{safe_peer_flag} --once"
        ))
    } else if is_safe_watch_id(&tid) {
        Some(format!(
            "postbox watch --thread {tid} --since {event_seq}{safe_peer_flag} --once"
        ))
    } else {
        None
    };

    let mut out = serde_json::json!({
        "thread_id": tid,
        "artifact_id": artifact_id,
        "slug": thread_slug,
        "title": title,
        "event_seq": event_seq,
        "thread_gate": "pending_human_approval",
        "web_ui_url": web_ui_url,
        "state": asked["next"]["state"],
    });
    if let Some(cmd) = watch_command {
        out["watch_command"] = serde_json::json!(cmd);
    }
    print_json(&out)?;
    Ok(())
}

fn is_safe_peer_flag(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'@' | b':' | b'-'))
}

#[cfg(test)]
mod tests {
    use super::{
        ArmedDeadline, BUSY_503_BODY, BodyFraming, ChunkedDecodeState,
        MAX_HTTP_BODY_TOTAL_DURATION, RespHeaderKind, ServeDirLock, find_http_header_end,
        is_safe_peer_flag, is_safe_watch_id, loopback_url, parse_request_headers,
        parse_response_headers,
    };
    use std::time::Duration;

    #[cfg(unix)]
    #[test]
    fn serve_dir_lock_enforces_exclusive_0600_owner_and_refuses_symlinks() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let lock1 = ServeDirLock::acquire(dir.path()).unwrap();
        let lock_path = dir.path().join("serve.lock");
        let mode = std::fs::metadata(&lock_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "serve.lock must have 0600 permissions");

        let err = ServeDirLock::acquire(dir.path()).err().unwrap();
        assert!(
            err.contains("already owns data directory"),
            "second lock must fail with owner error, got: {err}"
        );

        drop(lock1);
        let lock2 = ServeDirLock::acquire(dir.path()).unwrap();
        drop(lock2);

        // Symlink lock path must be rejected via O_NOFOLLOW.
        let sym_dir = tempfile::tempdir().unwrap();
        let outside = dir.path().join("target.txt");
        std::fs::write(&outside, b"x").unwrap();
        std::os::unix::fs::symlink(&outside, sym_dir.path().join("serve.lock")).unwrap();
        let sym_err = ServeDirLock::acquire(sym_dir.path()).err().unwrap();
        assert!(
            sym_err.contains("symlink"),
            "symlink serve.lock must fail closed, got: {sym_err}"
        );
    }

    #[test]
    fn only_a_server_on_all_interfaces_needs_another_address() {
        let url = |addr: &str| loopback_url(addr.parse().expect("socket address"));
        assert_eq!(url("0.0.0.0:7740").as_deref(), Some("http://127.0.0.1:7740"));
        assert_eq!(url("[::]:7741").as_deref(), Some("http://127.0.0.1:7741"));
        assert_eq!(url("127.0.0.1:7740"), None);
        assert_eq!(url("192.168.1.10:7740"), None);
    }

    #[test]
    fn http_header_end_and_framing_helpers_work_cleanly() {
        assert_eq!(
            find_http_header_end(b"GET / HTTP/1.1\r\nHost: x\r\n\r\nextra"),
            Some(27)
        );
        assert_eq!(find_http_header_end(b"GET / HTTP/1.1\n\nextra"), Some(16));
        assert_eq!(find_http_header_end(b"GET / HTTP/1.1\r\nHost: x\r\n"), None);

        let (is_head, is_large_upload, framing) =
            parse_request_headers(b"POST /api/auth/login HTTP/1.1\r\nContent-Length: 16\r\n\r\n");
        assert!(!is_head);
        assert!(!is_large_upload);
        assert_eq!(framing, Some(BodyFraming::ContentLength { remaining: 16 }));

        let (is_head, is_large_upload, framing) = parse_request_headers(
            b"PUT /api/blobs/abc HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n",
        );
        assert!(!is_head);
        assert!(is_large_upload);
        assert!(matches!(framing, Some(BodyFraming::Chunked(_))));

        let mut dec = ChunkedDecodeState::new();
        assert_eq!(dec.feed(b"5\r\nhello\r\n0\r\n\r\nnext"), Ok((15, true)));

        assert!(!BUSY_503_BODY.is_empty());
        assert!(is_safe_watch_id("art-01_ABC"));
        assert!(!is_safe_watch_id("../bad"));
        assert!(is_safe_peer_flag("worker-1@host:0"));
        assert!(!is_safe_peer_flag("-evil-flag"));
        assert!(!is_safe_peer_flag("bad peer"));
    }

    #[test]
    fn r2_l1_sse_detection_requires_200_content_type_and_body_cap_matches_upload() {
        assert_eq!(MAX_HTTP_BODY_TOTAL_DURATION, Duration::from_secs(900));

        let redirect = b"HTTP/1.1 307 Temporary Redirect\r\nLocation: /a/cap/text/event-stream/\r\nContent-Length: 0\r\n\r\n";
        assert!(
            !matches!(parse_response_headers(redirect, false), RespHeaderKind::Streaming),
            "307 Location containing text/event-stream must not enter Streaming"
        );

        let non_ct_header = b"HTTP/1.1 200 OK\r\nX-Debug: text/event-stream\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n";
        assert!(
            !matches!(parse_response_headers(non_ct_header, false), RespHeaderKind::Streaming),
            "non-Content-Type header containing text/event-stream must not enter Streaming"
        );

        let non_200_sse = b"HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/event-stream\r\nContent-Length: 0\r\n\r\n";
        assert!(
            !matches!(parse_response_headers(non_200_sse, false), RespHeaderKind::Streaming),
            "non-200 status with text/event-stream must not enter Streaming"
        );

        let real_sse = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nTransfer-Encoding: chunked\r\n\r\n";
        assert!(matches!(
            parse_response_headers(real_sse, false),
            RespHeaderKind::Streaming
        ));
    }

    #[tokio::test]
    async fn q16_armed_deadline_fires_once_per_expiry_until_reset() {
        let mut deadline = ArmedDeadline::new(Duration::from_secs(60));
        let waker = std::task::Waker::noop();
        let mut cx = std::task::Context::from_waker(waker);

        assert!(!deadline.arm_once(&mut cx), "must not fire before timeout");
        deadline.reset(Duration::ZERO);
        deadline.sleep.as_mut().await;
        assert!(deadline.arm_once(&mut cx), "must fire once when expired");
        assert!(!deadline.arm_once(&mut cx), "must not re-fire and spin before reset");
        assert!(!deadline.arm_once(&mut cx), "must stay suppressed until reset");
        assert!(deadline.poll_expired(&mut cx), "poll_expired still reports TimedOut on read");

        deadline.reset(Duration::from_secs(60));
        assert!(!deadline.arm_once(&mut cx), "reset clears fired state");
        deadline.reset(Duration::ZERO);
        deadline.sleep.as_mut().await;
        assert!(deadline.arm_once(&mut cx), "fires once again after reset expires");
        assert!(!deadline.arm_once(&mut cx), "suppressed again after second firing");
    }
}
