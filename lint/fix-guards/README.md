# Fix-Guards Slop Ratchet

This folder holds the `ast-grep` ratchet configuration for Postbox.

- `fixguard.toml` lists the enabled `fix-guards` package rules across Rust, JavaScript/TypeScript, and Python, and excludes vendored third-party bundles under `web/viewer/dist/`.
- `baseline.json` records the locked per-rule and per-file site counts and rule hashes.

## Commands

Run from the repository root:

```bash
fixguard --root .
fixguard --test --root .
fixguard --update --root .
```

The ratchet exits `0` when every rule count stays at or below `baseline.json`.
It exits `1` when a change adds a new violation or alters an active rule without updating the baseline.
When a change removes old sites, run `fixguard --update --root .` in the same commit to lock the lower count.

## See Also

- [Lint Rules Index](../README.md)
- [Project Overview](../../README.md)
