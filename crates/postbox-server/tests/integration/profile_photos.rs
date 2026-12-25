//! Exercise the real router and durable store, not a mock identity resolver.
use axum::body::{Body, to_bytes};
use axum::http::{HeaderMap, Request, StatusCode, header};
use postbox_core::Config;
use postbox_server::{AppState, router};
use postbox_store::Store;
use serde_json::{Value, json};
use tower::ServiceExt;

const PHOTO: &[u8] = include_bytes!("../../../../web/favicon-32.png");
const MINE: &str = "/api/me/photo";
const PHOTOS: &str = "/api/profile-photos";

fn token(store: &mut Store, scope: &str, id: &str) -> String {
    store.issue_scoped_token(scope, id, "test", 1).unwrap().1
}

struct Reply(StatusCode, HeaderMap, Vec<u8>);

impl Reply {
    fn json(&self) -> Value {
        assert_eq!(self.0, StatusCode::OK);
        serde_json::from_slice(&self.2).unwrap()
    }
}

async fn request(
    app: &axum::Router,
    method: &str,
    url: &str,
    auth: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> Reply {
    let mut req = Request::builder().method(method).uri(url);
    if !auth.is_empty() {
        req = req.header(header::AUTHORIZATION, format!("Bearer {auth}"));
    }
    for &(name, value) in headers {
        req = req.header(name, value);
    }
    let res = app
        .clone()
        .oneshot(req.body(Body::from(body.to_vec())).unwrap())
        .await
        .unwrap();
    let (parts, body) = res.into_parts();
    Reply(
        parts.status,
        parts.headers,
        to_bytes(body, 2_000_000).await.unwrap().to_vec(),
    )
}

async fn put(app: &axum::Router, auth: &str, png: &[u8]) -> Reply {
    request(
        app,
        "PUT",
        MINE,
        auth,
        &[("content-type", "image/png")],
        png,
    )
    .await
}

async fn get(app: &axum::Router, url: &str, auth: &str) -> Reply {
    request(app, "GET", url, auth, &[], &[]).await
}

#[tokio::test]
async fn private_round_trip_survives_restart_and_invalidates_previous_revisions() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let mut store = Store::open(&path, Config::default()).unwrap();
    let human = token(&mut store, "human", "owner");
    let agent = token(&mut store, "agent", "agent-beta");
    let app = router(AppState::new(store));
    assert_eq!(get(&app, PHOTOS, "").await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(get(&app, PHOTOS, &human).await.json(), json!([]));
    let saved = put(&app, &human, PHOTO).await.json();
    assert_eq!(saved["via"], "human");
    assert_eq!(saved["handle"], "owner");
    let url = format!("{PHOTOS}/{}", saved["revision"].as_str().unwrap());
    drop(app);
    let app = router(AppState::new(
        Store::open(&path, Config::default()).unwrap(),
    ));
    assert_eq!(get(&app, &url, "").await.0, StatusCode::UNAUTHORIZED);
    let entries = get(&app, PHOTOS, &agent).await;
    assert_eq!(entries.json(), json!([saved]));
    assert_eq!(entries.1["cache-control"], "private, no-store");
    let img = get(&app, &url, &agent).await;
    assert_eq!(img.0, StatusCode::OK);
    assert_eq!(img.1["content-type"], "image/png");
    assert_eq!(img.1["cache-control"], "private, no-store");
    assert_eq!(img.1["x-content-type-options"], "nosniff");
    assert_eq!(img.1["cross-origin-resource-policy"], "same-origin");
    assert!(img.2.starts_with(&PHOTO[..8]));
    let next = put(&app, &human, PHOTO).await.json();
    assert_ne!(next["revision"], saved["revision"]);
    assert_eq!(get(&app, &url, &agent).await.0, StatusCode::NOT_FOUND);
    for _ in 0..2 {
        assert_eq!(
            request(&app, "DELETE", MINE, &human, &[], &[]).await.json(),
            json!({"via":"human", "handle":"owner", "revision":null})
        );
    }
    let url = format!("{PHOTOS}/{}", next["revision"].as_str().unwrap());
    assert_eq!(get(&app, &url, &human).await.0, StatusCode::NOT_FOUND);
    assert_eq!(get(&app, PHOTOS, &human).await.json(), json!([]));
}

#[tokio::test]
async fn authority_comes_only_from_the_token_and_an_owned_peer_not_from_display_names() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = token(&mut store, "human", "owner");
    let agent = token(&mut store, "agent", "agent-beta");
    let other = token(&mut store, "agent", "agent-other");
    let colliding = token(&mut store, "agent", "owner");
    let read = token(&mut store, "read", "agent-beta");
    let keep = token(&mut store, "keep", "agent-beta");
    let app = router(AppState::new(store));
    for (auth, expected) in [
        ("", StatusCode::UNAUTHORIZED),
        (&read, StatusCode::FORBIDDEN),
        (&keep, StatusCode::FORBIDDEN),
    ] {
        assert_eq!(put(&app, auth, PHOTO).await.0, expected);
        assert_eq!(
            request(&app, "DELETE", MINE, auth, &[], &[]).await.0,
            expected
        );
    }
    let cookie = format!("postbox_session={human}");
    assert_eq!(
        request(
            &app,
            "PUT",
            MINE,
            "",
            &[("content-type", "image/png"), ("cookie", &cookie)],
            PHOTO
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let owner = request(
        &app,
        "PUT",
        MINE,
        "",
        &[
            ("content-type", "image/png"),
            ("cookie", &cookie),
            ("sec-fetch-site", "same-origin"),
        ],
        PHOTO,
    )
    .await
    .json();
    assert_eq!(put(&app, &colliding, PHOTO).await.0, StatusCode::FORBIDDEN);
    let guard = [("x-postbox-photo-for", "human:owner")];
    assert_eq!(
        request(&app, "DELETE", MINE, &agent, &guard, &[]).await.0,
        StatusCode::FORBIDDEN
    );
    let me = get(&app, "/api/me", &agent).await.json();
    let agent_photo = request(
        &app,
        "PUT",
        "/api/me/photo?handle=owner&via=human",
        &agent,
        &[("content-type", "image/png"), ("x-postbox-name", "owner")],
        PHOTO,
    )
    .await
    .json();
    assert_eq!(agent_photo["via"], "agent");
    assert_eq!(agent_photo["handle"], me["handle"]);
    assert_ne!(agent_photo["handle"], owner["handle"]);
    let peer = "writer@station";
    let registration = request(
        &app,
        "POST",
        "/api/peers/register",
        &agent,
        &[("content-type", "application/json")],
        json!({"peer":peer}).to_string().as_bytes(),
    )
    .await
    .json();
    let headers = [("content-type", "image/png"), ("x-postbox-peer", peer)];
    assert_eq!(
        request(&app, "PUT", MINE, &other, &headers, PHOTO).await.0,
        StatusCode::FORBIDDEN
    );
    let third = request(&app, "PUT", MINE, &agent, &headers, PHOTO)
        .await
        .json();
    assert_eq!(third["handle"], registration["handle"]);
    let entries = get(&app, PHOTOS, &read).await.json();
    assert_eq!(entries.as_array().unwrap().len(), 3);
    assert!(entries.as_array().unwrap().contains(&owner));
    assert!(entries.as_array().unwrap().contains(&agent_photo));
}

fn fixture(width: u32, height: u32, animated: bool) -> Vec<u8> {
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder
        .add_text_chunk("Comment".into(), "Discard this metadata".into())
        .unwrap();
    if animated {
        encoder.set_animated(1, 0).unwrap();
    }
    let mut writer = encoder.write_header().unwrap();
    writer
        .write_image_data(&vec![123; (width * height * 4) as usize])
        .unwrap();
    writer.finish().unwrap();
    out
}

#[tokio::test]
async fn rejected_images_leave_the_previous_photo_intact() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let human = token(&mut store, "human", "owner");
    let app = router(AppState::new(store));
    let tagged_image = fixture(512, 512, false);
    assert!(tagged_image.windows(4).any(|s| s == b"tEXt"));
    let saved = put(&app, &human, &tagged_image).await.json();
    let url = format!("{PHOTOS}/{}", saved["revision"].as_str().unwrap());
    let clean = get(&app, &url, &human).await;
    assert!(!clean.2.windows(4).any(|s| s == b"tEXt"));
    let mut decoder = png::Decoder::new(std::io::Cursor::new(clean.2))
        .read_info()
        .unwrap();
    let mut rgba = vec![0; 512 * 512 * 4];
    decoder.next_frame(&mut rgba).unwrap();
    assert!(rgba.iter().all(|&v| v == 123));
    for bytes in [
        &fixture(513, 513, false),
        &fixture(16, 32, false),
        &fixture(32, 32, true),
        b"<svg onload='alert(1)'/>".as_slice(),
        b"",
        &PHOTO[..26],
        &[PHOTO, b"<script>"].concat(),
    ] {
        assert_eq!(put(&app, &human, bytes).await.0, StatusCode::BAD_REQUEST);
    }
    assert_eq!(
        put(&app, &human, &vec![0; 1024 * 1024 + 1]).await.0,
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert_eq!(
        request(
            &app,
            "PUT",
            MINE,
            &human,
            &[("content-type", "image/svg+xml")],
            PHOTO
        )
        .await
        .0,
        StatusCode::UNSUPPORTED_MEDIA_TYPE
    );
    assert_eq!(get(&app, PHOTOS, &human).await.json(), json!([saved]));
}

#[tokio::test]
async fn generated_write_sequences_keep_only_the_latest_revision_of_each_principal() {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    let users = [
        token(&mut store, "human", "owner"),
        token(&mut store, "agent", "reviewer"),
    ];
    let app = router(AppState::new(store));
    let mut expected = [Value::Null, Value::Null];
    let mut seed = 926_u32;
    for _ in 0..96 {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        let actor = (seed >> 31) as usize;
        let token = &users[actor];
        let old = expected[actor].clone();
        match (seed >> 8) % 4 {
            0 => {
                request(&app, "DELETE", MINE, token, &[], &[]).await.json();
                expected[actor] = Value::Null;
            }
            1 => {
                let end = (seed as usize) % PHOTO.len();
                assert_eq!(
                    put(&app, token, &PHOTO[..end]).await.0,
                    StatusCode::BAD_REQUEST
                );
            }
            _ => expected[actor] = put(&app, token, PHOTO).await.json(),
        }
        if old != expected[actor]
            && let Some(revision) = old["revision"].as_str()
        {
            assert_eq!(
                get(&app, &format!("{PHOTOS}/{revision}"), token).await.0,
                StatusCode::NOT_FOUND
            );
        }
        let index = get(&app, PHOTOS, token).await.json();
        let actual = index.as_array().unwrap();
        assert_eq!(
            actual.len(),
            expected.iter().filter(|p| !p.is_null()).count()
        );
        assert!(actual.iter().all(|p| expected.contains(p)));
    }
}
