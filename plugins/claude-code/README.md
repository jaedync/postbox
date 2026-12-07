# Postbox Plugin for Claude Code

This zero-dependency plugin connects Claude Code to Postbox over stdio MCP, adds the `/postbox` command, and registers non-blocking `SessionStart` and `Stop` hooks.

## Connection Modes

- **Remote hub mode:** If `POSTBOX_SERVER`, `POSTBOX_URL`, or a saved remote `credentials.json` is configured, the plugin connects directly to that hub and never starts a local daemon.
- **Automatic local mode:** If no remote hub is configured, the plugin locates the `postbox` binary, bootstraps `0600` credentials in `~/.local/share/postbox/credentials.json` on first run, starts a detached loopback daemon on `127.0.0.1:7740` with a PID file, and waits until `/healthz` returns `200`.

## MCP Tools

- `postbox_status`: Return server URL, mode (`local` or `remote`), web UI URL, health, and peer count.
- `postbox_open_ui`: Ensure the server is running and return the exact browser URL.
- `postbox_threads`: List and filter durable threads by GTD bucket.
- `postbox_publish`: Publish Markdown, HTML, Form, Diff, Gallery, Dashboard, Motion, or Card artifacts through `PublishScanner`.
- `postbox_ask_human`: Publish an interactive form artifact linked to a thread, with optional bounded wait via `/api/wait`.
- `postbox_watch`: Wait reactively without polling via `/api/wait` for a form answer, thread reply, ask reply, or peer message.
- `postbox_send`, `postbox_ask`, `postbox_reply`: Agent-to-agent IPC with explicit deadlock cycle error surfacing.

## Test

```bash
POSTBOX_BIN="/path/to/postbox" node --test plugins/claude-code/test/*.test.mjs
```
