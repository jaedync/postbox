# Postbox Harness Plugins

The `plugins/` folder holds the three zero-dependency MCP plugins for Claude Code, Antigravity CLI, and OpenAI Codex CLI.
All three plugins share byte-identical copies of `mcp/server.mjs`, `mcp/daemon.mjs`, and `mcp/publish_files.mjs` and expose all 19 MCP tools.

## Bundled Plugins

| Plugin | Folder | Extra Components |
| :--- | :--- | :--- |
| [Claude Code](claude-code/README.md) | `plugins/claude-code/` | [Slash command `/postbox`](claude-code/commands/postbox.md) and non-blocking session hooks. |
| [Antigravity CLI](antigravity/README.md) | `plugins/antigravity/` | [Orchestration rules](antigravity/rules/AGENTS.md) and [bundled skill](antigravity/skills/postbox/SKILL.md). |
| [OpenAI Codex CLI](codex/README.md) | `plugins/codex/` | User-scope installer (`install.sh`), `config.toml.example`, and [orchestration rules](codex/AGENTS.md). |

## Parity Checks

CI verifies that all three plugin MCP copies stay byte-identical and that `plugins/antigravity/skills/postbox/SKILL.md` matches [skill/postbox/SKILL.md](../skill/postbox/SKILL.md).
Run the plugin integration suites with a built `postbox` binary:

```sh
POSTBOX_BIN=./target/debug/postbox node --test plugins/claude-code/test/*.test.mjs
POSTBOX_BIN=./target/debug/postbox node --test plugins/codex/test/*.test.mjs
```

## See Also

- [Project Overview](../README.md)
- [Documentation Index](../docs/README.md)
- [Harness Integrations](../docs/HARNESSES.md)
- [Claude Code Plugin Guide](../docs/CLAUDE_CODE.md)
