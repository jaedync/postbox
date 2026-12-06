//! Embedded static Web PWA assets served directly from the single `postbox` binary.

use axum::extract::Path as AxumPath;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;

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

pub fn router() -> Router {
    Router::new()
        .route("/", get(index_html))
        .route("/index.html", get(index_html))
        .route("/styles.css", get(styles_css))
        .route("/manifest.webmanifest", get(manifest_webmanifest))
        .route("/icon.svg", get(icon_svg))
        .route("/sw.js", get(sw_js))
        .route("/src/{name}", get(src_js))
}
