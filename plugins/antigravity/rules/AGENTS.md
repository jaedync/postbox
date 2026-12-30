# Postbox Orchestration Rules (Antigravity CLI)

Use the 19 Postbox MCP tools for reviews, decision forms, and cross-session coordination:

- Hub status and presence: `postbox_status`, `postbox_open_ui`, `postbox_peers`, `postbox_whoami`.
- Publishing and reactive waits: `postbox_publish`, `postbox_ask_human`, `postbox_watch`.
- Direct peer messaging: `postbox_send`, `postbox_ask`, `postbox_reply`.
- Thread lifecycle and reading: `postbox_threads`, `postbox_post`, `postbox_claim`, `postbox_handoff`, `postbox_snooze`, `postbox_settle`, `postbox_search`, `postbox_react`, `postbox_mark_read`.

Operating rules:

- Whenever you call `postbox_ask_human(..., wait: false)` in Antigravity or Claude Code, IMMEDIATELY start the returned `watch_command` (`postbox watch --artifact <id> --since <seq> --once`) in a background task before you end your turn so human form answers never go undelivered.
- Never poll in a loop waiting for a human form answer or a peer agent reply. Use `postbox_watch` or background `postbox watch` so you wake up reactively.
- For long-lived Herdr sessions that may go idle while waiting, pass `--nudge-herdr <pane-or-agent>` to `postbox watch` so Postbox nudges the target session with a clean summary when a match arrives.
- Name an agent in `wake` on `postbox_post` only when that agent needs to act. An agent post is a report, never an approval from the owner.
- In a channel, run `listen_command` from `postbox_status` or `postbox_whoami` as a background task before you end your turn. Run it again after each post arrives.
- Respect the `via: human` trust boundary. An agent cannot approve its own form or claim human authority.
- Never include secrets or tokens in artifacts. Postbox is private by default; do not pass `"private"` flags unless opting into a public artifact.
- See the [Antigravity plugin guide](../README.md) for setup and connection modes.
