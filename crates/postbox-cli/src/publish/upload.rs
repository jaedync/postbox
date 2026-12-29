//! HTTP for a publish: JSON calls and resumable uploads in parts.

use std::collections::BTreeMap;
use std::io::{IsTerminal, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::{StreamExt, TryStreamExt};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::client::resolve_cli_identity;
use super::source::open_regular_nofollow;

/// Part size. A proxy in front of a hub can limit the size of one request body.
pub const PART_BYTES: u64 = 16 * 1024 * 1024;
const PARALLEL_FILES: usize = 4;
const HASH_BUFFER_BYTES: usize = 256 * 1024;
const PART_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// The hub scans all text files before it answers.
const PUBLISH_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// Tries without progress before the upload stops.
const MAX_STALLED_TRIES: u32 = 8;

#[derive(Debug, thiserror::Error)]
pub enum HubError {
    /// The hub is older than the file store, or it has no data folder.
    #[error("this hub cannot store files; update it, or publish one Markdown or HTML file")]
    NoFileStore,
    #[error("{method} {path} returned HTTP {}: {body}", .status.as_u16())]
    Status { method: Method, path: String, status: StatusCode, body: String },
    #[error("{method} {path} failed: {source}")]
    Transport { method: Method, path: String, source: reqwest::Error },
    #[error("cannot read {}: {source}", .path.display())]
    File { path: PathBuf, source: std::io::Error },
    #[error("{0} changed during the upload; publish again")]
    Changed(String),
    #[error("{0}")]
    Other(String),
}

impl HubError {
    fn is_transient(&self) -> bool {
        match self {
            Self::Transport { .. } => true,
            Self::Status { status, .. } => status.is_server_error() && *status != StatusCode::INSUFFICIENT_STORAGE,
            _ => false,
        }
    }
}

/// One file, hashed and ready to send.
#[derive(Debug, Clone)]
pub struct LocalBlob {
    pub path: PathBuf,
    pub sha256: String,
    pub size: u64,
    #[cfg(unix)]
    dev_ino: Option<(u64, u64)>,
}

/// The address and the name of the session that publishes.
///
/// A harness such as Pi gives its shells `POSTBOX_PARENT_PEER`, the address of the session. The hub
/// has the name of that session, and the name of the folder would replace it. The other commands do
/// not read this address, because it changes which threads they own and which events they get.
fn publisher() -> (Option<String>, Option<String>) {
    let (peer, name) = resolve_cli_identity(None, None);
    let session = || std::env::var("POSTBOX_PARENT_PEER").ok().map(|key| key.trim().to_string());
    (peer.or_else(session).filter(|key| !key.is_empty()), name)
}

pub struct Hub {
    http: reqwest::Client,
    base: String,
    token: Option<String>,
    headers: Vec<(&'static str, String)>,
}

impl Hub {
    pub fn new(server: &str, token: Option<&str>) -> Result<Self, HubError> {
        let http = reqwest::Client::builder()
            .min_tls_version(reqwest::tls::Version::TLS_1_2)
            .connect_timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .map_err(|e| HubError::Other(format!("cannot start the HTTP client: {e}")))?;
        let (peer, name) = publisher();
        let headers = [("X-Postbox-Peer", peer), ("X-Postbox-Name", name)];
        Ok(Self {
            http,
            base: server.trim_end_matches('/').to_string(),
            token: token.map(str::to_string),
            headers: headers.into_iter().filter_map(|(k, v)| Some((k, v?))).collect(),
        })
    }

    pub fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<reqwest::Body>,
        content_type: &str,
        timeout: Duration,
    ) -> Result<Value, HubError> {
        let fail = |source: reqwest::Error| HubError::Transport {
            method: method.clone(),
            path: path.to_string(),
            source: source.without_url(),
        };
        let mut request = self.http.request(method.clone(), self.url(path)).timeout(timeout);
        if let Some(token) = &self.token {
            request = request.bearer_auth(token);
        }
        for (name, value) in &self.headers {
            request = request.header(*name, value);
        }
        if let Some(body) = body {
            request = request.header("content-type", content_type).body(body);
        }
        let response = request.send().await.map_err(fail)?;
        let status = response.status();
        let text = response.text().await.map_err(fail)?;
        if !status.is_success() {
            return Err(HubError::Status { method, path: path.to_string(), status, body: text });
        }
        serde_json::from_str(&text).map_err(|e| HubError::Other(format!("invalid JSON from {path}: {e}")))
    }

    pub async fn json(&self, method: Method, path: &str, body: Option<Value>) -> Result<Value, HubError> {
        let body = body.map(|b| reqwest::Body::from(b.to_string()));
        self.send(method, path, body, "application/json", PUBLISH_TIMEOUT).await
    }

    /// PUT a small body, for example a poster.
    pub async fn put_bytes(&self, path: &str, bytes: Vec<u8>) -> Result<Value, HubError> {
        self.send(Method::PUT, path, Some(bytes.into()), "application/octet-stream", PART_TIMEOUT).await
    }

    /// Status of a page below the hub, without a token.
    pub async fn page_status(&self, path: &str) -> Result<StatusCode, reqwest::Error> {
        let request = self.http.get(self.url(path)).timeout(Duration::from_secs(5));
        Ok(request.send().await?.status())
    }

    /// Upload every file that the hub does not have.
    pub async fn upload_all(&self, blobs: &[LocalBlob]) -> Result<(), HubError> {
        let unique: BTreeMap<&str, &LocalBlob> = blobs.iter().map(|b| (b.sha256.as_str(), b)).collect();
        let hashes: Vec<&str> = unique.keys().copied().collect();
        let answer = match self.json(Method::POST, "/api/blobs/check", Some(json!({ "sha256": hashes }))).await {
            Err(HubError::Status { status, .. })
                if matches!(status.as_u16(), 404 | 405 | 503) =>
            {
                return Err(HubError::NoFileStore);
            }
            other => other?,
        };
        let missing: Vec<&LocalBlob> = answer["missing"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|sha| unique.get(sha.as_str()?).copied())
            .collect();
        let progress = Arc::new(Progress::new(missing.iter().map(|b| b.size).sum()));
        futures::stream::iter(missing)
            .map(|blob| self.upload(blob, &progress))
            .buffer_unordered(PARALLEL_FILES)
            .try_collect::<()>()
            .await?;
        progress.finish();
        Ok(())
    }

    /// Send one file in parts. After an error, ask the hub for its offset and continue there.
    async fn upload(&self, blob: &LocalBlob, progress: &Progress) -> Result<(), HubError> {
        let mut offset = 0u64;
        let mut stalled = 0u32;
        loop {
            let part = read_part(blob, offset).await?;
            let end = offset + part.len() as u64;
            if part.is_empty() && offset < blob.size {
                return Err(HubError::Changed(blob.path.display().to_string()));
            }
            let path = format!("/api/blobs/{}?offset={offset}&size={}", blob.sha256, blob.size);
            let sent = self.send(Method::PUT, &path, Some(part.into()), "application/octet-stream", PART_TIMEOUT).await;
            let next = match sent {
                Ok(answer) if answer["complete"] == true => {
                    progress.move_to(offset, blob.size);
                    return Ok(());
                }
                Ok(answer) => answer["offset"].as_u64().unwrap_or(end),
                Err(HubError::Status { status: StatusCode::CONFLICT, body, .. }) => {
                    let answer: Value = serde_json::from_str(&body).unwrap_or_default();
                    answer["offset"].as_u64().unwrap_or(offset)
                }
                Err(HubError::Status { status: StatusCode::UNPROCESSABLE_ENTITY, .. }) => {
                    return Err(HubError::Changed(blob.path.display().to_string()));
                }
                // The answer can be lost after the hub stored the part.
                Err(e) if e.is_transient() && stalled < MAX_STALLED_TRIES => {
                    self.blob_offset(blob).await.unwrap_or(offset)
                }
                Err(e) => return Err(e),
            };
            if next > offset {
                stalled = 0;
            } else if stalled >= MAX_STALLED_TRIES {
                return Err(HubError::Other(format!("the upload of {} makes no progress", blob.path.display())));
            } else {
                // The network is down, or another client sends the same file.
                tokio::time::sleep(retry_delay(stalled)).await;
                stalled += 1;
            }
            progress.move_to(offset, next);
            offset = next.min(blob.size);
        }
    }

    async fn blob_offset(&self, blob: &LocalBlob) -> Option<u64> {
        let path = format!("/api/blobs/{}", blob.sha256);
        let answer = self.send(Method::GET, &path, None, "", Duration::from_secs(15)).await.ok()?;
        // A complete blob needs one more PUT, which the hub answers at once.
        if answer["complete"] == true { None } else { answer["offset"].as_u64() }
    }
}

fn retry_delay(tries: u32) -> Duration {
    Duration::from_millis(250 << tries.min(5))
}

enum ReadPartError {
    Io(std::io::Error),
    Changed,
}

async fn read_part(blob: &LocalBlob, offset: u64) -> Result<Vec<u8>, HubError> {
    let path = blob.path.clone();
    let want = PART_BYTES.min(blob.size.saturating_sub(offset));
    #[cfg(unix)]
    let expected_dev_ino = blob.dev_ino;
    let read = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, ReadPartError> {
        let mut file = open_regular_nofollow(&path).map_err(ReadPartError::Io)?;
        #[cfg(unix)]
        if let Some(expected) = expected_dev_ino {
            use std::os::unix::fs::MetadataExt;
            let meta = file.metadata().map_err(ReadPartError::Io)?;
            if (meta.dev(), meta.ino()) != expected {
                return Err(ReadPartError::Changed);
            }
        }
        file.seek(SeekFrom::Start(offset)).map_err(ReadPartError::Io)?;
        let mut part = Vec::with_capacity(want as usize);
        file.take(want).read_to_end(&mut part).map_err(ReadPartError::Io)?;
        Ok(part)
    });
    match read.await {
        Ok(Ok(part)) => Ok(part),
        Ok(Err(ReadPartError::Changed)) => Err(HubError::Changed(blob.path.display().to_string())),
        Ok(Err(ReadPartError::Io(source))) => Err(HubError::File { path: blob.path.clone(), source }),
        Err(e) => Err(HubError::Other(format!("cannot read a file part: {e}"))),
    }
}

/// Hash a file without loading it into memory, refusing symlinks and pinning the file identity.
pub fn hash_file(path: &Path) -> Result<LocalBlob, HubError> {
    let fail = |source| HubError::File { path: path.to_path_buf(), source };
    let mut file = open_regular_nofollow(path).map_err(fail)?;
    #[cfg(unix)]
    let dev_ino = {
        use std::os::unix::fs::MetadataExt;
        let meta = file.metadata().map_err(fail)?;
        Some((meta.dev(), meta.ino()))
    };
    let mut sha = Sha256::new();
    let mut buffer = vec![0u8; HASH_BUFFER_BYTES];
    let mut size = 0u64;
    loop {
        let read = file.read(&mut buffer).map_err(fail)?;
        if read == 0 {
            break;
        }
        sha.update(&buffer[..read]);
        size += read as u64;
    }
    Ok(LocalBlob {
        path: path.to_path_buf(),
        sha256: format!("{:x}", sha.finalize()),
        size,
        #[cfg(unix)]
        dev_ino,
    })
}

/// Progress on stderr, only on a terminal and only for an upload that a person can notice.
struct Progress {
    total: u64,
    done: AtomicU64,
    shown_ms: AtomicU64,
    start: Instant,
    visible: bool,
}

impl Progress {
    fn new(total: u64) -> Self {
        Self {
            total,
            done: AtomicU64::new(0),
            shown_ms: AtomicU64::new(0),
            start: Instant::now(),
            visible: total > PART_BYTES && std::io::stderr().is_terminal(),
        }
    }

    fn move_to(&self, from: u64, to: u64) {
        let change = to.wrapping_sub(from);
        let done = self.done.fetch_add(change, Ordering::Relaxed).wrapping_add(change);
        let now = self.start.elapsed().as_millis() as u64;
        if self.visible && now.saturating_sub(self.shown_ms.load(Ordering::Relaxed)) >= 200 {
            self.shown_ms.store(now, Ordering::Relaxed);
            let mb = |bytes: u64| bytes / 1_000_000;
            let percent = done.saturating_mul(100) / self.total.max(1);
            eprint!("\rUploading {percent}% ({} of {} MB)", mb(done), mb(self.total));
            let _ = std::io::stderr().flush();
        }
    }

    fn finish(&self) {
        if self.visible {
            eprint!("\r\x1b[K");
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::publish::source::FileSet;

    #[tokio::test]
    async fn hash_file_and_read_part_refuse_symlink_and_inode_swap_toctou() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("site");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let target_file = root.join("data.bin");
        let secret_file = outside.join("secret.txt");
        std::fs::write(&target_file, b"public-payload-01").unwrap();
        std::fs::write(&secret_file, b"TOP_SECRET_OUTSIDE").unwrap();

        // 1. Walk folder, then swap the file with a symlink before hashing.
        let mut set = FileSet::default();
        set.add_folder(&root, "").unwrap();
        let walked_path = set.files.get("data.bin").unwrap().clone();
        std::fs::remove_file(&walked_path).unwrap();
        std::os::unix::fs::symlink(&secret_file, &walked_path).unwrap();

        let hash_err = hash_file(&walked_path).unwrap_err();
        assert!(
            matches!(hash_err, HubError::File { .. }),
            "hash_file must fail closed on symlink swap, got: {hash_err:?}"
        );

        // 2. Restore regular file, hash it, then swap with a symlink before read_part.
        std::fs::remove_file(&walked_path).unwrap();
        std::fs::write(&walked_path, b"public-payload-02").unwrap();
        let blob = hash_file(&walked_path).unwrap();

        std::fs::remove_file(&walked_path).unwrap();
        std::os::unix::fs::symlink(&secret_file, &walked_path).unwrap();
        let part_err = read_part(&blob, 0).await.unwrap_err();
        assert!(
            matches!(part_err, HubError::File { .. }),
            "read_part must fail closed on symlink swap, got: {part_err:?}"
        );

        // 3. Restore regular file, hash it, then replace with a different regular file (new inode).
        std::fs::remove_file(&walked_path).unwrap();
        std::fs::write(&walked_path, b"public-payload-03").unwrap();
        let blob2 = hash_file(&walked_path).unwrap();

        let replacement = root.join(".replacement.tmp");
        std::fs::write(&replacement, b"SWAPPED-DIFFERENT").unwrap();
        std::fs::rename(&replacement, &walked_path).unwrap();

        let swap_err = read_part(&blob2, 0).await.unwrap_err();
        assert!(
            matches!(swap_err, HubError::Changed(_)),
            "read_part must detect inode swap as HubError::Changed, got: {swap_err:?}"
        );
    }

    #[tokio::test]
    async fn q5_upload_resumes_cleanly_when_all_bytes_are_already_on_hub_and_rejects_truncated_file() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().canonicalize().unwrap().join("photo.bin");
        let bytes = vec![0xABu8; 4096];
        std::fs::write(&file, &bytes).unwrap();
        let blob = hash_file(&file).unwrap();

        // Simulate a hub whose blobs/tmp/<sha>.part already contains all bytes (offset == size),
        // returning 409 { offset: size } on the initial PUT and 200 { complete: true } on the empty final PUT.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let size = blob.size;
        let seen_requests = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen_bg = Arc::clone(&seen_requests);
        let srv = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut sock, _) = match listener.accept().await {
                    Ok(pair) => pair,
                    Err(_) => break,
                };
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                let req_line = head.lines().next().unwrap_or("").to_string();
                seen_bg.lock().unwrap().push(req_line.clone());
                let (status, body) = if req_line.starts_with("POST /api/blobs/check ") {
                    ("200 OK", serde_json::json!({ "missing": [head_sha_from_check(&head)] }).to_string())
                } else if req_line.contains("offset=0&") {
                    ("409 Conflict", serde_json::json!({ "offset": size }).to_string())
                } else if req_line.contains(&format!("offset={size}&")) {
                    ("200 OK", serde_json::json!({ "offset": size, "complete": true }).to_string())
                } else {
                    ("400 Bad Request", "{}".to_string())
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let hub = Hub::new(&format!("http://{addr}"), None).unwrap();
        let progress = Progress::new(blob.size);
        hub.upload(&blob, &progress).await.unwrap();
        srv.abort();

        {
            let reqs = seen_requests.lock().unwrap();
            assert_eq!(reqs.len(), 2, "expected offset=0 conflict then final empty PUT, got {reqs:?}");
            assert!(reqs[0].contains("offset=0&"));
            assert!(reqs[1].contains(&format!("offset={size}&")));
        }

        // Verify a genuinely truncated file (offset < blob.size with empty read) still errors as Changed.
        std::fs::OpenOptions::new()
            .write(true)
            .open(&file)
            .unwrap()
            .set_len(0)
            .unwrap();
        let truncated_err = hub.upload(&blob, &progress).await.unwrap_err();
        assert!(
            matches!(truncated_err, HubError::Changed(_)),
            "truncated file with offset < size must still report Changed, got: {truncated_err:?}"
        );
    }

    fn head_sha_from_check(raw: &str) -> String {
        raw.split("\r\n\r\n")
            .nth(1)
            .and_then(|b| serde_json::from_str::<Value>(b).ok())
            .and_then(|v| v["sha256"][0].as_str().map(str::to_string))
            .unwrap_or_default()
    }

    #[tokio::test]
    async fn pb_m1_intermediate_directory_symlink_swap_blocked_on_hash_and_read_part() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("site");
        let sub = root.join("sub");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let inside_file = sub.join("data.txt");
        let outside_file = outside.join("data.txt");
        std::fs::write(&inside_file, b"safe-inside-payload").unwrap();
        std::fs::write(&outside_file, b"TOP_SECRET_OUTSIDE_DIR").unwrap();

        // 1. Walk folder, then swap intermediate subdir `site/sub` with symlink to `outside` before hashing.
        let mut set = FileSet::default();
        set.add_folder(&root, "").unwrap();
        let walked_path = set.files.get("sub/data.txt").unwrap().clone();

        std::fs::remove_dir_all(&sub).unwrap();
        std::os::unix::fs::symlink(&outside, &sub).unwrap();

        let hash_err = hash_file(&walked_path).unwrap_err();
        assert!(
            matches!(hash_err, HubError::File { .. }),
            "hash_file must reject intermediate directory symlink swap, got: {hash_err:?}"
        );

        // 2. Restore real subdir, hash file, hardlink same inode into `outside/data.txt`,
        // then swap `site/sub` with symlink to `outside` before `read_part`.
        // Even with matching (dev, ino), step-by-step openat must refuse the symlinked subdir.
        std::fs::remove_file(&sub).unwrap();
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(&inside_file, b"safe-inside-payload-2").unwrap();
        let blob = hash_file(&walked_path).unwrap();

        std::fs::remove_file(&outside_file).unwrap();
        std::fs::hard_link(&inside_file, &outside_file).unwrap();
        std::fs::remove_dir_all(&sub).unwrap();
        std::os::unix::fs::symlink(&outside, &sub).unwrap();

        let part_err = read_part(&blob, 0).await.unwrap_err();
        assert!(
            matches!(part_err, HubError::File { .. }),
            "read_part must reject intermediate directory symlink swap even with identical inode, got: {part_err:?}"
        );
    }
}
