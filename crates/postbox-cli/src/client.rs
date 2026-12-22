//! HTTP API client, duration parsing, URL encoding, and local auth storage for `postbox-cli`.

use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use postbox_server::federation::{http_request_with_headers, HttpClientError, HttpResponse};
use postbox_store::sanitize_agent_display_name;
use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::process::Command as TokioCommand;

pub const DEFAULT_SERVER_URL: &str = "http://127.0.0.1:7740";
const DEFAULT_HTTP_TIMEOUT: Duration = Duration::from_secs(15);

/// Closed error classification for CLI HTTP/HTTPS requests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RequestError {
    /// Permanent local URL, header, serialization, or missing-binary error (must not retry).
    InvalidRequest(String),
    /// Transient transport, timeout, connection drop, or truncated response error (safe to retry).
    TransientTransport(String),
    /// Non-retryable transport/TLS error (for example, certificate validation failure).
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

/// Return true when a `curl` exit code represents a transient network/proxy/server error.
pub fn curl_exit_code_is_transient(code: Option<i32>) -> bool {
    matches!(code, Some(6 | 7 | 16 | 18 | 28 | 35 | 52 | 55 | 56 | 92))
}

fn validate_https_url(url: &str) -> Result<(), String> {
    if url.chars().any(|c| c.is_control() || c.is_whitespace() || c == '"' || c == '\\') {
        return Err("server URL contains disallowed characters for HTTPS transport".into());
    }
    let Some(rest) = url.strip_prefix("https://") else {
        return Ok(());
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err("invalid HTTPS URL: empty host".into());
    }
    if authority.starts_with('[') {
        let Some(close) = authority.find(']') else {
            return Err("invalid HTTPS URL: unclosed IPv6 host".into());
        };
        if close == 1 {
            return Err("invalid HTTPS URL: empty IPv6 host".into());
        }
        let after = &authority[close + 1..];
        if let Some(port_str) = after.strip_prefix(':') {
            let port = port_str
                .parse::<u16>()
                .map_err(|_| "invalid HTTPS URL: invalid port".to_string())?;
            if port == 0 {
                return Err("invalid HTTPS URL: port must be greater than zero".into());
            }
        } else if !after.is_empty() {
            return Err("invalid HTTPS URL: malformed authority".into());
        }
    } else if let Some((host, port_str)) = authority.rsplit_once(':') {
        if host.is_empty() {
            return Err("invalid HTTPS URL: empty host".into());
        }
        let port = port_str
            .parse::<u16>()
            .map_err(|_| "invalid HTTPS URL: invalid port".to_string())?;
        if port == 0 {
            return Err("invalid HTTPS URL: port must be greater than zero".into());
        }
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct SavedCredentials {
    pub server: String,
    pub token: String,
}

pub fn credentials_path(data_dir: &Path) -> PathBuf {
    data_dir.join("credentials.json")
}

pub fn load_credentials(data_dir: &Path) -> Option<SavedCredentials> {
    let raw = std::fs::read_to_string(credentials_path(data_dir)).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    Some(SavedCredentials {
        server: val.get("server")?.as_str()?.to_string(),
        token: val.get("token")?.as_str()?.to_string(),
    })
}

pub fn save_credentials(
    data_dir: &Path,
    server: &str,
    token: &str,
    scope: &str,
) -> std::io::Result<PathBuf> {
    use std::io::Write;

    std::fs::create_dir_all(data_dir)?;
    let path = credentials_path(data_dir);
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
    file.write_all(payload.as_bytes())?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&tmp_path, &path)?;
    Ok(path)
}

pub fn resolve_server(flag: Option<&str>, data_dir: &Path) -> String {
    if let Some(s) = flag
        && !s.trim().is_empty()
    {
        return s.trim().trim_end_matches('/').to_string();
    }
    if let Ok(env_s) = std::env::var("POSTBOX_SERVER")
        && !env_s.trim().is_empty()
    {
        return env_s.trim().trim_end_matches('/').to_string();
    }
    if let Some(creds) = load_credentials(data_dir) {
        return creds.server.trim_end_matches('/').to_string();
    }
    DEFAULT_SERVER_URL.to_string()
}

pub fn resolve_token(flag: Option<&str>, data_dir: &Path) -> Option<String> {
    if let Some(t) = flag
        && !t.trim().is_empty()
    {
        return Some(t.trim().to_string());
    }
    if let Ok(env_t) = std::env::var("POSTBOX_TOKEN")
        && !env_t.trim().is_empty()
    {
        return Some(env_t.trim().to_string());
    }
    load_credentials(data_dir).map(|c| c.token)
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

fn validate_curl_header_value(val: &str, field: &str) -> Result<(), String> {
    if val.chars().any(|c| c.is_control() || c == '"' || c == '\\') {
        return Err(format!("{field} contains disallowed characters for HTTPS transport"));
    }
    Ok(())
}

fn validate_http_method(method: &str) -> Result<(), String> {
    if method.is_empty()
        || method.len() > 16
        || !method.bytes().all(|b| b.is_ascii_uppercase())
    {
        return Err(format!("invalid HTTP method `{method}`"));
    }
    Ok(())
}

fn escape_curl_config_value(val: &str) -> String {
    let mut out = String::with_capacity(val.len() + 8);
    for ch in val.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out
}

fn build_curl_stdin_config(
    method: &str,
    url: &str,
    token: Option<&str>,
    extra_headers: &[(&str, &str)],
    body_json: Option<&str>,
) -> Result<String, String> {
    validate_http_method(method)?;
    validate_https_url(url)?;
    validate_curl_header_value(url, "server URL")?;
    if let Some(tok) = token {
        validate_curl_header_value(tok, "bearer token")?;
    }
    let mut cfg = format!("url = \"{url}\"\nrequest = \"{method}\"\n");
    if let Some(tok) = token {
        cfg.push_str(&format!("header = \"Authorization: Bearer {tok}\"\n"));
    }
    for (k, v) in extra_headers {
        validate_curl_header_value(k, "header name")?;
        validate_curl_header_value(v, "header value")?;
        cfg.push_str(&format!("header = \"{k}: {v}\"\n"));
    }
    if let Some(payload) = body_json {
        cfg.push_str("header = \"Content-Type: application/json\"\n");
        let escaped = escape_curl_config_value(payload);
        cfg.push_str(&format!("data-raw = \"{escaped}\"\n"));
    }
    Ok(cfg)
}

/// Perform an HTTP or HTTPS JSON request.
/// Uses the built-in pure-Rust HTTP/1.1 client for `http://`, and invokes `curl` via stdin config
/// (so bearer tokens and JSON request bodies never appear in process arguments) for `https://`.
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
pub async fn http_or_https_request_typed(
    method: &str,
    url: &str,
    token: Option<&str>,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
    timeout: Duration,
) -> Result<HttpResponse, RequestError> {
    if !url.starts_with("https://") {
        return http_request_with_headers(method, url, token, extra_headers, body, timeout)
            .await
            .map_err(|e| match e {
                HttpClientError::InvalidUrl(msg) => {
                    RequestError::InvalidRequest(format!("{method} {url} failed: invalid URL: {msg}"))
                }
                HttpClientError::Timeout => {
                    RequestError::TransientTransport(format!("{method} {url} failed: request timed out"))
                }
                HttpClientError::Io(io_err) => {
                    RequestError::TransientTransport(format!("{method} {url} failed: I/O error: {io_err}"))
                }
                HttpClientError::MalformedResponse(msg) => RequestError::TransientTransport(format!(
                    "{method} {url} failed: malformed HTTP response: {msg}"
                )),
            });
    }

    let body_json = match body {
        Some(v) => Some(
            serde_json::to_string(&v)
                .map_err(|e| RequestError::InvalidRequest(format!("failed to serialize JSON: {e}")))?,
        ),
        None => None,
    };
    let cfg = build_curl_stdin_config(method, url, token, extra_headers, body_json.as_deref())
        .map_err(RequestError::InvalidRequest)?;

    let max_time_secs = timeout.as_secs().max(1).to_string();
    let mut cmd = TokioCommand::new("curl");
    cmd.args([
        "--proto",
        "=https",
        "--tlsv1.2",
        "--silent",
        "--show-error",
        "--max-time",
        &max_time_secs,
        "--write-out",
        "\n%{http_code}",
        "--config",
        "-",
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| RequestError::InvalidRequest(format!("HTTPS transport requires `curl` in PATH: {e}")))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(cfg.as_bytes())
            .await
            .map_err(|e| RequestError::TransientTransport(format!("failed to send curl config: {e}")))?;
        stdin
            .shutdown()
            .await
            .map_err(|e| RequestError::TransientTransport(format!("failed to close curl stdin: {e}")))?;
    }

    let output = tokio::time::timeout(timeout + Duration::from_secs(2), child.wait_with_output())
        .await
        .map_err(|_| RequestError::TransientTransport(format!("{method} {url} timed out")))?
        .map_err(|e| RequestError::TransientTransport(format!("failed waiting on curl: {e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let msg = format!("{method} {url} failed: {}", stderr.trim());
        let code = output.status.code();
        return Err(if matches!(code, Some(2..=4)) {
            RequestError::InvalidRequest(msg)
        } else if curl_exit_code_is_transient(code) {
            RequestError::TransientTransport(msg)
        } else {
            RequestError::PermanentTransport(msg)
        });
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let (resp_body, status_str) = stdout.rsplit_once('\n').ok_or_else(|| {
        RequestError::TransientTransport("unexpected HTTPS response format from curl".to_string())
    })?;
    let status: u16 = status_str.trim().parse().map_err(|_| {
        RequestError::TransientTransport(format!("invalid HTTP status `{status_str}` from curl"))
    })?;
    if status == 0 {
        return Err(RequestError::TransientTransport(format!(
            "{method} {url} failed: empty HTTP response (status 000)"
        )));
    }

    Ok(HttpResponse {
        status,
        headers: HashMap::new(),
        body: resp_body.to_string(),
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

pub async fn api_json(
    method: &str,
    server: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> Result<Value, String> {
    let url = format!("{}{}", server.trim_end_matches('/'), path);
    let (peer, display_name) = resolve_cli_identity(None, None);
    let mut extra: Vec<(&str, &str)> = Vec::new();
    if let Some(ref p) = peer {
        extra.push(("X-Postbox-Peer", p.as_str()));
    }
    if let Some(ref n) = display_name {
        extra.push(("X-Postbox-Name", n.as_str()));
    }
    let resp: HttpResponse =
        http_or_https_request_with_headers(method, &url, token, &extra, body, DEFAULT_HTTP_TIMEOUT)
            .await?;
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
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "credentials.json must have 0600 mode");
        }
        let loaded = load_credentials(&dir).unwrap();
        assert_eq!(loaded.server, "http://127.0.0.1:7740");
        assert_eq!(loaded.token, "pbx_test_secret");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn curl_stdin_config_blocks_escape_injection_and_keeps_body_off_argv() {
        assert!(build_curl_stdin_config("POST", "https://example.com\\x", None, &[], None).is_err());
        assert!(build_curl_stdin_config("POST", "https://example.com", Some("tok\\bad"), &[], None).is_err());
        assert!(build_curl_stdin_config("POST\nurl", "https://example.com", None, &[], None).is_err());

        let cfg = build_curl_stdin_config(
            "POST",
            "https://postbox.example.com/api/threads",
            Some("pbx_token_123"),
            &[("X-Postbox-Peer", "worker@host")],
            Some(r#"{"title":"hello \"world\"","path":"a\\b"}"#),
        )
        .unwrap();
        assert!(cfg.contains("header = \"Authorization: Bearer pbx_token_123\"\n"));
        assert!(cfg.contains("header = \"X-Postbox-Peer: worker@host\"\n"));
        assert!(cfg.contains("data-raw = \"{\\\"title\\\":\\\"hello \\\\\\\"world\\\\\\\"\\\",\\\"path\\\":\\\"a\\\\\\\\b\\\"}\"\n"));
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

    #[test]
    fn classifies_curl_exit_codes_transient_vs_permanent() {
        for code in [6, 7, 16, 18, 28, 35, 52, 55, 56, 92] {
            assert!(
                curl_exit_code_is_transient(Some(code)),
                "curl exit code {code} must be classified as transient"
            );
        }
        for code in [1, 2, 3, 4, 22, 51, 58, 60, 77] {
            assert!(
                !curl_exit_code_is_transient(Some(code)),
                "curl exit code {code} must not be classified as transient"
            );
        }
        assert!(!curl_exit_code_is_transient(None));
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
}
