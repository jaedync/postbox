# Rust Workspace Crates

The `crates/` folder contains the five Rust workspace crates that compile into the single `postbox` binary.
See [Architecture](../docs/ARCHITECTURE.md) for the runtime design and [Project Overview](../README.md) for build steps.

## Crate Map

| Crate | Path | Responsibility |
| :--- | :--- | :--- |
| `postbox-core` | `crates/postbox-core/` | Formally verified closed-enum thread state machine, lease rules, and JSON-RPC types. |
| `postbox-artifacts` | `crates/postbox-artifacts/` | Bundle path checks, two-tier streaming secret scanner, Markdown/form/diff/gallery logic, and EXIF stripping. |
| `postbox-store` | `crates/postbox-store/` | SQLite WAL storage, FTS5 search index, delivery receipts, auth settings, and 30-day Trash. |
| `postbox-server` | `crates/postbox-server/` | Axum HTTP and SSE hub, Unix socket broker, federation relay, blob storage, and embedded Web PWA assets. |
| `postbox-cli` | `crates/postbox-cli/` | Single-binary CLI (`serve`, `publish`, `watch`, `login`, `approve`, `token`, `password`, `thread`, `trash`, `backup`, `doctor`). |

## Verification

Run workspace lints, unit tests, and integration tests from the repository root:

```sh
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

Changes to `crates/postbox-core` transitions must stay synchronized with the Quint models in [formal/](../formal/README.md).

## See Also

- [Documentation Index](../docs/README.md)
- [Architecture](../docs/ARCHITECTURE.md)
- [Formal Verification Records](../formal/README.md)
