//! Embedded static Web PWA assets served directly from the single `postbox` binary,
//! plus validated public-domain museum watercolor images from `<data_dir>/paintings`.

use std::sync::{Arc, OnceLock};

use axum::extract::{Path as AxumPath, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use base64ct::{Base64, Encoding};
use sha2::{Digest, Sha256};

use crate::federation::{sha256_hex, AuthContext};
use crate::{AppState, ServerMode};

pub const UI_VERSION_HEADER: HeaderName = HeaderName::from_static("x-postbox-ui-version");
const UI_VERSION_PLACEHOLDER: &str = "__POSTBOX_UI_VERSION__";

const INDEX_HTML: &str = include_str!("../../../web/index.html");
const WORKSPACE_CSP: &str = include_str!("../../../web/workspace.csp");
const LANDING_HTML: &str = include_str!("../../../web/landing.html");
const FIRST_PAINT_JS: &str = include_str!("../../../web/first-paint.js");
const STYLES_CSS: &str = include_str!("../../../web/styles.css");
const AGENTS_CSS: &str = include_str!("../../../web/agents.css");
const MANIFEST_JSON: &str = include_str!("../../../web/manifest.webmanifest");
const ICON_SVG: &str = include_str!("../../../web/icon.svg");
const FAVICON_ICO: &[u8] = include_bytes!("../../../web/favicon.ico");
const FAVICON_32_PNG: &[u8] = include_bytes!("../../../web/favicon-32.png");
const APPLE_TOUCH_ICON_PNG: &[u8] = include_bytes!("../../../web/apple-touch-icon.png");
const ICON_192_PNG: &[u8] = include_bytes!("../../../web/icon-192.png");
const ICON_512_PNG: &[u8] = include_bytes!("../../../web/icon-512.png");
const ICON_MASKABLE_512_PNG: &[u8] = include_bytes!("../../../web/icon-maskable-512.png");
const SW_JS: &str = include_str!("../../../web/sw.js");

const SRC_APP_JS: &str = include_str!("../../../web/src/app.js");
const SRC_DECISIONS_JS: &str = include_str!("../../../web/src/decisions.js");
const SRC_PUSH_JS: &str = include_str!("../../../web/src/push.js");
const SRC_API_JS: &str = include_str!("../../../web/src/api.js");
const SRC_STATE_JS: &str = include_str!("../../../web/src/state.js");
const SRC_RENDERERS_JS: &str = include_str!("../../../web/src/renderers.js");
const SRC_MERMAID_JS: &str = include_str!("../../../web/src/mermaid.js");
const SRC_CALM_JS: &str = include_str!("../../../web/src/calm.js");
const SRC_CALM_PICK_JS: &str = include_str!("../../../web/src/calm-pick.js");
const SRC_PAINTINGS_JS: &str = include_str!("../../../web/src/paintings.js");
const SRC_PALETTE_JS: &str = include_str!("../../../web/src/palette.js");
const SRC_DIFF_JS: &str = include_str!("../../../web/src/diff.js");
const SRC_TAP_GUARD_JS: &str = include_str!("../../../web/src/tap-guard.js");
const SRC_ATTENTION_JS: &str = include_str!("../../../web/src/attention.js");
const SRC_AVATARS_JS: &str = include_str!("../../../web/src/avatars.js");
const SRC_FORUM_RECEIPTS_JS: &str = include_str!("../../../web/src/forum-receipts.js");
const SRC_PROFILE_PHOTOS_JS: &str = include_str!("../../../web/src/profile-photos.js");
const SRC_FORUM_DELIVERY_JS: &str = include_str!("../../../web/src/forum-delivery.js");
const SRC_FORUM_READING_JS: &str = include_str!("../../../web/src/forum-reading.js");
const SRC_AGENTS_VIEW_JS: &str = include_str!("../../../web/src/agents-view.js");
const SRC_POST_LINKS_JS: &str = include_str!("../../../web/src/post-links.js");
const SRC_THEMES_JS: &str = include_str!("../../../web/src/themes.js");
const SRC_MOTION_JS: &str = include_str!("../../../web/src/motion.js");
const SRC_PROFILE_POPOVER_JS: &str = include_str!("../../../web/src/profile-popover.js");
const SRC_UI_VERSION_JS: &str = include_str!("../../../web/src/ui-version.js");
const SRC_OVERLAY_JS: &str = include_str!("../../../web/src/overlay.js");
const SRC_ADDRESSES_JS: &str = include_str!("../../../web/src/addresses.js");
const SRC_LIBRARY_JS: &str = include_str!("../../../web/src/library.js");
const SRC_DEMO_LIBRARY_JS: &str = include_str!("../../../web/src/demo-library.js");
const SRC_LAYERS_JS: &str = include_str!("../../../web/src/layers.js");
const SRC_LIGHTBOX_JS: &str = include_str!("../../../web/src/lightbox.js");
const SRC_FILE_TEXT_JS: &str = include_str!("../../../web/src/file-text.js");
const SRC_VIEWERS_JS: &str = include_str!("../../../web/src/viewers.js");
const SRC_STAGE_JS: &str = include_str!("../../../web/src/stage.js");

/// Deterministic 16-hex fingerprint over all embedded Web UI assets.
/// Changes automatically whenever any HTML, CSS, or JS file in `web/` changes.
pub fn ui_version() -> &'static str {
    static UI_VER: OnceLock<String> = OnceLock::new();
    UI_VER.get_or_init(|| {
        let mut combined = Vec::with_capacity(256 * 1024);
        for chunk in [
            INDEX_HTML,
            WORKSPACE_CSP,
            LANDING_HTML,
            FIRST_PAINT_JS,
            STYLES_CSS,
            AGENTS_CSS,
            SRC_APP_JS,
            SRC_DECISIONS_JS,
            SRC_PUSH_JS,
            SW_JS,
            SRC_API_JS,
            SRC_STATE_JS,
            SRC_RENDERERS_JS,
            SRC_MERMAID_JS,
            SRC_CALM_JS,
            SRC_CALM_PICK_JS,
            SRC_PAINTINGS_JS,
            SRC_PALETTE_JS,
            SRC_DIFF_JS,
            SRC_TAP_GUARD_JS,
            SRC_ATTENTION_JS,
            SRC_AVATARS_JS,
            SRC_PROFILE_PHOTOS_JS,
            SRC_FORUM_READING_JS,
            SRC_FORUM_DELIVERY_JS,
            SRC_FORUM_RECEIPTS_JS,
            SRC_AGENTS_VIEW_JS,
            SRC_POST_LINKS_JS,
            SRC_THEMES_JS,
            SRC_MOTION_JS,
            SRC_PROFILE_POPOVER_JS,
            SRC_UI_VERSION_JS,
            SRC_OVERLAY_JS,
            SRC_LIGHTBOX_JS,
            SRC_FILE_TEXT_JS,
            SRC_VIEWERS_JS,
            SRC_STAGE_JS,
        ] {
            combined.extend_from_slice(chunk.as_bytes());
            combined.push(0);
        }
        let digest = sha256_hex(&combined);
        digest[..16].to_string()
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

fn rendered_index_html() -> &'static str {
    static RENDERED: OnceLock<String> = OnceLock::new();
    RENDERED.get_or_init(|| with_first_paint(INDEX_HTML).replace(UI_VERSION_PLACEHOLDER, ui_version()))
}

pub fn attach_ui_version_header(resp: &mut Response) {
    if let Ok(val) = HeaderValue::from_str(ui_version()) {
        resp.headers_mut().insert(UI_VERSION_HEADER, val);
    }
}
const FONT_INSTRUMENT_SANS: &[u8] = include_bytes!("../../../web/fonts/instrument-sans-latin.woff2");
const FONT_IBM_PLEX_MONO_400: &[u8] =
    include_bytes!("../../../web/fonts/ibm-plex-mono-400-latin.woff2");
const FONT_IBM_PLEX_MONO_500: &[u8] =
    include_bytes!("../../../web/fonts/ibm-plex-mono-500-latin.woff2");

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

fn is_web_auth_enforced(state: &AppState) -> bool {
    if state.mode == ServerMode::Hub {
        return true;
    }
    if std::env::var(postbox_store::auth_settings::ADMIN_PASSWORD_ENV)
        .ok()
        .is_some_and(|v| !v.trim().is_empty())
    {
        return true;
    }
    state
        .store
        .lock()
        .map(|st| {
            st.has_any_human_token().unwrap_or(true)
                || st.get_admin_password_hash().ok().flatten().is_some()
        })
        .unwrap_or(true)
}

fn is_web_authenticated(state: &AppState, headers: &HeaderMap) -> bool {
    matches!(
        state.federation.resolve_auth(&state.store, headers),
        Ok(AuthContext::Scoped { .. })
    )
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

async fn index_html(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let private = is_web_auth_enforced(&state);
    if private && !is_web_authenticated(&state, &headers) {
        return landing_html_response();
    }
    let mut resp = static_response(rendered_index_html(), "text/html; charset=utf-8");
    if private {
        apply_private_auth_cache_headers(&mut resp, "no-store");
    }
    resp.headers_mut()
        .insert(header::CONTENT_SECURITY_POLICY, workspace_csp().clone());
    attach_ui_version_header(&mut resp);
    resp
}

async fn styles_css(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    private_css(&state, &headers, STYLES_CSS)
}

async fn agents_css(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    private_css(&state, &headers, AGENTS_CSS)
}

fn private_css(state: &Arc<AppState>, headers: &HeaderMap, css: &'static str) -> Response {
    if is_web_auth_enforced(state) && !is_web_authenticated(state, headers) {
        return unauthorized_asset_response();
    }
    let mut resp = static_response(css, "text/css; charset=utf-8");
    apply_private_auth_cache_headers(&mut resp, "private, no-cache");
    resp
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
    let bytes = match name.as_str() {
        "instrument-sans-latin.woff2" => FONT_INSTRUMENT_SANS,
        "ibm-plex-mono-400-latin.woff2" => FONT_IBM_PLEX_MONO_400,
        "ibm-plex-mono-500-latin.woff2" => FONT_IBM_PLEX_MONO_500,
        _ => return (StatusCode::NOT_FOUND, "not found").into_response(),
    };
    immutable_bytes_response(bytes, "font/woff2")
}

async fn src_js(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(name): AxumPath<String>,
) -> Response {
    if is_web_auth_enforced(&state) && !is_web_authenticated(&state, &headers) {
        return unauthorized_asset_response();
    }
    let body = match name.as_str() {
        "app.js" => SRC_APP_JS,
        "decisions.js" => SRC_DECISIONS_JS,
        "push.js" => SRC_PUSH_JS,
        "api.js" => SRC_API_JS,
        "state.js" => SRC_STATE_JS,
        "renderers.js" => SRC_RENDERERS_JS,
        "mermaid.js" => SRC_MERMAID_JS,
        "calm.js" => SRC_CALM_JS,
        "calm-pick.js" => SRC_CALM_PICK_JS,
        "paintings.js" => SRC_PAINTINGS_JS,
        "palette.js" => SRC_PALETTE_JS,
        "diff.js" => SRC_DIFF_JS,
        "tap-guard.js" => SRC_TAP_GUARD_JS,
        "attention.js" => SRC_ATTENTION_JS,
        "avatars.js" => SRC_AVATARS_JS,
        "profile-photos.js" => SRC_PROFILE_PHOTOS_JS,
        "forum-reading.js" => SRC_FORUM_READING_JS,
        "forum-delivery.js" => SRC_FORUM_DELIVERY_JS,
        "forum-receipts.js" => SRC_FORUM_RECEIPTS_JS,
        "agents-view.js" => SRC_AGENTS_VIEW_JS,
        "post-links.js" => SRC_POST_LINKS_JS,
        "themes.js" => SRC_THEMES_JS,
        "motion.js" => SRC_MOTION_JS,
        "profile-popover.js" => SRC_PROFILE_POPOVER_JS,
        "ui-version.js" => SRC_UI_VERSION_JS,
        "overlay.js" => SRC_OVERLAY_JS,
        "addresses.js" => SRC_ADDRESSES_JS,
        "library.js" => SRC_LIBRARY_JS,
        "demo-library.js" => SRC_DEMO_LIBRARY_JS,
        "layers.js" => SRC_LAYERS_JS,
        "lightbox.js" => SRC_LIGHTBOX_JS,
        "file-text.js" => SRC_FILE_TEXT_JS,
        "viewers.js" => SRC_VIEWERS_JS,
        "stage.js" => SRC_STAGE_JS,
        _ => return (StatusCode::NOT_FOUND, "not found").into_response(),
    };
    let mut resp = static_response(body, "application/javascript; charset=utf-8");
    apply_private_auth_cache_headers(&mut resp, "private, no-cache");
    resp
}

async fn painting_webp(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(filename): AxumPath<String>,
) -> Response {
    if is_web_auth_enforced(&state) && !is_web_authenticated(&state, &headers) {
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

async fn paintings_manifest(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if is_web_auth_enforced(&state) && !is_web_authenticated(&state, &headers) {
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
        .route("/", get(index_html))
        .route("/index.html", get(index_html))
        .route("/a/{id}", get(artifact_deep_link))
        .route("/styles.css", get(styles_css))
        .route("/agents.css", get(agents_css))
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
        .route("/src/{name}", get(src_js))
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
            .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let (parts, body) = response.into_parts();
        let bytes = axum::body::to_bytes(body, 1024 * 1024).await.unwrap();
        let html = std::str::from_utf8(&bytes).unwrap();
        let (_, script) = html.split_once("<script>").unwrap();
        let (script, _) = script.split_once("</script>").unwrap();
        let hash = Base64::encode_string(&Sha256::digest(script.as_bytes()));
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

    #[tokio::test]
    async fn embedded_fonts_and_shell_cache_headers_are_served() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("postbox.db"), Config::default()).unwrap();
        let app = crate::router(AppState::new(store));

        let idx = app
            .clone()
            .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(idx.status(), StatusCode::OK);
        assert_eq!(
            idx.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-cache"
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
