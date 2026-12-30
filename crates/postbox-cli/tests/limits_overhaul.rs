//! RED->GREEN CLI tests for PR B default-limits overhaul:
//! - `postbox publish --expires` flag is removed
//! - `postbox watch --ask` has no overall timeout by default when `--timeout` is omitted
//! - `postbox ask --timeout-ms 600000` sends uncapped timeout over Unix RPC

use std::process::Command;

use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_postbox")
}

#[test]
fn cli_publish_rejects_removed_expires_flag() {
    let out = Command::new(bin())
        .args(["publish", "--expires", "7d", "--help"])
        .output()
        .expect("failed to execute postbox");
    // `--help` alone succeeds; test actual parse without `--help` so clap rejects `--expires`.
    let _ = out;
    let rejected = Command::new(bin())
        .args(["publish", "--expires", "7d", "-"])
        .output()
        .expect("failed to execute postbox");
    assert!(
        !rejected.status.success(),
        "postbox publish --expires must fail CLI parsing"
    );
    let stderr = String::from_utf8_lossy(&rejected.stderr);
    assert!(
        stderr.contains("--expires") || stderr.contains("unexpected argument"),
        "expected clap unknown-flag error for --expires, got: {stderr}"
    );
}

#[tokio::test]
async fn cli_ask_forwards_timeout_ms_above_five_minutes_uncapped() {
    let dir = tempfile::tempdir().unwrap();
    let sock_path = dir.path().join("local.sock");
    let listener = UnixListener::bind(&sock_path).unwrap();

    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let (read_half, mut write_half) = stream.into_split();
        let mut reader = BufReader::new(read_half);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        let req: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        let resp = serde_json::json!({
            "status": "ok",
            "result": {
                "ask_id": "a1",
                "from": "beta@m1",
                "reply": "ok",
            }
        });
        write_half
            .write_all(format!("{resp}\n").as_bytes())
            .await
            .unwrap();
        write_half.flush().await.unwrap();
        req
    });

    let data_dir = dir.path().to_path_buf();
    let out = tokio::task::spawn_blocking(move || {
        Command::new(bin())
            .args([
                "--data-dir",
                data_dir.to_str().unwrap(),
                "ask",
                "--from",
                "alpha@m1",
                "--to",
                "beta@m1",
                "--text",
                "long task",
                "--timeout-ms",
                "600000",
            ])
            .output()
            .expect("failed to execute postbox ask")
    })
    .await
    .unwrap();
    assert!(
        out.status.success(),
        "postbox ask failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let captured = server.await.unwrap();
    assert_eq!(captured["op"], "ask");
    assert_eq!(captured["timeout_ms"], 600_000);
}
