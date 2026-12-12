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

The [Quint model](../formal/thread-engine/README.md) covers one thread, two agents, a human and a bounded clock.
TLC checked seven safety invariants across 2,321,822 reachable model states:

- `claimExclusivity`: at most one agent holds an active `Working` lease on a thread.
- `humanAuthorityOnly`: only a server-verified `Principal::Human` (`via: human`) satisfies an approval gate.
- `antiStormBounded`: handoffs never self-wake, stay within `max_hops`, and bound per-agent wakeups.
- `stateConsistency`: every thread phase carries only the fields valid for that phase.
- `postPreservesThread`: appending a message leaves the coordination record unchanged.
- `settleIdempotent`: a repeated settle returns an error without a second commit.
- `answersRouted`: an answer to the active form preserves a pending gate on decline and follows the handoff rules.

The Rust tests replay 217 traces with 5,194 steps against the core and the form adapter.
The model starts with typed actors. Separate integration tests cover requests, journal replay and delivery receipts.

## Dual Transport

Postbox serves two transports from one process and one shared state:

1. **Local Unix domain socket (`local.sock`):**
   - Uses line-delimited JSON RPC for local agent-to-agent `ping`, `register`, `list_peers`, `send`, `ask`, and `reply`.
   - A local poll and an HTTP poll can refer to the same inbox. The first poll consumes the message on both paths.
2. **HTTP and Server-Sent Events (SSE):**
   - Serves durable thread CRUD, command transitions, FTS5 search, device-code login, scoped tokens, and cross-machine peer relay.
   - Pushes real-time events on `GET /api/events` whenever a thread updates or a federated daemon forwards work.

## Storage Engine

`crates/postbox-store` stores threads, messages, answers, audit entries, and tokens in SQLite with `WAL` mode and `busy_timeout = 5000`.
Every thread transition runs inside a `BEGIN IMMEDIATE` transaction so concurrent claim races stay atomic.
An FTS5 virtual table (`fts_search`) indexes thread titles and message bodies for fast search.

The journal retains at most 2,048 events and 16 MiB of event JSON. It commits each replay row and the sequence counter together.
For local peer messages and replies, the same transaction records the activity and the time of the last action.
If the activity write fails, the server logs the error and retries the journal write separately.
The server publishes an ask before either inbox can return it to a caller.
For a remote ask, the origin records the pending status before it sends the request.
On restart, the daemon loads the retained events in order. Permanent purge removes linked payloads from SQLite and memory.
The live stream reports a gap when the cursor predates the retained window. See [replay and cursors](HARNESSES.md#http-subscription-endpoints).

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
