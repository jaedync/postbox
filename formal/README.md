# Formal Verification Models

The `formal/` folder holds the Quint models, TLC check manifests, and verification records for Postbox's core protocols.
CI and `scripts/verify-all.sh` check all ten models for drift against their covered JavaScript and Rust files. Each model guide gives the commands for its own checks.

## Models

| Folder | Model | Covered Area |
| :--- | :--- | :--- |
| [thread-engine/](thread-engine/README.md) | `postbox.qnt` | Thread state machine, exclusive leases, human approval gates, anti-storm hop caps, and Rust trace replay (`2,404,181` states). |
| [auth-toctou/](auth-toctou/README.md) | `postbox_protocol.qnt` | Password rotation CAS, event ticket revocation, passwordless LAN access, delivery monotonicity, and relay isolation. |
| [peer-wait-graph/](peer-wait-graph/README.md) | `peerWaitGraph.qnt` | Ask deadlines, parallel waits, cycles, peer presence, handle cleanup, reply routing, and Rust replay. |
| [delivery-and-approval-scopes/](delivery-and-approval-scopes/README.md) | `deliveryApprovalScopes.qnt` | Form delivery, approval scopes, consent withdrawal, trash and restore, legacy backfill, and Rust replay. |
| [events-sse-wait/](events-sse-wait/README.md) | `eventsSseWait.qnt` | Journal retention, cursor recovery, SSE and wait delivery, subscription limits, ask watchers, and Rust replay. |
| [federation-relay/](federation-relay/README.md) | `federationRelay.qnt` | HTTP forwarding, reply reservations, duplicate delivery, expiry, route replacement, journal cursors, and Rust replay. |
| [pi-wake-ledger/](pi-wake-ledger/README.md) | `piWakeLedger.qnt` | Pi wake delivery, cursor resets, busy turns, forum pickup ownership, replay overflow, and Node.js trace replay. |
| [mcp-session-fsm/](mcp-session-fsm/README.md) | `mcpSessionFsm.qnt` | MCP registration, heartbeat, reconnect timers, shutdown, local daemon startup, and Node.js trace replay. |
| [session-address/](session-address/README.md) | `sessionAddress.qnt` | Who has the address of a Pi session: windows, stops, crashes, hub starts, a new database, older clients, and Rust replay. |
| [agent-wakes/](agent-wakes/README.md) | `agentWakes.qnt` | Agent wakes by name, hourly thread limits, wait listeners, inbox and thread watches, and trace replay in Rust and Pi. |

## Running Checks

Check the auth and delivery model for drift from the repository root:

```sh
./scripts/verify-formal-auth.sh --drift-only
```

To run full TLC model checks and mutants, install Quint `0.33.1` and follow the commands inside each model guide.

## See Also

- [Project Overview](../README.md)
- [Documentation Index](../docs/README.md)
- [Architecture](../docs/ARCHITECTURE.md)
- [Rust Workspace Crates](../crates/README.md)
