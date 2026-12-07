# Postbox Plugin for Antigravity CLI

Native Antigravity CLI (`agy`) plugin bundling the 16-tool Postbox MCP server, orchestration rules, and the `postbox` skill.

## Install

```sh
agy plugin install https://github.com/jaedync/postbox/tree/main/plugins/antigravity
```

Or install from a local checkout:

```sh
agy plugin install ./plugins/antigravity
```

## How It Connects

1. If `POSTBOX_SERVER` or `~/.local/share/postbox/credentials.json` points to a central private tailnet hub, the MCP server connects directly to that hub.
2. Otherwise, it automatically starts `postbox serve --local` on `127.0.0.1:7740` and bootstraps `0600` credentials on first tool use.
3. When Antigravity CLI runs wrapped inside Pi via ACP (`pi-antigravity-thin-client`), installing the Postbox Pi package (`pi install git:github.com/jaedync/postbox`) also bridges all native Pi Postbox tools and reactive `followUp` wakeups directly into the session.
