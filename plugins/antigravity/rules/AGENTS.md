# Postbox Orchestration Rules (Antigravity CLI)

- Use Postbox MCP tools (`postbox_publish`, `postbox_ask_human`, `postbox_watch`, `postbox_send`, `postbox_ask`, `postbox_reply`, `postbox_threads`, `postbox_peers`, `postbox_post`, `postbox_claim`, `postbox_handoff`, `postbox_snooze`, `postbox_settle`, `postbox_search`) for human-in-the-loop reviews, decision forms, and cross-session agent coordination.
- Never poll in a loop waiting for a human form answer or a peer agent reply. Use `postbox_watch` (or run `postbox watch --artifact <id> --since <seq> --once` in a background task) so you wake up reactively.
- Respect the `via: human` trust boundary. An agent cannot approve its own form or claim human authority.
- Never include secrets or private host names in public artifacts. Set `private: true` for private operational reports.
