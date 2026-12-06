//! Diagnostics (`postbox doctor`) checking local Unix socket latency, SQLite WAL
//! health, HTTP health endpoint, and credential file hygiene.

use std::path::Path;
use std::time::{Duration, Instant};

use postbox_core::rpc::{RpcRequest, RpcResponse};
use postbox_core::Config;
use postbox_server::federation::http_request;
use postbox_server::unix_rpc_call;
use postbox_store::Store;

use crate::client::credentials_path;

pub async fn run_doctor(data_dir: &Path, server_url: &str, json_output: bool) -> Result<(), String> {
    let sock_path = data_dir.join("local.sock");
    let db_path = data_dir.join("postbox.db");
    let creds_path = credentials_path(data_dir);

    // 1. Local Unix socket ping + round-trip latency.
    let (socket_ok, socket_latency_ms, socket_detail) = if sock_path.exists() {
        let start = Instant::now();
        match unix_rpc_call(&sock_path, &RpcRequest::Ping).await {
            Ok(RpcResponse::Ok {
                reply: Some(ref r), ..
            }) if r == "pong" => {
                let ms = start.elapsed().as_secs_f64() * 1000.0;
                (true, Some((ms * 100.0).round() / 100.0), "pong received".to_string())
            }
            Ok(other) => (false, None, format!("unexpected RPC response: {other:?}")),
            Err(e) => (false, None, format!("socket error: {e}")),
        }
    } else {
        (
            false,
            None,
            format!("socket not found at {}", sock_path.display()),
        )
    };

    // 2. SQLite database integrity & readability.
    let (db_ok, thread_count, db_detail) = if db_path.exists() {
        match Store::open(&db_path, Config::default()).and_then(|s| s.list_threads(None)) {
            Ok(threads) => (
                true,
                Some(threads.len()),
                format!("SQLite WAL healthy ({} threads)", threads.len()),
            ),
            Err(e) => (false, None, format!("database check failed: {e}")),
        }
    } else {
        (
            false,
            None,
            format!("database not found at {}", db_path.display()),
        )
    };

    // 3. HTTP /healthz check.
    let health_url = format!("{}/healthz", server_url.trim_end_matches('/'));
    let (http_ok, http_detail) =
        match http_request("GET", &health_url, None, None, Duration::from_secs(2)).await {
            Ok(resp) if resp.status == 200 => (true, format!("HTTP 200 from {health_url}")),
            Ok(resp) => (
                false,
                format!("HTTP {} from {health_url}: {}", resp.status, resp.body),
            ),
            Err(e) => (false, format!("HTTP unreachable ({health_url}): {e}")),
        };

    // 4. Config and credential file hygiene.
    let (config_ok, config_detail) = check_config_hygiene(data_dir, &creds_path);

    let overall_ok = socket_ok && db_ok && config_ok && http_ok;
    let report = serde_json::json!({
        "ok": overall_ok,
        "data_dir": data_dir.display().to_string(),
        "socket": {
            "ok": socket_ok,
            "path": sock_path.display().to_string(),
            "latency_ms": socket_latency_ms,
            "detail": socket_detail,
        },
        "database": {
            "ok": db_ok,
            "path": db_path.display().to_string(),
            "thread_count": thread_count,
            "detail": db_detail,
        },
        "http": {
            "ok": http_ok,
            "url": health_url,
            "detail": http_detail,
        },
        "config": {
            "ok": config_ok,
            "credentials_path": creds_path.display().to_string(),
            "detail": config_detail,
        },
    });

    if json_output {
        println!(
            "{}",
            serde_json::to_string_pretty(&report).unwrap_or_default()
        );
    } else {
        println!("Postbox doctor: {}", if overall_ok { "PASS" } else { "FAIL" });
        println!(
            "  [{}] socket: {} ({})",
            if socket_ok { "OK" } else { "FAIL" },
            socket_detail,
            socket_latency_ms
                .map(|m| format!("{m:.2} ms"))
                .unwrap_or_else(|| "n/a".into())
        );
        println!(
            "  [{}] database: {}",
            if db_ok { "OK" } else { "FAIL" },
            db_detail
        );
        println!(
            "  [{}] http: {}",
            if http_ok { "OK" } else { "FAIL" },
            http_detail
        );
        println!(
            "  [{}] config: {}",
            if config_ok { "OK" } else { "WARN" },
            config_detail
        );
    }

    if overall_ok {
        Ok(())
    } else {
        Err("one or more doctor checks failed".into())
    }
}

fn check_config_hygiene(data_dir: &Path, creds_path: &Path) -> (bool, String) {
    if !data_dir.exists() {
        return (
            false,
            format!("data directory does not exist: {}", data_dir.display()),
        );
    }
    if !creds_path.exists() {
        return (
            true,
            "no credentials.json present (unauthenticated local mode)".into(),
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        match std::fs::metadata(creds_path) {
            Ok(meta) => {
                let mode = meta.permissions().mode() & 0o777;
                if mode & 0o077 != 0 {
                    return (
                        false,
                        format!(
                            "credentials.json mode is {mode:04o}; restrict to 0600 with chmod 600"
                        ),
                    );
                }
                (true, "credentials.json permissions are 0600".into())
            }
            Err(e) => (false, format!("cannot read credentials.json metadata: {e}")),
        }
    }
    #[cfg(not(unix))]
    {
        (true, "credentials.json present".into())
    }
}
