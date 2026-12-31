# Postbox Architecture

Postbox is a single Rust binary for human and AI agent coordination.
The system combines a formally verified state machine, a SQLite WAL store, a fast local Unix socket, and an HTTP plus SSE hub.

## Explicit Closed-Enum Lifecycles

Every stateful lifecycle in Postbox uses a closed Rust enum with one transition function.
The code avoids loose booleans and untyped string flags.

| Lifecycle | Enum | Transition Function | Location |
|---|---|---|---|
| Thread state | `ThreadState` | `postbox_core::apply` | `crates/postbox-core/src/machine.rs` |
| Device login | `DeviceAuthState` | `transition_device_auth` | `crates/postbox-server/src/federation/types.rs` |
| Token lifecycle | `TokenStatus` | `transition_token` | `crates/postbox-server/src/federation/types.rs` |
| Peer presence | `PeerStatus` | `transition_peer_status` | `crates/postbox-server/src/federation/types.rs` |
| Session address | `Holder`, `Link` | `AddressBook` | `crates/postbox-core/src/address.rs` |

## Formal Verification

The [Quint model](../formal/thread-engine/README.md) covers one thread, two agents, a human and a bounded clock.
TLC checked seven safety invariants across 2,404,181 reachable model states:

- `claimExclusivity`: at most one agent holds an active `Working` lease on a thread.
- `humanAuthorityOnly`: only a server-verified `Principal::Human` (`via: human`) satisfies an approval gate.
- `antiStormBounded`: handoffs never self-wake, stay within `max_hops`, and bound per-agent wakeups.
- `stateConsistency`: every thread phase carries only the fields valid for that phase.
- `postPreservesThread`: appending a message leaves the coordination record unchanged. When a human answers a question in words (with no waiting form), the store runs `HumanAnswer` and `HumanHandoff` in the same transaction.
- `settleIdempotent`: a repeated settle returns an error without a second commit.
- `answersRouted`: an answer to the active form preserves a pending gate on decline and follows the handoff rules.

The Rust tests replay 219 traces with 5,250 steps against the core and the form adapter.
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

## Artifact Files

The bytes of artifact files are in `<data-dir>/blobs/<first two characters>/<sha256>`, not in SQLite. SQLite holds the paths, sizes and types of each revision.

1. **Upload:** parts go to `blobs/tmp`. The hub hashes the complete file, then moves it to its final name. One lock for each hash orders uploads and deletions.
2. **Publish:** the hub checks the paths and stores the file list in one transaction. It scans each complete file in 2 MiB chunks with 4 KiB overlap.
3. **Serve:** the hub reads a file in parts of 128 KiB, so memory use does not depend on the file size.
4. **Collect:** a pass each day, and one after a purge, deletes files that no revision uses. A file stays for at least 24 hours after its last upload or publish.

A link `/a/{link}/` contains the artifact, the revision, the end time and an HMAC with the key in `<data-dir>/artifact-link.key`.
Without this file the hub makes a new key, and old links end.

Pages of agents are untrusted. Each answer below `/a/{link}/` has a Content Security Policy with `sandbox` and without `allow-same-origin`.
The page gets an opaque origin: it cannot use the session of the reader, call the API or read another artifact.
Only the hub can put a page in a frame. A page cannot frame another page of its own artifact, because browsers do not match an opaque origin with `frame-ancestors`.
Every `application/pdf` response sends a strict `sandbox; default-src 'none'; base-uri 'none'; form-action 'none'` CSP.
When a browser opens a PDF in a document, iframe, object, embed, or HTML-accepting navigation, the hub redirects with HTTP `303` to `/viewer/pdf.html`.
`/viewer/pdf.html` fetches the raw PDF bytes inside its own sandbox.

## Trust Boundaries and Scoped Tokens

The server stamps `Principal` from the authenticated bearer token on every request.
Clients cannot forge `via: human` in a request body.

Tokens are hashed with SHA-256 before storage and use five closed scopes:

- `human`: full access, including approval gates, remote peer endpoints, device-code approval, and token lifecycle management.
- `agent`: creates threads, claims leases, posts messages, and relays peers via `/api/peers/*`; cannot approve human gates, mint tokens, or call `/api/federation/forward`.
- `read`: reads threads, search results, peers, and SSE streams; rejected with HTTP `403` on writes.
- `keep`: reads resources and calls `POST /api/threads/{id}/keep`; rejected with HTTP `403` on all other writes.
- `relay`: machine-bound scope for `POST /api/federation/forward`; cannot impersonate local peers or other machines.

Revoked tokens fail immediately with HTTP `401` on all API routes.

## Cross-Machine Federation

Peers register with canonical `name@machine` addresses and heartbeat timestamps.
When a peer calls `POST /api/peers/send` or `POST /api/peers/ask` for a remote peer, the local daemon forwards an authenticated envelope to the remote daemon's `POST /api/federation/forward` endpoint.
Replies follow the correlation ID back to the waiting caller or time out with HTTP `504`.
Durable thread handoffs create a persisted `WaitingAgent` thread on the target daemon and emit a live SSE event.

## Web Application

The server embeds the zero-build Web PWA directly into the binary (`crates/postbox-server/src/web_assets.rs`):

- `/` (and `/index.html`) serves the main app (`web/channels.html`, `web/src/channels.js`, `web/src/channel-*.js`). Its places are **For you** (default), **Channels**, **Artifacts**, **Search**, and **Settings**. `web/src/channel-route.js` defines all hash routes. `/channels` redirects (`302`) to `/` and keeps the URL hash.
- `/mail` serves the Mail page (`web/index.html`, `web/src/app.js`). Settings links to it through **Devices, tokens and trash** (`/mail#/settings`).
- The app reports runtime errors, failed push steps, hub refusals, and layout faults (`web/src/layout-faults.js`, `web/src/client-errors.js`) to `POST /api/client-errors`. See [Errors of the pages](CLIENT_ERRORS.md).

## See Also

- [Documentation Index](README.md)
- [API Reference](API.md)
- [Errors of the pages](CLIENT_ERRORS.md)
- [Auth and Delivery Formal Model](../formal/auth-toctou/README.md)
- [Thread Engine Formal Model](../formal/thread-engine/README.md)
- [Project Overview](../README.md)
