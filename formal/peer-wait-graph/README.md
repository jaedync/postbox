# Peer wait graph verification

An agent ask opens a directed wait edge from the asker to the target. A cycle can block all peers in the ring.
A reply, cancellation, route removal, or failure must remove one edge and notify the correct waiter.

At `e521184`, eleven of the twelve safety invariants hold on the live implementation.
Fixes for F2, F3, F4, and F5 are active in the server and covered by regression mutants.
Only F1 stays an open policy variant because existing integration tests expect asks to unknown local peers to queue.

[Quint](peerWaitGraph.qnt) specifies the transitions and lock boundaries. TLC checks every reachable state within each fixture.
The [Rust replay](../../crates/postbox-server/tests/peer_wait_graph_model.rs) checks traces against the production engine and HTTP router.
The exhaustive results apply to the bounded model. They do not prove progress or exhaust all Rust thread schedules.

## Twelve safety checks

The last column gives the [manifest](fv.json) names without the `mutant-` prefix.
Each mutant starts from `at-sync`, `at-sync-return-success`, or `strict-unknown-policy` and must break the named invariant.

| Invariant | Requirement | Model mutants |
|---|---|---|
| `waitGraphAcyclic` | Active edges contain no ring. The oracle enumerates simple rings independently of adjacency counts. | `skip-hop` |
| `noSelfWaitEdge` | The adjacency count for a self-ask stays zero. | `skip-self` |
| `edgeBijection` | Each pending ID has one edge. Each adjacency count equals the number of IDs for that pair. | `collapse-parallel`, `drop-both`, `leak-edge`, `release-before-cancel`, `release-before-replied` |
| `terminalAskImmutable` | A terminal record keeps its phase, payload, and time until eviction. The record has no edge. | `allow-reuse` |
| `terminalHistoryBounded` | The terminal FIFO contains each retained terminal ID once. Its cap protects pending records from eviction. | `allow-reuse-fifo`, `uncapped-history`, `wrong-victim` |
| `sweepClearsStaleOrOfflineTargets` | After a sweep, no pending ask targets a stale, offline, or removed peer. | `ignore-stale`, `ignore-offline`, `removed-route` |
| `validResponderOnly` | The target owner or a human can reply. A wrong agent gets a refusal without a state change. | `foreign-reply` |
| `handleTableConsistent` | Active peers and traffic keep their handles. Cleanup uses the database age. Revival resets presence and the heartbeat clock. | `prune-referenced`, `prune-early` |
| `deadlineAndReason` | Deadlines are positive and bounded. At a sweep, expiry takes priority over peer failure. | `late-deadline`, `uncapped-timeout` |
| `waiterConservation` | Only pending asks hold senders. Each transition from pending to terminal sends one resolution. | `skip-notification`, `release-before-cancel-wake` |
| `targetRouting` | Known routes select the correct transport. Inbound replies use a separate return route. Strict mode rejects unknown targets. | `local-remote`, `stuck-forward` |
| `checkBeforeWait` | Admission to a stale or offline target exposes no temporary wait edge. | `late-presence` |

## Open policy variant at `38a1620`

Source references start at `crates/postbox-server/src/` unless specified.
The [API guide](../../docs/API.md) allows unregistered local targets to queue.

### F1: Unknown local targets enter the local queue

1. Start with no registry entry or durable route for `b@node`.
2. Send an ask from `a` to `b@node` with `wait: false`.

`unknown_target_at_sync` gets HTTP 202, a pending record, and one edge.
`federation/state.rs:243-286` and `federation/relay.rs:167-184,622-648` resolve the address to `Unknown`.
`federation/peers.rs:253-288` queues the message locally. Existing integration tests rely on this queuing rule.

The `at-sync-f1-unknown-target` check records this violation of `targetRouting`.
The `strict-unknown-policy` variant sets `REJECT_UNKNOWN = true` and passes all twelve invariants.

## Fixed protocol guarantees at `38a1620`

- **F2 (Removed remote routes):** `federation/peers.rs:1584-1646` removes the route and calls `fail_pending_asks_for_target` (`liveness.rs:664-730`) under `federation.inner`. Pending asks for that address fail immediately with `PeerOffline`, emit `AskFailed`, and drop their edges. Asks to unregistered local peers stay pending.
- **F3 (Retained terminal IDs):** `liveness.rs:362-364` rejects any `ask_id` already present in `inner.asks`, whether pending or terminal. Retained records stay immutable and `terminal_order` keeps one entry per retained ID.
- **F4 (Presence before registration):** `federation/relay.rs:701-782` ticks and checks target presence under `federation.inner` before `register_ask`. Offline and stale targets record an immediate failure via `record_immediate_failure_for_peers` (`liveness.rs:461-511`) without adding a wait edge.
- **F5 (Reserved remote completion):** `federation/relay.rs:1131-1146,1160-1174` holds `federation.inner` across `record_immediate_failure` and `record_remote_replied` before removing `pending_remote_replies`. Both writers (`liveness.rs:412-432,461-495`) return `false` without mutating state if `ask_id` already exists.

## Scope and assumptions

The model uses eleven separate fixtures. TLC explores all enabled orders inside each fixture, not arbitrary combinations across fixtures.

- `Graph` uses four IDs, three peers, and two parallel `AB` asks. `BC` and `CA` complete the possible ring. `Self` checks `AA`.
- `Timers` uses two parallel asks. The clock starts at zero and can jump to 30, 60, 180, or 300 seconds.
- `OfflineGap` and `StaleGap` test unavailable target admission with a reverse `BA` ask. The stale fixture starts at heartbeat age 60.
- `Local` checks the recorded owner, a wrong responder, retained ID reuse, disconnects, revival, and handle cleanup.
- `Missing` has no durable fallback. `Clash` has two peers named `b`. A short address then returns HTTP 409.
- `Remote` uses one configured route and tests route removal. `Inbound` reserves a return route without a local wait.
- `ReturnGap` checks the completion lock boundary. `RETURN_OK` switches from refusal to success.

### Time and storage

- The default timeout is 30,000 ms. The maximum is 300,000 ms. Inputs include 1,001 ms and 300,001 ms (`liveness.rs:21-24,332-343`).
- Local peers become stale at 60 seconds and offline at 180 seconds. Pruning starts at 300 seconds (`federation/peers.rs:28-33,77-107`).
- One sweep takes a snapshot, resolves pending asks, and prunes peers (`liveness.rs:1005-1019`). At 300 seconds the snapshot still holds the offline peer.
- A fast heartbeat can update presence without touching SQLite (`federation/peers.rs:972-980,1044-1051,1200-1202,1243-1247`). Replay translates both clocks separately.
- An offline peer can keep its registry entry at age 240 while its unreferenced handle reaches age 300.
- Traffic protects handles after peer removal (`crates/postbox-store/src/forum.rs:429-480,1130-1204`). Replay checks the cache and SQLite.
  At `08fa6c6`, form receipts also protect handles. The peer fixtures use traffic as their only durable reference.
- The model caps terminal history at two IDs. Replay adds 4,094 unrelated failures to test the real 4,096-entry FIFO (`liveness.rs:28,308-318`).

### Replay and platform

- The replay drives `transition_ask_lifecycle`, `LivenessEngine`, and a separate production `WaitGraph`. It drains a clone to check multiplicity with `has_edge`.
- Rust visits a `HashMap` during a sweep. Replay sorts simultaneous failures by ID. Those fixtures cannot overflow the FIFO.
- The engine drops its lock before sending (`liveness.rs:586-590,649-653,723-727,805-809`). Replay checks each receiver for `Empty`, the resolution, and `Closed`.
- Tokio 1.54.1 consumes the sender once (`sync/oneshot.rs:622-647,871-884,1171-1207`). HTTP asks with `wait: false` drop the receiver (`federation/relay.rs:924-931`).
- The in-process router uses SQLite. Replay checks buffered terminal events from the previous cursor (`events.rs:1118-1127,1212-1265,1940-1945,1976-2014`).
- A loopback HTTP sink holds inbound replies. Replay checks concurrent rejection, HTTP 503 retries, refusal completion, and success (`federation/relay.rs:1108-1206,1283-1324`).

Other operations assume stable routes during dispatch and uninterrupted sweeps. The model excludes other thread interleavings, process failures, capacity pressure, and network delays.
It excludes cross-hub cycles, restart recovery, watcher grace, inbound route expiry, and blocking HTTP timers. The boundary test checks rounding, zero, and timestamp saturation.

## Verification record

At `38a1620`, the manifest defines 29 checks. Four checks pass across all reachable states, one records F1, and 24 mutants break their target invariant.

| TLC variant | Requirement | Distinct states | Depth |
|---|---|---:|---:|
| `at-sync` | Eleven live invariants with a refused return | 24,476 | 15 |
| `at-sync-return-success` | Eleven live invariants with a successful return | 24,476 | 15 |
| `at-sync-f1-unknown-target` | F1 policy variant breaks `targetRouting` | 40 | 2 |
| `strict-unknown-policy` | All twelve invariants with strict unknown rejection | 24,475 | 15 |
| `strict-unknown-policy-return-success` | All twelve invariants on a successful return | 24,475 | 15 |

Quint generated 200 random traces and 23 witnesses from `at-sync` with seed `0x5eed` and at most 16 steps.
Rust matched 3,304 steps in 223 traces across all 17 live actions. This total includes 1,198 read-only inspections.
The replay checks each witness against the final transition, not only its label.

The [mutation runner](code_mutants.py) applies each Rust mutation in a temporary copy and requires passing controls before and after.
Replay mutants must fail inside `replay_quint`. Race mutants must fail inside `federation::relay::race_tests`.

| Group | Rust mutations (`code_mutants.py`) |
|---|---|
| Wait graph and cycles (8) | `skip-self`, `skip-hop`, `collapse-parallel`, `drop-both`, `leak-reply-edge`, `leak-cancel-edge`, `leak-route-edge`, `leak-sweep-edge` |
| Lifecycle and history (6) | `pending-duplicate`, `allow-terminal-reuse`, `no-history-limit`, `wrong-victim`, `wrong-reply`, `retry-terminal` |
| Deadlines and sweeps (6) | `round-down`, `default-timeout`, `uncapped-timeout`, `late-deadline`, `ignore-stale`, `ignore-offline` |
| Wakes and journal events (4) | `skip-notification`, `skip-reply-wake`, `drop-reply-event`, `drop-failure-event` |
| Presence, routing, and auth (9) | `prune-early`, `keep-removed-route-asks`, `lose-remote`, `foreign-reply`, `stuck-forward`, `skip-presence-precheck`, `skip-return-reservation`, `late-stale`, `non-sticky-disconnect` |
| Remote completion guards (4) | `overwrite-immediate-failure`, `overwrite-remote-replied`, `release-before-refusal`, `release-before-replied` |

## Run the checks

The replay and mutation runner use the checked-in traces. Regeneration requires Quint 0.33.1.
Set `FV_MJS` to the path of `fv.mjs` from the `formal-verification` skill. Run each command from the repository root.

```sh
node "$FV_MJS" check formal/peer-wait-graph/fv.json --workers 1
node "$FV_MJS" check formal/peer-wait-graph/fv.json --only at-sync-f1-unknown-target --trace --workers 1
node "$FV_MJS" drift formal/peer-wait-graph/fv.json
node "$FV_MJS" traces formal/peer-wait-graph/fv.json
cargo test --locked --offline -p postbox-server --test peer_wait_graph_model -- --nocapture
cargo clippy --locked --offline -p postbox-server --test peer_wait_graph_model -- -D warnings
python3 formal/peer-wait-graph/code_mutants.py
```

## See Also

- [Formal Verification Models](../README.md)
- [Thread Engine Formal Model](../thread-engine/README.md)
- [Auth and Delivery Formal Model](../auth-toctou/README.md)
- [Architecture](../../docs/ARCHITECTURE.md)
