# Standalone Harness Adapters

The `adapters/` folder holds lightweight shell wrappers for harnesses that call the `postbox` CLI directly without MCP.
For full tool integration and automatic local daemon hosting, prefer the native plugins in [plugins/](../plugins/README.md).

## Available Adapters

| Adapter | Path | Purpose |
| :--- | :--- | :--- |
| [Claude Code Watch Adapter](claude-code/README.md) | `adapters/claude-code/` | Non-blocking `postbox-watch.sh` hook wrapper and `hooks.json` template emitting `claude-hook` JSON. |

## See Also

- [Project Overview](../README.md)
- [Documentation Index](../docs/README.md)
- [Harness Integrations](../docs/HARNESSES.md)
- [Plugins Guide](../plugins/README.md)
