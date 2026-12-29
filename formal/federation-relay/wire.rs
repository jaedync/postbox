//! The two addresses lead to one peer. Only the transport response is scripted.
use std::collections::HashSet;
use std::net::Ipv4Addr;

use axum::{
    Json, Router,
    http::{HeaderMap, StatusCode},
    routing::post,
};
use serde_json::Value;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

use super::{FORWARD, Response};

pub struct Post {
    pub address: &'static str,
    pub frame: Value,
    pub stamp: String,
    pub nonce: String,
    pub release: oneshot::Sender<StatusCode>,
}

// Keep the blocked HTTP request and its capture together until response or cancellation.
#[derive(Default)]
pub enum Transfer {
    #[default]
    Idle,
    Sending(JoinHandle<Response>, Post, Receipt),
    WaitingRx(JoinHandle<Response>),
}

pub enum Receipt {
    Unread,
    Accepted,
    Duplicate,
}

impl Transfer {
    pub fn observation(&self) -> (&'static str, &'static str) {
        match self {
            Self::Idle => ("Idle", "Down"),
            Self::WaitingRx(_) => ("WaitingRx", "Down"),
            Self::Sending(_, p, receipt) => {
                let phase = match receipt {
                    Receipt::Unread => "Posting",
                    Receipt::Accepted => "Accepted",
                    Receipt::Duplicate => "Duplicate",
                };
                (phase, p.address)
            }
        }
    }

    pub fn release(&mut self, code: u64) {
        let Self::Sending(task, post, _) = std::mem::take(self) else {
            panic!("no HTTP response pending")
        };
        post.release
            .send(StatusCode::from_u16(code.try_into().unwrap()).unwrap())
            .unwrap();
        *self = Self::WaitingRx(task);
    }

    pub fn collect(&mut self) -> JoinHandle<Response> {
        let Self::WaitingRx(task) = std::mem::take(self) else {
            panic!("no receiver")
        };
        task
    }

    pub async fn abort(&mut self) {
        // Keep the response blocked until Tokio drops the handler and its route guard.
        let current = std::mem::take(self);
        let task = match current {
            Self::Sending(task, _, _) | Self::WaitingRx(task) => task,
            Self::Idle => panic!("no active request"),
        };
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
    }
}

pub struct Network {
    first: String,
    second: String,
    rx: mpsc::UnboundedReceiver<Post>,
    listeners: [JoinHandle<()>; 2],
    nonces: HashSet<String>,
}

async fn listen(name: &'static str, tx: mpsc::UnboundedSender<Post>) -> (String, JoinHandle<()>) {
    let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let endpoint = format!("http://{}", socket.local_addr().unwrap());
    let stop = tx.clone();
    let app = Router::new().route(
        FORWARD,
        post(
            move |headers: HeaderMap, Json(frame): Json<Value>| async move {
                let (release, wait) = oneshot::channel();
                let stamp = headers["x-postbox-timestamp"].to_str().unwrap().to_owned();
                let nonce = headers["x-postbox-nonce"].to_str().unwrap().to_owned();
                tx.send(Post {
                    address: name,
                    frame,
                    stamp,
                    nonce,
                    release,
                })
                .unwrap();
                // A cancelled client also drops the response channel.
                wait.await.unwrap_or(StatusCode::SERVICE_UNAVAILABLE)
            },
        ),
    );
    let handle = tokio::spawn(async move {
        axum::serve(socket, app)
            .with_graceful_shutdown(async move { stop.closed().await })
            .await
            .unwrap();
    });
    (endpoint, handle)
}

impl Network {
    pub async fn new() -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let (first, a) = listen("First", tx.clone()).await;
        let (second, b) = listen("Second", tx).await;
        Self {
            first,
            second,
            rx,
            listeners: [a, b],
            nonces: HashSet::new(),
        }
    }

    pub fn endpoint(&self, name: &str) -> &str {
        match name {
            "First" => &self.first,
            "Second" => &self.second,
            _ => panic!("unknown endpoint: {name}"),
        }
    }

    pub async fn intercept(&mut self, task: &mut JoinHandle<Response>) -> Post {
        let post = tokio::select! {
            p = self.rx.recv() => p.unwrap(),
            res = task => panic!("MISMATCH: expected a POST, got {:?}", res.unwrap()),
        };
        assert!(
            self.nonces.insert(post.nonce.clone()),
            "MISMATCH: repeated nonce"
        );
        post
    }

    pub async fn complete(&mut self, mut task: JoinHandle<Response>) -> Response {
        tokio::select! {
            p = self.rx.recv() => panic!("MISMATCH: unexpected POST {}", p.unwrap().frame),
            res = &mut task => res.unwrap(),
        }
    }

    pub async fn close(mut self) {
        self.rx.close();
        for handle in self.listeners {
            handle.await.unwrap();
        }
        assert!(self.rx.recv().await.is_none(), "MISMATCH: unconsumed POST");
    }
}
