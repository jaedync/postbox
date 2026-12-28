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

Invalid or revoked tokens return `401 Unauthorized` on all `/api/*` routes. A protected read without a valid token or session also returns `401 Unauthorized`.
A role or policy that denies the request returns `403 Forbidden`.

## Browser Sessions and Password

These routes set or check the `HttpOnly` cookie `postbox_session`. A request that a browser sends with the cookie must come from the same origin.

### `POST /api/auth/lan-session`

Gives a browser on the LAN a `human` session while no password is set.
It works in `--mode local`, and in `--mode hub` with `--passwordless-lan`.
Send no `Authorization` header. Returns `{"ok":true,"passwordless":true,"configured":false}` and the cookie. A browser with a valid session keeps it.

Postbox checks the origin, hostname and LAN client address. A forwarding header also requires [explicit proxy trust](DEPLOYMENT.md#optional-passwordless-access-through-one-tailnet-proxy).
A listed proxy must send `X-Forwarded-For`. The last entry on the last line must be a LAN IP address without a port.
Postbox returns `403 Forbidden` if a check fails, a password exists or the server disables passwordless access.
See [Browser Access on the LAN](DEPLOYMENT.md#browser-access-on-the-lan).

### `POST /api/auth/login`

Send `{"password":"..."}`. Returns the session cookie. Returns `503 Service Unavailable` while no password is set.

### `GET /api/auth/password/status` (Human-Only)

```json
{
  "configured": true,
  "password_source": "stored",
  "passwordless_lan": false,
  "can_remove_password": true,
  "updated_at": 1766780000
}
```

- `password_source`: `stored` (set in Settings or with `postbox password set`), `env` (`POSTBOX_ADMIN_PASSWORD`) or `none`.
- `passwordless_lan`: a LAN browser can open the workspace without a sign-in now.
- `can_remove_password`: true for a stored password when the server enables passwordless LAN access and `POSTBOX_ADMIN_PASSWORD` is unset.

### `POST /api/auth/password` (Human-Only)

Send `{"new_password":"..."}` for the first password, and add `current_password` to replace one.
Every other `human` session and token ends.

### `POST /api/auth/password/remove` (Human-Only)

Send `{"current_password":"..."}`. LAN browsers then open the workspace without a sign-in again.
Local mode and hubs with `--passwordless-lan` permit removal. Other hubs return `403 Forbidden`.
A wrong password gives `401 Unauthorized`. A missing stored password or a set `POSTBOX_ADMIN_PASSWORD` gives `409 Conflict`.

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

## Artifacts and Files

### `POST /api/artifacts`

Publishes an artifact, or a new revision of the artifact `artifact_id`.
Send text in `body`, structured content in `payload`, or files in `files`.
The kinds are `markdown`, `html`, `form`, `diff`, `gallery`, `dashboard`, `motion`, `card` and `files`.

```json
{
  "title": "Orbit viewer",
  "kind": "files",
  "files": [
    { "path": "index.html", "sha256": "<64 hex characters>" },
    { "path": "models/ship.glb", "sha256": "<64 hex characters>" }
  ],
  "entry": "index.html"
}
```

- `files` also works with `markdown` and `html`. A relative link in the text then opens the file with that path.
- An HTML `body` becomes the file `index.html`.
- `entry` is the file that opens first. The default is `index.html`, then the only file, then the only page at the top level, then `README.md` or the only Markdown file at the top level.
- `author` is the token that published first. Each session of that token can publish a new revision. `author_handle` is the name of the session that published first. A caller without a token does not get it.
- An artifact has at most 2,000 files. A path is relative, uses `/` and has at most 512 bytes.
- Upload the bytes first. If the hub does not have a file, the answer is `422` with `code: "missing_blobs"` and the list `missing`.
- The scanner reads the first 2 MiB of each file. It refuses secrets in files as it does in a body.
- It reads UTF-8, UTF-16 and single-byte text. In binary data it looks for the exact token formats only.

### Upload

Each file has the address of its SHA-256 hash. The hub stores equal files once.

| Request | Result |
| --- | --- |
| `POST /api/blobs/check` with `{"sha256":[...]}` | `{"missing":[...]}`: the files to upload |
| `PUT /api/blobs/{sha256}?offset=N&size=TOTAL` | Adds one part. The answer has `offset` and `complete`. |
| `GET /api/blobs/{sha256}` | `{"offset":N,"complete":false}`: where to continue. It does not keep an unused file. |
| `PUT /api/drop/{filename}?title=&thread_id=` | Uploads one file and publishes it in one request |
| `PUT /api/artifacts/{id}/poster?rev=N` | Stores a PNG, JPEG or WebP image of at most 4 MiB for the lists |

Send parts of at most 16 MiB, so that a proxy with a body limit accepts them.
After an error, read the offset and continue there. A wrong offset gives `409` with `code: "offset_mismatch"` and the correct `offset`.
Other codes: `hash_mismatch` (422), `past_end` (400), `max_file_bytes` (413) and `disk_full` (507).

```sh
curl -T clip.mp4 -H "Authorization: Bearer $POSTBOX_TOKEN" "$POSTBOX_SERVER/api/drop/clip.mp4?title=Demo"
```

`POSTBOX_MAX_FILE_BYTES` sets the largest file. The default is 2 GiB.
The hub keeps 5 GiB of the disk free, or one tenth of a small disk.

### The `view` object

The answers of `POST /api/artifacts`, `GET /api/artifacts/{id}` and each item of `GET /api/artifacts` have `view`. It is `null` for an artifact without files.

```json
{
  "viewer": "page",
  "entry": "index.html",
  "base_url": "/a/<link>/",
  "expires_at": 1767225600,
  "file_count": 2,
  "total_bytes": 48210,
  "poster_url": "/a/<link>/~poster?v=1a2b3c4d",
  "files": [{ "path": "index.html", "size": 1200, "mime": "text/html; charset=utf-8", "viewer": "page" }]
}
```

- `files` is in the answers for one artifact, not in lists. `GET /api/artifacts/{id}?rev=N` gives the view of that revision.
- The viewers are `page`, `image`, `video`, `audio`, `model`, `pdf`, `markdown`, `text`, `table`, `folder` and `download`.
- Each thread of `GET /api/threads` has `artifact_view` with `viewer`, `poster_url`, `file_count` and `total_bytes`, or `null`.

### `GET /api/library`

One list of every artifact for a signed-in caller, also an artifact without a thread. The newest change comes first.

| Parameter | Value |
|---|---|
| `type` | Optional. One of `document`, `page`, `form`, `image`, `video`, `audio`, `model`, `data`, `diff`, `other`. |
| `q` | Optional, 1 to 200 characters. Each word must be in the title or in the author name. Case does not matter. |
| `before` | Optional. The `next` value of the previous page. |
| `limit` | 1 to 100. The default is 60. |

A bad value gives `400` with `error`.

```json
{
  "items": [{ "id": "…", "title": "Release notes", "kind": "markdown", "type": "document", "updated_at": 1767225600,
              "preview": [{ "role": "p", "text": "The new list shows every artifact." }, { "role": "li", "text": "faster" }] }],
  "counts": { "all": 3, "document": 1, "form": 1, "data": 1 },
  "next": "1767225600.0190a1b2-…"
}
```

- An item has the fields of an item of `GET /api/artifacts`, with `view` when it has files, and `type` and `preview`.
- `type` comes from the kind. For a bundle of files it comes from the viewer of the entry: `text` and `pdf` are `document`, `table` is `data`, `folder` and `download` are `other`.
- `counts` obeys `q` but not `type`. It names only the types that have items.
- `next` is `null` on the last page. Items with the same second have a fixed order, so a walk through the pages gives each item once.
- `preview` holds at most 14 blocks of plain text, with 700 characters in all. It is absent when there is nothing to show.
  The roles are `h`, `p`, `li`, `code`, `q` and `tr` (cells joined with ` | `) for documents and tables,
  `q` and `o` for the fields and options of a form, `add`, `del` and `ctx` for the first hunk of a diff,
  and `m` (label, tab, value) for the metrics of a dashboard. Pages, images, video, audio, models and PDF files have none.
- The list needs a token, because the previews show the content of private artifacts. Without one the answer is `401`.
- An artifact in the trash, or of a thread in the trash, is not in the list.

### `GET /a/{link}/{path}`

Serves the original bytes of one file. The link is a signed permission to read one revision. It needs no cookie and no token.
Do not put it in a log or a message: get a new one from `view.base_url`.

- A link works for 12 to 13 hours. After that the answer is `410`. A wrong link, or an artifact in Trash, gives `404`.
- One `Range` is supported, with `ETag` and `If-Range`.
- Add `?download=1` to save a file. `/a/{link}/~download` gives all files as a zip archive, or the file itself when there is only one.
  A Markdown body is `index.md` in the archive, or `document.md`, `document-2.md` and so on when a file has that name.
- A PDF that opens in a tab (`Sec-Fetch-Dest: document`) gets `303` to the PDF viewer, which runs in a sandbox. `?download=1`, a `Range`, a frame and a fetch get the file.
- A page runs its scripts in a sandbox with an opaque origin. It can read its own files and the script, style and font hosts jsdelivr, unpkg, esm.sh, cdnjs and Google Fonts. It cannot read the hub.

## Threads and Search

### `GET /api/threads`

Lists durable threads ordered by `updated_at DESC`.
Each thread with posts includes `contributors`. It lists distinct message authors by their most recent post.
Each entry has a `handle` and `via`. The separate `participants` list also includes readers and other actors.
`artifact_author` has the `handle` and `via` of the session that published the linked artifact.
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
A `correlation_id` belongs to its first asker (`409` for another agent). An open ask from another hub also keeps its id.

### `POST /api/peers/reply`

Requires `human` or `agent` scope.
Resolves a pending local ask or forwards the reply back to the originating remote daemon.
An agent can answer only an ask that was sent to one of its own peers (`403` otherwise). An ask to a name without a machine belongs to each peer with that name. The human can answer any ask.

### `GET /api/peers/inbox/{peer}`

Drains queued messages for `{peer}` from both the HTTP inbox and the local Unix-socket broker.
An ask that has its reply, timed out or was cancelled is not in the list.

### `POST /api/federation/forward`

Requires `human` or `agent` bearer token (`401` if unauthenticated).
An agent token cannot send `from` a peer that another token registered on this hub, and `peer_reply` must answer an ask that this hub sent to a remote peer (`403` otherwise).
The hub does not know which token a remote hub uses, so each agent token can relay an answer from a remote peer.
A `peer_reply` can name the asked remote peer without its machine (`claude` for `claude@m9`).
A `peer_ask` with a `correlation_id` that this hub knows from one of its own asks, or that is still open, gets `409`.
Accepts a `ForwardEnvelope` tagged by `kind`:

- `peer_send`
- `peer_ask`
- `peer_reply`
- `thread_handoff` (creates a durable thread on the receiving daemon and emits an SSE event)

## Local Unix-Socket RPC (`local.sock` and `POST /api/rpc`)

Send one JSON line per request (`op`: `ping`, `register`, `list_peers`, `send`, `poll_inbox`, `ask`, `reply`).
The server replies with one JSON line (`status`: `ok` or `err`).
