//! Accept embedded raster images without enabling data URLs for links or videos.

use base64::{Engine, engine::general_purpose::STANDARD};

// Axum's default limit for the entire JSON publish request. Bound the encoded
// source before allocating a decode buffer. Also enforced by web/src/renderers.js.
const MAX_DATA_IMAGE_BYTES: usize = 2 * 1024 * 1024;

pub(crate) fn is_safe_data_image(raw: &str) -> bool {
    if raw.len() > MAX_DATA_IMAGE_BYTES {
        return false;
    }
    let Some((header, payload)) = raw.split_once(',') else {
        return false;
    };
    let supported = [
        "data:image/png;base64",
        "data:image/jpeg;base64",
        "data:image/webp;base64",
        "data:image/gif;base64",
    ]
    .iter()
    .any(|mime| header.eq_ignore_ascii_case(mime));
    supported && !payload.is_empty() && STANDARD.decode(payload).is_ok()
}

pub(crate) fn is_safe_image_src(raw: &str) -> bool {
    is_safe_data_image(raw) || is_safe_media_url(raw)
}

/// Validate that a media URL uses only `http://`, `https://`, or a safe relative `/...` path.
/// Rejects empty strings, control chars, protocol-relative `//` or `/\`, `javascript:`, `data:`, `file:`, etc.
pub fn is_safe_media_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    let relative =
        trimmed.starts_with('/') && !trimmed.starts_with("//") && !trimmed.starts_with("/\\");
    let http = ["https://", "http://"].iter().any(|scheme| {
        trimmed.len() > scheme.len()
            && trimmed
                .get(..scheme.len())
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case(scheme))
    });
    (relative || http) && !trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
}
