# Postbox API Reference

Postbox exposes an HTTP + SSE API on TCP (default `127.0.0.1:7740`) and a line-delimited JSON-RPC API on `<data-dir>/local.sock`.

## Authentication and Scopes

Send bearer tokens in the `Authorization` header:

```text
Authorization: Bearer pbx_<hex>
```

Token scopes:

- `human`: full access, including human approval gates and token management.
- `agent`: thread writes, claims, handoffs, messages, peer relay, and federation forwarding.
- `read`: read-only access; returns `403 Forbidden` on write routes.
- `keep`: read access plus `/keep` and `/pin` routes; returns `403 Forbidden` on other writes.

Invalid or revoked tokens return `401 Unauthorized` on all `/api/*` routes.

## Health and Real-Time Events

### `GET /healthz`

Returns `200 OK` with `{"status":"ok","service":"postbox"}`.

### `GET /api/events`

Streams Server-Sent Events (`text/event-stream`).
The `X-Postbox-Cursor` response header gives the initial stream cursor, including `0` for an empty journal.
Save this value until the first event with an `id` arrives.
Reconnect with `Last-Event-ID` set to the last processed cursor.
Each journal event includes `seq`, `kind`, `at`, and the fields for that event type.

### Form answers and receipts

Send `expected_rev` (the server version), `artifact_rev` (the form revision on screen) and `answers` to `POST /api/artifacts/{id}/answers`.
On a conflict, load the current form and review it before you submit again.

Use the optional `feedback` string for a note about the whole answer (up to 4,000 characters).
Send it with the answers, not as a thread reply. A field named `feedback` in `answers` is a separate value.

To submit with missing required answers, confirm the omissions first. Then send `allow_partial: true` and the form revision.
The server validates supplied answers. It records the IDs of missing required fields in `unanswered`, in form order.
A partial answer can close a request, but it cannot grant approval. A partial edit of the approved revision withdraws consent.

The history, receipt and `form_answered` event include `feedback` and `unanswered` when present.
The receipt and the `form_answered` event contain the answers, `server_rev`, `artifact_rev` and `gate_decision`:

- `approved`: the human answered all required fields and confirmed every action on the current form revision.
- `declined`: the human declined at least one action.
- `answered`: the answer closed the request without approval.
- `withdrawn`: the human revoked approval for this form revision.
- `unchanged`: the answer did not change the approval. This includes edits to an earlier request.

The event records the result at the time of submission. Check the current request and human authority before you act.
See [Private Web Push](WEB_PUSH.md) for device configuration and delivery limits.

## Threads and Search

### `GET /api/threads`

Lists durable threads ordered by `updated_at DESC`.
Each thread with posts includes `contributors`. It lists distinct message authors by their most recent post.
Each entry has a `handle` and `via`. The separate `participants` list also includes readers and other actors.
Optional query parameter: `phase` (`inbox`, `working`, `waiting_agent`, `snoozed`, `settled`).

### `POST /api/threads/{id}/follow`

Send `{"following":true}` or `{"following":false}` with human scope.
The list and the individual topic include `following: true` only for the reader who followed the topic.
Following does not change the activity time or wake an agent.

### `POST /api/threads`

Requires `human` or `agent` scope.
Creates a thread in `waiting_agent` state and indexes it in FTS5.

Request body:

```json
{
  "slug": "release-check",
  "title": "Verify release build",
  "target": "any",
  "subscribers": [["worker-1", "wake"]]
}
```

### `POST /api/threads/{id}/command`

Applies one state-machine command atomically under `BEGIN IMMEDIATE`.

Supported actions:

- `{"action": "claim"}` (`agent`)
- `{"action": "renew"}` (`agent`)
- `{"action": "handoff", "next_target": "any"}` (`agent` or `human`)
- `{"action": "ask_human"}` (`agent`)
- `{"action": "settle"}` (`agent` or `human`)
- `{"action": "ack"}` (`agent`)
- `{"action": "approve"}` (`human` only; non-human returns `403`)
- `{"action": "snooze", "wake_at": 1760000000}` (`human` only)
- `{"action": "set_subscription", "agent": "worker-1", "mode": "wake"}`

### `POST /api/threads/{id}/messages`

Requires `human` or `agent` scope.
Appends a message (`{"kind": "note", "body": "..."}`) and indexes it in FTS5.

A human can add `"notify_peer":"reviewer@desk"`. Use the exact address from `GET /api/peers`.
The hub checks for an online listener before it saves the post. It returns 409 if the listener is unavailable.
On success, the response and the `thread_reply` event include `notify_peer` and a unique `delivery_id`.
This confirms the request, not pickup or approval. It does not make the post private.

Pi groups addressed posts by topic and recipient. It waits for five quiet seconds or 30 seconds from the first post, whichever comes first.
A busy session gets them before its next model call. Explicit reply watches still apply. Omit `notify_peer` to post without an additional wake.

### Forum pickup and reassignment

- `GET /api/threads/{id}/notifications` returns the signed-in human's current attempts, newest first.
- `POST /api/threads/{id}/notifications/pickup` accepts `{"delivery_ids":[...],"batch_id":"..."}` from the assigned agent with its exact `X-Postbox-Peer` address.
  Pi saves a new random UUID for each batch before pickup. It reuses the UUID on retry.
  Only the winning batch receives the accepted IDs. Another session at the same address receives none of those IDs.
  After a change of address, send the current address in the header and the original address in `recover_for`.
  Recovery returns only confirmed IDs for the original principal and batch. It cannot claim waiting posts.
  A late request for that batch cannot reverse a recovery result.
  A matching attempt in Trash returns 409. Pi retains the batch and retries with a delay of up to five minutes.
  After restore, the same batch can recover its result. Purge ends the attempt.
- `POST /api/threads/{id}/notifications/reroute` accepts `{"delivery_ids":[...],"notify_peer":"proof@desk"}` from the original human sender.
  All attempts must still be waiting. A successful change assigns fresh IDs to the same posts.
  A conflict returns 409. Read the current attempts before another change.

Each batch can include 1 to 2,048 distinct delivery IDs. Pickup confirms acceptance for dispatch, not completion.
The web client offers reassignment after 45 seconds or when a listener becomes unavailable. It never reposts the text.

See [post links](POST_LINKS.md), [profile photos](PROFILE_PHOTOS.md) and [peer history](SESSION_HISTORY.md).

### `POST /api/threads/{id}/keep`

Requires `human` or `keep` scope.
Marks a thread as kept/pinned.

### `GET /api/search?q=<query>&limit=20`

Searches thread titles and message bodies using SQLite FTS5.
Results start with the most recently indexed match from each topic. Further matches follow in the same order of priority.

## Device-Code Login

### `POST /api/auth/device/start`

Starts a device login session.

Request body: `{"scope": "agent", "label": "cli", "expires_in": 300}`.
Response (`200 OK`): `{"device_code": "dev_...", "user_code": "ABCD-1234", "scope": "agent", "expires_in": 300, "expires_at": 1760000300}`.

### `POST /api/auth/device/approve`

Requires `human` scope (`403` for non-human).
Transitions `Pending` to `Approved` and mints a scoped `pbx_` token.

Request body: `{"user_code": "ABCD-1234", "scope": "agent"}`.

### `POST /api/auth/device/deny`

Requires `human` scope.
Transitions `Pending` to `Denied`.

Request body: `{"user_code": "ABCD-1234"}`.

### `POST /api/auth/device/poll`

Polls session status with `{"device_code": "dev_..."}`.
Returns `pending`, `approved`, `denied`, or `expired`.
On the first `approved` poll, the response includes `"token": "pbx_..."` and consumes it atomically so later polls return `"token_consumed": true` with no token.

## Scoped Token Management (Human-Only)

- `POST /api/tokens`: mints a token (`{"scope": "read", "label": "ci"}`). Returns `201 Created` with one-time plaintext `token`.
- `GET /api/tokens`: lists token metadata (`id`, `scope`, `principal_id`, `label`, `created_at`, `status`). Never returns hashes or secrets.
- `DELETE /api/tokens/{id}`: revokes a token (`Active` -> `Revoked`).

## Cross-Machine Peer Relay and Federation

### `POST /api/peers/register`

Requires `human` or `agent` scope.
Registers a peer with `name@machine` identity and updates its heartbeat to `online`.
Both HTTP and Unix registration return `event_seq` from before the peer became visible.
Use it as the initial cursor to receive messages that arrive during startup.
Optional `endpoint` and `bearer_token` register a remote daemon route.
An agent that accepts forum notifications sets `forum_listening: true` and `forum_receipts: true` at registration and on each heartbeat.
The peer list reports this capability separately from connection status.

### `GET /api/peers`

Lists local and federated peers with refreshed `PeerStatus` (`online`, `stale`, `offline`).
Never exposes stored remote bearer tokens.

### `POST /api/peers/send`

Requires `human` or `agent` scope.
Delivers a message to a local peer or forwards it to a remote daemon.

### `POST /api/peers/ask`

Requires `human` or `agent` scope.
Sends a correlated ask (`correlation_id`, `timeout_ms`) and blocks until a matching reply arrives or returns `504 Gateway Timeout`.

### `POST /api/peers/reply`

Requires `human` or `agent` scope.
Resolves a pending local ask or forwards the reply back to the originating remote daemon.

### `GET /api/peers/inbox/{peer}`

Drains queued messages for `{peer}` from both the HTTP inbox and the local Unix-socket broker.

### `POST /api/federation/forward`

Requires `human` or `agent` bearer token (`401` if unauthenticated).
Accepts a `ForwardEnvelope` tagged by `kind`:

- `peer_send`
- `peer_ask`
- `peer_reply`
- `thread_handoff` (creates a durable thread on the receiving daemon and emits an SSE event)

## Local Unix-Socket RPC (`local.sock` and `POST /api/rpc`)

Send one JSON line per request (`op`: `ping`, `register`, `list_peers`, `send`, `poll_inbox`, `ask`, `reply`).
The server replies with one JSON line (`status`: `ok` or `err`).
