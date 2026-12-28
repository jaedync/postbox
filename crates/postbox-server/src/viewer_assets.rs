//! The viewers for 3D models and PDFs at `/viewer/*`. They run in a sandboxed frame with an
//! opaque origin, so the browser sends no cookie: the files are public, and they hold no data.
//! `web/viewer/build.mjs` makes `web/viewer/dist`.

use std::net::SocketAddr;
use std::sync::{Arc, OnceLock};

use axum::extract::{ConnectInfo, Path as AxumPath, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Extension, Router};

use crate::artifact_files::policy::request_origin;
use crate::federation::sha256_hex;
use crate::AppState;

const HTML: &str = "text/html; charset=utf-8";
const CSS: &str = "text/css; charset=utf-8";
const JS: &str = "text/javascript; charset=utf-8";
const WASM: &str = "application/wasm";

/// Name, media type and bytes of each file.
const FILES: [(&str, &str, &[u8]); 14] = [
    ("model.html", HTML, include_bytes!("../../../web/viewer/model.html")),
    ("model.css", CSS, include_bytes!("../../../web/viewer/dist/model.css")),
    ("model.js", JS, include_bytes!("../../../web/viewer/dist/model.js")),
    ("pdf.html", HTML, include_bytes!("../../../web/viewer/pdf.html")),
    ("pdf.css", CSS, include_bytes!("../../../web/viewer/dist/pdf.css")),
    ("pdf.js", JS, include_bytes!("../../../web/viewer/dist/pdf.js")),
    ("pdf.worker.js", JS, include_bytes!("../../../web/viewer/dist/pdf.worker.js")),
    ("pdf.data", "application/octet-stream", include_bytes!("../../../web/viewer/dist/pdf.data")),
    ("instrument-sans.woff2", "font/woff2", include_bytes!("../../../web/viewer/dist/instrument-sans.woff2")),
    ("libs/draco/gltf/draco_wasm_wrapper.js", JS, include_bytes!("../../../web/viewer/dist/libs/draco/gltf/draco_wasm_wrapper.js")),
    ("libs/draco/gltf/draco_decoder.wasm", WASM, include_bytes!("../../../web/viewer/dist/libs/draco/gltf/draco_decoder.wasm")),
    ("libs/basis/basis_transcoder.js", JS, include_bytes!("../../../web/viewer/dist/libs/basis/basis_transcoder.js")),
    ("libs/basis/basis_transcoder.wasm", WASM, include_bytes!("../../../web/viewer/dist/libs/basis/basis_transcoder.wasm")),
    ("libs/LICENSES.txt", "text/plain; charset=utf-8", include_bytes!("../../../THIRD_PARTY_NOTICES.md")),
];

fn etag(index: usize) -> &'static str {
    static TAGS: OnceLock<Vec<String>> = OnceLock::new();
    let tags = TAGS.get_or_init(|| {
        FILES.iter().map(|(_, _, bytes)| format!("\"{}\"", &sha256_hex(bytes)[..16])).collect()
    });
    &tags[index]
}

/// `'self'` would never match, because the frame has an opaque origin. The decoders and the font
/// programs of a PDF need `unsafe-eval`; the opaque origin keeps their code away from the hub.
fn content_security_policy(origin: &str) -> String {
    format!(
        "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads; default-src 'none'; \
         script-src {origin}/viewer/ blob: 'unsafe-eval' 'wasm-unsafe-eval'; style-src {origin}/viewer/ 'unsafe-inline'; \
         img-src {origin}/a/ data: blob:; connect-src {origin}/viewer/ {origin}/a/ data: blob:; \
         font-src {origin}/viewer/ data: blob:; worker-src blob:; base-uri 'none'; form-action 'none'; \
         frame-ancestors {origin}"
    )
}

async fn viewer_file(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    AxumPath(name): AxumPath<String>,
    request: HeaderMap,
) -> Response {
    let Some(index) = FILES.iter().position(|(known, _, _)| *known == name) else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    let peer_ip = peer.map(|Extension(ConnectInfo(address))| address.ip());
    let Some(origin) = request_origin(&state, &request, peer_ip) else {
        return (StatusCode::BAD_REQUEST, "invalid host").into_response();
    };
    let (_, media_type, bytes) = FILES[index];
    let known = request
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.split(',').any(|tag| tag.trim().trim_start_matches("W/") == etag(index)));
    let mut response =
        if known { StatusCode::NOT_MODIFIED.into_response() } else { (StatusCode::OK, bytes).into_response() };
    let headers = response.headers_mut();
    if let Ok(policy) = HeaderValue::from_str(&content_security_policy(&origin)) {
        headers.insert(header::CONTENT_SECURITY_POLICY, policy);
    }
    for (name, value) in [
        (header::CONTENT_TYPE, media_type),
        (header::CACHE_CONTROL, "no-cache"),
        (header::ETAG, etag(index)),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::X_FRAME_OPTIONS, "SAMEORIGIN"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
        (HeaderName::from_static("cross-origin-resource-policy"), "cross-origin"),
    ] {
        headers.insert(name, HeaderValue::from_static(value));
    }
    response
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new().route("/viewer/{*name}", get(viewer_file))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use postbox_core::Config;
    use postbox_store::Store;
    use tower::ServiceExt;

    async fn get_file(uri: &str, tag: Option<&str>) -> Response {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
        // A hub asks for a login on each private asset. The viewers must load without one.
        let app = crate::router(AppState::new_with_config(store, crate::ServerMode::Hub, None));
        let mut request = Request::builder().uri(uri).header(header::HOST, "hub.example");
        if let Some(tag) = tag {
            request = request.header(header::IF_NONE_MATCH, tag);
        }
        app.oneshot(request.body(Body::empty()).unwrap()).await.unwrap()
    }

    #[tokio::test]
    async fn every_viewer_file_loads_without_a_login_and_with_its_own_policy() {
        for (name, media_type, bytes) in FILES {
            let response = get_file(&format!("/viewer/{name}"), None).await;
            assert_eq!(response.status(), StatusCode::OK, "{name}");
            assert_eq!(response.headers()[header::CONTENT_TYPE], media_type, "{name}");
            assert_eq!(response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*", "{name}");
            let policy = response.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap().to_string();
            assert!(policy.starts_with("sandbox allow-scripts "), "{policy}");
            assert!(!policy.contains("allow-same-origin") && !policy.contains("'self'"), "{policy}");
            assert!(policy.ends_with("frame-ancestors http://hub.example"), "{policy}");
            let body = axum::body::to_bytes(response.into_body(), 8 << 20).await.unwrap();
            assert_eq!(body.as_ref(), bytes, "{name}");
        }
    }

    #[tokio::test]
    async fn a_browser_that_has_the_file_gets_no_body() {
        let first = get_file("/viewer/model.js", None).await;
        let tag = first.headers()[header::ETAG].to_str().unwrap().to_string();
        assert_eq!(get_file("/viewer/model.js", Some(&tag)).await.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(get_file("/viewer/pdf.js", Some(&tag)).await.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn unknown_names_are_not_found() {
        for name in ["", "src/model.js", "../index.html", "%2e%2e/index.html", "model.js.map"] {
            assert_eq!(get_file(&format!("/viewer/{name}"), None).await.status(), StatusCode::NOT_FOUND, "{name}");
        }
    }

    #[test]
    fn the_table_holds_every_built_file() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/viewer/dist");
        let mut folders = vec![root.clone()];
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(folder).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    folders.push(path);
                    continue;
                }
                let name = path.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/");
                assert!(FILES.iter().any(|(known, _, _)| *known == name), "{name} is not served");
            }
        }
    }
}
