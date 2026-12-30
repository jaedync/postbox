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

struct LocalCli {
    state: Arc<AppState>,
    url: String,
    token: String,
    server: tokio::task::JoinHandle<()>,
}

impl LocalCli {
    async fn new() -> Self {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let agent = Principal::Agent {
            id: "writer".into(),
        };
        let token = store.issue_token(&agent, "cli", 1).unwrap();
        let state = AppState::new(store);
        let app = router(Arc::clone(&state));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            state,
            url,
            token,
            server,
        }
    }

    fn run(&self, args: &[&str]) -> std::process::Output {
        Command::new(env!("CARGO_BIN_EXE_postbox"))
            .env_clear()
            .env("POSTBOX_TOKEN", &self.token)
            .args(["--server", &self.url])
            .args(args)
            .output()
            .unwrap()
    }

    fn json(&self, args: &[&str]) -> serde_json::Value {
        let out = self.run(args);
        assert!(
            out.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).unwrap()
    }
}

impl Drop for LocalCli {
    fn drop(&mut self) {
        self.server.abort();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_threads_alias_lists_filters_and_shows_threads() {
    let cli = LocalCli::new().await;
    let created = cli.json(&["thread", "create", "--slug", "check", "--title", "Check"]);
    let list = cli.json(&["thread", "list"]);
    assert_eq!(list[0]["id"], created["id"]);
    let dir = TempDir::new("postbox-threads");
    for args in [
        &["thread"][..],
        &["thread", "--data-dir", dir.path().to_str().unwrap(), "list"],
        &["threads"],
        &["threads", "list"],
        &["threads", "--phase", "waiting_agent"],
        &["thread", "list", "--phase", "waiting_agent"],
    ] {
        assert_eq!(cli.json(args), list, "{args:?}");
    }
    let settled = cli.json(&["threads", "list", "--phase", "settled"]);
    assert_eq!(settled, serde_json::json!([]));
    assert_eq!(cli.json(&["threads", "--phase", "settled"]), settled);
    assert_eq!(cli.json(&["threads", "show", "check"]), list[0]);

    let unknown = cli.run(&["thread", "show", "unknown"]);
    assert!(!unknown.status.success());
    assert!(String::from_utf8_lossy(&unknown.stderr).contains("postbox thread list"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_thread_help_and_errors_explain_how_to_filter() {
    let cli = LocalCli::new().await;
    let help = cli.run(&["--help"]);
    assert!(String::from_utf8_lossy(&help.stdout).contains("alias: threads"));
    for args in [["thread", "list", "--help"], ["threads", "list", "--help"]] {
        let help = cli.run(&args);
        assert!(help.status.success());
        assert!(String::from_utf8_lossy(&help.stdout).contains("waiting_agent"));
    }
    let bad_phase = cli.run(&["thread", "list", "--phase", "waiting"]);
    assert_eq!(bad_phase.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&bad_phase.stderr).contains("waiting_agent"));
    let bad_filter = cli.run(&["threads", "--phase", "inbox", "show", "check"]);
    assert_eq!(bad_filter.status.code(), Some(2));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_publish_json_summary_omits_content_but_stores_the_full_artifact() {
    let cli = LocalCli::new().await;
    let dir = TempDir::new("postbox-summary");
    let path = dir.path().join("report.html");
    let html = "<p>test row</p>".repeat(10_000);
    assert_eq!(html.len(), 150_000);
    std::fs::write(&path, &html).unwrap();
    let thread = cli.json(&["thread", "create", "--slug", "review", "--title", "Review"]);
    let thread_id = thread["id"].as_str().unwrap();
    let file = path.to_str().unwrap();
    let mut args = vec!["publish", file, "--thread", thread_id, "--json"];
    let full = cli.json(&args);
    assert_eq!(
        full["revision"]["body_text"].as_str().unwrap().len(),
        html.len()
    );
    assert!(full["revision"]["rendered_html"].is_string());
    assert!(full["revision"]["payload"].is_object());

    args.push("--summary");
    let out = cli.run(&args);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "{stderr}");
    let size = out.stdout.len();
    assert!(size < 1024, "summary was {size} bytes");
    let summary: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let id = summary["artifact"]["id"].as_str().unwrap();
    let expected = serde_json::json!({
        "artifact": {
            "id": id, "kind": "html", "title": "report", "private": true,
            "current_rev": 1, "server_rev": 0, "thread_id": thread_id,
        },
        "event_seq": cli.state.event_journal.head_seq(), "warning_count": 0,
        "web_ui_url": format!("{}/a/{id}", cli.url),
    });
    assert_eq!(summary, expected);
    let store = cli.state.store.lock().unwrap();
    let saved = store.get_artifact(id, None).unwrap();
    assert!(saved.revision.body_text == html, "published HTML changed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_publish_explains_summary_and_file_errors() {
    let cli = LocalCli::new().await;
    let help = cli.run(&["publish", "--help"]);
    assert!(String::from_utf8_lossy(&help.stdout).contains("--summary"));
    let no_json = cli.run(&["publish", "--summary"]);
    assert_eq!(no_json.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&no_json.stderr).contains("--json"));
    let dir = TempDir::new("postbox-summary-errors");
    let missing = dir.path().join("missing.html");
    let file = missing.to_str().unwrap();
    let out = cli.run(&["publish", "--json", "--summary", "--file", file]);
    assert!(!out.status.success());
    assert!(out.stdout.is_empty());
    assert!(String::from_utf8_lossy(&out.stderr).contains("missing.html"));
    let empty = cli.run(&["publish", "--json", "--summary"]);
    assert!(!empty.status.success());
    assert!(empty.stdout.is_empty());
    assert!(String::from_utf8_lossy(&empty.stderr).contains("stdin"));

    let form = dir.path().join("invalid.json");
    std::fs::write(&form, "{}").unwrap();
    let rejected =
        cli.run(&["publish", "--json", "--summary", "--kind", "form", form.to_str().unwrap()]);
    assert!(!rejected.status.success());
    assert!(rejected.stdout.is_empty());
    assert!(String::from_utf8_lossy(&rejected.stderr).contains("HTTP 400"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_publish_creates_inbox_thread_by_default_and_supports_no_thread_opt_out() {
    let cli = LocalCli::new().await;
    let dir = TempDir::new("postbox-publish-thread");
    let report_path = dir.path().join("audit.md");
    std::fs::write(&report_path, "# Audit Report\n\nAll checks passed.\n").unwrap();
    let file = report_path.to_str().unwrap();

    // Default `postbox publish` without `--thread` creates an inbox thread without an approval gate.
    let published = cli.json(&["publish", file, "--title", "Audit Report", "--json"]);
    let tid = published["artifact"]["thread_id"]
        .as_str()
        .expect("default publish must create a linked inbox thread");
    let inbox_threads = cli.json(&["threads", "--phase", "inbox"]);
    let thread = inbox_threads
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"].as_str() == Some(tid))
        .expect("published report thread must appear in inbox");
    assert_eq!(thread["record"]["state"]["phase"], "inbox");
    assert_eq!(thread["record"]["approval"]["pending"], false);
    assert_eq!(thread["artifact_id"], published["artifact"]["id"]);

    // `--no-thread` publishes a standalone artifact with thread_id = null.
    let standalone = cli.json(&[
        "publish",
        file,
        "--title",
        "Standalone Report",
        "--no-thread",
        "--json",
    ]);
    assert!(
        standalone["artifact"]["thread_id"].is_null(),
        "--no-thread must keep thread_id null"
    );

    // Combining `--thread` and `--no-thread` is rejected by clap.
    let conflict = cli.run(&["publish", file, "--thread", tid, "--no-thread"]);
    assert_eq!(conflict.status.code(), Some(2));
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
        r#"{"fields":[{"type":"confirm","id":"approve","label":"Proceed with rollout?","required":true}]}"#,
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
    assert!(asked["artifact_id"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(asked["event_seq"].as_u64().is_some());
    assert!(asked["web_ui_url"].as_str().is_some_and(|u| u.contains("/a/")));
    assert!(asked["watch_command"]
        .as_str()
        .is_some_and(|c| c.starts_with("postbox watch --artifact ")));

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
fn cli_channels_import_gives_old_threads_a_channel_and_a_second_run_changes_nothing() {
    let tmp = TempDir::new("cli-channels-import");
    let run = |data: &Path, args: &[&str], plan: serde_json::Value| {
        let mut child = Command::new(env!("CARGO_BIN_EXE_postbox"))
            .arg("--data-dir").arg(data).args(["channels", "import"]).args(args)
            .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped())
            .spawn().unwrap();
        // A command that refuses its flags does not read the plan.
        let _ = std::io::Write::write_all(&mut child.stdin.take().unwrap(), plan.to_string().as_bytes());
        let out = child.wait_with_output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr);
        (out.status.success(), text)
    };
    let (ok, text) = run(tmp.path(), &["--local-db"], serde_json::json!({}));
    assert!(!ok && text.contains("does not exist"), "{text}");
    assert!(!tmp.path().join("postbox.db").exists(), "a wrong folder gets no database");

    let db = tmp.path().join("postbox.db");
    let mut store = Store::open(&db, Config::default()).unwrap();
    let ids: Vec<_> = ["one", "two"].iter().map(|slug| store.create_thread(slug, slug, Store::target_any(), [], 10).unwrap().id).collect();
    store.create_channel("infra", "Made by hand", 11).unwrap();
    store.place_thread(&ids[1], "infra", postbox_store::channels::Mover::Person, 12).unwrap();
    drop(store);
    let plan = serde_json::json!({
        "channels": [{"name": "infra", "purpose": "From the plan"}, {"name": "Postbox", "purpose": "The hub"}],
        "threads": { &ids[0]: "postbox", &ids[1]: "postbox", "gone": "postbox" },
    });
    assert!(!run(tmp.path(), &[], plan.clone()).0, "the command names the database that it changes");
    let counts = |text: &str| {
        let done: serde_json::Value = serde_json::from_str(text).unwrap();
        ["channels_made", "channels_kept", "threads_placed", "threads_kept", "threads_missing"].map(|key| done[key].as_u64().unwrap())
    };
    let (ok, text) = run(tmp.path(), &["--local-db"], plan.clone());
    assert!(ok, "{text}");
    assert_eq!(counts(&text), [1, 1, 1, 1, 1]);
    assert_eq!(counts(&run(tmp.path(), &["--local-db"], plan).1), [0, 2, 0, 2, 1]);
    let (ok, text) = run(tmp.path(), &["--local-db"], serde_json::json!({"threads": {"gone": "none"}}));
    assert!(!ok && text.contains("none"), "{text}");

    // One wrong name stops the plan before the first write.
    let mut store = Store::open(&db, Config::default()).unwrap();
    let late = store.create_thread("late", "Late", Store::target_any(), [], 20).unwrap().id;
    let last = store.create_thread("last", "Last", Store::target_any(), [], 21).unwrap().id;
    store.create_channel("old", "", 22).unwrap();
    let archive = postbox_store::channels::ChannelChange { purpose: None, state: Some(postbox_store::channels::ChannelState::Archived) };
    store.change_channel("old", &archive, 23).unwrap();
    drop(store);
    let closed = serde_json::json!({"channels": [{"name": "old"}], "threads": {&last: "old"}});
    let (ok, text) = run(tmp.path(), &["--local-db"], closed);
    assert!(!ok && text.contains("#old"), "{text}");
    let wrong = serde_json::json!({"channels": [{"name": "new"}], "threads": {&late: "new", &last: "postbox-web"}});
    let (ok, text) = run(tmp.path(), &["--local-db"], wrong);
    assert!(!ok && text.contains("#postbox-web") && text.contains(&last), "{text}");
    for (name, purpose, reason) in [("general", String::new(), "#general"), ("late", "p".repeat(201), "at most 200")] {
        let wrong = serde_json::json!({"channels": [{"name": "new"}, {"name": name, "purpose": purpose}], "threads": {&late: "new"}});
        let (ok, text) = run(tmp.path(), &["--local-db"], wrong);
        assert!(!ok && text.contains(reason), "{text}");
    }

    let store = Store::open(&db, Config::default()).unwrap();
    assert!(store.get_channel("new").is_err() && store.list_placements().unwrap().iter().all(|place| place.thread_id != late && place.thread_id != last));
    let places: std::collections::BTreeMap<_, _> = store.list_placements().unwrap().into_iter().map(|place| (place.thread_id, place.channel)).collect();
    assert_eq!((places[&ids[0]].as_str(), places[&ids[1]].as_str()), ("postbox", "infra"));
    assert_eq!(store.get_channel("infra").unwrap().purpose, "Made by hand");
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

#[cfg(unix)]
fn backup_to_data_path(data: &Path, dest: &Path) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_postbox"))
        .arg("backup").arg(dest).arg("--data-dir").arg(data).output().unwrap()
}

#[cfg(unix)]
#[test]
fn backup_preserves_the_active_serve_lock_inode() {
    use rustix::fs::{flock, FlockOperation::NonBlockingLockExclusive};
    use std::fs::File;
    use std::os::unix::fs::{MetadataExt, symlink};

    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    let _store = Store::open(data.join("postbox.db"), Config::default()).unwrap();
    let path = data.join("serve.lock");
    let lock = File::create_new(&path).unwrap();
    flock(&lock, NonBlockingLockExclusive).unwrap();
    symlink(data, data.join("alias")).unwrap();
    for target in [path.clone(), data.join("alias/serve.lock")] {
        let out = backup_to_data_path(data, &target);
        let reopened = File::open(&path).unwrap();
        assert_eq!(
            reopened.metadata().unwrap().ino(),
            lock.metadata().unwrap().ino(),
            "backup replaced the locked inode"
        );
        assert_eq!(flock(&reopened, NonBlockingLockExclusive), Err(rustix::io::Errno::WOULDBLOCK));
        assert!(!out.status.success(), "accepted {target:?}");
    }
}

#[cfg(unix)]
#[test]
fn backup_reserves_local_socket_and_lock_names_before_creation() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    let _store = Store::open(data.join("postbox.db"), Config::default()).unwrap();
    let alias = data.join("alias");
    symlink(data, &alias).unwrap();
    for name in ["local.sock", "serve.lock"] {
        let path = data.join(name);
        for target in [path.clone(), alias.join(name), alias.join(name).join("copy.db")] {
            assert!(!backup_to_data_path(data, &target).status.success(), "accepted {target:?}");
            assert!(!path.exists());
        }
        let other = data.join("archives").join(name);
        assert!(backup_to_data_path(data, &other).status.success());
    }
    let socket = data.join("local.sock");
    std::fs::write(&socket, b"reserved").unwrap();
    assert!(!backup_to_data_path(data, &socket).status.success());
    assert_eq!(std::fs::read(socket).unwrap(), b"reserved");
}

#[cfg(unix)]
#[test]
fn backup_reserves_data_names_in_any_ascii_case() {
    use std::os::unix::fs::symlink;

    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    std::fs::create_dir(&data).unwrap();
    let _store = Store::open(data.join("postbox.db"), Config::default()).unwrap();
    let alias = dir.path().join("alias");
    symlink(&data, &alias).unwrap();
    for mixed in [
        "Serve.Lock", "Local.Sock", "PostBox.DB", "PostBox.Db-Wal", "postbox.DB-Shm", "Postbox.Db-Journal",
    ] {
        let uppercase = mixed.to_ascii_uppercase();
        for name in [uppercase.as_str(), mixed] {
            let nested = alias.join(name).join("copy.db");
            for dest in [data.join(name), alias.join(name), nested] {
                let out = backup_to_data_path(&data, &dest);
                assert!(!out.status.success(), "accepted {dest:?}");
            }
            assert!(!alias.join(name).is_dir(), "created a reserved directory: {name}");
        }
    }
    for dest in [data.join("SERVE.LOCK.bak"), data.join("archive/POSTBOX.DB"), dir.path().join("LOCAL.SOCK")] {
        let out = backup_to_data_path(&data, &dest);
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }
}

#[cfg(unix)]
#[test]
fn backup_identifies_special_files_at_either_endpoint() {
    use rustix::fs::{CWD, Mode, mkfifoat};

    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    let _store = Store::open(data.join("postbox.db"), Config::default()).unwrap();
    let pipe = data.join("pipe");
    mkfifoat(CWD, &pipe, Mode::RUSR).unwrap();
    let other = data.join("other");
    std::fs::create_dir(&other).unwrap();
    mkfifoat(CWD, other.join("postbox.db"), Mode::RUSR).unwrap();
    for out in [backup_to_data_path(data, &pipe), backup_to_data_path(&other, &data.join("copy.db"))] {
        assert!(!out.status.success());
        let error = String::from_utf8_lossy(&out.stderr);
        assert!(error.contains("special file"), "{error}");
    }
}

#[cfg(unix)]
#[test]
fn backup_blocks_wal_shm_and_symlinks_and_preserves_readonly_source() {
    use postbox_store::rusqlite::{Connection, OpenFlags};
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt};

    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    let src = data.join("postbox.db");
    let dest = data.join("backups/copy.db");
    let refuse = |to: &Path| assert!(!backup_to_data_path(data, to).status.success(), "accepted {to:?}");
    refuse(&dest);
    assert!(!src.exists());
    let db = Connection::open(&src).unwrap();
    db.execute_batch("CREATE TABLE legacy(n); INSERT INTO legacy VALUES(1);").unwrap();
    let alias = data.join("alias");
    symlink(data, &alias).unwrap();
    for name in ["postbox.db-wal", "postbox.db-shm", "postbox.db-journal"] {
        let file = data.join(name);
        assert!(!file.exists());
        refuse(&file);
        refuse(&alias.join(name));
        refuse(&alias.join(name).join("copy.db"));
        assert!(!file.exists(), "backup created a directory at {name}");
    }
    refuse(&src);
    refuse(data);
    refuse(Path::new(""));
    refuse(&data.join("missing/dir/"));
    refuse(&data.join("missing/dir/."));
    assert!(!data.join("missing").exists());
    let fifo = data.join("pipe");
    rustix::fs::mkfifoat(rustix::fs::CWD, &fifo, rustix::fs::Mode::RUSR).unwrap();
    refuse(&fifo);
    db.execute_batch("PRAGMA journal_mode=WAL; INSERT INTO legacy VALUES(2);").unwrap();
    for name in ["postbox.db-wal", "postbox.db-shm"] {
        let file = data.join(name);
        assert!(file.is_file());
        refuse(&file);
    }
    fs::write(data.join("existing"), b"original").unwrap();
    for name in ["postbox.db", "postbox.db-wal", "existing", "absent"] {
        let link = data.join(format!("link-{name}"));
        symlink(data.join(name), &link).unwrap();
        refuse(&link);
        assert!(link.is_symlink());
    }
    assert_eq!(fs::read(data.join("existing")).unwrap(), b"original");
    let linked = data.join("linked");
    fs::create_dir(&linked).unwrap();
    symlink(&src, linked.join("postbox.db")).unwrap();
    assert!(!backup_to_data_path(&linked, &dest).status.success());
    assert!(!dest.exists());

    let snapshot = || {
        let out = backup_to_data_path(data, &dest);
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let json: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        let meta = fs::metadata(&dest).unwrap();
        assert_eq!(json["bytes"], meta.len());
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        let copy = Connection::open_with_flags(&dest, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let sum: i64 = copy.query_row("SELECT sum(n) FROM legacy", [], |r| r.get(0)).unwrap();
        assert_eq!(sum, 3, "snapshot must include committed WAL rows");
        let tables: i64 = copy.query_row("SELECT count(*) FROM sqlite_schema", [], |r| r.get(0)).unwrap();
        assert_eq!(tables, 1, "backup must not install the Postbox schema");
    };
    snapshot();
    drop(db);
    fs::set_permissions(&src, fs::Permissions::from_mode(0o400)).unwrap();
    let modified = fs::metadata(&src).unwrap().modified().unwrap();
    let original = fs::read(&src).unwrap();
    snapshot();
    assert_eq!(fs::metadata(&src).unwrap().modified().unwrap(), modified);
    assert_eq!(fs::read(&src).unwrap(), original);

    let broken = data.join("broken");
    fs::create_dir(&broken).unwrap();
    fs::write(broken.join("postbox.db"), b"not a database").unwrap();
    let previous = fs::read(&dest).unwrap();
    assert!(!backup_to_data_path(&broken, &dest).status.success());
    assert_eq!(fs::read(&dest).unwrap(), previous);
    for entry in fs::read_dir(dest.parent().unwrap()).unwrap() {
        assert!(!entry.unwrap().file_name().to_string_lossy().starts_with(".postbox-backup-"));
    }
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

    // 3. `postbox publish` without --json prints only the link.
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
    assert!(human_stdout.starts_with(&format!("{server}/a/")), "{human_stdout}");
    assert_eq!(human_stdout.lines().count(), 1);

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

    // A hub with artifact files gets one note on stderr, and a hub without them gets none.
    let restored_dir = dir.path().join("restored");
    std::fs::create_dir_all(&restored_dir).unwrap();
    std::fs::copy(&backup_dest, restored_dir.join("postbox.db")).unwrap();
    let blobs = restored_dir.join("blobs");
    for note_lines in [0, 1] {
        let copy = restored_dir.join("copy.db");
        let run = Command::new(bin)
            .args(["backup", copy.to_str().unwrap(), "--data-dir", restored_dir.to_str().unwrap()])
            .output()
            .unwrap();
        assert!(run.status.success());
        let note = String::from_utf8(run.stderr).unwrap();
        assert_eq!(note.lines().count(), note_lines, "{note}");
        assert_eq!(note.contains(blobs.to_str().unwrap()), note_lines == 1, "{note}");
        let answer: serde_json::Value = serde_json::from_slice(&run.stdout).unwrap();
        assert_eq!(answer["ok"], true);
        std::fs::create_dir_all(&blobs).unwrap();
    }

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
    let ready_deadline = std::time::Instant::now() + Duration::from_secs(5);
    let ready = loop {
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
            break true;
        }
        if std::time::Instant::now() >= ready_deadline {
            break false;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert!(ready, "hub server did not become healthy");

    // A public key alone cannot send push notifications.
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
    assert_eq!(vapid_json["enabled"], false);
    assert!(vapid_json["public_key"].is_null());

    // Wait briefly for the 1s background sweeper to purge the expired trash item.
    let sweep_deadline = std::time::Instant::now() + Duration::from_secs(5);
    let swept = loop {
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
        assert_eq!(status_json["push_enabled"], false);
        if status_json["trash_total"].as_u64() == Some(0) {
            break true;
        }
        if std::time::Instant::now() >= sweep_deadline {
            break false;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let _ = daemon.kill();
    let _ = daemon.wait();
    assert!(swept, "background sweeper did not purge expired trash row");
}

#[tokio::test]
async fn cli_serve_journals_each_expired_lease_and_snooze_once_for_wait_and_sse() {
    use postbox_core::ThreadState;
    use postbox_server::federation::http_request;
    use serde_json::Value;
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::time::timeout;

    let dir = TempDir::new("postbox-sweep");
    let mut store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
    let token = store
        .issue_token(&Principal::Human { id: "owner".into() }, "reader", 1)
        .unwrap();
    let expired = ThreadState::Working {
        owner: "worker".into(),
        lease_until: 10,
    };
    let lease = store
        .create_thread("lease", "Lease", expired, [], 1)
        .unwrap();
    let due = ThreadState::Snoozed { wake_at: 10 };
    let snooze = store.create_thread("due", "Due", due, [], 1).unwrap();
    let later = ThreadState::Snoozed { wake_at: u64::MAX };
    store.create_thread("later", "Later", later, [], 1).unwrap();
    drop(store);

    // Read the bound address from the daemon instead of racing another process for a free port.
    let mut daemon = tokio::process::Command::new(env!("CARGO_BIN_EXE_postbox"))
        .env_clear()
        .arg("--data-dir")
        .arg(dir.path())
        .args(["serve", "--mode", "hub", "--addr", "127.0.0.1:0"])
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let limit = Duration::from_secs(15);
    let mut output = BufReader::new(daemon.stdout.take().unwrap()).lines();
    let ready = timeout(limit, output.next_line())
        .await
        .expect("daemon did not report its listening address")
        .unwrap()
        .expect("daemon exited before startup");
    let addr = ready
        .split_whitespace()
        .find_map(|word| word.strip_prefix("http://"))
        .unwrap();
    assert_ne!(addr, "127.0.0.1:0", "the daemon must report its bound port");

    let mut sequences = Vec::new();
    for (id, phase) in [(lease.id, "waiting_agent"), (snooze.id, "inbox")] {
        let query = format!("thread_id={id}&since=0");
        let url = format!("http://{addr}/api/wait?{query}&timeout_ms=2000");
        let wait = http_request("GET", &url, Some(&token), None, limit)
            .await
            .unwrap();
        assert_eq!(wait.status, 200, "missing {phase} event: {}", wait.body);
        let matched: Value = serde_json::from_str(&wait.body).unwrap();
        let event = &matched["event"];
        assert_eq!(event["kind"], "thread_state_changed");
        assert_eq!(event["thread_id"], id);
        assert_eq!(event["phase"], phase);
        assert_eq!(event["actor"], "clock");
        assert_eq!(event["deliveries"], serde_json::json!([]));
        sequences.push(event["seq"].as_u64().unwrap());

        let mut sock = tokio::net::TcpStream::connect(addr).await.unwrap();
        let request = format!(
            "GET /api/events?{query} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nAccept: text/event-stream\r\n\r\n"
        );
        sock.write_all(request.as_bytes()).await.unwrap();
        let mut lines = BufReader::new(sock).lines();
        let replay = timeout(limit, async {
            while let Some(line) = lines.next_line().await.unwrap() {
                if let Some(data) = line.strip_prefix("data:") {
                    return serde_json::from_str::<Value>(data.trim()).unwrap();
                }
            }
            panic!("SSE closed before it replayed {phase}");
        })
        .await
        .unwrap();
        assert_eq!(&replay, event);
    }
    sequences.sort_unstable();
    assert_eq!(sequences, [1, 2]);
    let url = format!("http://{addr}/api/wait?since=2&timeout_ms=1");
    let rest = http_request("GET", &url, Some(&token), None, limit)
        .await
        .unwrap();
    assert_eq!(rest.status, 408, "extra sweep event: {}", rest.body);
    daemon.kill().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_watch_thread_skips_reissued_deliveries_between_posts() {
    use postbox_server::events::ResponseEventKind;

    let cli = LocalCli::new().await;
    let topic = cli
        .state
        .store
        .lock()
        .unwrap()
        .create_thread("topic", "Topic", Store::target_any(), [], 1)
        .unwrap();
    for (message, peer, rerouted) in [
        ("first", "writer@one", false),
        ("first", "writer@two", true),
        ("second", "writer@two", false),
    ] {
        cli.state.event_journal.publish(
            ResponseEventKind::ThreadReply {
                thread_id: topic.id.clone(),
                message_id: message.into(),
                actor: "owner".into(),
                actor_handle: None,
                via: "human".into(),
                message_kind: "comment".into(),
                body: message.into(),
                notify_peer: Some(peer.into()),
                delivery_id: Some(format!("{message}-{peer}").into()),
                rerouted,
                notified: Box::default(),
            },
            1,
        );
    }
    let watch = |flag: &str, target: &str, since: &str| {
        cli.json(&[
            "watch",
            flag,
            target,
            "--since",
            since,
            "--once",
            "--timeout",
            "5s",
        ])
    };
    assert_eq!(watch("--thread", &topic.id, "0")["seq"], 1);
    assert_eq!(watch("--thread", &topic.id, "1")["seq"], 3);
    assert_eq!(watch("--peer", "writer@two", "1")["seq"], 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_watch_reports_replay_gaps_only_on_stderr_and_preserves_exit_codes() {
    use axum::{Json, Router, extract::Query, http::StatusCode, routing::get};
    use serde_json::{Value, json};
    use std::collections::HashMap;

    async fn wait(Query(q): Query<HashMap<String, u64>>) -> (StatusCode, Json<Value>) {
        let response = match q["since"] {
            1 => json!({"matched": false, "timeout": true, "last_seq": 10, "missed": 7}),
            10 => json!({
                "matched": true, "missed": 3, "event": {"kind": "thread_reply", "seq": 14}
            }),
            20 => json!({
                "matched": true, "failed": true, "missed": 1,
                "event": {"kind": "ask_failed", "seq": 22}
            }),
            30 | 35 => {
                // Hold the final 408 for the slice the client requested.
                let _ = tokio::time::timeout(
                    std::time::Duration::from_millis(q["timeout_ms"]),
                    std::future::pending::<()>(),
                )
                .await;
                let missed = if q["since"] == 30 { 5 } else { 0 };
                json!({"matched": false, "timeout": true, "last_seq": 35, "missed": missed})
            }
            40 => json!({"matched": false, "timeout": true, "last_seq": 41, "missed": 0}),
            41 => json!({"matched": true, "event": {"seq": 42}}),
            _ => {
                let error = json!({"error": "unexpected cursor"});
                return (StatusCode::BAD_REQUEST, Json(error));
            }
        };
        let status = if response["matched"] == true {
            StatusCode::OK
        } else {
            StatusCode::REQUEST_TIMEOUT
        };
        (status, Json(response))
    }

    let dir = TempDir::new("postbox-watch-gap");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = Router::new().route("/api/wait", get(wait));
    let srv = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let watch = |since: &str, timeout: &str| {
        Command::new(env!("CARGO_BIN_EXE_postbox"))
            .env_clear()
            .arg("--data-dir")
            .arg(dir.path())
            .args(["--server", &url, "watch", "--once"])
            .args(["--since", since, "--timeout", timeout])
            .output()
            .unwrap()
    };
    let matched = watch("1", "5s");
    assert_eq!(matched.status.code(), Some(0));
    let event: Value = serde_json::from_slice(&matched.stdout).unwrap();
    assert_eq!(event, json!({"kind": "thread_reply", "seq": 14}));
    let warnings = String::from_utf8(matched.stderr).unwrap();
    assert_eq!(warnings.lines().count(), 2, "{warnings}");
    assert!(warnings.contains("missed 7") && warnings.contains("missed 3"));

    let failed = watch("20", "5s");
    assert_eq!(failed.status.code(), Some(125));
    let event: Value = serde_json::from_slice(&failed.stdout).unwrap();
    assert_eq!(event, json!({"kind": "ask_failed", "seq": 22}));
    assert!(String::from_utf8_lossy(&failed.stderr).contains("missed 1"));

    let timed_out = watch("30", "200ms");
    assert_eq!(timed_out.status.code(), Some(124));
    assert!(timed_out.stdout.is_empty());
    assert!(String::from_utf8_lossy(&timed_out.stderr).contains("missed 5"));

    let complete = watch("40", "5s");
    assert_eq!(complete.status.code(), Some(0));
    assert!(complete.stderr.is_empty());
    srv.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_watch_retries_tcp_drop_and_transient_http_preserving_since_and_clean_stdout() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let bin = env!("CARGO_BIN_EXE_postbox");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = format!("http://{addr}");

    let mock_task = tokio::spawn(async move {
        let mut seen_requests = Vec::new();
        for step in 0..3 {
            let (sock, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(sock);
            let mut req_line = String::new();
            reader.read_line(&mut req_line).await.unwrap();
            loop {
                let mut hdr = String::new();
                let n = reader.read_line(&mut hdr).await.unwrap();
                if n == 0 || hdr == "\r\n" {
                    break;
                }
            }
            seen_requests.push(req_line.trim().to_string());
            let mut sock = reader.into_inner();
            match step {
                0 => {
                    // Simulate abrupt TCP connection drop during proxy/server restart.
                    drop(sock);
                }
                1 => {
                    let body = r#"{"error":"bad gateway"}"#;
                    let resp = format!(
                        "HTTP/1.1 502 Bad Gateway\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                    sock.flush().await.unwrap();
                }
                _ => {
                    let body = serde_json::json!({
                        "matched": true,
                        "event": {
                            "seq": 11,
                            "at": 100,
                            "kind": "form_answered",
                            "artifact_id": "art-cli-retry",
                            "via": "human",
                            "principal_id": "owner",
                            "server_rev": 1,
                            "answers": { "ok": true }
                        }
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                    sock.flush().await.unwrap();
                }
            }
        }
        seen_requests
    });

    let watch_out = tokio::process::Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            "pbx_test_watch_retry",
            "watch",
            "--artifact",
            "art-cli-retry",
            "--since",
            "10",
            "--once",
            "--timeout",
            "5s",
        ])
        .output()
        .await
        .unwrap();

    assert!(
        watch_out.status.success(),
        "postbox watch must retry transient failures and exit 0 (code {:?}), stderr={}",
        watch_out.status.code(),
        String::from_utf8_lossy(&watch_out.stderr)
    );
    let stdout_str = String::from_utf8_lossy(&watch_out.stdout);
    let stderr_str = String::from_utf8_lossy(&watch_out.stderr);
    let parsed: serde_json::Value =
        serde_json::from_str(stdout_str.trim()).expect("stdout must contain only clean JSON event");
    assert_eq!(parsed["seq"].as_u64(), Some(11));
    assert_eq!(parsed["artifact_id"].as_str(), Some("art-cli-retry"));
    assert!(
        stderr_str.contains("retrying"),
        "expected concise retry notice on stderr, got: {stderr_str}"
    );
    assert!(
        !stderr_str.contains("pbx_test_watch_retry"),
        "stderr must never leak bearer token"
    );

    let seen_requests = mock_task.await.unwrap();
    assert_eq!(seen_requests.len(), 3);
    for req in &seen_requests {
        assert!(
            req.contains("since=10"),
            "every retry must preserve since=10 cursor, got: {req}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_watch_permanent_401_fails_fast_and_503_timeout_exits_124() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, Instant};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let bin = env!("CARGO_BIN_EXE_postbox");

    // 1. Permanent 401 must fail fast with non-zero (non-124) exit and zero retries.
    let listener_401 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr_401 = listener_401.local_addr().unwrap();
    let hits_401 = Arc::new(AtomicUsize::new(0));
    let hits_401_srv = Arc::clone(&hits_401);
    let srv_401 = tokio::spawn(async move {
        while let Ok((sock, _)) = listener_401.accept().await {
            hits_401_srv.fetch_add(1, Ordering::SeqCst);
            let mut reader = BufReader::new(sock);
            let mut line = String::new();
            let _ = reader.read_line(&mut line).await;
            loop {
                let mut hdr = String::new();
                match reader.read_line(&mut hdr).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) if hdr == "\r\n" => break,
                    Ok(_) => {}
                }
            }
            let mut sock = reader.into_inner();
            let body = r#"{"error":"unauthorized"}"#;
            let resp = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.flush().await;
        }
    });

    let started = Instant::now();
    let out_401 = tokio::process::Command::new(bin)
        .args([
            "--server",
            &format!("http://{addr_401}"),
            "--token",
            "pbx_bad_tok",
            "watch",
            "--artifact",
            "art-401",
            "--once",
            "--timeout",
            "5s",
        ])
        .output()
        .await
        .unwrap();
    srv_401.abort();
    assert!(!out_401.status.success(), "401 must fail with non-zero status");
    assert_ne!(out_401.status.code(), Some(124), "401 must not return timeout exit 124");
    assert_eq!(hits_401.load(Ordering::SeqCst), 1, "401 must not retry");
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "401 must fail fast without waiting for timeout"
    );

    // 2. Repeated 503 with --timeout 1200ms must honor deadline and exit 124 cleanly.
    let listener_503 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr_503 = listener_503.local_addr().unwrap();
    let hits_503 = Arc::new(AtomicUsize::new(0));
    let hits_503_srv = Arc::clone(&hits_503);
    let srv_503 = tokio::spawn(async move {
        while let Ok((sock, _)) = listener_503.accept().await {
            hits_503_srv.fetch_add(1, Ordering::SeqCst);
            let mut reader = BufReader::new(sock);
            let mut line = String::new();
            let _ = reader.read_line(&mut line).await;
            loop {
                let mut hdr = String::new();
                match reader.read_line(&mut hdr).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) if hdr == "\r\n" => break,
                    Ok(_) => {}
                }
            }
            let mut sock = reader.into_inner();
            let body = r#"{"error":"restarting"}"#;
            let resp = format!(
                "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.flush().await;
        }
    });

    let started_503 = Instant::now();
    let out_503 = tokio::process::Command::new(bin)
        .args([
            "--server",
            &format!("http://{addr_503}"),
            "--token",
            "pbx_tok_503",
            "watch",
            "--artifact",
            "art-503",
            "--once",
            "--timeout",
            "1200ms",
        ])
        .output()
        .await
        .unwrap();
    srv_503.abort();
    assert_eq!(
        out_503.status.code(),
        Some(124),
        "503 exhausting --timeout must exit 124, stderr={}",
        String::from_utf8_lossy(&out_503.stderr)
    );
    assert!(out_503.stdout.is_empty(), "timed-out watch must keep stdout empty");
    assert!(
        hits_503.load(Ordering::SeqCst) >= 2,
        "expected at least 2 attempts before 1200ms timeout"
    );
    assert!(
        started_503.elapsed() < Duration::from_secs(3),
        "503 retry loop must not hang past --timeout deadline"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_password_set_remote_http_hub_bootstrap_and_owner_credentials() {
    use std::io::Write;
    use std::process::Stdio;

    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store
        .issue_scoped_token("human", "owner", "owner-primary", 100)
        .unwrap();
    let (_, other_human_tok) = store
        .issue_scoped_token("human", "owner", "owner-secondary", 100)
        .unwrap();
    let (_, agent_tok) = store
        .issue_scoped_token("agent", "agent-1", "worker", 100)
        .unwrap();

    let state = AppState::new_with_config(store, postbox_server::ServerMode::Hub, None);
    let app = router(Arc::clone(&state));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let bin = env!("CARGO_BIN_EXE_postbox");
    let run_with_stdin = |args: &[&str], token: Option<&str>, stdin_data: &str| {
        let mut cmd = Command::new(bin);
        cmd.env_clear()
            .args(["--server", &url])
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(tok) = token {
            cmd.env("POSTBOX_TOKEN", tok);
        }
        let mut child = cmd.spawn().unwrap();
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(stdin_data.as_bytes())
            .unwrap();
        child.wait_with_output().unwrap()
    };

    // 1. Agent token is rejected (403).
    let agent_out = run_with_stdin(
        &["password", "set", "--password-stdin"],
        Some(&agent_tok),
        "agent-try-secret\n",
    );
    assert!(
        !agent_out.status.success(),
        "agent token must fail password set"
    );

    // 2. Status reports configured=false before bootstrap.
    let st_before_out = Command::new(bin)
        .env_clear()
        .env("POSTBOX_TOKEN", &human_tok)
        .args(["--server", &url, "password", "status"])
        .output()
        .unwrap();
    assert!(
        st_before_out.status.success(),
        "password status failed: {}",
        String::from_utf8_lossy(&st_before_out.stderr)
    );
    let st_before: serde_json::Value = serde_json::from_slice(&st_before_out.stdout).unwrap();
    assert_eq!(st_before["configured"], false);

    // 3. Too-short password is rejected before reaching server.
    let short_out = run_with_stdin(
        &["password", "set", "--password-stdin"],
        Some(&human_tok),
        "12345\n",
    );
    assert!(!short_out.status.success());

    // 4. Non-TTY without --password-stdin fails cleanly.
    let no_tty_out = run_with_stdin(&["password", "set"], Some(&human_tok), "some-secret\n");
    assert!(!no_tty_out.status.success());
    assert!(
        String::from_utf8_lossy(&no_tty_out.stderr).contains("--password-stdin"),
        "stderr should point to --password-stdin: {}",
        String::from_utf8_lossy(&no_tty_out.stderr)
    );

    // 5. Human token resolves from owner-credentials.json when credentials.json holds an agent token.
    let cred_dir = TempDir::new("postbox-pw-creds");
    let agent_creds_path = cred_dir.path().join("credentials.json");
    std::fs::write(
        &agent_creds_path,
        serde_json::json!({
            "server": url,
            "token": agent_tok,
            "scope": "agent"
        })
        .to_string(),
    )
    .unwrap();
    let owner_creds_path = cred_dir.path().join("owner-credentials.json");
    std::fs::write(
        &owner_creds_path,
        serde_json::json!({
            "server": url,
            "token": human_tok,
            "scope": "human"
        })
        .to_string(),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&agent_creds_path, std::fs::Permissions::from_mode(0o600))
            .unwrap();
        std::fs::set_permissions(&owner_creds_path, std::fs::Permissions::from_mode(0o600))
            .unwrap();
    }

    let pw = "hub-cli-bootstrap-secret-42";
    let mut child = Command::new(bin)
        .env_clear()
        .args([
            "--data-dir",
            cred_dir.path().to_str().unwrap(),
            "password",
            "set",
            "--password-stdin",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(format!("{pw}\r\n").as_bytes())
        .unwrap();
    let set_out = child.wait_with_output().unwrap();
    let stdout_str = String::from_utf8_lossy(&set_out.stdout);
    let stderr_str = String::from_utf8_lossy(&set_out.stderr);
    assert!(
        set_out.status.success(),
        "password set via owner-credentials failed: stdout={stdout_str} stderr={stderr_str}"
    );
    assert!(!stdout_str.contains(pw), "stdout must never echo password");
    assert!(!stderr_str.contains(pw), "stderr must never echo password");
    let set_json: serde_json::Value = serde_json::from_str(&stdout_str).unwrap();
    assert_eq!(set_json["ok"], true);
    assert_eq!(set_json["configured"], true);
    assert_eq!(set_json["revoked_sessions"], 1);

    // 6. Other human session is revoked, and password login now succeeds over HTTP.
    let other_status = Command::new(bin)
        .env_clear()
        .env("POSTBOX_TOKEN", &other_human_tok)
        .args(["--server", &url, "password", "status"])
        .output()
        .unwrap();
    assert!(!other_status.status.success());

    let client = reqwest::Client::new();
    let login_resp = client
        .post(format!("{url}/api/auth/login"))
        .header("content-type", "application/json")
        .body(serde_json::json!({ "password": pw }).to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(login_resp.status(), 200);
    let cookie = login_resp
        .headers()
        .get("set-cookie")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(cookie.contains("postbox_session="));

    // 7. Second --password-stdin call against now-configured remote server fails cleanly.
    let second_out = run_with_stdin(
        &["password", "set", "--password-stdin"],
        Some(&human_tok),
        "another-secret-99\n",
    );
    assert!(
        !second_out.status.success(),
        "second --password-stdin on configured remote server must fail"
    );

    server.abort();
}

/// Starts `postbox serve` on a free port and returns the process with its URL.
async fn spawn_server(data_dir: &std::path::Path, flags: &[&str], envs: &[(&str, &str)]) -> (tokio::process::Child, String) {
    use tokio::io::{AsyncBufReadExt, BufReader};

    let mut daemon = tokio::process::Command::new(env!("CARGO_BIN_EXE_postbox"))
        .env_clear()
        .envs(envs.iter().copied())
        .arg("--data-dir")
        .arg(data_dir)
        .args(["serve", "--addr", "127.0.0.1:0"])
        .args(flags)
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut output = BufReader::new(daemon.stdout.take().unwrap()).lines();
    let ready = tokio::time::timeout(std::time::Duration::from_secs(15), output.next_line())
        .await
        .expect("daemon did not report its listening address")
        .unwrap()
        .expect("daemon exited before startup");
    let url = ready.split_whitespace().find(|word| word.starts_with("http://")).unwrap();
    (daemon, url.trim_end_matches('/').to_string())
}

#[tokio::test]
async fn cli_proxy_lan_requires_separate_trust_and_host_options() {
    let flags = ["--mode", "hub", "--passwordless-lan"];
    let proxy = ("POSTBOX_PASSWORDLESS_LAN_TRUST_PROXY_CIDRS", "127.0.0.1");
    let hosts = ("POSTBOX_PASSWORDLESS_LAN_HOSTS", "other.example.com,postbox.example.com");
    let rate_limit = ("POSTBOX_TRUST_PROXY_CIDRS", "127.0.0.1");
    for (args, envs, expected) in [
        (flags.to_vec(), vec![hosts, rate_limit], 403),
        (flags.to_vec(), vec![proxy], 403),
        (vec!["--mode", "hub"], vec![proxy, hosts], 403),
        (flags.to_vec(), vec![proxy, hosts], 200),
        (vec!["--mode", "hub", "--passwordless-lan", "--passwordless-lan-hosts", hosts.1,
              "--passwordless-lan-trust-proxy-cidrs", "172.21.0.2,127.0.0.1/32"], vec![], 200),
    ] {
        let dir = TempDir::new("postbox-lan-proxy");
        let (_daemon, url) = spawn_server(dir.path(), &args, &envs).await;
        let response = reqwest::Client::new().post(format!("{url}/api/auth/lan-session"))
            .header("host", "postbox.example.com")
            .header("origin", "https://postbox.example.com")
            .header("x-forwarded-for", "100.64.0.10")
            .header("x-forwarded-proto", "https")
            .send().await.unwrap();
        assert_eq!(response.status().as_u16(), expected, "{args:?} {envs:?}");
    }
}

#[tokio::test]
async fn cli_proxy_lan_keeps_a_stored_password_with_an_environment_password() {
    let dir = TempDir::new("postbox-lan-env");
    let path = dir.path().join("postbox.db");
    let mut store = Store::open(&path, Config::default()).unwrap();
    let (_, owner) = store.bootstrap_human_token("owner", "cli", false, 1).unwrap();
    store.set_password("test-original", 2).unwrap();
    let env = ("POSTBOX_ADMIN_PASSWORD", "test-environment");
    let (_daemon, url) = spawn_server(dir.path(), &["--mode", "hub", "--passwordless-lan"], &[env]).await;
    let client = reqwest::Client::new();
    let status = client.get(format!("{url}/api/auth/password/status")).bearer_auth(&owner)
        .send().await.unwrap().text().await.unwrap();
    let status: serde_json::Value = serde_json::from_str(&status).unwrap();
    assert_eq!(status["password_source"], "stored");
    assert_eq!(status["can_remove_password"], false);
    let remove = client.post(format!("{url}/api/auth/password/remove")).bearer_auth(&owner)
        .header("content-type", "application/json").body(r#"{"current_password":"test-original"}"#)
        .send().await.unwrap();
    assert_eq!(remove.status().as_u16(), 409);
    let local = Command::new(env!("CARGO_BIN_EXE_postbox")).env_clear().env(env.0, env.1)
        .args(["password", "remove", "--local-db"]).arg(path).output().unwrap();
    assert!(!local.status.success());
    assert!(store.get_admin_password_hash().unwrap().is_some());
}

#[test]
fn cli_proxy_lan_rejects_invalid_settings_before_opening_the_database() {
    let dir = TempDir::new("postbox-invalid-lan");
    for (key, value, expected) in [
        ("POSTBOX_PASSWORDLESS_LAN_TRUST_PROXY_CIDRS", "127.0.0.1,192.0.2.1/33", "CIDR"),
        ("POSTBOX_PASSWORDLESS_LAN_HOSTS", "https://postbox.example.com", "hostname"),
    ] {
        let out = Command::new(env!("CARGO_BIN_EXE_postbox"))
            .env_clear().env(key, value)
            .arg("--data-dir").arg(dir.path())
            .args(["serve", "--mode", "hub", "--addr", "invalid"])
            .output().unwrap();
        assert!(!out.status.success());
        assert!(String::from_utf8_lossy(&out.stderr).contains(expected), "{key}");
        assert!(!dir.path().join("postbox.db").exists());
    }
}

#[tokio::test]
async fn cli_serve_opens_the_lan_by_mode_and_flag_until_a_password_exists() {
    let client = reqwest::Client::new();
    let lan_session = |url: String| {
        let request = client.post(format!("{url}/api/auth/lan-session")).header("origin", url);
        async move { request.send().await.unwrap().status().as_u16() }
    };

    for (flags, envs, expected) in [
        (vec!["--mode", "local"], vec![], 200),
        (vec!["--mode", "hub"], vec![], 403),
        (vec!["--mode", "hub", "--passwordless-lan"], vec![], 200),
        (vec!["--mode", "local"], vec![("POSTBOX_ADMIN_PASSWORD", "env-secret-31")], 403),
    ] {
        let dir = TempDir::new("postbox-lan-mode");
        let (_daemon, url) = spawn_server(dir.path(), &flags, &envs).await;
        assert_eq!(lan_session(url).await, expected, "{flags:?} {envs:?}");
    }

    check_cli_password_lifecycle(&["--mode", "local"]).await;
    check_cli_password_lifecycle(&["--mode", "hub", "--passwordless-lan"]).await;
}

async fn check_cli_password_lifecycle(flags: &[&str]) {
    let client = reqwest::Client::new();
    let dir = TempDir::new("postbox-lan-cli");
    let owner = {
        let mut store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
        store.bootstrap_human_token("owner", "owner", false, 1).unwrap().1
    };
    let (_daemon, url) = spawn_server(dir.path(), flags, &[]).await;
    let lan_session = || async {
        client.post(format!("{url}/api/auth/lan-session")).header("origin", &url)
            .send().await.unwrap().status().as_u16()
    };
    let password = |args: &[&str], stdin: &str| {
        use std::io::Write;
        use std::process::Stdio;
        let mut child = Command::new(env!("CARGO_BIN_EXE_postbox"))
            .env_clear()
            .env("POSTBOX_TOKEN", &owner)
            .args(["--server", &url, "password"])
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(stdin.as_bytes()).unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success(), "password {args:?} failed");
        serde_json::from_slice::<serde_json::Value>(&out.stdout).unwrap()
    };
    let before = password(&["status"], "");
    assert_eq!(before["configured"], false);
    assert_eq!(before["passwordless_lan"], true);
    assert_eq!(lan_session().await, 200);
    assert_eq!(password(&["set", "--password-stdin"], "local-cli-secret-7\n")["configured"], true);
    let after = password(&["status"], "");
    assert_eq!(after["password_source"], "stored");
    assert_eq!(after["passwordless_lan"], false);
    assert_eq!(lan_session().await, 403);
    assert_eq!(password(&["remove", "--password-stdin"], "local-cli-secret-7\n")["configured"], false);
    assert_eq!(lan_session().await, 200);

    assert_eq!(password(&["set", "--password-stdin"], "local-cli-secret-8\n")["configured"], true);
    assert_eq!(lan_session().await, 403);
    let remove = |path: &Path| Command::new(env!("CARGO_BIN_EXE_postbox"))
        .env_clear().args(["password", "remove", "--local-db"]).arg(path).output().unwrap();
    let missing = dir.path().join("missing.db");
    assert!(!remove(&missing).status.success());
    assert!(!missing.exists());
    let db = dir.path().join("postbox.db");
    let out = remove(&db);
    assert!(out.status.success());
    let result: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(result["configured"], false);
    assert_eq!(lan_session().await, 200);
    assert!(!remove(&db).status.success());
}

#[test]
fn cli_password_set_local_db_and_revoke_sessions() {
    use std::io::Write;
    use std::process::Stdio;

    let dir = TempDir::new("postbox-pw-local");
    let db_path = dir.path().join("postbox.db");
    let (h1_tok, h2_tok, agent_tok, lan_tok) = {
        let mut store = Store::open(&db_path, Config::default()).unwrap();
        let lan = store.issue_lan_session("owner", 100).unwrap().unwrap();
        let (_, h1) = store
            .issue_scoped_token("human", "owner", "h1", 100)
            .unwrap();
        let (_, h2) = store
            .issue_scoped_token("human", "owner", "h2", 100)
            .unwrap();
        let (_, ag) = store
            .issue_scoped_token("agent", "worker", "ag", 100)
            .unwrap();
        (h1, h2, ag, lan)
    };

    let bin = env!("CARGO_BIN_EXE_postbox");
    let run_local = |extra: &[&str], stdin_data: &str| {
        let mut child = Command::new(bin)
            .env_clear()
            .args([
                "--data-dir",
                dir.path().to_str().unwrap(),
                "password",
                "set",
                "--local-db",
                "--password-stdin",
            ])
            .args(extra)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(stdin_data.as_bytes())
            .unwrap();
        child.wait_with_output().unwrap()
    };

    // 1. Set password without --revoke-sessions: only the LAN session ends, because nobody signed in for it.
    let out1 = run_local(&[], "local-db-secret-99\n");
    let stdout1 = String::from_utf8_lossy(&out1.stdout);
    let stderr1 = String::from_utf8_lossy(&out1.stderr);
    assert!(
        out1.status.success(),
        "local-db password set failed: stdout={stdout1} stderr={stderr1}"
    );
    assert!(!stdout1.contains("local-db-secret-99"));
    assert!(!stderr1.contains("local-db-secret-99"));
    assert!(
        stderr1.contains("--revoke-sessions"),
        "a LAN browser can have made human tokens, got: {stderr1}"
    );
    let json1: serde_json::Value = serde_json::from_str(&stdout1).unwrap();
    assert_eq!(json1["ok"], true);
    assert_eq!(json1["mode"], "local_db");
    assert_eq!(json1["configured"], true);
    assert_eq!(json1["revoked_sessions"], 1);
    assert_eq!(json1["restart_required"], true);

    {
        let store = Store::open(&db_path, Config::default()).unwrap();
        assert!(store.verify_admin_password("local-db-secret-99").unwrap());
        assert!(store.authenticate_scoped(&lan_tok).is_err());
        assert!(store.authenticate_scoped(&h1_tok).is_ok());
        assert!(store.authenticate_scoped(&h2_tok).is_ok());
        assert!(store.authenticate_scoped(&agent_tok).is_ok());
    }

    // 2. Update password with --revoke-sessions: atomically revokes human tokens, emits restart_required and warning.
    let out2 = run_local(&["--revoke-sessions"], "local-db-secret-100\n");
    let stdout2 = String::from_utf8_lossy(&out2.stdout);
    let stderr2 = String::from_utf8_lossy(&out2.stderr);
    assert!(
        out2.status.success(),
        "local-db password set --revoke-sessions failed: {stderr2}"
    );
    assert!(
        stderr2.contains("Restart the Postbox server"),
        "expected restart warning on stderr, got: {stderr2}"
    );
    let json2: serde_json::Value = serde_json::from_str(&stdout2).unwrap();
    assert_eq!(json2["ok"], true);
    assert_eq!(json2["revoked_sessions"], 2);
    assert_eq!(json2["restart_required"], true);

    {
        let store = Store::open(&db_path, Config::default()).unwrap();
        assert!(store.verify_admin_password("local-db-secret-100").unwrap());
        assert!(!store.verify_admin_password("local-db-secret-99").unwrap());
        assert!(store.authenticate_scoped(&h1_tok).is_err());
        assert!(store.authenticate_scoped(&h2_tok).is_err());
        assert!(store.authenticate_scoped(&agent_tok).is_ok());
    }
}

#[cfg(unix)]
#[test]
fn cli_password_set_tty_sigint_and_eof_restore_terminal_echo() {
    use std::fs::OpenOptions;
    use std::io::{Read, Write};
    use std::os::fd::AsFd;
    use std::process::Stdio;

    use rustix::process::{kill_process, Pid, Signal};
    use rustix::pty::{grantpt, openpt, ptsname, unlockpt, OpenptFlags};
    use rustix::termios::{tcgetattr, LocalModes};

    let open_pty_pair = || {
        let master_fd = openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY | OpenptFlags::CLOEXEC)
            .expect("openpt");
        grantpt(&master_fd).expect("grantpt");
        unlockpt(&master_fd).expect("unlockpt");
        let slave_name = ptsname(&master_fd, Vec::new()).expect("ptsname");
        let slave_path = std::ffi::OsStr::from_bytes(slave_name.as_bytes());
        let slave_file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(slave_path)
            .expect("open pty slave");
        let master_file = std::fs::File::from(master_fd);
        (master_file, slave_file)
    };

    use std::os::unix::ffi::OsStrExt;

    let read_until_prompt = |master: &mut std::fs::File, needle: &str| {
        let mut collected = String::new();
        let mut buf = [0u8; 256];
        while !collected.contains(needle) {
            let n = master.read(&mut buf).expect("read pty master");
            assert!(n > 0, "PTY closed before `{needle}`, got: {collected:?}");
            collected.push_str(&String::from_utf8_lossy(&buf[..n]));
        }
        collected
    };

    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = TempDir::new("postbox-pw-tty");

    // 1. SIGINT during interactive hidden prompt must restore ECHO and exit 130.
    {
        let (mut master, slave) = open_pty_pair();
        assert!(
            tcgetattr(master.as_fd())
                .unwrap()
                .local_modes
                .contains(LocalModes::ECHO),
            "PTY must start with ECHO enabled"
        );
        let slave_out = slave.try_clone().unwrap();
        let slave_err = slave.try_clone().unwrap();
        let mut child = Command::new(bin)
            .env_clear()
            .args([
                "--data-dir",
                dir.path().to_str().unwrap(),
                "password",
                "set",
                "--local-db",
            ])
            .stdin(Stdio::from(slave))
            .stdout(Stdio::from(slave_out))
            .stderr(Stdio::from(slave_err))
            .spawn()
            .unwrap();

        read_until_prompt(&mut master, "New password: ");
        assert!(
            !tcgetattr(master.as_fd())
                .unwrap()
                .local_modes
                .contains(LocalModes::ECHO),
            "ECHO must be disabled while prompt is active"
        );

        let child_pid = Pid::from_raw(child.id() as i32).expect("valid child pid");
        kill_process(child_pid, Signal::INT).expect("send SIGINT");
        let status = child.wait().expect("wait child");
        assert_eq!(status.code(), Some(130), "SIGINT must exit with code 130");
        assert!(
            tcgetattr(master.as_fd())
                .unwrap()
                .local_modes
                .contains(LocalModes::ECHO),
            "H1 regression: ECHO must be restored on TTY after SIGINT"
        );
    }

    // 2. Ctrl-D (EOF) during interactive hidden prompt must abort cleanly and restore ECHO.
    {
        let (mut master, slave) = open_pty_pair();
        let slave_out = slave.try_clone().unwrap();
        let slave_err = slave.try_clone().unwrap();
        let mut child = Command::new(bin)
            .env_clear()
            .args([
                "--data-dir",
                dir.path().to_str().unwrap(),
                "password",
                "set",
                "--local-db",
            ])
            .stdin(Stdio::from(slave))
            .stdout(Stdio::from(slave_out))
            .stderr(Stdio::from(slave_err))
            .spawn()
            .unwrap();

        read_until_prompt(&mut master, "New password: ");
        assert!(
            !tcgetattr(master.as_fd())
                .unwrap()
                .local_modes
                .contains(LocalModes::ECHO),
            "ECHO must be disabled while prompt is active"
        );

        master.write_all(&[0x04]).expect("send Ctrl-D");
        master.flush().expect("flush Ctrl-D");
        let status = child.wait().expect("wait child");
        assert!(!status.success(), "Ctrl-D EOF must exit non-zero");

        let mut tail = String::new();
        let mut buf = [0u8; 512];
        while let Ok(n) = master.read(&mut buf) {
            if n == 0 {
                break;
            }
            tail.push_str(&String::from_utf8_lossy(&buf[..n]));
            if tail.contains("EOF") {
                break;
            }
        }
        assert!(
            tail.contains("aborted (EOF)"),
            "expected explicit EOF abort message, got: {tail:?}"
        );
        assert!(
            tcgetattr(master.as_fd())
                .unwrap()
                .local_modes
                .contains(LocalModes::ECHO),
            "ECHO must be restored on TTY after Ctrl-D EOF"
        );
    }
}

#[test]
fn cli_token_bootstrap_agent_scope_stays_least_privilege_and_preserves_human_bootstrap() {
    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = TempDir::new("postbox-bootstrap-agent-test");

    // 1. Bootstrap an agent-scoped token for local MCP without consuming human bootstrap.
    let agent_out = Command::new(bin)
        .args([
            "token",
            "bootstrap",
            "--scope",
            "agent",
            "--label",
            "local-mcp",
            "--data-dir",
            dir.path().to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        agent_out.status.success(),
        "agent bootstrap failed: {}",
        String::from_utf8_lossy(&agent_out.stderr)
    );
    let agent_json: serde_json::Value = serde_json::from_slice(&agent_out.stdout).unwrap();
    assert_eq!(agent_json["scope"], "agent");
    assert_eq!(agent_json["principal_id"], "local-agent");
    assert_eq!(agent_json["label"], "local-mcp");
    let agent_tok = agent_json["token"].as_str().unwrap();
    assert!(agent_tok.starts_with("pbx_"));

    // 2. Reject colliding `--scope agent --principal owner`.
    let bad_owner = Command::new(bin)
        .args([
            "token",
            "bootstrap",
            "--scope",
            "agent",
            "--principal",
            "owner",
            "--data-dir",
            dir.path().to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        !bad_owner.status.success(),
        "agent bootstrap must reject reserved principal `owner`"
    );

    // 3. Operator human bootstrap without --force still succeeds afterwards.
    let human_out = Command::new(bin)
        .args([
            "token",
            "bootstrap",
            "--data-dir",
            dir.path().to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        human_out.status.success(),
        "human bootstrap after agent bootstrap failed: {}",
        String::from_utf8_lossy(&human_out.stderr)
    );
    let human_json: serde_json::Value = serde_json::from_slice(&human_out.stdout).unwrap();
    assert_eq!(human_json["scope"], "human");
    assert_eq!(human_json["principal_id"], "owner");
    let human_tok = human_json["token"].as_str().unwrap();

    // 4. Verify scoped authentication in SQLite.
    let store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
    let agent_rec = store.authenticate_scoped(agent_tok).unwrap();
    assert_eq!(agent_rec.scope, "agent");
    assert!(!store.authenticate(agent_tok).unwrap().is_human());

    let human_rec = store.authenticate_scoped(human_tok).unwrap();
    assert_eq!(human_rec.scope, "human");
    assert!(store.authenticate(human_tok).unwrap().is_human());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_local_bootstrap_and_serve_enforce_private_dir_and_db_permissions_under_umask_0022() {
    use std::os::unix::fs::PermissionsExt;

    let bin = env!("CARGO_BIN_EXE_postbox");
    let root = TempDir::new("postbox-l2-perms-test");

    // 1. Fresh data_dir created by `postbox token bootstrap` under umask 0022 gets 0700, DB gets 0600.
    let boot_dir = root.path().join("fresh-boot-data");
    let boot = Command::new("sh")
        .args([
            "-c",
            "umask 0022 && exec \"$@\"",
            "sh",
            bin,
            "token",
            "bootstrap",
            "--scope",
            "agent",
            "--data-dir",
            boot_dir.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        boot.status.success(),
        "bootstrap failed: {}",
        String::from_utf8_lossy(&boot.stderr)
    );
    let boot_dir_mode = std::fs::metadata(&boot_dir).unwrap().permissions().mode() & 0o777;
    assert_eq!(
        boot_dir_mode, 0o700,
        "fresh bootstrap data_dir must be 0700 under umask 0022, got {boot_dir_mode:04o}"
    );
    let boot_db = boot_dir.join("postbox.db");
    let boot_db_mode = std::fs::metadata(&boot_db).unwrap().permissions().mode() & 0o777;
    assert_eq!(
        boot_db_mode, 0o600,
        "postbox.db must be 0600 under umask 0022, got {boot_db_mode:04o}"
    );
    for suffix in ["-wal", "-shm"] {
        let sidecar = boot_dir.join(format!("postbox.db{suffix}"));
        if sidecar.exists() {
            let mode = std::fs::metadata(&sidecar).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "sidecar {suffix} must be 0600, got {mode:04o}");
        }
    }

    // 2. Fresh data_dir created by `postbox serve --local` under umask 0022 gets 0700 and 0600 DB + WAL/SHM.
    let serve_dir = root.path().join("fresh-serve-data");
    let probe = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = probe.local_addr().unwrap();
    drop(probe);

    let mut child = Command::new("sh")
        .args([
            "-c",
            "umask 0022 && exec \"$@\"",
            "sh",
            bin,
            "serve",
            "--local",
            "--addr",
            &addr.to_string(),
            "--data-dir",
            serve_dir.to_str().unwrap(),
        ])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();

    let stdout = child.stdout.take().expect("piped stdout");
    let ready_line = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        tokio::task::spawn_blocking(move || {
            use std::io::BufRead;
            let mut reader = std::io::BufReader::new(stdout);
            let mut line = String::new();
            let _ = reader.read_line(&mut line);
            line
        }),
    )
    .await
    .expect("serve --local did not print ready line in time")
    .expect("ready line reader failed");
    assert!(
        ready_line.contains("postbox listening"),
        "expected listening banner, got: {ready_line:?}"
    );
    let health_resp = reqwest::Client::new()
        .get(format!("http://{addr}/healthz"))
        .send()
        .await
        .expect("healthz request failed");
    assert!(health_resp.status().is_success(), "healthz returned {}", health_resp.status());

    let serve_dir_mode = std::fs::metadata(&serve_dir).unwrap().permissions().mode() & 0o777;
    assert_eq!(
        serve_dir_mode, 0o700,
        "serve data_dir must be 0700 under umask 0022, got {serve_dir_mode:04o}"
    );
    for name in ["postbox.db", "postbox.db-wal", "postbox.db-shm"] {
        let p = serve_dir.join(name);
        assert!(p.exists(), "expected active WAL file {} to exist", p.display());
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(
            mode, 0o600,
            "{name} must be 0600 under umask 0022, got {mode:04o}"
        );
    }

    let _ = child.kill();
    let _ = child.wait();

    // 3. Pre-existing 0755 data_dir is tightened to 0700.
    let loose_dir = root.path().join("loose-existing-dir");
    std::fs::create_dir_all(&loose_dir).unwrap();
    std::fs::set_permissions(&loose_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    let tighten = Command::new("sh")
        .args([
            "-c",
            "umask 0022 && exec \"$@\"",
            "sh",
            bin,
            "token",
            "bootstrap",
            "--data-dir",
            loose_dir.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(tighten.status.success());
    let tightened_mode = std::fs::metadata(&loose_dir).unwrap().permissions().mode() & 0o777;
    assert_eq!(
        tightened_mode, 0o700,
        "pre-existing loose data_dir must be tightened to 0700, got {tightened_mode:04o}"
    );

    // 4. M1: `postbox password set --local-db` under umask 0022 creates 0700 dir and 0600 DB + sidecars.
    let pw_dir = root.path().join("fresh-password-local-dir");
    let mut pw_child = Command::new("sh")
        .args([
            "-c",
            "umask 0022 && exec \"$@\"",
            "sh",
            bin,
            "password",
            "set",
            "--local-db",
            "--password-stdin",
            "--data-dir",
            pw_dir.to_str().unwrap(),
        ])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    {
        use std::io::Write;
        let stdin = pw_child.stdin.as_mut().unwrap();
        stdin.write_all(b"correct-horse-battery\n").unwrap();
    }
    let pw_out = pw_child.wait_with_output().unwrap();
    assert!(
        pw_out.status.success(),
        "password set --local-db failed: {}",
        String::from_utf8_lossy(&pw_out.stderr)
    );
    let pw_dir_mode = std::fs::metadata(&pw_dir).unwrap().permissions().mode() & 0o777;
    assert_eq!(
        pw_dir_mode, 0o700,
        "password set --local-db data_dir must be 0700 under umask 0022, got {pw_dir_mode:04o}"
    );
    let pw_db_mode = std::fs::metadata(pw_dir.join("postbox.db"))
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(
        pw_db_mode, 0o600,
        "password set --local-db postbox.db must be 0600 under umask 0022, got {pw_db_mode:04o}"
    );
    for suffix in ["-wal", "-shm"] {
        let sidecar = pw_dir.join(format!("postbox.db{suffix}"));
        if sidecar.exists() {
            let mode = std::fs::metadata(&sidecar).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "password sidecar {suffix} must be 0600, got {mode:04o}");
        }
    }

    // 5. L1: pre-existing -wal symlink is refused BEFORE Store::open writes to it.
    let wal_symlink_dir = root.path().join("wal-symlink-dir");
    std::fs::create_dir_all(&wal_symlink_dir).unwrap();
    std::fs::set_permissions(&wal_symlink_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    let victim = root.path().join("outside-victim.txt");
    std::fs::write(&victim, b"UNTOUCHED").unwrap();
    std::os::unix::fs::symlink(&victim, wal_symlink_dir.join("postbox.db-wal")).unwrap();
    let wal_boot = Command::new(bin)
        .args([
            "token",
            "bootstrap",
            "--scope",
            "agent",
            "--data-dir",
            wal_symlink_dir.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        !wal_boot.status.success(),
        "bootstrap must refuse pre-existing postbox.db-wal symlink before opening SQLite"
    );
    assert_eq!(
        std::fs::read(&victim).unwrap(),
        b"UNTOUCHED",
        "symlink target must remain completely untouched"
    );
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_serve_preserves_sqlite_wal_fcntl_locks_across_external_process_db_access() {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncBufReadExt, BufReader};

    let bin = env!("CARGO_BIN_EXE_postbox");
    let root = TempDir::new("postbox-wal-fcntl-lock-test");
    let data_dir = root.path().join("hub-data");

    // 1. Bootstrap initial human token under umask 0022.
    let boot = Command::new("sh")
        .args([
            "-c",
            "umask 0022 && exec \"$@\"",
            "sh",
            bin,
            "token",
            "bootstrap",
            "--principal",
            "owner",
            "--label",
            "hub",
            "--data-dir",
            data_dir.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        boot.status.success(),
        "initial bootstrap failed: {}",
        String::from_utf8_lossy(&boot.stderr)
    );
    let boot_json: serde_json::Value = serde_json::from_slice(&boot.stdout).unwrap();
    let human_tok = boot_json["token"].as_str().unwrap().to_string();

    // 2. Start `postbox serve --mode hub` under umask 0022.
    let mut daemon = tokio::process::Command::new("sh")
        .args([
            "-c",
            "umask 0022 && exec \"$@\"",
            "sh",
            bin,
            "serve",
            "--mode",
            "hub",
            "--addr",
            "127.0.0.1:0",
            "--data-dir",
            data_dir.to_str().unwrap(),
        ])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();

    let mut lines = BufReader::new(daemon.stdout.take().unwrap()).lines();
    let ready = tokio::time::timeout(std::time::Duration::from_secs(10), lines.next_line())
        .await
        .expect("daemon did not report listening address in time")
        .unwrap()
        .expect("daemon exited before startup");
    let addr = ready
        .split_whitespace()
        .find_map(|word| word.strip_prefix("http://"))
        .expect("missing http:// listening address in daemon banner")
        .to_string();
    let base_url = format!("http://{addr}");

    let client = reqwest::Client::new();
    let health = client
        .get(format!("{base_url}/healthz"))
        .send()
        .await
        .expect("healthz failed");
    assert_eq!(health.status().as_u16(), 200);

    // 3. Verify private permissions on data_dir and SQLite WAL files.
    assert_eq!(
        std::fs::metadata(&data_dir).unwrap().permissions().mode() & 0o777,
        0o700
    );
    for name in ["postbox.db", "postbox.db-wal", "postbox.db-shm"] {
        let p = data_dir.join(name);
        assert!(p.exists(), "expected {} to exist while serve runs", p.display());
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "{name} must be 0600, got {mode:04o}");
    }

    // 4. Open, write, and close postbox.db from a separate OS process while serve is running.
    let agent_boot = Command::new("sh")
        .args([
            "-c",
            "umask 0022 && exec \"$@\"",
            "sh",
            bin,
            "token",
            "bootstrap",
            "--scope",
            "agent",
            "--label",
            "concurrent-proc",
            "--data-dir",
            data_dir.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        agent_boot.status.success(),
        "concurrent agent bootstrap failed: {}",
        String::from_utf8_lossy(&agent_boot.stderr)
    );
    let agent_json: serde_json::Value = serde_json::from_slice(&agent_boot.stdout).unwrap();
    let agent_tok = agent_json["token"].as_str().unwrap().to_string();

    // 5. Running daemon must still hold its WAL fcntl locks (sidecars not unlinked) and serve
    // reads and writes across both writer store and read-only pool cleanly.
    let pre_list_resp = client
        .get(format!("{base_url}/api/threads"))
        .bearer_auth(&agent_tok)
        .send()
        .await
        .expect("initial GET /api/threads failed");
    let pre_list_status = pre_list_resp.status().as_u16();
    let pre_list_body = pre_list_resp.text().await.unwrap();
    assert_eq!(
        pre_list_status, 200,
        "initial GET /api/threads after external process close failed (status {pre_list_status}): {pre_list_body}"
    );

    let create_resp = client
        .post(format!("{base_url}/api/threads"))
        .bearer_auth(&human_tok)
        .header("content-type", "application/json")
        .body(
            serde_json::json!({
                "slug": "after-external-process",
                "title": "After External Process",
                "body": "Must not hit SQLITE_IOERR"
            })
            .to_string(),
        )
        .send()
        .await
        .expect("POST /api/threads failed");
    let create_status = create_resp.status().as_u16();
    let create_body = create_resp.text().await.unwrap();
    assert_eq!(
        create_status, 201,
        "POST /api/threads after external process close failed (status {create_status}): {create_body}"
    );

    let list_resp = client
        .get(format!("{base_url}/api/threads"))
        .bearer_auth(&agent_tok)
        .send()
        .await
        .expect("GET /api/threads failed");
    let list_status = list_resp.status().as_u16();
    let list_body = list_resp.text().await.unwrap();
    assert_eq!(
        list_status, 200,
        "GET /api/threads after external process close failed (status {list_status}): {list_body}"
    );
    assert!(
        list_body.contains("after-external-process"),
        "expected newly created thread in list: {list_body}"
    );

    // 6. Verify a live backup also preserves the daemon's WAL locks and permissions.
    let backup_path = root.path().join("live-backup.db");
    let backup = Command::new(bin)
        .args([
            "backup",
            "--data-dir",
            data_dir.to_str().unwrap(),
            backup_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        backup.status.success(),
        "live backup failed: {}",
        String::from_utf8_lossy(&backup.stderr)
    );

    let create2_resp = client
        .post(format!("{base_url}/api/threads"))
        .bearer_auth(&human_tok)
        .header("content-type", "application/json")
        .body(
            serde_json::json!({
                "slug": "after-live-backup",
                "title": "After Live Backup",
                "body": "Must still work after backup"
            })
            .to_string(),
        )
        .send()
        .await
        .expect("second POST /api/threads failed");
    let create2_status = create2_resp.status().as_u16();
    let create2_body = create2_resp.text().await.unwrap();
    assert_eq!(
        create2_status, 201,
        "POST /api/threads after live backup failed (status {create2_status}): {create2_body}"
    );

    let list2_resp = client
        .get(format!("{base_url}/api/threads"))
        .bearer_auth(&agent_tok)
        .send()
        .await
        .expect("GET /api/threads after live backup failed");
    let list2_status = list2_resp.status().as_u16();
    let list2_body = list2_resp.text().await.unwrap();
    assert_eq!(
        list2_status, 200,
        "GET /api/threads after live backup failed (status {list2_status}): {list2_body}"
    );
    assert!(
        list2_body.contains("after-live-backup"),
        "expected second thread in list after backup: {list2_body}"
    );

    for name in ["postbox.db", "postbox.db-wal", "postbox.db-shm"] {
        let p = data_dir.join(name);
        assert!(p.exists(), "expected {} to remain present", p.display());
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "{name} must remain 0600, got {mode:04o}");
    }

    let _ = daemon.kill().await;
    let _ = daemon.wait().await;

    // 7. Verify the backed-up DB contains the first thread (not lost in an unlinked orphan WAL).
    let backup_store = Store::open(&backup_path, Config::default()).unwrap();
    let backed_up_threads = backup_store.list_threads(None).unwrap();
    assert!(
        backed_up_threads.iter().any(|t| t.slug == "after-external-process"),
        "live backup must see threads written after concurrent process close"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_ask_human_publishes_interactive_form_artifact_and_watch_command() {
    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = TempDir::new("postbox-ask-human-form-test");

    let mut store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "bootstrap", 1)
        .unwrap();
    let agent_tok = store
        .issue_token(&Principal::Agent { id: "release-bot".into() }, "worker", 1)
        .unwrap();
    let state = AppState::new(store);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = format!("http://{addr}");
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router(Arc::clone(&state))).await;
    });

    // 1. Invalid form JSON must fail BEFORE creating any orphan thread.
    let bad_form = dir.path().join("bad-form.json");
    std::fs::write(&bad_form, r#"{"fields":[]}"#).unwrap();
    let bad_out = Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &agent_tok,
            "ask-human",
            "Should not create thread",
            "--form",
            bad_form.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        !bad_out.status.success(),
        "ask-human with empty fields must fail cleanly"
    );

    let client = reqwest::Client::new();
    let threads_text = client
        .get(format!("{server}/api/threads"))
        .bearer_auth(&human_tok)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let threads_after_bad: serde_json::Value = serde_json::from_str(&threads_text).unwrap();
    assert_eq!(
        threads_after_bad.as_array().unwrap().len(),
        0,
        "failed ask-human must not leave an orphan thread"
    );

    // 2. Valid FormSchema file publishes an interactive kind=form artifact linked to the thread.
    let form_path = dir.path().join("approval-form.json");
    std::fs::write(
        &form_path,
        serde_json::json!({
            "description": "Confirm production promotion for v2.1.",
            "fields": [
                {
                    "type": "choice",
                    "id": "env",
                    "label": "Target environment",
                    "options": ["staging", "production"],
                    "required": true
                },
                {
                    "type": "confirm",
                    "id": "approve",
                    "label": "Approve rollout",
                    "statement": "Promote v2.1 to production",
                    "required": true
                }
            ]
        })
        .to_string(),
    )
    .unwrap();

    let ask_out = Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &agent_tok,
            "ask-human",
            "Promote v2.1",
            "--slug",
            "promote-v2-1",
            "--body",
            "All checks passed.",
            "--form",
            form_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        ask_out.status.success(),
        "ask-human failed: {}",
        String::from_utf8_lossy(&ask_out.stderr)
    );
    let asked: serde_json::Value = serde_json::from_slice(&ask_out.stdout).unwrap();
    let thread_id = asked["thread_id"].as_str().expect("missing thread_id");
    let artifact_id = asked["artifact_id"].as_str().expect("missing artifact_id");
    let event_seq = asked["event_seq"].as_u64().expect("missing event_seq");
    let web_ui_url = asked["web_ui_url"].as_str().expect("missing web_ui_url");
    let watch_command = asked["watch_command"]
        .as_str()
        .expect("missing watch_command");

    assert_eq!(asked["state"]["phase"], "inbox");
    assert_eq!(asked["slug"], "promote-v2-1");
    assert_eq!(web_ui_url, format!("{server}/a/{artifact_id}"));
    assert!(
        watch_command.contains(&format!("postbox watch --artifact {artifact_id} --since {event_seq}")),
        "unexpected watch_command: {watch_command}"
    );
    assert!(watch_command.ends_with("--once"));

    // 3. Artifact exists as kind=form linked to thread_id, and thread has a live form artifact
    //    (NOT raw JSON dumped into a plain message).
    let fetched_art_text = client
        .get(format!("{server}/api/artifacts/{artifact_id}"))
        .bearer_auth(&human_tok)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let fetched_art: serde_json::Value = serde_json::from_str(&fetched_art_text).unwrap();
    assert_eq!(fetched_art["artifact"]["kind"], "form");
    assert_eq!(fetched_art["artifact"]["thread_id"], thread_id);

    let messages_text = client
        .get(format!("{server}/api/threads/{thread_id}/messages"))
        .bearer_auth(&human_tok)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let messages: serde_json::Value = serde_json::from_str(&messages_text).unwrap();
    let msgs = messages.as_array().unwrap();
    assert!(
        msgs.iter().any(|m| m["kind"] == "summary" && m["body"] == "All checks passed."),
        "expected optional --body summary message: {msgs:?}"
    );
    assert!(
        !msgs.iter().any(|m| m["kind"] == "form"),
        "ask-human must not dump raw form JSON as a plain message: {msgs:?}"
    );

    // 4. Human can submit answers to the linked form artifact and satisfy the approval gate.
    let ans_resp = client
        .post(format!("{server}/api/artifacts/{artifact_id}/answers"))
        .bearer_auth(&human_tok)
        .header("content-type", "application/json")
        .body(
            serde_json::json!({
                "expected_rev": 0,
                "artifact_rev": 1,
                "answers": {
                    "env": "production",
                    "approve": true
                }
            })
            .to_string(),
        )
        .send()
        .await
        .unwrap();
    let ans_status = ans_resp.status().as_u16();
    let ans_text = ans_resp.text().await.unwrap();
    assert_eq!(
        ans_status, 200,
        "human answer submission failed (status {ans_status}): {ans_text}"
    );
    let ans_json: serde_json::Value = serde_json::from_str(&ans_text).unwrap();
    assert_eq!(ans_json["gate_decision"], "approved");
    assert_eq!(ans_json["thread"]["artifact_kind"], "form");
    assert_eq!(ans_json["thread"]["artifact_id"], artifact_id);

    srv.abort();
}

#[tokio::test]
async fn cli_serve_enforces_http_connection_cap_and_header_timeout_without_breaking_sse_or_wait() {
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpStream;

    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = TempDir::new("postbox-serve-limits-test");

    // Bootstrap an agent token so we can test live /api/events and /api/wait.
    let boot = Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "token",
            "bootstrap",
            "--scope",
            "agent",
        ])
        .output()
        .unwrap();
    assert!(boot.status.success());
    let agent_tok = serde_json::from_slice::<serde_json::Value>(&boot.stdout).unwrap()["token"]
        .as_str()
        .unwrap()
        .to_string();

    let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = probe.local_addr().unwrap().port();
    drop(probe);
    let addr = format!("127.0.0.1:{port}");

    let mut daemon = tokio::process::Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "serve",
            "--local",
            "--addr",
            &addr,
        ])
        .env("POSTBOX_MAX_HTTP_CONNECTIONS", "2")
        .env("POSTBOX_HTTP_HEADER_READ_TIMEOUT_MS", "250")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();

    // Wait for /healthz readiness using Connection: close so no idle pooled socket occupies a slot.
    let ready_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(mut probe_stream) = TcpStream::connect(&addr).await {
            let req = format!(
                "GET /healthz HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
            );
            if probe_stream.write_all(req.as_bytes()).await.is_ok() {
                let mut resp = String::new();
                if probe_stream.read_to_string(&mut resp).await.is_ok()
                    && resp.starts_with("HTTP/1.1 200")
                {
                    break;
                }
            }
        }
        assert!(
            tokio::time::Instant::now() < ready_deadline,
            "daemon failed to start on {addr}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // 1. Slowloris partial header must be closed promptly by the 250ms header timeout.
    {
        let mut slow = TcpStream::connect(&addr).await.unwrap();
        slow.write_all(b"GET /healthz HTTP/1.1\r\nX-Slow: ").await.unwrap();
        let mut buf = [0u8; 64];
        let closed = tokio::time::timeout(Duration::from_millis(1200), slow.read(&mut buf)).await;
        match closed {
            Ok(Ok(0)) | Ok(Err(_)) => {}
            Ok(Ok(n)) => panic!("expected slowloris close, got {n} bytes"),
            Err(_) => panic!("slowloris connection was not closed within header timeout"),
        }
    }

    // 2. Hold 2 deterministic active SSE streams -> 3rd connection MUST get 503 + Retry-After.
    let open_sse = || {
        let addr = addr.clone();
        let tok = agent_tok.clone();
        async move {
            let mut stream = TcpStream::connect(&addr).await.unwrap();
            stream
                .write_all(
                    format!(
                        "GET /api/events HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {tok}\r\nAccept: text/event-stream\r\n\r\n"
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            let mut reader = BufReader::new(stream);
            let mut status = String::new();
            reader.read_line(&mut status).await.unwrap();
            assert!(
                status.starts_with("HTTP/1.1 200"),
                "expected SSE 200 OK, got: {status}"
            );
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).await.unwrap();
                if line == "\r\n" || line == "\n" || line.is_empty() {
                    break;
                }
            }
            reader
        }
    };

    let mut sse_1 = open_sse().await;
    let sse_2 = open_sse().await;

    // 3rd connection while both slots are deterministically occupied MUST get 503 + Retry-After.
    let mut third = TcpStream::connect(&addr).await.unwrap();
    let _ = third
        .write_all(
            format!("GET /healthz HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .await;
    let mut third_resp = String::new();
    tokio::time::timeout(Duration::from_secs(2), third.read_to_string(&mut third_resp))
        .await
        .expect("3rd connection must receive immediate 503 response")
        .unwrap();
    assert!(
        third_resp.starts_with("HTTP/1.1 503"),
        "expected 503 Service Unavailable when connection cap reached, got:\n{third_resp}"
    );
    assert!(
        third_resp.to_ascii_lowercase().contains("retry-after:"),
        "503 response must include Retry-After header:\n{third_resp}"
    );

    // Drop SSE #2 so slot #2 frees, then verify /api/wait (>250ms) survives past header timeout.
    drop(sse_2);
    let wait_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    let wait_resp = loop {
        let mut wait_conn = TcpStream::connect(&addr).await.unwrap();
        wait_conn
            .write_all(
                format!(
                    "GET /api/wait?timeout_ms=600 HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {agent_tok}\r\nConnection: close\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut resp = String::new();
        wait_conn.read_to_string(&mut resp).await.unwrap();
        if resp.starts_with("HTTP/1.1 503") && tokio::time::Instant::now() < wait_deadline {
            tokio::task::yield_now().await;
            continue;
        }
        break resp;
    };
    assert!(
        wait_resp.starts_with("HTTP/1.1 408"),
        "/api/wait must survive past 250ms header timeout and return 408, got:\n{wait_resp}"
    );

    // Wait slot is now closed -> a fresh /healthz connection MUST succeed with 200 OK while SSE #1 is still open.
    let mut after = TcpStream::connect(&addr).await.unwrap();
    after
        .write_all(
            format!("GET /healthz HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .await
        .unwrap();
    let mut after_resp = String::new();
    after.read_to_string(&mut after_resp).await.unwrap();
    assert!(
        after_resp.starts_with("HTTP/1.1 200"),
        "expected 200 OK once a connection slot freed, got:\n{after_resp}"
    );

    // Verify SSE #1 is STILL alive past >600ms (>250ms header timeout) without EOF.
    let sse_alive = tokio::time::timeout(Duration::from_millis(100), async {
        let mut line = String::new();
        sse_1.read_line(&mut line).await
    })
    .await;
    if let Ok(Ok(n)) = sse_alive {
        assert!(n > 0, "SSE stream closed unexpectedly after header timeout");
    }

    drop(sse_1);
    let _ = daemon.kill().await;
    let _ = daemon.wait().await;
}

#[tokio::test]
async fn r1_h1_h2_m2_bounded_http_stream_hardening() {
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpStream;

    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = TempDir::new("postbox-r1-stream-hardening");

    let boot = Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "token",
            "bootstrap",
            "--scope",
            "agent",
        ])
        .output()
        .unwrap();
    assert!(boot.status.success());
    let agent_tok = serde_json::from_slice::<serde_json::Value>(&boot.stdout).unwrap()["token"]
        .as_str()
        .unwrap()
        .to_string();

    let mut daemon = tokio::process::Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "serve",
            "--local",
            "--addr",
            "127.0.0.1:0",
        ])
        .env("POSTBOX_MAX_HTTP_CONNECTIONS", "2")
        .env("POSTBOX_HTTP_HEADER_READ_TIMEOUT_MS", "250")
        .env("POSTBOX_HTTP_BODY_READ_TIMEOUT_MS", "300")
        .env("POSTBOX_HTTP_KEEPALIVE_IDLE_TIMEOUT_MS", "250")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();

    let mut stdout_lines = BufReader::new(daemon.stdout.take().unwrap()).lines();
    let ready = tokio::time::timeout(Duration::from_secs(10), stdout_lines.next_line())
        .await
        .expect("daemon did not report listening address")
        .unwrap()
        .expect("daemon exited before reporting address");
    let addr = ready
        .split_whitespace()
        .find_map(|word| word.strip_prefix("http://"))
        .expect("missing http:// address in startup line")
        .to_string();

    let assert_healthz_ok = |addr: String| async move {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let mut s = TcpStream::connect(&addr).await.unwrap();
            s.write_all(
                format!("GET /healthz HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
            let mut resp = String::new();
            s.read_to_string(&mut resp).await.unwrap();
            if resp.starts_with("HTTP/1.1 200") {
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "expected 200 OK once connection permit freed, got:\n{resp}"
            );
            tokio::task::yield_now().await;
        }
    };

    // Helper: saturate both connection slots simultaneously and verify both time out cleanly.
    // Retries only if a prior probe socket's server-side permit drop is still finishing (503).
    let assert_pair_times_out = |addr: String, payload: Vec<u8>, label: &'static str| async move {
        let retry_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let mut sock_a = TcpStream::connect(&addr).await.unwrap();
            let mut sock_b = TcpStream::connect(&addr).await.unwrap();
            let _ = sock_a.write_all(&payload).await;
            let _ = sock_b.write_all(&payload).await;
            let mut saw_503 = false;
            for (idx, sock) in [&mut sock_a, &mut sock_b].into_iter().enumerate() {
                let mut buf = [0u8; 64];
                let closed =
                    tokio::time::timeout(Duration::from_millis(1400), sock.read(&mut buf)).await;
                match closed {
                    Ok(Ok(0)) | Ok(Err(_)) => {}
                    Ok(Ok(n)) => {
                        let s = String::from_utf8_lossy(&buf[..n]);
                        if s.starts_with("HTTP/1.1 503") {
                            saw_503 = true;
                        } else {
                            assert!(
                                s.starts_with("HTTP/1.1 408") || s.starts_with("HTTP/1.1 400"),
                                "{label}: unexpected response on socket {idx}: {s}"
                            );
                        }
                    }
                    Err(_) => panic!("{label}: socket {idx} held permit past timeout"),
                }
            }
            if !saw_503 {
                return;
            }
            assert!(
                tokio::time::Instant::now() < retry_deadline,
                "{label}: connection permits stayed exhausted (503) past retry deadline"
            );
            tokio::task::yield_now().await;
        }
    };

    // H1: 14-byte HTTP/2 client preface prefix MUST NOT enter Streaming or hold a permit forever.
    assert_pair_times_out(addr.clone(), b"PRI * HTTP/2.0".to_vec(), "H1").await;
    assert_healthz_ok(addr.clone()).await;

    // H2(a): Unauthenticated POST /api/auth/login with Content-Length: 16 and 0 body bytes
    // MUST time out within body-read timeout and release all connection permits.
    let slow_cl_req = format!(
        "POST /api/auth/login HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: 16\r\n\r\n"
    );
    assert_pair_times_out(addr.clone(), slow_cl_req.into_bytes(), "H2(a)").await;
    assert_healthz_ok(addr.clone()).await;

    // H2(b): Transfer-Encoding: chunked with 0 body bytes MUST also time out cleanly.
    let slow_chunked_req = format!(
        "POST /api/auth/login HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n"
    );
    assert_pair_times_out(addr.clone(), slow_chunked_req.into_bytes(), "H2(b)").await;
    assert_healthz_ok(addr.clone()).await;

    // H2(c): Steady chunked blob upload making forward progress across > body_read_timeout succeeds.
    {
        let chunks: [&[u8]; 6] = [
            b"chunk-01-",
            b"chunk-02-",
            b"chunk-03-",
            b"chunk-04-",
            b"chunk-05-",
            b"chunk-06!",
        ];
        let full: Vec<u8> = chunks.iter().flat_map(|c| c.iter().copied()).collect();
        let sha = postbox_artifacts::content_hash_hex(&full);
        let mut upload = TcpStream::connect(&addr).await.unwrap();
        let header = format!(
            "PUT /api/blobs/{sha}?offset=0&size={} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {agent_tok}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            full.len()
        );
        upload.write_all(header.as_bytes()).await.unwrap();
        let mut pace = tokio::time::interval(Duration::from_millis(75));
        pace.tick().await; // consume immediate first tick
        for chunk in chunks {
            pace.tick().await;
            let frame = format!("{:x}\r\n", chunk.len());
            upload.write_all(frame.as_bytes()).await.unwrap();
            upload.write_all(chunk).await.unwrap();
            upload.write_all(b"\r\n").await.unwrap();
        }
        upload.write_all(b"0\r\n\r\n").await.unwrap();
        let mut resp = String::new();
        tokio::time::timeout(Duration::from_secs(3), upload.read_to_string(&mut resp))
            .await
            .expect("steady chunked blob upload timed out")
            .unwrap();
        assert!(
            resp.starts_with("HTTP/1.1 200"),
            "H2(c): steady chunked blob upload must succeed, got:\n{resp}"
        );
    }

    // M2(a): Single large write > 64 KiB header block ending in \r\n\r\n MUST be rejected cleanly.
    {
        let mut huge = TcpStream::connect(&addr).await.unwrap();
        let big_val = "A".repeat(66 * 1024);
        let req = format!(
            "GET /healthz HTTP/1.1\r\nHost: {addr}\r\nX-Pad: {big_val}\r\nConnection: close\r\n\r\n"
        );
        let _ = huge.write_all(req.as_bytes()).await;
        let mut resp = String::new();
        let read_res =
            tokio::time::timeout(Duration::from_secs(2), huge.read_to_string(&mut resp)).await;
        match read_res {
            Ok(Ok(_)) => assert!(
                !resp.starts_with("HTTP/1.1 200"),
                "M2(a): >64 KiB single-write header must never return 200 OK:\n{resp}"
            ),
            Ok(Err(_)) => {}
            Err(_) => panic!("M2(a): oversized header connection hung"),
        }
        assert_healthz_ok(addr.clone()).await;
    }

    // M2(b): Pipelined `GET /healthz` + `GET /api/wait?timeout_ms=550` in ONE write MUST NOT
    // arm a premature 250ms keep-alive idle timeout that kills the pipelined `/api/wait`.
    {
        let mut pipe = TcpStream::connect(&addr).await.unwrap();
        let pipelined = format!(
            "GET /healthz HTTP/1.1\r\nHost: {addr}\r\n\r\n\
             GET /api/wait?timeout_ms=550 HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {agent_tok}\r\nConnection: close\r\n\r\n"
        );
        pipe.write_all(pipelined.as_bytes()).await.unwrap();
        let mut resp = String::new();
        tokio::time::timeout(Duration::from_secs(3), pipe.read_to_string(&mut resp))
            .await
            .expect("M2(b): pipelined /healthz + /api/wait timed out")
            .unwrap();
        assert!(
            resp.starts_with("HTTP/1.1 200"),
            "M2(b): first pipelined response must be 200 OK, got:\n{resp}"
        );
        assert!(
            resp.contains("HTTP/1.1 408"),
            "M2(b): pipelined /api/wait must survive past 250ms idle timeout and return 408, got:\n{resp}"
        );
    }

    // M2(c): Pipelined `GET /healthz` + `GET /api/events` in ONE write MUST detect
    // `text/event-stream` on the 2nd response and keep the SSE stream open past the 250ms idle timeout.
    {
        let mut pipe_sse = TcpStream::connect(&addr).await.unwrap();
        let pipelined = format!(
            "GET /healthz HTTP/1.1\r\nHost: {addr}\r\n\r\n\
             GET /api/events HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {agent_tok}\r\nAccept: text/event-stream\r\n\r\n"
        );
        pipe_sse.write_all(pipelined.as_bytes()).await.unwrap();
        let mut reader = BufReader::new(pipe_sse);
        // Read Response #1 headers + Content-Length body.
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("HTTP/1.1 200"), "M2(c) resp1: {line}");
        let mut content_len: usize = 0;
        loop {
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            if line == "\r\n" || line == "\n" || line.is_empty() {
                break;
            }
            if let Some((k, v)) = line.split_once(':')
                && k.trim().eq_ignore_ascii_case("content-length")
            {
                content_len = v.trim().parse().unwrap();
            }
        }
        let mut body1 = vec![0u8; content_len];
        reader.read_exact(&mut body1).await.unwrap();

        // Read Response #2 (SSE) headers.
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("HTTP/1.1 200"), "M2(c) resp2: {line}");
        let mut saw_sse = false;
        loop {
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            if line.to_ascii_lowercase().contains("text/event-stream") {
                saw_sse = true;
            }
            if line == "\r\n" || line == "\n" || line.is_empty() {
                break;
            }
        }
        assert!(saw_sse, "M2(c): expected text/event-stream on pipelined response #2");

        // Confirm SSE stream stays open past 450ms (> 250ms keep-alive idle timeout) with no EOF.
        let eof_check = tokio::time::timeout(Duration::from_millis(450), async {
            loop {
                let mut ev = String::new();
                let n = reader.read_line(&mut ev).await?;
                if n == 0 {
                    return Ok::<bool, std::io::Error>(true);
                }
            }
        })
        .await;
        if let Ok(Ok(true)) = eof_check {
            panic!("M2(c): pipelined SSE stream was closed prematurely by keep-alive idle timeout");
        }
    }

    let _ = daemon.kill().await;
    let _ = daemon.wait().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r1_l2_ask_human_peer_resolution_leading_dash_and_scope_guard() {
    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = TempDir::new("postbox-r1-l2-ask-human");

    let mut store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
    let human_tok = store
        .issue_token(&Principal::Human { id: "owner".into() }, "bootstrap", 1)
        .unwrap();
    let agent_tok = store
        .issue_token(&Principal::Agent { id: "worker-l2".into() }, "worker", 1)
        .unwrap();
    let state = AppState::new(store);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = format!("http://{addr}");
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router(Arc::clone(&state))).await;
    });

    let form_path = dir.path().join("l2-form.json");
    std::fs::write(
        &form_path,
        r#"{"fields":[{"type":"confirm","id":"ok","label":"Confirm?","required":true}]}"#,
    )
    .unwrap();

    // 1. Invoking ask-human with a human token MUST fail BEFORE creating any orphan thread.
    let human_out = Command::new(bin)
        .env_remove("POSTBOX_PEER")
        .env_remove("POSTBOX_PEER_NAME")
        .args([
            "--server",
            &server,
            "--token",
            &human_tok,
            "ask-human",
            "Should fail for human token",
            "--form",
            form_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        !human_out.status.success(),
        "L2: ask-human with human token must fail cleanly"
    );

    let client = reqwest::Client::new();
    let threads_text = client
        .get(format!("{server}/api/threads"))
        .bearer_auth(&human_tok)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let threads: serde_json::Value = serde_json::from_str(&threads_text).unwrap();
    assert_eq!(
        threads.as_array().unwrap().len(),
        0,
        "L2: ask-human with human token must NOT create an orphan thread"
    );

    // 2. Leading `-` in POSTBOX_PEER MUST be rejected from watch_command (no option injection).
    let dash_out = Command::new(bin)
        .env("POSTBOX_PEER", "-evil-flag")
        .env_remove("POSTBOX_PEER_NAME")
        .args([
            "--server",
            &server,
            "--token",
            &agent_tok,
            "ask-human",
            "Dash peer test",
            "--form",
            form_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        dash_out.status.success(),
        "ask-human failed: {}",
        String::from_utf8_lossy(&dash_out.stderr)
    );
    let dash_json: serde_json::Value = serde_json::from_slice(&dash_out.stdout).unwrap();
    let dash_watch = dash_json["watch_command"].as_str().unwrap();
    assert!(
        !dash_watch.contains("--as-peer"),
        "L2: leading `-` peer must not be emitted into watch_command: {dash_watch}"
    );

    // 3. POSTBOX_PEER_NAME (when POSTBOX_PEER is unset) MUST be resolved into watch_command.
    let name_out = Command::new(bin)
        .env_remove("POSTBOX_PEER")
        .env("POSTBOX_PEER_NAME", "worker-r1@host")
        .args([
            "--server",
            &server,
            "--token",
            &agent_tok,
            "ask-human",
            "Peer name fallback test",
            "--form",
            form_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        name_out.status.success(),
        "ask-human failed: {}",
        String::from_utf8_lossy(&name_out.stderr)
    );
    let name_json: serde_json::Value = serde_json::from_slice(&name_out.stdout).unwrap();
    let name_watch = name_json["watch_command"].as_str().unwrap();
    assert!(
        name_watch.contains(" --as-peer worker-r1@host "),
        "L2: POSTBOX_PEER_NAME must be resolved into watch_command: {name_watch}"
    );

    srv.abort();
}

#[tokio::test]
async fn r2_h1_leading_empty_lines_timeout_and_keepalive_head_framing() {
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpStream;

    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = TempDir::new("postbox-r2-leading-crlf");

    let boot = Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "token",
            "bootstrap",
            "--scope",
            "agent",
        ])
        .output()
        .unwrap();
    assert!(boot.status.success());
    let agent_tok = serde_json::from_slice::<serde_json::Value>(&boot.stdout).unwrap()["token"]
        .as_str()
        .unwrap()
        .to_string();

    let mut daemon = tokio::process::Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "serve",
            "--local",
            "--addr",
            "127.0.0.1:0",
        ])
        .env("POSTBOX_MAX_HTTP_CONNECTIONS", "2")
        .env("POSTBOX_HTTP_HEADER_READ_TIMEOUT_MS", "250")
        .env("POSTBOX_HTTP_BODY_READ_TIMEOUT_MS", "250")
        .env("POSTBOX_HTTP_KEEPALIVE_IDLE_TIMEOUT_MS", "250")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();

    let mut stdout_lines = BufReader::new(daemon.stdout.take().unwrap()).lines();
    let ready = tokio::time::timeout(Duration::from_secs(10), stdout_lines.next_line())
        .await
        .expect("daemon did not report listening address")
        .unwrap()
        .expect("daemon exited before reporting address");
    let addr = ready
        .split_whitespace()
        .find_map(|word| word.strip_prefix("http://"))
        .expect("missing http:// address in startup line")
        .to_string();

    let assert_healthz_ok = |addr: String| async move {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let mut s = TcpStream::connect(&addr).await.unwrap();
            s.write_all(
                format!("GET /healthz HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
            let mut resp = String::new();
            s.read_to_string(&mut resp).await.unwrap();
            if resp.starts_with("HTTP/1.1 200") {
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "expected 200 OK once connection permit freed, got:\n{resp}"
            );
            tokio::task::yield_now().await;
        }
    };

    let assert_pair_times_out = |addr: String, payload: &'static [u8], label: &'static str| async move {
        let retry_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let mut sock_a = TcpStream::connect(&addr).await.unwrap();
            let mut sock_b = TcpStream::connect(&addr).await.unwrap();
            let _ = sock_a.write_all(payload).await;
            let _ = sock_b.write_all(payload).await;
            let mut saw_503 = false;
            for (idx, sock) in [&mut sock_a, &mut sock_b].into_iter().enumerate() {
                let mut buf = [0u8; 64];
                let closed =
                    tokio::time::timeout(Duration::from_millis(1200), sock.read(&mut buf)).await;
                match closed {
                    Ok(Ok(0)) | Ok(Err(_)) => {}
                    Ok(Ok(n)) => {
                        let s = String::from_utf8_lossy(&buf[..n]);
                        if s.starts_with("HTTP/1.1 503") {
                            saw_503 = true;
                        } else {
                            panic!("{label}: unexpected response on socket {idx}: {s}");
                        }
                    }
                    Err(_) => panic!("{label}: leading empty-line socket {idx} held permit past header timeout"),
                }
            }
            if !saw_503 {
                return;
            }
            assert!(
                tokio::time::Instant::now() < retry_deadline,
                "{label}: permits stayed exhausted (503)"
            );
            tokio::task::yield_now().await;
        }
    };

    // 1. Bare `\r\n\r\n` and `\n\n` must NOT push a phantom pending response or bypass header timeout.
    assert_pair_times_out(addr.clone(), b"\r\n\r\n", "H1-R2 CRLFCRLF").await;
    assert_healthz_ok(addr.clone()).await;

    assert_pair_times_out(addr.clone(), b"\n\n", "H1-R2 LFLF").await;
    assert_healthz_ok(addr.clone()).await;

    // 2. Leading `\r\n\r\n` before a real `GET /healthz` must NOT leave a phantom pending entry
    //    blocking keepalive_idle cleanup after the response completes.
    {
        let mut sock = TcpStream::connect(&addr).await.unwrap();
        let req = format!("\r\n\r\nGET /healthz HTTP/1.1\r\nHost: {addr}\r\n\r\n");
        sock.write_all(req.as_bytes()).await.unwrap();
        let mut reader = BufReader::new(sock);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("HTTP/1.1 200"), "H1-R2(2) status: {line}");
        let mut content_len: usize = 0;
        loop {
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            if line == "\r\n" || line == "\n" || line.is_empty() {
                break;
            }
            if let Some((k, v)) = line.split_once(':')
                && k.trim().eq_ignore_ascii_case("content-length")
            {
                content_len = v.trim().parse().unwrap();
            }
        }
        let mut body = vec![0u8; content_len];
        reader.read_exact(&mut body).await.unwrap();

        // Keep the socket idle: server MUST close it once the 250ms keepalive_idle expires.
        let mut eof_buf = [0u8; 16];
        let idle_closed =
            tokio::time::timeout(Duration::from_millis(1200), reader.read(&mut eof_buf)).await;
        match idle_closed {
            Ok(Ok(0)) | Ok(Err(_)) => {}
            Ok(Ok(n)) => panic!("H1-R2(2): unexpected {n} bytes on idle socket"),
            Err(_) => panic!("H1-R2(2): keepalive_idle did not arm after \\r\\n\\r\\nGET /healthz"),
        }
    }

    // 3. Leading `\r\n` before `HEAD /healthz` followed by `GET /api/events` on the same keep-alive
    //    socket must still detect `is_head = true` so RespWriteState does not consume Response #2's
    //    headers as Response #1's body and miss `text/event-stream`.
    {
        let mut sock = TcpStream::connect(&addr).await.unwrap();
        let head_req = format!("\r\nHEAD /healthz HTTP/1.1\r\nHost: {addr}\r\n\r\n");
        sock.write_all(head_req.as_bytes()).await.unwrap();
        let mut reader = BufReader::new(sock);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("HTTP/1.1 200"), "H1-R2(3) HEAD status: {line}");
        let mut head_cl: usize = 0;
        loop {
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            if line == "\r\n" || line == "\n" || line.is_empty() {
                break;
            }
            if let Some((k, v)) = line.split_once(':')
                && k.trim().eq_ignore_ascii_case("content-length")
            {
                head_cl = v.trim().parse().unwrap();
            }
        }
        assert!(head_cl > 0, "HEAD /healthz must report non-zero Content-Length");

        // Send GET /api/events on the SAME keep-alive connection.
        let sse_req = format!(
            "GET /api/events HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {agent_tok}\r\nAccept: text/event-stream\r\n\r\n"
        );
        reader.get_mut().write_all(sse_req.as_bytes()).await.unwrap();

        line.clear();
        reader.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("HTTP/1.1 200"), "H1-R2(3) SSE status: {line}");
        let mut saw_sse = false;
        loop {
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            if line.to_ascii_lowercase().contains("text/event-stream") {
                saw_sse = true;
            }
            if line == "\r\n" || line == "\n" || line.is_empty() {
                break;
            }
        }
        assert!(saw_sse, "H1-R2(3): expected text/event-stream after \\r\\nHEAD");

        // Confirm SSE stream stays open past 450ms (> 250ms keepalive_idle).
        let eof_check = tokio::time::timeout(Duration::from_millis(450), async {
            loop {
                let mut ev = String::new();
                let n = reader.read_line(&mut ev).await?;
                if n == 0 {
                    return Ok::<bool, std::io::Error>(true);
                }
            }
        })
        .await;
        if let Ok(Ok(true)) = eof_check {
            panic!("H1-R2(3): SSE stream after \\r\\nHEAD was closed prematurely (RespWriteState desync)");
        }
    }

    let _ = daemon.kill().await;
    let _ = daemon.wait().await;
}

#[tokio::test]
async fn q1_cli_never_sends_saved_token_to_different_server() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = TempDir::new("postbox-q1-token-binding");

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let received_auth = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let received_bg = std::sync::Arc::clone(&received_auth);
    let srv = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = [0u8; 4096];
            if let Ok(n) = sock.read(&mut buf).await {
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                received_bg.lock().unwrap().push(req);
            }
            let _ = sock
                .write_all(
                    b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                )
                .await;
        }
    });

    let hub_a_creds = dir.path().join("credentials.json");
    std::fs::write(
        &hub_a_creds,
        serde_json::json!({
            "server": "http://hub-a.example",
            "token": "TOKEN-OF-HUB-A",
            "scope": "human",
        })
        .to_string(),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&hub_a_creds, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    // 1. Explicit `--server` for a different hub must never send hub A's saved token.
    let out_approve = tokio::process::Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "--server",
            &format!("http://{addr}"),
            "approve",
            "ABCD-1234",
            "--yes",
        ])
        .env_remove("POSTBOX_SERVER")
        .env_remove("POSTBOX_TOKEN")
        .output()
        .await
        .unwrap();
    assert!(!out_approve.status.success());

    // 2. `POSTBOX_SERVER` for a different hub on another route (threads) must also omit hub A's token.
    let out_threads = tokio::process::Command::new(bin)
        .args(["--data-dir", dir.path().to_str().unwrap(), "threads"])
        .env("POSTBOX_SERVER", format!("http://{addr}"))
        .env_remove("POSTBOX_TOKEN")
        .output()
        .await
        .unwrap();
    assert!(!out_threads.status.success());

    srv.abort();
    let reqs = received_auth.lock().unwrap();
    assert!(
        !reqs.is_empty(),
        "expected unauthenticated threads request to reach server B"
    );
    for req in reqs.iter() {
        assert!(
            !req.contains("TOKEN-OF-HUB-A"),
            "saved token for hub A leaked to server B:\n{req}"
        );
    }
}

#[tokio::test]
async fn d2_single_data_dir_owner_safe_bind_order_and_initial_seq_fail_closed() {
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, BufReader};

    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = TempDir::new("postbox-d2-serve-lock");

    // 1. Start Hub 1 on ephemeral port with local.sock.
    let mut hub1 = tokio::process::Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "serve",
            "--local",
            "--addr",
            "127.0.0.1:0",
        ])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();

    let mut lines = BufReader::new(hub1.stdout.take().unwrap()).lines();
    let ready = tokio::time::timeout(Duration::from_secs(10), lines.next_line())
        .await
        .expect("hub1 did not print ready line")
        .unwrap()
        .expect("hub1 exited early");
    let addr1 = ready
        .split_whitespace()
        .find_map(|w| w.strip_prefix("http://"))
        .expect("missing http:// addr")
        .to_string();

    // Wait until local.sock responds to ping.
    let sock_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let ping = tokio::process::Command::new(bin)
            .args(["--data-dir", dir.path().to_str().unwrap(), "ping"])
            .output()
            .await
            .unwrap();
        if ping.status.success() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < sock_deadline,
            "local.sock did not become ready"
        );
        tokio::task::yield_now().await;
    }

    let boot = tokio::process::Command::new(bin)
        .args(["--data-dir", dir.path().to_str().unwrap(), "token", "bootstrap"])
        .output()
        .await
        .unwrap();
    assert!(boot.status.success());
    let human_tok = serde_json::from_slice::<serde_json::Value>(&boot.stdout).unwrap()["token"]
        .as_str()
        .unwrap()
        .to_string();

    let http = reqwest::Client::new();
    let reg = http
        .post(format!("http://{addr1}/api/peers/register"))
        .bearer_auth(&human_tok)
        .header("content-type", "application/json")
        .body(serde_json::json!({ "peer": "live@m1" }).to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(reg.status(), reqwest::StatusCode::OK);

    #[cfg(unix)]
    let sock_ino_before = {
        use std::os::unix::fs::MetadataExt;
        std::fs::metadata(dir.path().join("local.sock")).unwrap().ino()
    };

    // 2. Second `serve` on the same data_dir and a DIFFERENT port must exit immediately via serve.lock.
    let dup_other_port = tokio::process::Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "serve",
            "--local",
            "--addr",
            "127.0.0.1:0",
        ])
        .output()
        .await
        .unwrap();
    assert!(
        !dup_other_port.status.success(),
        "second serve on same data_dir must fail"
    );
    let dup_stderr = String::from_utf8_lossy(&dup_other_port.stderr);
    assert!(
        dup_stderr.contains("already owns data directory"),
        "expected serve.lock error, got: {dup_stderr}"
    );

    // 3. Second `serve` on the SAME occupied port (R4) must fail before touching SQLite or local.sock.
    for _ in 0..3 {
        let dup_same_port = tokio::process::Command::new(bin)
            .args([
                "--data-dir",
                dir.path().to_str().unwrap(),
                "serve",
                "--local",
                "--addr",
                &addr1,
            ])
            .output()
            .await
            .unwrap();
        assert!(!dup_same_port.status.success());
    }

    // Also test a different data_dir binding the SAME occupied port: TCP bind fails BEFORE Store::open!
    let other_dir = TempDir::new("postbox-d2-occupied-port");
    let occupied_other_dir = tokio::process::Command::new(bin)
        .args([
            "--data-dir",
            other_dir.path().to_str().unwrap(),
            "serve",
            "--local",
            "--addr",
            &addr1,
        ])
        .output()
        .await
        .unwrap();
    assert!(!occupied_other_dir.status.success());
    assert!(
        !other_dir.path().join("postbox.db").exists(),
        "failed TCP bind must not create or open postbox.db"
    );
    assert!(
        !other_dir.path().join("local.sock").exists(),
        "failed TCP bind must not create local.sock"
    );

    // Verify Hub 1's local.sock and session history are completely untouched.
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let sock_ino_after = std::fs::metadata(dir.path().join("local.sock")).unwrap().ino();
        assert_eq!(sock_ino_before, sock_ino_after, "local.sock inode changed");
    }
    let ping_after = tokio::process::Command::new(bin)
        .args(["--data-dir", dir.path().to_str().unwrap(), "ping"])
        .output()
        .await
        .unwrap();
    assert!(ping_after.status.success(), "local.sock ping failed after duplicate starts");

    let hist = http
        .get(format!("http://{addr1}/api/peers/history?peer=live@m1"))
        .bearer_auth(&human_tok)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(
        !hist.contains("hub_restarted"),
        "failed starts must not record hub_restarted: {hist}"
    );

    let _ = hub1.kill().await;
    let _ = hub1.wait().await;

    // 4. Fail closed if reading persisted initial event_seq fails (corrupted event_journal_meta.last_seq).
    let bad_dir = TempDir::new("postbox-d2-bad-seq");
    let bad_boot = tokio::process::Command::new(bin)
        .args(["--data-dir", bad_dir.path().to_str().unwrap(), "token", "bootstrap"])
        .output()
        .await
        .unwrap();
    assert!(bad_boot.status.success());
    let corrupt = tokio::process::Command::new("python3")
        .args([
            "-c",
            "import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); c.execute(\"UPDATE event_journal_meta SET last_seq = 'corrupt' WHERE id = 1\"); c.commit(); c.close()",
            bad_dir.path().join("postbox.db").to_str().unwrap(),
        ])
        .output()
        .await
        .unwrap();
    assert!(
        corrupt.status.success(),
        "failed to seed corrupt last_seq: {}",
        String::from_utf8_lossy(&corrupt.stderr)
    );
    let bad_serve = tokio::process::Command::new(bin)
        .args([
            "--data-dir",
            bad_dir.path().to_str().unwrap(),
            "serve",
            "--local",
            "--addr",
            "127.0.0.1:0",
        ])
        .output()
        .await
        .unwrap();
    assert!(
        !bad_serve.status.success(),
        "serve must fail closed when initial event_seq cannot be read"
    );
    let bad_stderr = String::from_utf8_lossy(&bad_serve.stderr);
    assert!(
        bad_stderr.contains("failed to read persisted event sequence"),
        "expected persisted event sequence error, got: {bad_stderr}"
    );
}

#[tokio::test]
async fn q4_cli_thread_renew_and_claim_409_fallback() {
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, BufReader};

    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = TempDir::new("postbox-q4-cli-renew");

    let mut hub = tokio::process::Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "serve",
            "--mode",
            "hub",
            "--addr",
            "127.0.0.1:0",
        ])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();

    let mut lines = BufReader::new(hub.stdout.take().unwrap()).lines();
    let ready = tokio::time::timeout(Duration::from_secs(10), lines.next_line())
        .await
        .expect("hub ready line timeout")
        .unwrap()
        .expect("hub exited");
    let addr = ready
        .split_whitespace()
        .find_map(|w| w.strip_prefix("http://"))
        .expect("missing http:// addr")
        .to_string();
    let server = format!("http://{addr}");

    let boot_a = tokio::process::Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "token",
            "bootstrap",
            "--scope",
            "agent",
            "--principal",
            "worker-a",
        ])
        .output()
        .await
        .unwrap();
    assert!(boot_a.status.success());
    let tok_a = serde_json::from_slice::<serde_json::Value>(&boot_a.stdout).unwrap()["token"]
        .as_str()
        .unwrap()
        .to_string();

    let boot_b = tokio::process::Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "token",
            "bootstrap",
            "--scope",
            "agent",
            "--principal",
            "worker-b",
        ])
        .output()
        .await
        .unwrap();
    assert!(boot_b.status.success());
    let tok_b = serde_json::from_slice::<serde_json::Value>(&boot_b.stdout).unwrap()["token"]
        .as_str()
        .unwrap()
        .to_string();

    let created = tokio::process::Command::new(bin)
        .args([
            "--server",
            &server,
            "--token",
            &tok_a,
            "thread",
            "create",
            "--slug",
            "renew-test",
            "--title",
            "Renew Test",
        ])
        .output()
        .await
        .unwrap();
    assert!(created.status.success());
    let tid = serde_json::from_slice::<serde_json::Value>(&created.stdout).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    // 1. Initial claim succeeds.
    let claim1 = tokio::process::Command::new(bin)
        .args(["--server", &server, "--token", &tok_a, "thread", "claim", &tid])
        .output()
        .await
        .unwrap();
    assert!(claim1.status.success(), "{}", String::from_utf8_lossy(&claim1.stderr));

    // 2. Explicit `postbox thread renew` succeeds for owner.
    let renew = tokio::process::Command::new(bin)
        .args(["--server", &server, "--token", &tok_a, "thread", "renew", &tid])
        .output()
        .await
        .unwrap();
    assert!(renew.status.success(), "{}", String::from_utf8_lossy(&renew.stderr));
    let renew_json: serde_json::Value = serde_json::from_slice(&renew.stdout).unwrap();
    assert_eq!(renew_json["next"]["state"]["phase"], "working");

    // 3. Re-running `postbox thread claim` by owner falls back to renew on 409 and succeeds.
    let claim2 = tokio::process::Command::new(bin)
        .args(["--server", &server, "--token", &tok_a, "thread", "claim", &tid])
        .output()
        .await
        .unwrap();
    assert!(claim2.status.success(), "{}", String::from_utf8_lossy(&claim2.stderr));

    // 4. Non-owner `claim` and `renew` both fail with HTTP 409.
    let claim_b = tokio::process::Command::new(bin)
        .args(["--server", &server, "--token", &tok_b, "thread", "claim", &tid])
        .output()
        .await
        .unwrap();
    assert!(!claim_b.status.success(), "non-owner claim must fail");
    let renew_b = tokio::process::Command::new(bin)
        .args(["--server", &server, "--token", &tok_b, "thread", "renew", &tid])
        .output()
        .await
        .unwrap();
    assert!(!renew_b.status.success(), "non-owner renew must fail");

    let _ = hub.kill().await;
    let _ = hub.wait().await;
}

#[tokio::test]
async fn q17_slow_reader_write_progress_timeout_releases_connection_permits() {
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpStream;

    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = TempDir::new("postbox-q17-slow-reader");

    let mut hub = tokio::process::Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "serve",
            "--local",
            "--addr",
            "127.0.0.1:0",
        ])
        .env("POSTBOX_MAX_HTTP_CONNECTIONS", "2")
        .env("POSTBOX_HTTP_HEADER_READ_TIMEOUT_MS", "500")
        .env("POSTBOX_HTTP_BODY_READ_TIMEOUT_MS", "500")
        .env("POSTBOX_HTTP_KEEPALIVE_IDLE_TIMEOUT_MS", "500")
        .env("POSTBOX_HTTP_WRITE_TIMEOUT_MS", "600")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();

    let mut lines = BufReader::new(hub.stdout.take().unwrap()).lines();
    let ready = tokio::time::timeout(Duration::from_secs(10), lines.next_line())
        .await
        .expect("hub ready line timeout")
        .unwrap()
        .expect("hub exited");
    let addr = ready
        .split_whitespace()
        .find_map(|w| w.strip_prefix("http://"))
        .expect("missing http:// addr")
        .to_string();

    // Find the largest static web asset served by the hub (no auth required) so pipelined
    // requests fill the kernel socket buffer when the client never reads.
    let http = reqwest::Client::new();
    let index_html = http
        .get(format!("http://{addr}/"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let mut best_path = "/".to_string();
    let mut best_len = index_html.len();
    for marker in ["src=\"", "href=\""] {
        let mut rest = index_html.as_str();
        while let Some(pos) = rest.find(marker) {
            rest = &rest[pos + marker.len()..];
            if let Some(end) = rest.find('"') {
                let candidate = &rest[..end];
                if candidate.starts_with('/')
                    && !candidate.starts_with("//")
                    && let Ok(resp) = http.get(format!("http://{addr}{candidate}")).send().await
                    && resp.status().is_success()
                    && let Ok(bytes) = resp.bytes().await
                    && bytes.len() > best_len
                {
                    best_len = bytes.len();
                    best_path = candidate.to_string();
                }
            }
        }
    }
    drop(http);

    // Wait for our probing keep-alive connection to drain before filling both connection slots.
    let repeat_count = (16_000_000usize / best_len.max(1)).clamp(1, 60);
    let pipeline = format!("GET {best_path} HTTP/1.1\r\nHost: {addr}\r\n\r\n").repeat(repeat_count);
    let mut slow_clients = Vec::new();
    for _ in 0..2 {
        let mut s = TcpStream::connect(&addr).await.unwrap();
        s.write_all(pipeline.as_bytes()).await.unwrap();
        slow_clients.push(s);
    }

    // While the 2 non-reading clients stay open (never dropped!), the 600 ms write-progress
    // timeout MUST evict them so /healthz returns 200 OK well within 5 seconds.
    let recovery_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut recovered = false;
    while tokio::time::Instant::now() < recovery_deadline {
        if let Ok(mut probe) = TcpStream::connect(&addr).await {
            let _ = probe
                .write_all(
                    format!("GET /healthz HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n")
                        .as_bytes(),
                )
                .await;
            let mut resp = String::new();
            if tokio::time::timeout(Duration::from_millis(500), probe.read_to_string(&mut resp))
                .await
                .is_ok()
                && resp.starts_with("HTTP/1.1 200")
            {
                recovered = true;
                break;
            }
        }
        tokio::task::yield_now().await;
    }
    drop(slow_clients);
    let _ = hub.kill().await;
    let _ = hub.wait().await;
    assert!(
        recovered,
        "hub never recovered /healthz 200 while slow readers held permits past write timeout"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_peer_release_and_transfer_enforce_human_scope() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let (_, human_tok) = store.issue_scoped_token("human", "owner", "owner-cli", 1).unwrap();
    let (_, agent_tok) = store.issue_scoped_token("agent", "agent-1", "a1", 2).unwrap();
    store
        .claim_peer_ownership("dev@host-a", "agent-1", false, 10)
        .unwrap();
    let state = AppState::new(store);
    let app = router(Arc::clone(&state));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let run = |tok: &str, args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_postbox"))
            .env_clear()
            .env("POSTBOX_TOKEN", tok)
            .args(["--server", &url])
            .args(args)
            .output()
            .unwrap()
    };

    // Agent token is rejected with 403 for both transfer and release.
    let agent_xfer = run(&agent_tok, &["peer", "transfer", "dev@host-a", "--to", "agent-2"]);
    assert!(
        !agent_xfer.status.success(),
        "agent token must not transfer peer"
    );
    let agent_xfer_err = String::from_utf8_lossy(&agent_xfer.stderr);
    assert!(
        agent_xfer_err.contains("403"),
        "expected HTTP 403 for agent transfer, got: {agent_xfer_err}"
    );

    let agent_rel = run(&agent_tok, &["peer", "release", "dev@host-a"]);
    assert!(
        !agent_rel.status.success(),
        "agent token must not release peer"
    );
    let agent_rel_err = String::from_utf8_lossy(&agent_rel.stderr);
    assert!(
        agent_rel_err.contains("403"),
        "expected HTTP 403 for agent release, got: {agent_rel_err}"
    );

    // Human token transfers dev@host-a to agent-2, then releases it.
    let human_xfer = run(&human_tok, &["peer", "transfer", "dev@host-a", "--to", "agent-2"]);
    assert!(
        human_xfer.status.success(),
        "human transfer failed: {}",
        String::from_utf8_lossy(&human_xfer.stderr)
    );
    let xfer_json: serde_json::Value = serde_json::from_slice(&human_xfer.stdout).unwrap();
    assert_eq!(xfer_json["transferred"], true);
    assert_eq!(xfer_json["owner_principal_id"], "agent-2");

    let human_rel = run(&human_tok, &["peer", "release", "dev@host-a"]);
    assert!(
        human_rel.status.success(),
        "human release failed: {}",
        String::from_utf8_lossy(&human_rel.stderr)
    );
    let rel_json: serde_json::Value = serde_json::from_slice(&human_rel.stdout).unwrap();
    assert_eq!(rel_json["released"], true);
    assert_eq!(rel_json["previous_owner"], "agent-2");

    server.abort();
}
