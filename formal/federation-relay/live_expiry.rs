//! Manual wall clock probe. Print both outcomes so this stays useful after a fix.
use super::{FORWARD, Hub, LOCAL, incoming, json};
use std::time::Duration;
use tokio::time::{Instant, sleep_until};

#[tokio::test]
#[ignore = "manual probe: real 7-day route TTL"]
async fn compare_expiry_paths() {
    let repeat = Hub::new();
    let answer = Hub::new();
    let sweep = Hub::new();
    for hub in [&repeat, &answer, &sweep] {
        assert_eq!(hub.post(FORWARD, incoming()).await.0, 200);
    }
    // lib.rs:53-58 uses whole wall-clock seconds. Allow one extra second for clock skew.
    let ttl = Duration::from_secs(postbox_server::federation::REMOTE_REPLY_TTL_SECS);
    sleep_until(Instant::now() + ttl + Duration::from_secs(1)).await;
    let reply = json!({"from":LOCAL,"correlation_id":"q","text":"answer"});
    println!(
        "repeat at expiry: {:?}",
        repeat.post(FORWARD, incoming()).await
    );
    println!(
        "answer at expiry: {:?}",
        answer.post("/api/peers/reply", reply.clone()).await
    );
    sweep
        .state
        .snapshot_peer_presence(postbox_server::now_secs())
        .await;
    println!(
        "repeat after sweep: {:?}",
        sweep.post(FORWARD, incoming()).await
    );
    for (name, hub) in [("repeat", repeat), ("answer", answer), ("sweep", sweep)] {
        let head = hub.state.event_journal.head_seq();
        let life = hub.state.liveness.get_lifecycle("q");
        let inbox = hub
            .post(&format!("/api/peers/inbox/{LOCAL}"), json!({}))
            .await;
        let retry = hub.post("/api/peers/reply", reply.clone()).await;
        println!("{name}: seq={head} life={life:?} inbox={inbox:?} reply={retry:?}");
    }
}

use super::{REMOTE, Router};
#[tokio::test]
#[ignore = "manual HTTP status probe"]
async fn compare_redirects() {
    let mut codes = Vec::new();
    for op in ["send", "ask", "reply"] {
        let h = Hub::new();
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let sink = Router::new().route(
            FORWARD,
            axum::routing::post(|| async { axum::http::StatusCode::FOUND }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, sink).await.unwrap() });
        assert_eq!(
            h.post(
                "/api/peers/register",
                json!({"peer":REMOTE,"endpoint":endpoint})
            )
            .await
            .0,
            200
        );
        if op == "reply" {
            assert_eq!(h.post(FORWARD, incoming()).await.0, 200);
        }
        let result = h
            .post(
                &format!("/api/peers/{op}"),
                json!({"from":LOCAL,"to":REMOTE,"text":"packet","wait":false,"correlation_id":"q"}),
            )
            .await;
        println!(
            "{op} after HTTP 302: {result:?}, {:?}",
            h.state.liveness.get_lifecycle("q")
        );
        codes.push(result.0);
        server.abort();
        assert!(server.await.unwrap_err().is_cancelled());
    }
    println!("send, ask and reply: {codes:?}");
}
