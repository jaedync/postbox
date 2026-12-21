//! Best-effort check after a publish: open the page, report its errors, save a poster.
//! It never changes the result of the publish.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::Value;

use super::browser::{open_page, PageReport, Ready};
use super::upload::Hub;

/// Hard limit of the whole check.
const CHECK_LIMIT: Duration = Duration::from_secs(15);
const POSTER_WIDTH: u32 = 1280;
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

/// Frame of a video near its start, as JPEG.
async fn video_frame(video: &Path) -> Option<Vec<u8>> {
    let ffmpeg = find_in_path("ffmpeg")?;
    for second in ["1", "0"] {
        let mut input = std::ffi::OsString::from("file:");
        input.push(video);
        let run = tokio::process::Command::new(&ffmpeg)
            .args(["-nostdin", "-v", "error", "-protocol_whitelist", "file", "-ss", second, "-i"])
            .arg(input)
            .args(["-frames:v", "1", "-vf"])
            .arg(format!("scale='min({POSTER_WIDTH},iw)':-2"))
            .args(["-q:v", "3", "-f", "mjpeg", "pipe:1"])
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

async fn run(hub: &Hub, view: &Value, video: Option<&Path>) -> CheckResult {
    let viewer = view["viewer"].as_str().unwrap_or_default();
    if viewer == "video" {
        let poster = match video {
            Some(path) => video_frame(path).await,
            None => None,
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
    match open_page(&chromium, &url, ready).await {
        Ok(PageReport { problems, screenshot }) => CheckResult {
            // A link is a secret: show only the path below it.
            warnings: problems.into_iter().map(|p| p.replace(&hub.url(base), "")).collect(),
            poster: screenshot,
        },
        Err(e) => CheckResult { warnings: vec![format!("the page check did not run: {e}")], poster: None },
    }
}

/// Open the published artifact. `video` is the local file of a video artifact.
pub async fn check(hub: &Hub, view: &Value, video: Option<&Path>) -> CheckResult {
    match tokio::time::timeout(CHECK_LIMIT, run(hub, view, video)).await {
        Ok(result) => result,
        Err(_) => CheckResult {
            warnings: vec![format!("the page check stopped after {} seconds", CHECK_LIMIT.as_secs())],
            poster: None,
        },
    }
}
