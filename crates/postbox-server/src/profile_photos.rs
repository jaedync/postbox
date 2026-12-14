//! Private, revocable, server-normalized PNGs. These routes use the same auth,
//! CSRF, and write-scope middleware as forum posts.
use std::{io::Cursor, sync::Arc};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, put},
};
use postbox_core::Principal;
use postbox_store::profile_photos::PhotoChange;
use tokio::sync::Semaphore;

use crate::{AppState, federation, map_store_err};

const MAX_INPUT: usize = 1024 * 1024;
const MAX_SIDE: u32 = 512;
const MAX_PIXELS_BYTES: usize = MAX_SIDE as usize * MAX_SIDE as usize * 4;
static DECODERS: Semaphore = Semaphore::const_new(4);
type Error = (StatusCode, String);

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/me/photo", put(upload).delete(remove))
        .route("/api/profile-photos", get(index))
        .route("/api/profile-photos/{revision}", get(download))
        .layer(DefaultBodyLimit::max(MAX_INPUT))
}

fn private(body: impl IntoResponse) -> Response {
    (
        [
            (header::CACHE_CONTROL.as_str(), "private, no-store"),
            (header::X_CONTENT_TYPE_OPTIONS.as_str(), "nosniff"),
            ("cross-origin-resource-policy", "same-origin"),
        ],
        body,
    )
        .into_response()
}

fn lock_error<T>(_: T) -> Error {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        "Photo store unavailable".into(),
    )
}

async fn index(State(state): State<Arc<AppState>>) -> Result<Response, Error> {
    let photos = state
        .store
        .lock()
        .map_err(lock_error)?
        .profile_photos()
        .map_err(map_store_err)?;
    Ok(private(Json(photos)))
}

async fn download(
    State(state): State<Arc<AppState>>,
    Path(revision): Path<String>,
) -> Result<Response, Error> {
    let png = state
        .store
        .lock()
        .map_err(lock_error)?
        .profile_photo_png(&revision)
        .map_err(map_store_err)?
        .ok_or((StatusCode::NOT_FOUND, "Photo not found".into()))?;
    Ok(private(([(header::CONTENT_TYPE, "image/png")], png)))
}

fn forbidden() -> Error {
    (
        StatusCode::FORBIDDEN,
        "Photo does not match the signed-in profile".into(),
    )
}

fn change(state: &AppState, headers: &HeaderMap, change: PhotoChange) -> Result<Response, Error> {
    // Resolve the token again after decoding. The peer header can only select a
    // registered identity inside this token's namespace, never an arbitrary handle.
    let mut actor = state
        .authenticate_headers(headers)
        .map_err(|s| (s, "Unauthorized".into()))?;
    if let Principal::Agent { id } = &mut actor {
        if id.contains("::") || id.trim() != id {
            return Err(forbidden());
        }
        if let Some(raw) = headers.get("x-postbox-peer") {
            let peer = raw.to_str().map_err(|_| forbidden())?.trim();
            let key = federation::resolve_peer_effective_key(state, peer).ok_or_else(forbidden)?;
            if key != format!("{id}::{peer}") && !(peer == id && key == *id) {
                return Err(forbidden());
            }
            *id = key;
        }
    }
    let expected = headers
        .get("x-postbox-photo-for")
        .map(|value| value.to_str())
        .transpose()
        .map_err(|_| forbidden())?;
    let result = state
        .store
        .lock()
        .map_err(lock_error)?
        .change_profile_photo(&actor, expected, change)
        .map_err(map_store_err)?
        .ok_or_else(forbidden)?;
    Ok(private(Json(result)))
}

async fn remove(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Result<Response, Error> {
    change(&state, &headers, PhotoChange::Remove)
}

async fn upload(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Response, Error> {
    if !headers
        .get(header::CONTENT_TYPE)
        .is_some_and(|v| v == "image/png")
    {
        return Err((StatusCode::UNSUPPORTED_MEDIA_TYPE, "Use image/png".into()));
    }
    let permit = DECODERS
        .try_acquire()
        .map_err(|_| (StatusCode::TOO_MANY_REQUESTS, "Try again later".into()))?;
    let png = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        normalize(&bytes)
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Photo processing failed".into(),
        )
    })??;
    change(&state, &headers, PhotoChange::Set(png))
}

fn invalid<T>(_: T) -> Error {
    (
        StatusCode::BAD_REQUEST,
        format!("Use a square, static PNG up to {MAX_SIDE} pixels wide"),
    )
}

fn normalize(bytes: &[u8]) -> Result<Vec<u8>, Error> {
    let mut input = Cursor::new(bytes);
    let mut decoder = png::Decoder::new_with_limits(
        &mut input,
        png::Limits {
            bytes: 2 * MAX_PIXELS_BYTES,
        },
    );
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let header = decoder.read_header_info().map_err(invalid)?;
    if header.width != header.height || !(1..=MAX_SIDE).contains(&header.width) {
        return Err(invalid(()));
    }
    let mut reader = decoder.read_info().map_err(invalid)?;
    if reader.info().animation_control.is_some() {
        return Err(invalid(()));
    }
    let size = reader
        .output_buffer_size()
        .filter(|&n| n <= MAX_PIXELS_BYTES)
        .ok_or_else(|| invalid(()))?;
    let mut pixels = vec![0; size];
    let frame = reader.next_frame(&mut pixels).map_err(invalid)?;
    reader.finish().map_err(invalid)?;
    if input.position() != bytes.len() as u64 {
        return Err(invalid(()));
    }
    // Encode only pixels. Do not copy ancillary chunks, comments, EXIF or profiles.
    let mut result = Vec::new();
    let mut encoder = png::Encoder::new(&mut result, frame.width, frame.height);
    encoder.set_color(frame.color_type);
    encoder.set_depth(frame.bit_depth);
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder.write_header().map_err(invalid)?;
    writer
        .write_image_data(&pixels[..frame.buffer_size()])
        .map_err(invalid)?;
    writer.finish().map_err(invalid)?;
    Ok(result)
}
