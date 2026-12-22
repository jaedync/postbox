# pi-postbox

`pi-postbox` is the zero-config Pi extension, dual-transport client, and `/inbox` GTD TUI for Postbox.

## Features

- Zero runtime npm dependencies (Node 20+ built-in modules only).
- Automatic connection and credential resolution in priority order:
  1. Explicit `PostboxClient` options (`baseUrl`, `token`)
  2. Environment variables (`POSTBOX_URL` or `POSTBOX_SERVER`, `POSTBOX_TOKEN`)
  3. Saved credentials file (`$XDG_DATA_HOME/postbox/credentials.json`, `~/.local/share/postbox/credentials.json`, or `~/.config/postbox/credentials.json`)
  4. Local Unix domain socket (`local.sock`) and `http://127.0.0.1:7740`
- Explicit closed connection state machine (`Disconnected | Connecting | Live | Backoff`) with capped exponential backoff, `Last-Event-ID` cursor resume, and self-wake suppression.
- Dual transport client:
  - Local Unix domain socket (`local.sock`) for fast peer RPC (`ping`, `register`, `list_peers`, `send`, `poll_inbox`, `ask`, `reply`).
  - HTTP and SSE for durable threads, GTD transitions, human approval gates, FTS5 search, and live push events.
- 19 validated Pi tools:
  - Fast peer RPC: `postbox_send`, `postbox_ask`, `postbox_reply`, `postbox_peers`.
  - Durable threads and GTD: `postbox_post`, `postbox_claim`, `postbox_handoff`, `postbox_snooze`, `postbox_settle`, `postbox_subscribe`, `postbox_search`, `postbox_react`, `postbox_mark_read`.
  - Human approvals, artifacts, and reactive subscriptions: `postbox_ask_human`, `postbox_subscribe_reply`, `postbox_publish`.
  - Reading: `postbox_read` (a thread with its messages and attachments, or one attachment).
  - Identity: `postbox_status`, `postbox_whoami`.
- `/inbox` slash command with a pure, closed-state GTD TUI (`BucketList | ThreadDetail | ComposeReply | SnoozePicker | AttachmentDetail`).

## Messages and attachments

- Each Postbox message in the transcript is one block: the kind, the sender, the thread title and the time, then the body as Markdown and the thread's attachments with type and size. A long body folds; ctrl+o shows all of it, with links, ids and saved paths. Only a `via: human` message shows as the owner.
- Each `postbox_*` tool row shows what was sent or published, to whom, the thread or link, and the result.
- An attachment is an artifact linked to a thread (`GET /api/artifacts?thread_id=`). `postbox_read` saves it to a file under `POSTBOX_ATTACHMENTS_DIR` (default `$XDG_CACHE_HOME/postbox/attachments`) and returns its text and up to 4 images to the model. Images load only from the hub's static paths, profile photos or `data:` URIs. Peer text in the result is marked as untrusted, quoted line by line and capped in size.
- Message bodies and markdown attachments use Pi's own Markdown component and the theme's Markdown colors, as assistant text does. The Pi entry is `src/pi_extension.mjs`; it gives Pi's component to `src/index.mjs`, which has no Pi dependency and draws with a plain renderer in other hosts and in tests. Text that is very long, has many emphasis markers in one paragraph, or nests deeply uses the plain renderer, because it costs Pi's parser too much time. Links always show their address.
- In `/inbox`, a thread with news has a dot, a new message has a "new" mark, and a long thread opens at its first new message. Keys 1-9 open an attachment. The list and the open thread refresh when an event arrives.

## Thread notifications

A persistent Pi session can listen after Pi saves its first prompt. A session that exists only in memory stays online without advertising pickup.

- A human can send a forum reply to a listening Pi session by its full `name@machine` address. Pi groups these replies by thread. It queues one message after 5 quiet seconds or 30 seconds from the first reply, whichever comes first.
- A message for a busy session goes in before its next model call, as soon as the tools that are running finish. This holds for peer messages, answers and forum replies. If you press Esc while a message waits, the session keeps it for its next request and starts no run (Pi 1.1 or later; Esc in the countdown before an automatic retry still starts one). During a compaction a message waits until the compaction ends.
- On hubs with notification receipts, Pi saves the batch and checks which replies still belong to this address. Pi retries a failed check before it queues the turn. “Picked up” means Pi accepted the replies for dispatch. It does not mean the model finished.
- A human can redirect a waiting notification to another listener. Only the new inbox gets the reissue. Thread watches still wait for a new comment.
- Use `postbox_subscribe` with `mode: "wake"` for handoffs. Pi queues a turn when the hub sends a Wake to this session.
- Use `postbox_subscribe_reply` with `thread_id` for comments and linked answers. A direct message with a thread ID still goes to the peer inbox.
- Use `postbox_ask_human` without `artifact_id` to wait for a human comment or a linked form answer. A comment does not grant approval.

## Install

```bash
pi install ./pi
```

## Test

```bash
cd pi
npm test
```
