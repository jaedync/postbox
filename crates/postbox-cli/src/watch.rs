//! Universal zero-polling `postbox watch` subcommand backed by `/api/wait`.
//!
//! Loops cleanly across reverse-proxy-safe server wait slices while preserving
//! a monotonic `since` cursor so zero replies are lost between slices.

use std::io::Write;
use std::process::Stdio;
use std::time::{Duration, Instant};

use clap::ValueEnum;
use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::process::Command as TokioCommand;

use crate::client::{http_or_https_request, url_encode};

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
    SliceTimedOut { last_seq: Option<u64>, deadline_expired: bool },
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
                deadline_expired,
            },
        ) => {
            if deadline_expired {
                WatchLoopState::TimedOut
            } else {
                let next_cursor = match (cursor, last_seq) {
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
#[derive(Debug, Clone)]
pub struct WatchOptions {
    pub thread: Option<String>,
    pub artifact: Option<String>,
    pub ask: Option<String>,
    pub peer: Option<String>,
    pub since: Option<u64>,
    pub once: bool,
    pub timeout: Option<String>,
    pub exec: Option<String>,
    pub format: WatchFormat,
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

fn summarize_event_text(event: &Value) -> String {
    let seq = event.get("seq").and_then(Value::as_u64).unwrap_or(0);
    let kind = event
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    match kind {
        "form_answered" => {
            let aid = event
                .get("artifact_id")
                .and_then(Value::as_str)
                .unwrap_or("?");
            let via = event.get("via").and_then(Value::as_str).unwrap_or("?");
            let rev = event
                .get("server_rev")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let answers = event
                .get("answers")
                .map(|v| v.to_string())
                .unwrap_or_else(|| "{}".into());
            format!("[seq={seq}] form_answered artifact={aid} via={via} rev={rev} answers={answers}")
        }
        "ask_replied" => {
            let ask_id = event.get("ask_id").and_then(Value::as_str).unwrap_or("?");
            let from = event.get("from").and_then(Value::as_str).unwrap_or("?");
            let reply = event.get("reply").and_then(Value::as_str).unwrap_or("");
            format!("[seq={seq}] ask_replied ask={ask_id} from={from} reply={reply}")
        }
        "ask_failed" => {
            let ask_id = event.get("ask_id").and_then(Value::as_str).unwrap_or("?");
            let target = event.get("target").and_then(Value::as_str).unwrap_or("?");
            let reason = event
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            if let Some(cycle) = event.get("cycle").and_then(Value::as_array) {
                let nodes: Vec<&str> = cycle.iter().filter_map(Value::as_str).collect();
                format!(
                    "[seq={seq}] ask_failed ask={ask_id} target={target} reason={reason} cycle={}",
                    nodes.join("->")
                )
            } else {
                format!("[seq={seq}] ask_failed ask={ask_id} target={target} reason={reason}")
            }
        }
        "thread_reply" => {
            let tid = event
                .get("thread_id")
                .and_then(Value::as_str)
                .unwrap_or("?");
            let via = event.get("via").and_then(Value::as_str).unwrap_or("?");
            let actor = event.get("actor").and_then(Value::as_str).unwrap_or("?");
            let body = event.get("body").and_then(Value::as_str).unwrap_or("");
            format!("[seq={seq}] thread_reply thread={tid} via={via} actor={actor}: {body}")
        }
        "thread_state_changed" => {
            let tid = event
                .get("thread_id")
                .and_then(Value::as_str)
                .unwrap_or("?");
            let phase = event.get("phase").and_then(Value::as_str).unwrap_or("?");
            format!("[seq={seq}] thread_state_changed thread={tid} phase={phase}")
        }
        "peer_message" => {
            let from = event.get("from").and_then(Value::as_str).unwrap_or("?");
            let to = event.get("to").and_then(Value::as_str).unwrap_or("?");
            let text = event.get("text").and_then(Value::as_str).unwrap_or("");
            format!("[seq={seq}] peer_message from={from} to={to}: {text}")
        }
        "artifact_reviewed" => {
            let aid = event
                .get("artifact_id")
                .and_then(Value::as_str)
                .unwrap_or("?");
            let action = event.get("action").and_then(Value::as_str).unwrap_or("?");
            let via = event.get("via").and_then(Value::as_str).unwrap_or("?");
            let summary = event.get("summary").and_then(Value::as_str).unwrap_or("");
            format!("[seq={seq}] artifact_reviewed artifact={aid} action={action} via={via}: {summary}")
        }
        _ => format!("[seq={seq}] {kind} {event}"),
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
        let resp = http_or_https_request("GET", &url, bearer, None, client_timeout).await?;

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
            let expired = deadline.is_some_and(|dl| Instant::now() >= dl);
            state = transition_watch_loop(
                state,
                WatchLoopEvent::SliceTimedOut {
                    last_seq,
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
            "via": "human",
            "server_rev": 1,
            "answers": { "ship": true }
        });

        let j = format_event(&ev, WatchFormat::Json).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&j).unwrap()["seq"], 7);

        let t = format_event(&ev, WatchFormat::Text).unwrap();
        assert!(t.contains("form_answered"));
        assert!(t.contains("via=human"));

        let h = format_event(&ev, WatchFormat::ClaudeHook).unwrap();
        let parsed: Value = serde_json::from_str(&h).unwrap();
        assert_eq!(parsed["hookSpecificOutput"]["hookEventName"], "PostboxReply");
        assert_eq!(parsed["event"]["artifact_id"], "art-1");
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
                deadline_expired: false,
            },
            true,
        );
        assert_eq!(s2, WatchLoopState::Idle { cursor: Some(5) });
        let s3 = transition_watch_loop(s2, WatchLoopEvent::StartSlice, true);
        let s4 = transition_watch_loop(s3, WatchLoopEvent::Matched { seq: 6 }, true);
        assert_eq!(s4, WatchLoopState::Done);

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
            since: None,
            once: true,
            timeout: None,
            exec: None,
            format: WatchFormat::Json,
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
            "target": "a",
            "reason": "cycle_detected",
            "cycle": ["c", "a", "b", "c"],
        });
        let text = format_event(&ev, WatchFormat::Text).unwrap();
        assert!(text.contains("ask_failed"));
        assert!(text.contains("reason=cycle_detected"));
        assert!(text.contains("c->a->b->c"));
    }
}
