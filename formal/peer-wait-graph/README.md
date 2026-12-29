# Peer wait graph verification

An agent ask opens a directed wait edge from the asker to the target. A cycle can block all peers in the ring.
A reply, cancellation or failure must remove exactly one edge and notify the correct waiter.

At `f72615a`, the most serious failure involves a remote reply and a new local ask with the same ID.
Both remote completion paths can drop the new sender and leave an edge after the deadline. See F5 below.

[Quint](peerWaitGraph.qnt) specifies the transitions and lock boundaries. TLC checks every reachable state within each fixture.
The [Rust replay](../../crates/postbox-server/tests/peer_wait_graph_model.rs) checks examples against the production engine and HTTP handlers.
The exhaustive results apply to the bounded model. They do not prove progress or exhaust all Rust schedules.

## Twelve safety checks

The last column gives the [manifest](fv.json) names without the `mutant-` prefix. Each change starts from `fixed` and must violate the named invariant.

| Invariant | Requirement | Model mutants |
|---|---|---|
| `waitGraphAcyclic` | The active edges contain no ring. The check enumerates simple rings independently of adjacency counts. | `skip-hop` |
| `noSelfWaitEdge` | The adjacency count for a self-ask stays zero. | `skip-self` |
| `edgeBijection` | Each pending ID has one edge. Each adjacency count equals the number of IDs for that pair. | `collapse-parallel`, `drop-both`, `leak-edge`, `release-before-cancel` |
| `terminalAskImmutable` | A terminal record keeps its phase, payload and time until eviction. The record has no edge. | `allow-reuse` |
| `terminalHistoryBounded` | The terminal FIFO contains each retained terminal ID once. Its cap protects pending records from eviction. | `uncapped-history`, `wrong-victim` |
| `sweepClearsStaleOrOfflineTargets` | After a sweep, no pending ask targets a stale, offline or removed peer. | `ignore-stale`, `ignore-offline` |
| `validResponderOnly` | The target owner or a human can reply. A wrong agent gets a refusal without a state change. | `foreign-reply` |
| `handleTableConsistent` | Active peers and traffic keep their handles. Cleanup uses the database age. Revival resets presence and the heartbeat clock. | `prune-referenced`, `prune-early` |
| `deadlineAndReason` | Deadlines are positive and bounded. At a sweep, expiry takes priority over peer failure. | `late-deadline`, `uncapped-timeout` |
| `waiterConservation` | Only pending asks hold senders. Each transition from pending to terminal sends one resolution. | `skip-notification` |
| `targetRouting` | Known routes select the correct transport. Unknown targets fail. Inbound replies use a separate return route. | `local-remote`, `stuck-forward` |
| `checkBeforeWait` | Admission to a stale or offline target exposes no temporary wait edge. | `late-presence` |

## Findings at `f72615a`

Source references start at `crates/postbox-server/src/` unless specified. F1 and F2 compare the implementation with a strict routing policy.
The [API guide](../../docs/API.md) does not require both policies. All five proposed changes apply only to model variants.

### F1: Unknown targets enter the local queue

1. Start with no registry entry or durable route for `b@node`.
2. Send an ask from `a` to `b@node` with `wait: false`.

`unknown_target_at_sync` got HTTP 202, a pending record and one edge. A misspelled address can block a caller until timeout.
`federation/state.rs:241-284` and `federation/relay.rs:165-182,620-646` resolve the address to `Unknown`.
`liveness.rs:799-810` accepts an absent snapshot entry. `federation/peers.rs:252-287` queues the message.

**Proposed rule:** Reject unknown targets before registration. Record `PeerNotFound` and return HTTP 404 (`federation/relay.rs:916-929`).

### F2: A removed remote route leaves a pending ask

1. Register a remote route for `b@node`.
2. Send an ask to `b` with a timeout of 300,001 ms.
3. Delete the route.
4. Sweep after 30 seconds.
5. Sweep at the 300-second deadline.

`removed_route_at_sync` observed the forwarded ask and one active edge after the first sweep. The final sweep returned `Timeout`.
`federation/peers.rs:1583-1623` removes the route. The next snapshot omits it (`federation/state.rs:654-689`).
`liveness.rs:654-676,735-756` keeps an unmatched wait. Callers can wait the full deadline for a removed peer.

**Proposed rule:** Fail waits for a removed route with `PeerOffline` on the next sweep. Distinguish route removal from an unregistered local address.

### F3: The same asker can reuse a terminal ID

1. Register local peer `b@node`.
2. Send an ask from `a` to `b` with ID `q`.
3. Reply as the owner of `b@node`.
4. Submit the same ask again.

`same_asker_at_sync` observed `Replied` and an `ask_replied` event. Step 4 returned HTTP 202 and replaced the reply with `Pending`.
`federation/relay.rs:376-400,669-681` checks ownership. `liveness.rs:362-366,393-409` rejects only pending duplicates.
The FIFO still references `q`. A second completion can append another copy. The guard at `liveness.rs:308-317` protects pending records during eviction.

**Proposed rule:** Reject every ID in `inner.asks`. This protects retained records. A guarantee beyond eviction needs a durable check.

### F4: A temporary edge can block a reverse ask

1. Disconnect `b@node` or let its heartbeat age reach 60 seconds.
2. Register `a -> b@node`.
3. Run `b@node -> a` before the first worker checks presence.
4. Complete the presence check.
5. Retry the reverse wait with a fresh ID.

`federation/relay.rs:689-708` releases the registry lock before the check at lines `745-754`. `liveness.rs:353-410` has already inserted the edge.
`unavailable_target_admission_at_sync` observed `CycleDetected` at step 3. The first waiter then received `PeerOffline`. Step 5 succeeded.
The ordinary offline HTTP request returned 503 with zero remaining edges. The stale fixture checks `PeerStale`.

**Proposed rule:** Check presence under the registry lock before registration. Record an immediate failure without exposing an edge.

### F5: Remote completion can leave an edge without a pending ask

1. Receive an inbound ask with ID `q` for `b@node`.
2. Reply through its return route.
3. Return HTTP 400 or 200 from the remote endpoint.
4. Register a new local ask with ID `q` after route removal but before the terminal write.
5. Complete the terminal write.
6. Sweep at the new deadline.

`federation/forward.rs:535-564,611-649` reserves the inbound ID without a local wait edge.
On refusal, `federation/relay.rs:1056-1063` removes the route before `record_immediate_failure`. On success, lines `1078-1083` do the same before `record_remote_replied`.
A second worker can pass the ID check at `federation/relay.rs:692-705` between those locks.
Both writers replace the new record without removing its edge (`liveness.rs:412-433,464-482`).

`refusal_gap_at_sync` observed `Failed(Cancelled)` and one remaining edge. Both ordinary HTTP controls finished with zero edges.
In the two forced schedules, the receiver returned `Closed` instead of a resolution. Both deadline sweeps returned zero failures and left one edge.
A later reverse ask can encounter a false cycle. Sweeps skip terminal records (`liveness.rs:640-653`).

**Proposed rule:** Reserve the ID through the terminal write on both paths. Prevent either writer from replacing a pending local ask.

## Scope and assumptions

The model uses eleven separate fixtures. TLC explores all enabled orders inside each fixture, not arbitrary combinations across fixtures.

- `Graph` uses four IDs, three peers and two parallel `AB` asks. `BC` and `CA` complete the possible ring. `Self` checks `AA`.
- `Timers` uses two parallel asks. The clock starts at zero and can jump to 30, 60, 180 or 300 seconds.
- `OfflineGap` and `StaleGap` allow a reverse `BA` ask during admission. The stale fixture starts with a heartbeat age of 60 seconds.
- `Local` checks the recorded owner, a wrong responder, a repeated ID, disconnects, revival and handle cleanup.
- `Missing` has no durable fallback. `Clash` has two peers named `b`. A short address then returns HTTP 409.
- `Remote` uses one configured route. `Inbound` reserves a return route without creating a local wait.
- `ReturnGap` starts after route removal. `RETURN_OK` selects success instead of refusal. `RESERVE_RETURN` isolates the reservation change. `FIXED` enables all five proposed rules.

### Time and storage

- The default timeout is 30,000 ms. The maximum is 300,000 ms. Inputs include 1,001 ms and 300,001 ms (`liveness.rs:21-24,332-343`).
- Local peers become stale at 60 seconds and offline at 180 seconds. Pruning starts at 300 seconds (`federation/peers.rs:27-32,76-106`).
- One sweep takes a snapshot, resolves pending asks and then prunes peers (`liveness.rs:897-911`). At 300 seconds the local snapshot still contains the offline peer.
- A fast heartbeat can update presence without touching SQLite (`federation/peers.rs:971-979,1043-1050,1199-1201,1242-1246`). Replay translates the two clocks separately.
- An offline peer can retain its registry entry at age 240 while its unreferenced handle reaches age 300. This cleanup follows the active key rule.
- Traffic protects handles after peer removal (`crates/postbox-store/src/forum.rs:429-446,1125-1173`). The replay checks the cached handle and the SQLite mapping.
- The model caps terminal history at two IDs. Replay adds 4,094 unrelated failures behind the first two terminals. This exercises the real 4,096-entry FIFO (`liveness.rs:28,308-317`).

### Replay and platform

- The replay drives `transition_ask_lifecycle`, `LivenessEngine` and a separate production `WaitGraph`. It removes IDs from a clone to check exact multiplicity with `has_edge`.
- Rust visits a `HashMap` during a sweep. Replay sorts simultaneous failures by ID. Those fixtures cannot overflow the FIFO.
- The engine releases its lock before sending (`liveness.rs:555-562,618-625,693-711`). Replay checks each real receiver for `Empty`, the exact resolution and `Closed`.
- Tokio 1.54.1 consumes the sender once (`sync/oneshot.rs:622-647,871-884,1171-1207`). HTTP asks use `wait: false` and drop the receiver (`federation/relay.rs:849-855`).
- The in-process router uses a real SQLite store. Replay checks buffered terminal events from the previous cursor (`events.rs:1111-1120,1205-1258,1895-1900,1960-1998`).
- A loopback HTTP endpoint holds inbound replies. Replay checks concurrent rejection, a retry after HTTP 503 and successful completion (`federation/relay.rs:1032-1115,1192-1233`).
- [The scratch checks](code_mutants.py) schedule a second registration inside the real handlers at `federation/relay.rs:745,1058,1080`. These checks reproduce lock orders, not scheduler probabilities.

Other operations assume stable routes during dispatch and uninterrupted sweeps. The model excludes other thread interleavings, process failures, capacity pressure and network delays.
It excludes cross-hub cycles, restart recovery, watcher grace, inbound route expiry and blocking HTTP timers. The Rust boundary test checks rounding, zero and timestamp saturation.

## Verification record

The manifest defines 33 checks. Eight source checks require counterexamples for seven distinct invariants. The other five invariants run together.
`reopen-with-reservation` isolates F3 from F5. Each of the 20 model mutants must break its target check.

| TLC variant | Requirement | Distinct states | Depth |
|---|---|---:|---:|
| `at-sync-other` | Five other invariants at the sync commit | 24,636 | 15 |
| `reserve-return` | Edge and waiter checks after the F5 change | 24,632 | 15 |
| `fixed` | All twelve checks with a refused return | 24,514 | 15 |
| `fixed-return-success` | All twelve checks with a successful return | 24,514 | 15 |

Quint generated 200 random traces and 21 witnesses from `at-sync` with seed `0x5eed` and at most 16 steps.
Rust matched 3,304 steps in 221 traces across all 18 actions. This includes 1,521 read-only inspections.
The replay checks each witness against the last transition, not just its label.

The [mutation runner](code_mutants.py) changes one Rust line at a time in a temporary copy. It requires a passing control before and after the mutations.
Only a failure in `replay_quint` counts. Compiler errors, timeouts and the three forced schedules do not count.

| Group | Rust mutations (`code_mutants.py`) |
|---|---|
| Wait graph and cycles (7) | `skip-self`, `skip-hop`, `collapse-parallel`, `drop-both`, `leak-reply-edge`, `leak-cancel-edge`, `leak-sweep-edge` |
| Lifecycle and history (5) | `pending-duplicate`, `no-history-limit`, `wrong-victim`, `wrong-reply`, `retry-terminal` |
| Deadlines and sweeps (6) | `round-down`, `default-timeout`, `uncapped-timeout`, `late-deadline`, `ignore-stale`, `ignore-offline` |
| Wakes and journal events (4) | `skip-notification`, `skip-reply-wake`, `drop-reply-event`, `drop-failure-event` |
| Presence, routing, and auth (6) | `prune-early`, `late-stale`, `non-sticky-disconnect`, `lose-remote`, `foreign-reply`, `stuck-forward` |

## Run the checks

The replay and the mutation runner use the checked-in traces. Regeneration requires Quint 0.33.1.
Set `FV_MJS` to the path of `fv.mjs` from the `formal-verification` skill. Run each command from the repository root.

```sh
node "$FV_MJS" check formal/peer-wait-graph/fv.json --workers 1
node "$FV_MJS" check formal/peer-wait-graph/fv.json --only at-sync-return --trace --workers 1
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
