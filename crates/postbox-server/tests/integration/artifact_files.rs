//! Publish and serve files: views, capability links, ranges, policy headers and archives.


use axum::http::StatusCode;
use crate::file_support::{base, id, Hub};
use postbox_artifacts::content_hash_hex;
use serde_json::{json, Value};

const PAGE: &[u8] = b"<!doctype html><title>T</title><script src=\"js/app.mjs\"></script>";

async fn site(hub: &Hub) -> Value {
    hub.publish(
        &[("index.html", PAGE), ("js/app.mjs", b"export {}"), ("docs/index.html", b"docs"), ("a b/\u{fc}.txt", b"text")],
        json!({}),
    )
    .await
}

#[tokio::test]
async fn publish_answers_with_a_view_that_every_read_repeats() {
    let hub = Hub::new();
    let created = site(&hub).await;
    let view = &created["view"];
    assert_eq!(
        (&view["viewer"], &view["entry"], &view["file_count"], &view["poster_url"]),
        (&json!("page"), &json!("index.html"), &json!(4), &Value::Null)
    );
    assert_eq!(view["total_bytes"], PAGE.len() + 9 + 4 + 4);
    assert_eq!(view["files"][3], json!({
        "path": "js/app.mjs", "size": 9, "mime": "text/javascript; charset=utf-8", "viewer": "text"
    }));
    assert_eq!(created["artifact"]["kind"], "files");
    let expires = view["expires_at"].as_u64().unwrap();
    assert_eq!(expires % 3600, 0);

    let got = hub.api("GET", &format!("/api/artifacts/{}", id(&created)), &hub.reader, "").await.json();
    assert_eq!(&got["view"], view);
    let list = hub.api("GET", "/api/artifacts?kind=files", &hub.reader, "").await.json();
    let mut item = view.clone();
    item.as_object_mut().unwrap().remove("files");
    assert_eq!(list["artifacts"][0]["view"], item);
    assert_eq!(list["artifacts"][0]["kind"], "files");
    let none = hub.api("GET", "/api/artifacts?kind=markdown", &hub.reader, "").await.json();
    assert_eq!(none["artifacts"], json!([]));

    for (path, bytes) in [("index.html", PAGE), ("", PAGE), ("docs/", b"docs"), ("a%20b/%C3%BC.txt", b"text")] {
        let reply = hub.open(&format!("{}{path}", base(&created)), &[]).await;
        assert_eq!((reply.status, reply.bytes.as_slice()), (StatusCode::OK, bytes), "{path}");
    }
    let redirect = hub.open(&format!("{}docs", base(&created)), &[]).await;
    assert_eq!(redirect.status, StatusCode::TEMPORARY_REDIRECT);
    assert_eq!(redirect.header("location"), format!("{}docs/", base(&created)));
}

#[tokio::test]
async fn viewers_follow_the_entry() {
    let hub = Hub::new();
    for (files, extra, viewer, entry) in [
        (vec!["m.glb"], json!({}), "model", json!("m.glb")),
        (vec!["a.png", "b.png"], json!({}), "folder", Value::Null),
        (vec!["a.png", "b.png"], json!({ "entry": "b.png" }), "image", json!("b.png")),
        (vec!["report.html", "x.css"], json!({}), "page", json!("report.html")),
        (vec!["report.html", "x.css"], json!({ "kind": "html" }), "page", json!("report.html")),
        (vec!["v.mov"], json!({}), "video", json!("v.mov")),
        (vec!["x.bin"], json!({}), "download", json!("x.bin")),
    ] {
        let list: Vec<(&str, &[u8])> = files.iter().map(|f| (*f, b"x".as_slice())).collect();
        let created = hub.publish(&list, extra).await;
        assert_eq!((&created["view"]["viewer"], &created["view"]["entry"]), (&json!(viewer), &entry), "{files:?}");
    }
}

#[tokio::test]
async fn ranges_and_conditions_follow_the_rfc() {
    let hub = Hub::new();
    let data: Vec<u8> = (0..=255u8).cycle().take(300_000).collect();
    let created = hub.publish(&[("clip.mp4", &data)], json!({})).await;
    let url = format!("{}clip.mp4", base(&created));
    let etag = format!("\"{}\"", content_hash_hex(&data));

    let full = hub.open(&url, &[]).await;
    assert_eq!((full.status, full.bytes == data), (StatusCode::OK, true));
    for (name, value) in [
        ("content-type", "video/mp4"),
        ("accept-ranges", "bytes"),
        ("content-length", "300000"),
        ("etag", etag.as_str()),
        ("cache-control", "private, max-age=43200, immutable"),
        ("x-content-type-options", "nosniff"),
        ("access-control-allow-origin", "*"),
        ("access-control-expose-headers", "Accept-Ranges, Content-Length, Content-Range, ETag"),
        ("cross-origin-resource-policy", "cross-origin"),
        ("referrer-policy", "no-referrer"),
    ] {
        assert_eq!(full.header(name), value, "{name}");
    }
    // Safari asks for two bytes first, and plays only after this exact answer.
    for (range, start, end) in [
        ("bytes=0-1", 0, 2), ("bytes=0-", 0, 300_000), ("bytes=299999-", 299_999, 300_000),
        ("bytes=-5", 299_995, 300_000), ("bytes=131071-131073", 131_071, 131_074),
        ("bytes=200000-999999", 200_000, 300_000),
    ] {
        let reply = hub.open(&url, &[("range", range)]).await;
        assert_eq!(reply.status, StatusCode::PARTIAL_CONTENT, "{range}");
        assert_eq!(reply.header("content-range"), format!("bytes {start}-{}/300000", end - 1));
        assert_eq!(reply.header("content-length"), (end - start).to_string());
        assert!(reply.bytes == data[start..end], "{range}");
    }
    let over = hub.open(&url, &[("range", "bytes=300000-")]).await;
    assert_eq!((over.status, over.header("content-range")), (StatusCode::RANGE_NOT_SATISFIABLE, "bytes */300000"));
    let stale = hub.open(&url, &[("range", "bytes=0-1"), ("if-range", "\"old\"")]).await;
    assert_eq!((stale.status, stale.bytes.len()), (StatusCode::OK, 300_000));
    let fresh = hub.open(&url, &[("range", "bytes=0-1"), ("if-range", &etag)]).await;
    assert_eq!(fresh.status, StatusCode::PARTIAL_CONTENT);
    let cached = hub.open(&url, &[("if-none-match", &etag)]).await;
    assert_eq!((cached.status, cached.bytes.len()), (StatusCode::NOT_MODIFIED, 0));
    let head = hub.request("HEAD", &url, &[]).await;
    assert_eq!((head.status, head.header("content-length"), head.bytes.len()), (StatusCode::OK, "300000", 0));
    let options = hub.request("OPTIONS", &url, &[("origin", "null")]).await;
    assert_eq!(options.status, StatusCode::NO_CONTENT);
    assert!(options.header("access-control-allow-headers").contains("Range"));

    let empty = hub.publish(&[("empty.txt", b"")], json!({})).await;
    let reply = hub.open(&format!("{}empty.txt", base(&empty)), &[]).await;
    assert_eq!((reply.status, reply.header("content-length")), (StatusCode::OK, "0"));
}

#[tokio::test]
async fn a_changed_expired_or_foreign_link_opens_nothing() {
    let hub = Hub::new();
    let created = site(&hub).await;
    let other = hub.publish(&[("index.html", b"other")], json!({})).await;
    let artifact = id(&created);
    let cap = base(&created).trim_matches('/').strip_prefix("a/").unwrap().to_string();
    let parts: Vec<&str> = cap.split('.').collect();
    let foreign_mac = base(&other).trim_end_matches('/').rsplit('.').next().unwrap().to_string();
    for bad in [
        format!("{}.2.{}.{}", parts[0], parts[2], parts[3]),
        format!("{}.{}.{}.{}", id(&other), parts[1], parts[2], parts[3]),
        format!("{}.{}.{}.{foreign_mac}", parts[0], parts[1], parts[2]),
        format!("{}.{}.99999999999.{}", parts[0], parts[1], parts[3]),
        format!("{}.{}.{}.", parts[0], parts[1], parts[2]),
        artifact.clone(),
        "x".into(),
    ] {
        let reply = hub.open(&format!("/a/{bad}/index.html"), &[]).await;
        assert_eq!(reply.status, StatusCode::NOT_FOUND, "{bad}");
        assert_eq!(reply.header("cache-control"), "no-store");
        assert!(reply.header("content-security-policy").starts_with("sandbox "));
    }
    let (expired, _) = hub.state.links.sign(&artifact, 1, 0).unwrap();
    assert_eq!(hub.open(&format!("/a/{expired}/index.html"), &[]).await.status, StatusCode::GONE);
    // A correct signature for a revision that does not exist.
    let (future, _) = hub.state.links.sign(&artifact, 9, postbox_server::now_secs()).unwrap();
    assert_eq!(hub.open(&format!("/a/{future}/index.html"), &[]).await.status, StatusCode::NOT_FOUND);

    let page = format!("{}index.html", base(&created));
    hub.api("POST", &format!("/api/artifacts/{artifact}/trash"), &hub.human, "").await;
    assert_eq!(hub.open(&page, &[]).await.status, StatusCode::NOT_FOUND);
    hub.api("POST", &format!("/api/artifacts/{artifact}/restore"), &hub.human, "").await;
    assert_eq!(hub.open(&page, &[]).await.status, StatusCode::OK);
    hub.api("DELETE", &format!("/api/artifacts/{artifact}?now=1"), &hub.human, "").await;
    assert_eq!(hub.open(&page, &[]).await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn no_path_leaves_the_file_list() {
    let hub = Hub::new();
    let created = site(&hub).await;
    std::fs::write(hub.dir.path().join("secret.txt"), "secret").unwrap();
    for path in [
        "../secret.txt", "%2e%2e/secret.txt", "..%2fsecret.txt", "%2e%2e%2f%2e%2e%2fsecret.txt",
        "docs/../index.html", "docs/%2e%2e/index.html", "..%5csecret.txt", "%252e%252e/secret.txt",
        "/etc/passwd", "%2fetc%2fpasswd", "index.html%00", "index.html/", "./index.html", "js",
        "~nothing", "artifact-link.key", "INDEX.HTML",
    ] {
        let reply = hub.open(&format!("{}{path}", base(&created)), &[]).await;
        assert!(reply.status.is_client_error(), "{path}: {}", reply.status);
    }
    for path in ["../a", "/a", "a/../b", "~poster", "a//b", "a\\b", ""] {
        let reply = hub.try_publish(&[(path, b"x")], json!({})).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{path}");
    }
    let reply = hub.api("PUT", "/api/drop/..%2Fx.txt", &hub.agent, "x").await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn lan_proxy_sets_https_frame_ancestors_for_artifacts_and_viewers() {
    use axum::body::Body;
    use axum::extract::ConnectInfo;
    use axum::http::Request;
    use postbox_server::{AppState, ServerMode, lan_access::LanPolicy};
    use std::net::SocketAddr;

    let hub = Hub::with_state(|store| {
        let policy = LanPolicy::parse(Some("172.21.0.2"), Some("postbox.example.com")).unwrap();
        AppState::new_with_lan_policy(store, ServerMode::Hub, None, true, policy)
    });
    let url = format!("{}index.html", base(&site(&hub).await));
    for path in [url.as_str(), "/viewer/pdf.html", "/viewer/model.html"] {
        for (peer, scheme) in [(2, "https"), (3, "http")] {
            let request = Request::builder().uri(path)
                .extension(ConnectInfo(SocketAddr::from(([172, 21, 0, peer], 50123))))
                .header("host", "postbox.example.com")
                .header("x-forwarded-for", "100.64.0.10")
                .header("x-forwarded-proto", "https")
                .body(Body::empty()).unwrap();
            let reply = hub.send(request).await;
            assert_eq!(reply.status, StatusCode::OK);
            let expected = format!("frame-ancestors {scheme}://postbox.example.com");
            assert!(reply.header("content-security-policy").ends_with(&expected), "{expected}");
        }
    }
}

#[tokio::test]
async fn policy_uses_the_validated_host_of_the_request() {
    let hub = Hub::new();
    let created = site(&hub).await;
    let url = format!("{}index.html", base(&created));
    let folder = |origin: &str| format!("{origin}{}", base(&created));
    let reply = hub.open(&url, &[("host", "Hub.Example:8443"), ("x-forwarded-proto", "https")]).await;
    let csp = reply.header("content-security-policy");
    assert!(csp.starts_with("sandbox allow-scripts "));
    assert!(!csp.contains("allow-same-origin") && !csp.contains("'self'"));
    assert!(csp.contains(&format!("script-src {} ", folder("https://hub.example:8443"))));
    assert!(csp.ends_with("frame-ancestors https://hub.example:8443"));
    let plain = hub.open(&url, &[]).await;
    assert!(plain.header("content-security-policy").ends_with("frame-ancestors http://hub.example"));
    for bad in ["evil.example; script-src *", "a b", "*", "a,b", "a/b", "'self'"] {
        let reply = hub.open(&url, &[("host", bad)]).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{bad}");
        assert_eq!(reply.header("content-security-policy"), "");
    }
    let reply = hub.open("/a/x%3B%20script-src%20*/y", &[]).await;
    assert!(!reply.header("content-security-policy").contains("script-src *"));
    let pdf = hub.publish(&[("d.pdf", b"%PDF-1.7")], json!({})).await;
    let reply = hub.open(&format!("{}d.pdf", base(&pdf)), &[]).await;
    assert!(reply.header("content-security-policy").starts_with("sandbox; default-src 'none'; "));
    assert_eq!(reply.header("content-type"), "application/pdf");
}

#[tokio::test]
async fn inline_html_and_markdown_get_views_and_links() {
    let hub = Hub::new();
    let raw = "<h1>Raw \u{e9}</h1><script>alert(1)</script>";
    let html = hub.publish(&[], json!({ "kind": "html", "body": raw })).await;
    assert_eq!(html["view"]["entry"], "index.html");
    assert_eq!((&html["view"]["file_count"], &html["view"]["total_bytes"]), (&json!(1), &json!(raw.len())));
    let page = hub.open(&format!("{}index.html", base(&html)), &[("range", "bytes=0-3")]).await;
    assert_eq!((page.status, page.bytes.as_slice()), (StatusCode::PARTIAL_CONTENT, b"<!do".as_slice()));
    let page = hub.open(&base(&html), &[]).await;
    let text = String::from_utf8(page.bytes).unwrap();
    assert!(text.contains(&format!("<body>\n{raw}\n</body>")), "a fragment gets a document around it: {text}");
    let own = "<!doctype html><title>Own</title><p>As sent";
    let full = hub.publish(&[], json!({ "kind": "html", "body": own })).await;
    assert_eq!(hub.open(&base(&full), &[]).await.bytes, own.as_bytes());
    let download = hub.open(&format!("{}~download", base(&html)), &[]).await;
    assert!(download.header("content-disposition").contains("bundle.html"));
    let clash = hub.try_publish(&[("index.html", b"x")], json!({ "kind": "html", "body": raw })).await;
    assert_eq!(clash.status, StatusCode::BAD_REQUEST);

    let plain = hub.publish(&[], json!({ "kind": "markdown", "body": "# Plain" })).await;
    assert_eq!(plain["view"], Value::Null);
    let source = "![shot](img/a.png)\n\n[data](data.csv) [out](other.csv)";
    let md = hub
        .publish(&[("img/a.png", b"png"), ("data.csv", b"a,b")], json!({ "kind": "markdown", "body": source }))
        .await;
    let artifact = id(&md);
    assert_eq!((&md["view"]["viewer"], &md["view"]["entry"]), (&json!("markdown"), &Value::Null));
    let got = hub.api("GET", &format!("/api/artifacts/{artifact}"), &hub.human, "").await.json();
    let rendered = got["revision"]["rendered_html"].as_str().unwrap();
    assert!(rendered.contains(&format!("src=\"{}img/a.png\"", base(&md))), "{rendered}");
    assert!(rendered.contains(&format!("href=\"{}data.csv\"", base(&md))));
    assert!(rendered.contains("href=\"other.csv\""));
    let stored: String = rusqlite_value(&hub, "SELECT rendered_html FROM artifact_revisions WHERE artifact_id = ?1", &artifact);
    assert!(!stored.contains("/a/"), "a link must never enter the database: {stored}");
}

fn rusqlite_value(hub: &Hub, sql: &str, id: &str) -> String {
    let db = postbox_store::rusqlite::Connection::open(hub.dir.path().join("postbox.db")).unwrap();
    db.query_row(sql, [id], |r| r.get(0)).unwrap()
}

#[tokio::test]
async fn documents_change_their_kind_and_other_kinds_do_not() {
    let hub = Hub::new();
    let first = hub.publish(&[], json!({ "kind": "markdown", "body": "# One" })).await;
    let artifact = id(&first);
    let update = |extra: Value| {
        let mut body = extra;
        body["artifact_id"] = json!(artifact);
        body
    };
    let second = hub.publish(&[("m.glb", b"glTF\0")], update(json!({}))).await;
    assert_eq!((&second["artifact"]["kind"], &second["artifact"]["current_rev"]), (&json!("files"), &json!(2)));
    hub.publish(&[], update(json!({ "kind": "html", "body": "<p>3" }))).await;
    let revisions = hub.api("GET", &format!("/api/artifacts/{artifact}/revisions"), &hub.human, "").await.json();
    let kinds: Vec<_> = revisions["revisions"].as_array().unwrap().iter().map(|r| r["kind"].clone()).collect();
    assert_eq!(kinds, [json!("markdown"), json!("files"), json!("html")]);
    let old = hub.api("GET", &format!("/api/artifacts/{artifact}?rev=2"), &hub.human, "").await.json();
    assert_eq!((&old["view"]["viewer"], &old["artifact"]["kind"]), (&json!("model"), &json!("html")));
    assert_eq!(hub.open(&format!("{}m.glb", base(&old)), &[]).await.bytes, b"glTF\0");

    let form = json!({ "kind": "form", "payload": { "fields": [{ "id": "go", "type": "confirm", "label": "Go?" }] } });
    let reply = hub.try_publish(&[], update(form.clone())).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST);
    let form = hub.publish(&[], form).await;
    let reply = hub.try_publish(&[("a.txt", b"x")], json!({ "artifact_id": id(&form) })).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn scanner_names_the_file_and_line() {
    let hub = Hub::new();
    let token = format!("line one\nkey {}{}\n", "ghp_", "1234567890abcdefghijklmnopqrstuvwxyz");
    for path in ["src/config.yaml", "noextension", "fake.png"] {
        let reply = hub.try_publish(&[("ok.txt", b"fine"), (path, token.as_bytes())], json!({})).await;
        assert_eq!(reply.status, StatusCode::UNPROCESSABLE_ENTITY, "{path}");
        let finding = &reply.json()["findings"][0];
        assert_eq!((&finding["file"], &finding["line"], &finding["rule"]), (&json!(path), &json!(2), &json!("github-token")));
        assert!(!finding["snippet"].as_str().unwrap().contains("567890"));
    }
    let address = b"see 192.168.7.7";
    let private = hub.publish(&[("notes.txt", address)], json!({})).await;
    assert_eq!(private["warnings"][0]["file"], "notes.txt");
    let public = hub.try_publish(&[("notes.txt", address)], json!({ "private": false })).await;
    assert_eq!((public.status, &public.json()["code"]), (StatusCode::UNPROCESSABLE_ENTITY, &json!("private_infra_detected")));
    let secret_path = format!("{}{}.txt", "ghp_", "1234567890abcdefghijklmnopqrstuvwxyz");
    assert_eq!(hub.try_publish(&[(&secret_path, b"x")], json!({})).await.status, StatusCode::UNPROCESSABLE_ENTITY);
}

fn utf16(text: &str, unit: fn(u16) -> [u8; 2]) -> Vec<u8> {
    text.encode_utf16().flat_map(unit).collect()
}

#[tokio::test]
async fn scanner_reads_other_encodings_and_binary_data() {
    let hub = Hub::new();
    let token = format!("{}{}", "ghp_", "1234567890abcdefghijklmnopqrstuvwxyz");
    let text = format!("notes \u{2014} caf\u{e9}\nkey {token}\n");
    let latin1 = [b"caf\xe9 notes\nkey ".as_slice(), token.as_bytes()].concat();
    let binary = [b"glTF\0\x01\x02\xff\n".as_slice(), token.as_bytes(), b"\0\xfe"].concat();
    let late = [vec![0u8; 1_500_000], token.clone().into_bytes(), vec![0u8; 9]].concat();
    let samples: [(&str, Vec<u8>, usize); 7] = [
        ("latin1.txt", latin1, 2),
        ("little.txt", utf16(&text, u16::to_le_bytes), 2),
        ("big.txt", utf16(&text, u16::to_be_bytes), 2),
        ("little-mark.txt", utf16(&format!("\u{feff}{text}"), u16::to_le_bytes), 2),
        ("big-mark.txt", utf16(&format!("\u{feff}{text}"), u16::to_be_bytes), 2),
        ("model.glb", binary, 2),
        ("late.bin", late, 1),
    ];
    for (path, bytes, line) in samples {
        let reply = hub.try_publish(&[(path, &bytes)], json!({})).await;
        assert_eq!(reply.status, StatusCode::UNPROCESSABLE_ENTITY, "{path}");
        let finding = &reply.json()["findings"][0];
        assert_eq!((&finding["file"], &finding["line"], &finding["rule"]), (&json!(path), &json!(line), &json!("github-token")));
    }
}

#[tokio::test]
async fn binary_data_has_no_infra_warnings_and_utf16_text_is_searchable() {
    let hub = Hub::new();
    let binary = b"\0\x01\xff /home/builder/src 192.168.7.7 password=abcdefghij \0";
    let public = hub.publish(&[("tool.bin", binary)], json!({ "private": false })).await;
    assert_eq!(public["warnings"], json!([]));
    let words = utf16("quoll at 192.168.7.7", u16::to_le_bytes);
    let created = hub.publish(&[("words.txt", &words)], json!({})).await;
    assert_eq!(created["warnings"][0]["file"], "words.txt");
    let found = hub.api("GET", "/api/artifacts?q=quoll", &hub.human, "").await.json();
    assert_eq!(found["hits"][0]["artifact_id"], json!(id(&created)));
}

#[tokio::test]
async fn search_finds_paths_and_text_but_not_scripts() {
    let hub = Hub::new();
    let page = b"<p>quokka</p><script>const wombat = 1</script>";
    let created = hub.publish(&[("index.html", page), ("notes/numbat.txt", b"bilby")], json!({})).await;
    for (word, hits) in [("quokka", 1), ("numbat", 1), ("bilby", 1), ("wombat", 0)] {
        let found = hub.api("GET", &format!("/api/artifacts?q={word}"), &hub.human, "").await.json();
        assert_eq!(found["hits"].as_array().unwrap().len(), hits, "{word}");
        if hits > 0 {
            assert_eq!((&found["hits"][0]["artifact_id"], &found["hits"][0]["kind"]), (&json!(id(&created)), &json!("files")));
        }
    }
}

#[tokio::test]
async fn publish_refuses_missing_blobs_and_wrong_lists() {
    let hub = Hub::new();
    let sha = content_hash_hex(b"never sent");
    let body = json!({ "kind": "files", "title": "T", "files": [{ "path": "a", "sha256": sha }] });
    let reply = hub.api_json("POST", "/api/artifacts", &hub.agent, body).await;
    assert_eq!((reply.status, &reply.json()["missing"]), (StatusCode::UNPROCESSABLE_ENTITY, &json!([sha])));
    for extra in [
        json!({ "entry": "nope" }), json!({ "kind": "diff", "body": "x" }),
        json!({ "kind": "markdown", "body": "x", "entry": "a.txt" }), json!({ "kind": "html" }),
    ] {
        let reply = hub.try_publish(&[("a.txt", b"x")], extra.clone()).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{extra}");
    }
    assert_eq!(hub.try_publish(&[], json!({})).await.status, StatusCode::BAD_REQUEST);
    assert_eq!(hub.try_publish(&[("a", b"x"), ("a", b"y")], json!({})).await.status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn drop_publishes_one_file_in_one_request() {
    let hub = Hub::new();
    let reply = hub.api("PUT", "/api/drop/my%20model.glb?title=Rocket", &hub.agent, "glTF").await;
    assert_eq!(reply.status, StatusCode::CREATED);
    let created = reply.json();
    assert_eq!((&created["artifact"]["title"], &created["view"]["viewer"]), (&json!("Rocket"), &json!("model")));
    let thread = created["artifact"]["thread_id"].as_str().unwrap().to_string();
    assert_eq!(hub.open(&format!("{}my%20model.glb", base(&created)), &[]).await.bytes, b"glTF");
    let reply = hub.api("PUT", &format!("/api/drop/report.html?thread_id={thread}"), &hub.agent, "<p>x").await;
    let second = reply.json();
    assert_eq!((&second["artifact"]["title"], &second["artifact"]["thread_id"]), (&json!("report"), &json!(thread)));
    let list = hub.api("GET", "/api/threads", &hub.human, "").await.json();
    assert_eq!(list[0]["artifact_kind"], "files");
}

#[tokio::test]
async fn posters_belong_to_the_author_or_a_human() {
    let hub = Hub::new();
    let created = hub.publish(&[("m.glb", b"glTF")], json!({})).await;
    let uri = format!("/api/artifacts/{}/poster?rev=1", id(&created));
    let png = b"\x89PNG\r\n\x1a\nrest";
    assert_eq!(hub.api("PUT", &uri, &hub.other_agent, png.to_vec()).await.status, StatusCode::FORBIDDEN);
    assert_eq!(hub.api("PUT", &uri, &hub.agent, "<svg/>").await.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(hub.api("PUT", &uri, &hub.agent, vec![0; 4 * 1024 * 1024 + 1]).await.status, StatusCode::PAYLOAD_TOO_LARGE);
    let missing = format!("/api/artifacts/{}/poster?rev=7", id(&created));
    assert_eq!(hub.api("PUT", &missing, &hub.agent, png.to_vec()).await.status, StatusCode::NOT_FOUND);
    let first = hub.api("PUT", &uri, &hub.agent, png.to_vec()).await;
    assert_eq!(first.status, StatusCode::OK, "{}", first.json());
    let poster = first.json()["poster_url"].as_str().unwrap().to_string();
    assert!(poster.starts_with(&format!("{}~poster", base(&created))));
    let reply = hub.open(&poster, &[]).await;
    assert_eq!((reply.header("content-type"), reply.bytes.as_slice()), ("image/png", png.as_slice()));
    let jpeg = [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x02, 0xFF, 0xD9];
    let second = hub.api("PUT", &uri, &hub.human, jpeg.to_vec()).await.json();
    assert_ne!(second["poster_url"], json!(poster));
    let got = hub.api("GET", &format!("/api/artifacts/{}", id(&created)), &hub.human, "").await.json();
    assert_eq!((&got["view"]["poster_url"], &got["view"]["file_count"]), (&second["poster_url"], &json!(1)));

    let source = json!({ "kind": "markdown", "body": "# Plain", "create_thread": true });
    let plain = hub.publish(&[], source).await;
    let model = json!({ "thread_id": plain["artifact"]["thread_id"], "title": "Later" });
    let threads = hub.api("GET", "/api/threads", &hub.human, "").await.json();
    assert_eq!(threads[0].get("artifact_view"), Some(&Value::Null));
    let created = hub.publish(&[("m.glb", b"glTF")], model).await;
    let uri = format!("/api/artifacts/{}/poster", id(&created));
    let poster = hub.api("PUT", &uri, &hub.agent, png.to_vec()).await.json()["poster_url"].clone();
    let expected = json!({ "viewer": "model", "poster_url": poster, "file_count": 1, "total_bytes": 4 });
    let threads = hub.api("GET", "/api/threads", &hub.human, "").await.json();
    assert_eq!(threads[0]["artifact_view"], expected);
    let thread = format!("/api/threads/{}", plain["artifact"]["thread_id"].as_str().unwrap());
    assert_eq!(hub.api("GET", &thread, &hub.human, "").await.json()["artifact_view"], expected);
}

#[tokio::test]
async fn an_html_body_of_spaces_does_not_hide_the_page_file() {
    let hub = Hub::new();
    for body in ["", " \n\t"] {
        let created = hub
            .publish(&[("page.html", PAGE), ("a.css", b"p{}")], json!({ "kind": "html", "body": body }))
            .await;
        let view = &created["view"];
        assert_eq!((&view["entry"], &view["file_count"]), (&json!("page.html"), &json!(2)), "{body:?}");
        assert_eq!(view["total_bytes"], PAGE.len() + 3);
        assert_eq!(hub.open(&base(&created), &[]).await.bytes, PAGE);
        let page = hub.open(&format!("{}index.html", base(&created)), &[]).await;
        assert_eq!(page.status, StatusCode::NOT_FOUND);
    }
}

#[tokio::test]
async fn a_markdown_body_gets_a_free_name_in_the_download() {
    let hub = Hub::new();
    for (taken, name) in [
        (vec!["a.png"], "index.md"),
        (vec!["index.md"], "document.md"),
        (vec!["INDEX.md", "document.md", "document-2.md"], "document-3.md"),
        (vec!["index.md/a.png"], "document.md"),
    ] {
        let files: Vec<(&str, &[u8])> = taken.iter().map(|path| (*path, b"# file".as_slice())).collect();
        let created = hub.publish(&files, json!({ "kind": "markdown", "body": "# THE BODY" })).await;
        let reply = hub.open(&format!("{}~download", base(&created)), &[]).await;
        assert_eq!(reply.header("content-type"), "application/zip", "{taken:?}");
        let archive = hub.dir.path().join("x.zip");
        std::fs::write(&archive, &reply.bytes).unwrap();
        let run = |args: &[&str]| {
            let output = std::process::Command::new("unzip").arg(args[0]).arg(&archive).args(&args[1..]).output().unwrap();
            assert!(output.status.success());
            String::from_utf8(output.stdout).unwrap()
        };
        assert_eq!(run(&["-Z1"]).lines().count(), taken.len() + 1);
        assert_eq!(run(&["-p", name]), "# THE BODY", "{taken:?}");
    }
}

#[tokio::test]
async fn a_pdf_opened_as_a_document_goes_to_the_sandboxed_viewer() {
    let hub = Hub::new();
    let created = hub.publish(&[("a b/r&d \u{fc}.pdf", b"%PDF-1.7")], json!({})).await;
    let link = base(&created);
    let url = format!("{link}a%20b/r%26d%20%C3%BC.pdf");
    let document = ("sec-fetch-dest", "document");
    let target = format!(
        "/viewer/pdf.html?src={}&name=r%26d%20%C3%BC.pdf",
        url.replace('%', "%25").replace('/', "%2F")
    );
    for uri in [url.as_str(), link.as_str()] {
        let reply = hub.open(uri, &[document]).await;
        assert_eq!((reply.status, reply.header("location")), (StatusCode::SEE_OTHER, target.as_str()), "{uri}");
        assert_eq!((reply.header("cache-control"), reply.bytes.len()), ("no-store", 0));
        assert_eq!(reply.header("vary"), "Sec-Fetch-Dest, Accept");
    }
    let viewer = hub.open(&target, &[document]).await;
    assert_eq!(viewer.status, StatusCode::OK);
    assert!(viewer.header("content-security-policy").starts_with("sandbox "));

    // PB-W01: iframe, embed, and object also redirect to the sandboxed PDF viewer.
    for dest in ["iframe", "embed", "object"] {
        let reply = hub.open(&url, &[("sec-fetch-dest", dest)]).await;
        assert_eq!((reply.status, reply.header("location")), (StatusCode::SEE_OTHER, target.as_str()), "{dest}");
    }

    for headers in [
        vec![], vec![("sec-fetch-dest", "empty")],
        vec![("sec-fetch-dest", "image")],
        vec![document, ("range", "bytes=0-3")],
    ] {
        let reply = hub.open(&url, &headers).await;
        assert!(reply.status.is_success(), "{headers:?}");
        assert_eq!((reply.header("content-type"), reply.header("vary")), ("application/pdf", "Sec-Fetch-Dest, Accept"));
        assert!(reply.header("content-security-policy").starts_with("sandbox; default-src 'none'; "));
    }
    let saved = hub.open(&format!("{url}?download=1"), &[document]).await;
    assert_eq!((saved.status, saved.bytes.as_slice()), (StatusCode::OK, b"%PDF-1.7".as_slice()));
    let saved = hub.open(&format!("{link}~download"), &[document]).await;
    assert!(saved.header("content-disposition").starts_with("attachment"));
    let page = hub.publish(&[("index.html", PAGE)], json!({})).await;
    assert_eq!(hub.open(&base(&page), &[document]).await.status, StatusCode::OK);
}

#[tokio::test]
async fn the_link_key_exists_before_the_first_request() {
    let hub = Hub::new();
    assert_eq!(std::fs::metadata(hub.dir.path().join("artifact-link.key")).unwrap().len(), 32);
}

#[tokio::test]
async fn a_real_unzip_restores_every_file_of_the_download() {
    let hub = Hub::new();
    let large: Vec<u8> = (0..500_000u32).map(|i| (i * 7 % 256) as u8).collect();
    let created = hub
        .publish(&[("index.html", PAGE), ("data/large.bin", &large), ("a b/\u{fc}.txt", b"text"), ("empty", b"")], json!({}))
        .await;
    let url = format!("{}~download", base(&created));
    let head = hub.request("HEAD", &url, &[]).await;
    let reply = hub.open(&url, &[]).await;
    assert_eq!(reply.header("content-length"), reply.bytes.len().to_string());
    assert_eq!(head.header("content-length"), reply.header("content-length"));
    assert_eq!(reply.header("content-type"), "application/zip");
    assert_eq!(reply.header("content-disposition"), "attachment; filename=\"bundle.zip\"; filename*=UTF-8''bundle.zip");
    let dir = tempfile::tempdir().unwrap();
    let archive = dir.path().join("x.zip");
    std::fs::write(&archive, &reply.bytes).unwrap();
    let out = dir.path().join("out");
    let run = std::process::Command::new("unzip").arg("-q").arg(&archive).arg("-d").arg(&out).output().unwrap();
    assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stderr));
    assert_eq!(std::fs::read(out.join("data/large.bin")).unwrap(), large);
    assert_eq!(std::fs::read(out.join("index.html")).unwrap(), PAGE);
    assert_eq!(std::fs::read(out.join("a b/\u{fc}.txt")).unwrap(), b"text");
    assert_eq!(std::fs::read(out.join("empty")).unwrap(), b"");

    let one = hub.publish(&[("m\u{fc}.glb", b"glTF")], json!({})).await;
    let reply = hub.open(&format!("{}~download", base(&one)), &[]).await;
    assert_eq!((reply.header("content-type"), reply.bytes.as_slice()), ("model/gltf-binary", b"glTF".as_slice()));
    assert_eq!(reply.header("content-disposition"), "attachment; filename=\"m_.glb\"; filename*=UTF-8''m%C3%BC.glb");
    let query = hub.open(&format!("{}m%C3%BC.glb?download=1", base(&one)), &[]).await;
    assert_eq!(query.header("content-disposition"), reply.header("content-disposition"));
}

#[tokio::test]
async fn h2_binary_alias_cannot_mask_text_typed_path_nul_scan() {
    let hub = Hub::new();

    // Shared blob with NUL byte + secret assignment: listing `a.bin` before `index.html`
    // must still scan under text-typed rules (PB-B06) and refuse with secret_detected.
    let secret_blob = b"prefix\0\ndb_password = \"Sup3rS3cretValue99\"\n";
    let secret_sha = hub.upload(secret_blob).await;
    let body = json!({
        "kind": "files",
        "title": "Masked Secret",
        "private": false,
        "files": [
            { "path": "a.bin", "sha256": secret_sha },
            { "path": "index.html", "sha256": secret_sha }
        ]
    });
    let reply = hub.api_json("POST", "/api/artifacts", &hub.agent, body).await;
    assert_eq!(
        (reply.status, &reply.json()["code"]),
        (StatusCode::UNPROCESSABLE_ENTITY, &json!("secret_detected")),
        "a.bin must not mask index.html secret scan: {}",
        reply.json()
    );
    assert_eq!(reply.json()["findings"][0]["file"], json!("index.html"));

    // Shared blob with NUL byte + RFC1918 IP: listing `a.bin` before `index.html` on a
    // public publish must refuse with private_infra_detected.
    let infra_blob = b"prefix\0\nconnect to 192.168.42.9:8080\n";
    let infra_sha = hub.upload(infra_blob).await;
    let body = json!({
        "kind": "files",
        "title": "Masked Infra",
        "private": false,
        "files": [
            { "path": "a.bin", "sha256": infra_sha },
            { "path": "index.html", "sha256": infra_sha }
        ]
    });
    let reply = hub.api_json("POST", "/api/artifacts", &hub.agent, body).await;
    assert_eq!(
        (reply.status, &reply.json()["code"]),
        (StatusCode::UNPROCESSABLE_ENTITY, &json!("private_infra_detected")),
        "a.bin must not mask index.html private-infra scan: {}",
        reply.json()
    );
    assert_eq!(reply.json()["findings"][0]["file"], json!("index.html"));
}

#[tokio::test]
async fn h3_http_publish_rejects_over_budget_custom_infra_patterns_with_400() {
    let hub = Hub::new();
    let ok_sha = hub.upload(b"clean text").await;
    let too_many: Vec<String> = (0..33).map(|i| format!("pat-{i}")).collect();
    let too_long = vec!["a".repeat(257)];
    let huge_nfa = vec![r"(a{100}){100}".to_string()];

    for (label, patterns) in [
        ("too_many", too_many),
        ("too_long", too_long),
        ("huge_nfa", huge_nfa),
    ] {
        // Without files (markdown body only).
        let md = json!({
            "kind": "markdown",
            "title": "Regex Cap Check",
            "body": "clean markdown body",
            "custom_infra_patterns": patterns,
        });
        let reply = hub.api_json("POST", "/api/artifacts", &hub.agent, md).await;
        assert_eq!(
            reply.status,
            StatusCode::BAD_REQUEST,
            "{label} without files must return 400: {}",
            reply.json()
        );

        // With files.
        let bundle = json!({
            "kind": "files",
            "title": "Regex Cap Bundle",
            "files": [{ "path": "ok.txt", "sha256": ok_sha }],
            "custom_infra_patterns": patterns,
        });
        let reply = hub.api_json("POST", "/api/artifacts", &hub.agent, bundle).await;
        assert_eq!(
            reply.status,
            StatusCode::BAD_REQUEST,
            "{label} with files must return 400: {}",
            reply.json()
        );
    }
}

fn crafted_jpeg_with_exif() -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend_from_slice(&[0xFF, 0xD8]);
    let app0 = b"JFIF\0\x01\x01\x00\x00\x01\x00\x01\x00\x00";
    buf.extend_from_slice(&[0xFF, 0xE0]);
    buf.extend_from_slice(&((app0.len() + 2) as u16).to_be_bytes());
    buf.extend_from_slice(app0);
    let app1 = b"Exif\0\0MM\x00\x2AGPS_LAT_37.7749_LON_-122.4194";
    buf.extend_from_slice(&[0xFF, 0xE1]);
    buf.extend_from_slice(&((app1.len() + 2) as u16).to_be_bytes());
    buf.extend_from_slice(app1);
    let sos = [0x01, 0x01, 0x00, 0x00, 0x3F, 0x00];
    buf.extend_from_slice(&[0xFF, 0xDA]);
    buf.extend_from_slice(&((sos.len() + 2) as u16).to_be_bytes());
    buf.extend_from_slice(&sos);
    buf.extend_from_slice(&[0x12, 0xFF, 0x00, 0x34, 0x56, 0x78]);
    buf.extend_from_slice(&[0xFF, 0xD9]);
    buf
}

#[tokio::test]
async fn m7_put_poster_checks_auth_before_storing_blob_and_strips_jpeg_exif() {
    let hub = Hub::new();
    let created = hub.publish(&[("m.glb", b"glTF")], json!({})).await;
    let uri = format!("/api/artifacts/{}/poster?rev=1", id(&created));

    // Unauthorized agent must get 403 and MUST NOT store an orphan blob on disk or in SQLite.
    let orphan_png = b"\x89PNG\r\n\x1a\norphan-from-other-agent";
    let orphan_sha = content_hash_hex(orphan_png);
    let reply = hub.api("PUT", &uri, &hub.other_agent, orphan_png.to_vec()).await;
    assert_eq!(reply.status, StatusCode::FORBIDDEN);
    assert!(
        !hub.state.blobs.as_ref().unwrap().path(&orphan_sha).exists(),
        "unauthorized poster upload must not write a blob file"
    );
    assert!(
        hub.state.store.lock().unwrap().blob(&orphan_sha).unwrap().is_none(),
        "unauthorized poster upload must not index a blob row"
    );

    // Missing artifact or missing revision must get 404 and write no orphan blob.
    let missing_png = b"\x89PNG\r\n\x1a\norphan-for-missing-rev";
    let missing_sha = content_hash_hex(missing_png);
    let missing_uri = format!("/api/artifacts/{}/poster?rev=99", id(&created));
    let reply = hub.api("PUT", &missing_uri, &hub.agent, missing_png.to_vec()).await;
    assert_eq!(reply.status, StatusCode::NOT_FOUND);
    assert!(!hub.state.blobs.as_ref().unwrap().path(&missing_sha).exists());
    assert!(hub.state.store.lock().unwrap().blob(&missing_sha).unwrap().is_none());

    // Valid JPEG with EXIF/GPS must be stripped before storage.
    let raw_jpeg = crafted_jpeg_with_exif();
    let raw_sha = content_hash_hex(&raw_jpeg);
    let reply = hub.api("PUT", &uri, &hub.agent, raw_jpeg.clone()).await;
    assert_eq!(reply.status, StatusCode::OK, "{}", reply.json());
    let poster_url = reply.json()["poster_url"].as_str().unwrap().to_string();
    let served = hub.open(&poster_url, &[]).await;
    assert_eq!(served.status, StatusCode::OK);
    assert_eq!(served.header("content-type"), "image/jpeg");
    assert!(served.bytes.windows(4).any(|w| w == b"JFIF"));
    assert!(!served.bytes.windows(4).any(|w| w == b"Exif"));
    assert!(!served.bytes.windows(3).any(|w| w == b"GPS"));
    assert!(
        !hub.state.blobs.as_ref().unwrap().path(&raw_sha).exists(),
        "raw unstripped JPEG with EXIF must never be stored"
    );

    // Truncated JPEG must be rejected fail-closed with 400 and store no blob.
    let bad_jpeg = [0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x10, 0x01];
    let bad_sha = content_hash_hex(&bad_jpeg);
    let reply = hub.api("PUT", &uri, &hub.agent, bad_jpeg.to_vec()).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST);
    assert!(!hub.state.blobs.as_ref().unwrap().path(&bad_sha).exists());
}

static REGEX_CACHE_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tokio::test]
async fn h3_custom_infra_patterns_compile_once_and_enforce_on_body_and_files() {
    use postbox_artifacts::scanner::PublishScanner;

    let _cache_guard = REGEX_CACHE_TEST_LOCK.lock().await;
    let hub = Hub::new();
    let unique_pat = r"\bunique-h3-compile-once-8f92a\.corp\b".to_string();
    let sha = hub.upload(b"connect to unique-h3-compile-once-8f92a.corp").await;

    assert_eq!(PublishScanner::custom_pattern_compilations(&unique_pat), 0);
    // Private publish with file + body matching custom pattern: compiles ONCE across
    // intake::prepare and store.publish_from, and returns warnings for both.
    let first = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "H3 Single Compile",
                "body": "see unique-h3-compile-once-8f92a.corp",
                "private": true,
                "files": [{ "path": "notes.txt", "sha256": sha }],
                "custom_infra_patterns": [unique_pat],
            }),
        )
        .await;
    assert_eq!(first.status, StatusCode::CREATED, "{}", first.json());
    assert_eq!(
        PublishScanner::custom_pattern_compilations(&unique_pat),
        1,
        "fresh custom_infra_pattern must compile exactly once, not twice"
    );
    assert!(
        first.json()["warnings"].as_array().unwrap().len() >= 2,
        "custom pattern must warn on both body and file: {}",
        first.json()
    );

    // Public publish with the same custom pattern must refuse without recompiling.
    let second = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "markdown",
                "title": "H3 Public Refusal",
                "body": "see unique-h3-compile-once-8f92a.corp",
                "private": false,
                "custom_infra_patterns": [unique_pat],
            }),
        )
        .await;
    assert_eq!(
        (second.status, &second.json()["code"]),
        (StatusCode::UNPROCESSABLE_ENTITY, &json!("private_infra_detected"))
    );
    assert_eq!(
        PublishScanner::custom_pattern_compilations(&unique_pat),
        1,
        "cached custom pattern must not recompile"
    );
}

#[tokio::test]
async fn h4_repeated_publish_hits_scan_cache_and_isolates_text_mode_and_custom_patterns() {
    use postbox_server::artifact_files::intake::limiter_for;

    let hub = Hub::new();
    let limiter = limiter_for(hub.state.blobs.as_ref().unwrap());

    // 1. Clean immutable blob published twice -> single disk scan pass, second hits cache.
    let clean_sha = hub.upload(b"hello immutable cacheable content").await;
    for title in ["First Clean", "Second Clean"] {
        let reply = hub
            .api_json(
                "POST",
                "/api/artifacts",
                &hub.agent,
                json!({
                    "kind": "files",
                    "title": title,
                    "files": [{ "path": "doc.txt", "sha256": clean_sha }],
                }),
            )
            .await;
        assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.json());
    }
    assert_eq!((limiter.disk_scans(), limiter.cache_hits()), (1, 1));

    // 2. Same blob with custom_infra_patterns bypasses cache and scans fresh.
    let custom_reply = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "Custom Bypass",
                "private": false,
                "files": [{ "path": "doc.txt", "sha256": clean_sha }],
                "custom_infra_patterns": ["immutable cacheable"],
            }),
        )
        .await;
    assert_eq!(
        (custom_reply.status, &custom_reply.json()["code"]),
        (StatusCode::UNPROCESSABLE_ENTITY, &json!("private_infra_detected"))
    );
    assert_eq!((limiter.disk_scans(), limiter.cache_hits()), (2, 1));

    // 3. Binary alias cached clean (`text_typed = false`) must NOT satisfy text-typed alias (`text_typed = true`).
    let nul_infra_sha = hub.upload(b"bin\0\n192.168.99.9\n").await;
    let bin_ok = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "Bin Only",
                "private": false,
                "files": [{ "path": "raw.bin", "sha256": nul_infra_sha }],
            }),
        )
        .await;
    assert_eq!(bin_ok.status, StatusCode::CREATED, "{}", bin_ok.json());
    assert_eq!((limiter.disk_scans(), limiter.cache_hits()), (3, 1));

    let html_refused = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "Html Same Blob",
                "private": false,
                "files": [{ "path": "page.html", "sha256": nul_infra_sha }],
            }),
        )
        .await;
    assert_eq!(
        (html_refused.status, &html_refused.json()["code"]),
        (StatusCode::UNPROCESSABLE_ENTITY, &json!("private_infra_detected"))
    );
    assert_eq!(html_refused.json()["findings"][0]["file"], json!("page.html"));
    assert_eq!((limiter.disk_scans(), limiter.cache_hits()), (4, 1));

    // 4. Re-referencing the same dirty blob under a different text path hits cache AND stamps the new path.
    let second_html = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "Other Html Same Blob",
                "private": false,
                "files": [{ "path": "other.html", "sha256": nul_infra_sha }],
            }),
        )
        .await;
    assert_eq!(
        (second_html.status, &second_html.json()["code"]),
        (StatusCode::UNPROCESSABLE_ENTITY, &json!("private_infra_detected"))
    );
    assert_eq!(second_html.json()["findings"][0]["file"], json!("other.html"));
    assert_eq!((limiter.disk_scans(), limiter.cache_hits()), (4, 2));
}

#[tokio::test]
async fn h4_scan_budget_and_concurrency_semaphore_fail_closed() {
    use std::time::Duration;
    use postbox_server::artifact_files::intake::{limiter_for, DEFAULT_MAX_CONCURRENT_SCANS};

    let hub = Hub::new();
    let limiter = limiter_for(hub.state.blobs.as_ref().unwrap());

    // Per-bundle scan byte budget fails closed with 413 before scanning disk.
    let a = hub.upload(&[b'a'; 64]).await;
    let b = hub.upload(&[b'b'; 64]).await;
    limiter.set_max_bundle_scan_bytes(100);
    let over_budget = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "Over Budget",
                "files": [
                    { "path": "a.txt", "sha256": a },
                    { "path": "b.txt", "sha256": b }
                ],
            }),
        )
        .await;
    assert_eq!(
        (over_budget.status, &over_budget.json()["code"]),
        (StatusCode::PAYLOAD_TOO_LARGE, &json!("scan_budget_exceeded"))
    );
    assert_eq!(limiter.disk_scans(), 0, "over-budget bundle must not scan disk");

    // Duplicate sha256 aliases count once toward the unique-blob byte budget.
    let aliased_ok = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "Aliased Within Budget",
                "files": [
                    { "path": "a1.txt", "sha256": a },
                    { "path": "a2.txt", "sha256": a }
                ],
            }),
        )
        .await;
    assert_eq!(aliased_ok.status, StatusCode::CREATED, "{}", aliased_ok.json());
    assert_eq!(limiter.disk_scans(), 1);

    // Exhaust all concurrency permits: uncached scan times out cleanly with 429 scan_busy.
    limiter.set_max_bundle_scan_bytes(1024);
    limiter.set_wait_timeout(Duration::from_millis(20));
    let mut held = Vec::new();
    for _ in 0..DEFAULT_MAX_CONCURRENT_SCANS {
        held.push(
            limiter
                .try_acquire_owned_permit()
                .expect("permit must be available"),
        );
    }
    assert!(
        limiter.try_acquire_owned_permit().is_none(),
        "semaphore must be saturated"
    );
    let saturated = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "Saturated Scan",
                "files": [{ "path": "b.txt", "sha256": b }],
            }),
        )
        .await;
    assert_eq!(
        (saturated.status, &saturated.json()["code"]),
        (StatusCode::TOO_MANY_REQUESTS, &json!("scan_busy"))
    );
    assert_eq!(limiter.disk_scans(), 1, "saturated request must not start disk scan");

    // Releasing permits allows the publish to succeed.
    drop(held);
    let recovered = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "Recovered Scan",
                "files": [{ "path": "b.txt", "sha256": b }],
            }),
        )
        .await;
    assert_eq!(recovered.status, StatusCode::CREATED, "{}", recovered.json());
    assert_eq!(limiter.disk_scans(), 2);
}

#[tokio::test]
async fn h1_http_rejects_empty_matching_patterns_and_caps_dot_flood_without_masking_secrets() {
    let hub = Hub::new();
    let ok_sha = hub.upload(b"clean text").await;

    for bad_pat in ["", "a?", "b*", "^", "$"] {
        for body in [
            json!({
                "kind": "markdown",
                "title": "Empty Match Body",
                "body": "hello world",
                "custom_infra_patterns": [bad_pat],
            }),
            json!({
                "kind": "files",
                "title": "Empty Match File",
                "files": [{ "path": "ok.txt", "sha256": ok_sha }],
                "custom_infra_patterns": [bad_pat],
            }),
        ] {
            let reply = hub.api_json("POST", "/api/artifacts", &hub.agent, body).await;
            assert_eq!(
                reply.status,
                StatusCode::BAD_REQUEST,
                "empty-matching pattern {bad_pat:?} must return 400: {}",
                reply.json()
            );
        }
    }

    // 32 x "." against a multi-KB body and file must bound findings without OOM.
    let dot_patterns: Vec<String> = (0..32).map(|_| ".".to_string()).collect();
    let big_clean = "a".repeat(8_192);
    let big_clean_sha = hub.upload(big_clean.as_bytes()).await;
    let allowed_private = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "Bounded Dot Flood",
                "body": big_clean,
                "private": true,
                "files": [{ "path": "big.txt", "sha256": big_clean_sha }],
                "custom_infra_patterns": dot_patterns,
            }),
        )
        .await;
    assert_eq!(
        allowed_private.status,
        StatusCode::CREATED,
        "{}",
        allowed_private.json()
    );
    let warnings_len = allowed_private.json()["warnings"].as_array().unwrap().len();
    assert!(
        warnings_len <= 400,
        "32 x '.' warnings must remain strictly bounded, got {warnings_len}"
    );

    // 32 x "." flood before a Secret on a later line must STILL refuse even with private + allow_infra.
    let flooded_secret_body = format!(
        "{}\ndb_password = \"Sup3rS3cretPastDotFlood99\"\n",
        "x".repeat(4_096)
    );
    let refused_body = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "markdown",
                "title": "Secret After Flood Body",
                "body": flooded_secret_body,
                "private": true,
                "allow_infra": true,
                "custom_infra_patterns": dot_patterns,
            }),
        )
        .await;
    assert_eq!(
        (refused_body.status, &refused_body.json()["code"]),
        (StatusCode::UNPROCESSABLE_ENTITY, &json!("secret_detected")),
        "dot flood in body must never mask a later Secret: {}",
        refused_body.json()
    );

    let flooded_secret_sha = hub.upload(flooded_secret_body.as_bytes()).await;
    let refused_file = hub
        .api_json(
            "POST",
            "/api/artifacts",
            &hub.agent,
            json!({
                "kind": "files",
                "title": "Secret After Flood File",
                "private": true,
                "allow_infra": true,
                "files": [{ "path": "flood.txt", "sha256": flooded_secret_sha }],
                "custom_infra_patterns": dot_patterns,
            }),
        )
        .await;
    assert_eq!(
        (refused_file.status, &refused_file.json()["code"]),
        (StatusCode::UNPROCESSABLE_ENTITY, &json!("secret_detected")),
        "dot flood in file must never mask a later Secret: {}",
        refused_file.json()
    );
}

#[tokio::test]
async fn m1_precompiled_bundle_scanner_avoids_recompilation_under_lru_eviction() {
    use postbox_artifacts::scanner::{PublishPolicy, PublishScanner};
    use postbox_artifacts::ArtifactKind;
    use postbox_core::Principal;
    use postbox_server::artifact_files::intake;
    use postbox_store::artifacts::{ArtifactStoreError, InitialThreadPhase, PublishArtifactInput};

    let _cache_guard = REGEX_CACHE_TEST_LOCK.lock().await;
    let hub = Hub::new();
    let unique_pat = r"\bm1-eviction-proof-7c41d\.corp\b".to_string();
    let policy = PublishPolicy {
        private: false,
        allow_infra: false,
    };

    // 1. intake::prepare compiles the scanner off the store lock and attaches it to BundleInput.
    let (bundle, _pins) = intake::prepare(&hub.state, Vec::new(), None, policy, std::slice::from_ref(&unique_pat))
        .await
        .expect("intake::prepare must succeed");
    assert!(
        bundle.scanner.is_some(),
        "intake::prepare must attach compiled Arc<PublishScanner> to BundleInput"
    );
    assert_eq!(PublishScanner::custom_pattern_compilations(&unique_pat), 1);

    // 2. Evict the entire 512-entry LRU regex cache with 520 distinct patterns.
    for batch in 0..20 {
        let pats: Vec<String> = (0..26)
            .map(|i| format!(r"\bm1-evict-{batch}-{i}\.corp\b"))
            .collect();
        PublishScanner::new(&pats).expect("eviction batch must compile");
    }
    assert_eq!(
        PublishScanner::custom_pattern_compilations(&unique_pat),
        0,
        "unique_pat must be evicted from the bounded LRU cache before store.publish_from"
    );

    // 3. store.publish_from must reuse bundle.scanner directly without recompiling into the cache,
    // while still enforcing the custom pattern on the body.
    let input = PublishArtifactInput {
        artifact_id: None,
        slug: "m1-eviction-check".into(),
        title: "M1 Eviction Check".into(),
        kind: ArtifactKind::Markdown,
        body: Some("connect to m1-eviction-proof-7c41d.corp".into()),
        payload: None,
        thread_id: None,
        create_thread: false,
        thread_slug: None,
        initial_phase: InitialThreadPhase::WaitingAgent,
        policy,
        custom_infra_patterns: vec![unique_pat.clone()],
    };
    let agent = Principal::Agent {
        id: "worker-1".into(),
    };
    let err = hub
        .state
        .store
        .lock()
        .unwrap()
        .publish_from(input, bundle, &agent, None, 100)
        .expect_err("public publish matching custom pattern must be refused");
    assert!(
        matches!(
            err,
            ArtifactStoreError::ScanRefused {
                secret_blocked: false,
                ..
            }
        ),
        "expected PrivateInfra ScanRefused, got {err:?}"
    );
    assert_eq!(
        PublishScanner::custom_pattern_compilations(&unique_pat),
        0,
        "store.publish_from must never recompile custom_infra_patterns under the store lock"
    );
}

fn assert_no_tag_contains(html: &str, needle: &str) {
    let mut rest = html;
    while let Some(open) = rest.find('<') {
        let after = &rest[open + 1..];
        let close = after.find('>').unwrap_or(after.len());
        let tag_body = &after[..close];
        assert!(
            !tag_body.to_ascii_lowercase().contains(needle),
            "HTML tag <{tag_body}> leaked {needle:?} in: {html}"
        );
        rest = &after[close..];
    }
}

#[tokio::test]
async fn f8_http_markdown_xss_blocked_in_rendered_html_and_export() {
    let hub = Hub::new();

    // Plain markdown attribute-breakout payload.
    let plain = hub
        .publish(
            &[],
            json!({
                "kind": "markdown",
                "title": "F8 Plain XSS Check",
                "body": "![a](x/[)](/onerror=alert(1)//)",
            }),
        )
        .await;
    let plain_id = id(&plain);
    let plain_got = hub
        .api("GET", &format!("/api/artifacts/{plain_id}"), &hub.human, "")
        .await
        .json();
    let plain_rendered = plain_got["revision"]["rendered_html"].as_str().unwrap();
    assert_no_tag_contains(plain_rendered, "onerror=");
    assert!(!plain_rendered.contains("<a "), "unexpected <a> tag in: {plain_rendered}");
    assert!(
        plain_rendered.contains(r#"<img src="x/[" alt="a" loading="lazy">"#),
        "expected safe img in rendered_html: {plain_rendered}"
    );

    let plain_export = hub
        .api("GET", &format!("/api/artifacts/{plain_id}/export"), &hub.human, "")
        .await;
    assert_eq!(plain_export.status, StatusCode::OK);
    assert!(
        plain_export
            .header("content-security-policy")
            .contains("default-src 'none'"),
        "export CSP missing default-src 'none': {}",
        plain_export.header("content-security-policy")
    );
    let plain_export_html = String::from_utf8(plain_export.bytes).unwrap();
    assert_no_tag_contains(&plain_export_html, "onerror=");
    assert!(plain_export_html.contains(
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"
    ));

    // Bundle markdown with suffix `[` attribute breakout.
    let bundle = hub
        .publish(
            &[("img/a.png", b"\x89PNG\r\n\x1a\n")],
            json!({
                "kind": "markdown",
                "title": "F8 Bundle XSS Check",
                "body": "![a](img/a.png?[)](/onerror=alert(1)//)",
            }),
        )
        .await;
    let bundle_id = id(&bundle);
    let bundle_got = hub
        .api("GET", &format!("/api/artifacts/{bundle_id}"), &hub.human, "")
        .await
        .json();
    let bundle_rendered = bundle_got["revision"]["rendered_html"].as_str().unwrap();
    assert_no_tag_contains(bundle_rendered, "onerror=");
    assert!(!bundle_rendered.contains("<a "), "unexpected <a> tag in bundle: {bundle_rendered}");
    assert!(
        bundle_rendered.contains(&format!("src=\"{}img/a.png?[\"", base(&bundle))),
        "expected safe bundle img src: {bundle_rendered}"
    );

    let bundle_export = hub
        .api("GET", &format!("/api/artifacts/{bundle_id}/export"), &hub.human, "")
        .await;
    assert_eq!(bundle_export.status, StatusCode::OK);
    let bundle_export_html = String::from_utf8(bundle_export.bytes).unwrap();
    assert_no_tag_contains(&bundle_export_html, "onerror=");
}

#[tokio::test]
async fn f8_http_utf16_bom_bypass_refused_single_and_multichunk_without_recompiling() {
    use postbox_artifacts::scanner::PublishScanner;

    let _cache_guard = REGEX_CACHE_TEST_LOCK.lock().await;
    let hub = Hub::new();
    let secret_val = format!("{}{}", "Sup3rS3cret", "BomHttp99");
    let unique_pat = r"\bf8-bom-unique-infra-9d31e\.corp\b".to_string();
    assert_eq!(PublishScanner::custom_pattern_compilations(&unique_pat), 0);

    for (label, bom) in [("le", [0xFFu8, 0xFE]), ("be", [0xFEu8, 0xFF])] {
        // 1. Single-chunk secret under private=true -> 422 secret_detected.
        let mut secret_small = Vec::from(bom);
        secret_small.extend_from_slice(format!("db_password = \"{secret_val}\"\n").as_bytes());
        let r_sec = hub
            .try_publish(&[("notes", &secret_small)], json!({ "private": true }))
            .await;
        assert_eq!(
            (r_sec.status, &r_sec.json()["code"]),
            (StatusCode::UNPROCESSABLE_ENTITY, &json!("secret_detected")),
            "{label} single-chunk secret must refuse: {}",
            r_sec.json()
        );

        // 2. Single-chunk built-in IP under private=false -> 422 private_infra_detected.
        let mut ip_small = Vec::from(bom);
        ip_small.extend_from_slice(b"connect to 192.168.1.10\n");
        let r_ip = hub
            .try_publish(&[("notes", &ip_small)], json!({ "private": false }))
            .await;
        assert_eq!(
            (r_ip.status, &r_ip.json()["code"]),
            (StatusCode::UNPROCESSABLE_ENTITY, &json!("private_infra_detected")),
            "{label} single-chunk IP must refuse: {}",
            r_ip.json()
        );

        // 3. >2 MiB file with secret in chunk 2 under private=true -> 422 secret_detected.
        let mut secret_big = Vec::with_capacity(2 * 1024 * 1024 + 256);
        secret_big.extend_from_slice(&bom);
        secret_big.resize(2 * 1024 * 1024 + 64, b'a');
        secret_big.extend_from_slice(format!("\ndb_password = \"{secret_val}\"\n").as_bytes());
        let r_big_sec = hub
            .try_publish(&[("big.bin", &secret_big)], json!({ "private": true }))
            .await;
        assert_eq!(
            (r_big_sec.status, &r_big_sec.json()["code"]),
            (StatusCode::UNPROCESSABLE_ENTITY, &json!("secret_detected")),
            "{label} >2 MiB secret must refuse: {}",
            r_big_sec.json()
        );

        // 4. >2 MiB file with custom_infra_patterns in chunk 2 under private=false -> 422 private_infra_detected.
        let mut custom_big = Vec::with_capacity(2 * 1024 * 1024 + 256);
        custom_big.extend_from_slice(&bom);
        custom_big.resize(2 * 1024 * 1024 + 64, b'a');
        custom_big.extend_from_slice(b"\nsee f8-bom-unique-infra-9d31e.corp\n");
        let r_big_custom = hub
            .try_publish(
                &[("big.bin", &custom_big)],
                json!({
                    "private": false,
                    "custom_infra_patterns": [unique_pat],
                }),
            )
            .await;
        assert_eq!(
            (r_big_custom.status, &r_big_custom.json()["code"]),
            (StatusCode::UNPROCESSABLE_ENTITY, &json!("private_infra_detected")),
            "{label} >2 MiB custom infra must refuse: {}",
            r_big_custom.json()
        );
    }

    assert_eq!(
        PublishScanner::custom_pattern_compilations(&unique_pat),
        1,
        "custom_infra_patterns must compile exactly once across BOM streaming scans"
    );
}

#[tokio::test]
async fn inline_html_rejects_case_and_folder_collisions_with_index_html() {
    let hub = Hub::new();
    let html = json!({"kind": "html", "body": "<p>Page</p>"});
    for path in ["INDEX.HTML", "Index.html", "index.html/a.js", "INDEX.HTML/a.js"] {
        let reply = hub.try_publish(&[(path, b"file")], html.clone()).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{path}");
    }
    hub.publish(&[("sub/index.html", PAGE), ("index.html.bak", PAGE)], html).await;
}

#[tokio::test]
async fn download_zip_refuses_legacy_case_and_prefix_collisions() {
    use postbox_artifacts::bundle::MAX_BUNDLE_FILES;
    use postbox_store::rusqlite::{params, Connection};
    let hub = Hub::new();
    let db = Connection::open(hub.dir.path().join("postbox.db")).unwrap();
    let html = json!({"kind": "html", "body": "<p>Page</p>"});
    for (file, legacy, extra) in [
        ("README.md", "readme.md", json!({})),
        ("Docs", "docs/a.txt", json!({})),
        ("a.js", "INDEX.HTML", html.clone()),
        ("a.js", "INDEX.HTML/a.js", html.clone()),
    ] {
        let created = hub.publish(&[(file, b"data")], extra).await;
        db.execute(
            "INSERT INTO artifact_files(artifact_id, rev, path, sha256, size, mime)
             SELECT artifact_id, rev, ?2, sha256, size, mime FROM artifact_files WHERE artifact_id = ?1",
            params![id(&created), legacy],
        ).unwrap();
        let reply = hub.open(&format!("{}~download", base(&created)), &[]).await;
        assert_eq!(reply.status, StatusCode::CONFLICT, "{file} and {legacy}");
        assert_eq!(reply.header("cache-control"), "no-store");
    }

    // Reuse one blob to test the full ZIP limit without 2000 upload requests.
    let created = hub.publish(&[("f0", b"x")], html).await;
    let added = db.execute(
        "WITH RECURSIVE files(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM files WHERE n+1 < ?2)
         INSERT INTO artifact_files(artifact_id, rev, path, sha256, size, mime)
         SELECT artifact_id, rev, 'f' || n, sha256, size, mime FROM artifact_files, files
         WHERE artifact_id = ?1 AND path = 'f0'",
        params![id(&created), MAX_BUNDLE_FILES],
    ).unwrap();
    assert_eq!(added, MAX_BUNDLE_FILES - 1);
    let reply = hub.open(&format!("{}~download", base(&created)), &[]).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header("content-type"), "application/zip");
    assert!(reply.bytes.starts_with(b"PK"));
}
