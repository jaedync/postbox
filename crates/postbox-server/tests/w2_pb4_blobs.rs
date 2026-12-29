//! Regression tests for file lifetime across streaming, intake, and garbage collection.

#[path = "integration/file_support/mod.rs"]
mod file_support;

use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::http::StatusCode;
use file_support::Hub;
use postbox_artifacts::{content_hash_hex, scanner::PublishPolicy};
use postbox_server::artifact_files::intake::{self, FileRef};
use postbox_server::blobs::gc::{collect_blobs, GcReport, BLOB_GRACE_SECS};
use rand::{rngs::StdRng, Rng, SeedableRng};
use tokio::sync::oneshot;

async fn sweep(hub: &Hub) -> GcReport {
    let state = Arc::clone(&hub.state);
    // Age even files touched in the current second without waiting for real time.
    let now = postbox_server::now_secs() + BLOB_GRACE_SECS + 1;
    tokio::task::spawn_blocking(move || collect_blobs(&state, now).unwrap())
        .await
        .unwrap()
}

fn paused_body() -> (Body, oneshot::Receiver<()>, oneshot::Sender<Bytes>) {
    let (started, ready) = oneshot::channel();
    let (send, recv) = oneshot::channel();
    let body = Body::from_stream(futures::stream::once(async move {
        // The uploader polls its body only after opening the destination file.
        started.send(()).unwrap();
        recv.await
    }));
    (body, ready, send)
}

#[tokio::test]
async fn pb4_sweep_during_whole_upload_keeps_only_the_active_file() {
    let hub = Hub::new();
    let (body, ready, send) = paused_body();
    let upload = hub.api("PUT", "/api/drop/sample.txt", &hub.agent, body);
    let during = async {
        ready.await.unwrap();
        let dir = hub.state.blobs.as_ref().unwrap().root().join("tmp");
        let stale = dir.join("abandoned.whole");
        std::fs::write(&stale, b"old").unwrap();
        let report = sweep(&hub).await;
        assert!(!stale.exists());
        send.send(Bytes::from_static(b"sample")).unwrap();
        report
    };
    let (reply, report) = tokio::join!(upload, during);
    assert_eq!(report.stray_files, 1);
    assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.json());
    assert_eq!(sweep(&hub).await, GcReport::default());
}

#[tokio::test]
async fn pb4_whole_install_retires_the_matching_partial_only() {
    let hub = Hub::new();
    let digest = content_hash_hex(b"complete");
    let tmp = hub.state.blobs.as_ref().unwrap().root().join("tmp");
    let part = tmp.join(format!("{digest}.part"));
    let uri = format!("/api/blobs/{digest}?offset=0&size=8");
    let partial = hub.api("PUT", &uri, &hub.agent, "com").await;
    assert_eq!(partial.json()["offset"], 3);
    assert!(part.exists());
    let other = tmp.join(format!("{}.part", content_hash_hex(b"other")));
    std::fs::write(&other, b"oth").unwrap();
    let reply = hub.api("PUT", "/api/drop/sample.txt", &hub.agent, "complete").await;
    assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.json());
    assert!(!part.exists());
    assert_eq!(std::fs::read(other).unwrap(), b"oth");
}

fn files(digest: &str) -> Vec<FileRef> {
    ["sample.txt", "alias.txt"]
        .map(|name| FileRef { path: name.into(), sha256: digest.into() })
        .into()
}

#[tokio::test]
async fn pb4_property_sweep_respects_overlapping_preparations_until_last_drop() {
    let hub = Hub::new();
    let data = b"shared upload";
    let digest = hub.upload(data).await;
    let path = hub.state.blobs.as_ref().unwrap().path(&digest);
    let mut rng = StdRng::seed_from_u64(0x5042_3402);
    let mut pending = Vec::new();
    for step in 0..48 {
        if pending.is_empty() || rng.random_bool(0.5) {
            if !path.exists() {
                assert_eq!(hub.upload(data).await, digest);
            }
            pending.push(intake::prepare(&hub.state, files(&digest), None, PublishPolicy::default(), &[])
                .await.unwrap());
        } else {
            pending.swap_remove(rng.random_range(0..pending.len()));
        }
        let report = sweep(&hub).await;
        assert_eq!(report.blobs, usize::from(pending.is_empty()), "step {step}");
        assert_eq!(path.is_file(), !pending.is_empty());
        let record = hub.state.store.lock().unwrap().blob(&digest).unwrap();
        assert_eq!(record.is_some(), !pending.is_empty());
    }
    pending.clear();
    sweep(&hub).await;
    assert!(!path.exists());
}

#[tokio::test]
async fn pb4_failed_preparation_releases_already_verified_hashes() {
    let hub = Hub::new();
    let digest = hub.upload(b"available").await;
    let mut refs = files(&digest);
    refs[1].sha256 = content_hash_hex(b"missing");
    let result = intake::prepare(&hub.state, refs, None, PublishPolicy::default(), &[]).await;
    assert!(result.is_err());
    assert_eq!(sweep(&hub).await.blobs, 1);
}

#[tokio::test]
async fn pb4_gc_skips_a_smaller_candidate_and_its_active_partial() {
    let hub = Hub::new();
    let digest = content_hash_hex(b"ab");
    let uri = format!("/api/blobs/{digest}?size=100");
    let partial = hub.api("PUT", &uri, &hub.agent, "abcdef").await;
    assert_eq!(partial.json()["offset"], 6);
    let (body, ready, send) = paused_body();
    let uri = format!("/api/blobs/{digest}?size=2");
    let upload = hub.api("PUT", &uri, &hub.agent, body);
    let during = async {
        ready.await.unwrap();
        let report = sweep(&hub).await;
        send.send(Bytes::from_static(b"ab")).unwrap();
        report
    };
    let (reply, report) = tokio::join!(upload, during);
    assert_eq!(report, GcReport::default());
    assert_eq!(reply.status, StatusCode::OK, "{}", reply.json());
    assert_eq!(reply.json()["complete"], true);
    assert_eq!(sweep(&hub).await, GcReport { blobs: 1, stray_files: 0 });
}

#[tokio::test]
async fn pb4_cancelling_a_prepared_publish_releases_the_pin() {
    let hub = Hub::new();
    let digest = hub.upload(b"uncommitted").await;
    let (ready, wait) = oneshot::channel();
    let state = Arc::clone(&hub.state);
    let task = tokio::spawn(async move {
        let prepared = intake::prepare(&state, files(&digest), None, PublishPolicy::default(), &[])
            .await.unwrap();
        ready.send(()).unwrap();
        std::future::pending::<()>().await;
        drop(prepared);
    });
    wait.await.unwrap();
    assert_eq!(sweep(&hub).await, GcReport::default());
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(sweep(&hub).await.blobs, 1);
}
