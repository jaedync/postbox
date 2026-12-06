//! Embedded static Web PWA assets served directly from the single `postbox` binary,
//! plus validated public-domain museum watercolor images from `<data_dir>/paintings`.

use std::sync::Arc;

use axum::extract::{Path as AxumPath, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;

use crate::AppState;

const INDEX_HTML: &str = include_str!("../../../web/index.html");
const STYLES_CSS: &str = include_str!("../../../web/styles.css");
const MANIFEST_JSON: &str = include_str!("../../../web/manifest.webmanifest");
const ICON_SVG: &str = include_str!("../../../web/icon.svg");
const SW_JS: &str = include_str!("../../../web/sw.js");

const SRC_APP_JS: &str = include_str!("../../../web/src/app.js");
const SRC_API_JS: &str = include_str!("../../../web/src/api.js");
const SRC_STATE_JS: &str = include_str!("../../../web/src/state.js");
const SRC_RENDERERS_JS: &str = include_str!("../../../web/src/renderers.js");
const SRC_CALM_JS: &str = include_str!("../../../web/src/calm.js");
const SRC_CALM_PICK_JS: &str = include_str!("../../../web/src/calm-pick.js");
const SRC_PAINTINGS_JS: &str = include_str!("../../../web/src/paintings.js");

fn static_response(body: &'static str, content_type: &'static str) -> Response {
    let mut resp = (StatusCode::OK, body).into_response();
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    resp.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    resp
}

/// Strictly validate painting filenames against `^(aic|cma|met|nga|ycba)-[0-9]{1,10}\.webp$`.
pub fn is_valid_painting_filename(filename: &str) -> bool {
    let Some(stem) = filename.strip_suffix(".webp") else {
        return false;
    };
    let Some((prefix, digits)) = stem.split_once('-') else {
        return false;
    };
    if !matches!(prefix, "aic" | "cma" | "met" | "nga" | "ycba") {
        return false;
    }
    (1..=10).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit())
}

async fn index_html() -> Response {
    static_response(INDEX_HTML, "text/html; charset=utf-8")
}

async fn styles_css() -> Response {
    static_response(STYLES_CSS, "text/css; charset=utf-8")
}

async fn manifest_webmanifest() -> Response {
    static_response(MANIFEST_JSON, "application/manifest+json; charset=utf-8")
}

async fn icon_svg() -> Response {
    static_response(ICON_SVG, "image/svg+xml; charset=utf-8")
}

async fn sw_js() -> Response {
    static_response(SW_JS, "application/javascript; charset=utf-8")
}

async fn src_js(AxumPath(name): AxumPath<String>) -> Response {
    let body = match name.as_str() {
        "app.js" => SRC_APP_JS,
        "api.js" => SRC_API_JS,
        "state.js" => SRC_STATE_JS,
        "renderers.js" => SRC_RENDERERS_JS,
        "calm.js" => SRC_CALM_JS,
        "calm-pick.js" => SRC_CALM_PICK_JS,
        "paintings.js" => SRC_PAINTINGS_JS,
        _ => return (StatusCode::NOT_FOUND, "not found").into_response(),
    };
    static_response(body, "application/javascript; charset=utf-8")
}

async fn painting_webp(
    State(state): State<Arc<AppState>>,
    AxumPath(filename): AxumPath<String>,
) -> Response {
    if !is_valid_painting_filename(&filename) {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    }
    let Some(dir) = state.paintings_dir.as_ref() else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    let path = dir.join(&filename);
    match tokio::fs::read(&path).await {
        Ok(bytes) => {
            let mut resp = (StatusCode::OK, bytes).into_response();
            resp.headers_mut()
                .insert(header::CONTENT_TYPE, HeaderValue::from_static("image/webp"));
            resp.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=31536000, immutable"),
            );
            resp.headers_mut().insert(
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            );
            resp
        }
        Err(_) => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/", get(index_html))
        .route("/index.html", get(index_html))
        .route("/styles.css", get(styles_css))
        .route("/manifest.webmanifest", get(manifest_webmanifest))
        .route("/icon.svg", get(icon_svg))
        .route("/sw.js", get(sw_js))
        .route("/src/{name}", get(src_js))
        .route("/paintings/{filename}", get(painting_webp))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use postbox_core::Config;
    use postbox_store::Store;
    use tower::ServiceExt;

    #[test]
    fn painting_filename_validator_allows_only_museum_webp_ids() {
        assert!(is_valid_painting_filename("aic-113100.webp"));
        assert!(is_valid_painting_filename("cma-101501.webp"));
        assert!(is_valid_painting_filename("nga-42.webp"));
        assert!(is_valid_painting_filename("ycba-1234567890.webp"));
        assert!(is_valid_painting_filename("met-999.webp"));

        assert!(!is_valid_painting_filename("../aic-113100.webp"));
        assert!(!is_valid_painting_filename("aic-113100.png"));
        assert!(!is_valid_painting_filename("aic-.webp"));
        assert!(!is_valid_painting_filename("aic-12345678901.webp"));
        assert!(!is_valid_painting_filename("evil-123.webp"));
        assert!(!is_valid_painting_filename("aic-12a.webp"));
    }

    #[tokio::test]
    async fn painting_route_serves_valid_webp_and_blocks_invalid_paths() {
        let dir = tempfile::tempdir().unwrap();
        let paintings_dir = dir.path().join("paintings");
        std::fs::create_dir_all(&paintings_dir).unwrap();
        let webp_stub = b"RIFF\x1a\x00\x00\x00WEBPVP8L\x0d\x00\x00\x00\x2f\x00\x00\x00\x10\x07\x10\x11\x11\x88\x88\xfe\x07\x00";
        std::fs::write(paintings_dir.join("aic-113100.webp"), webp_stub).unwrap();

        let store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
        let state = AppState::new_with_paintings_dir(store, paintings_dir);
        let app = crate::router(state);

        let ok_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/paintings/aic-113100.webp")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok_resp.status(), StatusCode::OK);
        assert_eq!(
            ok_resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "image/webp"
        );

        let missing_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/paintings/aic-999999.webp")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(missing_resp.status(), StatusCode::NOT_FOUND);

        let bad_resp = app
            .oneshot(
                Request::builder()
                    .uri("/paintings/..%2Fpostbox.db")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_resp.status(), StatusCode::NOT_FOUND);
    }
}
