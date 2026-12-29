//! `GET|HEAD /a/{cap}/{path}`: original bytes of artifact files.

use std::io;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Extension, Router};
use futures::{Stream, StreamExt, TryStreamExt};
use postbox_artifacts::bundle::{
    check_path_collisions_with_limit, encode_path, BundleFile, INDEX_HTML, MAX_BUNDLE_FILES, POSTER_PATH,
};
use postbox_artifacts::{content_hash_hex, ArtifactKind};
use postbox_store::artifacts::LiveRevision;
use serde::Deserialize;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use super::capability::{Capability, LinkCheck};
use super::fragment::page_of;
use super::range::{select, Selection};
use super::zip::{plan, Entry, Segment, Source};
use super::{policy, zip};
use crate::{now_secs, AppState};

const DOWNLOAD_PATH: &str = "~download";
const HTML_MIME: &str = "text/html; charset=utf-8";
/// A link is valid for at least 12 hours, and its bytes never change.
const CACHE_CONTROL: &str = "private, max-age=43200, immutable";
const READ_CHUNK_BYTES: usize = 128 * 1024;
const PDF_MIME: &str = "application/pdf";
const FETCH_DEST: HeaderName = HeaderName::from_static("sec-fetch-dest");

/// Closed set of failures below `/a/{cap}/`.
#[derive(Debug)]
enum ServeError {
    NotFound,
    Expired,
    Conflict(String),
    Internal(String),
}

impl<E: std::error::Error> From<E> for ServeError {
    fn from(e: E) -> Self {
        Self::Internal(e.to_string())
    }
}

/// Bytes of one file, before the range is known.
enum Content {
    Blob { path: PathBuf, sha256: String, size: u64 },
    Inline { bytes: Bytes, sha256: String },
}

struct Found {
    content: Content,
    mime: String,
    path: String,
    /// Name for `?download=1`.
    name: String,
}

enum Target {
    File(Found),
    Archive { entries: Vec<Entry>, name: String },
    /// Relative links of a page need the slash after its folder.
    AddSlash(String),
}

#[derive(Deserialize)]
struct FileQuery {
    download: Option<String>,
}

fn base_name(path: &str) -> String {
    path.rsplit('/').next().unwrap_or(path).to_string()
}

fn safe_slug(live: &LiveRevision) -> String {
    let slug: String = live
        .slug
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .collect();
    if slug.is_empty() { "artifact".into() } else { slug }
}

/// Name of the Markdown body in the archive. A file or folder of the bundle keeps its name,
/// also on a disk that does not see the case of letters.
fn free_body_name(files: &[BundleFile]) -> String {
    let taken = |name: &str| {
        files.iter().any(|f| f.path.split('/').next().is_some_and(|top| top.eq_ignore_ascii_case(name)))
    };
    ["index.md".to_string(), "document.md".to_string()]
        .into_iter()
        .chain((2u32..).map(|n| format!("document-{n}.md")))
        .find(|name| !taken(name))
        .unwrap_or_default()
}

struct Lookup<'a> {
    store: &'a postbox_store::Store,
    blobs: Option<&'a crate::blobs::BlobStore>,
    artifact_id: &'a str,
    rev: u64,
}

impl Lookup<'_> {
    fn live(&self) -> Result<LiveRevision, ServeError> {
        self.store
            .live_revision(self.artifact_id, self.rev)?
            .ok_or(ServeError::NotFound)
    }

    fn blob_path(&self, sha256: &str) -> Result<PathBuf, ServeError> {
        let blobs = self.blobs.ok_or(ServeError::NotFound)?;
        Ok(blobs.path(sha256))
    }

    fn found(&self, file: BundleFile) -> Result<Found, ServeError> {
        Ok(Found {
            content: Content::Blob {
                path: self.blob_path(&file.sha256)?,
                sha256: file.sha256,
                size: file.size,
            },
            name: base_name(&file.path),
            path: file.path,
            mime: file.mime,
        })
    }

    fn body(&self) -> Result<String, ServeError> {
        self.store
            .revision_body(self.artifact_id, self.rev)?
            .ok_or(ServeError::NotFound)
    }

    fn inline_page(&self, live: &LiveRevision) -> Result<Found, ServeError> {
        let body = page_of(self.body()?);
        Ok(Found {
            content: Content::Inline {
                sha256: content_hash_hex(body.as_bytes()),
                bytes: Bytes::from(body),
            },
            mime: HTML_MIME.into(),
            path: INDEX_HTML.into(),
            name: format!("{}.html", safe_slug(live)),
        })
    }

    fn exact(&self, live: &LiveRevision, path: &str) -> Result<Option<Found>, ServeError> {
        if path == INDEX_HTML && live.summary.has_inline_page() {
            return self.inline_page(live).map(Some);
        }
        let file = self.store.revision_file(self.artifact_id, self.rev, path)?;
        file.map(|file| self.found(file)).transpose()
    }

    fn target(&self, path: &str) -> Result<Target, ServeError> {
        let live = self.live()?;
        if path == DOWNLOAD_PATH {
            return self.download(&live);
        }
        if let Some(folder) = path.strip_suffix('/').or(path.is_empty().then_some("")) {
            let index = if folder.is_empty() { INDEX_HTML.into() } else { format!("{folder}/{INDEX_HTML}") };
            if let Some(found) = self.exact(&live, &index)? {
                return Ok(Target::File(found));
            }
            let entry = live.summary.entry.as_deref().filter(|_| folder.is_empty());
            return match entry {
                Some(entry) => self.exact(&live, entry)?.map(Target::File).ok_or(ServeError::NotFound),
                None => Err(ServeError::NotFound),
            };
        }
        if let Some(found) = self.exact(&live, path)? {
            return Ok(Target::File(found));
        }
        if path != POSTER_PATH && self.exact(&live, &format!("{path}/{INDEX_HTML}"))?.is_some() {
            return Ok(Target::AddSlash(format!("/{}/", encode_path(path))));
        }
        Err(ServeError::NotFound)
    }

    /// The only file as it is, or an archive of all files.
    fn download(&self, live: &LiveRevision) -> Result<Target, ServeError> {
        let files = self.store.revision_files(self.artifact_id, self.rev)?;
        let inline_name = match live.summary.kind {
            ArtifactKind::Html if live.summary.has_inline_page() => Some(INDEX_HTML.to_string()),
            ArtifactKind::Markdown => Some(free_body_name(&files)),
            _ => None,
        };
        match (&inline_name, files.len()) {
            (Some(_), 0) if live.summary.kind == ArtifactKind::Html => {
                return self.inline_page(live).map(Target::File);
            }
            (None, 1) => return files.into_iter().next().map_or(
                Err(ServeError::NotFound),
                |file| self.found(file).map(Target::File),
            ),
            (_, 0) => return Err(ServeError::NotFound),
            _ => {}
        }
        let mut entries = Vec::with_capacity(files.len() + 1);
        if let Some(name) = inline_name {
            let body = self.body()?;
            let bytes = if live.summary.kind == ArtifactKind::Html { page_of(body) } else { body }.into_bytes();
            entries.push(Entry {
                name,
                size: bytes.len() as u64,
                crc32: crc32fast::hash(&bytes),
                source: Source::Bytes(bytes),
            });
        }
        for file in files {
            let blob = self.store.blob(&file.sha256)?.ok_or(ServeError::NotFound)?;
            entries.push(Entry {
                source: Source::File(self.blob_path(&file.sha256)?),
                name: file.path,
                size: file.size,
                crc32: blob.crc32,
            });
        }
        // Legacy revisions can predate validation of paths on case-insensitive disks.
        check_path_collisions_with_limit(entries.iter().map(|entry| entry.name.as_str()), MAX_BUNDLE_FILES + 1)
            .map_err(|err| ServeError::Conflict(err.to_string()))?;
        Ok(Target::Archive { entries, name: format!("{}.zip", safe_slug(live)) })
    }
}

/// Stream a part of a file in small chunks. A short file is an error, not a short answer.
fn file_stream(
    file: tokio::fs::File,
    length: u64,
) -> impl Stream<Item = io::Result<Bytes>> + Send {
    futures::stream::try_unfold((file, length), |(mut file, left)| async move {
        if left == 0 {
            return Ok(None);
        }
        let want = left.min(READ_CHUNK_BYTES as u64) as usize;
        let mut chunk = Vec::with_capacity(want);
        let read = (&mut file).take(want as u64).read_buf(&mut chunk).await?;
        if read == 0 {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
        }
        Ok(Some((Bytes::from(chunk), (file, left - read as u64))))
    })
}

async fn open_blob(path: &std::path::Path, start: u64) -> Result<tokio::fs::File, ServeError> {
    let mut file = match tokio::fs::File::open(path).await {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            tracing::error!("a blob file of a live artifact is missing; restore the blobs folder");
            return Err(ServeError::NotFound);
        }
        Err(e) => return Err(e.into()),
    };
    file.set_max_buf_size(READ_CHUNK_BYTES);
    if start > 0 {
        file.seek(io::SeekFrom::Start(start)).await?;
    }
    Ok(file)
}

fn set(headers: &mut HeaderMap, name: HeaderName, value: &str) {
    match HeaderValue::from_str(value) {
        Ok(value) => {
            headers.insert(name, value);
        }
        Err(_) => tracing::error!(%name, "refused an invalid header value"),
    }
}

async fn file_response(
    found: Found,
    request: &HeaderMap,
    is_get: bool,
    download: bool,
) -> Result<Response, ServeError> {
    let (sha256, size) = match &found.content {
        Content::Blob { sha256, size, .. } => (sha256, *size),
        Content::Inline { sha256, bytes } => (sha256, bytes.len() as u64),
    };
    let etag = format!("\"{sha256}\"");
    let selection = select(request, is_get, &etag, size);
    let (status, start, end) = match selection {
        Selection::Full => (StatusCode::OK, 0, size),
        Selection::Partial { start, end } => (StatusCode::PARTIAL_CONTENT, start, end),
        Selection::Unsatisfiable => (StatusCode::RANGE_NOT_SATISFIABLE, 0, 0),
        Selection::NotModified => (StatusCode::NOT_MODIFIED, 0, 0),
    };
    let body = match found.content {
        _ if !is_get || start == end => Body::empty(),
        Content::Inline { bytes, .. } => Body::from(bytes.slice(start as usize..end as usize)),
        Content::Blob { path, .. } => {
            Body::from_stream(file_stream(open_blob(&path, start).await?, end - start))
        }
    };
    let mut response = (status, body).into_response();
    let headers = response.headers_mut();
    set(headers, header::ETAG, &etag);
    set(headers, header::ACCEPT_RANGES, "bytes");
    set(headers, header::CACHE_CONTROL, CACHE_CONTROL);
    match selection {
        Selection::NotModified => return Ok(response),
        Selection::Unsatisfiable => set(headers, header::CONTENT_RANGE, &format!("bytes */{size}")),
        Selection::Partial { .. } => {
            set(headers, header::CONTENT_RANGE, &format!("bytes {start}-{}/{size}", end - 1));
        }
        Selection::Full => {}
    }
    set(headers, header::CONTENT_TYPE, &found.mime);
    set(headers, header::CONTENT_LENGTH, &(end - start).to_string());
    if download {
        set(headers, header::CONTENT_DISPOSITION, &policy::attachment(&found.name));
    }
    Ok(response)
}

/// A browser that opens a PDF in a tab, frame, object, or embed runs its own reader on the
/// origin of the hub. Redirect all document/embedded contexts and HTML-accepting navigations
/// without `Sec-Fetch-Dest` (plain HTTP) to the sandboxed viewer (PB-W01).
fn opens_as_document(found: &Found, request: &HeaderMap) -> bool {
    if found.mime != PDF_MIME || request.contains_key(header::RANGE) {
        return false;
    }
    if let Some(dest) = request.get(FETCH_DEST).and_then(|v| v.to_str().ok()) {
        return matches!(
            dest.trim().to_ascii_lowercase().as_str(),
            "document" | "iframe" | "object" | "embed"
        );
    }
    request
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|accept| accept.to_ascii_lowercase().contains("text/html"))
}

/// Send the reader to the PDF viewer, which has a sandbox.
fn pdf_viewer_redirect(raw_cap: &str, found: &Found) -> Response {
    let src = query_value(&format!("/a/{raw_cap}/{}", encode_path(&found.path)));
    let mut response = StatusCode::SEE_OTHER.into_response();
    let headers = response.headers_mut();
    let target = format!("/viewer/pdf.html?src={src}&name={}", query_value(&found.name));
    set(headers, header::LOCATION, &target);
    set(headers, header::CACHE_CONTROL, "no-store");
    response
}

/// Percent-encode a value for a query. A slash gets a code too.
fn query_value(raw: &str) -> String {
    encode_path(raw).replace('/', "%2F")
}

fn archive_stream(segments: Vec<Segment>) -> impl Stream<Item = io::Result<Bytes>> + Send {
    futures::stream::iter(segments)
        .then(|segment| async move {
            Ok::<_, io::Error>(match segment {
                Segment::Bytes(bytes) => futures::stream::iter([Ok(Bytes::from(bytes))]).left_stream(),
                Segment::File { path, size } => {
                    file_stream(tokio::fs::File::open(path).await?, size).right_stream()
                }
            })
        })
        .try_flatten()
}

fn archive_response(entries: Vec<zip::Entry>, name: &str, is_get: bool) -> Response {
    let (segments, total) = plan(entries);
    let body = if is_get { Body::from_stream(archive_stream(segments)) } else { Body::empty() };
    let mut response = body.into_response();
    let headers = response.headers_mut();
    set(headers, header::CONTENT_TYPE, "application/zip");
    set(headers, header::CONTENT_LENGTH, &total.to_string());
    set(headers, header::CACHE_CONTROL, CACHE_CONTROL);
    set(headers, header::CONTENT_DISPOSITION, &policy::attachment(name));
    response
}

fn error_response(error: ServeError) -> Response {
    let (status, text) = match error {
        ServeError::NotFound => (StatusCode::NOT_FOUND, "not found"),
        ServeError::Expired => (StatusCode::GONE, "this link expired; open the artifact again"),
        ServeError::Conflict(detail) => {
            tracing::warn!(%detail, "refused zip archive with colliding artifact paths");
            (StatusCode::CONFLICT, "this artifact has colliding file paths and cannot be downloaded as a zip archive")
        }
        ServeError::Internal(detail) => {
            tracing::error!(%detail, "cannot serve an artifact file");
            (StatusCode::INTERNAL_SERVER_ERROR, "the hub cannot read this file")
        }
    };
    let mut response = (status, text).into_response();
    set(response.headers_mut(), header::CACHE_CONTROL, "no-store");
    response
}

async fn respond(
    state: &AppState,
    raw_cap: &str,
    cap: &Capability,
    path: &str,
    request: &HeaderMap,
    is_get: bool,
    download: bool,
) -> Result<Response, ServeError> {
    let artifact_id = cap.artifact_id.clone();
    let rev = cap.rev;
    let path_owned = path.to_string();
    let blobs = state.blobs.clone();
    let target = state
        .run_read(
            |msg| ServeError::Internal(msg.into()),
            move |store| {
                Lookup {
                    store,
                    blobs: blobs.as_deref(),
                    artifact_id: &artifact_id,
                    rev,
                }
                .target(&path_owned)
            },
        )
        .await?;
    match target {
        Target::File(found) => {
            let download = download || path == DOWNLOAD_PATH;
            let is_pdf = found.mime == PDF_MIME;
            let mut response = if !download && opens_as_document(&found, request) {
                pdf_viewer_redirect(raw_cap, &found)
            } else {
                file_response(found, request, is_get, download).await?
            };
            if is_pdf {
                // The cache of the browser must not give the file of a fetch to a new tab.
                set(response.headers_mut(), header::VARY, "Sec-Fetch-Dest, Accept");
            }
            Ok(response)
        }
        Target::Archive { entries, name } => Ok(archive_response(entries, &name, is_get)),
        Target::AddSlash(suffix) => {
            let mut response = StatusCode::TEMPORARY_REDIRECT.into_response();
            set(response.headers_mut(), header::LOCATION, &format!("/a/{raw_cap}{suffix}"));
            Ok(response)
        }
    }
}

async fn serve(
    state: Arc<AppState>,
    peer: Option<IpAddr>,
    method: Method,
    raw_cap: String,
    path: String,
    query: FileQuery,
    request: HeaderMap,
) -> Response {
    let Some(origin) = policy::request_origin(&state, &request, peer) else {
        return (StatusCode::BAD_REQUEST, "the Host header is missing or invalid").into_response();
    };
    let download = query.download.as_deref().is_some_and(|v| !matches!(v, "" | "0" | "false"));
    let (mut response, policy_cap) = match state.links.check(&raw_cap, now_secs()) {
        Ok(LinkCheck::Valid(cap)) => {
            let resp = respond(&state, &raw_cap, &cap, &path, &request, method == Method::GET, download)
                .await
                .unwrap_or_else(error_response);
            (resp, raw_cap.as_str())
        }
        Ok(LinkCheck::Expired) => (error_response(ServeError::Expired), "invalid"),
        Ok(LinkCheck::Invalid) => (error_response(ServeError::NotFound), "invalid"),
        Err(err) => (error_response(err.into()), "invalid"),
    };
    let mime = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    policy::apply(response.headers_mut(), &origin, policy_cap, &mime);
    response
}

type Peer = Option<Extension<ConnectInfo<SocketAddr>>>;

fn peer_ip(peer: Peer) -> Option<IpAddr> {
    peer.map(|Extension(ConnectInfo(address))| address.ip())
}

async fn serve_file(
    State(state): State<Arc<AppState>>,
    peer: Peer,
    method: Method,
    AxumPath((cap, path)): AxumPath<(String, String)>,
    Query(query): Query<FileQuery>,
    request: HeaderMap,
) -> Response {
    serve(state, peer_ip(peer), method, cap, path, query, request).await
}

async fn serve_root(
    State(state): State<Arc<AppState>>,
    peer: Peer,
    method: Method,
    AxumPath(cap): AxumPath<String>,
    Query(query): Query<FileQuery>,
    request: HeaderMap,
) -> Response {
    serve(state, peer_ip(peer), method, cap, String::new(), query, request).await
}

/// A page has an opaque origin, so a browser can ask before a request with a Range header.
async fn preflight() -> Response {
    let mut response = StatusCode::NO_CONTENT.into_response();
    let headers = response.headers_mut();
    set(headers, header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");
    set(headers, header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD");
    set(headers, header::ACCESS_CONTROL_ALLOW_HEADERS, "Range, If-Range, If-None-Match");
    set(headers, header::ACCESS_CONTROL_MAX_AGE, "86400");
    response
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/a/{id}/", get(serve_root).options(preflight))
        .route("/a/{id}/{*path}", get(serve_file).options(preflight))
}
