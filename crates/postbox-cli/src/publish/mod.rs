//! `postbox publish`: any file, folder or list of files with one command.

mod browser;
mod check;
mod draft;
mod refs;
mod source;
mod upload;

use std::path::{Path, PathBuf};

use clap::ValueEnum;
use postbox_store::artifacts::ArtifactRecord;
use reqwest::Method;
use serde_json::{json, Value};

use crate::client::{parse_duration_secs, url_encode};
use draft::{Content, Draft};
use upload::{hash_file, Hub, HubError};

/// Closed artifact kind enum accepted by `postbox publish --kind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum PublishKind {
    Markdown,
    Form,
    Diff,
    Gallery,
    Dashboard,
    Html,
    Files,
}

impl PublishKind {
    pub fn as_str(self) -> &'static str {
        match self {
            PublishKind::Markdown => "markdown",
            PublishKind::Form => "form",
            PublishKind::Diff => "diff",
            PublishKind::Gallery => "gallery",
            PublishKind::Dashboard => "dashboard",
            PublishKind::Html => "html",
            PublishKind::Files => "files",
        }
    }

    fn is_structured_json(self) -> bool {
        matches!(self, PublishKind::Form | PublishKind::Gallery | PublishKind::Dashboard)
    }
}

pub enum PublishOutput {
    Text,
    Json,
    Summary,
}

pub struct PublishArgs {
    pub paths: Vec<PathBuf>,
    pub file: Option<PathBuf>,
    pub kind: Option<PublishKind>,
    pub title: Option<String>,
    pub entry: Option<String>,
    pub thread: Option<String>,
    pub update: Option<String>,
    pub poster: Option<PathBuf>,
    pub check: bool,
    pub create_thread: bool,
    pub private: bool,
    pub expires: String,
    pub output: PublishOutput,
}

type Failure = Box<dyn std::error::Error>;

// Keep the same fields as MCP postbox_publish(summary: true). Select metadata
// explicitly: revisions and warning snippets can contain the original input.
fn publish_summary(server: &str, mut out: Value) -> Result<Value, &'static str> {
    const INVALID: &str =
        "invalid publish metadata from the server; check the inbox before publishing again";
    let metadata = out.get_mut("artifact").ok_or(INVALID)?.take();
    let artifact: ArtifactRecord = serde_json::from_value(metadata).map_err(|_| INVALID)?;
    if artifact.id.is_empty() || artifact.current_rev == 0 {
        return Err(INVALID);
    }
    let event_seq = out["event_seq"].as_u64().ok_or(INVALID)?;
    let warning_count = out["warnings"].as_array().ok_or(INVALID)?.len();
    Ok(json!({
        "artifact": {
            "id": artifact.id,
            "kind": artifact.kind,
            "title": artifact.title,
            "private": artifact.private,
            "current_rev": artifact.current_rev,
            "server_rev": artifact.server_rev,
            "thread_id": artifact.thread_id,
        },
        "event_seq": event_seq,
        "warning_count": warning_count,
        "web_ui_url": artifact_url(server, &artifact.id),
    }))
}

fn artifact_url(server: &str, id: &str) -> String {
    format!("{}/a/{}", server.trim_end_matches('/'), url_encode(id))
}

/// Accept an artifact ID or its link.
fn artifact_id(raw: &str) -> Result<String, String> {
    let id = raw.trim().trim_end_matches('/').rsplit('/').next().unwrap_or_default();
    if !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Ok(id.to_string());
    }
    Err(format!("{raw:?} is not an artifact ID or its link"))
}

fn non_empty(value: Option<&String>) -> Option<&str> {
    value.map(|v| v.trim()).filter(|v| !v.is_empty())
}

/// Request without its file list. This also finds a wrong option before the upload.
fn request_body(args: &PublishArgs, draft: &Draft) -> Result<Value, Failure> {
    let mut body = json!({
        "title": non_empty(args.title.as_ref()).unwrap_or(&draft.title),
        "kind": draft.kind.as_str(),
        "private": args.private,
        "expires_secs": parse_duration_secs(&args.expires)?,
    });
    if let Some(update) = &args.update {
        body["artifact_id"] = json!(artifact_id(update)?);
    } else if let Some(thread) = non_empty(args.thread.as_ref()) {
        body["thread_id"] = json!(thread);
    } else if args.create_thread {
        body["create_thread"] = json!(true);
        body["initial_phase"] = json!("inbox");
    }
    match &draft.content {
        Content::Files => {}
        Content::Text(text) => body["body"] = json!(text),
        Content::Payload(payload) => body["payload"] = payload.clone(),
    }
    match args.entry.as_ref().or(draft.entry.as_ref()) {
        Some(entry) if !draft.files.contains_key(entry) => {
            return Err(format!("--entry {entry}: the artifact has no such file").into());
        }
        Some(entry) => body["entry"] = json!(entry),
        None => {}
    }
    Ok(body)
}

async fn upload_files(hub: &Hub, draft: &Draft) -> Result<Value, HubError> {
    let files = draft.files.clone();
    let hashed = tokio::task::spawn_blocking(move || {
        files.into_iter().map(|(name, path)| Ok((name, hash_file(&path)?))).collect::<Result<Vec<_>, HubError>>()
    });
    let hashed = hashed.await.map_err(|e| HubError::Other(format!("cannot read the files: {e}")))??;
    let (names, blobs): (Vec<_>, Vec<_>) = hashed.into_iter().unzip();
    hub.upload_all(&blobs).await?;
    Ok(names.iter().zip(&blobs).map(|(path, blob)| json!({ "path": path, "sha256": blob.sha256 })).collect())
}

/// Warnings of the secret scanner. Their snippets stay out: they can hold the finding.
fn scan_warnings(out: &Value) -> Vec<String> {
    const SHOWN: usize = 8;
    let found: Vec<&Value> = out["warnings"].as_array().into_iter().flatten().collect();
    let mut lines: Vec<String> = found
        .iter()
        .take(SHOWN)
        .map(|w| {
            let place = w["file"].as_str().map(|file| format!("{file}:{}: ", w["line"])).unwrap_or_default();
            format!("{place}{} in the published text", w["rule"].as_str().unwrap_or("a finding"))
        })
        .collect();
    if found.len() > SHOWN {
        lines.push(format!("{} more findings of the scanner; use --json to see all", found.len() - SHOWN));
    }
    lines
}

/// Page check and poster. Problems become warnings: the artifact is already published.
async fn finish(hub: &Hub, args: &PublishArgs, draft: &Draft, out: &Value) -> Vec<String> {
    let (Some(id), Some(rev)) = (out["artifact"]["id"].as_str(), out["artifact"]["current_rev"].as_u64()) else {
        return Vec::new();
    };
    let mut result = check::CheckResult::default();
    if args.check && out["view"].is_object() {
        let entry = out["view"]["entry"].as_str().and_then(|entry| draft.files.get(entry));
        result = check::check(hub, &out["view"], entry.map(PathBuf::as_path)).await;
    }
    if let Some(path) = &args.poster {
        match std::fs::read(path) {
            Ok(image) => result.poster = Some(image),
            Err(e) => result.warnings.push(format!("cannot read the poster {}: {e}", path.display())),
        }
    }
    save_poster(hub, id, rev, result).await
}

/// Store the poster of a check. Returns the warnings of the check.
async fn save_poster(hub: &Hub, id: &str, rev: u64, result: check::CheckResult) -> Vec<String> {
    let mut warnings = result.warnings;
    if let Some(image) = result.poster {
        let path = format!("/api/artifacts/{}/poster?rev={rev}", url_encode(id));
        if let Err(e) = hub.put_bytes(&path, image).await {
            warnings.push(format!("the poster was not saved: {e}"));
        }
    }
    warnings
}

/// `postbox check`: open a published artifact, print its problems and save its poster.
/// `file` is the local copy of a video or a picture, which gives the poster.
pub async fn run_check(server: &str, bearer: Option<&str>, id: &str, file: Option<&Path>) -> Result<(), Failure> {
    let id = artifact_id(id)?;
    let hub = Hub::new(server, bearer).map_err(|e| e.to_string())?;
    let path = format!("/api/artifacts/{}", url_encode(&id));
    let found = hub.json(Method::GET, &path, None).await.map_err(|e| e.to_string())?;
    let rev = found["revision"]["rev"].as_u64().ok_or("the hub gave no revision of this artifact")?;
    if found["view"].is_object() {
        let result = check::check(&hub, &found["view"], file).await;
        for warning in save_poster(&hub, &id, rev, result).await {
            println!("{warning}");
        }
    }
    Ok(())
}

pub async fn run_publish(server: &str, bearer: Option<&str>, mut args: PublishArgs) -> Result<(), Failure> {
    if let Some(file) = args.file.take() {
        if !args.paths.is_empty() {
            return Err("specify either positional <path> or --file, not both".into());
        }
        args.paths = vec![file];
    }
    if let Some(poster) = &args.poster {
        // Find a wrong path before the publish.
        std::fs::metadata(poster).map_err(|e| format!("cannot read the poster {}: {e}", poster.display()))?;
    }
    let draft = draft::draft(&args.paths, args.kind)?;
    let mut body = request_body(&args, &draft)?;
    let hub = Hub::new(server, bearer).map_err(|e| e.to_string())?;
    if !draft.files.is_empty() {
        body["files"] = upload_files(&hub, &draft).await.map_err(|e| e.to_string())?;
    }
    let out = hub.json(Method::POST, "/api/artifacts", Some(body)).await.map_err(|e| e.to_string())?;
    // Print the result before the check: a slow check must not hide a finished publish.
    match args.output {
        PublishOutput::Text => {
            let id = out["artifact"]["id"].as_str().ok_or("the hub gave no artifact ID; check the inbox")?;
            println!("{}", artifact_url(server, id));
        }
        PublishOutput::Json => println!("{}", serde_json::to_string_pretty(&out)?),
        PublishOutput::Summary => println!("{}", publish_summary(server, out.clone())?),
    }
    let mut warnings = draft.warnings.clone();
    warnings.extend(scan_warnings(&out));
    warnings.extend(finish(&hub, &args, &draft, &out).await);
    for warning in warnings {
        eprintln!("warning: {warning}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publish_summary_rejects_malformed_receipts_without_printing_content() {
        for bad in [json!(null), json!(["body text"]), json!({"artifact": "body text"})] {
            let error = publish_summary("http://localhost", bad).unwrap_err();
            assert!(error.contains("check the inbox"));
            assert!(!error.contains("body text"));
        }
    }

    #[test]
    fn update_accepts_an_id_or_a_link() {
        for good in ["01a-b", "https://hub.example/a/01a-b", "https://hub.example/a/01a-b/"] {
            assert_eq!(artifact_id(good).unwrap(), "01a-b");
        }
        for bad in ["", "https://hub.example/?artifact=1", "a b"] {
            assert!(artifact_id(bad).is_err(), "{bad}");
        }
    }
}
