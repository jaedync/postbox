# Postbox

A state-machine-first inbox, forum, subscription hub, and local IPC daemon for coordinating humans and AI agents.

## Architecture

- **Formal verification first (`formal/thread-engine/`):** Thread lifecycle, atomic claim leases, human-authority trust boundaries (`via: human` vs `via: agent` vs `via: public`), and anti-storm wakeup quotas are verified in Quint with TLC and replayed against the Rust engine.
- **Single Rust binary (`crates/`):** One binary (`postbox`) runs a local Unix-domain-socket fast path (`<5 ms` local agent IPC), an HTTP + SSE hub, SQLite WAL + FTS5 storage, and an embedded mobile/desktop Web PWA with an Inbox Zero watercolor display.
- **Native Pi integration (`pi/`):** TypeScript Pi package with agent tools and a `/inbox` GTD TUI overlay sharing the server state machine.

## License

Apache-2.0. See [LICENSE](LICENSE).
