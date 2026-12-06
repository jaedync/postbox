//! End-to-end CLI subcommand tests against a live Postbox HTTP server.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use postbox_core::{Config, Principal};
use postbox_server::{router, AppState};
use postbox_store::Store;
use tokio::net::TcpListener;

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_end_to_end_login_tokens_threads_search_and_ask_human() {
    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = TempDir::new("postbox-cli-test");

    let mut store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "bootstrap", 1)
        .unwrap();
    let state = AppState::new(store);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = format!("http://{addr}");
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router(Arc::clone(&state))).await;
    });

    // 1. Device login (--no-poll) + human approve.
    let login_start = Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "login",
            "--server",
            &server,
            "--scope",
            "agent",
            "--no-poll",
        ])
        .output()
        .unwrap();
    assert!(
        login_start.status.success(),
        "login start failed: {}",
        String::from_utf8_lossy(&login_start.stderr)
    );
    let started: serde_json::Value = serde_json::from_slice(&login_start.stdout).unwrap();
    let user_code = started["user_code"].as_str().unwrap();

    // Without --yes and with closed/empty stdin, approve cancels safely.
    let cancelled = Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "--server",
            &server,
            "--token",
            &human_tok,
            "approve",
            user_code,
        ])
        .stdin(std::process::Stdio::null())
        .output()
        .unwrap();
    assert!(
        !cancelled.status.success(),
        "approve without --yes and empty stdin must cancel"
    );
    let stderr_preview = String::from_utf8_lossy(&cancelled.stderr);
    assert!(
        stderr_preview.contains("requested_scope=agent"),
        "approve must print pending scope before confirming: {stderr_preview}"
    );

    let approve = Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "--server",
            &server,
            "--token",
            &human_tok,
            "approve",
            user_code,
            "--yes",
        ])
        .output()
        .unwrap();
    assert!(
        approve.status.success(),
        "approve failed: {}",
        String::from_utf8_lossy(&approve.stderr)
    );

    // 2. Token create, list, revoke.
    let tok_create = Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &human_tok,
            "token",
            "create",
            "--scope",
            "agent",
            "--label",
            "cli-worker",
        ])
        .output()
        .unwrap();
    assert!(tok_create.status.success());
    let created_tok: serde_json::Value = serde_json::from_slice(&tok_create.stdout).unwrap();
    let agent_tok = created_tok["token"].as_str().unwrap().to_string();
    let agent_tok_id = created_tok["id"].as_str().unwrap().to_string();

    let tok_list = Command::new(bin)
        .args(["--server", &server, "--token", &human_tok, "token", "list"])
        .output()
        .unwrap();
    assert!(tok_list.status.success());

    // 3. Thread create, list, show, post, claim, handoff, snooze, settle, and search.
    let t_create = Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &agent_tok,
            "thread",
            "create",
            "--slug",
            "cli-lifecycle",
            "--title",
            "CLI Lifecycle Verification",
        ])
        .output()
        .unwrap();
    assert!(t_create.status.success());
    let thread_id = serde_json::from_slice::<serde_json::Value>(&t_create.stdout).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    for args in [
        vec!["thread", "list"],
        vec!["thread", "show", &thread_id],
        vec!["thread", "post", &thread_id, "--body", "Unique needle phrase"],
        vec!["thread", "claim", &thread_id],
        vec!["thread", "handoff", &thread_id, "--target", "any"],
    ] {
        let out = Command::new(bin)
            .args(["--server", &server, "--token", &agent_tok])
            .args(&args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "command {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    let search = Command::new(bin)
        .args(["--server", &server, "--token", &agent_tok, "search", "needle"])
        .output()
        .unwrap();
    assert!(search.status.success());
    let hits: serde_json::Value = serde_json::from_slice(&search.stdout).unwrap();
    assert_eq!(hits.as_array().unwrap().len(), 1);

    let snooze = Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &human_tok,
            "thread",
            "snooze",
            &thread_id,
            "--for",
            "5m",
        ])
        .output()
        .unwrap();
    assert!(snooze.status.success());

    let settle = Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &human_tok,
            "thread",
            "settle",
            &thread_id,
        ])
        .output()
        .unwrap();
    assert!(settle.status.success());

    // 4. ask-human with a JSON form file.
    let form_path = dir.path().join("deploy-form.json");
    std::fs::write(
        &form_path,
        r#"{"questions":[{"id":"approve","label":"Proceed with rollout?","type":"boolean"}]}"#,
    )
    .unwrap();
    let ask_human = Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &agent_tok,
            "ask-human",
            "Release approval",
            "--form",
            form_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        ask_human.status.success(),
        "ask-human failed: {}",
        String::from_utf8_lossy(&ask_human.stderr)
    );
    let asked: serde_json::Value = serde_json::from_slice(&ask_human.stdout).unwrap();
    assert_eq!(asked["state"]["phase"], "inbox");

    // 5. Revoke agent token via CLI.
    let tok_revoke = Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &human_tok,
            "token",
            "revoke",
            &agent_tok_id,
        ])
        .output()
        .unwrap();
    assert!(tok_revoke.status.success());

    srv.abort();
}

#[test]
fn cli_token_bootstrap_creates_human_token_and_guards_duplicates() {
    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = TempDir::new("postbox-bootstrap-test");

    // First bootstrap succeeds and emits a one-time human token as JSON.
    let first = Command::new(bin)
        .args([
            "token",
            "bootstrap",
            "--data-dir",
            dir.path().to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        first.status.success(),
        "bootstrap failed: {}",
        String::from_utf8_lossy(&first.stderr)
    );
    let parsed: serde_json::Value = serde_json::from_slice(&first.stdout).unwrap();
    assert_eq!(parsed["scope"], "human");
    assert_eq!(parsed["principal_id"], "owner");
    let tok = parsed["token"].as_str().unwrap();
    assert!(tok.starts_with("pbx_"));

    // Second bootstrap without --force MUST fail.
    let dup = Command::new(bin)
        .args([
            "token",
            "bootstrap",
            "--data-dir",
            dir.path().to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!dup.status.success(), "duplicate bootstrap without --force must fail");

    // Third bootstrap with --force succeeds.
    let forced = Command::new(bin)
        .args([
            "token",
            "bootstrap",
            "--data-dir",
            dir.path().to_str().unwrap(),
            "--force",
            "--label",
            "recovery",
        ])
        .output()
        .unwrap();
    assert!(
        forced.status.success(),
        "bootstrap --force failed: {}",
        String::from_utf8_lossy(&forced.stderr)
    );
    let forced_json: serde_json::Value = serde_json::from_slice(&forced.stdout).unwrap();
    assert_eq!(forced_json["label"], "recovery");

    // Confirm both tokens exist and authenticate in SQLite.
    let store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
    assert_eq!(store.list_tokens().unwrap().len(), 2);
    assert!(store.authenticate(tok).unwrap().is_human());
}
