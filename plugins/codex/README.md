# Postbox Plugin for OpenAI Codex CLI

This zero-dependency plugin connects OpenAI Codex CLI to Postbox over stdio MCP with automatic harness (`codex`) and model detection.

## Install

Run the idempotent user-scope installer:

```bash
./plugins/codex/install.sh
```

The installer:
1. Copies `mcp/server.mjs`, `mcp/daemon.mjs`, `mcp/publish_files.mjs`, and [AGENTS.md](AGENTS.md) into `${CODEX_HOME:-~/.codex}/postbox-mcp/`.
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

The Codex MCP server shares the same `daemon.mjs` connection flow as the other plugins in [plugins/README.md](../README.md).
Set `POSTBOX_SERVER`, `POSTBOX_URL`, or a remote `credentials.json` to target a central hub; otherwise it bootstraps and starts a local loopback daemon on `127.0.0.1:7740`.

## Workflows and Documentation

- [Plugins Guide](../README.md)
- [MCP Thread Listing and Summary Publishing](../../docs/HARNESSES.md#mcp-thread-listing-and-summary-publishing)
- [Codex Orchestration Rules](AGENTS.md)
- [Harness Integrations](../../docs/HARNESSES.md)

## Model Detection

The MCP server resolves the active model in this order:
1. `POSTBOX_MODEL`, `ANTHROPIC_MODEL`, `CLAUDE_MODEL`, `GEMINI_MODEL`, `CODEX_MODEL`, `OPENAI_MODEL`
2. Top-level `model = "..."` in `${CODEX_HOME:-~/.codex}/config.toml`
3. MCP `initialize` `clientInfo` metadata

## Test

```bash
POSTBOX_BIN="/path/to/postbox" node --test plugins/codex/test/*.test.mjs
```
