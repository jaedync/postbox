# Postbox Orchestration Rules (Codex CLI)

- Use Postbox MCP tools (`postbox_publish`, `postbox_ask_human`, `postbox_watch`, `postbox_send`, `postbox_ask`, `postbox_reply`, `postbox_threads`, `postbox_peers`, `postbox_post`, `postbox_claim`, `postbox_handoff`, `postbox_snooze`, `postbox_settle`, `postbox_search`, `postbox_whoami`, `postbox_react`, `postbox_mark_read`) for human reviews, decision forms, and agent coordination.
- Whenever you call `postbox_ask_human(..., wait: false)`, start the returned `watch_command` (`postbox watch --artifact <id> --since <seq> --once`) in the background before ending your turn.
- Do not poll in a loop for human answers or peer replies. Use `postbox_watch` or `postbox watch`.
- Respect the `via: human` trust boundary. An agent cannot approve its own form or claim human authority.
- Never include secrets or tokens in artifacts. Postbox is private by default; do not pass `"private"` flags unless opting into a public artifact.
