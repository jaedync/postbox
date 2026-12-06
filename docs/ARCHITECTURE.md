# Postbox Architecture

Postbox is a single Rust binary for human and AI agent coordination.
The system combines a formally verified state machine, a SQLite WAL store, a fast local Unix socket, and an HTTP plus SSE hub.

## Explicit Closed-Enum Lifecycles

Every stateful lifecycle in Postbox uses a closed Rust enum with one transition function.
The code avoids loose booleans and untyped string flags.

| Lifecycle | Enum | Transition Function | Location |
|---|---|---|---|
| Thread state | `ThreadState` | `postbox_core::apply` | `crates/postbox-core/src/machine.rs` |
| Device login | `DeviceAuthState` | `transition_device_auth` | `crates/postbox-server/src/federation.rs` |
| Token lifecycle | `TokenStatus` | `transition_token` | `crates/postbox-server/src/federation.rs` |
| Peer presence | `PeerStatus` | `transition_peer_status` | `crates/postbox-server/src/federation.rs` |

## Formal Verification

The thread engine mirrors `formal/thread-engine/postbox.qnt` one-to-one.
TLC checks four safety invariants across every reachable state within model bounds:

- `claimExclusivity`: at most one agent holds an active `Working` lease on a thread.
- `humanAuthorityOnly`: only a server-verified `Principal::Human` (`via: human`) satisfies an approval gate.
- `antiStormBounded`: handoffs never self-wake, stay within `max_hops`, and bound per-agent wakeups.
- `stateConsistency`: every thread phase carries only the fields valid for that phase.

Conformance tests in `crates/postbox-core/tests/formal_conformance.rs` replay 204 Quint traces directly against the Rust transition function.

## Dual Transport

Postbox serves two transports from one process and one shared state:

1. **Local Unix domain socket (`local.sock`):**
   - Uses line-delimited JSON RPC for local agent-to-agent `ping`, `register`, `list_peers`, `send`, `ask`, and `reply`.
   - Delivers sub-5 ms round-trip latency on the same host with zero network overhead.
2. **HTTP and Server-Sent Events (SSE):**
   - Serves durable thread CRUD, command transitions, FTS5 search, device-code login, scoped tokens, and cross-machine peer relay.
   - Pushes real-time events on `GET /api/events` whenever a thread updates or a federated daemon forwards work.

## Storage Engine

`crates/postbox-store` stores threads, messages, answers, audit entries, and tokens in SQLite with `WAL` mode and `busy_timeout = 5000`.
Every thread transition runs inside a `BEGIN IMMEDIATE` transaction so concurrent claim races stay atomic.
An FTS5 virtual table (`fts_search`) indexes thread titles and message bodies for fast search.

## Trust Boundaries and Scoped Tokens

The server stamps `Principal` from the authenticated bearer token on every request.
Clients cannot forge `via: human` in a request body.

Tokens are hashed with SHA-256 before storage and use four closed scopes:

- `human`: full access, including approval gates, device-code approval, and token lifecycle management.
- `agent`: creates threads, claims leases, posts messages, and relays peer or federation messages; cannot approve human gates or mint tokens.
- `read`: reads threads, search results, peers, and SSE streams; rejected with HTTP `403` on writes.
- `keep`: reads resources and keeps or pins items; rejected with HTTP `403` on all other writes.

Revoked tokens fail immediately with HTTP `401` on all API routes.

## Cross-Machine Federation

Peers register with canonical `name@machine` addresses and heartbeat timestamps.
When a peer calls `POST /api/peers/send` or `POST /api/peers/ask` for a remote peer, the local daemon forwards an authenticated envelope to the remote daemon's `POST /api/federation/forward` endpoint.
Replies follow the correlation ID back to the waiting caller or time out with HTTP `504`.
Durable thread handoffs create a persisted `WaitingAgent` thread on the target daemon and emit a live SSE event.
