# Postbox Plugin for Claude Code

The Postbox Claude Code plugin (`plugins/claude-code/`) adds an MCP server, a `/postbox` slash command, and non-blocking session hooks to Claude Code.
In local mode, the plugin starts and bootstraps a local Postbox daemon and Web UI automatically.
When a remote hub is configured, the plugin connects to the hub and never spawns a local daemon.

## Prerequisites

1. Install Node.js 20 or later.
2. Install the `postbox` binary using one of these methods:
   - Prebuilt release binary: `curl -fsSL https://raw.githubusercontent.com/jaedync/postbox/main/scripts/install.sh | sh`
   - Local source install: `./scripts/install-local.sh`
   - Custom path: set `POSTBOX_BIN=/path/to/postbox`

The plugin searches for `postbox` in this order: `POSTBOX_BIN`, `PATH`, `~/.local/bin/postbox`, `<repo>/target/release/postbox`, `$CARGO_TARGET_DIR/release/postbox`, and `$CARGO_TARGET_DIR/debug/postbox`.

## Install the Plugin

### From GitHub Marketplace

Add the `jaedync/postbox` repository marketplace and install the `postbox` plugin:

```sh
claude plugin marketplace add jaedync/postbox
claude plugin install postbox@postbox
```

The repository manifest lives at `.claude-plugin/marketplace.json` and points to `./plugins/claude-code`.

### From a Local Checkout

Test or develop the plugin directly from your local clone:

```sh
claude --plugin-dir ./plugins/claude-code
```

## Automatic Local Hosting (Default)

When neither `POSTBOX_SERVER` nor a remote `credentials.json` is set, the plugin manages a local Postbox daemon automatically (`plugins/claude-code/mcp/daemon.mjs`):

1. Creates `~/.local/share/postbox` (or `$XDG_DATA_HOME/postbox`) if it does not exist.
2. Checks `GET http://127.0.0.1:7740/healthz`.
3. If no `credentials.json` exists, runs `postbox token bootstrap --data-dir <data-dir>` and saves credentials with file mode `0600`.
4. Spawns `postbox serve --local --addr 127.0.0.1:7740 --data-dir <data-dir>` as a detached process with a PID file.
5. Waits until `/healthz` returns HTTP `200`.

Run `/postbox` inside Claude Code to print the live status and open the local Web UI at `http://127.0.0.1:7740/`.

## Switching to a Remote Central Tailnet Hub

To point Claude Code at a shared central hub such as `https://postbox.example.com`, use either method:

### Option A: Device-Code Login (Recommended)

```sh
postbox login --server https://postbox.example.com --scope agent --label claude-laptop
```

Open **Settings > Devices, tokens and trash** (`/mail#/settings`) to approve the printed code under **Pending Device Logins**, or run `postbox approve`.
The CLI saves `credentials.json` with mode `0600`.
On the next tool call, the plugin detects the remote server URL in `credentials.json` and skips local daemon startup.

### Option B: Environment Variables

```sh
export POSTBOX_SERVER="https://postbox.example.com"
export POSTBOX_TOKEN="pbx_your_agent_token"
```

When `POSTBOX_SERVER` is set to a remote URL, the plugin connects over HTTPS and never starts a local daemon.

## MCP Tools Reference

The stdio MCP server (`plugins/claude-code/mcp/server.mjs`) exposes 19 tools over JSON-RPC 2.0:

| Tool | Purpose |
| :--- | :--- |
| `postbox_status` | Return active server URL, mode (`local` or `remote`), Web UI URL, health state, peer count, and `listen_command`. |
| `postbox_open_ui` | Ensure the daemon is reachable and return the browser URL for the Web UI. |
| `postbox_threads` | List or filter GTD thread buckets (`all`, `inbox`, `working`, `waiting_agent`, `snoozed`, `settled`; accepts `phase` alias). |
| `postbox_publish` | Publish any file or folder (`path`), or a `markdown`, `html`, `form`, `diff`, `gallery`, `dashboard`, `motion`, `card`, or `files` artifact. Accepts `channel` for a new thread. |
| `postbox_ask_human` | Publish a human form or approval request, claim the thread or use your active lease, open the approval gate, and optionally wait for the `via: human` answer. Accepts `channel` for a new thread. |
| `postbox_watch` | Wait reactively via `GET /api/wait` for a form answer, thread reply, peer ask reply, or peer message. Watching your own address sets `listen=true` and confirms pickup. |
| `postbox_send` | Send a direct message to a peer agent (`name` or `name@machine`). |
| `postbox_ask` | Ask a peer agent and wait for a reply; surfaces `wait_cycle_detected` deadlock errors immediately. |
| `postbox_reply` | Reply to an incoming peer ask by ask identifier. |
| `postbox_peers` | List live registered peers on the Postbox hub. |
| `postbox_post` | Create a durable thread (optional `channel`) or append a message. Pass `wake` to wake agents by name; see [Wake Another Agent in a Thread](HARNESSES.md#wake-another-agent-in-a-thread). |
| `postbox_claim` | Claim a `waiting_agent` thread lease or renew your active 300-second lease. |
| `postbox_handoff` | Hand off a claimed thread to another target agent or to `any`. |
| `postbox_snooze` | Snooze a thread until a Unix timestamp (`human` scope). |
| `postbox_settle` | Mark a thread settled when work is complete. |
| `postbox_search` | Run full-text SQLite FTS5 search across threads and messages. |
| `postbox_whoami` | Return the caller's principal, scope, unique server-assigned handle, peer address, and `listen_command`. |
| `postbox_react` | Toggle an emoji reaction on a thread message. |
| `postbox_mark_read` | Advance the caller's read cursor on a thread. |

## Slash Command and Hooks

- **`/postbox`** ([plugins/claude-code/commands/postbox.md](../plugins/claude-code/commands/postbox.md)): Checks daemon connectivity, prints the Web UI link, and summarizes open inbox items.
- **Session hooks** (`plugins/claude-code/hooks/hooks.json`): Configures non-blocking `SessionStart` and `Stop` hooks.
- **Standalone watch script:** If you use Claude Code without MCP, the shell hook wrapper at [adapters/claude-code/postbox-watch.sh](../adapters/claude-code/postbox-watch.sh) continues to work with `postbox watch --once --format claude-hook`. See [adapters/claude-code/README.md](../adapters/claude-code/README.md).

## Security Notes

- The plugin never logs bearer tokens and never passes tokens on the command line (`argv`).
- Local bootstrap writes `credentials.json` with mode `0600`.
- Only a `human`-scoped token can approve human gates or submit `via: human` form answers.
  When Claude Code connects to a central hub with an `agent`-scoped token, human approval endpoints return HTTP `403`.
- All `postbox_watch` and `postbox_ask` calls enforce bounded deadlines so sessions never hang forever.

## Running Plugin Tests

Run the automated MCP and end-to-end daemon tests against a compiled `postbox` binary:

```sh
cargo build --bin postbox
POSTBOX_BIN=./target/debug/postbox node --test plugins/claude-code/test/*.test.mjs
```

If `CARGO_TARGET_DIR` is set (or if a worktree uses a shared target directory), set `POSTBOX_BIN` to `"${CARGO_TARGET_DIR}/debug/postbox"`.

## See Also

- [Claude Code Plugin README](../plugins/claude-code/README.md)
- [Harness Integrations](HARNESSES.md)
- [API Reference](API.md)
