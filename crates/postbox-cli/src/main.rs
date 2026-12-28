//! Single-binary Postbox CLI and daemon (`postbox`).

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
use postbox_server::{now_secs, router, serve_unix_socket, unix_rpc_call, AppState, ServerMode};
use postbox_store::Store;

use crate::client::{
    api_json, enforce_private_open_sqlite_permissions, enforce_private_sqlite_permissions,
    ensure_private_dir, parse_duration_secs, precreate_private_file, resolve_server,
    resolve_token, save_credentials, url_encode,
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
    /// Claim a waiting_agent thread as the authenticated agent.
    Claim { id: String },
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
    let server_url = resolve_server(cli.server.as_deref(), &data_dir);
    let bearer = resolve_token(cli.token.as_deref(), &data_dir);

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
            let target_server = server
                .map(|s| s.trim_end_matches('/').to_string())
                .unwrap_or(server_url);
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
            run_token_cmd(action, &data_dir, &server_url, bearer.as_deref()).await?;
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
        Cmd::Thread { list, action } => {
            // A blanket conflict with subcommands would also reject global flags here.
            if list.phase.is_some() && action.is_some() {
                clap::Error::raw(
                    clap::error::ErrorKind::ArgumentConflict,
                    "Use --phase with `postbox threads` or after `postbox thread list`.\n",
                )
                .exit();
            }
            let action = action.unwrap_or(ThreadCmd::List(list));
            run_thread_cmd(action, &server_url, bearer.as_deref()).await?;
        }
        Cmd::Search { query, limit } => {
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
            run_check(&server_url, bearer.as_deref(), &id, file.as_deref()).await?;
        }
        Cmd::Trash { action } => {
            run_trash_cmd(action, &server_url, bearer.as_deref()).await?;
        }
        Cmd::Backup { dest_path } => {
            run_backup(&data_dir, &dest_path)?;
        }
        Cmd::Watch(opts) => {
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
    let bind_addr = if force_loopback && mode == ServeMode::Local {
        format!("127.0.0.1:{}", addr.rsplit(':').next().unwrap_or("7740"))
    } else {
        addr
    };
    let db_path = data_dir.join("postbox.db");
    precreate_private_file(&db_path)?;
    enforce_private_sqlite_permissions(&db_path)?;
    let store = Store::open(&db_path, Config::default())?;
    enforce_private_open_sqlite_permissions(&db_path)?;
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

    let active_unix_socket = match mode {
        ServeMode::Local => Some(explicit_unix_socket.unwrap_or_else(|| data_dir.join("local.sock"))),
        ServeMode::Hub => explicit_unix_socket,
    };

    if let Some(ref unix_path) = active_unix_socket {
        let unix_state = Arc::clone(&state);
        let sock = unix_path.clone();
        tokio::spawn(async move {
            if let Err(e) = serve_unix_socket(unix_state, sock).await {
                tracing::error!("unix socket error: {e}");
            }
        });
    }

    let listener = tokio::net::TcpListener::bind(&bind_addr).await?;
    let bind_addr = listener.local_addr()?;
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
    axum::serve(
        listener,
        router(state).into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .await?;
    Ok(())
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

    let normalized = user_code.trim().to_ascii_uppercase();
    let pending_path = format!("/api/auth/device/pending/{}", url_encode(&normalized));
    let pending = api_json("GET", server, &pending_path, bearer, None).await?;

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
    let out = api_json("POST", server, "/api/auth/device/approve", bearer, Some(payload)).await?;
    print_json(&out)?;
    Ok(())
}

async fn run_token_cmd(
    action: TokenCmd,
    data_dir: &Path,
    server: &str,
    bearer: Option<&str>,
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
            let mut body = serde_json::json!({ "scope": scope, "label": label });
            if let Some(p) = principal {
                body["principal_id"] = serde_json::json!(p);
            }
            let out = api_json("POST", server, "/api/tokens", bearer, Some(body)).await?;
            print_json(&out)?;
        }
        TokenCmd::List => {
            let out = api_json("GET", server, "/api/tokens", bearer, None).await?;
            print_json(&out)?;
        }
        TokenCmd::Revoke { id } => {
            let path = format!("/api/tokens/{}", url_encode(&id));
            let out = api_json("DELETE", server, &path, bearer, None).await?;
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
            let out = api_json(
                "POST",
                server,
                &path,
                bearer,
                Some(serde_json::json!({ "action": "claim" })),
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

    let thread_slug = slug.unwrap_or_else(|| slugify(title));
    let created = api_json(
        "POST",
        server,
        "/api/threads",
        bearer,
        Some(serde_json::json!({
            "slug": thread_slug,
            "title": title,
        })),
    )
    .await?;
    let tid = created["id"]
        .as_str()
        .ok_or("server omitted thread id")?
        .to_string();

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

    let msg_path = format!("/api/threads/{}/messages", url_encode(&tid));
    let _ = api_json(
        "POST",
        server,
        &msg_path,
        bearer,
        Some(serde_json::json!({
            "kind": "form",
            "body": serde_json::to_string(&form_json)?,
        })),
    )
    .await?;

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

    print_json(&serde_json::json!({
        "thread_id": tid,
        "slug": thread_slug,
        "title": title,
        "state": asked["next"]["state"],
    }))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::loopback_url;

    #[test]
    fn only_a_server_on_all_interfaces_needs_another_address() {
        let url = |addr: &str| loopback_url(addr.parse().expect("socket address"));
        assert_eq!(url("0.0.0.0:7740").as_deref(), Some("http://127.0.0.1:7740"));
        assert_eq!(url("[::]:7741").as_deref(), Some("http://127.0.0.1:7741"));
        assert_eq!(url("127.0.0.1:7740"), None);
        assert_eq!(url("192.168.1.10:7740"), None);
    }
}
