//! CLI admin password management: set, remove and status.
//!
//! Passwords are never accepted as command-line arguments. Input is read either from an
//! interactive Unix terminal with echo disabled (via `rustix::termios` and signal-safe
//! restoration) or from a bounded single line on standard input with `--password-stdin`.

use std::io::{self, BufRead, Read};
use std::path::{Path, PathBuf};

use clap::Subcommand;
use postbox_core::Config;
use postbox_server::now_secs;
use postbox_store::auth_settings::{
    hash_password, validate_new_password, MAX_PASSWORD_LEN, MIN_PASSWORD_LEN,
};
use postbox_store::Store;

use crate::client::{
    api_json, enforce_private_open_sqlite_permissions, enforce_private_sqlite_permissions,
    ensure_private_dir, load_credentials, load_credentials_file, precreate_private_file,
    servers_match, SavedCredentials, DEFAULT_SERVER_URL,
};

/// Upper bound for `--password-stdin` reads so an unbounded stream cannot exhaust memory.
const MAX_STDIN_PASSWORD_BYTES: u64 = (MAX_PASSWORD_LEN as u64) + 64;

#[derive(Subcommand)]
pub enum PasswordCmd {
    /// Set or change the admin password without passing secrets on the command line.
    Set {
        /// Read the new password from standard input (one line, trailing newline removed).
        #[arg(long)]
        password_stdin: bool,
        /// Write the password hash directly to the local SQLite database in `--data-dir`.
        #[arg(long)]
        local_db: bool,
        /// With `--local-db`, revoke all active human sessions after writing the password.
        #[arg(long, requires = "local_db")]
        revoke_sessions: bool,
    },
    /// Remove the stored password. Remote removal requires a human token and the current password.
    Remove {
        /// Remove the password directly from this existing SQLite database as its file owner.
        #[arg(long, value_name = "PATH", conflicts_with_all = ["password_stdin", "server", "token"])]
        local_db: Option<PathBuf>,
        /// Read the current password from one line of standard input.
        #[arg(long)]
        password_stdin: bool,
    },
    /// Show whether an admin password is configured on the server (human-only).
    Status,
}

/// Closed execution target for `postbox password set`.
#[derive(Debug, Clone, PartialEq, Eq)]
enum PasswordSetTarget {
    RemoteHttp {
        server: String,
        token: String,
    },
    LocalDb {
        data_dir: PathBuf,
        revoke_sessions: bool,
    },
}

/// Closed secret input source for `postbox password set`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PasswordInputSource {
    Stdin,
    InteractiveTty,
}

fn non_empty_trimmed(s: Option<&str>) -> Option<String> {
    s.map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

fn env_non_empty(env_lookup: &impl Fn(&str) -> Option<String>, key: &str) -> Option<String> {
    env_lookup(key)
        .as_deref()
        .and_then(|v| non_empty_trimmed(Some(v)))
}

fn xdg_config_postbox_dir(env_lookup: &impl Fn(&str) -> Option<String>) -> Option<PathBuf> {
    if let Some(xdg) = env_non_empty(env_lookup, "XDG_CONFIG_HOME") {
        return Some(PathBuf::from(xdg).join("postbox"));
    }
    env_non_empty(env_lookup, "HOME").map(|home| PathBuf::from(home).join(".config/postbox"))
}

fn is_human_creds(creds: &SavedCredentials) -> bool {
    !creds.token.trim().is_empty()
        && creds
            .scope
            .as_deref()
            .is_none_or(|scope| scope.eq_ignore_ascii_case("human"))
}

/// Resolve the server URL and bearer token for human-only password commands.
///
/// Explicit `--token` and `POSTBOX_TOKEN` always take precedence. When an explicit server URL is
/// configured without an explicit token, saved credentials are auto-loaded only if their saved
/// server URL matches that target server so tokens never leak across servers.
pub fn resolve_human_credentials(
    server_flag: Option<&str>,
    token_flag: Option<&str>,
    data_dir: &Path,
    explicit_data_dir: bool,
) -> Result<(String, Option<String>), String> {
    resolve_human_credentials_from(
        server_flag,
        token_flag,
        data_dir,
        explicit_data_dir,
        |key| std::env::var(key).ok(),
    )
}

fn resolve_human_credentials_from(
    server_flag: Option<&str>,
    token_flag: Option<&str>,
    data_dir: &Path,
    explicit_data_dir: bool,
    env_lookup: impl Fn(&str) -> Option<String>,
) -> Result<(String, Option<String>), String> {
    let explicit_server = non_empty_trimmed(server_flag)
        .or_else(|| env_non_empty(&env_lookup, "POSTBOX_SERVER"))
        .or_else(|| env_non_empty(&env_lookup, "POSTBOX_URL"));
    let explicit_token =
        non_empty_trimmed(token_flag).or_else(|| env_non_empty(&env_lookup, "POSTBOX_TOKEN"));

    if let (Some(server), Some(tok)) = (&explicit_server, &explicit_token) {
        return Ok((server.trim_end_matches('/').to_string(), Some(tok.clone())));
    }

    let primary_creds = load_credentials(data_dir)?;
    let data_dir_owner = load_credentials_file(&data_dir.join("owner-credentials.json"))?;
    if let Some(tok) = explicit_token {
        let mut xdg_server = None;
        if !explicit_data_dir
            && let Some(cfg_dir) = xdg_config_postbox_dir(&env_lookup)
        {
            for name in ["owner-credentials.json", "credentials.json"] {
                if let Some(creds) = load_credentials_file(&cfg_dir.join(name))? {
                    xdg_server = Some(creds.server);
                    break;
                }
            }
        }
        let server = explicit_server
            .or_else(|| primary_creds.map(|c| c.server))
            .or_else(|| data_dir_owner.map(|c| c.server))
            .or(xdg_server)
            .unwrap_or_else(|| DEFAULT_SERVER_URL.to_string());
        return Ok((server.trim_end_matches('/').to_string(), Some(tok)));
    }

    let matches_target = |creds: &SavedCredentials| -> bool {
        explicit_server
            .as_deref()
            .is_none_or(|target| servers_match(&creds.server, target))
    };

    let mut chosen: Option<SavedCredentials> = None;
    if let Some(ref creds) = primary_creds
        && matches_target(creds)
        && is_human_creds(creds)
    {
        chosen = Some(creds.clone());
    }
    if chosen.is_none()
        && let Some(owner) = data_dir_owner
        && matches_target(&owner)
        && is_human_creds(&owner)
    {
        chosen = Some(owner);
    }
    if chosen.is_none()
        && !explicit_data_dir
        && let Some(cfg_dir) = xdg_config_postbox_dir(&env_lookup)
    {
        for name in ["owner-credentials.json", "credentials.json"] {
            if let Some(candidate) = load_credentials_file(&cfg_dir.join(name))?
                && matches_target(&candidate)
                && is_human_creds(&candidate)
            {
                chosen = Some(candidate);
                break;
            }
        }
    }
    // Keep non-human credentials for the matching server so the server returns a clear 403 error.
    if chosen.is_none()
        && let Some(creds) = primary_creds
        && matches_target(&creds)
    {
        chosen = Some(creds);
    }

    let server = explicit_server
        .or_else(|| chosen.as_ref().map(|c| c.server.clone()))
        .unwrap_or_else(|| DEFAULT_SERVER_URL.to_string());
    let token = chosen.map(|c| c.token);
    Ok((server.trim_end_matches('/').to_string(), token))
}

/// Read one bounded password line from stdin, stripping only a single trailing `\r\n` or `\n`.
fn parse_single_password_line(reader: impl Read) -> Result<String, String> {
    let mut raw = Vec::new();
    reader
        .take(MAX_STDIN_PASSWORD_BYTES)
        .read_to_end(&mut raw)
        .map_err(|e| format!("failed to read password from stdin: {e}"))?;
    if raw.is_empty() {
        return Err("password input is empty".into());
    }
    let (first_line, rest) = match raw.iter().position(|&b| b == b'\n') {
        Some(pos) => (&raw[..pos], &raw[pos + 1..]),
        None => (raw.as_slice(), &[][..]),
    };
    let first_line = first_line.strip_suffix(b"\r").unwrap_or(first_line);
    if first_line.len() > MAX_PASSWORD_LEN {
        return Err(format!(
            "password must be between {MIN_PASSWORD_LEN} and {MAX_PASSWORD_LEN} bytes"
        ));
    }
    if rest.iter().any(|b| !b.is_ascii_whitespace()) {
        return Err("expected a single password line on stdin".into());
    }
    let line = std::str::from_utf8(first_line)
        .map_err(|_| "password input must be valid UTF-8".to_string())?
        .to_string();
    validate_new_password(&line).map_err(|e| e.to_string())?;
    Ok(line)
}

/// Read one line from a TTY stream with bounded memory; returns `Ok(None)` on immediate EOF (Ctrl-D).
#[cfg_attr(not(unix), allow(dead_code))]
fn read_bounded_tty_line(mut reader: impl BufRead) -> Result<Option<String>, String> {
    let mut buf = Vec::with_capacity(64);
    let mut total_line_bytes = 0usize;
    let cap = MAX_PASSWORD_LEN + 4;
    loop {
        let available = reader
            .fill_buf()
            .map_err(|e| format!("failed to read password: {e}"))?;
        if available.is_empty() {
            if total_line_bytes == 0 {
                return Ok(None);
            }
            break;
        }
        let (consume, found_nl) = match available.iter().position(|&b| b == b'\n') {
            Some(pos) => (pos + 1, true),
            None => (available.len(), false),
        };
        let chunk = &available[..consume];
        total_line_bytes = total_line_bytes.saturating_add(chunk.len());
        if buf.len() < cap {
            let take_n = (cap - buf.len()).min(chunk.len());
            buf.extend_from_slice(&chunk[..take_n]);
        }
        reader.consume(consume);
        if found_nl {
            break;
        }
    }
    if buf.ends_with(b"\n") {
        buf.pop();
        if buf.ends_with(b"\r") {
            buf.pop();
        }
    }
    let text =
        String::from_utf8(buf).map_err(|_| "password input must be valid UTF-8".to_string())?;
    Ok(Some(text))
}

#[cfg(unix)]
struct TerminalEchoGuard {
    original: rustix::termios::Termios,
}

#[cfg(unix)]
impl TerminalEchoGuard {
    fn disable() -> Result<Self, String> {
        use rustix::termios::{tcgetattr, tcsetattr, LocalModes, OptionalActions};
        use std::os::fd::AsFd;

        let stdin = io::stdin();
        let fd = stdin.as_fd();
        let original = tcgetattr(fd).map_err(|e| format!("failed to read terminal mode: {e}"))?;
        let mut hidden = original.clone();
        hidden.local_modes.remove(LocalModes::ECHO);
        tcsetattr(fd, OptionalActions::Now, &hidden)
            .map_err(|e| format!("failed to disable terminal echo: {e}"))?;
        Ok(Self { original })
    }
}

#[cfg(unix)]
impl Drop for TerminalEchoGuard {
    fn drop(&mut self) {
        use std::os::fd::AsFd;
        let stdin = io::stdin();
        let _ = rustix::termios::tcsetattr(
            stdin.as_fd(),
            rustix::termios::OptionalActions::Now,
            &self.original,
        );
    }
}

#[cfg(unix)]
async fn prompt_secret_tty(prompt: &str) -> Result<String, String> {
    use std::io::{IsTerminal, Write};
    use tokio::signal::unix::{signal, SignalKind};

    if !io::stdin().is_terminal() {
        return Err(
            "interactive terminal required; pipe a single-line password with --password-stdin"
                .into(),
        );
    }

    // Install SIGINT and SIGTERM handlers before turning off ECHO so Ctrl-C always restores
    // terminal modes instead of terminating the process with `-echo` left stuck on the TTY.
    let mut sigint = signal(SignalKind::interrupt())
        .map_err(|e| format!("failed to register SIGINT handler: {e}"))?;
    let mut sigterm = signal(SignalKind::terminate())
        .map_err(|e| format!("failed to register SIGTERM handler: {e}"))?;

    let guard = TerminalEchoGuard::disable()?;
    {
        let mut stderr = io::stderr();
        write!(stderr, "{prompt}").map_err(|e| format!("failed to write prompt: {e}"))?;
        stderr
            .flush()
            .map_err(|e| format!("failed to flush prompt: {e}"))?;
    }

    let read_task = tokio::task::spawn_blocking(|| {
        let stdin = io::stdin();
        read_bounded_tty_line(stdin.lock())
    });

    tokio::select! {
        res = read_task => {
            drop(guard);
            let _ = writeln!(io::stderr());
            let maybe_line = res.map_err(|_| "password input task failed".to_string())??;
            maybe_line.ok_or_else(|| "password input aborted (EOF)".to_string())
        }
        _ = sigint.recv() => {
            drop(guard);
            let mut stderr = io::stderr();
            let _ = writeln!(stderr, "\npassword input cancelled");
            let _ = stderr.flush();
            std::process::exit(130);
        }
        _ = sigterm.recv() => {
            drop(guard);
            let mut stderr = io::stderr();
            let _ = writeln!(stderr, "\npassword input cancelled");
            let _ = stderr.flush();
            std::process::exit(143);
        }
    }
}

#[cfg(not(unix))]
async fn prompt_secret_tty(_prompt: &str) -> Result<String, String> {
    Err(
        "interactive hidden password prompts require Unix termios; pipe a single-line password with --password-stdin"
            .into(),
    )
}

async fn read_confirmed_new_password(source: PasswordInputSource) -> Result<String, String> {
    match source {
        PasswordInputSource::Stdin => parse_single_password_line(io::stdin().lock()),
        PasswordInputSource::InteractiveTty => {
            let first = prompt_secret_tty("New password: ").await?;
            validate_new_password(&first).map_err(|e| e.to_string())?;
            let confirm = prompt_secret_tty("Confirm new password: ").await?;
            if first != confirm {
                return Err("passwords do not match".into());
            }
            Ok(first)
        }
    }
}

pub async fn run_password_cmd(
    action: PasswordCmd,
    server_flag: Option<&str>,
    token_flag: Option<&str>,
    data_dir: &Path,
    explicit_data_dir: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    match action {
        PasswordCmd::Remove { local_db, password_stdin } => {
            if let Some(path) = local_db {
                postbox_store::auth_settings::clear_password_hash_local(&path)?;
                println!("{}", serde_json::json!({ "ok": true, "mode": "local_db", "configured": false }));
                return Ok(());
            }
            let (server, bearer) =
                resolve_human_credentials(server_flag, token_flag, data_dir, explicit_data_dir)?;
            let token = bearer.ok_or("Password removal requires a human token. Set POSTBOX_TOKEN or save human credentials.")?;
            run_password_remove_remote(&server, &token, password_stdin).await
        }
        PasswordCmd::Status => {
            let (server, bearer) =
                resolve_human_credentials(server_flag, token_flag, data_dir, explicit_data_dir)?;
            let token = bearer.ok_or(
                "human bearer token required; pass --token, set POSTBOX_TOKEN, or save matching human credentials",
            )?;
            let out = api_json(
                "GET",
                &server,
                "/api/auth/password/status",
                Some(&token),
                None,
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&out)?);
            Ok(())
        }
        PasswordCmd::Set {
            password_stdin,
            local_db,
            revoke_sessions,
        } => {
            let source = if password_stdin {
                PasswordInputSource::Stdin
            } else {
                PasswordInputSource::InteractiveTty
            };
            let target = if local_db {
                PasswordSetTarget::LocalDb {
                    data_dir: data_dir.to_path_buf(),
                    revoke_sessions,
                }
            } else {
                let (server, bearer) = resolve_human_credentials(
                    server_flag,
                    token_flag,
                    data_dir,
                    explicit_data_dir,
                )?;
                let token = bearer.ok_or(
                    "human bearer token required; pass --token, set POSTBOX_TOKEN, or run with --local-db --data-dir <dir>",
                )?;
                PasswordSetTarget::RemoteHttp { server, token }
            };

            match target {
                PasswordSetTarget::LocalDb {
                    data_dir,
                    revoke_sessions,
                } => run_password_set_local(&data_dir, revoke_sessions, source).await,
                PasswordSetTarget::RemoteHttp { server, token } => {
                    run_password_set_remote(&server, &token, source).await
                }
            }
        }
    }
}

async fn run_password_remove_remote(
    server: &str,
    token: &str,
    password_stdin: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let status = api_json("GET", server, "/api/auth/password/status", Some(token), None).await?;
    if status["can_remove_password"] != true {
        return Err("This server does not permit password removal. Check the password source and LAN settings.".into());
    }
    let current = if password_stdin {
        parse_single_password_line(io::stdin().lock())?
    } else {
        prompt_secret_tty("Current password: ").await?
    };
    let out = api_json(
        "POST",
        server,
        "/api/auth/password/remove",
        Some(token),
        Some(serde_json::json!({ "current_password": current })),
    ).await?;
    println!("{}", serde_json::to_string_pretty(&out)?);
    Ok(())
}

async fn run_password_set_local(
    data_dir: &Path,
    revoke_sessions: bool,
    source: PasswordInputSource,
) -> Result<(), Box<dyn std::error::Error>> {
    let new_password = read_confirmed_new_password(source).await?;
    let encoded_hash = hash_password(&new_password)?;
    ensure_private_dir(data_dir)?;
    let db_path = data_dir.join("postbox.db");
    precreate_private_file(&db_path)?;
    enforce_private_sqlite_permissions(&db_path)?;
    let now = now_secs();
    let mut store = Store::open(&db_path, Config::default())?;
    enforce_private_open_sqlite_permissions(&db_path)?;
    let (updated_at, revoked_sessions) =
        store.store_password_hash_local_atomic(&encoded_hash, revoke_sessions, now)?;
    enforce_private_open_sqlite_permissions(&db_path)?;
    let restart_required = revoke_sessions || revoked_sessions > 0;
    if restart_required {
        eprintln!(
            "Warning: a running Postbox server keeps the event streams that are already open. Restart the Postbox server to close them."
        );
    }
    if revoked_sessions > 0 && !revoke_sessions {
        eprintln!(
            "Warning: this database was open on the LAN without a password. Human tokens from that time still work. Run the command again with --revoke-sessions to end them."
        );
    }
    println!(
        "{}",
        serde_json::to_string_pretty(&serde_json::json!({
            "ok": true,
            "mode": "local_db",
            "database": db_path.display().to_string(),
            "configured": true,
            "is_default_password": false,
            "updated_at": updated_at,
            "revoked_sessions": revoked_sessions,
            "restart_required": restart_required,
        }))?
    );
    Ok(())
}

async fn run_password_set_remote(
    server: &str,
    token: &str,
    source: PasswordInputSource,
) -> Result<(), Box<dyn std::error::Error>> {
    let status = api_json(
        "GET",
        server,
        "/api/auth/password/status",
        Some(token),
        None,
    )
    .await?;
    let configured = status["configured"]
        .as_bool()
        .unwrap_or_else(|| !status["is_default_password"].as_bool().unwrap_or(false));

    let current_password = if configured {
        match source {
            PasswordInputSource::Stdin => {
                return Err(
                    "remote server already has an admin password configured; run interactively without --password-stdin to rotate it, or pass --local-db on the server host"
                        .into(),
                );
            }
            PasswordInputSource::InteractiveTty => {
                let current = prompt_secret_tty("Current password: ").await?;
                if current.is_empty() {
                    return Err("current password must not be empty".into());
                }
                Some(current)
            }
        }
    } else {
        None
    };

    let new_password = read_confirmed_new_password(source).await?;
    let mut payload = serde_json::json!({ "new_password": new_password });
    if let Some(current) = current_password {
        payload["current_password"] = serde_json::json!(current);
    }

    let out = api_json(
        "POST",
        server,
        "/api/auth/password",
        Some(token),
        Some(payload),
    )
    .await?;
    println!("{}", serde_json::to_string_pretty(&out)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn parse_single_password_line_handles_newlines_spaces_bounds_and_unbounded_streams() {
        assert_eq!(
            parse_single_password_line(Cursor::new("secret-pass\n")).unwrap(),
            "secret-pass"
        );
        assert_eq!(
            parse_single_password_line(Cursor::new("secret pass with spaces \r\n")).unwrap(),
            "secret pass with spaces "
        );
        assert_eq!(
            parse_single_password_line(Cursor::new("no-trailing-newline")).unwrap(),
            "no-trailing-newline"
        );
        assert!(parse_single_password_line(Cursor::new("")).is_err());
        assert!(parse_single_password_line(Cursor::new("short\n")).is_err());
        assert!(parse_single_password_line(Cursor::new("line1-valid\nline2-extra\n")).is_err());
        let too_long = format!("{}\n", "x".repeat(257));
        assert!(parse_single_password_line(Cursor::new(too_long)).is_err());

        // Infinite stream must terminate immediately under Read::take bound.
        let unbounded_err = parse_single_password_line(std::io::repeat(b'a')).unwrap_err();
        assert!(unbounded_err.contains("between 6 and 256 bytes"));
    }

    #[test]
    fn read_bounded_tty_line_handles_eof_and_bounds() {
        assert_eq!(read_bounded_tty_line(Cursor::new("")).unwrap(), None);
        assert_eq!(
            read_bounded_tty_line(Cursor::new("secret-1\r\n")).unwrap().as_deref(),
            Some("secret-1")
        );
        let overlong = format!("{}\nnext-line\n", "a".repeat(1024));
        let mut cursor = Cursor::new(overlong);
        let line = read_bounded_tty_line(&mut cursor).unwrap().unwrap();
        assert!(line.len() > MAX_PASSWORD_LEN);
        assert!(line.len() <= MAX_PASSWORD_LEN + 4);
        // Remainder of overlong line was drained cleanly up to `\n`.
        let next = read_bounded_tty_line(&mut cursor).unwrap().unwrap();
        assert_eq!(next, "next-line");
    }

    fn write_private_test_creds(path: &Path, body: serde_json::Value) {
        std::fs::write(path, body.to_string()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
    }

    #[test]
    fn resolve_human_credentials_prefers_owner_file_over_agent_credentials() {
        let dir = tempfile::tempdir().unwrap();
        write_private_test_creds(
            &dir.path().join("credentials.json"),
            serde_json::json!({
                "server": "http://127.0.0.1:7740",
                "token": "pbx_agent_tok",
                "scope": "agent"
            }),
        );
        write_private_test_creds(
            &dir.path().join("owner-credentials.json"),
            serde_json::json!({
                "server": "https://hub.example.test",
                "token": "pbx_human_tok",
                "scope": "human"
            }),
        );

        let (srv, tok) =
            resolve_human_credentials_from(None, None, dir.path(), true, |_| None).unwrap();
        assert_eq!(srv, "https://hub.example.test");
        assert_eq!(tok.as_deref(), Some("pbx_human_tok"));

        // Explicit token flag always wins.
        let (srv2, tok2) = resolve_human_credentials_from(
            Some("http://127.0.0.1:9000/"),
            Some("pbx_explicit"),
            dir.path(),
            true,
            |_| None,
        )
        .unwrap();
        assert_eq!(srv2, "http://127.0.0.1:9000");
        assert_eq!(tok2.as_deref(), Some("pbx_explicit"));
    }

    #[test]
    fn resolve_human_credentials_blocks_cross_server_token_leak_and_empty_tokens() {
        let dir = tempfile::tempdir().unwrap();
        write_private_test_creds(
            &dir.path().join("credentials.json"),
            serde_json::json!({
                "server": "http://127.0.0.1:7740",
                "token": "pbx_local_agent",
                "scope": "agent"
            }),
        );
        write_private_test_creds(
            &dir.path().join("owner-credentials.json"),
            serde_json::json!({
                "server": "https://hub.example.test",
                "token": "pbx_hub_human",
                "scope": "human"
            }),
        );

        // Explicit --server for a different host MUST NOT auto-load any saved token.
        let (srv_other, tok_other) = resolve_human_credentials_from(
            Some("https://other.example.test"),
            None,
            dir.path(),
            true,
            |_| None,
        )
        .unwrap();
        assert_eq!(srv_other, "https://other.example.test");
        assert_eq!(tok_other, None);

        // POSTBOX_SERVER for a different host MUST NOT auto-load any saved token.
        let (srv_env_other, tok_env_other) =
            resolve_human_credentials_from(None, None, dir.path(), true, |k| {
                (k == "POSTBOX_SERVER").then(|| "http://127.0.0.1:9999".into())
            })
            .unwrap();
        assert_eq!(srv_env_other, "http://127.0.0.1:9999");
        assert_eq!(tok_env_other, None);

        // Normalized matching server (case + default port + trailing slash) loads the human token.
        let (srv_same, tok_same) = resolve_human_credentials_from(
            Some("https://HUB.EXAMPLE.TEST:443/"),
            None,
            dir.path(),
            true,
            |_| None,
        )
        .unwrap();
        assert_eq!(srv_same, "https://HUB.EXAMPLE.TEST:443");
        assert_eq!(tok_same.as_deref(), Some("pbx_hub_human"));

        // Empty saved token is rejected by both loader and is_human_creds.
        let empty_dir = tempfile::tempdir().unwrap();
        write_private_test_creds(
            &empty_dir.path().join("owner-credentials.json"),
            serde_json::json!({
                "server": "https://hub.example.test",
                "token": "   ",
                "scope": "human"
            }),
        );
        let (_, empty_tok) =
            resolve_human_credentials_from(None, None, empty_dir.path(), true, |_| None).unwrap();
        assert_eq!(empty_tok, None);
        assert!(!is_human_creds(&SavedCredentials {
            server: "https://hub.example.test".into(),
            token: "   ".into(),
            scope: Some("human".into()),
        }));
    }

    #[test]
    fn resolve_human_credentials_falls_back_to_agent_when_no_owner_file() {
        let dir = tempfile::tempdir().unwrap();
        write_private_test_creds(
            &dir.path().join("credentials.json"),
            serde_json::json!({
                "server": "http://127.0.0.1:7740",
                "token": "pbx_agent_only",
                "scope": "agent"
            }),
        );

        let (srv, tok) =
            resolve_human_credentials_from(None, None, dir.path(), true, |_| None).unwrap();
        assert_eq!(srv, "http://127.0.0.1:7740");
        assert_eq!(tok.as_deref(), Some("pbx_agent_only"));
    }

    #[test]
    fn resolve_human_credentials_reads_xdg_owner_file_when_data_dir_not_explicit() {
        let dir = tempfile::tempdir().unwrap();
        let xdg = dir.path().join("xdg-config");
        let cfg_postbox = xdg.join("postbox");
        std::fs::create_dir_all(&cfg_postbox).unwrap();
        write_private_test_creds(
            &cfg_postbox.join("owner-credentials.json"),
            serde_json::json!({
                "server": "https://xdg-hub.example.test",
                "token": "pbx_xdg_owner",
                "scope": "human"
            }),
        );
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();

        let xdg_str = xdg.to_string_lossy().into_owned();
        let (srv, tok) = resolve_human_credentials_from(None, None, &data_dir, false, |k| {
            (k == "XDG_CONFIG_HOME").then(|| xdg_str.clone())
        })
        .unwrap();
        assert_eq!(srv, "https://xdg-hub.example.test");
        assert_eq!(tok.as_deref(), Some("pbx_xdg_owner"));

        // When --data-dir is explicit, XDG owner file is NOT read.
        let (_, tok_isolated) = resolve_human_credentials_from(None, None, &data_dir, true, |k| {
            (k == "XDG_CONFIG_HOME").then(|| xdg_str.clone())
        })
        .unwrap();
        assert_eq!(tok_isolated, None);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_human_credentials_fails_closed_on_0644_unless_explicit_server_and_token() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let creds_path = dir.path().join("credentials.json");
        std::fs::write(
            &creds_path,
            serde_json::json!({
                "server": "https://hub.example.test",
                "token": "tok-insecure",
                "scope": "human"
            })
            .to_string(),
        )
        .unwrap();
        std::fs::set_permissions(&creds_path, std::fs::Permissions::from_mode(0o644)).unwrap();

        let err = resolve_human_credentials_from(None, None, dir.path(), true, |_| None).unwrap_err();
        assert!(err.contains("chmod 600"), "expected chmod 600 refusal, got: {err}");

        let (srv, tok) = resolve_human_credentials_from(
            Some("https://hub.example.test/"),
            Some("tok-explicit"),
            dir.path(),
            true,
            |_| None,
        )
        .unwrap();
        assert_eq!(srv, "https://hub.example.test");
        assert_eq!(tok.as_deref(), Some("tok-explicit"));
    }
}
