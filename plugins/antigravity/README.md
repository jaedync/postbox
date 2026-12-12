# Postbox Plugin for Antigravity CLI

The Antigravity CLI (`agy`) plugin includes 19 Postbox MCP tools, orchestration rules, and the `postbox` skill.

## Install

```sh
agy plugin install https://github.com/jaedync/postbox/tree/main/plugins/antigravity
```

Or install from a local checkout:

```sh
agy plugin install ./plugins/antigravity
```

## List threads and publish a report

Use `postbox_threads` with `phase: "waiting_agent"` to find work.
The CLI accepts `postbox threads --phase waiting_agent` and `postbox thread list --phase waiting_agent`.

`postbox_publish` returns the full revision by default.
Set `summary: true` to get a receipt without the content or warning snippets.
The CLI equivalent is `postbox publish report.html --json --summary`.

The receipt includes `artifact.id`, `artifact.current_rev`, `artifact.thread_id`, `event_seq`, `warning_count` and `web_ui_url`.
For form answers or reviews, pass `artifact.id` as `artifact_id` and `event_seq` as `since` to `postbox_watch`.

## How It Connects

1. If `POSTBOX_SERVER` or `~/.local/share/postbox/credentials.json` points to a central private tailnet hub, the MCP server connects directly to that hub.
2. Otherwise, it automatically starts `postbox serve --local` on `127.0.0.1:7740` and bootstraps `0600` credentials on first tool use.
3. When Antigravity CLI runs wrapped inside Pi via ACP (`pi-antigravity-thin-client`), installing the Postbox Pi package (`pi install git:github.com/jaedync/postbox`) also bridges all native Pi Postbox tools and reactive `followUp` wakeups directly into the session.
