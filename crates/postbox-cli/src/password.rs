//! CLI admin password management: `postbox password set` and `postbox password status`.
//!
//! Passwords are never accepted as command-line arguments. Input is read either from an
//! interactive terminal with echo disabled (via `rustix::termios`) or from a single line
//! on standard input with `--password-stdin`.

use std::io::{self, BufRead, IsTerminal, Write};
use std::path::{Path, PathBuf};

use clap::Subcommand;
use postbox_core::Config;
use postbox_server::now_secs;
use postbox_store::auth_settings::{hash_password, validate_new_password};
use postbox_store::Store;

use crate::client::{
    api_json, load_credentials, load_credentials_file, SavedCredentials, DEFAULT_SERVER_URL,
};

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
    creds
        .scope
        .as_deref()
        .is_none_or(|scope| scope.eq_ignore_ascii_case("human"))
}

/// Resolve the server URL and bearer token for human-only password commands.
///
/// Explicit `--token` and `POSTBOX_TOKEN` always take precedence. Otherwise, a human-scoped
/// `credentials.json` or `owner-credentials.json` is preferred over an agent `credentials.json`.
pub fn resolve_human_credentials(
    server_flag: Option<&str>,
    token_flag: Option<&str>,
    data_dir: &Path,
    explicit_data_dir: bool,
) -> (String, Option<String>) {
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
) -> (String, Option<String>) {
    let explicit_server = non_empty_trimmed(server_flag)
        .or_else(|| env_non_empty(&env_lookup, "POSTBOX_SERVER"))
        .or_else(|| env_non_empty(&env_lookup, "POSTBOX_URL"));
    let explicit_token =
        non_empty_trimmed(token_flag).or_else(|| env_non_empty(&env_lookup, "POSTBOX_TOKEN"));

    let primary_creds = load_credentials(data_dir);
    let data_dir_owner = load_credentials_file(&data_dir.join("owner-credentials.json"));
    if let Some(tok) = explicit_token {
        let xdg_server = if !explicit_data_dir {
            xdg_config_postbox_dir(&env_lookup).and_then(|cfg_dir| {
                ["owner-credentials.json", "credentials.json"]
                    .into_iter()
                    .find_map(|name| load_credentials_file(&cfg_dir.join(name)).map(|c| c.server))
            })
        } else {
            None
        };
        let server = explicit_server
            .or_else(|| primary_creds.map(|c| c.server))
            .or_else(|| data_dir_owner.map(|c| c.server))
            .or(xdg_server)
            .unwrap_or_else(|| DEFAULT_SERVER_URL.to_string());
        return (server.trim_end_matches('/').to_string(), Some(tok));
    }

    let mut chosen: Option<SavedCredentials> = None;
    if let Some(ref creds) = primary_creds
        && is_human_creds(creds)
    {
        chosen = Some(creds.clone());
    }
    if chosen.is_none()
        && let Some(owner) = data_dir_owner
        && is_human_creds(&owner)
    {
        chosen = Some(owner);
    }
    if chosen.is_none()
        && !explicit_data_dir
        && let Some(cfg_dir) = xdg_config_postbox_dir(&env_lookup)
    {
        for name in ["owner-credentials.json", "credentials.json"] {
            if let Some(candidate) = load_credentials_file(&cfg_dir.join(name))
                && is_human_creds(&candidate)
            {
                chosen = Some(candidate);
                break;
            }
        }
    }
    // Keep non-human credentials as last resort so the server returns a clear 403 error.
    if chosen.is_none() {
        chosen = primary_creds;
    }

    let server = explicit_server
        .or_else(|| chosen.as_ref().map(|c| c.server.clone()))
        .unwrap_or_else(|| DEFAULT_SERVER_URL.to_string());
    let token = chosen.map(|c| c.token);
    (server.trim_end_matches('/').to_string(), token)
}

/// Strip a single trailing `\r\n` or `\n` from one password line without altering spaces.
fn parse_single_password_line(mut reader: impl BufRead) -> Result<String, String> {
    let mut line = String::new();
    let n = reader
        .read_line(&mut line)
        .map_err(|e| format!("failed to read password from stdin: {e}"))?;
    if n == 0 {
        return Err("password input is empty".into());
    }
    if line.ends_with('\n') {
        line.pop();
        if line.ends_with('\r') {
            line.pop();
        }
    }
    let mut extra = String::new();
    while reader
        .read_line(&mut extra)
        .map_err(|e| format!("failed to read password from stdin: {e}"))?
        > 0
    {
        if !extra.trim().is_empty() {
            return Err("expected a single password line on stdin".into());
        }
        extra.clear();
    }
    validate_new_password(&line).map_err(|e| e.to_string())?;
    Ok(line)
}

#[cfg(unix)]
struct TerminalEchoGuard<'a> {
    fd: std::os::fd::BorrowedFd<'a>,
    original: rustix::termios::Termios,
}

#[cfg(unix)]
impl<'a> TerminalEchoGuard<'a> {
    fn disable(stdin: &'a io::Stdin) -> Result<Self, String> {
        use rustix::termios::{tcgetattr, tcsetattr, LocalModes, OptionalActions};
        use std::os::fd::AsFd;

        let fd = stdin.as_fd();
        let original = tcgetattr(fd).map_err(|e| format!("failed to read terminal mode: {e}"))?;
        let mut hidden = original.clone();
        hidden.local_modes.remove(LocalModes::ECHO);
        tcsetattr(fd, OptionalActions::Now, &hidden)
            .map_err(|e| format!("failed to disable terminal echo: {e}"))?;
        Ok(Self { fd, original })
    }
}

#[cfg(unix)]
impl Drop for TerminalEchoGuard<'_> {
    fn drop(&mut self) {
        let _ = rustix::termios::tcsetattr(
            self.fd,
            rustix::termios::OptionalActions::Now,
            &self.original,
        );
    }
}

fn prompt_secret_tty(prompt: &str) -> Result<String, String> {
    let stdin = io::stdin();
    if !stdin.is_terminal() {
        return Err(
            "interactive terminal required; pipe a single-line password with --password-stdin"
                .into(),
        );
    }

    let mut stderr = io::stderr();
    write!(stderr, "{prompt}").map_err(|e| format!("failed to write prompt: {e}"))?;
    stderr
        .flush()
        .map_err(|e| format!("failed to flush prompt: {e}"))?;

    let mut line = String::new();
    {
        #[cfg(unix)]
        let _guard = TerminalEchoGuard::disable(&stdin)?;
        stdin
            .read_line(&mut line)
            .map_err(|e| format!("failed to read password: {e}"))?;
    }
    let _ = writeln!(stderr);

    if line.ends_with('\n') {
        line.pop();
        if line.ends_with('\r') {
            line.pop();
        }
    }
    Ok(line)
}

fn read_confirmed_new_password(source: PasswordInputSource) -> Result<String, String> {
    match source {
        PasswordInputSource::Stdin => parse_single_password_line(io::stdin().lock()),
        PasswordInputSource::InteractiveTty => {
            let first = prompt_secret_tty("New password: ")?;
            validate_new_password(&first).map_err(|e| e.to_string())?;
            let confirm = prompt_secret_tty("Confirm new password: ")?;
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
        PasswordCmd::Status => {
            let (server, bearer) =
                resolve_human_credentials(server_flag, token_flag, data_dir, explicit_data_dir);
            let token = bearer.ok_or(
                "human bearer token required; pass --token, set POSTBOX_TOKEN, or save human credentials",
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
                );
                let token = bearer.ok_or(
                    "human bearer token required; pass --token, set POSTBOX_TOKEN, or run with --local-db --data-dir <dir>",
                )?;
                PasswordSetTarget::RemoteHttp { server, token }
            };

            match target {
                PasswordSetTarget::LocalDb {
                    data_dir,
                    revoke_sessions,
                } => run_password_set_local(&data_dir, revoke_sessions, source),
                PasswordSetTarget::RemoteHttp { server, token } => {
                    run_password_set_remote(&server, &token, source).await
                }
            }
        }
    }
}

fn run_password_set_local(
    data_dir: &Path,
    revoke_sessions: bool,
    source: PasswordInputSource,
) -> Result<(), Box<dyn std::error::Error>> {
    let new_password = read_confirmed_new_password(source)?;
    let encoded_hash = hash_password(&new_password)?;
    std::fs::create_dir_all(data_dir)?;
    let db_path = data_dir.join("postbox.db");
    let now = now_secs();
    let mut store = Store::open(&db_path, Config::default())?;
    let updated_at = store.store_password_hash(&encoded_hash, now)?;
    let revoked_sessions = if revoke_sessions {
        store.revoke_other_human_tokens("owner", None, now)?
    } else {
        0
    };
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
                let current = prompt_secret_tty("Current password: ")?;
                if current.is_empty() {
                    return Err("current password must not be empty".into());
                }
                Some(current)
            }
        }
    } else {
        None
    };

    let new_password = read_confirmed_new_password(source)?;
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
    fn parse_single_password_line_handles_newlines_spaces_and_bounds() {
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
    }

    #[test]
    fn resolve_human_credentials_prefers_owner_file_over_agent_credentials() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("credentials.json"),
            serde_json::json!({
                "server": "http://127.0.0.1:7740",
                "token": "pbx_agent_tok",
                "scope": "agent"
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            dir.path().join("owner-credentials.json"),
            serde_json::json!({
                "server": "https://hub.example.test",
                "token": "pbx_human_tok",
                "scope": "human"
            })
            .to_string(),
        )
        .unwrap();

        let (srv, tok) =
            resolve_human_credentials_from(None, None, dir.path(), true, |_| None);
        assert_eq!(srv, "https://hub.example.test");
        assert_eq!(tok.as_deref(), Some("pbx_human_tok"));

        // Explicit token flag always wins.
        let (srv2, tok2) = resolve_human_credentials_from(
            Some("http://127.0.0.1:9000/"),
            Some("pbx_explicit"),
            dir.path(),
            true,
            |_| None,
        );
        assert_eq!(srv2, "http://127.0.0.1:9000");
        assert_eq!(tok2.as_deref(), Some("pbx_explicit"));
    }

    #[test]
    fn resolve_human_credentials_falls_back_to_agent_when_no_owner_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("credentials.json"),
            serde_json::json!({
                "server": "http://127.0.0.1:7740",
                "token": "pbx_agent_only",
                "scope": "agent"
            })
            .to_string(),
        )
        .unwrap();

        let (srv, tok) =
            resolve_human_credentials_from(None, None, dir.path(), true, |_| None);
        assert_eq!(srv, "http://127.0.0.1:7740");
        assert_eq!(tok.as_deref(), Some("pbx_agent_only"));
    }

    #[test]
    fn resolve_human_credentials_reads_xdg_owner_file_when_data_dir_not_explicit() {
        let dir = tempfile::tempdir().unwrap();
        let xdg = dir.path().join("xdg-config");
        let cfg_postbox = xdg.join("postbox");
        std::fs::create_dir_all(&cfg_postbox).unwrap();
        std::fs::write(
            cfg_postbox.join("owner-credentials.json"),
            serde_json::json!({
                "server": "https://xdg-hub.example.test",
                "token": "pbx_xdg_owner",
                "scope": "human"
            })
            .to_string(),
        )
        .unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();

        let xdg_str = xdg.to_string_lossy().into_owned();
        let (srv, tok) = resolve_human_credentials_from(None, None, &data_dir, false, |k| {
            (k == "XDG_CONFIG_HOME").then(|| xdg_str.clone())
        });
        assert_eq!(srv, "https://xdg-hub.example.test");
        assert_eq!(tok.as_deref(), Some("pbx_xdg_owner"));

        // When --data-dir is explicit, XDG owner file is NOT read.
        let (_, tok_isolated) = resolve_human_credentials_from(None, None, &data_dir, true, |k| {
            (k == "XDG_CONFIG_HOME").then(|| xdg_str.clone())
        });
        assert_eq!(tok_isolated, None);
    }
}
