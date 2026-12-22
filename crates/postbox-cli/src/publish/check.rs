//! Best-effort check after a publish: open the page, report its errors, save a poster.
//! It never changes the result of the publish.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use postbox_artifacts::bundle::poster_mime;
use serde_json::Value;

use super::browser::{open_page, PageReport, Ready};
use super::upload::Hub;

/// Time for the page, and a hard limit for the whole check.
const PAGE_LIMIT: Duration = Duration::from_secs(15);
const CHECK_LIMIT: Duration = Duration::from_secs(20);
const POSTER_WIDTH: u32 = 1280;
const PICTURE_WIDTH: u32 = 800;
/// A picture of at most this size is its own poster.
const SMALL_PICTURE: u64 = 200_000;
const CHROMIUM_NAMES: &[&str] = &[
    "chrome-headless-shell", "chromium", "chromium-browser", "google-chrome", "google-chrome-stable",
];
/// Program inside a folder of the Playwright cache, for Linux and macOS.
const PLAYWRIGHT_PROGRAMS: &[&str] = &[
    "chrome-headless-shell-linux64/chrome-headless-shell",
    "chrome-linux/headless_shell",
    "chrome-headless-shell-mac-arm64/chrome-headless-shell",
    "chrome-headless-shell-mac-x64/chrome-headless-shell",
];

#[derive(Debug, Default)]
pub struct CheckResult {
    pub warnings: Vec<String>,
    pub poster: Option<Vec<u8>>,
}

fn find_in_path(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join(name))
        .find(|path| path.is_file())
}

fn find_chromium() -> Option<PathBuf> {
    if let Some(path) = CHROMIUM_NAMES.iter().find_map(|name| find_in_path(name)) {
        return Some(path);
    }
    let home = PathBuf::from(std::env::var_os("HOME")?);
    let mut builds: Vec<(u64, PathBuf)> = [".cache/ms-playwright", "Library/Caches/ms-playwright"]
        .iter()
        .filter_map(|cache| std::fs::read_dir(home.join(cache)).ok())
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            Some((name.strip_prefix("chromium_headless_shell-")?.parse().ok()?, entry.path()))
        })
        .collect();
    builds.sort_unstable_by(|a, b| b.cmp(a));
    builds
        .iter()
        .flat_map(|(_, dir)| PLAYWRIGHT_PROGRAMS.iter().map(move |program| dir.join(program)))
        .find(|path| path.is_file())
}

fn encode_query(value: &str) -> String {
    crate::client::url_encode(value)
}

/// Page to open for a viewer, and the sign that it is ready.
async fn page_for(hub: &Hub, viewer: &str, file_url: &str) -> Option<(String, Ready)> {
    let page = match viewer {
        "page" => return Some((hub.url(file_url), Ready::Loaded)),
        "model" => "model",
        "pdf" => "pdf",
        _ => return None,
    };
    let path = format!("/viewer/{page}.html?src={}&scheme=light&chrome=0", encode_query(file_url));
    let available = hub.page_status(&path).await.is_ok_and(|status| status.is_success());
    available.then(|| (hub.url(&path), Ready::ViewerState))
}

/// A picture for the lists: a small file as it is, a large one at a smaller size.
async fn picture(file: &Path) -> Option<Vec<u8>> {
    let small = std::fs::metadata(file).ok()?.len() <= SMALL_PICTURE;
    if small && let Some(bytes) = std::fs::read(file).ok().filter(|bytes| poster_mime(bytes).is_some()) {
        return Some(bytes);
    }
    let jpeg = file.extension().is_some_and(|e| e.eq_ignore_ascii_case("jpg") || e.eq_ignore_ascii_case("jpeg"));
    // PNG keeps a transparent background.
    frame(file, &[&[]], PICTURE_WIDTH, if jpeg { "mjpeg" } else { "png" }).await
}

/// One frame of a local file at the first of these seconds that has one.
/// A still image has no seconds, and a seek in it gives nothing.
async fn frame(file: &Path, seeks: &[&[&str]], width: u32, codec: &str) -> Option<Vec<u8>> {
    let ffmpeg = find_in_path("ffmpeg")?;
    for seek in seeks {
        let mut input = std::ffi::OsString::from("file:");
        input.push(file);
        let run = tokio::process::Command::new(&ffmpeg)
            .args(["-nostdin", "-v", "error", "-protocol_whitelist", "file"])
            .args(*seek)
            .arg("-i")
            .arg(input)
            .args(["-frames:v", "1", "-vf"])
            .arg(format!("scale='min({width},iw)':-2"))
            .args(["-q:v", "3", "-c:v", codec, "-f", "image2pipe", "pipe:1"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .output()
            .await
            .ok()?;
        if run.status.success() && !run.stdout.is_empty() {
            return Some(run.stdout);
        }
    }
    None
}

async fn run(hub: &Hub, view: &Value, file: Option<&Path>) -> CheckResult {
    let viewer = view["viewer"].as_str().unwrap_or_default();
    if let ("video" | "image", Some(file)) = (viewer, file) {
        let poster = match viewer {
            "video" => frame(file, &[&["-ss", "1"], &["-ss", "0"]], POSTER_WIDTH, "mjpeg").await,
            _ => picture(file).await,
        };
        return CheckResult { poster, warnings: Vec::new() };
    }
    let (Some(entry), Some(base)) = (view["entry"].as_str(), view["base_url"].as_str()) else {
        return CheckResult::default();
    };
    let Some(chromium) = find_chromium() else {
        return CheckResult::default();
    };
    let file_url = format!("{base}{}", postbox_artifacts::bundle::encode_path(entry));
    let Some((url, ready)) = page_for(hub, viewer, &file_url).await else {
        return CheckResult::default();
    };
    match open_page(&chromium, &url, ready, PAGE_LIMIT).await {
        Ok(PageReport { problems, screenshot }) => CheckResult {
            // A link is a secret: show only the path below it.
            warnings: problems.into_iter().map(|p| p.replace(&hub.url(base), "").replace(base, "")).collect(),
            poster: screenshot,
        },
        Err(e) => CheckResult { warnings: vec![format!("the page check did not run: {e}")], poster: None },
    }
}

/// Open the published artifact. `file` is the local copy of its entry, for a video or a picture.
pub async fn check(hub: &Hub, view: &Value, file: Option<&Path>) -> CheckResult {
    match tokio::time::timeout(CHECK_LIMIT, run(hub, view, file)).await {
        Ok(result) => result,
        Err(_) => CheckResult {
            warnings: vec![format!("the page check stopped after {} seconds", CHECK_LIMIT.as_secs())],
            poster: None,
        },
    }
}
