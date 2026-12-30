//! One daemon, WAL, and real `watch --once` processes. Build `postbox` first.
use std::collections::HashSet;
use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use futures::future::join_all;
use postbox_core::{Command, Config, Principal};
use postbox_server::federation::http_request;
use postbox_store::Store;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command as Process};
use tokio::time::timeout;

const PEERS: usize = 32;
const BATCHES: usize = 4;
// Only a lost message or a daemon that hangs gets here: a slow machine needs some seconds for each step.
const LIMIT: Duration = Duration::from_secs(90);

struct Hub {
    bin: PathBuf,
    dir: tempfile::TempDir,
    addr: SocketAddr,
}

impl Hub {
    fn new() -> Self {
        let bin = std::env::var_os("POSTBOX_BIN").map_or_else(
            || {
                std::env::current_exe()
                    .unwrap()
                    .ancestors()
                    .map(|dir| dir.join("postbox"))
                    .find(|bin| bin.is_file())
                    .expect("build the postbox binary first")
            },
            PathBuf::from,
        );
        let addr = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .local_addr()
            .unwrap();
        Self {
            bin,
            addr,
            dir: tempfile::tempdir().unwrap(),
        }
    }

    fn process(&self) -> Process {
        let mut cmd = Process::new(&self.bin);
        cmd.env_clear()
            .env("HOME", self.dir.path())
            .env("TOKIO_WORKER_THREADS", "1")
            .arg("--data-dir")
            .arg(self.dir.path())
            .kill_on_drop(true);
        cmd
    }

    async fn start(&self) -> Child {
        let mut child = self
            .process()
            .env("TOKIO_WORKER_THREADS", "4")
            .args(["serve", "--local", "--addr", &self.addr.to_string()])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("build the postbox binary first");
        // The daemon prints its startup banner only after binding its TCP listener.
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        timeout(LIMIT, async {
            while let Some(line) = lines.next_line().await.unwrap() {
                if line.contains("postbox listening") {
                    return;
                }
            }
            panic!("daemon stopped before bind");
        })
        .await
        .unwrap();
        child
    }

    async fn stop(mut child: Child) {
        child.start_kill().unwrap();
        let output = child.wait_with_output().await.unwrap();
        let log = String::from_utf8_lossy(&output.stderr).to_lowercase();
        assert!(!log.contains("database is locked") && !log.contains("sqlite_busy"));
    }
}

struct Peer {
    name: String,
    server: String,
    token: String,
    cursor: u64,
}

impl Peer {
    async fn request(&self, path: &str, data: Option<Value>) -> (u16, Value) {
        let method = if data.is_some() { "POST" } else { "GET" };
        let result = http_request(
            method,
            &format!("{}{path}", self.server),
            Some(&self.token),
            data,
            LIMIT,
        )
        .await
        .unwrap();
        assert!(result.status < 500, "{method} {path}: {}", result.status);
        (
            result.status,
            serde_json::from_str(&result.body).unwrap_or(Value::Null),
        )
    }

    async fn watch(&self, hub: &Hub) -> Value {
        let output = timeout(
            LIMIT,
            hub.process()
                .env("POSTBOX_TOKEN", &self.token)
                .args([
                    "--server",
                    &self.server,
                    "watch",
                    "--peer",
                    &self.name,
                    "--since",
                    &self.cursor.to_string(),
                    "--once",
                    "--timeout",
                    "60s",
                ])
                .output(),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(
            output.status.success(),
            "watch failed: {:?}",
            output.status.code()
        );
        serde_json::from_slice(&output.stdout).unwrap()
    }
}

fn seed(db: &Path, addr: SocketAddr) -> (Vec<Peer>, String) {
    let mut store = Store::open(db, Config::default()).unwrap();
    let id = store
        .create_thread("stale", "Expired lease", Store::target_any(), [], 100)
        .unwrap()
        .id;
    let agent = "old".to_owned();
    store
        .apply_command(
            &id,
            &Command::AgentClaim {
                agent: agent.clone(),
            },
            &Principal::Agent { id: agent },
            100,
        )
        .unwrap();
    let peers = (0..PEERS)
        .map(|n| {
            let name = format!("worker-{n}@local");
            let token = store
                .issue_token(&Principal::Agent { id: name.clone() }, "test", 100)
                .unwrap();
            Peer {
                name,
                token,
                server: format!("http://{addr}"),
                cursor: 0,
            }
        })
        .collect();
    (peers, id)
}

// SQLite WAL file format, section 4.1: a nonzero database size in the
// frame header marks a commit. Count real commits, not elapsed time.
fn wal_commits(path: &Path) -> usize {
    let bytes = std::fs::read(path.with_extension("db-wal")).unwrap();
    let page_size = u32::from_be_bytes(bytes[8..12].try_into().unwrap()) as usize;
    bytes[32..]
        .chunks_exact(24 + page_size)
        .filter(|frame| frame[4..8] != [0; 4])
        .count()
}

#[tokio::test]
async fn warm_peer_send_commits_the_journal_and_activity_once() {
    use postbox_core::rpc::{RpcRequest, RpcResponse};
    use postbox_server::AppState;
    use postbox_store::ActivityFilter;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("send.db");
    let state = AppState::new(Store::open(&path, Config::default()).unwrap());
    for name in ["writer", "reader"] {
        state.resolve_peer_handle(name, "agent", 1);
    }
    let before = wal_commits(&path);
    let response = state
        .handle_rpc(RpcRequest::Send {
            from: "writer".into(),
            to: "reader".into(),
            text: "ready".into(),
            thread_id: None,
        })
        .await;
    assert!(matches!(response, RpcResponse::Ok { .. }));
    let store = state.store.lock().unwrap();
    assert_eq!(store.get_event_seq().unwrap(), 1);
    assert_eq!(store.replay_window(1, 2048).unwrap().len(), 1);
    assert_eq!(
        store
            .query_activity(ActivityFilter::default())
            .unwrap()
            .items
            .len(),
        1
    );
    assert!(store.get_last_activity_map().unwrap()["writer"] > 1);
    assert_eq!(wal_commits(&path) - before, 1);
}

#[tokio::test]
async fn reply_updates_pending_activity_and_replay_in_one_commit() {
    use postbox_core::rpc::{RpcRequest, RpcResponse};
    use postbox_server::AppState;
    use postbox_store::{ActivityFilter, ActivityStatus};

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ask.db");
    let state = AppState::new(Store::open(&path, Config::default()).unwrap());
    let mut ask = Box::pin(state.handle_rpc(RpcRequest::Ask {
        from: "writer".into(),
        to: "reader".into(),
        text: "ready?".into(),
        timeout_ms: 10_000,
    }));
    assert!(futures::poll!(&mut ask).is_pending());
    let RpcResponse::Ok {
        messages: Some(inbox),
        ..
    } = state
        .handle_rpc(RpcRequest::PollInbox {
            peer: "reader".into(),
        })
        .await
    else {
        panic!("expected a pending ask")
    };
    let before = wal_commits(&path);
    let response = state
        .handle_rpc(RpcRequest::Reply {
            ask_id: inbox[0].ask_id.clone().unwrap(),
            from: "reader".into(),
            text: "yes".into(),
        })
        .await;
    assert!(matches!(response, RpcResponse::Ok { .. }));
    assert!(matches!(ask.await, RpcResponse::Ok { reply: Some(s), .. } if s == "yes"));
    let store = state.store.lock().unwrap();
    assert_eq!(store.get_event_seq().unwrap(), 2);
    let feed = store.query_activity(ActivityFilter::default()).unwrap();
    assert_eq!(feed.items.len(), 2);
    assert!(
        feed.items
            .iter()
            .all(|row| row.status == ActivityStatus::Replied)
    );
    assert_eq!(feed.conversations[0].pending_asks, 0);
    assert!(store.get_last_activity_map().unwrap()["reader"] > 1);
    assert_eq!(wal_commits(&path) - before, 1);
}

#[tokio::test]
async fn unavailable_activity_feed_preserves_durable_replay() {
    use postbox_core::rpc::{RpcRequest, RpcResponse};
    use postbox_server::AppState;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("fail.db");
    let state = AppState::new(Store::open(&path, Config::default()).unwrap());
    postbox_store::rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER unavailable_feed BEFORE INSERT ON peer_traffic
         BEGIN SELECT RAISE(ABORT, 'activity unavailable'); END;",
        )
        .unwrap();
    assert!(matches!(
        state
            .handle_rpc(RpcRequest::Send {
                from: "writer".into(),
                to: "reader".into(),
                text: "ready".into(),
                thread_id: None,
            })
            .await,
        RpcResponse::Ok { .. }
    ));
    drop(state);
    let store = Store::open(&path, Config::default()).unwrap();
    assert_eq!(store.get_event_seq().unwrap(), 1);
    let events = store.replay_window(2, 2048).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(
        serde_json::from_str::<Value>(&events[0]).unwrap()["text"],
        "ready"
    );
}

#[tokio::test]
async fn concurrent_sends_and_exclusive_cursors_survive_daemon_restart() {
    let hub = Hub::new();
    let (mut peers, id) = seed(&hub.dir.path().join("postbox.db"), hub.addr);
    let mut server = hub.start().await;
    join_all(peers.iter().map(|p| async move {
        let (status, _) = p
            .request("/api/peers/register", Some(json!({"peer":p.name})))
            .await;
        assert_eq!(status, 200);
    }))
    .await;
    let claim = format!("/api/threads/{id}/command");
    let claims = join_all(
        peers
            .iter()
            .map(|p| p.request(&claim, Some(json!({"action":"claim"})))),
    )
    .await;
    assert_eq!(
        claims.iter().filter(|(code, _)| *code == 409).count(),
        PEERS - 1
    );
    let start = claims.iter().find(|(code, _)| *code == 200).unwrap().1["event_seq"]
        .as_u64()
        .unwrap();
    for peer in &mut peers {
        peer.cursor = start;
    }

    let began = Instant::now();
    for batch in 0..BATCHES {
        let sends = join_all(peers.iter().enumerate().map(|(index, p)| {
            let to = &peers[(index + 1) % PEERS].name;
            p.request(
                "/api/peers/send",
                Some(json!({"from":p.name, "to":to, "text":format!("{batch}/{index}")})),
            )
        }))
        .await;
        assert!(sends.iter().all(|(code, _)| *code == 200));
    }
    let total = PEERS * BATCHES;
    eprintln!(
        "{PEERS} peers, 1 stale lease winner, {total} concurrent sends in {:?}",
        began.elapsed()
    );
    // The independent inbox path supplies the expected set of server-assigned message IDs.
    let drained = join_all(peers.iter().map(|p| async move {
        let (status, data) = p
            .request(&format!("/api/peers/inbox/{}", p.name), None)
            .await;
        assert_eq!(status, 200);
        let queue = data.as_array().unwrap();
        assert_eq!(queue.len(), BATCHES);
        queue
            .iter()
            .map(|m| m["id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    }))
    .await;
    let mut expected: HashSet<_> = drained.into_iter().flatten().collect();
    assert_eq!(expected.len(), total);

    let mut seqs = HashSet::new();
    for batch in 0..BATCHES {
        if batch == BATCHES / 2 {
            Hub::stop(server).await;
            server = hub.start().await;
            let probes = join_all(peers.iter().map(|p| async move {
                let url = format!("/api/wait?peer={}&since={}&timeout_ms=1", p.name, p.cursor);
                p.request(&url, None).await.0
            }))
            .await;
            assert_eq!(
                probes.iter().filter(|code| **code == 200).count(),
                PEERS,
                "unread events must still replay after restart"
            );
        }
        let events = join_all(peers.iter().map(|p| p.watch(&hub))).await;
        for (index, (peer, event)) in peers.iter_mut().zip(events).enumerate() {
            let seq = event["seq"].as_u64().unwrap();
            assert!(seq > peer.cursor && seqs.insert(seq));
            assert_eq!(event["kind"], "peer_message");
            assert_eq!(event["to"], peer.name);
            assert_eq!(
                event["text"],
                format!("{batch}/{}", (index + PEERS - 1) % PEERS)
            );
            assert!(expected.remove(event["message_id"].as_str().unwrap()));
            peer.cursor = seq;
        }
    }
    assert!(expected.is_empty());
    let head = start + total as u64;
    assert_eq!(seqs, (start + 1..=head).collect());
    join_all(peers.iter().map(|p| async move {
        let url = format!("/api/wait?peer={}&since={}&timeout_ms=1", p.name, p.cursor);
        let (status, body) = p.request(&url, None).await;
        assert_eq!(status, 408);
        assert_eq!(body["last_seq"], head);
    }))
    .await;
    Hub::stop(server).await;
    eprintln!("{total} distinct one-shot watches, {PEERS} cursor timeouts, no busy errors");
}
