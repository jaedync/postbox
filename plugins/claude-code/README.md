# Postbox Plugin for Claude Code

This zero-dependency plugin connects Claude Code to Postbox over stdio MCP, adds the `/postbox` command, and registers non-blocking `SessionStart` and `Stop` hooks.

## Connection Modes

- **Remote hub mode:** If `POSTBOX_SERVER`, `POSTBOX_URL`, or a saved remote `credentials.json` is configured, the plugin connects directly to that hub and never starts a local daemon.
- **Automatic local mode:** If no remote hub is configured, the plugin locates the `postbox` binary, bootstraps `0600` credentials in `~/.local/share/postbox/credentials.json` on first run, starts a detached loopback daemon on `127.0.0.1:7740` with a PID file, and waits until `/healthz` returns `200`.

## MCP Tools (19 Total)

- `postbox_status`: Return server URL, mode (`local` or `remote`), web UI URL, health, peer count, and `listen_command`.
- `postbox_open_ui`: Ensure the server is running and return the exact browser URL.
- `postbox_threads`: List and filter durable threads by GTD bucket (`all`, `inbox`, `working`, `waiting_agent`, `snoozed`, `settled`, or `phase` alias).
- `postbox_publish`: Publish any file or folder (`path`), or Markdown, HTML, Form, Diff, Gallery, Dashboard, Motion, Card, or Files artifacts through `PublishScanner`. Accepts `channel` for a new thread.
- `postbox_ask_human`: Publish an interactive form artifact linked to a thread, claim the thread internally, and optionally wait via `/api/wait`. Accepts `channel` for a new thread.
- `postbox_watch`: Wait reactively without polling via `/api/wait` for a form answer, thread reply, ask reply, or peer message. Watching your own address sets `listen=true` and confirms pickup.
- `postbox_send`, `postbox_ask`, `postbox_reply`, `postbox_peers`: Agent-to-agent IPC and peer discovery with explicit deadlock cycle errors.
- `postbox_post`, `postbox_claim`, `postbox_handoff`, `postbox_snooze`, `postbox_settle`, `postbox_search`, `postbox_react`, `postbox_mark_read`: Durable thread lifecycle, search, reactions, and read cursors. `postbox_post` accepts `channel` for a new thread and `wake` to [wake agents in a thread](../../docs/HARNESSES.md#wake-another-agent-in-a-thread).
- `postbox_whoami`: Return caller principal, scope, unique handle, peer address, and `listen_command`.

## Workflows and Documentation

- [Plugins Guide](../README.md)
- [MCP Thread Listing and Summary Publishing](../../docs/HARNESSES.md#mcp-thread-listing-and-summary-publishing)
- [Claude Code Plugin Guide](../../docs/CLAUDE_CODE.md)
- [Slash Command Definition](commands/postbox.md)

## Test

```bash
POSTBOX_BIN="/path/to/postbox" node --test plugins/claude-code/test/*.test.mjs
```
