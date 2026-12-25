//! Upload protocol of the blob store: resume, conflicts, limits and collection.


use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::http::StatusCode;
use crate::file_support::{id, roomy_disk, Hub, GIB};
use postbox_artifacts::content_hash_hex;
use postbox_server::blobs::gc::{collect_blobs, BLOB_GRACE_SECS};
use postbox_server::blobs::{BlobConfig, DiskSpace};
use postbox_server::now_secs;
use postbox_store::artifacts::BlobRecord;
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::json;

fn part_uri(sha256: &str, offset: usize, size: usize) -> String {
    format!("/api/blobs/{sha256}?offset={offset}&size={size}")
}

fn tmp_files(hub: &Hub) -> Vec<String> {
    match std::fs::read_dir(hub.dir.path().join("blobs/tmp")) {
        Ok(entries) => entries.map(|e| e.unwrap().file_name().into_string().unwrap()).collect(),
        Err(_) => Vec::new(),
    }
}

#[tokio::test]
async fn upload_resumes_at_the_real_offset_and_lands_with_private_modes() {
    use std::os::unix::fs::PermissionsExt;
    let hub = Hub::new();
    let data: Vec<u8> = (0..100_000u32).map(|i| (i % 251) as u8).collect();
    let sha = content_hash_hex(&data);
    let check = hub.api_json("POST", "/api/blobs/check", &hub.agent, json!({ "sha256": [sha, sha] })).await;
    assert_eq!(check.json(), json!({ "missing": [sha] }));

    let first = hub.api("PUT", &part_uri(&sha, 0, data.len()), &hub.agent, data[..40_000].to_vec()).await;
    assert_eq!(first.json(), json!({ "sha256": sha, "size": null, "offset": 40_000, "complete": false }));
    for wrong in [0, 39_999, 40_001] {
        let reply = hub.api("PUT", &part_uri(&sha, wrong, data.len()), &hub.agent, data[wrong..].to_vec()).await;
        assert_eq!(reply.status, StatusCode::CONFLICT);
        assert_eq!((&reply.json()["code"], &reply.json()["offset"]), (&json!("offset_mismatch"), &json!(40_000)));
    }
    let status = hub.api("GET", &format!("/api/blobs/{sha}"), &hub.agent, "").await;
    assert_eq!(status.json()["offset"], 40_000);
    let last = hub.api("PUT", &part_uri(&sha, 40_000, data.len()), &hub.agent, data[40_000..].to_vec()).await;
    assert_eq!(last.json(), json!({ "sha256": sha, "size": data.len(), "offset": data.len(), "complete": true }));

    let path = hub.dir.path().join("blobs").join(&sha[..2]).join(&sha);
    assert_eq!(std::fs::read(&path).unwrap(), data);
    let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!((mode(&path), mode(path.parent().unwrap())), (0o600, 0o700));
    assert!(tmp_files(&hub).is_empty());
    let check = hub.api_json("POST", "/api/blobs/check", &hub.agent, json!({ "sha256": [sha] })).await;
    assert_eq!(check.json(), json!({ "missing": [] }));

    // The file can go missing, for example after a restore of the database only.
    std::fs::remove_file(&path).unwrap();
    let check = hub.api_json("POST", "/api/blobs/check", &hub.agent, json!({ "sha256": [sha] })).await;
    assert_eq!(check.json(), json!({ "missing": [sha] }));
    hub.upload(&data).await;
    assert!(path.exists());
}

#[tokio::test]
async fn wrong_bytes_are_removed_and_the_upload_can_start_again() {
    let hub = Hub::new();
    let sha = content_hash_hex(b"right");
    let reply = hub.api("PUT", &part_uri(&sha, 0, 5), &hub.agent, "wrong").await;
    assert_eq!(reply.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(reply.json()["code"], "hash_mismatch");
    assert!(tmp_files(&hub).is_empty());
    hub.upload(b"right").await;

    let sha = content_hash_hex(b"12345");
    let reply = hub.api("PUT", &part_uri(&sha, 0, 5), &hub.agent, "123456").await;
    assert_eq!((reply.status, &reply.json()["code"]), (StatusCode::BAD_REQUEST, &json!("past_end")));
    hub.upload(b"12345").await;

    // A client that declared a larger size left more bytes than the real file has;
    // a valid smaller preimage proves ownership and replaces the bogus .part without wiping valid uploads.
    let sha = content_hash_hex(b"ab");
    hub.api("PUT", &part_uri(&sha, 0, 100), &hub.agent, "abcdef").await;
    let reply = hub.api("PUT", &part_uri(&sha, 0, 2), &hub.agent, "ab").await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!((&reply.json()["complete"], &reply.json()["offset"]), (&json!(true), &json!(2)));
    hub.upload(b"ab").await;
    hub.upload(b"").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_clients_finish_the_same_file_and_never_mix_bytes() {
    let hub = Arc::new(Hub::new());
    let mut rng = StdRng::seed_from_u64(7);
    for round in 0..8 {
        let data: Vec<u8> = (0..rng.random_range(1..200_000)).map(|_| rng.random()).collect();
        let sha = content_hash_hex(&data);
        let data = Arc::new(data);
        let clients: Vec<_> = (0..4)
            .map(|client| {
                let (hub, data, sha) = (Arc::clone(&hub), Arc::clone(&data), sha.clone());
                let mut rng = StdRng::seed_from_u64(round * 10 + client);
                tokio::spawn(async move {
                    let mut offset = 0usize;
                    loop {
                        let end = (offset + rng.random_range(1..60_000)).min(data.len());
                        let reply = hub
                            .api("PUT", &part_uri(&sha, offset, data.len()), &hub.agent, data[offset..end].to_vec())
                            .await;
                        let body = reply.json();
                        assert!(matches!(reply.status, StatusCode::OK | StatusCode::CONFLICT), "{body}");
                        if body["complete"] == true {
                            return;
                        }
                        offset = body["offset"].as_u64().unwrap() as usize;
                    }
                })
            })
            .collect();
        for client in clients {
            client.await.unwrap();
        }
        let path = hub.dir.path().join("blobs").join(&sha[..2]).join(&sha);
        assert_eq!(std::fs::read(path).unwrap(), *data);
    }
    assert!(tmp_files(&hub).is_empty());
}

#[tokio::test]
async fn limits_refuse_large_files_and_a_full_disk() {
    let free = Arc::new(AtomicU64::new(0));
    let probe = Arc::clone(&free);
    let hub = Hub::with_config(BlobConfig {
        max_file_bytes: 1000,
        disk: Arc::new(move |_| Ok(DiskSpace { free: probe.load(Ordering::SeqCst), total: 200 * GIB })),
    });
    let sha = content_hash_hex(b"0123456789");
    // 10% of 200 GiB is more than 5 GiB, so 5 GiB must stay free.
    free.store(5 * GIB + 9, Ordering::SeqCst);
    let reply = hub.api("PUT", &part_uri(&sha, 0, 10), &hub.agent, "0123456789").await;
    assert_eq!((reply.status, &reply.json()["code"]), (StatusCode::INSUFFICIENT_STORAGE, &json!("disk_full")));
    assert!(reply.json()["error"].as_str().unwrap().contains("purge old artifacts"));
    free.store(5 * GIB - 1, Ordering::SeqCst);
    let reply = hub.api("PUT", "/api/drop/a.txt", &hub.agent, "x").await;
    assert_eq!(reply.status, StatusCode::INSUFFICIENT_STORAGE);
    free.store(5 * GIB + 10, Ordering::SeqCst);
    hub.upload(b"0123456789").await;

    let reply = hub.api("PUT", &part_uri(&sha, 0, 1001), &hub.agent, "x").await;
    assert_eq!((reply.status, &reply.json()["max_file_bytes"]), (StatusCode::PAYLOAD_TOO_LARGE, &json!(1000)));
    let reply = hub.api("PUT", "/api/drop/a.txt", &hub.agent, vec![b'x'; 1001]).await;
    assert_eq!(reply.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(tmp_files(&hub).is_empty());
}

#[tokio::test]
async fn the_first_upload_of_a_hub_uses_the_real_disk() {
    // The machine must have more free space than the reserve, as every build machine does.
    let hub = Hub::with_config(BlobConfig::from_env());
    assert!(!hub.dir.path().join("blobs").exists());
    hub.upload(b"first").await;
}

#[tokio::test]
async fn a_disk_that_fills_up_is_not_a_hub_error() {
    for (kind, status) in [
        (std::io::ErrorKind::StorageFull, StatusCode::INSUFFICIENT_STORAGE),
        (std::io::ErrorKind::QuotaExceeded, StatusCode::INSUFFICIENT_STORAGE),
        (std::io::ErrorKind::PermissionDenied, StatusCode::INTERNAL_SERVER_ERROR),
    ] {
        let config = BlobConfig { disk: Arc::new(move |_| Err(kind.into())), ..roomy_disk() };
        let hub = Hub::with_config(config);
        let reply = hub.api("PUT", &part_uri(&content_hash_hex(b"ab"), 0, 2), &hub.agent, "ab").await;
        assert_eq!(reply.status, status, "{kind}");
        assert_eq!(reply.json()["code"] == "disk_full", status == StatusCode::INSUFFICIENT_STORAGE);
    }
}

#[tokio::test]
async fn small_disks_keep_a_tenth_free() {
    let hub = Hub::with_config(BlobConfig {
        disk: Arc::new(|_| Ok(DiskSpace { free: GIB, total: 10 * GIB })),
        ..roomy_disk()
    });
    let reply = hub.api("PUT", &part_uri(&content_hash_hex(b"a"), 0, 1), &hub.agent, "a").await;
    assert_eq!(reply.status, StatusCode::INSUFFICIENT_STORAGE);
}

#[tokio::test]
async fn uploads_need_the_write_scope() {
    let hub = Hub::new();
    let uri = part_uri(&content_hash_hex(b"a"), 0, 1);
    assert_eq!(hub.api("PUT", &uri, &hub.reader, "a").await.status, StatusCode::FORBIDDEN);
    assert_eq!(hub.api("PUT", "/api/drop/a.txt", &hub.reader, "a").await.status, StatusCode::FORBIDDEN);
    assert_eq!(hub.request("PUT", &uri, &[]).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(hub.request("PUT", "/api/drop/a.txt", &[]).await.status, StatusCode::UNAUTHORIZED);
    for bad in ["x", &"A".repeat(64), "..%2F..%2Fpostbox.db"] {
        let reply = hub.api("PUT", &format!("/api/blobs/{bad}?size=1"), &hub.agent, "a").await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{bad}");
    }
}

/// Random publish, republish, poster, trash, restore, purge, time and collection orders.
/// Every live or trashed revision keeps its bytes; every old unused blob goes away.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn property_collection_keeps_every_blob_in_use() {
    let hub = Hub::new();
    let mut rng = StdRng::seed_from_u64(0x6763);
    let contents: Vec<Vec<u8>> = (0..12).map(|i| format!("content {i}").into_bytes()).collect();
    let mut live: Vec<String> = Vec::new();
    let mut trashed: Vec<String> = Vec::new();
    let mut collected = 0;
    let mut now = now_secs();
    for step in 0..400 {
        let index = rng.random_range(0..live.len().max(1));
        match rng.random_range(0..9) {
            0..=2 => {
                let files: Vec<(String, &[u8])> = (0..rng.random_range(1..4))
                    .map(|n| (format!("f{n}.txt"), contents[rng.random_range(0..contents.len())].as_slice()))
                    .collect();
                let files: Vec<(&str, &[u8])> = files.iter().map(|(p, b)| (p.as_str(), *b)).collect();
                let update = live.get(index).filter(|_| step % 2 == 0).cloned();
                let created = hub.publish(&files, json!({ "artifact_id": update })).await;
                if update.is_none() {
                    live.push(id(&created));
                }
            }
            3 => {
                // An upload without a publish.
                hub.upload(&contents[rng.random_range(0..contents.len())]).await;
            }
            4 if !live.is_empty() => {
                let target = live.swap_remove(index);
                hub.api("POST", &format!("/api/artifacts/{target}/trash"), &hub.human, "").await;
                trashed.push(target);
            }
            5 if !trashed.is_empty() => {
                let target = trashed.swap_remove(0);
                hub.api("POST", &format!("/api/artifacts/{target}/restore"), &hub.human, "").await;
                live.push(target);
            }
            6 if !trashed.is_empty() => {
                let target = trashed.swap_remove(0);
                let reply = hub.api("DELETE", &format!("/api/artifacts/{target}"), &hub.human, "").await;
                assert_eq!(reply.status, StatusCode::OK);
            }
            7 => now += rng.random_range(0..BLOB_GRACE_SECS),
            _ => {
                let state = Arc::clone(&hub.state);
                let at = now;
                let report = tokio::task::spawn_blocking(move || collect_blobs(&state, at).unwrap()).await.unwrap();
                collected += report.blobs;
            }
        }
        let used: std::collections::HashSet<String> = {
            let store = hub.state.store.lock().unwrap();
            live.iter()
                .flat_map(|a| {
                    let revs = store.get_artifact(a, None).unwrap().artifact.current_rev;
                    (1..=revs).flat_map(|r| store.revision_files(a, r).unwrap()).collect::<Vec<_>>()
                })
                .map(|f| f.sha256)
                .collect()
        };
        for sha in used {
            assert!(hub.state.blobs.as_ref().unwrap().path(&sha).exists(), "step {step} lost {sha}");
        }
        if step % 50 == 49 {
            for target in &trashed {
                hub.api("POST", &format!("/api/artifacts/{target}/restore"), &hub.human, "").await;
            }
            live.append(&mut trashed);
        }
    }
    assert!(collected > 5, "the run must exercise collection, collected {collected}");
    for target in live {
        hub.api("DELETE", &format!("/api/artifacts/{target}?now=1"), &hub.human, "").await;
    }
    let state = Arc::clone(&hub.state);
    tokio::task::spawn_blocking(move || collect_blobs(&state, now_secs() + BLOB_GRACE_SECS + 60).unwrap())
        .await
        .unwrap();
    let left: Vec<_> = std::fs::read_dir(hub.dir.path().join("blobs"))
        .unwrap()
        .flat_map(|d| std::fs::read_dir(d.unwrap().path()).unwrap())
        .collect();
    assert!(left.is_empty(), "{left:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_status_request_does_not_renew_the_grace_period_but_a_check_does() {
    let hub = Hub::new();
    let bytes = b"old file";
    let sha = content_hash_hex(bytes);
    let path = hub.state.blobs.as_ref().unwrap().path(&sha);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, bytes).unwrap();
    let record = BlobRecord { size: bytes.len() as u64, crc32: crc32fast::hash(bytes) };
    hub.state.store.lock().unwrap().record_blob(&sha, record, 1000).unwrap();
    let unused = || {
        let state = Arc::clone(&hub.state);
        let old = state.store.lock().unwrap().unused_blobs(1001).unwrap();
        old.len()
    };
    let status = hub.api("GET", &format!("/api/blobs/{sha}"), &hub.agent, "").await.json();
    assert_eq!((&status["complete"], &status["offset"]), (&json!(true), &json!(bytes.len())));
    assert_eq!(unused(), 1);
    let check = hub.api_json("POST", "/api/blobs/check", &hub.agent, json!({ "sha256": [sha] })).await;
    assert_eq!(check.json()["missing"], json!([]));
    assert_eq!(unused(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn collection_waits_24_hours_and_removes_strays() {
    let hub = Hub::new();
    let sha = hub.upload(b"unused").await;
    hub.api("PUT", &part_uri(&content_hash_hex(b"never"), 0, 5), &hub.agent, "ne").await;
    let folder = hub.dir.path().join("blobs/ab");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join(format!("ab{}", "0".repeat(62))), b"crash").unwrap();
    let run = async |at: u64| {
        let state = Arc::clone(&hub.state);
        tokio::task::spawn_blocking(move || collect_blobs(&state, at).unwrap()).await.unwrap()
    };
    let early = run(now_secs() + BLOB_GRACE_SECS - 60).await;
    assert_eq!((early.blobs, early.stray_files), (0, 0));
    let late = run(now_secs() + BLOB_GRACE_SECS + 60).await;
    assert_eq!((late.blobs, late.stray_files), (1, 2));
    assert!(!hub.state.blobs.as_ref().unwrap().path(&sha).exists());
}
