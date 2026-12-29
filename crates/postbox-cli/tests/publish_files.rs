//! `postbox publish` of files, folders and pages against a hub with a data folder.

use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::extract::Request;
use axum::http::{Method, StatusCode};
use axum::middleware::{from_fn, Next};
use axum::response::{Html, IntoResponse, Response};
use postbox_core::{Config, Principal};
use postbox_server::{router, AppState};
use postbox_store::Store;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Largest request body of the proxy in front of the test hub.
const PROXY_BODY_LIMIT: usize = 20 * 1024 * 1024;

struct Hub {
    data: tempfile::TempDir,
    files: tempfile::TempDir,
    url: String,
    token: String,
    uploads: Arc<AtomicUsize>,
    server: tokio::task::JoinHandle<()>,
}

/// A proxy with a body limit. With `lossy`, two of three upload parts fail: one before the
/// hub, and one after it, so that only the answer is lost.
async fn proxy(request: Request, next: Next, uploads: Arc<AtomicUsize>, lossy: bool) -> Response {
    if request.uri().path() == "/viewer/model.html" {
        return Html(
            "<html data-state=loading><p id=note><b data-message></b></p><script>setTimeout(() => {
               document.querySelector('[data-message]').textContent = 'bad glTF';
               document.documentElement.dataset.state = 'error' }, 300)</script>",
        )
        .into_response();
    }
    if request.method() != Method::PUT {
        return next.run(request).await;
    }
    let (parts, body) = request.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, PROXY_BODY_LIMIT).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    let count = uploads.fetch_add(1, Ordering::SeqCst);
    if lossy && count.is_multiple_of(3) {
        return StatusCode::BAD_GATEWAY.into_response();
    }
    let response = next.run(Request::from_parts(parts, Body::from(bytes))).await;
    if lossy && count % 3 == 1 { StatusCode::BAD_GATEWAY.into_response() } else { response }
}

impl Hub {
    async fn start(lossy: bool) -> Self {
        let data = tempfile::tempdir().unwrap();
        let mut store = Store::open(data.path().join("postbox.db"), Config::default()).unwrap();
        let token = store.issue_token(&Principal::Agent { id: "writer".into() }, "cli", 1).unwrap();
        let uploads = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&uploads);
        let layer = from_fn(move |request, next| proxy(request, next, Arc::clone(&counter), lossy));
        let app = router(AppState::new(store)).layer(layer);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self { data, files: tempfile::tempdir().unwrap(), url, token, uploads, server }
    }

    fn write(&self, name: &str, bytes: impl AsRef<[u8]>) -> PathBuf {
        let path = self.files.path().join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, bytes).unwrap();
        path
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_postbox"));
        command
            .env_clear()
            .env("POSTBOX_TOKEN", &self.token)
            .current_dir(self.files.path())
            .args(["--server", &self.url, "publish"])
            .args(args);
        command
    }

    fn publish(&self, args: &[&str]) -> Output {
        let out = self.command(args).output().unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
        out
    }

    fn publish_json(&self, args: &[&str]) -> Value {
        serde_json::from_slice(&self.publish(&[args, &["--json"]].concat()).stdout).unwrap()
    }

    async fn get(&self, path: &str) -> (StatusCode, Vec<u8>) {
        let request = reqwest::Client::new().get(format!("{}{path}", self.url)).bearer_auth(&self.token);
        let response = request.send().await.unwrap();
        (response.status(), response.bytes().await.unwrap().to_vec())
    }

    async fn artifact(&self, id: &str) -> Value {
        serde_json::from_slice(&self.get(&format!("/api/artifacts/{id}")).await.1).unwrap()
    }
}

impl Drop for Hub {
    fn drop(&mut self) {
        self.server.abort();
    }
}

fn stderr(out: &Output) -> String {
    String::from_utf8_lossy(&out.stderr).into_owned()
}

fn paths(view: &Value) -> Vec<&str> {
    view["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect()
}

/// Bytes that no text check or compression changes.
fn noise(len: usize) -> Vec<u8> {
    let mut state = 0x9e37_79b9_7f4a_7c15u64;
    (0..len)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state as u8
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_page_goes_up_with_its_files_and_an_update_keeps_the_link() {
    let hub = Hub::start(false).await;
    hub.write("site/page.html", "<title>Tide table</title><script type=module src=app.js></script>\n<img src=gone.png>");
    hub.write("site/app.js", "import './lib/x.js'");
    hub.write("site/lib/x.js", "export default 1");
    let out = hub.publish(&["site/page.html"]);
    let link = String::from_utf8(out.stdout.clone()).unwrap().trim().to_string();
    assert_eq!(stderr(&out), "warning: page.html:2: gone.png does not exist\n");
    let id = link.strip_prefix(&format!("{}/a/", hub.url)).unwrap().to_string();
    let first = hub.artifact(&id).await;
    assert_eq!((&first["artifact"]["title"], &first["artifact"]["kind"]), (&"Tide table".into(), &"html".into()));
    let mut names = paths(&first["view"]);
    names.sort_unstable();
    assert_eq!(names, ["app.js", "index.html", "lib/x.js"]);
    let base = first["view"]["base_url"].as_str().unwrap();
    assert_eq!(hub.get(&format!("{base}lib/x.js")).await.1, b"export default 1");

    let uploads = hub.uploads.load(Ordering::SeqCst);
    hub.write("site/page.html", "<title>Tide table 2</title><script type=module src=app.js></script>");
    let second = hub.publish_json(&["site/page.html", "--update", &link]);
    assert_eq!((&second["artifact"]["id"], &second["artifact"]["current_rev"]), (&id.into(), &2.into()));
    assert_eq!(hub.uploads.load(Ordering::SeqCst), uploads, "the hub had all files");
}

/// A harness gives its shells `POSTBOX_PARENT_PEER`. The hub has the name of that session, so the
/// name of the folder must not replace it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_publish_from_the_shell_of_a_session_has_the_name_of_the_session() {
    let hub = Hub::start(false).await;
    hub.write("bracket-parts/note.md", "# Bracket");
    let publish = |env: &[(&str, &str)]| {
        let mut command = hub.command(&["note.md", "--json"]);
        command.current_dir(hub.files.path().join("bracket-parts")).envs(env.iter().copied());
        let out = command.output().unwrap();
        assert!(out.status.success(), "{}", stderr(&out));
        let made: Value = serde_json::from_slice(&out.stdout).unwrap();
        made["artifact"]["author_handle"].clone()
    };
    let session = "pi-bracket-1a2b@host";
    assert_eq!(publish(&[("POSTBOX_PEER", session), ("POSTBOX_NAME", "bracket-work")]), "bracket-work");
    assert_eq!(publish(&[("POSTBOX_PARENT_PEER", session)]), "bracket-work");
    // An address of the command itself comes first, and a given name still counts for a new session,
    // while an already-referenced session keeps its immutable handle.
    assert_eq!(publish(&[("POSTBOX_PEER", "render@host"), ("POSTBOX_PARENT_PEER", session)]), "bracket-parts");
    assert_eq!(publish(&[("POSTBOX_PARENT_PEER", "pi-fresh-2c3d@host"), ("POSTBOX_NAME", "bracket-2")]), "bracket-2");
    assert_eq!(publish(&[("POSTBOX_PARENT_PEER", session), ("POSTBOX_NAME", "bracket-3")]), "bracket-work");
}

/// Many sessions share one token. A command without a session address must not give the token the name
/// of its folder, because each older artifact of the token then shows that name too.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_command_without_a_session_does_not_name_the_token_after_its_folder() {
    let hub = Hub::start(false).await;
    hub.write("bracket-parts/note.md", "# Bracket");
    let made = hub.publish_json(&["bracket-parts/note.md"]);
    let id = made["artifact"]["id"].as_str().unwrap();
    let create = |slug: &str, env: &[(&str, &str)]| {
        let out = Command::new(env!("CARGO_BIN_EXE_postbox"))
            .env_clear()
            .env("POSTBOX_TOKEN", &hub.token)
            .envs(env.iter().copied())
            .current_dir(hub.files.path().join("bracket-parts"))
            .args(["--server", &hub.url, "thread", "create", "--slug", slug, "--title", slug])
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", stderr(&out));
    };
    create("one", &[("HERDR_TAB_NAME", "tab-7")]);
    assert_eq!(hub.artifact(id).await["artifact"]["author_handle"], "writer");
    // Once a token principal has durable references, POSTBOX_NAME must not rewrite its historical handle.
    create("two", &[("POSTBOX_NAME", "bracket-bot")]);
    assert_eq!(hub.artifact(id).await["artifact"]["author_handle"], "writer");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_folder_or_a_list_becomes_one_artifact() {
    let hub = Hub::start(false).await;
    for name in ["out/a.txt", "out/sub/b c.bin", "out/node_modules/x.js", "out/.git/HEAD"] {
        hub.write(name, name);
    }
    hub.write("out/empty.txt", "");
    let folder = hub.publish_json(&["out"]);
    assert_eq!((&folder["artifact"]["kind"], &folder["artifact"]["title"]), (&"files".into(), &"out".into()));
    assert_eq!(paths(&folder["view"]), ["a.txt", "empty.txt", "sub/b c.bin"]);
    let list = hub.publish_json(&["out/a.txt", "out/sub/b c.bin", "--title", "Two", "--entry", "a.txt", "--no-thread"]);
    assert_eq!((&list["artifact"]["title"], &list["view"]["entry"]), (&"Two".into(), &"a.txt".into()));
    assert!(list["artifact"]["thread_id"].is_null());
    let wrong = hub.command(&["out", "--entry", "zz"]).output().unwrap();
    assert!(!wrong.status.success() && stderr(&wrong).contains("no such file"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_survives_a_bad_network_and_keeps_its_bytes() {
    let hub = Hub::start(true).await;
    let bytes = noise(50 * 1024 * 1024 + 17);
    hub.write("clip.bin", &bytes);
    let out = hub.publish_json(&["clip.bin"]);
    let file = format!("{}clip.bin", out["view"]["base_url"].as_str().unwrap());
    let (status, served) = hub.get(&file).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(Sha256::digest(&served), Sha256::digest(&bytes));
    assert!(hub.uploads.load(Ordering::SeqCst) >= 6);
    assert!(hub.data.path().join("blobs").is_dir());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_poster_file_is_stored_and_a_wrong_one_is_a_warning() {
    let hub = Hub::start(false).await;
    hub.write("data.csv", "a,b\n1,2\n");
    let png = [b"\x89PNG\r\n\x1a\n".as_slice(), &[0; 32]].concat();
    hub.write("p.png", &png);
    hub.write("p.txt", "not an image");
    let made = hub.publish_json(&["data.csv", "--poster", "p.png"]);
    let view = hub.artifact(made["artifact"]["id"].as_str().unwrap()).await["view"].take();
    assert_eq!(hub.get(view["poster_url"].as_str().unwrap()).await.1, png);
    let out = hub.publish(&["data.csv", "--poster", "p.txt"]);
    assert!(stderr(&out).starts_with("warning: the poster was not saved"), "{}", stderr(&out));
    let missing = hub.command(&["data.csv", "--poster", "none.png"]).output().unwrap();
    assert!(!missing.status.success() && missing.stdout.is_empty());
}

/// The list shows a picture without a browser on the machine of the agent.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_small_picture_is_its_own_poster() {
    let hub = Hub::start(false).await;
    let png = [b"\x89PNG\r\n\x1a\n".as_slice(), &[0; 32]].concat();
    hub.write("dot.png", &png);
    let made = hub.publish_json(&["dot.png"]);
    let view = hub.artifact(made["artifact"]["id"].as_str().unwrap()).await["view"].take();
    assert_eq!(hub.get(view["poster_url"].as_str().unwrap()).await.1, png);
}

/// Runs only on a machine with ffmpeg.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_large_picture_gets_a_smaller_poster() {
    let hub = Hub::start(false).await;
    let file = hub.files.path().join("noise.png");
    let made = Command::new("ffmpeg")
        .args(["-nostdin", "-v", "error", "-f", "lavfi", "-i", "nullsrc=s=1600x900,geq=random(1)*255:128:128", "-frames:v", "1"])
        .arg(&file)
        .status();
    if !made.is_ok_and(|status| status.success()) {
        eprintln!("no ffmpeg: this test did not run");
        return;
    }
    let out = hub.command(&["noise.png"]).env("PATH", std::env::var_os("PATH").unwrap()).output().unwrap();
    let id = String::from_utf8(out.stdout).unwrap().trim().rsplit('/').next().unwrap().to_string();
    let view = hub.artifact(&id).await["view"].take();
    let poster = hub.get(view["poster_url"].as_str().unwrap()).await.1;
    assert!(poster.starts_with(b"\x89PNG") && poster.len() < std::fs::metadata(&file).unwrap().len() as usize / 2);
}

fn playwright_home() -> Option<PathBuf> {
    let home = PathBuf::from(std::env::var_os("HOME")?);
    let has = |entry: std::fs::DirEntry| entry.file_name().to_string_lossy().starts_with("chromium_headless_shell-");
    let found = std::fs::read_dir(home.join(".cache/ms-playwright")).ok()?.flatten().any(has);
    found.then_some(home)
}

fn checked(hub: &Hub, home: &Path, args: &[&str]) -> Output {
    let temp = tempfile::tempdir().unwrap();
    let out = hub.command(args).env("HOME", home).env("TMPDIR", temp.path()).output().unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    // A browser process that outlives the command writes its profile again.
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(700);
    loop {
        let left: Vec<_> = std::fs::read_dir(temp.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name())
            .collect();
        assert!(left.is_empty(), "the check of {args:?} left {left:?}");
        if std::time::Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    out
}

/// Runs only on a machine with the Playwright Chromium. The check itself is optional too.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_page_check_reports_errors_and_saves_a_poster() {
    let Some(home) = playwright_home() else {
        eprintln!("no Playwright Chromium: the browser part of this test did not run");
        return;
    };
    let hub = Hub::start(false).await;
    hub.write("ok/index.html", "<title>ok</title><body><script type=module src=m.js></script>");
    hub.write("ok/m.js", "document.body.textContent = 'module ran'; localStorage.setItem('a', '1')");
    let out = checked(&hub, &home, &["ok"]);
    let id = String::from_utf8(out.stdout.clone()).unwrap().trim().rsplit('/').next().unwrap().to_string();
    let view = hub.artifact(&id).await["view"].take();
    let poster = hub.get(view["poster_url"].as_str().unwrap()).await.1;
    assert!(poster.starts_with(&[0xff, 0xd8, 0xff]) && poster.len() > 2000, "{} bytes", poster.len());

    hub.write("bad.html", "<body><script>console.error('broken', 7); fetch('n' + 'o.json'); null.x</script>");
    let text = stderr(&checked(&hub, &home, &["bad.html"]));
    for part in ["console error: broken 7", "page error: TypeError", "404", "no.json"] {
        assert!(text.contains(part), "{part:?} is not in {text}");
    }
    assert!(!text.contains("/a/"), "a warning must not contain a link: {text}");
    assert_eq!(stderr(&checked(&hub, &home, &["bad.html", "--no-check"])), "");

    // A page that never leaves its script still gives the problems that came before it.
    hub.write("stuck.html", "<body><script>console.error('before'); for (;;) {}</script>");
    let text = stderr(&checked(&hub, &home, &["stuck.html"]));
    assert!(text.contains("console error: before") && text.contains("the page check stopped after"), "{text}");

    hub.write("m.glb", "glTF");
    let text = stderr(&checked(&hub, &home, &["m.glb"]));
    assert_eq!(text, "warning: the viewer cannot open the file: bad glTF\n");
}

#[test]
fn pb_m6_stdin_publish_rejects_oversized_input_before_uploading() {
    use std::io::Write;
    use std::process::Stdio;

    let mut child = Command::new(env!("CARGO_BIN_EXE_postbox"))
        .env_clear()
        .args(["--server", "http://127.0.0.1:1", "publish", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let mut stdin = child.stdin.take().unwrap();
    let writer = std::thread::spawn(move || {
        let chunk = vec![b'a'; 1024 * 1024];
        for _ in 0..33 {
            if stdin.write_all(&chunk).is_err() {
                break;
            }
        }
    });

    let out = child.wait_with_output().unwrap();
    let _ = writer.join();
    assert!(!out.status.success(), "oversized stdin must fail");
    let err = stderr(&out);
    assert!(
        err.contains("larger than"),
        "oversized stdin must fail with a size-limit error, got: {err}"
    );
}
