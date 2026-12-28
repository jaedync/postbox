# Lint Rules and Ratchets

The `lint/` folder stores deterministic static-analysis rules and ratchets enforced during verification.

## Rule Sets

| Folder | Purpose |
| :--- | :--- |
| [fix-guards/](fix-guards/README.md) | `ast-grep` slop ratchet configuration (`fixguard.toml`) and locked site counts (`baseline.json`) across Rust, JavaScript, and Python. |

## Running Checks

Execute the ratchet from the repository root:

```sh
fixguard --root .
```

## See Also

- [Project Overview](../README.md)
- [Documentation Index](../docs/README.md)
- [Repository Scripts](../scripts/README.md)
