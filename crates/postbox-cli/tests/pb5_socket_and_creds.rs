#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::process::Command;

#[tokio::test]
async fn pb5_serve_fails_synchronously_when_unix_socket_bind_fails() {
    let bin = env!("CARGO_BIN_EXE_postbox");
    let dir = tempfile::tempdir().unwrap();

    // 1. Shared unowned directory (/tmp) must fail synchronously with non-zero exit and no listening line.
    let tmp_sock = format!("/tmp/pb5-cli-eperm-{}.sock", std::process::id());
    let mut child = Command::new(bin)
        .args([
            "--data-dir",
            dir.path().to_str().unwrap(),
            "serve",
            "--local",
            "--addr",
            "127.0.0.1:0",
            "--unix-socket",
            &tmp_sock,
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let mut stdout_reader = BufReader::new(stdout);
    let mut first_line = String::new();
    let read_res =
        tokio::time::timeout(Duration::from_secs(15), stdout_reader.read_line(&mut first_line))
            .await;

    let status_res = match read_res {
        Ok(Ok(0)) => tokio::time::timeout(Duration::from_secs(15), child.wait()).await,
        Ok(Ok(_)) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            panic!("serve printed stdout before unix socket bind succeeded: {first_line:?}");
        }
        Ok(Err(err)) => {
            let _ = child.kill().await;
            panic!("failed reading serve stdout: {err}");
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            panic!("serve hung instead of exiting on unix socket bind error");
        }
    };
    let status = status_res.expect("serve did not exit in time").unwrap();
    let mut err_buf = String::new();
    let mut stderr_reader = BufReader::new(stderr);
    let _ = stderr_reader.read_to_string(&mut err_buf).await;

    assert!(
        !status.success(),
        "serve must exit non-zero on unix socket bind error; stderr={err_buf}"
    );
    assert!(
        !first_line.contains("listening"),
        "serve must not report listening when unix socket bind fails"
    );
    assert!(
        !std::path::Path::new(&tmp_sock).exists(),
        "failed bind must not leave socket file in /tmp"
    );

    // 2. Existing regular file at --unix-socket must fail synchronously and leave the file untouched.
    let reg_dir = tempfile::tempdir().unwrap();
    let regular_file = reg_dir.path().join("keep-me.sock");
    std::fs::write(&regular_file, b"untouched-regular-file").unwrap();
    let mut child2 = Command::new(bin)
        .args([
            "--data-dir",
            reg_dir.path().to_str().unwrap(),
            "serve",
            "--local",
            "--addr",
            "127.0.0.1:0",
            "--unix-socket",
            regular_file.to_str().unwrap(),
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let mut out2_reader = BufReader::new(child2.stdout.take().unwrap());
    let mut line2 = String::new();
    match tokio::time::timeout(Duration::from_secs(15), out2_reader.read_line(&mut line2)).await {
        Ok(Ok(n)) if n > 0 => {
            let _ = child2.kill().await;
            let _ = child2.wait().await;
            panic!("serve printed stdout despite regular file at --unix-socket: {line2:?}");
        }
        Ok(Ok(0)) => {}
        other => {
            let _ = child2.kill().await;
            panic!("unexpected stdout result for regular file --unix-socket: {other:?}");
        }
    }
    let status2 = tokio::time::timeout(Duration::from_secs(15), child2.wait())
        .await
        .expect("serve did not exit in time")
        .unwrap();
    assert!(!status2.success(), "serve must exit non-zero for regular file at --unix-socket");
    assert_eq!(
        std::fs::read(&regular_file).unwrap(),
        b"untouched-regular-file",
        "existing regular file at --unix-socket must remain intact"
    );
}

#[tokio::test]
async fn pb5_cli_refuses_insecure_and_symlinked_credentials_json() {
    let bin = env!("CARGO_BIN_EXE_postbox");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let received_reqs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let received_bg = Arc::clone(&received_reqs);

    let srv = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = [0u8; 4096];
            if let Ok(n) = sock.read(&mut buf).await {
                received_bg
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&buf[..n]).to_string());
            }
            let _ = sock
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n[]",
                )
                .await;
        }
    });

    let server_url = format!("http://{addr}");
    let payload = serde_json::json!({
        "server": server_url,
        "token": "pbx_pb5_secret_never_load",
        "scope": "agent",
    })
    .to_string();

    // 1. 0644 credentials.json must be rejected with chmod 600 guidance and never sent.
    let dir_644 = tempfile::tempdir().unwrap();
    let creds_644 = dir_644.path().join("credentials.json");
    std::fs::write(&creds_644, &payload).unwrap();
    std::fs::set_permissions(&creds_644, std::fs::Permissions::from_mode(0o644)).unwrap();

    let out_644 = Command::new(bin)
        .args([
            "--data-dir",
            dir_644.path().to_str().unwrap(),
            "--server",
            &server_url,
            "threads",
        ])
        .env_remove("POSTBOX_SERVER")
        .env_remove("POSTBOX_TOKEN")
        .output()
        .await
        .unwrap();
    let stderr_644 = String::from_utf8_lossy(&out_644.stderr);
    assert!(
        !out_644.status.success(),
        "0644 credentials.json must fail closed with non-zero exit"
    );
    assert!(
        stderr_644.contains("chmod 600"),
        "expected chmod 600 error on stderr for 0644 credentials.json, got: {stderr_644}"
    );
    assert!(
        !stderr_644.contains("pbx_pb5_secret_never_load"),
        "stderr must never leak credential token"
    );

    // 1b. 0644 credentials.json with no --server/--token must also fail closed without fallback.
    let out_644_no_flags = Command::new(bin)
        .args(["--data-dir", dir_644.path().to_str().unwrap(), "threads"])
        .env_remove("POSTBOX_SERVER")
        .env_remove("POSTBOX_TOKEN")
        .output()
        .await
        .unwrap();
    assert!(
        !out_644_no_flags.status.success(),
        "0644 credentials.json without flags must fail closed"
    );
    assert!(
        String::from_utf8_lossy(&out_644_no_flags.stderr).contains("chmod 600"),
        "expected chmod 600 error without flags"
    );

    // 1c. password status against 0644 credentials.json without explicit creds must fail closed.
    let out_pw_644 = Command::new(bin)
        .args([
            "--data-dir",
            dir_644.path().to_str().unwrap(),
            "--server",
            &server_url,
            "password",
            "status",
        ])
        .env_remove("POSTBOX_SERVER")
        .env_remove("POSTBOX_URL")
        .env_remove("POSTBOX_TOKEN")
        .output()
        .await
        .unwrap();
    assert!(
        !out_pw_644.status.success(),
        "password status with 0644 credentials.json must fail closed"
    );
    assert!(
        String::from_utf8_lossy(&out_pw_644.stderr).contains("chmod 600"),
        "expected chmod 600 error on password status stderr, got: {}",
        String::from_utf8_lossy(&out_pw_644.stderr)
    );

    // 2. 0666 credentials.json must fail closed.
    let dir_666 = tempfile::tempdir().unwrap();
    let creds_666 = dir_666.path().join("credentials.json");
    std::fs::write(&creds_666, &payload).unwrap();
    std::fs::set_permissions(&creds_666, std::fs::Permissions::from_mode(0o666)).unwrap();

    let out_666 = Command::new(bin)
        .args([
            "--data-dir",
            dir_666.path().to_str().unwrap(),
            "--server",
            &server_url,
            "threads",
        ])
        .env_remove("POSTBOX_SERVER")
        .env_remove("POSTBOX_TOKEN")
        .output()
        .await
        .unwrap();
    let stderr_666 = String::from_utf8_lossy(&out_666.stderr);
    assert!(
        !out_666.status.success(),
        "0666 credentials.json must fail closed with non-zero exit"
    );
    assert!(
        stderr_666.contains("chmod 600"),
        "expected chmod 600 error on stderr for 0666 credentials.json, got: {stderr_666}"
    );

    // 3. Symlinked credentials.json pointing to a 0600 file must fail closed.
    let dir_sym = tempfile::tempdir().unwrap();
    let real_file = dir_sym.path().join("real-creds.json");
    std::fs::write(&real_file, &payload).unwrap();
    std::fs::set_permissions(&real_file, std::fs::Permissions::from_mode(0o600)).unwrap();
    std::os::unix::fs::symlink(&real_file, dir_sym.path().join("credentials.json")).unwrap();

    let out_sym = Command::new(bin)
        .args([
            "--data-dir",
            dir_sym.path().to_str().unwrap(),
            "--server",
            &server_url,
            "threads",
        ])
        .env_remove("POSTBOX_SERVER")
        .env_remove("POSTBOX_TOKEN")
        .output()
        .await
        .unwrap();
    let stderr_sym = String::from_utf8_lossy(&out_sym.stderr);
    assert!(
        !out_sym.status.success(),
        "symlinked credentials.json must fail closed with non-zero exit"
    );
    assert!(
        stderr_sym.to_ascii_lowercase().contains("symlink"),
        "expected symlink error on stderr for symlinked credentials.json, got: {stderr_sym}"
    );

    // None of the insecure runs may have issued ANY HTTP request to the server.
    {
        let reqs = received_reqs.lock().unwrap();
        assert!(
            reqs.is_empty(),
            "fail-closed CLI must send zero HTTP requests when credentials.json is rejected: {reqs:?}"
        );
    }

    // 3b. When BOTH --server and --token are explicit, 0644 credentials.json is NOT read.
    let out_explicit = Command::new(bin)
        .args([
            "--data-dir",
            dir_644.path().to_str().unwrap(),
            "--server",
            &server_url,
            "--token",
            "tok-explicit-bypass",
            "threads",
        ])
        .env_remove("POSTBOX_SERVER")
        .env_remove("POSTBOX_TOKEN")
        .output()
        .await
        .unwrap();
    assert!(
        out_explicit.status.success(),
        "explicit --server and --token must bypass credentials.json: {}",
        String::from_utf8_lossy(&out_explicit.stderr)
    );
    let out_pw_explicit = Command::new(bin)
        .args([
            "--data-dir",
            dir_644.path().to_str().unwrap(),
            "--server",
            &server_url,
            "--token",
            "tok-explicit-pw-bypass",
            "password",
            "status",
        ])
        .env_remove("POSTBOX_SERVER")
        .env_remove("POSTBOX_URL")
        .env_remove("POSTBOX_TOKEN")
        .output()
        .await
        .unwrap();
    assert!(
        out_pw_explicit.status.success(),
        "explicit --server and --token must bypass credentials.json in password status: {}",
        String::from_utf8_lossy(&out_pw_explicit.stderr)
    );
    assert!(
        !String::from_utf8_lossy(&out_pw_explicit.stderr).contains("chmod 600"),
        "password status with explicit creds must not read or complain about credentials.json"
    );

    // 4. Valid 0600 regular credentials.json MUST load and send the bearer token.
    let dir_600 = tempfile::tempdir().unwrap();
    let creds_600 = dir_600.path().join("credentials.json");
    std::fs::write(&creds_600, &payload).unwrap();
    std::fs::set_permissions(&creds_600, std::fs::Permissions::from_mode(0o600)).unwrap();

    let out_600 = Command::new(bin)
        .args([
            "--data-dir",
            dir_600.path().to_str().unwrap(),
            "--server",
            &server_url,
            "threads",
        ])
        .env_remove("POSTBOX_SERVER")
        .env_remove("POSTBOX_TOKEN")
        .output()
        .await
        .unwrap();
    assert!(
        out_600.status.success(),
        "valid 0600 credentials.json must succeed: {}",
        String::from_utf8_lossy(&out_600.stderr)
    );
    srv.abort();
    let reqs = received_reqs.lock().unwrap();
    assert!(
        reqs.iter().any(|r| r.contains("pbx_pb5_secret_never_load")),
        "valid 0600 credentials.json must attach saved bearer token: {reqs:?}"
    );
}
