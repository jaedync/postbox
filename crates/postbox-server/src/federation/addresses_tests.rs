//! The HTTP side of session addresses: whose claim counts, and what a request without the address gets. The order of
//! starts and stops has its tests in `pi/test/session_address.test.mjs` and `formal/session-address`.
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use postbox_core::{Config, Principal};
use postbox_store::Store;
use serde_json::{Value, json};
use tower::ServiceExt;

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
