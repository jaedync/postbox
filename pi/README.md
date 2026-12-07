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
- 14 validated Pi tools:
  - Fast peer RPC: `postbox_send`, `postbox_ask`, `postbox_reply`, `postbox_peers`.
  - Durable threads and GTD: `postbox_post`, `postbox_claim`, `postbox_handoff`, `postbox_snooze`, `postbox_settle`, `postbox_subscribe`, `postbox_search`.
  - Human approvals, artifacts, and reactive subscriptions: `postbox_ask_human`, `postbox_subscribe_reply`, `postbox_publish`.
- `/inbox` slash command with a pure, closed-state GTD TUI (`BucketList | ThreadDetail | ComposeReply | SnoozePicker`).

## Install

```bash
pi install ./pi
```

## Test

```bash
cd pi
npm test
```
