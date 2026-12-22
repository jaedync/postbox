//! Small client for the Chromium DevTools protocol over a pipe (file descriptors 3 and 4).
//! A pipe needs no open port on the machine.

use std::io;
use std::os::fd::OwnedFd;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use base64::Engine;
use command_fds::{CommandFdExt, FdMapping};
use rustix::process::{kill_process_group, test_kill_process_group, Pid, Signal};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

const VIEWPORT: (u32, u32) = (1280, 800);
/// Time for late scripts and images after the load event.
const SETTLE: Duration = Duration::from_millis(1200);
const POLL: Duration = Duration::from_millis(150);
/// Time for the page itself. The rest of the limit is for the start and the screenshot.
const READY_LIMIT: Duration = Duration::from_secs(10);
/// Time for the browser to close itself.
const CLOSE_LIMIT: Duration = Duration::from_secs(2);
/// Time for its last helper process to end. In a container whose first process collects no ended
/// processes, the group never empties, so keep this short.
const GROUP_LIMIT: Duration = Duration::from_millis(500);
const MAX_PROBLEMS: usize = 8;
const MAX_PROBLEM_CHARS: usize = 300;

/// Sign that a page is ready for its screenshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ready {
    /// The load event, then a short pause.
    Loaded,
    /// `data-state` of a hub viewer: "ready", "password" or "error".
    ViewerState,
}

#[derive(Debug, Default)]
pub struct PageReport {
    pub problems: Vec<String>,
    pub screenshot: Option<Vec<u8>>,
}

struct Pipe {
    reader: BufReader<tokio::net::unix::OwnedReadHalf>,
    writer: tokio::net::unix::OwnedWriteHalf,
    session: Option<String>,
    next_id: u64,
    problems: Vec<String>,
    keeps_problems: bool,
    loaded: bool,
}

fn short(text: &str) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    line.chars().take(MAX_PROBLEM_CHARS).collect()
}

/// Problem that one protocol event reports.
fn problem(event: &Value) -> Option<String> {
    let params = &event["params"];
    match event["method"].as_str()? {
        "Runtime.exceptionThrown" => {
            let details = &params["exceptionDetails"];
            let text = details["exception"]["description"].as_str().or(details["text"].as_str())?;
            Some(format!("page error: {}", short(text.lines().next().unwrap_or(text))))
        }
        "Runtime.consoleAPICalled" if params["type"] == "error" => {
            let words: Vec<String> = params["args"]
                .as_array()?
                .iter()
                .map(|arg| match (&arg["value"], arg["description"].as_str()) {
                    (Value::String(text), _) => text.clone(),
                    (Value::Null, Some(text)) => text.lines().next().unwrap_or(text).to_string(),
                    (value, _) => value.to_string(),
                })
                .collect();
            Some(format!("console error: {}", short(&words.join(" "))))
        }
        // Failed and blocked requests arrive here, with their URL.
        "Log.entryAdded" if params["entry"]["level"] == "error" => {
            let entry = &params["entry"];
            let url = entry["url"].as_str().unwrap_or_default();
            // Every browser asks for this file; its absence is not a fault of the page.
            if url.ends_with("/favicon.ico") {
                return None;
            }
            let text = entry["text"].as_str()?;
            let place = if url.is_empty() || text.contains(url) { String::new() } else { format!(" ({url})") };
            Some(format!("{}{place}", short(text)))
        }
        _ => None,
    }
}

impl Pipe {
    fn handle_event(&mut self, event: &Value) {
        self.loaded |= event["method"] == "Page.loadEventFired";
        if self.keeps_problems
            && let Some(problem) = problem(event)
            && self.problems.len() < MAX_PROBLEMS
            && !self.problems.contains(&problem)
        {
            self.problems.push(problem);
        }
    }

    async fn read(&mut self) -> io::Result<Value> {
        let mut message = Vec::new();
        self.reader.read_until(0, &mut message).await?;
        if message.pop() != Some(0) {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "the browser stopped"));
        }
        Ok(serde_json::from_slice(&message)?)
    }

    async fn call(&mut self, method: &str, params: Value) -> io::Result<Value> {
        self.next_id += 1;
        let id = self.next_id;
        let mut request = json!({ "id": id, "method": method, "params": params });
        if let Some(session) = &self.session {
            request["sessionId"] = json!(session);
        }
        let mut bytes = serde_json::to_vec(&request)?;
        bytes.push(0);
        self.writer.write_all(&bytes).await?;
        loop {
            let mut message = self.read().await?;
            if message["id"] != id {
                self.handle_event(&message);
                continue;
            }
            if let Some(error) = message.get("error") {
                return Err(io::Error::other(format!("{method}: {}", error["message"])));
            }
            return Ok(message["result"].take());
        }
    }

    /// Handle events for a time.
    async fn wait(&mut self, time: Duration) -> io::Result<()> {
        let end = tokio::time::Instant::now() + time;
        // A cancelled read can lose a part of a message, so poll with a call in place of a timeout.
        while tokio::time::Instant::now() < end {
            tokio::time::sleep(POLL.min(time)).await;
            self.call("Runtime.evaluate", json!({ "expression": "0" })).await?;
        }
        Ok(())
    }

    async fn viewer_state(&mut self) -> io::Result<(String, String)> {
        let expression = "[document.documentElement.dataset.state || '', \
             document.querySelector('#note [data-message]')?.textContent || ''].join('\\n')";
        let result = self
            .call("Runtime.evaluate", json!({ "expression": expression, "returnByValue": true }))
            .await?;
        let text = result["result"]["value"].as_str().unwrap_or_default();
        let (state, message) = text.split_once('\n').unwrap_or((text, ""));
        Ok((state.to_string(), message.trim().to_string()))
    }

    /// Returns false when the page shows nothing useful for a poster.
    async fn wait_ready(&mut self, ready: Ready) -> io::Result<bool> {
        let end = tokio::time::Instant::now() + READY_LIMIT;
        while tokio::time::Instant::now() < end {
            self.wait(POLL).await?;
            match ready {
                Ready::Loaded if self.loaded => {
                    self.wait(SETTLE).await?;
                    return Ok(true);
                }
                Ready::Loaded => {}
                Ready::ViewerState => match self.viewer_state().await? {
                    (state, _) if state == "ready" => return Ok(true),
                    (state, _) if state == "password" => return Ok(false),
                    (state, message) if state == "error" => {
                        self.problems.push(format!("the viewer cannot open the file: {}", short(&message)));
                        return Ok(false);
                    }
                    _ => {}
                },
            }
        }
        self.problems.push(format!("the page was not ready after {} seconds", READY_LIMIT.as_secs()));
        Ok(ready == Ready::Loaded)
    }

    async fn inspect(&mut self, url: &str, ready: Ready) -> io::Result<Option<Vec<u8>>> {
        let target = self.call("Target.createTarget", json!({ "url": "about:blank" })).await?;
        let attached = self
            .call("Target.attachToTarget", json!({ "targetId": target["targetId"], "flatten": true }))
            .await?;
        self.session = attached["sessionId"].as_str().map(str::to_string);
        for domain in ["Page", "Runtime", "Log"] {
            self.call(&format!("{domain}.enable"), json!({})).await?;
        }
        let (width, height) = VIEWPORT;
        let metrics = json!({ "width": width, "height": height, "deviceScaleFactor": 1, "mobile": false });
        self.call("Emulation.setDeviceMetricsOverride", metrics).await?;
        self.loaded = false;
        let opened = self.call("Page.navigate", json!({ "url": url })).await?;
        if let Some(error) = opened["errorText"].as_str() {
            self.problems.push(format!("the page did not open: {error}"));
            return Ok(None);
        }
        if !self.wait_ready(ready).await? {
            return Ok(None);
        }
        let options = json!({ "format": "jpeg", "quality": 85 });
        let image = self.call("Page.captureScreenshot", options).await?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(image["data"].as_str().unwrap_or_default())
            .map_err(io::Error::other)?;
        Ok(Some(bytes).filter(|b| !b.is_empty()))
    }
}

/// True when the last process of the group ended in time.
async fn group_ended(group: Pid) -> bool {
    let end = tokio::time::Instant::now() + GROUP_LIMIT;
    while test_kill_process_group(group).is_ok() {
        if tokio::time::Instant::now() > end {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    true
}

/// End the browser and all its processes. One that lives on would write the deleted profile again.
async fn close(child: &mut tokio::process::Child, pipe: &mut Pipe) -> io::Result<()> {
    let Some(group) = child.id().and_then(|id| Pid::from_raw(id.cast_signed())) else {
        return Ok(());
    };
    pipe.session = None;
    let by_itself = async {
        // The answer can be missing, because the browser is on its way out.
        let _ = pipe.call("Browser.close", json!({})).await;
        child.wait().await
    };
    if tokio::time::timeout(CLOSE_LIMIT, by_itself).await.is_ok() && group_ended(group).await {
        return Ok(());
    }
    // An error here means that the group ended just now.
    let _ = kill_process_group(group, Signal::KILL);
    child.wait().await?;
    group_ended(group).await;
    Ok(())
}

/// Open one page in a new browser with an empty profile. A page that does not answer in time
/// still gives the problems that came before.
pub async fn open_page(chromium: &Path, url: &str, ready: Ready, limit: Duration) -> io::Result<PageReport> {
    let profile = tempfile::Builder::new().prefix("postbox-check-").tempdir()?;
    let (ours, theirs) = std::os::unix::net::UnixStream::pair()?;
    ours.set_nonblocking(true)?;
    let theirs_write: OwnedFd = theirs.try_clone()?.into();
    let mut command = tokio::process::Command::new(chromium);
    command
        .args([
            "--headless", "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check",
            "--disable-extensions", "--disable-background-networking", "--disable-sync", "--mute-audio",
            "--hide-scrollbars", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
        ])
        .arg(format!("--user-data-dir={}", profile.path().display()))
        .arg("about:blank")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .kill_on_drop(true);
    command
        .fd_mappings(vec![
            FdMapping { parent_fd: theirs.into(), child_fd: 3 },
            FdMapping { parent_fd: theirs_write, child_fd: 4 },
        ])
        .map_err(|_| io::Error::other("cannot map the browser pipe"))?;
    let mut child = command.spawn()?;
    // The command keeps our copies of the browser side. Drop them, so that an early exit ends the pipe.
    drop(command);
    let (reader, writer) = UnixStream::from_std(ours)?.into_split();
    let mut pipe = Pipe {
        reader: BufReader::new(reader),
        writer,
        session: None,
        next_id: 0,
        problems: Vec::new(),
        // A viewer is a page of the hub. It tells in its state if a file is bad.
        keeps_problems: ready == Ready::Loaded,
        loaded: false,
    };
    let screenshot = match tokio::time::timeout(limit, pipe.inspect(url, ready)).await {
        Ok(result) => result,
        Err(_) => {
            pipe.problems.push(format!("the page check stopped after {} seconds", limit.as_secs()));
            Ok(None)
        }
    };
    close(&mut child, &mut pipe).await?;
    Ok(PageReport { screenshot: screenshot?, problems: pipe.problems })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_become_short_problems() {
        let error = json!({ "method": "Runtime.exceptionThrown", "params": { "exceptionDetails": {
            "text": "Uncaught", "exception": { "description": "TypeError: x is null\n    at a.js:1" } } } });
        assert_eq!(problem(&error).as_deref(), Some("page error: TypeError: x is null"));
        let console = json!({ "method": "Runtime.consoleAPICalled", "params": { "type": "error",
            "args": [{ "value": "bad" }, { "value": 3 }, { "description": "Error: z\n at" }] } });
        assert_eq!(problem(&console).as_deref(), Some("console error: bad 3 Error: z"));
        let blocked = json!({ "method": "Log.entryAdded", "params": { "entry": {
            "level": "error", "text": "Failed to load resource: 404", "url": "https://h/a/x/gone.png" } } });
        assert_eq!(problem(&blocked).as_deref(), Some("Failed to load resource: 404 (https://h/a/x/gone.png)"));
        for ignored in [
            json!({ "method": "Runtime.consoleAPICalled", "params": { "type": "log", "args": [] } }),
            json!({ "method": "Log.entryAdded", "params": { "entry": { "level": "error", "text": "404", "url": "https://h/favicon.ico" } } }),
            json!({ "id": 3 }),
        ] {
            assert_eq!(problem(&ignored), None);
        }
    }
}
