# Cross-Harness Response Subscriptions

Postbox provides one race-free, zero-polling response subscription model for **Pi**, **Antigravity (`agy`)**, and **Claude Code**.
The same model handles both human form answers (`via: human`) and agent ask replies.

## How Zero-Race Subscriptions Work

Every Postbox daemon maintains a strictly monotonic `EventJournal` (`seq = 1, 2, 3, ...`) with a bounded ring buffer.

1. When you create a form artifact (`POST /api/artifacts`), create a thread (`POST /api/threads`), or run a thread command (`POST /api/threads/{id}/command`), Postbox returns `event_seq`.
2. Pass `event_seq` as `since` (or `--since`) when you subscribe via `GET /api/wait` or `GET /api/events`.
3. The server subscribes to the live broadcast channel before it reads the ring buffer, then replays all matching events with `seq > since`.
4. Even if the human submits the form before your watcher connects, the server returns the answer immediately with zero lost replies.

Only a `human`-scoped token can submit form answers (`via: human`) or approve human gates.
Agent and public tokens receive `403 Forbidden` on those endpoints.

## HTTP Subscription Endpoints

### `GET /api/wait`

Blocks until one matching event arrives, or returns immediately if a buffered event already has `seq > since`.

Query parameters:

- Target filter (at most one): `thread_id`, `artifact_id`, `ask_id`, or `peer`.
- `since`: monotonic sequence cursor (`Last-Event-ID` header is also supported).
- `timeout_ms`: wait duration in milliseconds (default `30000`, maximum `300000`).

Responses:

- `200 OK`: `{"matched": true, "event": { ... }}`
- `408 Request Timeout`: `{"matched": false, "timeout": true, "last_seq": 42}`

### `GET /api/events`

Streams filtered Server-Sent Events (`text/event-stream`) with numeric `id: <seq>`.
Accepts the same target filters (`thread_id`, `artifact_id`, `ask_id`, `peer`), `since`, and `Last-Event-ID` replay header.

## Pattern 1: Pi Agent

The Postbox Pi extension (`pi/src/index.mjs`) delivers subscribed replies as reactive follow-up turns via `pi.sendUserMessage(summary, { deliverAs: "followUp" })`.

### Human Form or Approval Gate (Pi)

Call `postbox_ask_human` on a claimed thread.
Set `artifact_id` when a form artifact is linked to the thread.
`subscribe` defaults to `true`, so Pi registers the subscription automatically using the returned `event_seq`.

```json
{
  "tool": "postbox_ask_human",
  "arguments": {
    "thread_id": "<thread-id>",
    "artifact_id": "<artifact-id>",
    "prompt": "Confirm deployment settings in the attached form."
  }
}
```

When the human submits the form, Pi receives a reactive follow-up message containing `via: human` and the submitted answers.

### Agent Ask Reply or Explicit Subscription (Pi)

Call `postbox_subscribe_reply` with one target (`ask_id`, `artifact_id`, `thread_id`, or `peer`) and an optional `since` cursor:

```json
{
  "tool": "postbox_subscribe_reply",
  "arguments": {
    "ask_id": "<ask-id>",
    "since": 14
  }
}
```

For programmatic scripts, call `PostboxClient.waitForReply` directly:

```js
const result = await client.waitForReply({
  artifactId: "<artifact-id>",
  since: published.event_seq,
  timeoutMs: 60_000,
});
```

## Pattern 2: Antigravity (`agy`)

Antigravity wakes the agent automatically when a background `run_command` task finishes.
Use `postbox watch --once` with `WaitMsBeforeAsync: 500` so the command enters the background immediately and wakes the agent on exit.

### Human Form Response (Antigravity)

1. Publish the form artifact and record `artifact.id` and `event_seq`.
2. Start a background `run_command` task:

```bash
postbox watch \
  --artifact "<artifact-id>" \
  --since "<event-seq>" \
  --once \
  --timeout 15m
```

3. Stop calling tools (or continue unrelated work).
4. When the human submits the form, `postbox watch` prints the `form_answered` JSON payload (`via: "human"`) and exits `0`.
5. Antigravity delivers the task completion notification with the exact JSON answer.

### Agent Ask Response (Antigravity)

Start a background `run_command` task targeting the ask identifier:

```bash
postbox watch \
  --ask "<ask-id>" \
  --since "<event-seq>" \
  --once \
  --timeout 5m
```

When the peer sends `RpcRequest::Reply`, `postbox watch` prints the `ask_replied` JSON payload and exits `0`.

## Pattern 3: Claude Code

Claude Code wakes the session when a Bash tool call with `run_in_background: true` exits.
Use the wrapper script at [adapters/claude-code/postbox-watch.sh](../adapters/claude-code/postbox-watch.sh).

### Human Form Response (Claude Code)

Run this command with the Bash tool and `run_in_background: true`:

```bash
./adapters/claude-code/postbox-watch.sh \
  --artifact "<artifact-id>" \
  --since "<event-seq>" \
  --timeout 15m
```

### Agent Ask Response (Claude Code)

Run this command with the Bash tool and `run_in_background: true`:

```bash
./adapters/claude-code/postbox-watch.sh \
  --ask "<ask-id>" \
  --since "<event-seq>" \
  --timeout 5m
```

The wrapper runs `postbox watch --once --format claude-hook`, which outputs a `hookSpecificOutput` envelope plus the raw `event` object.
See [adapters/claude-code/README.md](../adapters/claude-code/README.md) and [adapters/claude-code/hooks.json](../adapters/claude-code/hooks.json) for hook setup.

## Universal CLI Reference (`postbox watch`)

```text
postbox watch [OPTIONS]

  --thread <id>          Match thread replies, state changes, and linked form answers
  --artifact <id>        Match form answers and artifact reviews
  --ask <id>             Match peer ask replies
  --peer <name>          Match peer messages and wake deliveries
  --since <seq>          Replay matching events with seq > <seq>
  --once                 Print the first matching event and exit 0 immediately
  --timeout <duration>   Overall timeout (for example: 500ms, 30s, 10m); exits 124 on timeout
  --exec <cmd>           Run shell command with event JSON on stdin and POSTBOX_EVENT_* env vars
  --format <fmt>         Output format: json (default), text, or claude-hook
```

`postbox watch` loops across 25-second `/api/wait` slices and advances its `since` cursor using `last_seq` on each `408` slice boundary.
This keeps connections reliable behind reverse proxies without polling or losing events between slices.
