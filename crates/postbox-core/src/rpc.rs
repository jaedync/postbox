//! Local Unix-socket & HTTP JSON-RPC protocol types replacing `pi-intercom`.

use serde::{Deserialize, Serialize};

/// Ephemeral or durable peer presence registered on the Postbox daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerInfo {
    pub id: String,
    pub name: String,
    pub machine: String,
    pub status: String,
    pub cwd: String,
    pub last_seen_at: u64,
}

/// Request sent over the local Unix domain socket (`local.sock`) or `/api/rpc`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum RpcRequest {
    Ping,
    Register {
        id: String,
        name: String,
        machine: String,
        cwd: String,
    },
    ListPeers,
    Send {
        from: String,
        to: String,
        text: String,
        #[serde(default)]
        thread_id: Option<String>,
    },
    PollInbox {
        peer: String,
    },
    Ask {
        from: String,
        to: String,
        text: String,
        timeout_ms: u64,
    },
    Reply {
        ask_id: String,
        from: String,
        text: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerMessage {
    pub id: String,
    pub from: String,
    pub to: String,
    pub text: String,
    pub thread_id: Option<String>,
    pub ask_id: Option<String>,
    pub at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum RpcResponse {
    Ok {
        #[serde(skip_serializing_if = "Option::is_none")]
        event_seq: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        message_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reply: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        peers: Option<Vec<PeerInfo>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        messages: Option<Vec<PeerMessage>>,
        /// For the sender, when no session has the name that the message goes to.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    Err {
        code: String,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cycle: Option<Vec<String>>,
    },
}
