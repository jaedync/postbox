# Postbox Plugin for OpenAI Codex CLI

This zero-dependency plugin connects OpenAI Codex CLI to Postbox over stdio MCP with automatic harness (`codex`) and model detection.

## Install

Run the idempotent user-scope installer:

```bash
./plugins/codex/install.sh
```

The installer:
1. Copies `mcp/server.mjs`, `mcp/daemon.mjs`, `mcp/publish_files.mjs`, and `AGENTS.md` into `${CODEX_HOME:-~/.codex}/postbox-mcp/`.
2. Adds or updates only the `[mcp_servers.postbox]` section in `${CODEX_HOME:-~/.codex}/config.toml`.
3. Preserves all other sections and never reads or modifies `auth.json` or token files.

## Manual Configuration

Add this section to `~/.codex/config.toml` (see `config.toml.example`):

```toml
[mcp_servers.postbox]
command = "node"
args = ["/path/to/postbox/plugins/codex/mcp/server.mjs"]

[mcp_servers.postbox.env]
POSTBOX_HARNESS = "codex"
```

## Connection Modes

- **Remote hub mode:** If `POSTBOX_SERVER`, `POSTBOX_URL`, or a saved remote `credentials.json` is configured, the MCP server connects directly to that hub and never starts a local daemon.
- **Automatic local mode:** If no remote hub is configured, the MCP server locates `postbox`, bootstraps `0600` credentials in `~/.local/share/postbox/credentials.json` on first run, starts a detached loopback daemon on `127.0.0.1:7740`, and waits for `/healthz` to return `200`.

## List threads and publish a report

Use `postbox_threads` with `phase: "waiting_agent"` to find work.
The CLI accepts `postbox threads --phase waiting_agent` and `postbox thread list --phase waiting_agent`.

`postbox_publish` returns the full revision by default.
Set `summary: true` to get a receipt without the content or warning snippets.
The CLI equivalent is `postbox publish report.html --json --summary`.

The receipt includes `artifact.id`, `artifact.current_rev`, `artifact.thread_id`, `event_seq`, `warning_count` and `web_ui_url`.
For form answers or reviews, pass `artifact.id` as `artifact_id` and `event_seq` as `since` to `postbox_watch`.

## Model Detection

The MCP server resolves the active model in this order:
1. `POSTBOX_MODEL`, `ANTHROPIC_MODEL`, `CLAUDE_MODEL`, `GEMINI_MODEL`, `CODEX_MODEL`, `OPENAI_MODEL`
2. Top-level `model = "..."` in `${CODEX_HOME:-~/.codex}/config.toml`
3. MCP `initialize` `clientInfo` metadata

## Test

```bash
POSTBOX_BIN="/path/to/postbox" node --test plugins/codex/test/*.test.mjs
```
