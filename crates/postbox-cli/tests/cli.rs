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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_end_to_end_publish_trash_and_backup() {
    use std::io::Write;
    use std::process::Stdio;

    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = TempDir::new("postbox-cli-v03-test");
    let db_path = dir.path().join("postbox.db");

    let mut store = Store::open(&db_path, Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "web", 1)
        .unwrap();
    let agent_tok = store
        .issue_token(&Principal::Agent { id: "worker-1".into() }, "pi", 1)
        .unwrap();
    let seeded_thread = store
        .create_thread("trash-cli-thread", "Trash CLI Thread", Store::target_any(), [], 10)
        .unwrap();
    let state = AppState::new(store);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = format!("http://{addr}");
    let srv_state = Arc::clone(&state);
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router(srv_state)).await;
    });

    // 1. `postbox publish` from --file with --kind, --title, --thread, --private, --json.
    let md_path = dir.path().join("summary.md");
    std::fs::write(&md_path, "# Release Notes\n\nAll systems nominal.\n").unwrap();
    let pub_file = Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &agent_tok,
            "publish",
            "--kind",
            "markdown",
            "--title",
            "Release Notes",
            "--thread",
            &seeded_thread.id,
            "--private",
            "--file",
            md_path.to_str().unwrap(),
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        pub_file.status.success(),
        "publish --file failed: {}",
        String::from_utf8_lossy(&pub_file.stderr)
    );
    let pub_json: serde_json::Value = serde_json::from_slice(&pub_file.stdout).unwrap();
    let art_id = pub_json["artifact"]["id"].as_str().unwrap().to_string();
    assert_eq!(pub_json["artifact"]["kind"], "markdown");
    assert_eq!(pub_json["artifact"]["private"], true);
    assert_eq!(pub_json["artifact"]["thread_id"], seeded_thread.id);

    // 2. `postbox publish` from stdin with --kind html --title --json.
    let mut stdin_child = Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &agent_tok,
            "publish",
            "--kind",
            "html",
            "--title",
            "Stdin HTML",
            "--json",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    stdin_child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(b"<h1>Hello from stdin</h1>")
        .unwrap();
    let stdin_out = stdin_child.wait_with_output().unwrap();
    assert!(
        stdin_out.status.success(),
        "publish stdin failed: {}",
        String::from_utf8_lossy(&stdin_out.stderr)
    );
    let stdin_json: serde_json::Value = serde_json::from_slice(&stdin_out.stdout).unwrap();
    assert_eq!(stdin_json["artifact"]["kind"], "html");
    assert_eq!(stdin_json["artifact"]["title"], "Stdin HTML");

    // 3. `postbox publish` without --json emits concise human summary for form kind.
    let form_path = dir.path().join("approve.json");
    std::fs::write(
        &form_path,
        r#"{"description":"Ship v0.3?","fields":[{"id":"ok","label":"Ship?","type":"confirm","required":true}]}"#,
    )
    .unwrap();
    let pub_human = Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &agent_tok,
            "publish",
            "--kind",
            "form",
            "--title",
            "Ship Gate",
            "--file",
            form_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        pub_human.status.success(),
        "publish form failed: {}",
        String::from_utf8_lossy(&pub_human.stderr)
    );
    let human_stdout = String::from_utf8_lossy(&pub_human.stdout);
    assert!(human_stdout.contains("Published form artifact"));
    assert!(human_stdout.contains("Ship Gate"));

    // 4. Trash thread & artifact via Store/API, then exercise `postbox trash list|restore|purge`.
    {
        let mut s = state.store.lock().unwrap();
        s.trash_thread(&seeded_thread.id, "owner", 1000, postbox_store::DEFAULT_TRASH_TTL_SECS)
            .unwrap();
        s.trash_artifact(&art_id, "owner", 1000, postbox_store::DEFAULT_TRASH_TTL_SECS)
            .unwrap();
    }

    // Agent token MUST be rejected on `postbox trash list`.
    let agent_trash = Command::new(bin)
        .args(["--server", &server, "--token", &agent_tok, "trash", "list"])
        .output()
        .unwrap();
    assert!(
        !agent_trash.status.success(),
        "agent token must not list trash"
    );

    // Human token lists both trashed items.
    let trash_list = Command::new(bin)
        .args(["--server", &server, "--token", &human_tok, "trash", "list"])
        .output()
        .unwrap();
    assert!(
        trash_list.status.success(),
        "trash list failed: {}",
        String::from_utf8_lossy(&trash_list.stderr)
    );
    let listed: serde_json::Value = serde_json::from_slice(&trash_list.stdout).unwrap();
    assert_eq!(listed["threads"].as_array().unwrap().len(), 1);
    assert_eq!(listed["artifacts"].as_array().unwrap().len(), 1);

    // Restore artifact (auto-detected kind) and thread (explicit --kind thread).
    let restore_art = Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &human_tok,
            "trash",
            "restore",
            &art_id,
        ])
        .output()
        .unwrap();
    assert!(
        restore_art.status.success(),
        "trash restore artifact failed: {}",
        String::from_utf8_lossy(&restore_art.stderr)
    );

    let restore_thr = Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &human_tok,
            "trash",
            "restore",
            &seeded_thread.id,
            "--kind",
            "thread",
        ])
        .output()
        .unwrap();
    assert!(
        restore_thr.status.success(),
        "trash restore thread failed: {}",
        String::from_utf8_lossy(&restore_thr.stderr)
    );

    // Trash both again and purge via CLI.
    {
        let mut s = state.store.lock().unwrap();
        s.trash_thread(&seeded_thread.id, "owner", 1100, postbox_store::DEFAULT_TRASH_TTL_SECS)
            .unwrap();
        s.trash_artifact(&art_id, "owner", 1100, postbox_store::DEFAULT_TRASH_TTL_SECS)
            .unwrap();
    }

    let purge_art = Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &human_tok,
            "trash",
            "purge",
            &art_id,
            "--kind",
            "artifact",
        ])
        .output()
        .unwrap();
    assert!(
        purge_art.status.success(),
        "trash purge artifact failed: {}",
        String::from_utf8_lossy(&purge_art.stderr)
    );

    let purge_thr = Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &human_tok,
            "trash",
            "purge",
            &seeded_thread.id,
        ])
        .output()
        .unwrap();
    assert!(
        purge_thr.status.success(),
        "trash purge thread failed: {}",
        String::from_utf8_lossy(&purge_thr.stderr)
    );

    let empty_trash = Command::new(bin)
        .args(["--server", &server, "--token", &human_tok, "trash", "list"])
        .output()
        .unwrap();
    assert!(empty_trash.status.success());
    let empty_json: serde_json::Value = serde_json::from_slice(&empty_trash.stdout).unwrap();
    assert!(empty_json["threads"].as_array().unwrap().is_empty());
    assert!(empty_json["artifacts"].as_array().unwrap().is_empty());

    // 5. `postbox backup <dest> --data-dir <dir>` while live WAL database is open!
    let backup_dest = dir.path().join("backups").join("snapshot.db");
    let backup_out = Command::new(bin)
        .args([
            "backup",
            backup_dest.to_str().unwrap(),
            "--data-dir",
            dir.path().to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        backup_out.status.success(),
        "postbox backup failed: {}",
        String::from_utf8_lossy(&backup_out.stderr)
    );
    let backup_json: serde_json::Value = serde_json::from_slice(&backup_out.stdout).unwrap();
    assert_eq!(backup_json["ok"], true);
    assert!(backup_json["bytes"].as_u64().unwrap() > 0);
    assert!(backup_dest.is_file());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&backup_dest).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "backup database must have 0600 permissions");
    }

    // Open backed-up DB and verify committed artifacts & tokens survived intact.
    let restored_store = Store::open(&backup_dest, Config::default()).unwrap();
    assert_eq!(restored_store.list_tokens().unwrap().len(), 2);
    assert_eq!(
        restored_store.list_artifacts(None, true, 50).unwrap().len(),
        2,
        "backup must contain the 2 remaining active artifacts (stdin html + form)"
    );

    // Backing up onto the live source DB itself must fail safely.
    let self_backup = Command::new(bin)
        .args([
            "backup",
            db_path.to_str().unwrap(),
            "--data-dir",
            dir.path().to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        !self_backup.status.success(),
        "backup onto live source database must be rejected"
    );

    srv.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_serve_hub_reports_mode_vapid_key_and_sweeps_expired_trash() {
    use std::time::Duration;

    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = TempDir::new("postbox-serve-hub-v03");
    let db_path = dir.path().join("postbox.db");

    // Seed human token and an already-expired trashed thread in SQLite before starting server.
    let human_tok = {
        let mut store = Store::open(&db_path, Config::default()).unwrap();
        let tok = store
            .issue_token(&Principal::Human { id: "owner".into() }, "hub-admin", 1)
            .unwrap();
        let t = store
            .create_thread("expired-trash", "Expired Trash Item", Store::target_any(), [], 10)
            .unwrap();
        store.trash_thread(&t.id, "owner", 10, 1).unwrap();
        tok
    };

    let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = probe.local_addr().unwrap().port();
    drop(probe);
    let bind_addr = format!("127.0.0.1:{port}");
    let base_url = format!("http://{bind_addr}");

    let mut daemon = Command::new(bin)
        .env("POSTBOX_VAPID_PUBLIC_KEY", "BEl62iUYgUivxIkv69yViEuiBIa-test-vapid")
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "serve",
            "--mode",
            "hub",
            "--addr",
            &bind_addr,
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();

    // Wait for /healthz and background sweeper tick (1s).
    let mut ready = false;
    for _ in 0..40 {
        if let Ok(resp) = postbox_server::federation::http_request(
            "GET",
            &format!("{base_url}/healthz"),
            None,
            None,
            Duration::from_millis(250),
        )
        .await
            && resp.status == 200
        {
            ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(ready, "hub server did not become healthy");

    // Check GET /api/push/vapid-public-key returns enabled=true and the configured public_key.
    let vapid_resp = postbox_server::federation::http_request(
        "GET",
        &format!("{base_url}/api/push/vapid-public-key"),
        Some(&human_tok),
        None,
        Duration::from_secs(2),
    )
    .await
    .unwrap();
    assert_eq!(vapid_resp.status, 200);
    let vapid_json: serde_json::Value = serde_json::from_str(&vapid_resp.body).unwrap();
    assert_eq!(vapid_json["enabled"], true);
    assert_eq!(
        vapid_json["public_key"],
        "BEl62iUYgUivxIkv69yViEuiBIa-test-vapid"
    );

    // Wait briefly for the 1s background sweeper to purge the expired trash item.
    let mut swept = false;
    for _ in 0..30 {
        let status_resp = postbox_server::federation::http_request(
            "GET",
            &format!("{base_url}/api/admin/status"),
            Some(&human_tok),
            None,
            Duration::from_secs(2),
        )
        .await
        .unwrap();
        assert_eq!(status_resp.status, 200);
        let status_json: serde_json::Value = serde_json::from_str(&status_resp.body).unwrap();
        assert_eq!(status_json["mode"], "hub");
        assert_eq!(status_json["push_enabled"], true);
        if status_json["trash_total"].as_u64() == Some(0) {
            swept = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let _ = daemon.kill();
    let _ = daemon.wait();
    assert!(swept, "background sweeper did not purge expired trash row");
}
