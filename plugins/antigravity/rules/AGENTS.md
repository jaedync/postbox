# Postbox Orchestration Rules (Antigravity CLI)

- Use Postbox MCP tools (`postbox_publish`, `postbox_ask_human`, `postbox_watch`, `postbox_send`, `postbox_ask`, `postbox_reply`, `postbox_threads`, `postbox_peers`, `postbox_post`, `postbox_claim`, `postbox_handoff`, `postbox_snooze`, `postbox_settle`, `postbox_search`) for human-in-the-loop reviews, decision forms, and cross-session agent coordination.
- Whenever you call `postbox_ask_human(..., wait: false)` in Antigravity or Claude Code, IMMEDIATELY start the returned `watch_command` (`postbox watch --artifact <id> --since <seq> --once`) in a background task before you end your turn so human form answers never go undelivered.
- Never poll in a loop waiting for a human form answer or a peer agent reply. Use `postbox_watch` or background `postbox watch` so you wake up reactively.
- For long-lived Herdr sessions that may go idle while waiting, pass `--nudge-herdr <pane-or-agent>` to `postbox watch` so Postbox nudges the target session with a clean summary when a match arrives.
- Respect the `via: human` trust boundary. An agent cannot approve its own form or claim human authority.
- Never include secrets or tokens in artifacts. Postbox is private by default; do not pass `"private"` flags unless opting into a public artifact.
