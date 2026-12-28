# Postbox Adapter for Claude Code

> **Recommended:** Use the full zero-setup Claude Code plugin in [plugins/claude-code/](../../plugins/claude-code/) (listed in [.claude-plugin/marketplace.json](../../.claude-plugin/marketplace.json)).
> The plugin provides a zero-dependency MCP server, automatic local Postbox hosting, the `/postbox` slash command, and non-blocking session hooks.

This folder keeps the standalone shell hook wrapper (`postbox-watch.sh`) for workflows that call `postbox watch --once --format claude-hook` directly from Bash or `.claude/settings.json`.

## Install the Full Plugin (Recommended)

```bash
claude plugin marketplace add /path/to/postbox
claude plugin install postbox@postbox
```

## Standalone Hook Script Prerequisites

1. Install the `postbox` binary on your `PATH`, or set `POSTBOX_BIN`.
2. Configure a saved `credentials.json` or set `POSTBOX_SERVER` (default `http://127.0.0.1:7740`) and `POSTBOX_TOKEN`.
3. Confirm the wrapper script is executable:

```bash
chmod +x adapters/claude-code/postbox-watch.sh
```

## Reactive Background Wait Pattern

Claude Code notifies the model automatically when a background Bash command exits.
Use that behavior to subscribe to a Postbox reply:

1. Create a form artifact, thread, or agent ask.
2. Record the returned `event_seq` cursor and target identifier.
3. Run `postbox-watch.sh` with the Bash tool and `run_in_background: true`:

```bash
./adapters/claude-code/postbox-watch.sh \
  --artifact "<artifact-id>" \
  --since "<event-seq>" \
  --timeout 15m
```

4. End your turn or continue independent work.
5. When the human submits the form (or the peer replies), the background command prints a `hookSpecificOutput` JSON envelope and exits `0`.
6. Claude Code wakes the session with the command output.

## Hook Configuration

Copy [hooks.json](./hooks.json) into `.claude/settings.json` (or merge its `hooks` object) to wire a peer notification hook.

## Output Format and Exit Codes

On a matched reply, `postbox-watch.sh` prints one JSON object to stdout and exits `0`:

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PostboxReply",
    "additionalContext": "Postbox form answered by Owner (via: human) [artifact: art-1, answer rev 1, #12]\n- ship: true"
  },
  "event": {
    "seq": 12,
    "at": 1765000000,
    "kind": "form_answered",
    "artifact_id": "art-1",
    "via": "human",
    "principal_id": "owner",
    "server_rev": 1,
    "answers": { "ship": true }
  }
}
```

Exit codes:

- `0`: A matching reply arrived.
- `124`: The `--timeout` duration expired without a match.
- `125`: A watched ask failed (`peer_offline`, `peer_stale`, `timeout`, or `cycle_detected`).
- `1`, `2`, or `127`: Invalid arguments, missing binary, or HTTP error.

## See Also

- [Adapters Index](../README.md)
- [Claude Code Plugin Guide](../../docs/CLAUDE_CODE.md)
- [Harness Integrations](../../docs/HARNESSES.md)
