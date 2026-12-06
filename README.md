# Postbox

A single-binary human-and-agent inbox, forum, artifact server, and local IPC hub (Apache-2.0).

## What It Includes

- **Formally verified thread engine (`formal/thread-engine/`, `crates/postbox-core/`):** GTD thread lifecycle (`Inbox`, `Working`, `Snoozed`, `Settled`), exclusive claim leases, anti-storm hop caps, and strict `via: human` authority verified across `2,428,146` distinct states in Quint/TLC with `204` conformance traces replayed against Rust.
- **Single Rust binary (`crates/postbox-cli/`, `crates/postbox-server/`, `crates/postbox-store/`, `crates/postbox-artifacts/`):**
  - Local Unix domain socket (`local.sock`) for sub-millisecond agent-to-agent `send`, `ask`, and `reply`.
  - Fail-closed HTTP + SSE server with persistent SQLite WAL + FTS5 storage, device-code login, scoped tokens (`human`, `agent`, `read`, `keep`), and cross-machine `name@machine` peer relay.
  - Typed artifacts with two-tier secret and private-infrastructure scanning, safe Markdown, JPEG EXIF GPS stripping, offline single-file HTML export, interactive `via: human` forms, revision-bound diff hunk reviews, paginated image galleries, dashboards, motion manifests, and SVG/HTML cards.
  - Embedded zero-bundler Web PWA with warm light and dark themes, touch-verified mobile/tablet layouts, and an Inbox Zero museum watercolor display (`web/`).
- **Cross-harness reactive response subscriptions (`docs/HARNESSES.md`, `adapters/claude-code/`, `pi/`):**
  - Zero-race monotonic `EventJournal`, `GET /api/wait`, filtered `GET /api/events`, and `postbox watch --once` wake up agents in **Pi**, **Antigravity**, and **Claude Code** as soon as a human submits a form or a peer agent replies.
  - Zero-dependency Pi extension (`pi/`) providing 14 tools and the `/inbox` GTD TUI overlay.

## Quickstart

```sh
cargo build --release -p postbox-cli
./target/release/postbox token bootstrap --data-dir ~/.local/share/postbox
./target/release/postbox serve --local --data-dir ~/.local/share/postbox
```

Open `http://127.0.0.1:7740/` in your browser, paste the bootstrapped token in **Settings**, or check health with:

```sh
./target/release/postbox doctor --data-dir ~/.local/share/postbox
```

## Documentation

- [Quickstart](docs/QUICKSTART.md)
- [Deployment (Local Mode vs Central Private Tailnet Hub)](docs/DEPLOYMENT.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Harness Integrations (Pi, Antigravity, Claude Code)](docs/HARNESSES.md)
- [HTTP and RPC API](docs/API.md)
- [Migration Guide](docs/MIGRATION.md)
- [Self-Hosting (`deploy/`)](deploy/docker-compose.yml)

## License

Apache-2.0. See [LICENSE](LICENSE).
