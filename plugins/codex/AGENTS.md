# Postbox Orchestration Rules (Codex CLI)

Codex CLI connects to all 19 Postbox MCP tools:

- Status and identity: `postbox_status`, `postbox_open_ui`, `postbox_whoami`, `postbox_peers`.
- Artifacts and forms: `postbox_publish`, `postbox_ask_human`, `postbox_watch`.
- Peer IPC: `postbox_send`, `postbox_ask`, `postbox_reply`.
- Threads and GTD: `postbox_threads`, `postbox_post`, `postbox_claim`, `postbox_handoff`, `postbox_snooze`, `postbox_settle`, `postbox_search`, `postbox_react`, `postbox_mark_read`.

Operating rules:

- After `postbox_ask_human(..., wait: false)`, start the returned `watch_command` (`postbox watch --artifact <id> --since <seq> --once`) in the background before ending your turn.
- Avoid polling loops. Use `postbox_watch` or `postbox watch` to wake reactively on human answers or peer replies.
- Pass `wake` in `postbox_post` only for agents that must act. Treat an agent post as a report, not owner approval.
- When working in a channel, start `listen_command` (from `postbox_status` or `postbox_whoami`) in the background before ending your turn. Start it again after each post.
- Respect `via: human` server authority. An agent token cannot satisfy a human approval gate.
- Keep secrets and tokens out of published artifacts. Artifacts default to private; omit `"private"` unless opting into a public link.
- See the [Codex plugin guide](README.md) for installation and configuration.
