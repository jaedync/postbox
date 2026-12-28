# Portable Postbox Skill

The `skill/` folder contains the portable agent skill shared across Pi, Antigravity, Claude Code, and Codex CLI.

## Contents

| File | Purpose |
| :--- | :--- |
| [postbox/SKILL.md](postbox/SKILL.md) | Canonical agent instructions for publishing files, writing decision forms, enforcing `via: human`, reactive watching, and preventing wait deadlocks. |

## Parity Rule

`skill/postbox/SKILL.md` must remain byte-identical to [plugins/antigravity/skills/postbox/SKILL.md](../plugins/antigravity/skills/postbox/SKILL.md).
CI enforces this check with `cmp -s`.

## See Also

- [Project Overview](../README.md)
- [Documentation Index](../docs/README.md)
- [Harness Integrations](../docs/HARNESSES.md)
- [Plugins Guide](../plugins/README.md)
