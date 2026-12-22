//! The library: one list of every artifact that a reader may see, with types, counts and previews.

mod file_support;

use std::collections::HashSet;

use axum::http::StatusCode;
use file_support::{Hub, Reply};
use serde_json::{json, Value};

async fn post(hub: &Hub, body: Value) -> Value {
    let reply = hub.api_json("POST", "/api/artifacts", &hub.agent, body).await;
    assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.json());
    reply.json()["artifact"].clone()
}

async fn markdown(hub: &Hub, title: &str, private: bool) -> String {
    let body = json!({ "kind": "markdown", "title": title, "body": format!("text of {title}"), "private": private });
    post(hub, body).await["id"].as_str().unwrap().to_string()
}

async fn library(hub: &Hub, query: &str, token: Option<&str>) -> Reply {
    let uri = format!("/api/library{query}");
    match token {
        Some(token) => hub.api("GET", &uri, token, "").await,
        None => hub.request("GET", &uri, &[]).await,
    }
}

async fn library_json(hub: &Hub, query: &str, token: Option<&str>) -> Value {
    let reply = library(hub, query, token).await;
    assert_eq!(reply.status, StatusCode::OK, "{query}: {}", reply.json());
    reply.json()
}

fn titles(answer: &Value) -> Vec<String> {
    answer["items"].as_array().unwrap().iter().map(|i| i["title"].as_str().unwrap().to_string()).collect()
}

fn form_payload() -> Value {
    json!({ "fields": [
        { "type": "choice", "id": "pick", "label": "Which plan?", "options": ["Small", "Medium", "Large", "Huge", "Giant"] },
        { "type": "text", "id": "why", "label": "Why?" },
    ]})
}

#[tokio::test]
async fn library_previews_a_markdown_document_and_a_form() {
    let hub = Hub::new();
    let body = "# Release notes\n\nIt **works** with [links](https://example.org).\n\n- one\n- two\n";
    post(&hub, json!({ "kind": "markdown", "title": "Release notes", "body": body })).await;
    post(&hub, json!({ "kind": "form", "title": "Plan", "payload": form_payload() })).await;
    let answer = library_json(&hub, "", Some(&hub.human)).await;
    let items = answer["items"].as_array().unwrap();
    let form = items.iter().find(|i| i["title"] == "Plan").unwrap();
    assert_eq!(form["type"], "form");
    assert_eq!(form["preview"], json!([
        { "role": "q", "text": "Which plan?" }, { "role": "o", "text": "Small" }, { "role": "o", "text": "Medium" },
        { "role": "o", "text": "Large" }, { "role": "o", "text": "Huge" }, { "role": "q", "text": "Why?" },
    ]));
    let doc = items.iter().find(|i| i["title"] == "Release notes").unwrap();
    assert_eq!((&doc["type"], &doc["kind"]), (&json!("document"), &json!("markdown")));
    assert_eq!(doc["preview"], json!([
        { "role": "p", "text": "It works with links." }, { "role": "li", "text": "one" }, { "role": "li", "text": "two" },
    ]));
    assert!(doc.get("view").is_none() && doc["current_rev"] == 1 && doc["author_handle"].is_string());
}

#[tokio::test]
async fn library_types_bundles_by_their_entry_and_gives_their_view() {
    let hub = Hub::new();
    hub.publish(&[("notes.txt", b"first line\n  second\n")], json!({ "title": "Log" })).await;
    hub.publish(&[("data.csv", b"name,size\nA,1\n")], json!({ "title": "Sheet" })).await;
    hub.publish(&[("m.glb", b"glTF")], json!({ "title": "Model" })).await;
    hub.publish(&[("index.html", b"<p>hi</p>")], json!({ "title": "Site" })).await;
    hub.publish(&[("a.png", b"x"), ("b.png", b"y")], json!({ "title": "Shots" })).await;
    let diff = "--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n";
    post(&hub, json!({ "kind": "diff", "title": "Patch", "body": diff })).await;
    let answer = library_json(&hub, "", Some(&hub.reader)).await;
    let item = |title: &str| answer["items"].as_array().unwrap().iter().find(|i| i["title"] == title).unwrap().clone();
    let log = item("Log");
    assert_eq!((&log["type"], &log["view"]["viewer"]), (&json!("document"), &json!("text")));
    assert!(log["view"]["base_url"].as_str().unwrap().starts_with("/a/"));
    assert_eq!(log["preview"], json!([{ "role": "code", "text": "first line" }, { "role": "code", "text": "  second" }]));
    assert_eq!(item("Sheet")["preview"], json!([{ "role": "tr", "text": "name | size" }, { "role": "tr", "text": "A | 1" }]));
    assert_eq!(item("Sheet")["type"], "data");
    assert_eq!(item("Patch")["preview"], json!([
        { "role": "ctx", "text": "keep" }, { "role": "del", "text": "old" }, { "role": "add", "text": "new" },
    ]));
    for (title, kind) in [("Model", "model"), ("Site", "page"), ("Shots", "other")] {
        assert_eq!(item(title)["type"], kind, "{title}");
        assert!(item(title).get("preview").is_none(), "{title}");
    }
    assert_eq!(answer["counts"], json!({ "all": 6, "document": 1, "data": 1, "model": 1, "page": 1, "other": 1, "diff": 1 }));
}

#[tokio::test]
async fn library_counts_follow_q_but_not_type() {
    let hub = Hub::new();
    markdown(&hub, "Solar Panel report", true).await;
    markdown(&hub, "Wind report", true).await;
    markdown(&hub, "100% done", true).await;
    post(&hub, json!({ "kind": "form", "title": "Solar survey", "payload": form_payload() })).await;
    let forms = library_json(&hub, "?type=form", Some(&hub.human)).await;
    assert_eq!(titles(&forms), vec!["Solar survey"]);
    assert_eq!(forms["counts"], json!({ "all": 4, "document": 3, "form": 1 }));
    let solar = library_json(&hub, "?q=SOLAR", Some(&hub.human)).await;
    assert_eq!(solar["counts"], json!({ "all": 2, "document": 1, "form": 1 }));
    let both = library_json(&hub, "?q=report%20panel&type=document", Some(&hub.human)).await;
    assert_eq!(titles(&both), vec!["Solar Panel report"]);
    assert_eq!(titles(&library_json(&hub, "?q=%25", Some(&hub.human)).await), vec!["100% done"]);
    assert_eq!(library_json(&hub, "?q=_", Some(&hub.human)).await["counts"], json!({ "all": 0 }));
    let author = forms["items"][0]["author_handle"].as_str().unwrap().to_string();
    let by_author = library_json(&hub, &format!("?q={author}%20wind"), Some(&hub.human)).await;
    assert_eq!(titles(&by_author), vec!["Wind report"]);
}

#[tokio::test]
async fn library_pages_walk_every_item_once_when_timestamps_are_equal() {
    let hub = Hub::new();
    for i in 0..23 {
        markdown(&hub, &format!("Item {i}"), true).await;
    }
    let db = postbox_store::rusqlite::Connection::open(hub.dir.path().join("postbox.db")).unwrap();
    db.execute("UPDATE artifacts SET updated_at = 1000 + (rowid % 3)", []).unwrap();
    let full = library_json(&hub, "?limit=100", Some(&hub.human)).await;
    let key = |i: &Value| (i["updated_at"].as_u64().unwrap(), i["id"].as_str().unwrap().to_string());
    let expected: Vec<_> = full["items"].as_array().unwrap().iter().map(key).collect();
    let mut sorted = expected.clone();
    sorted.sort_by(|a, b| b.cmp(a));
    assert_eq!((expected.len(), &sorted), (23, &expected));
    assert_eq!(full["next"], Value::Null);
    let (mut walked, mut cursor) = (Vec::new(), String::new());
    loop {
        let page = library_json(&hub, &format!("?limit=4{cursor}"), Some(&hub.human)).await;
        walked.extend(page["items"].as_array().unwrap().iter().map(key));
        match page["next"].as_str() {
            Some(next) => cursor = format!("&before={next}"),
            None => break,
        }
        assert_eq!(page["counts"]["all"], 23);
    }
    assert_eq!(walked, expected);
    assert_eq!(walked.iter().collect::<HashSet<_>>().len(), 23);
}

#[tokio::test]
async fn library_needs_a_token_and_hides_trashed_items() {
    let hub = Hub::new();
    markdown(&hub, "Open plan", false).await;
    markdown(&hub, "Secret plan", true).await;
    let gone = markdown(&hub, "Old plan", false).await;
    hub.api("POST", &format!("/api/artifacts/{gone}/trash"), &hub.human, "").await;
    let refused = library(&hub, "", None).await;
    assert_eq!(refused.status, StatusCode::UNAUTHORIZED);
    assert!(!String::from_utf8_lossy(&refused.bytes).contains("plan"));
    let human = library_json(&hub, "", Some(&hub.human)).await;
    assert_eq!(titles(&human), vec!["Secret plan", "Open plan"]);
    assert_eq!(human["counts"], json!({ "all": 2, "document": 2 }));

    let reported = post(&hub, json!({ "kind": "markdown", "title": "Report", "body": "Text", "create_thread": true })).await;
    let thread = reported["thread_id"].as_str().unwrap().to_string();
    let all = library_json(&hub, "", Some(&hub.human)).await;
    assert_eq!(all["counts"]["all"], 3);
    hub.api("POST", &format!("/api/threads/{thread}/trash"), &hub.human, "").await;
    let without = library_json(&hub, "", Some(&hub.human)).await;
    assert_eq!(titles(&without), vec!["Secret plan", "Open plan"], "the trash holds the thread and its artifact");
    hub.api("POST", &format!("/api/threads/{thread}/restore"), &hub.human, "").await;
    assert_eq!(library_json(&hub, "", Some(&hub.human)).await["counts"]["all"], 3);
}

#[tokio::test]
async fn library_refuses_bad_parameters() {
    let hub = Hub::new();
    let long = "a".repeat(201);
    for query in [
        "?type=bogus", "?type=", "?q=", "?q=%20%20", &format!("?q={long}"), "?limit=0", "?limit=101",
        "?limit=x", "?limit=-1", "?before=bad", "?before=1.a%20b", "?before=x.id", "?before=",
    ] {
        let reply = library(&hub, query, Some(&hub.human)).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{query}");
        assert!(reply.json()["error"].as_str().is_some_and(|e| !e.is_empty()), "{query}: {}", reply.json());
    }
    assert_eq!(library(&hub, &format!("?q={}", "a".repeat(200)), Some(&hub.human)).await.status, StatusCode::OK);
}

/// Run with `cargo test --release --test library -- --ignored`: a debug build is far slower.
#[tokio::test]
#[ignore = "timing; run in a release build"]
async fn library_answers_quickly_with_5000_artifacts() {
    let hub = Hub::new();
    let agent = postbox_core::Principal::Agent { id: "worker-1".into() };
    let long_body = format!("# Heading\n\n{}", "Some words of a long report. ".repeat(4_000));
    {
        let mut store = hub.state.store.lock().unwrap();
        for i in 0..5_000u64 {
            let (kind, body, payload) = match i % 4 {
                0 => ("form", Value::Null, form_payload()),
                1 => ("diff", json!("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n"), Value::Null),
                _ => ("markdown", json!(long_body), Value::Null),
            };
            let input = serde_json::from_value(json!({
                "slug": "s", "title": format!("Report {i}"), "kind": kind, "body": body, "payload": payload,
                "policy": {}, "custom_infra_patterns": [],
            })).unwrap();
            store.publish_artifact(input, &agent, 1_000 + i / 3).unwrap();
        }
    }
    for query in ["", "?q=report%2042", "?type=form", "?limit=100"] {
        library_json(&hub, query, Some(&hub.human)).await;
        let mut times: Vec<std::time::Duration> = Vec::new();
        for _ in 0..7 {
            let start = std::time::Instant::now();
            library_json(&hub, query, Some(&hub.human)).await;
            times.push(start.elapsed());
        }
        times.sort();
        println!("library {query:>16}: median {:?}, max {:?}", times[3], times[6]);
        assert!(times[3] < std::time::Duration::from_millis(50), "{query}: {times:?}");
    }
}
