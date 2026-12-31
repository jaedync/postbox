//! The HTTP side of session addresses: whose claim counts, and what a request without the address gets. The order of
//! starts and stops has its tests in `pi/test/session_address.test.mjs` and `formal/session-address`.
use std::sync::Arc;

use axum::body::{Body, BodyDataStream};
use axum::http::{Request, StatusCode};
use postbox_core::address::{AddressBook, Graces};
use postbox_core::{Config, Principal};
use futures::StreamExt;
use postbox_store::Store;
use serde_json::{Value, json};
use tower::ServiceExt;

use super::state::MAX_TOTAL_PEERS;
use crate::AppState;

struct Hub {
    state: Arc<AppState>,
}

impl Hub {
    fn new() -> (Self, String, String, String) {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        let mut agent = |id: &str| store.issue_token(&Principal::Agent { id: id.into() }, "test", 1).unwrap();
        let (one, two) = (agent("one"), agent("two"));
        let human = store.issue_token(&Principal::Human { id: "owner".into() }, "test", 1).unwrap();
        (Self { state: AppState::new(store) }, one, two, human)
    }

    async fn send(&self, token: &str, method: &str, path: &str, hold: &str, body: Option<Value>) -> (StatusCode, Value) {
        let mut request = Request::builder().method(method).uri(path).header("authorization", format!("Bearer {token}"));
        if !hold.is_empty() {
            request = request.header("x-postbox-hold", hold);
        }
        let body = body.map_or_else(Body::empty, |body| Body::from(body.to_string()));
        let request = request.header("content-type", "application/json").body(body).unwrap();
        let answer = crate::router(Arc::clone(&self.state)).oneshot(request).await.unwrap();
        let status = answer.status();
        if answer.headers().get("content-type").is_some_and(|kind| kind.to_str().unwrap().contains("event-stream")) {
            return (status, Value::Null); // This ends the stream.
        }
        let bytes = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
        let text = String::from_utf8_lossy(&bytes).into_owned();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::String(text)))
    }

    async fn register(&self, token: &str, body: Value) -> (StatusCode, Value) {
        self.send(token, "POST", "/api/peers/register", "", Some(body)).await
    }

    /// The address that a window gets.
    async fn claim(&self, token: &str, window: &str, name: &str, last: &[&str]) -> String {
        let body = json!({ "peer": name, "session": "file-1", "window": window, "last": last });
        let (status, peer) = self.register(token, body).await;
        assert_eq!(status, StatusCode::OK, "{peer}");
        assert!(peer["hold"]["since"].is_u64() && peer["hold"]["journal"].is_string(), "{peer}");
        peer["address"].as_str().unwrap().to_owned()
    }

    async fn stop(&self, token: &str, window: &str, address: &str) -> StatusCode {
        let hold = format!("{window} {address}");
        self.send(token, "POST", "/api/peers/disconnect", &hold, Some(json!({ "peer": address }))).await.0
    }
}

#[tokio::test]
async fn another_principal_gets_no_address_by_the_name_of_the_session() {
    let (hub, one, two, _) = Hub::new();
    let address = hub.claim(&one, "w1", "pi-a@m", &[]).await;
    assert_eq!(address, "pi-a@m");
    assert_eq!(hub.stop(&one, "w1", &address).await, StatusCode::OK);

    // The same session key, the same window, the address by name: each one gives another address.
    for window in ["w1", "w2"] {
        let other = hub.claim(&two, window, "pi-a@m", &["pi-a@m"]).await;
        assert_ne!(other, address);
        assert_eq!(hub.stop(&two, window, &other).await, StatusCode::OK);
    }
    for body in [
        json!({ "peer": "pi-a@m" }),
        json!({ "peer": "pi-a@m", "session": "file-1", "last": ["pi-a@m"] }),
    ] {
        assert_eq!(hub.register(&two, body).await.0, StatusCode::FORBIDDEN);
    }
    let hold = "w1 pi-a@m";
    assert_eq!(hub.send(&two, "GET", "/api/events", hold, None).await.0, StatusCode::CONFLICT);

    // The refused requests changed nothing.
    assert_eq!(hub.claim(&one, "w3", "pi-b@m", &[]).await, address);
}

#[tokio::test]
async fn a_window_that_lost_its_address_gets_409_and_no_events() {
    let (hub, one, ..) = Hub::new();
    let address = hub.claim(&one, "w1", "pi-a@m", &[]).await;
    assert_eq!(hub.stop(&one, "w1", &address).await, StatusCode::OK);
    assert_eq!(hub.claim(&one, "w2", "pi-b@m", &[]).await, address);
    let peer = json!({ "peer": address });
    for (method, path, body) in [
        ("GET", "/api/events".to_owned(), None),
        ("GET", format!("/api/events/replay?peer={address}&since=0"), None),
        ("GET", format!("/api/peers/inbox/{address}"), None),
        ("POST", "/api/peers/heartbeat".to_owned(), Some(peer.clone())),
        ("POST", "/api/peers/disconnect".to_owned(), Some(peer.clone())),
    ] {
        let (status, answer) = hub.send(&one, method, &path, &format!("w1 {address}"), body.clone()).await;
        assert_eq!(status, StatusCode::CONFLICT, "{path}: {answer}");
        assert!(answer.to_string().contains("address_not_held"), "{path}: {answer}");
        if !path.ends_with("disconnect") {
            let (status, answer) = hub.send(&one, method, &path, &format!("w2 {address}"), body).await;
            assert_eq!(status, StatusCode::OK, "{path}: {answer}");
        }
    }
    let (status, _) = hub.send(&one, "GET", "/api/events", "no-address", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn an_old_client_gets_a_free_address_but_not_one_in_use() {
    let (hub, one, _, human) = Hub::new();
    let address = hub.claim(&one, "w1", "pi-a@m", &[]).await;
    let old = json!({ "peer": address });
    for path in ["register", "heartbeat", "disconnect"] {
        let (status, answer) = hub.send(&one, "POST", &format!("/api/peers/{path}"), "", Some(old.clone())).await;
        assert_eq!(status, StatusCode::CONFLICT, "{path}: {answer}");
        assert!(answer.to_string().contains("address_in_use"), "{path}: {answer}");
    }
    hub.stop(&one, "w1", &address).await;
    let (status, peer) = hub.register(&one, old.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert!(peer.get("hold").is_none(), "an old client gets the answer that it knows");
    let other = hub.claim(&one, "w2", "pi-b@m", &[&address]).await;
    assert_eq!(other, "pi-b@m", "the old client is online");
    // A person can take an address from its owner, and then the session does not have it any more.
    hub.stop(&one, "w2", &other).await;
    assert_eq!(hub.register(&human, json!({ "peer": other })).await.0, StatusCode::OK);
    assert_eq!(hub.claim(&one, "w3", "pi-c@m", &[&other]).await, "pi-c@m");
}

#[tokio::test]
async fn a_name_that_the_user_chose_has_no_window() {
    let (hub, one, ..) = Hub::new();
    let register = |session: &str, last: Value| {
        hub.register(&one, json!({ "peer": "lead@m", "session": session, "last": last }))
    };
    let (status, first) = register("s1", json!([])).await;
    assert_eq!((status, &first["address"]), (StatusCode::OK, &json!("lead@m")));
    assert_eq!(hub.register(&one, json!({ "peer": "other@m" })).await.0, StatusCode::OK);
    let send = json!({ "from": "other@m", "to": "lead@m", "text": "hello" });
    assert_eq!(hub.send(&one, "POST", "/api/peers/send", "", Some(send)).await.0, StatusCode::OK);
    let (_, again) = register("s1", json!(["lead@m"])).await;
    assert_eq!(again["hold"]["since"], first["hold"]["since"], "the same session gets what it missed");
    let (_, next) = register("s2", json!([])).await;
    assert!(next["hold"]["since"].as_u64() > first["hold"]["since"].as_u64(), "another session does not");
}

#[tokio::test]
async fn the_hub_refuses_a_session_or_a_window_that_is_no_name() {
    let (hub, one, ..) = Hub::new();
    for (session, window) in [("", "w"), ("s", "a b"), ("s", ""), (&*"x".repeat(129), "w")] {
        let body = json!({ "peer": "pi-a@m", "session": session, "window": window });
        assert_eq!(hub.register(&one, body).await.0, StatusCode::BAD_REQUEST);
    }
}

#[tokio::test]
async fn a_start_gets_the_idle_addresses_of_its_session_and_their_windows_let_them_go() {
    let (hub, one, two, _) = Hub::new();
    let first = hub.claim(&one, "w1", "pi-1@desk", &[]).await;
    hub.state.federation.addresses.lock().unwrap().open(&first, "one", "w1").unwrap();
    let register = async |token: &str, window: &str, last: &[&str]| {
        let body = json!({ "peer": "pi-new@desk", "session": "file-1", "window": window, "last": last });
        let (status, peer) = hub.register(token, body).await;
        assert_eq!(status, StatusCode::OK, "{peer}");
        (peer["address"].as_str().unwrap().to_owned(), peer["hold"]["idle"].clone())
    };
    let (second, idle) = register(&one, "w2", &[&first]).await;
    assert_eq!(idle, json!([]), "the first window is connected");
    assert_eq!(hub.stop(&one, "w1", &first).await, StatusCode::OK);
    assert_eq!(register(&one, "w2", &[&first]).await, (second.clone(), json!([first])));
    assert_eq!(register(&two, "w3", &[&first]).await.1, json!([]), "another login gets nothing");
}

/// Older clients chose short random names, so two sessions of one login can have the same one in their files.
#[tokio::test]
async fn an_address_of_an_older_client_goes_only_to_the_session_that_had_it_last() {
    let (hub, one, ..) = Hub::new();
    // The hub does not wait for clients from before its start.
    *hub.state.federation.addresses.lock().unwrap() = AddressBook::new(Graces::default());
    for address in ["pi-1@desk", "pi-2@desk"] {
        assert_eq!(hub.register(&one, json!({ "peer": address })).await.0, StatusCode::OK);
        assert_eq!(hub.send(&one, "POST", "/api/peers/disconnect", "", Some(json!({ "peer": address }))).await.0, StatusCode::OK);
    }
    let register = async |session: &str, window: &str, last: &[&str]| {
        let body = json!({ "peer": format!("pi-{window}@desk"), "session": session, "window": window, "last": last });
        let (status, peer) = hub.register(&one, body).await;
        assert_eq!(status, StatusCode::OK, "{peer}");
        (peer["address"].as_str().unwrap().to_owned(), peer["hold"]["idle"].clone())
    };
    // The questions of a session at its older address are in its own file, so its window goes on with them.
    let (y, x) = ("pi-2@desk".to_owned(), "pi-1@desk".to_owned());
    assert_eq!(register("a", "w1", &[&y, &x]).await, (y.clone(), json!([x])));
    hub.state.federation.addresses.lock().unwrap().open(&y, "one", "w1").unwrap();
    assert_eq!(register("a", "w2", &[&y, &x]).await.0, "pi-w2@desk");
    assert_eq!(register("b", "w3", &[&x]).await.0, x);
}

#[tokio::test]
async fn a_message_that_an_older_hub_stored_under_the_short_name_still_arrives() {
    let (hub, one, _, human) = Hub::new();
    hub.message(&human, "one", "to the short name").await;
    hub.message(&human, "one@desk", "to the full name").await;
    assert_eq!(hub.register(&one, json!({ "peer": "one@desk" })).await.0, StatusCode::OK);
    let (_, missed) = hub.send(&one, "GET", "/api/events/replay?since=0&peer=one@desk", "", None).await;
    for text in ["to the short name", "to the full name"] {
        assert!(missed.to_string().contains(text), "{missed}");
    }
}

/// The peer list is empty after a hub restart, and it forgets a session that is away for a while.
#[tokio::test]
async fn a_short_name_means_the_one_stored_address_also_when_the_peer_list_is_empty() {
    let (hub, one, two, human) = Hub::new();
    let restart = || hub.state.federation.inner.lock().unwrap().peers.clear();
    let register = async |token: &str, peer: &str| {
        let (status, body) = hub.register(token, json!({ "peer": peer })).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    };
    register(&one, "mira@desk").await;
    register(&one, "two@desk").await;
    restart();
    let send = async |to: &str| hub.send(&human, "POST", "/api/peers/send", "", Some(json!({ "from": "owner", "to": to, "text": "hello" }))).await;
    let (status, sent) = send("mira").await;
    assert_eq!((status, &sent["to"]), (StatusCode::OK, &json!("mira@desk")), "{sent}");
    let ask = json!({ "from": "owner", "to": "mira", "text": "hello?", "wait": false, "correlation_id": "ask-1" });
    let (status, asked) = hub.send(&human, "POST", "/api/peers/ask", "", Some(ask.clone())).await;
    assert_eq!((status, &asked["to"]), (StatusCode::ACCEPTED, &json!("mira@desk")), "{asked}");
    let (_, inbox) = hub.send(&one, "GET", "/api/peers/inbox/mira@desk", "", None).await;
    assert_eq!(inbox.as_array().map(Vec::len), Some(2), "{inbox}");
    assert_eq!(send("two").await.1["to"], "two", "a login keeps its own name");

    let thread = async |name: &str| hub.send(&human, "POST", "/api/threads", "", Some(json!({ "slug": "t", "title": "T", "target": { "agent": name } }))).await;
    let (status, made) = thread("mira").await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    assert!(made.to_string().contains("one::mira@desk"), "{made}");
    let path = format!("/api/threads/{}/messages", made["id"].as_str().unwrap());
    let wake = async || hub.send(&two, "POST", &path, "", Some(json!({ "kind": "message", "body": "look", "wake": ["mira"] }))).await;
    let (_, post) = wake().await;
    assert_eq!(post["not_woken"], json!([{ "name": "mira", "reason": "away" }]), "{post}");

    register(&two, "mira@lab").await;
    restart();
    let (status, sent) = send("mira").await;
    assert_eq!(status, StatusCode::CONFLICT, "{sent}");
    assert!(sent.to_string().contains("mira@desk, mira@lab"), "{sent}");
    let (status, _) = hub.send(&human, "POST", "/api/peers/ask", "", Some(json!({ "from": "owner", "to": "mira", "text": "?", "wait": false }))).await;
    assert_eq!((status, thread("mira").await.0), (StatusCode::CONFLICT, StatusCode::CONFLICT));
    assert_eq!(wake().await.1["not_woken"][0]["reason"], "ambiguous");
}

/// Read a stream until it says `text`, or to its end.
async fn read_until(stream: &mut BodyDataStream, text: &str) -> String {
    let mut said = String::new();
    while !said.contains(text) {
        let next = tokio::time::timeout(std::time::Duration::from_secs(20), stream.next()).await;
        let Some(bytes) = next.expect("the stream says it or ends") else { break };
        said += &String::from_utf8_lossy(&bytes.unwrap());
    }
    said
}

impl Hub {
    async fn listen(&self, token: &str, hold: &str) -> BodyDataStream {
        let mut request = Request::builder().uri("/api/events?replies_only=true").header("authorization", format!("Bearer {token}"));
        if !hold.is_empty() {
            request = request.header("x-postbox-hold", hold);
        }
        let request = request.body(Body::empty()).unwrap();
        let answer = crate::router(Arc::clone(&self.state)).oneshot(request).await.unwrap();
        assert_eq!(answer.status(), StatusCode::OK);
        let mut stream = answer.into_body().into_data_stream();
        read_until(&mut stream, "connected").await;
        stream
    }

    async fn message(&self, human: &str, to: &str, text: &str) {
        let body = json!({ "from": "owner", "to": to, "text": text });
        let (status, sent) = self.send(human, "POST", "/api/peers/send", "", Some(body)).await;
        assert_eq!(status, StatusCode::OK, "{sent}");
    }
}

#[tokio::test]
async fn a_request_reads_only_the_address_that_it_has() {
    let (hub, one, _, human) = Hub::new();
    let address = hub.claim(&one, "w1", "pi-a@m", &[]).await;
    let _connected = hub.listen(&one, &format!("w1 {address}")).await;
    let other = hub.claim(&one, "w2", "pi-b@m", &[]).await;
    hub.message(&human, &address, "secret").await;
    let body = |peer: &str| Some(json!({ "peer": peer }));
    let requests = [
        ("GET", "/api/events/replay?peer=pi-a@m", None),
        ("GET", "/api/wait?since=0&timeout_ms=1&peer=pi-a@m", None),
        ("GET", "/api/peers/inbox/pi-a@m", None),
        ("POST", "/api/peers/inbox/pi-a@m", None),
        ("POST", "/api/peers/heartbeat", body("pi-a@m")),
        ("POST", "/api/rpc", Some(json!({ "op": "poll_inbox", "peer": "pi-a@m" }))),
        ("POST", "/api/rpc", Some(json!({ "op": "register", "id": "x", "name": "pi-a", "machine": "m", "cwd": "/" }))),
        ("POST", "/api/peers/disconnect", body("pi-a@m")),
        // A name without a machine means this address too.
        ("POST", "/api/peers/heartbeat", Some(json!({ "name": "pi-a" }))),
        ("POST", "/api/peers/disconnect", Some(json!({ "name": "pi-a" }))),
    ];
    for hold in [String::new(), format!("w2 {address}"), format!("w2 {other}")] {
        for (method, path, body) in &requests {
            let (status, answer) = hub.send(&one, method, path, &hold, body.clone()).await;
            assert_eq!(status, StatusCode::CONFLICT, "{method} {path} with `{hold}`: {answer}");
        }
    }
    let hold = format!("w1 {address}");
    for (method, path, body) in &requests[..7] {
        let (status, answer) = hub.send(&one, method, path, &hold, body.clone()).await;
        assert_eq!(status, StatusCode::OK, "{method} {path}: {answer}");
    }
    assert_eq!(hub.send(&human, "GET", "/api/wait?since=0&timeout_ms=1&peer=pi-a@m", "", None).await.0, StatusCode::OK, "the owner reads all");
    assert_eq!(hub.stop(&one, "w1", &address).await, StatusCode::OK);
    assert_eq!(hub.send(&one, "GET", "/api/wait?since=0&timeout_ms=1&peer=pi-a@m", "", None).await.0, StatusCode::OK, "no window has it");
}

#[tokio::test]
async fn a_message_goes_only_to_the_stream_of_the_window_that_has_the_address_now() {
    let (hub, one, _, human) = Hub::new();
    let address = hub.claim(&one, "w1", "pi-a@m", &[]).await;
    assert_eq!(hub.register(&one, json!({ "peer": "old@m" })).await.0, StatusCode::OK);
    let mut window = hub.listen(&one, &format!("w1 {address}")).await;
    let mut old_client = hub.listen(&one, "").await;
    hub.message(&human, &address, "for-the-window").await;
    hub.message(&human, "old@m", "for-the-old-client").await;
    assert!(read_until(&mut window, "for-the-window").await.contains("for-the-window"));
    let said = read_until(&mut old_client, "for-the-old-client").await;
    assert!(!said.contains("for-the-window"), "{said}");

    // A person takes the address from the window, and another window gets it.
    let (status, answer) = hub.send(&human, "POST", "/api/peers/release", "", Some(json!({ "peer": address }))).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let again = hub.register(&one, json!({ "peer": address, "session": "file-2", "window": "w2" })).await.1;
    assert_eq!(again["address"], json!(address));
    let mut next = hub.listen(&one, &format!("w2 {address}")).await;
    hub.message(&human, &address, "after-the-release").await;
    assert!(read_until(&mut next, "after-the-release").await.contains("after-the-release"));
    let said = read_until(&mut window, "after-the-release").await;
    assert!(!said.contains("after-the-release"), "the old stream ends: {said}");
}

#[tokio::test]
async fn after_a_hub_start_the_address_of_a_window_that_stopped_is_free_at_once() {
    let (hub, one, ..) = Hub::new();
    let address = hub.claim(&one, "w1", "pi-a@m", &[]).await;
    let restart = || {
        let saved = super::addresses::load(&hub.state.store.lock().unwrap()).unwrap();
        *hub.state.federation.addresses.lock().unwrap() = saved;
    };
    let claim = json!({ "peer": "pi-b@m", "session": "file-1", "window": "w2" });
    restart();
    assert_eq!(hub.register(&one, claim.clone()).await.0, StatusCode::SERVICE_UNAVAILABLE, "w1 can come back");
    hub.stop(&one, "w1", &address).await;
    restart();
    let (status, peer) = hub.register(&one, claim).await;
    assert_eq!((status, &peer["address"]), (StatusCode::OK, &json!(address)));
}

#[tokio::test]
async fn a_name_without_a_machine_in_a_session_file_does_not_stop_a_start() {
    let (hub, one, ..) = Hub::new();
    let address = hub.claim(&one, "w1", "pi-a@m", &[]).await;
    hub.stop(&one, "w1", &address).await;
    let last = json!({ "peer": "pi-b@m", "session": "file-1", "window": "w2", "last": ["lead", address], "current": "lead" });
    let (status, peer) = hub.register(&one, last).await;
    assert_eq!((status, &peer["address"]), (StatusCode::OK, &json!(address)), "{peer}");
}

#[tokio::test]
async fn a_registration_that_fails_saves_no_address() {
    let (hub, one, ..) = Hub::new();
    // The longest name is in use, and another one like it is not longer.
    let long = format!("{}@m", "a".repeat(64));
    assert_eq!(hub.claim(&one, "w1", &long, &[]).await, long);
    let claim = json!({ "peer": long, "session": "file-2", "window": "w2" });
    let (status, peer) = hub.register(&one, claim).await;
    assert_eq!(status, StatusCode::OK, "{peer}");
    assert_ne!(peer["address"], json!(long));

    // The registry is full.
    {
        let mut inner = hub.state.federation.inner.lock().unwrap();
        let peer = inner.peers[&long].clone();
        for n in inner.peers.len()..MAX_TOTAL_PEERS {
            inner.peers.insert(format!("p{n}@m"), peer.clone());
        }
    }
    for claim in [json!({ "peer": "new@m", "session": "s", "window": "w3" }), json!({ "peer": "new@m", "session": "s" })] {
        assert_eq!(hub.register(&one, claim).await.0, StatusCode::TOO_MANY_REQUESTS);
    }
    let saved = hub.state.store.lock().unwrap().session_addresses().unwrap();
    assert_eq!(saved.len(), 2, "{saved:?}");
    assert!(hub.state.federation.addresses.lock().unwrap().get("new@m").is_none());
}

#[tokio::test]
async fn a_second_start_waits_until_the_first_window_is_connected() {
    let (hub, one, ..) = Hub::new();
    let first = hub.claim(&one, "w1", "pi-a@m", &[]).await;
    let connect = async {
        // Another claim waits now.
        while hub.state.federation.peer_ownership_gate.try_lock().is_err() {
            tokio::task::yield_now().await;
        }
        tokio::task::yield_now().await;
        hub.listen(&one, &format!("w1 {first}")).await
    };
    let last = [first.as_str()];
    let (second, _stream) = tokio::join!(hub.claim(&one, "w2", "pi-b@m", &last), connect);
    assert_eq!(second, "pi-b@m");
}
