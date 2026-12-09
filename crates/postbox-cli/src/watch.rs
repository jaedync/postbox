//! Universal zero-polling `postbox watch` subcommand backed by `/api/wait`.
//!
//! Loops cleanly across reverse-proxy-safe server wait slices while preserving
//! a monotonic `since` cursor so zero replies are lost between slices.

use std::io::Write;
use std::process::Stdio;
use std::time::{Duration, Instant};

use clap::{Args, ValueEnum};
use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::process::Command as TokioCommand;

use crate::client::{
    http_or_https_request_with_headers, resolve_cli_display_name, resolve_cli_peer, url_encode,
};

/// Maximum duration of a single `/api/wait` HTTP request so reverse proxies never drop connections.
const MAX_SERVER_SLICE_MS: u64 = 25_000;
/// Extra client-side margin above the server wait slice timeout.
const CLIENT_TIMEOUT_MARGIN_MS: u64 = 5_000;
/// Safe default bounded timeout (5 minutes) when `--ask <id>` is given without `--timeout`.
pub const DEFAULT_ASK_WATCH_TIMEOUT_MS: u64 = 300_000;
/// Exit code matching GNU `timeout` when `--timeout` expires without a matching reply.
pub const WATCH_TIMEOUT_EXIT_CODE: i32 = 124;
/// Distinct exit code when a watched ask terminates with `ask_failed` (`peer_offline`, `peer_stale`, `timeout`, `cycle_detected`).
pub const WATCH_ASK_FAILED_EXIT_CODE: i32 = 125;

/// Closed output format enum for `postbox watch`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum WatchFormat {
    Json,
    Text,
    #[value(name = "claude-hook")]
    ClaudeHook,
}

/// Closed lifecycle state for the `postbox watch` wait loop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchLoopState {
    Idle { cursor: Option<u64> },
    WaitingSlice { cursor: Option<u64> },
    Delivered { seq: u64 },
    Failed { seq: u64 },
    TimedOut,
    Done,
}

/// Closed event set for [`transition_watch_loop`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WatchLoopEvent {
    StartSlice,
    Matched { seq: u64 },
    AskFailed { seq: u64 },
    SliceTimedOut {
        last_seq: Option<u64>,
        cursor_reset: bool,
        deadline_expired: bool,
    },
}

/// Single pure transition function for [`WatchLoopState`].
pub fn transition_watch_loop(
    state: WatchLoopState,
    event: WatchLoopEvent,
    once: bool,
) -> WatchLoopState {
    match (state, event) {
        (WatchLoopState::Idle { cursor }, WatchLoopEvent::StartSlice) => {
            WatchLoopState::WaitingSlice { cursor }
        }
        (WatchLoopState::Delivered { seq }, WatchLoopEvent::StartSlice) => {
            WatchLoopState::WaitingSlice { cursor: Some(seq) }
        }
        (WatchLoopState::WaitingSlice { .. }, WatchLoopEvent::Matched { seq }) => {
            if once {
                WatchLoopState::Done
            } else {
                WatchLoopState::Delivered { seq }
            }
        }
        (WatchLoopState::WaitingSlice { .. }, WatchLoopEvent::AskFailed { seq }) => {
            WatchLoopState::Failed { seq }
        }
        (
            WatchLoopState::WaitingSlice { cursor },
            WatchLoopEvent::SliceTimedOut {
                last_seq,
                cursor_reset,
                deadline_expired,
            },
        ) => {
            if deadline_expired {
                WatchLoopState::TimedOut
            } else {
                let next_cursor = match (cursor, last_seq) {
                    (Some(_), Some(last)) if cursor_reset => Some(last),
                    (Some(cur), Some(last)) => Some(cur.max(last)),
                    (None, Some(last)) => Some(last),
                    (cur, None) => cur,
                };
                WatchLoopState::Idle {
                    cursor: next_cursor,
                }
            }
        }
        (other, _) => other,
    }
}

/// Options parsed from `postbox watch`.
#[derive(Debug, Clone, Args)]
pub struct WatchOptions {
    /// Match events for a specific thread ID.
    #[arg(long)]
    pub thread: Option<String>,
    /// Match events for a specific artifact ID.
    #[arg(long)]
    pub artifact: Option<String>,
    /// Match replies for a specific ask ID.
    #[arg(long)]
    pub ask: Option<String>,
    /// Match messages or wake deliveries for a specific peer name.
    #[arg(long)]
    pub peer: Option<String>,
    /// Caller peer address sent on `X-Postbox-Peer` for delivery attribution (defaults to POSTBOX_PEER).
    #[arg(long = "as-peer", value_name = "PEER")]
    pub as_peer: Option<String>,
    /// Caller display name sent on `X-Postbox-Name` (defaults to POSTBOX_NAME, harness env, or workspace directory).
    #[arg(long = "name", value_name = "NAME")]
    pub name: Option<String>,
    /// Replay events strictly after this monotonic journal sequence number.
    #[arg(long)]
    pub since: Option<u64>,
    /// Print the first matching event and exit 0 immediately.
    #[arg(long)]
    pub once: bool,
    /// Overall wait timeout (e.g. 500ms, 30s, 5m); exits 124 on timeout.
    #[arg(long)]
    pub timeout: Option<String>,
    /// Shell command to invoke on each match with event JSON on stdin and POSTBOX_EVENT_* env vars.
    #[arg(long)]
    pub exec: Option<String>,
    /// Output format: json, text, or claude-hook.
    #[arg(long, value_enum, default_value_t = WatchFormat::Json)]
    pub format: WatchFormat,
    /// Send a best-effort delivery ack (`stage: delivered`) on matched thread/artifact events (default: enabled).
    #[arg(long, overrides_with = "no_ack")]
    pub ack: bool,
    /// Disable automatic delivery acknowledgement on matched events.
    #[arg(long, overrides_with = "ack")]
    pub no_ack: bool,
    /// Best-effort Herdr target (`<pane-or-agent>`) to nudge via `herdr agent prompt` when an event matches.
    #[arg(long = "nudge-herdr", value_name = "PANE_OR_AGENT")]
    pub nudge_herdr: Option<String>,
}

impl WatchOptions {
    /// Return true when a matched event should trigger a best-effort `POST /api/threads/{tid}/delivery/ack`.
    pub fn should_ack(&self, event: &Value) -> bool {
        if self.no_ack {
            return false;
        }
        let has_thread = event
            .get("thread_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        if !has_thread {
            return false;
        }
        let kind = event.get("kind").and_then(Value::as_str).unwrap_or("");
        if self.ack {
            return matches!(kind, "form_answered" | "thread_reply" | "artifact_reviewed");
        }
        self.artifact.is_some()
            || self.thread.is_some()
            || matches!(kind, "form_answered" | "thread_reply")
    }
}

/// Outcome returned by [`run_watch`] so `main` can map timeout (`124`) and ask failure (`125`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WatchExit {
    Matched,
    AskFailed,
    TimedOut,
}

/// Resolve the overall watch timeout in milliseconds, enforcing a safe bounded default for `--ask`.
pub fn resolve_watch_timeout_ms(opts: &WatchOptions) -> Result<Option<u64>, String> {
    match opts.timeout.as_deref() {
        Some(raw) => Ok(Some(parse_duration_ms(raw)?)),
        None if opts.ask.is_some() => Ok(Some(DEFAULT_ASK_WATCH_TIMEOUT_MS)),
        None => Ok(None),
    }
}

/// Parse a human duration (`500ms`, `30s`, `5m`, `2h`, `1d`, or bare seconds) into milliseconds.
pub fn parse_duration_ms(spec: &str) -> Result<u64, String> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return Err("timeout duration must not be empty".into());
    }
    let (num_part, mult) = if let Some(v) = trimmed.strip_suffix("ms") {
        (v, 1u64)
    } else if let Some(v) = trimmed.strip_suffix('d') {
        (v, 86_400_000u64)
    } else if let Some(v) = trimmed.strip_suffix('h') {
        (v, 3_600_000u64)
    } else if let Some(v) = trimmed.strip_suffix('m') {
        (v, 60_000u64)
    } else if let Some(v) = trimmed.strip_suffix('s') {
        (v, 1_000u64)
    } else {
        (trimmed, 1_000u64)
    };
    let n: u64 = num_part
        .parse()
        .map_err(|_| format!("invalid duration `{spec}` (expected e.g. 500ms, 30s, 5m, 1h)"))?;
    if n == 0 {
        return Err("timeout duration must be greater than zero".into());
    }
    n.checked_mul(mult)
        .ok_or_else(|| format!("duration `{spec}` overflows u64"))
}

fn validate_single_target(opts: &WatchOptions) -> Result<Option<(&'static str, String)>, String> {
    let mut selected: Option<(&'static str, String)> = None;
    for (param, raw) in [
        ("thread_id", opts.thread.as_deref()),
        ("artifact_id", opts.artifact.as_deref()),
        ("ask_id", opts.ask.as_deref()),
        ("peer", opts.peer.as_deref()),
    ] {
        if let Some(val) = raw {
            let trimmed = val.trim();
            if trimmed.is_empty() {
                return Err(format!("flag for `{param}` must not be empty"));
            }
            if selected.is_some() {
                return Err(
                    "specify at most one target flag: --thread, --artifact, --ask, or --peer"
                        .into(),
                );
            }
            selected = Some((param, trimmed.to_string()));
        }
    }
    Ok(selected)
}

fn non_empty_str<'a>(event: &'a Value, key: &str) -> Option<&'a str> {
    event
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Strip raw principal namespace prefixes such as `agent-server::` from a peer or actor string.
pub fn short_peer_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "unknown".into();
    }
    if let Some((_, tail)) = trimmed.rsplit_once("::") {
        let cleaned = tail.trim();
        if !cleaned.is_empty() {
            return cleaned.to_string();
        }
    }
    trimmed.to_string()
}

fn format_sender_label(event: &Value) -> String {
    if non_empty_str(event, "via") == Some("human") {
        return "Owner (via: human)".into();
    }
    if let Some(handle) = non_empty_str(event, "actor_handle")
        .or_else(|| non_empty_str(event, "from_handle"))
    {
        return handle.to_string();
    }
    non_empty_str(event, "from")
        .or_else(|| non_empty_str(event, "actor"))
        .or_else(|| non_empty_str(event, "principal_id"))
        .map(short_peer_name)
        .unwrap_or_else(|| "unknown".into())
}

fn is_empty_answer_value(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::String(s) => s.trim().is_empty(),
        Value::Array(arr) => arr.is_empty(),
        _ => false,
    }
}

fn format_answer_value(v: &Value) -> String {
    match v {
        Value::String(s) => s.trim().to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::Array(arr) => {
            let items: Vec<String> = arr
                .iter()
                .filter(|item| !is_empty_answer_value(item))
                .map(format_answer_value)
                .collect();
            if items.is_empty() {
                "(empty)".into()
            } else {
                items.join(", ")
            }
        }
        Value::Object(map) => {
            let parts: Vec<String> = map
                .iter()
                .filter(|(_, val)| !is_empty_answer_value(val))
                .map(|(k, val)| format!("{k}={}", format_answer_value(val)))
                .collect();
            if parts.is_empty() {
                "(empty)".into()
            } else {
                parts.join(", ")
            }
        }
        Value::Null => "(empty)".into(),
    }
}

fn format_form_answer_lines(answers: Option<&Value>) -> Vec<String> {
    let Some(map) = answers.and_then(Value::as_object) else {
        return vec!["- (empty)".into()];
    };
    if map.is_empty() {
        return vec!["- (empty)".into()];
    }
    let non_empty: Vec<String> = map
        .iter()
        .filter(|(_, v)| !is_empty_answer_value(v))
        .map(|(k, v)| format!("- {k}: {}", format_answer_value(v)))
        .collect();
    if !non_empty.is_empty() {
        return non_empty;
    }
    map.keys().map(|k| format!("- {k}: (empty)")).collect()
}

fn summarize_event_text(event: &Value) -> String {
    let seq = event.get("seq").and_then(Value::as_u64).unwrap_or(0);
    let kind = non_empty_str(event, "kind").unwrap_or("unknown");
    match kind {
        "form_answered" => {
            let sender = format_sender_label(event);
            let via = non_empty_str(event, "via");
            let trust_label = match via {
                Some("human") | None => sender,
                Some(v) => format!("{sender} (via: {v})"),
            };
            let mut meta = Vec::new();
            if let Some(aid) = non_empty_str(event, "artifact_id") {
                meta.push(format!("artifact: {aid}"));
            }
            if let Some(tid) = non_empty_str(event, "thread_id") {
                meta.push(format!("thread: {tid}"));
            }
            if let Some(rev) = event.get("server_rev").and_then(Value::as_u64) {
                meta.push(format!("rev {rev}"));
            }
            meta.push(format!("#{seq}"));
            let header = format!(
                "Postbox form answered by {trust_label} [{}]",
                meta.join(", ")
            );
            let mut lines = Vec::with_capacity(4);
            lines.push(header);
            lines.extend(format_form_answer_lines(event.get("answers")));
            lines.join("\n")
        }
        "ask_replied" => {
            let ask_id = non_empty_str(event, "ask_id").unwrap_or("?");
            let sender = non_empty_str(event, "from_handle")
                .or_else(|| non_empty_str(event, "actor_handle"))
                .map(str::to_string)
                .unwrap_or_else(|| {
                    non_empty_str(event, "from")
                        .map(short_peer_name)
                        .unwrap_or_else(|| "unknown".into())
                });
            let reply = event
                .get("reply")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            format!("Ask {ask_id} replied by {sender} [#{seq}]: {reply}")
        }
        "ask_failed" => {
            let ask_id = non_empty_str(event, "ask_id").unwrap_or("?");
            let target = non_empty_str(event, "target")
                .map(short_peer_name)
                .unwrap_or_else(|| "unknown".into());
            let reason = non_empty_str(event, "reason").unwrap_or("unknown");
            if let Some(cycle) = event.get("cycle").and_then(Value::as_array) {
                let nodes: Vec<String> = cycle
                    .iter()
                    .filter_map(Value::as_str)
                    .map(short_peer_name)
                    .collect();
                if !nodes.is_empty() {
                    return format!(
                        "Postbox ask {ask_id} to {target} failed: {reason} (cycle: {}) [#{seq}]",
                        nodes.join(" -> ")
                    );
                }
            }
            format!("Postbox ask {ask_id} to {target} failed: {reason} [#{seq}]")
        }
        "thread_reply" => {
            let tid = non_empty_str(event, "thread_id").unwrap_or("?");
            let sender = format_sender_label(event);
            let body = event
                .get("body")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if body.is_empty() {
                format!("Reply from {sender} on thread {tid} [#{seq}]")
            } else {
                format!("Reply from {sender} on thread {tid} [#{seq}]:\n{body}")
            }
        }
        "thread_state_changed" => {
            let tid = non_empty_str(event, "thread_id").unwrap_or("?");
            let phase = non_empty_str(event, "phase").unwrap_or("?");
            format!("Thread {tid} moved to {phase} [#{seq}]")
        }
        "peer_message" => {
            let sender = non_empty_str(event, "from_handle")
                .or_else(|| non_empty_str(event, "actor_handle"))
                .map(str::to_string)
                .unwrap_or_else(|| {
                    non_empty_str(event, "from")
                        .map(short_peer_name)
                        .unwrap_or_else(|| "unknown".into())
                });
            let text = event
                .get("text")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let mut meta = Vec::new();
            if let Some(tid) = non_empty_str(event, "thread_id") {
                meta.push(format!("thread: {tid}"));
            }
            meta.push(format!("#{seq}"));
            let first = format!("Message from {sender}: {text} [{}]", meta.join(", "));
            if let Some(ask_id) = non_empty_str(event, "ask_id") {
                format!("{first}\nReply with postbox_reply(ask_id: \"{ask_id}\")")
            } else {
                first
            }
        }
        "artifact_reviewed" => {
            let aid = non_empty_str(event, "artifact_id").unwrap_or("?");
            let action = non_empty_str(event, "action").unwrap_or("reviewed");
            let sender = format_sender_label(event);
            let via = non_empty_str(event, "via");
            let trust_label = match via {
                Some("human") | None => sender,
                Some(v) => format!("{sender} (via: {v})"),
            };
            let mut meta = vec![format!("#{seq}")];
            if let Some(tid) = non_empty_str(event, "thread_id") {
                meta.push(format!("thread: {tid}"));
            }
            let summary = event
                .get("summary")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let header = format!(
                "Artifact {aid} {action} by {trust_label} [{}]",
                meta.join(", ")
            );
            if summary.is_empty() {
                header
            } else {
                format!("{header}: {summary}")
            }
        }
        _ => format!("[Postbox event #{seq}] {kind}"),
    }
}

/// Validate a `--nudge-herdr` target so option-like flags (`-...`) and control chars are rejected.
pub fn validate_herdr_target(target: &str) -> Result<String, String> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err("flag `--nudge-herdr` must not be empty".into());
    }
    if trimmed.starts_with('-') {
        return Err("flag `--nudge-herdr` must not start with `-`".into());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("flag `--nudge-herdr` must not contain control characters".into());
    }
    Ok(trimmed.to_string())
}

/// Build the exact argv list for `herdr agent prompt <target> <clean summary>` without shell interpolation.
pub fn build_herdr_nudge_args(target: &str, event: &Value) -> Vec<String> {
    vec![
        "agent".to_string(),
        "prompt".to_string(),
        target.trim().to_string(),
        summarize_event_text(event),
    ]
}

fn resolve_peer_header(opts: &WatchOptions) -> Option<String> {
    resolve_cli_peer(opts.as_peer.as_deref().or(opts.peer.as_deref()))
}

fn build_identity_headers<'a>(
    peer_header: Option<&'a str>,
    name_header: Option<&'a str>,
) -> Vec<(&'static str, &'a str)> {
    let mut headers = Vec::with_capacity(2);
    if let Some(p) = peer_header {
        headers.push(("X-Postbox-Peer", p));
    }
    if let Some(n) = name_header {
        headers.push(("X-Postbox-Name", n));
    }
    headers
}

async fn send_delivery_ack(
    server: &str,
    bearer: Option<&str>,
    peer_header: Option<&str>,
    name_header: Option<&str>,
    event: &Value,
) {
    let Some(tid) = non_empty_str(event, "thread_id") else {
        return;
    };
    let artifact_id = non_empty_str(event, "artifact_id");
    let url = format!(
        "{}/api/threads/{}/delivery/ack",
        server.trim_end_matches('/'),
        url_encode(tid)
    );
    let body = serde_json::json!({
        "stage": "delivered",
        "artifact_id": artifact_id,
    });
    let extra = build_identity_headers(peer_header, name_header);
    match http_or_https_request_with_headers(
        "POST",
        &url,
        bearer,
        &extra,
        Some(body),
        Duration::from_secs(3),
    )
    .await
    {
        Ok(resp) if (200..300).contains(&resp.status) => {}
        Ok(resp) => {
            eprintln!(
                "postbox watch: delivery ack for thread `{tid}` returned HTTP {}: {}",
                resp.status,
                resp.body.trim()
            );
        }
        Err(err) => {
            eprintln!("postbox watch: delivery ack for thread `{tid}` failed: {err}");
        }
    }
}

async fn run_herdr_nudge(target: &str, event: &Value) {
    let Ok(clean_target) = validate_herdr_target(target) else {
        return;
    };
    let args = build_herdr_nudge_args(&clean_target, event);
    let mut cmd = TokioCommand::new("herdr");
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Ok(mut child) = cmd.spawn()
        && tokio::time::timeout(Duration::from_secs(5), child.wait())
            .await
            .is_err()
    {
        let _ = child.kill().await;
    }
}

pub fn format_event(event: &Value, format: WatchFormat) -> Result<String, String> {
    match format {
        WatchFormat::Json => {
            serde_json::to_string(event).map_err(|e| format!("failed to serialize event: {e}"))
        }
        WatchFormat::Text => Ok(summarize_event_text(event)),
        WatchFormat::ClaudeHook => {
            let summary = summarize_event_text(event);
            let payload = serde_json::json!({
                "hookSpecificOutput": {
                    "hookEventName": "PostboxReply",
                    "additionalContext": summary,
                },
                "event": event,
            });
            serde_json::to_string(&payload)
                .map_err(|e| format!("failed to serialize claude-hook output: {e}"))
        }
    }
}

async fn run_exec_hook(cmd_str: &str, event: &Value) -> Result<(), String> {
    let event_json = serde_json::to_vec(event)
        .map_err(|e| format!("failed to serialize event for --exec: {e}"))?;

    let mut cmd = TokioCommand::new("sh");
    cmd.arg("-c")
        .arg(cmd_str)
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());

    if let Some(seq) = event.get("seq").and_then(Value::as_u64) {
        cmd.env("POSTBOX_EVENT_SEQ", seq.to_string());
    }
    if let Some(kind) = event.get("kind").and_then(Value::as_str) {
        cmd.env("POSTBOX_EVENT_KIND", kind);
    }
    if let Some(tid) = event.get("thread_id").and_then(Value::as_str) {
        cmd.env("POSTBOX_THREAD_ID", tid);
    }
    if let Some(aid) = event.get("artifact_id").and_then(Value::as_str) {
        cmd.env("POSTBOX_ARTIFACT_ID", aid);
    }
    if let Some(ask_id) = event.get("ask_id").and_then(Value::as_str) {
        cmd.env("POSTBOX_ASK_ID", ask_id);
    }
    if let Some(via) = event.get("via").and_then(Value::as_str) {
        cmd.env("POSTBOX_EVENT_VIA", via);
    }
    if let Some(reason) = event.get("reason").and_then(Value::as_str) {
        cmd.env("POSTBOX_EVENT_REASON", reason);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn --exec command: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(&event_json)
            .await
            .map_err(|e| format!("failed to write event to --exec stdin: {e}"))?;
        stdin
            .shutdown()
            .await
            .map_err(|e| format!("failed to close --exec stdin: {e}"))?;
    }

    let status = child
        .wait()
        .await
        .map_err(|e| format!("failed to wait on --exec command: {e}"))?;
    if !status.success() {
        return Err(format!(
            "--exec command exited with status {:?}",
            status.code()
        ));
    }
    Ok(())
}

fn build_wait_url(
    server: &str,
    target: Option<&(&'static str, String)>,
    cursor: Option<u64>,
    slice_ms: u64,
) -> String {
    let mut params = Vec::new();
    if let Some((key, val)) = target {
        params.push(format!("{key}={}", url_encode(val)));
    }
    if let Some(seq) = cursor {
        params.push(format!("since={seq}"));
    }
    params.push(format!("timeout_ms={slice_ms}"));
    format!(
        "{}/api/wait?{}",
        server.trim_end_matches('/'),
        params.join("&")
    )
}

/// Execute `postbox watch`, returning [`WatchExit::Matched`], [`WatchExit::AskFailed`], or [`WatchExit::TimedOut`].
pub async fn run_watch(
    server: &str,
    bearer: Option<&str>,
    opts: WatchOptions,
) -> Result<WatchExit, String> {
    let target = validate_single_target(&opts)?;
    let nudge_target_clean = match opts.nudge_herdr.as_deref() {
        Some(raw) => Some(validate_herdr_target(raw)?),
        None => None,
    };
    let peer_header = resolve_peer_header(&opts);
    let name_header = resolve_cli_display_name(opts.name.as_deref());
    let deadline = resolve_watch_timeout_ms(&opts)?
        .map(|ms| Instant::now() + Duration::from_millis(ms));

    let mut state = WatchLoopState::Idle { cursor: opts.since };

    loop {
        let slice_ms = match deadline {
            Some(dl) => {
                let now = Instant::now();
                if now >= dl {
                    return Ok(WatchExit::TimedOut);
                }
                let remaining = dl.saturating_duration_since(now).as_millis() as u64;
                remaining.clamp(1, MAX_SERVER_SLICE_MS)
            }
            None => MAX_SERVER_SLICE_MS,
        };

        state = transition_watch_loop(state, WatchLoopEvent::StartSlice, opts.once);
        let cursor = match &state {
            WatchLoopState::WaitingSlice { cursor } => *cursor,
            _ => None,
        };

        let url = build_wait_url(server, target.as_ref(), cursor, slice_ms);
        let client_timeout = Duration::from_millis(slice_ms.saturating_add(CLIENT_TIMEOUT_MARGIN_MS));
        let wait_headers = build_identity_headers(peer_header.as_deref(), name_header.as_deref());
        let resp = http_or_https_request_with_headers(
            "GET",
            &url,
            bearer,
            &wait_headers,
            None,
            client_timeout,
        )
        .await?;

        if resp.status == 200 {
            let parsed: Value = serde_json::from_str(&resp.body)
                .map_err(|e| format!("invalid JSON from /api/wait: {e}"))?;
            let event = parsed
                .get("event")
                .cloned()
                .ok_or_else(|| "missing `event` field in /api/wait 200 response".to_string())?;
            let seq = event.get("seq").and_then(Value::as_u64).unwrap_or(0);
            let is_ask_failed = parsed.get("failed").and_then(Value::as_bool) == Some(true)
                || event.get("kind").and_then(Value::as_str) == Some("ask_failed");

            let line = format_event(&event, opts.format)?;
            let mut stdout = std::io::stdout().lock();
            writeln!(stdout, "{line}").map_err(|e| format!("failed to write stdout: {e}"))?;
            stdout
                .flush()
                .map_err(|e| format!("failed to flush stdout: {e}"))?;
            drop(stdout);

            if opts.should_ack(&event) {
                send_delivery_ack(
                    server,
                    bearer,
                    peer_header.as_deref(),
                    name_header.as_deref(),
                    &event,
                )
                .await;
            }
            if let Some(ref nudge_target) = nudge_target_clean {
                run_herdr_nudge(nudge_target, &event).await;
            }
            if let Some(ref exec_cmd) = opts.exec {
                run_exec_hook(exec_cmd, &event).await?;
            }

            if is_ask_failed && (opts.once || opts.ask.is_some()) {
                state = transition_watch_loop(state, WatchLoopEvent::AskFailed { seq }, opts.once);
                if matches!(state, WatchLoopState::Failed { .. }) {
                    return Ok(WatchExit::AskFailed);
                }
            }

            state = transition_watch_loop(state, WatchLoopEvent::Matched { seq }, opts.once);
            if matches!(state, WatchLoopState::Done) {
                return Ok(WatchExit::Matched);
            }
        } else if resp.status == 408 {
            let parsed: Value = serde_json::from_str(&resp.body).unwrap_or(Value::Null);
            let last_seq = parsed.get("last_seq").and_then(Value::as_u64);
            let cursor_reset = parsed
                .get("cursor_reset")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let expired = deadline.is_some_and(|dl| Instant::now() >= dl);
            state = transition_watch_loop(
                state,
                WatchLoopEvent::SliceTimedOut {
                    last_seq,
                    cursor_reset,
                    deadline_expired: expired,
                },
                opts.once,
            );
            if matches!(state, WatchLoopState::TimedOut) {
                return Ok(WatchExit::TimedOut);
            }
        } else {
            return Err(format!(
                "GET /api/wait returned HTTP {}: {}",
                resp.status, resp.body
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_durations_in_ms_and_larger_units() {
        assert_eq!(parse_duration_ms("500ms").unwrap(), 500);
        assert_eq!(parse_duration_ms("10s").unwrap(), 10_000);
        assert_eq!(parse_duration_ms("2m").unwrap(), 120_000);
        assert_eq!(parse_duration_ms("1h").unwrap(), 3_600_000);
        assert_eq!(parse_duration_ms("1d").unwrap(), 86_400_000);
        assert_eq!(parse_duration_ms("5").unwrap(), 5_000);
        assert!(parse_duration_ms("0s").is_err());
        assert!(parse_duration_ms("").is_err());
        assert!(parse_duration_ms("abc").is_err());
    }

    #[test]
    fn formats_json_text_and_claude_hook() {
        let ev = serde_json::json!({
            "seq": 7,
            "at": 100,
            "kind": "form_answered",
            "artifact_id": "art-1",
            "thread_id": "thr-42",
            "via": "human",
            "server_rev": 1,
            "answers": {
                "ship": true,
                "env": "production",
                "optional_note": ""
            }
        });

        let j = format_event(&ev, WatchFormat::Json).unwrap();
        let raw_json: Value = serde_json::from_str(&j).unwrap();
        assert_eq!(raw_json["seq"], 7);
        assert_eq!(raw_json["answers"]["ship"], true);

        let t = format_event(&ev, WatchFormat::Text).unwrap();
        assert!(t.contains("Owner (via: human)"), "unexpected text: {t}");
        assert!(t.contains("artifact: art-1"), "unexpected text: {t}");
        assert!(t.contains("thread: thr-42"), "unexpected text: {t}");
        assert!(t.contains("- ship: true"), "unexpected text: {t}");
        assert!(t.contains("- env: production"), "unexpected text: {t}");
        assert!(
            !t.contains("optional_note"),
            "empty optional fields should be omitted: {t}"
        );
        assert!(!t.contains("{\"env\""), "must not dump raw JSON: {t}");

        let h = format_event(&ev, WatchFormat::ClaudeHook).unwrap();
        let parsed: Value = serde_json::from_str(&h).unwrap();
        assert_eq!(parsed["hookSpecificOutput"]["hookEventName"], "PostboxReply");
        let ctx = parsed["hookSpecificOutput"]["additionalContext"]
            .as_str()
            .unwrap();
        assert!(ctx.contains("Owner (via: human)"));
        assert!(ctx.contains("- ship: true"));
        assert_eq!(parsed["event"]["artifact_id"], "art-1");
    }

    #[test]
    fn formats_peer_message_and_thread_reply_cleanly() {
        let peer_ev = serde_json::json!({
            "seq": 19,
            "at": 250,
            "kind": "peer_message",
            "from": "agent-server::pi-worker@devbox",
            "to": "agy-lead@devbox",
            "text": "Benchmarks are green.",
            "thread_id": "thr-9",
            "ask_id": "ask-77"
        });
        let text = format_event(&peer_ev, WatchFormat::Text).unwrap();
        assert!(
            text.starts_with("Message from pi-worker@devbox: Benchmarks are green."),
            "unexpected peer_message text: {text}"
        );
        assert!(!text.contains("agent-server::"));
        assert!(text.contains("thread: thr-9"));
        assert!(text.contains("postbox_reply(ask_id: \"ask-77\")"));

        let reply_ev = serde_json::json!({
            "seq": 20,
            "at": 260,
            "kind": "thread_reply",
            "thread_id": "thr-9",
            "actor": "agent-server::pi-worker@devbox",
            "actor_handle": "cedar-finch",
            "via": "agent",
            "body": "Looks good to ship."
        });
        let reply_text = format_event(&reply_ev, WatchFormat::Text).unwrap();
        assert!(reply_text.contains("Reply from cedar-finch on thread thr-9 [#20]:"));
        assert!(reply_text.contains("Looks good to ship."));
        assert!(!reply_text.contains("agent-server::"));
    }

    #[test]
    fn parses_nudge_herdr_and_ack_flags_safely() {
        use clap::Parser;

        #[derive(Debug, Parser)]
        struct Wrapper {
            #[command(flatten)]
            watch: WatchOptions,
        }

        let parsed = Wrapper::try_parse_from([
            "watch",
            "--artifact",
            "art-9",
            "--since",
            "12",
            "--once",
            "--nudge-herdr",
            "w1:p2",
        ])
        .unwrap();
        assert_eq!(parsed.watch.artifact.as_deref(), Some("art-9"));
        assert_eq!(parsed.watch.since, Some(12));
        assert!(parsed.watch.once);
        assert_eq!(parsed.watch.nudge_herdr.as_deref(), Some("w1:p2"));
        assert!(!parsed.watch.no_ack);

        let form_ev = serde_json::json!({
            "seq": 13,
            "kind": "form_answered",
            "artifact_id": "art-9",
            "thread_id": "thr-9",
            "via": "human",
            "answers": { "ok": true }
        });
        assert!(parsed.watch.should_ack(&form_ev));

        let no_ack_parsed = Wrapper::try_parse_from([
            "watch",
            "--artifact",
            "art-9",
            "--no-ack",
        ])
        .unwrap();
        assert!(!no_ack_parsed.watch.should_ack(&form_ev));

        let argv = build_herdr_nudge_args("w1:p2", &serde_json::json!({
            "seq": 14,
            "kind": "peer_message",
            "from": "agent-server::peer-a@host",
            "text": "check $(whoami) & `id`"
        }));
        assert_eq!(argv[0], "agent");
        assert_eq!(argv[1], "prompt");
        assert_eq!(argv[2], "w1:p2");
        assert!(argv[3].contains("Message from peer-a@host: check $(whoami) & `id`"));
    }

    #[test]
    fn watch_loop_state_machine_advances_cursor_and_honors_once() {
        let s0 = WatchLoopState::Idle { cursor: Some(3) };
        let s1 = transition_watch_loop(s0, WatchLoopEvent::StartSlice, true);
        assert_eq!(s1, WatchLoopState::WaitingSlice { cursor: Some(3) });
        let s2 = transition_watch_loop(
            s1,
            WatchLoopEvent::SliceTimedOut {
                last_seq: Some(5),
                cursor_reset: false,
                deadline_expired: false,
            },
            true,
        );
        assert_eq!(s2, WatchLoopState::Idle { cursor: Some(5) });
        let s3 = transition_watch_loop(s2, WatchLoopEvent::StartSlice, true);
        let s4 = transition_watch_loop(s3, WatchLoopEvent::Matched { seq: 6 }, true);
        assert_eq!(s4, WatchLoopState::Done);

        // When server signals cursor_reset (e.g., DB restore/reset), watch rebases to server head.
        let r1 = transition_watch_loop(
            WatchLoopState::WaitingSlice { cursor: Some(500) },
            WatchLoopEvent::SliceTimedOut {
                last_seq: Some(10),
                cursor_reset: false,
                deadline_expired: false,
            },
            true,
        );
        assert_eq!(r1, WatchLoopState::Idle { cursor: Some(500) });
        let r2 = transition_watch_loop(
            WatchLoopState::WaitingSlice { cursor: Some(500) },
            WatchLoopEvent::SliceTimedOut {
                last_seq: Some(10),
                cursor_reset: true,
                deadline_expired: false,
            },
            true,
        );
        assert_eq!(r2, WatchLoopState::Idle { cursor: Some(10) });

        // Continuous mode stays alive and advances cursor to matched seq.
        let c1 = transition_watch_loop(
            WatchLoopState::WaitingSlice { cursor: Some(5) },
            WatchLoopEvent::Matched { seq: 6 },
            false,
        );
        assert_eq!(c1, WatchLoopState::Delivered { seq: 6 });
        let c2 = transition_watch_loop(c1, WatchLoopEvent::StartSlice, false);
        assert_eq!(c2, WatchLoopState::WaitingSlice { cursor: Some(6) });

        let f1 = transition_watch_loop(c2, WatchLoopEvent::AskFailed { seq: 7 }, true);
        assert_eq!(f1, WatchLoopState::Failed { seq: 7 });
    }

    #[test]
    fn ask_watch_enforces_bounded_default_timeout_and_formats_ask_failed() {
        let ask_opts = WatchOptions {
            thread: None,
            artifact: None,
            ask: Some("ask-9".into()),
            peer: None,
            as_peer: None,
            name: None,
            since: None,
            once: true,
            timeout: None,
            exec: None,
            format: WatchFormat::Json,
            ack: false,
            no_ack: false,
            nudge_herdr: None,
        };
        assert_eq!(
            resolve_watch_timeout_ms(&ask_opts).unwrap(),
            Some(DEFAULT_ASK_WATCH_TIMEOUT_MS)
        );

        let ev = serde_json::json!({
            "seq": 12,
            "at": 200,
            "kind": "ask_failed",
            "ask_id": "ask-9",
            "asker": "c",
            "target": "agent-server::a",
            "reason": "cycle_detected",
            "cycle": ["c", "agent-server::a", "b", "c"],
        });
        let text = format_event(&ev, WatchFormat::Text).unwrap();
        assert!(text.contains("Postbox ask ask-9 to a failed: cycle_detected"));
        assert!(text.contains("cycle: c -> a -> b -> c"));
        assert!(!text.contains("agent-server::"));
    }

    #[tokio::test]
    async fn send_delivery_ack_posts_delivered_stage_to_thread_endpoint() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}";
            sock.write_all(resp.as_bytes()).await.unwrap();
            req
        });

        let ev = serde_json::json!({
            "seq": 31,
            "kind": "form_answered",
            "thread_id": "thr-ack-9",
            "artifact_id": "art-ack-9",
            "via": "human",
            "answers": { "ok": true }
        });
        send_delivery_ack(
            &format!("http://{addr}"),
            Some("tok-test"),
            Some("worker@host"),
            Some("crucible"),
            &ev,
        )
        .await;

        let raw_req = server_task.await.unwrap();
        assert!(raw_req.starts_with("POST /api/threads/thr-ack-9/delivery/ack HTTP/1.1"));
        assert!(raw_req.contains("X-Postbox-Peer: worker@host\r\n"));
        assert!(raw_req.contains("X-Postbox-Name: crucible\r\n"));
        assert!(raw_req.contains("\"stage\":\"delivered\""));
        assert!(raw_req.contains("\"artifact_id\":\"art-ack-9\""));
    }

    #[test]
    fn as_peer_combines_with_artifact_target_without_conflict() {
        let opts = WatchOptions {
            thread: None,
            artifact: Some("art-123".into()),
            ask: None,
            peer: None,
            as_peer: Some("agy-1a2b@host".into()),
            name: Some("crucible".into()),
            since: Some(10),
            once: true,
            timeout: None,
            exec: None,
            format: WatchFormat::Json,
            ack: false,
            no_ack: false,
            nudge_herdr: None,
        };
        assert_eq!(
            validate_single_target(&opts).unwrap(),
            Some(("artifact_id", "art-123".into()))
        );
        assert_eq!(
            resolve_peer_header(&opts).as_deref(),
            Some("agy-1a2b@host")
        );
    }

    #[test]
    fn validate_herdr_target_blocks_option_injection_and_control_chars() {
        assert_eq!(validate_herdr_target("w1:p2").unwrap(), "w1:p2");
        assert!(validate_herdr_target("").is_err());
        assert!(validate_herdr_target("   ").is_err());
        assert!(validate_herdr_target("--help").is_err());
        assert!(validate_herdr_target("-p").is_err());
        assert!(validate_herdr_target("w1:p2\n--evil").is_err());
    }
}
