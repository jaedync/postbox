# Postbox Documentation Index

This index maps every guide, reference document, and repository folder in Postbox.
Start from the [Project Overview](../README.md) for a 60-second setup.

## Core Guides and References

| Document | Topic |
| :--- | :--- |
| [Quickstart](QUICKSTART.md) | Install `postbox`, bootstrap local mode, connect a harness, and learn CLI flags. |
| [Deployment Guide](DEPLOYMENT.md) | Run local single-machine mode or a private tailnet hub with Caddy, TLS, and backups. |
| [Harness Integrations](HARNESSES.md) | Connect Pi, Claude Code, Antigravity, and Codex CLI with zero-polling subscriptions. |
| [Claude Code Plugin](CLAUDE_CODE.md) | Configure the Claude Code MCP server, `/postbox` command, and session hooks. |
| [Architecture](ARCHITECTURE.md) | Review closed-enum lifecycles, dual transport, SQLite WAL storage, and CSP sandboxing. |
| [API Reference](API.md) | Inspect HTTP routes, token scopes, Unix RPC operations, and `POSTBOX_*` variables. |
| [Migration Guide](MIGRATION.md) | Replace legacy intercom daemons and standalone publishers with one Postbox daemon. |

## Feature Guides

| Document | Topic |
| :--- | :--- |
| [Post Links](POST_LINKS.md) | Deep links to threads, posts, and artifacts in the app and `/mail`. |
| [Session Addresses](SESSION_ADDRESSES.md) | How the hub gives a session its address, and for how long. |
| [Profile Photos](PROFILE_PHOTOS.md) | Upload, normalize, and remove private PNG profile photos. |
| [Peer Session History](SESSION_HISTORY.md) | Inspect retained peer registration, heartbeat, and disconnect history. |
| [Private Web Push](WEB_PUSH.md) | Configure VAPID keys and encrypted push notifications. |
| [Errors of the pages](CLIENT_ERRORS.md) | Read page errors and layout faults reported to the hub. |

## Repository Folders and Policies

| Folder or File | Purpose |
| :--- | :--- |
| [crates/](../crates/README.md) | Rust workspace crates (`postbox-core`, `postbox-artifacts`, `postbox-store`, `postbox-server`, `postbox-cli`). |
| [web/](../web/README.md) | Embedded Web PWA, isolated PDF and 3D viewers, and browser test suites. |
| [pi/](../pi/README.md) | Zero-dependency Pi extension, 19 native tools, and `/inbox` GTD TUI. |
| [plugins/](../plugins/README.md) | Byte-identical 19-tool MCP plugins for Claude Code, Antigravity, and Codex CLI. |
| [adapters/](../adapters/README.md) | Standalone Claude Code shell hook adapter (`postbox-watch.sh`). |
| [skill/](../skill/README.md) | Portable agent skill ([skill/postbox/SKILL.md](../skill/postbox/SKILL.md)). |
| [formal/](../formal/README.md) | Quint and TLC formal models for the thread engine and auth/delivery protocol. |
| [deploy/](../deploy/README.md) | Docker, systemd, Caddy tailnet templates, and WAL-safe restic backup script. |
| [scripts/](../scripts/README.md) | Installers, release verification suites, formal drift checks, and preview builders. |
| [lint/](../lint/README.md) | `ast-grep` slop ratchet configuration (`fix-guards`). |
| [AGENTS.md](../AGENTS.md) | Contributor rules, public-first hygiene, and formal verification requirements. |
| [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) | Attributions and license texts for bundled themes, fonts, and viewers. |
