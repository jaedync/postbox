//! Hub with a data folder on disk, for the tests of artifact files.
#![allow(dead_code)]

use std::sync::Arc;

use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode};
use postbox_artifacts::content_hash_hex;
use postbox_core::{Config, Principal};
use postbox_server::blobs::{BlobConfig, DiskSpace};
use postbox_server::{router, AppState};
use postbox_store::Store;
use serde_json::{json, Value};
use tower::ServiceExt;

pub const GIB: u64 = 1024 * 1024 * 1024;

pub struct Reply {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub bytes: Vec<u8>,
}

impl Reply {
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.bytes).unwrap_or(Value::Null)
    }

    pub fn header(&self, name: &str) -> &str {
        self.headers.get(name).map_or("", |v| v.to_str().unwrap())
    }
}

pub struct Hub {
    pub dir: tempfile::TempDir,
    pub state: Arc<AppState>,
    pub app: axum::Router,
    pub human: String,
    pub agent: String,
    pub other_agent: String,
    pub reader: String,
}

pub fn roomy_disk() -> BlobConfig {
    BlobConfig {
        max_file_bytes: 2 * GIB,
        disk: Arc::new(|_| Ok(DiskSpace { free: 100 * GIB, total: 200 * GIB })),
    }
}

impl Hub {
    pub fn new() -> Self {
        Self::with_config(roomy_disk())
    }

    pub fn with_config(config: BlobConfig) -> Self {
        Self::with_state(|store| AppState::new_with_blob_config(store, config))
    }

    pub fn with_state(build: impl FnOnce(Store) -> Arc<AppState>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
        let mut token = |principal| store.issue_token(&principal, "test", 1).unwrap();
        let human = token(Principal::Human { id: "owner".into() });
        let agent = token(Principal::Agent { id: "worker-1".into() });
        let other_agent = token(Principal::Agent { id: "worker-2".into() });
        let (_, reader) = store.issue_scoped_token("read", "viewer", "test", 1).unwrap();
        let state = build(store);
        let app = router(Arc::clone(&state));
        Self { dir, state, app, human, agent, other_agent, reader }
    }

    pub async fn send(&self, request: Request<Body>) -> Reply {
        let response = self.app.clone().oneshot(request).await.unwrap();
        let (parts, body) = response.into_parts();
        let bytes = axum::body::to_bytes(body, usize::MAX).await.unwrap().to_vec();
        Reply { status: parts.status, headers: parts.headers, bytes }
    }

    pub async fn api(&self, method: &str, uri: &str, token: &str, body: impl Into<Body>) -> Reply {
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(body.into())
            .unwrap();
        self.send(request).await
    }

    pub async fn api_json(&self, method: &str, uri: &str, token: &str, body: Value) -> Reply {
        self.api(method, uri, token, body.to_string()).await
    }

    /// GET a link with extra headers, as a browser without a cookie.
    pub async fn open(&self, uri: &str, headers: &[(&str, &str)]) -> Reply {
        self.request("GET", uri, headers).await
    }

    pub async fn request(&self, method: &str, uri: &str, headers: &[(&str, &str)]) -> Reply {
        let mut request = Request::builder().method(method).uri(uri);
        if !headers.iter().any(|(name, _)| *name == "host") {
            request = request.header("host", "hub.example");
        }
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let mut req = request.body(Body::empty()).unwrap();
        req.extensions_mut().insert(axum::extract::ConnectInfo(
            std::net::SocketAddr::from(([127, 0, 0, 1], 12345)),
        ));
        self.send(req).await
    }

    pub async fn upload(&self, bytes: &[u8]) -> String {
        let sha256 = content_hash_hex(bytes);
        let uri = format!("/api/blobs/{sha256}?offset=0&size={}", bytes.len());
        let reply = self.api("PUT", &uri, &self.agent, bytes.to_vec()).await;
        assert_eq!(reply.status, StatusCode::OK, "{}", reply.json());
        assert_eq!(reply.json()["complete"], true);
        sha256
    }

    /// Upload the files and publish them. `extra` overrides the request fields.
    pub async fn try_publish(&self, files: &[(&str, &[u8])], extra: Value) -> Reply {
        let mut refs = Vec::new();
        for (path, bytes) in files {
            refs.push(json!({ "path": path, "sha256": self.upload(bytes).await }));
        }
        let mut body = json!({ "kind": "files", "title": "Bundle", "files": refs });
        for (key, value) in extra.as_object().unwrap() {
            body[key] = value.clone();
        }
        self.api_json("POST", "/api/artifacts", &self.agent, body).await
    }

    pub async fn publish(&self, files: &[(&str, &[u8])], extra: Value) -> Value {
        let reply = self.try_publish(files, extra).await;
        assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.json());
        reply.json()
    }
}

pub fn base(published: &Value) -> String {
    published["view"]["base_url"].as_str().unwrap().to_string()
}

pub fn id(published: &Value) -> String {
    published["artifact"]["id"].as_str().unwrap().to_string()
}
