#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;
use std::time::Duration;

use postbox_core::Config;
use postbox_core::rpc::{RpcRequest, RpcResponse};
use postbox_server::{AppState, serve_unix_socket, unix_rpc_call};
use postbox_store::Store;

fn test_state() -> Arc<AppState> {
    let store = Store::open_in_memory(Config::default()).unwrap();
    AppState::new(store)
}

#[tokio::test]
async fn pb5_unix_socket_refuses_to_unlink_regular_file_or_symlink() {
    let dir = tempfile::tempdir().unwrap();
    let sock_dir = dir.path().join("run");
    std::fs::create_dir_all(&sock_dir).unwrap();
    std::fs::set_permissions(&sock_dir, std::fs::Permissions::from_mode(0o700)).unwrap();

    // 1. Existing regular file at socket path must fail and remain untouched.
    let regular_target = sock_dir.join("regular.sock");
    std::fs::write(&regular_target, b"do-not-delete").unwrap();
    let res = tokio::time::timeout(
        Duration::from_secs(2),
        serve_unix_socket(test_state(), regular_target.clone()),
    )
    .await;
    match res {
        Ok(Err(err)) => {
            assert_eq!(
                err.kind(),
                std::io::ErrorKind::InvalidInput,
                "expected InvalidInput for regular file at socket path, got {err}"
            );
        }
        other => panic!("expected Err(InvalidInput) for regular file at socket path, got {other:?}"),
    }
    assert_eq!(
        std::fs::read(&regular_target).unwrap(),
        b"do-not-delete",
        "regular file at socket path must never be unlinked or modified"
    );

    // 2. Existing symlink to a regular file at socket path must fail and leave both intact.
    let outside_file = dir.path().join("outside.txt");
    std::fs::write(&outside_file, b"keep-me").unwrap();
    let symlink_target = sock_dir.join("link.sock");
    std::os::unix::fs::symlink(&outside_file, &symlink_target).unwrap();
    let res_sym = tokio::time::timeout(
        Duration::from_secs(2),
        serve_unix_socket(test_state(), symlink_target.clone()),
    )
    .await;
    match res_sym {
        Ok(Err(err)) => {
            assert_eq!(
                err.kind(),
                std::io::ErrorKind::InvalidInput,
                "expected InvalidInput for symlink at socket path, got {err}"
            );
        }
        other => panic!("expected Err(InvalidInput) for symlink at socket path, got {other:?}"),
    }
    assert!(
        std::fs::symlink_metadata(&symlink_target)
            .unwrap()
            .file_type()
            .is_symlink(),
        "symlink at socket path must not be unlinked"
    );
    assert_eq!(std::fs::read(&outside_file).unwrap(), b"keep-me");

    // 3. Dangling symlink at socket path must also fail and stay intact.
    let dangling_link = sock_dir.join("dangling.sock");
    std::os::unix::fs::symlink(dir.path().join("nonexistent"), &dangling_link).unwrap();
    let res_dangling = tokio::time::timeout(
        Duration::from_secs(2),
        serve_unix_socket(test_state(), dangling_link.clone()),
    )
    .await;
    match res_dangling {
        Ok(Err(err)) => {
            assert_eq!(
                err.kind(),
                std::io::ErrorKind::InvalidInput,
                "expected InvalidInput for dangling symlink at socket path, got {err}"
            );
        }
        other => panic!("expected Err(InvalidInput) for dangling symlink, got {other:?}"),
    }
    assert!(
        std::fs::symlink_metadata(&dangling_link)
            .unwrap()
            .file_type()
            .is_symlink(),
        "dangling symlink at socket path must not be unlinked"
    );
}

#[tokio::test]
async fn pb5_unix_socket_refuses_symlink_parent_and_unowned_shared_dir() {
    let dir = tempfile::tempdir().unwrap();
    let real_parent = dir.path().join("real-parent");
    std::fs::create_dir_all(&real_parent).unwrap();
    std::fs::set_permissions(&real_parent, std::fs::Permissions::from_mode(0o755)).unwrap();

    let symlink_parent = dir.path().join("sym-parent");
    std::os::unix::fs::symlink(&real_parent, &symlink_parent).unwrap();

    let sock_in_sym = symlink_parent.join("local.sock");
    let res = tokio::time::timeout(
        Duration::from_secs(2),
        serve_unix_socket(test_state(), sock_in_sym),
    )
    .await;
    match res {
        Ok(Err(err)) => {
            assert_eq!(
                err.kind(),
                std::io::ErrorKind::InvalidInput,
                "expected InvalidInput for symlink parent dir, got {err}"
            );
        }
        other => panic!("expected Err(InvalidInput) for symlink parent dir, got {other:?}"),
    }
    assert_eq!(
        std::fs::metadata(&real_parent).unwrap().permissions().mode() & 0o777,
        0o755,
        "symlink parent target directory permissions must remain untouched"
    );

    // Binding directly in shared /tmp must fail cleanly with PermissionDenied and never chmod /tmp.
    let shared_sock = std::path::PathBuf::from(format!(
        "/tmp/pb5-shared-dir-test-{}.sock",
        std::process::id()
    ));
    let res_tmp = tokio::time::timeout(
        Duration::from_secs(2),
        serve_unix_socket(test_state(), shared_sock.clone()),
    )
    .await;
    match res_tmp {
        Ok(Err(err)) => {
            assert_eq!(
                err.kind(),
                std::io::ErrorKind::PermissionDenied,
                "expected PermissionDenied for shared /tmp parent, got {err}"
            );
        }
        other => panic!("expected Err(PermissionDenied) for shared /tmp parent, got {other:?}"),
    }
    assert!(!shared_sock.exists(), "must not create socket in shared /tmp");
}

#[tokio::test]
async fn pb5_unix_socket_replaces_stale_socket_with_0600_mode_and_serves_rpc() {
    let dir = tempfile::tempdir().unwrap();
    let sock_dir = dir.path().join("private");
    std::fs::create_dir_all(&sock_dir).unwrap();
    std::fs::set_permissions(&sock_dir, std::fs::Permissions::from_mode(0o755)).unwrap();

    let sock_path = sock_dir.join("local.sock");
    // Create a genuine stale Unix socket owned by the current user, then drop its listener.
    {
        let stale = std::os::unix::net::UnixListener::bind(&sock_path).unwrap();
        drop(stale);
    }
    assert!(std::fs::symlink_metadata(&sock_path).is_ok());

    let srv_sock = sock_path.clone();
    let srv = tokio::spawn(async move {
        let _ = serve_unix_socket(test_state(), srv_sock).await;
    });

    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    let resp = loop {
        match unix_rpc_call(&sock_path, &RpcRequest::Ping).await {
            Ok(resp) => break resp,
            Err(_) if tokio::time::Instant::now() < deadline => {
                tokio::task::yield_now().await;
            }
            Err(err) => panic!("unix socket did not accept RPC after replacing stale socket: {err}"),
        }
    };
    assert!(matches!(resp, RpcResponse::Ok { reply: Some(ref r), .. } if r == "pong"));

    let dir_mode = std::fs::metadata(&sock_dir).unwrap().permissions().mode() & 0o777;
    let sock_mode = std::fs::symlink_metadata(&sock_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(dir_mode, 0o700, "parent dir must be tightened to 0700");
    assert_eq!(sock_mode, 0o600, "socket must be 0600");
    srv.abort();
}

#[tokio::test]
async fn pb5_bind_unix_socket_publishes_0600_synchronously_before_accept() {
    let dir = tempfile::tempdir().unwrap();
    let sock_dir = dir.path().join("sync-bind");
    let sock_path = sock_dir.join("local.sock");

    let listener = postbox_server::bind_unix_socket(&sock_path).expect("bind_unix_socket must succeed");
    // Permissions are already 0700/0600 synchronously right after bind_unix_socket returns.
    let dir_mode = std::fs::symlink_metadata(&sock_dir).unwrap().permissions().mode() & 0o777;
    let sock_mode = std::fs::symlink_metadata(&sock_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(dir_mode, 0o700, "parent dir must be 0700 immediately after bind");
    assert_eq!(sock_mode, 0o600, "socket must be 0600 immediately after bind");
    // No temporary bind file remains in sock_dir.
    let entries: Vec<_> = std::fs::read_dir(&sock_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec!["local.sock"]);

    let srv = tokio::spawn(async move {
        let _ = postbox_server::serve_unix_listener(test_state(), listener).await;
    });
    let resp = unix_rpc_call(&sock_path, &RpcRequest::Ping).await.unwrap();
    assert!(matches!(resp, RpcResponse::Ok { reply: Some(ref r), .. } if r == "pong"));
    srv.abort();
}
