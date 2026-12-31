//! Embedded static Web PWA assets served directly from the single `postbox` binary,
//! plus validated public-domain museum watercolor images from `<data_dir>/paintings`.

use std::collections::HashMap;
use std::io::Write;
use std::sync::{Arc, OnceLock};

use axum::extract::{Path as AxumPath, State};
use axum::http::{header, Extensions, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use base64ct::{Base64, Encoding};
use sha2::{Digest, Sha256};

use crate::federation::{sha256_hex, AuthContext};
use crate::lan_access::{is_passwordless_lan_request, peer_ip};
use crate::AppState;

pub const UI_VERSION_HEADER: HeaderName = HeaderName::from_static("x-postbox-ui-version");
const UI_VERSION_PLACEHOLDER: &str = "__POSTBOX_UI_VERSION__";

const MAIL_HTML: &str = include_str!("../../../web/index.html");
const APP_HTML: &str = include_str!("../../../web/channels.html");
const WORKSPACE_CSP: &str = include_str!("../../../web/workspace.csp");
const LANDING_HTML: &str = include_str!("../../../web/landing.html");
const FIRST_PAINT_JS: &str = include_str!("../../../web/first-paint.js");
const STYLES_CSS: &str = include_str!("../../../web/styles.css");
const AGENTS_CSS: &str = include_str!("../../../web/agents.css");
const CHANNELS_CSS: &str = include_str!("../../../web/channels.css");
const MANIFEST_JSON: &str = include_str!("../../../web/manifest.webmanifest");
const ICON_SVG: &str = include_str!("../../../web/icon.svg");
const FAVICON_ICO: &[u8] = include_bytes!("../../../web/favicon.ico");
const FAVICON_32_PNG: &[u8] = include_bytes!("../../../web/favicon-32.png");
const APPLE_TOUCH_ICON_PNG: &[u8] = include_bytes!("../../../web/apple-touch-icon.png");
const ICON_192_PNG: &[u8] = include_bytes!("../../../web/icon-192.png");
const ICON_512_PNG: &[u8] = include_bytes!("../../../web/icon-512.png");
const ICON_MASKABLE_512_PNG: &[u8] = include_bytes!("../../../web/icon-maskable-512.png");
const SW_JS: &str = include_str!("../../../web/sw.js");

macro_rules! modules {
    ($($name:literal),* $(,)?) => {
        &[$(($name, include_str!(concat!("../../../web/src/", $name)))),*]
    };
}

/// Every script of the web app. The routes and the version of the UI both read this list.
const MODULES: &[(&str, &str)] = modules![
    "addresses.js",
    "agents-view.js",
    "api.js",
    "app.js",
    "ask-state.js",
    "attention.js",
    "avatars.js",
    "calm-pick.js",
    "calm.js",
    "channel-composer.js",
    "channel-data.js",
    "channel-file.js",
    "channel-model.js",
    "channel-parts.js",
    "channel-route.js",
    "channel-settings.js",
    "channel-switcher.js",
    "channel-views.js",
    "channel-you.js",
    "channels.js",
    "client-errors.js",
    "decisions.js",
    "demo-library.js",
    "diff.js",
    "file-text.js",
    "forum-delivery.js",
    "forum-reading.js",
    "forum-receipts.js",
    "glide.js",
    "layers.js",
    "layout-faults.js",
    "library.js",
    "lightbox.js",
    "list-motion.js",
    "mermaid.js",
    "motion.js",
    "overlay.js",
    "paintings.js",
    "palette.js",
    "password-settings.js",
    "post-links.js",
    "profile-photos.js",
    "profile-popover.js",
    "push.js",
    "read-order.js",
    "renderers.js",
    "stage.js",
    "state.js",
    "tap-guard.js",
    "themes.js",
    "topic-changes.js",
    "ui-version.js",
    "viewers.js",
];

const FONTS: &[(&str, &[u8])] = &[
    ("instrument-sans-latin.woff2", include_bytes!("../../../web/fonts/instrument-sans-latin.woff2")),
    ("ibm-plex-mono-400-latin.woff2", include_bytes!("../../../web/fonts/ibm-plex-mono-400-latin.woff2")),
    ("ibm-plex-mono-500-latin.woff2", include_bytes!("../../../web/fonts/ibm-plex-mono-500-latin.woff2")),
];

/// Deterministic 16-hex fingerprint over all embedded Web UI assets.
/// It names the release in the address of each file under `/ui/`, which browsers keep for a year.
/// A file that can change without a new fingerprint would stay old in those browsers.
pub fn ui_version() -> &'static str {
    static UI_VER: OnceLock<String> = OnceLock::new();
    UI_VER.get_or_init(|| {
        let mut combined = Vec::with_capacity(2 * 1024 * 1024);
        let pages = [MAIL_HTML, WORKSPACE_CSP, LANDING_HTML, FIRST_PAINT_JS, STYLES_CSS, AGENTS_CSS, SW_JS, APP_HTML, CHANNELS_CSS];
        let files = pages.iter().map(|text| text.as_bytes());
        let files = files.chain(MODULES.iter().map(|(_, script)| script.as_bytes()));
        for file in files.chain(FONTS.iter().map(|(_, font)| *font)) {
            combined.extend_from_slice(file);
            combined.push(0);
        }
        sha256_hex(&combined)[..16].to_string()
    })
}

// The browser normalizes CRLF before it checks the script hash.
fn first_paint_script() -> &'static str {
    static SCRIPT: OnceLock<String> = OnceLock::new();
    SCRIPT.get_or_init(|| FIRST_PAINT_JS.replace("\r\n", "\n"))
}

// Resolve the saved appearance before the first network-dependent style or module.
fn with_first_paint(html: &str) -> String {
    html.replace(
        r#"<script src="./first-paint.js"></script>"#,
        &format!("<script>{}</script>", first_paint_script()),
    )
}

fn rendered_mail_html() -> &'static str {
    static RENDERED: OnceLock<String> = OnceLock::new();
    RENDERED.get_or_init(|| rendered_document(MAIL_HTML))
}

fn rendered_app_html() -> &'static str {
    static RENDERED: OnceLock<String> = OnceLock::new();
    RENDERED.get_or_init(|| rendered_document(APP_HTML))
}

fn rendered_document(html: &str) -> String {
    let page = with_first_paint(html).replace(UI_VERSION_PLACEHOLDER, ui_version());
    ["src/", "fonts/", "styles.css", "agents.css", "channels.css"].iter().fold(page, |page, path| {
        page.replace(&format!("\"./{path}"), &format!("\"./ui/{}/{path}", ui_version()))
    })
}

pub fn attach_ui_version_header(resp: &mut Response) {
    if let Ok(val) = HeaderValue::from_str(ui_version()) {
        resp.headers_mut().insert(UI_VERSION_HEADER, val);
    }
}

fn static_response(body: &'static str, content_type: &'static str) -> Response {
    let mut resp = (StatusCode::OK, body).into_response();
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    resp.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    resp
}

fn immutable_bytes_response(body: &'static [u8], content_type: &'static str) -> Response {
    let mut resp = static_bytes_response(body, content_type);
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
    resp
}

fn static_bytes_response(body: &'static [u8], content_type: &'static str) -> Response {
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

const LANDING_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src 'self'; img-src 'self'; connect-src 'self'; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/// Every client needs a session, except an eligible LAN browser while passwordless LAN access is active.
fn may_open_workspace(state: &AppState, headers: &HeaderMap, extensions: &Extensions) -> bool {
    is_web_authenticated(state, headers)
        || is_passwordless_lan_request(state, headers, peer_ip(extensions))
}

fn is_web_authenticated(state: &AppState, headers: &HeaderMap) -> bool {
    matches!(
        state.federation.resolve_auth(&state.store, headers),
        Ok(AuthContext::Scoped { .. })
    )
}

/// The page for a browser without a session. The browser cannot read its `HttpOnly` cookie, so the page
/// says that `POST /api/auth/lan-session` must come before the first API request.
fn without_session(page: &str) -> String {
    page.replacen("<html ", "<html data-session=\"none\" ", 1)
}

fn mail_html_without_session() -> &'static str {
    static RENDERED: OnceLock<String> = OnceLock::new();
    RENDERED.get_or_init(|| without_session(rendered_mail_html()))
}

fn app_html_without_session() -> &'static str {
    static RENDERED: OnceLock<String> = OnceLock::new();
    RENDERED.get_or_init(|| without_session(rendered_app_html()))
}

fn apply_private_auth_cache_headers(resp: &mut Response, cache_control: &'static str) {
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_control));
    resp.headers_mut().insert(
        header::VARY,
        HeaderValue::from_static("Cookie, Authorization"),
    );
}

fn unauthorized_asset_response() -> Response {
    let mut resp = (StatusCode::UNAUTHORIZED, "authentication required").into_response();
    apply_private_auth_cache_headers(&mut resp, "no-store");
    resp.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    resp
}

fn landing_html_response() -> Response {
    static RENDERED: OnceLock<String> = OnceLock::new();
    let page = RENDERED.get_or_init(|| with_first_paint(LANDING_HTML));
    let mut resp = (StatusCode::OK, page.as_str()).into_response();
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    apply_private_auth_cache_headers(&mut resp, "no-store");
    resp.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    resp.headers_mut()
        .insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    resp.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    resp.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(LANDING_CSP),
    );
    resp
}

fn workspace_csp() -> &'static HeaderValue {
    static CSP: OnceLock<HeaderValue> = OnceLock::new();
    CSP.get_or_init(|| {
        // Allow only the embedded first-paint script inline. Profile photos use blob URLs.
        let hash = Base64::encode_string(&Sha256::digest(first_paint_script().as_bytes()));
        HeaderValue::from_str(&WORKSPACE_CSP.trim().replace("__FIRST_PAINT_HASH__", &hash))
            .expect("static policy and a base64 digest are valid header characters")
    })
}

/// A page of the workspace, or the sign-in page, which loads this address again after the sign-in.
fn workspace_page(
    state: &AppState,
    extensions: &Extensions,
    headers: &HeaderMap,
    page: fn() -> &'static str,
    without_session: fn() -> &'static str,
) -> Response {
    if !may_open_workspace(state, headers, extensions) {
        return landing_html_response();
    }
    let page = if is_web_authenticated(state, headers) { page() } else { without_session() };
    let mut resp = static_response(page, "text/html; charset=utf-8");
    // The same address answers with the sign-in page after a password is set.
    apply_private_auth_cache_headers(&mut resp, "no-store");
    resp.headers_mut()
        .insert(header::CONTENT_SECURITY_POLICY, workspace_csp().clone());
    // As the sign-in page, and as the proxy of docs/DEPLOYMENT.md, so that a test sees what a reader of a live hub gets.
    resp.headers_mut().insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    attach_ui_version_header(&mut resp);
    resp
}

async fn app_html(
    State(state): State<Arc<AppState>>,
    extensions: Extensions,
    headers: HeaderMap,
) -> Response {
    workspace_page(&state, &extensions, &headers, rendered_app_html, app_html_without_session)
}

/// The front end before the channels. Only Settings names this address, so nobody comes here by accident.
async fn mail_html(
    State(state): State<Arc<AppState>>,
    extensions: Extensions,
    headers: HeaderMap,
) -> Response {
    workspace_page(&state, &extensions, &headers, rendered_mail_html, mail_html_without_session)
}

/// The app was at this address until 2026-12-30, and alerts and links of that time name it. A browser keeps
/// the part after `#` in a redirect.
async fn channels_moved() -> Response {
    (StatusCode::FOUND, [(header::LOCATION, "/"), (header::CACHE_CONTROL, "no-store")]).into_response()
}

/// The files of this release. WebKit can run a script that it holds in memory without a question to
/// the hub, also after a reload. With the release in each address, `app.js` of an earlier release
/// cannot run with the other scripts of this one.
async fn release_file(
    State(state): State<Arc<AppState>>,
    extensions: Extensions,
    headers: HeaderMap,
    AxumPath((version, path)): AxumPath<(String, String)>,
) -> Response {
    if !may_open_workspace(&state, &headers, &extensions) {
        return unauthorized_asset_response();
    }
    let file = if version == ui_version() { release_body(&path) } else { None };
    let Some((body, content_type)) = file else {
        let mut resp = (StatusCode::NOT_FOUND, "not found").into_response();
        apply_private_auth_cache_headers(&mut resp, "no-store");
        return resp;
    };
    let compressed = if accepts_gzip(&headers) { compressed_body(&path, body) } else { None };
    let mut resp = static_bytes_response(compressed.unwrap_or(body), content_type);
    apply_private_auth_cache_headers(&mut resp, "private, max-age=31536000, immutable");
    resp.headers_mut().append(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    if compressed.is_some() {
        resp.headers_mut().insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    }
    resp
}

/// The scripts and styles, each compressed at its first request. The fonts are compressed files already.
fn compressed_body(path: &str, body: &'static [u8]) -> Option<&'static [u8]> {
    static FILES: OnceLock<HashMap<String, OnceLock<Vec<u8>>>> = OnceLock::new();
    let files = FILES.get_or_init(|| {
        let scripts = MODULES.iter().map(|(name, _)| format!("src/{name}"));
        let styles = ["styles.css", "agents.css", "channels.css"].map(String::from);
        scripts.chain(styles).map(|name| (name, OnceLock::new())).collect()
    });
    let file = files.get(path)?.get_or_init(|| {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(body).and_then(|()| encoder.finish()).expect("a Vec accepts each write")
    });
    Some(file)
}

/// True when the client names gzip in `Accept-Encoding` with a weight above zero.
fn accepts_gzip(headers: &HeaderMap) -> bool {
    let refused = |parameter: &str| {
        let Some((name, weight)) = parameter.split_once('=') else { return false };
        name.trim().eq_ignore_ascii_case("q") && !weight.trim().parse::<f32>().is_ok_and(|q| q > 0.0)
    };
    headers
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|item| {
            let mut parts = item.split(';');
            parts.next().is_some_and(|name| name.trim().eq_ignore_ascii_case("gzip")) && !parts.any(refused)
        })
}

fn release_body(path: &str) -> Option<(&'static [u8], &'static str)> {
    match path {
        "styles.css" => return Some((STYLES_CSS.as_bytes(), "text/css; charset=utf-8")),
        "agents.css" => return Some((AGENTS_CSS.as_bytes(), "text/css; charset=utf-8")),
        "channels.css" => return Some((CHANNELS_CSS.as_bytes(), "text/css; charset=utf-8")),
        _ => {}
    }
    if let Some(name) = path.strip_prefix("src/") {
        let (_, script) = MODULES.iter().find(|(known, _)| *known == name)?;
        return Some((script.as_bytes(), "application/javascript; charset=utf-8"));
    }
    Some((font(path.strip_prefix("fonts/")?)?, "font/woff2"))
}

fn font(name: &str) -> Option<&'static [u8]> {
    FONTS.iter().find(|(known, _)| *known == name).map(|(_, bytes)| *bytes)
}

async fn manifest_webmanifest() -> Response {
    static_response(MANIFEST_JSON, "application/manifest+json; charset=utf-8")
}

async fn icon_svg() -> Response {
    static_response(ICON_SVG, "image/svg+xml; charset=utf-8")
}

async fn favicon_ico() -> Response {
    static_bytes_response(FAVICON_ICO, "image/x-icon")
}

async fn favicon_32_png() -> Response {
    static_bytes_response(FAVICON_32_PNG, "image/png")
}

async fn apple_touch_icon_png() -> Response {
    static_bytes_response(APPLE_TOUCH_ICON_PNG, "image/png")
}

async fn icon_192_png() -> Response {
    static_bytes_response(ICON_192_PNG, "image/png")
}

async fn icon_512_png() -> Response {
    static_bytes_response(ICON_512_PNG, "image/png")
}

async fn icon_maskable_512_png() -> Response {
    static_bytes_response(ICON_MASKABLE_512_PNG, "image/png")
}

async fn sw_js() -> Response {
    static_response(SW_JS, "application/javascript; charset=utf-8")
}

async fn font_woff2(AxumPath(name): AxumPath<String>) -> Response {
    match font(&name) {
        Some(bytes) => immutable_bytes_response(bytes, "font/woff2"),
        None => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

async fn painting_webp(
    State(state): State<Arc<AppState>>,
    extensions: Extensions,
    headers: HeaderMap,
    AxumPath(filename): AxumPath<String>,
) -> Response {
    if !may_open_workspace(&state, &headers, &extensions) {
        return unauthorized_asset_response();
    }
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
            apply_private_auth_cache_headers(&mut resp, "private, max-age=31536000, immutable");
            resp.headers_mut().insert(
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            );
            resp
        }
        Err(_) => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

async fn paintings_manifest(
    State(state): State<Arc<AppState>>,
    extensions: Extensions,
    headers: HeaderMap,
) -> Response {
    if !may_open_workspace(&state, &headers, &extensions) {
        return unauthorized_asset_response();
    }
    let count = state
        .paintings_dir
        .as_deref()
        .and_then(|dir| std::fs::read_dir(dir).ok())
        .map(|entries| {
            entries
                .filter_map(|e| e.ok())
                .filter(|e| {
                    e.file_name()
                        .to_str()
                        .map(is_valid_painting_filename)
                        .unwrap_or(false)
                })
                .count()
        })
        .unwrap_or(0);
    let body = serde_json::json!({ "count": count }).to_string();
    let mut resp = (StatusCode::OK, body).into_response();
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    apply_private_auth_cache_headers(&mut resp, "private, no-cache");
    resp.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    resp
}

async fn artifact_deep_link(AxumPath(id): AxumPath<String>) -> Response {
    let clean = id.trim();
    if clean.is_empty()
        || clean.len() > 128
        || !clean
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    }
    let location = format!("/?artifact={clean}");
    let mut resp = (StatusCode::FOUND, "").into_response();
    if let Ok(val) = HeaderValue::from_str(&location) {
        resp.headers_mut().insert(header::LOCATION, val);
    }
    resp.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    resp
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/", get(app_html))
        .route("/index.html", get(app_html))
        .route("/mail", get(mail_html))
        .route("/channels", get(channels_moved))
        .route("/a/{id}", get(artifact_deep_link))
        .route("/ui/{version}/{*path}", get(release_file))
        .route("/manifest.webmanifest", get(manifest_webmanifest))
        .route("/icon.svg", get(icon_svg))
        .route("/favicon.ico", get(favicon_ico))
        .route("/favicon-32.png", get(favicon_32_png))
        .route("/apple-touch-icon.png", get(apple_touch_icon_png))
        .route("/icon-192.png", get(icon_192_png))
        .route("/icon-512.png", get(icon_512_png))
        .route("/icon-maskable-512.png", get(icon_maskable_512_png))
        .route("/sw.js", get(sw_js))
        .route("/fonts/{name}", get(font_woff2))
        .route("/paintings/manifest.json", get(paintings_manifest))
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

    /// A browser on this machine. Without a password it needs no sign-in in local mode.
    fn local_get(uri: &str) -> Request<Body> {
        let peer = std::net::SocketAddr::from(([127, 0, 0, 1], 50123));
        Request::builder()
            .uri(uri)
            .header(header::HOST, "127.0.0.1:7740")
            .extension(axum::extract::ConnectInfo(peer))
            .body(Body::empty())
            .unwrap()
    }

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
            .oneshot(local_get("/paintings/aic-113100.webp"))
            .await
            .unwrap();
        assert_eq!(ok_resp.status(), StatusCode::OK);
        assert_eq!(
            ok_resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "image/webp"
        );

        let missing_resp = app
            .clone()
            .oneshot(local_get("/paintings/aic-999999.webp"))
            .await
            .unwrap();
        assert_eq!(missing_resp.status(), StatusCode::NOT_FOUND);

        let bad_resp = app
            .oneshot(local_get("/paintings/..%2Fpostbox.db"))
            .await
            .unwrap();
        assert_eq!(bad_resp.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn png_icon_routes_serve_valid_pngs_with_expected_dimensions() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
        let app = crate::router(AppState::new(store));

        const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
        let expected = [
            ("/favicon-32.png", 32u32, 32u32),
            ("/apple-touch-icon.png", 180u32, 180u32),
            ("/icon-192.png", 192u32, 192u32),
            ("/icon-512.png", 512u32, 512u32),
            ("/icon-maskable-512.png", 512u32, 512u32),
        ];

        for (uri, expected_w, expected_h) in expected {
            let resp = app
                .clone()
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK, "status for {uri}");
            assert_eq!(
                resp.headers().get(header::CONTENT_TYPE).unwrap(),
                "image/png",
                "content-type for {uri}"
            );
            assert_eq!(
                resp.headers().get(header::X_CONTENT_TYPE_OPTIONS).unwrap(),
                "nosniff",
                "nosniff for {uri}"
            );

            let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
                .await
                .unwrap();
            assert!(bytes.len() >= 24, "PNG too short for {uri}");
            assert_eq!(&bytes[..8], PNG_SIG, "PNG signature for {uri}");
            assert_eq!(&bytes[12..16], b"IHDR", "IHDR chunk for {uri}");
            let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
            let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
            assert_eq!((width, height), (expected_w, expected_h), "dims for {uri}");
        }
    }

    #[tokio::test]
    async fn manifest_and_svg_icon_expose_monochrome_pwa_icons() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
        let app = crate::router(AppState::new(store));

        let svg_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/icon.svg")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(svg_resp.status(), StatusCode::OK);
        let svg_bytes = axum::body::to_bytes(svg_resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        let svg_text = std::str::from_utf8(&svg_bytes).unwrap();
        assert!(svg_text.contains("prefers-color-scheme: dark"));
        assert!(!svg_text.contains("#c45a2d"));

        let manifest_resp = app
            .oneshot(
                Request::builder()
                    .uri("/manifest.webmanifest")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(manifest_resp.status(), StatusCode::OK);
        let manifest_bytes = axum::body::to_bytes(manifest_resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        let manifest: serde_json::Value = serde_json::from_slice(&manifest_bytes).unwrap();
        assert_eq!(manifest["background_color"], "#fffefa");
        assert_eq!(manifest["theme_color"], "#fffefa");
        let icons = manifest["icons"].as_array().unwrap();
        assert_eq!(icons.len(), 4);
        assert!(icons
            .iter()
            .any(|i| i["src"] == "./icon-maskable-512.png" && i["purpose"] == "maskable"));
    }

    #[tokio::test]
    async fn workspace_csp_matches_the_served_first_paint_script() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
        let response = crate::router(AppState::new(store))
            .oneshot(local_get("/"))
            .await
            .unwrap();
        let (parts, body) = response.into_parts();
        let bytes = axum::body::to_bytes(body, 1024 * 1024).await.unwrap();
        let html = std::str::from_utf8(&bytes).unwrap();
        let (_, script) = html.split_once("<script>").unwrap();
        let (script, _) = script.split_once("</script>").unwrap();
        let hash = Base64::encode_string(&Sha256::digest(script.as_bytes()));
        assert_eq!(parts.headers[header::REFERRER_POLICY], "no-referrer");
        assert_eq!(
            parts.headers[header::CONTENT_SECURITY_POLICY],
            format!(
                "default-src 'self'; script-src 'self' 'sha256-{hash}'; style-src 'self' 'unsafe-inline'; \
                 img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self'; \
                 manifest-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; \
                 form-action 'self'; frame-ancestors 'none'"
            )
        );
    }

    #[test]
    fn every_script_of_the_web_app_is_served_and_counts_for_the_version() {
        let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/src");
        let mut files: Vec<_> = std::fs::read_dir(folder)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        files.sort();
        let served: Vec<_> = MODULES.iter().map(|(name, _)| *name).collect();
        assert_eq!(served, files);
    }

    /// The browser reuses a preload only for the same address, and `app.js` imports `./name.js`.
    #[tokio::test]
    async fn the_page_preloads_each_script_from_the_address_that_the_imports_resolve_to() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
        let app = crate::router(AppState::new(store));
        let page = app.clone().oneshot(local_get("/")).await.unwrap();
        let bytes = axum::body::to_bytes(page.into_body(), 1024 * 1024).await.unwrap();
        let html = std::str::from_utf8(&bytes).unwrap();
        let hrefs: Vec<_> = html
            .split("<link rel=\"modulepreload\" href=\"")
            .skip(1)
            .map(|rest| rest.split_once('"').unwrap().0)
            .collect();
        assert!(hrefs.len() > 30, "{hrefs:?}");
        let folder = format!("./ui/{}/src/", ui_version());
        for href in hrefs {
            let name = href.strip_prefix(&folder).unwrap_or_else(|| panic!("{href}"));
            assert!(MODULES.iter().any(|(known, _)| *known == name), "{href}");
            let file = app.clone().oneshot(local_get(&href[1..])).await.unwrap();
            assert_eq!(file.status(), StatusCode::OK, "{href}");
        }
    }

    #[tokio::test]
    async fn one_app_is_at_the_main_address_and_mail_has_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
        let app = crate::router(AppState::new(store));
        for (uri, files) in [
            ("/", ["src/channels.js", "channels.css", "styles.css"]),
            ("/index.html", ["src/channels.js", "channels.css", "styles.css"]),
            ("/mail", ["src/app.js", "agents.css", "styles.css"]),
        ] {
            let page = app.clone().oneshot(local_get(uri)).await.unwrap();
            assert_eq!(page.status(), StatusCode::OK, "{uri}");
            assert!(page.headers().contains_key(header::CONTENT_SECURITY_POLICY), "{uri}");
            assert_eq!(page.headers()[header::CACHE_CONTROL], "no-store", "{uri}");
            let bytes = axum::body::to_bytes(page.into_body(), 1024 * 1024).await.unwrap();
            let html = std::str::from_utf8(&bytes).unwrap();
            assert!(html.contains("<html data-session=\"none\" "), "{uri} asks for the LAN session first");
            for path in files {
                let address = format!("/ui/{}/{path}", ui_version());
                assert!(html.contains(&format!("\".{address}\"")), "{uri}: {path}");
                assert_eq!(app.clone().oneshot(local_get(&address)).await.unwrap().status(), StatusCode::OK, "{path}");
            }
            let stranger = Request::builder().uri(uri).body(Body::empty()).unwrap();
            let landing = app.clone().oneshot(stranger).await.unwrap();
            let bytes = axum::body::to_bytes(landing.into_body(), 1024 * 1024).await.unwrap();
            let html = String::from_utf8_lossy(&bytes);
            assert!(!html.contains("side-list") && !html.contains("command-palette"), "{uri} is closed to a stranger");
        }
        let moved = app.oneshot(local_get("/channels")).await.unwrap();
        assert_eq!((moved.status(), &moved.headers()[header::LOCATION]), (StatusCode::FOUND, &HeaderValue::from_static("/")));
    }

    #[tokio::test]
    async fn scripts_and_styles_are_compressed_for_a_browser_that_asks() {
        use std::io::Read;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
        let app = crate::router(AppState::new(store));
        let get = async |path: &str, encoding: Option<&str>| {
            let mut request = local_get(&format!("/ui/{}/{path}", ui_version()));
            if let Some(encoding) = encoding {
                request.headers_mut().insert(header::ACCEPT_ENCODING, encoding.parse().unwrap());
            }
            let resp = app.clone().oneshot(request).await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK, "{path}");
            let vary: Vec<_> = resp.headers().get_all(header::VARY).iter().map(|v| v.to_str().unwrap()).collect();
            assert!(["Cookie", "Accept-Encoding"].iter().all(|name| vary.join(",").contains(name)), "{vary:?}");
            let gzip = resp.headers().get(header::CONTENT_ENCODING).is_some_and(|v| v == "gzip");
            (gzip, axum::body::to_bytes(resp.into_body(), 4 << 20).await.unwrap())
        };
        for path in ["src/app.js", "styles.css", "agents.css"] {
            let (_, plain) = get(path, None).await;
            let (gzip, small) = get(path, Some("br, GZIP;q=0.8")).await;
            assert!(gzip && small.len() * 3 < plain.len(), "{path}: {} of {}", small.len(), plain.len());
            let mut text = Vec::new();
            flate2::read::GzDecoder::new(&small[..]).read_to_end(&mut text).unwrap();
            assert_eq!(text, plain, "{path}");
        }
        for refused in [None, Some("br"), Some("gzip;q=0"), Some("gzip; Q=0.0, br"), Some("gzip;q=NaN")] {
            assert!(!get("styles.css", refused).await.0, "{refused:?}");
        }
        assert!(!get("fonts/instrument-sans-latin.woff2", Some("gzip")).await.0, "a font is compressed already");
    }

    #[tokio::test]
    async fn embedded_fonts_and_shell_cache_headers_are_served() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
        let app = crate::router(AppState::new(store));

        let idx = app
            .clone()
            .oneshot(local_get("/"))
            .await
            .unwrap();
        assert_eq!(idx.status(), StatusCode::OK);
        assert_eq!(
            idx.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );

        for uri in [
            "/fonts/instrument-sans-latin.woff2",
            "/fonts/ibm-plex-mono-400-latin.woff2",
            "/fonts/ibm-plex-mono-500-latin.woff2",
        ] {
            let resp = app
                .clone()
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK, "status for {uri}");
            assert_eq!(
                resp.headers().get(header::CONTENT_TYPE).unwrap(),
                "font/woff2"
            );
            assert!(resp
                .headers()
                .get(header::CACHE_CONTROL)
                .unwrap()
                .to_str()
                .unwrap()
                .contains("immutable"));
        }
    }
}
