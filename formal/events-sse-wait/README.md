# Event journal, SSE, and wait verification

The event journal assigns sequence numbers, retains a bounded replay window, and broadcasts live updates to `/api/events` and `/api/wait`.
Each stream must deliver matching events once or report the missing history. An incorrect cursor can hide a reply.

At `c0876ef`, 25 of 29 invariants hold in the bounded model. Rust reproduces two findings: repeated IDs at sequence exhaustion and missed replies at owner capacity.
The `fixed` model passes all 29 invariants. Both fixes apply only to the model.

[Quint](eventsSseWait.qnt) specifies the transitions. TLC checks every reachable state in each fixture.
The [Rust replay](../../crates/postbox-server/tests/events_sse_wait_model.rs) compares each trace with the journal, reducer and HTTP handlers.

## Safety checks

The last column lists the [manifest](fv.json) names without the `mutant-` prefix.
Each mutant starts from `fixed` and must break the named invariant.
Both F1 mutants (`reuse-last` and `stale-head`) restore the same sequence saturation defect to test `strictlyIncreasing` and `headAgrees` separately.

| Invariant | Requirement | Model mutants |
|---|---|---|
| `monotone` | The journal head equals the total count of published events. | `skip-seq` |
| `countBound` | The retained ring holds at most `CAP` events. | `no-count` |
| `byteBound` | The total serialized size of retained events stays at or below `MAX_REPLAY_BYTES`. | `no-bytes`, `oversize` |
| `suffix` | The ring holds the longest contiguous suffix of recent events within both caps. | `early-eviction` |
| `headAgrees` | `head_seq()` matches the last assigned sequence number. | `stale-head` |
| `strictlyIncreasing` | Consecutive publications receive strictly increasing sequence numbers with no repeat at `u64::MAX`. | `reuse-last` |
| `snapshotExact` | A valid `Last-Event-ID` overrides `since`. The snapshot sets the cursor and queues matching events. | `inclusive`, `ignore-header`, `use-head` |
| `resetExact` | `cursor_reset` is true if and only if the resolved cursor exceeds the initial head. | `reset-equal` |
| `gapExact` | Initial missed count equals the count of evicted events strictly after the resolved cursor. | `gap-off-one` |
| `handoff` | Pending replay items plus live matches equal the independent list of expected events. | `late-listener`, `forget-replay`, `short-sse` |
| `drainExact` | Each drain delivers expected matches in order and reports exact missed counts after lag. | `ignore-lag`, `lose-recovery` |
| `drainCursor` | A drain leaves the cursor at the matched event or the last consumed sequence. | `stale-live-cursor` |
| `timeoutCursor` | A timed-out wait reports the last consumed sequence number. | `timeout-zero` |
| `onceOnly` | Each `/api/wait` call returns at most one matched event and then ends. | `wait-continues` |
| `closedReducer` | `transition_wait_subscription` accepts only legal phase transitions and cancels from any phase. | `stale-match`, `skip-cancel`, `early-timeout` |
| `admissionExact` | Subscription admission returns HTTP 429 on quota or watcher limits and opens when space exists. | `early-cap` |
| `perPrincipal` | Active subscriptions for each principal stay at or below the per-principal limit. | `per-cap` |
| `globalBound` | Total active subscriptions stay at or below the global limit. | `global-cap` |
| `conserved` | Global and per-principal counters equal the active subscription set, including after failed opens. | `leak-principal`, `failed-open` |
| `released` | Single-connection fixtures hold one slot while connected and zero slots after exit. | `leak-slot` |
| `registryBound` | Distinct tracked `ask_id` keys stay at or below `max_ask_watchers`. | `watch-cap` |
| `watcherCounts` | Each `ask_id` reference count matches its active watchers and remains after unrelated prunes. | `overwrite`, `drop-both`, `prune-active` |
| `graceLifecycle` | Reconnect grace stays armed during timeout and clears on terminal reply or deadline expiry. | `skip-grace`, `keep-grace`, `stale-grace` |
| `ownerCoverage` | Entries in `ask_watcher_owners` stay within capacity and cover every active watcher-only ask. | `admit-without-owner` |
| `watchedDelivery` | The server delivers a reply for an active watcher-only ask to the waiting caller. | `lose-owner-reply` |
| `recordedOwner` | An immutable recorded peer owner overrides short-name matching after address reassignment. | `ignore-recorded` |
| `validQuery` | Blank or multiple target parameters return HTTP 400. | `accept-multiple`, `accept-blank` |
| `targetExact` | Each target selects its event kinds. Only the thread filter excludes rerouted thread replies by that flag. | `rerouted`, `no-review`, `no-failed`, `wake-digest` |
| `visibility` | The server rejects restricted targets, filters private events and applies `replies_only`. | `omit-private-filter`, `ignore-only` |

## Open findings at `c0876ef`

References use [events.rs](../../crates/postbox-server/src/events.rs) unless they specify another file.

### F1: Sequence saturation at `u64::MAX`

1. Start the in-memory journal at `u64::MAX - 2`.
2. Publish three events. The IDs are `MAX - 1`, `MAX` and `MAX`.
3. Read `head_seq()` after each publication. It stays at `MAX - 1`.

The first `MAX` breaks `headAgrees`. The second breaks `strictlyIncreasing`. A reader that deduplicates by ID can skip the second event.
At lines 1294 and 1851-1875, `next_seq` saturates. Lines 1364-1368 subtract one to compute the head.
`sequence_exhaustion_at_sync` reproduces the last two publications with `EventJournal::with_persistence`.
Normal SQLite startup reads an `i64` (`crates/postbox-store/src/lib.rs:890-899`). This boundary test uses the public constructor with a synthetic head.

**Model fix:** `REJECT_EXHAUSTION` refuses publication before the next ID would require an unrepresentable successor.

### F2: An accepted wait misses a watcher-only reply

1. Open and cancel waits for 2,047 distinct ask IDs. Each cancellation frees the active key but keeps the owner record.
2. Open and cancel one more wait (`detach`). The owner table now holds 2,048 records.
3. Open an agent wait for a new ask without recorded participants (`admit`).
4. Send a reply from another peer (`answer`).

`full_owner_table_at_sync` confirms that the server registers the watcher and accepts the RPC reply.
The journal advances to 1. The wait returns HTTP 408 with `{"matched":false,"timeout":true,"last_seq":1}`.
A reconnect from that cursor skips the reply.

At lines 1476-1498 and 1943-1950, registration succeeds even when the owner table has no space. This breaks `ownerCoverage`.
The active key permits the reply (`liveness.rs:867-888`). Without an owner or participants, the filter excludes it (lines 426-454 and 1708-1734).
This breaks `watchedDelivery`. The positive control (`witnessOwnerSuccess`) leaves one owner slot free and receives HTTP 200.

**Model fix:** `REQUIRE_OWNER` rejects the wait if the server cannot reserve ownership. The server could return HTTP 429 before it accepts the wait.

## Scope and assumptions

TLC explores every enabled order within each of 12 fixtures. The checks cover safety within these bounds, not progress or arbitrary Rust schedules.

- `Stream`, `Poll` and `Deadline` use four publications at most, two replay slots and two live slots. The subscription and the snapshot share one lock.
- Seven cursor modes cover an omitted cursor, zero, the head, an ahead cursor, two header cases and the previous ID.
- A gap starts when the oldest retained ID exceeds the cursor plus one. An empty ring uses the next ID.
- A reset sets the SSE ID to the head. A loss frame reports `missed` without setting an ID.
- `Stream` continues after replay. `Poll` stops at the first match. `Deadline` checks the 408 response without concurrent writers.
- `Bytes` uses serialized sizes of 8 MiB, 8 MiB plus one byte, and 16 MiB plus one byte. Ordinary small events count as one unit.
- A single event above 16 MiB clears the ring. The live broadcast still carries the event (lines 774-811 and 1875-1885).
- `Ceiling` maps 6 to `u64::MAX`. The replay uses the actual maximum.
- `Filters` checks ten events, seven queries, four caller roles and both values of `replies_only`. `Recorded` changes the peer owner after publication.
- `Machine` checks the independent wait reducer across six phases and six inputs. The HTTP loops use their own control flow.
- `Slots` uses six handles, three principals and two ask IDs. It permits three slots, two per principal and one distinct active ask.
- `Grace` and `Expiry` check cleanup on a winning reply and after 30 seconds. `Owners` starts with one free entry inside the 330-second owner lifetime.

### Platform and replay

- Rust uses the Axum router and in-memory SQLite. Authentication and lease reads run synchronously (`lib.rs:289-312,317-341`).
- The replay measures remaining capacity with pending waits. It checks HTTP 429, the reason, `Retry-After: 5` and capacity after cancellation.
- Tokio 1.54.1 creates a receiver at the current tail (`sync/broadcast.rs:953-971`). A send advances that tail (lines 660-695).
- After lag, the subscriber takes another snapshot and rejoins the channel (`sync/broadcast.rs:1334-1354,1424-1427` and `events.rs:1135-1149`).
- Rust checks the raw replay response at the current head. This exposes duplicate IDs before the stream removes them.
- Each drain consumes ready items without an intervening writer. A hub frame follows the journal frames in the biased select (lines 2934-3004).
- The SSE task releases the guard after the response channel closes (lines 2903-2904 and 2937, `sync/mpsc/bounded.rs:862-864`).
- Rust checks the full 2,048-key registry separately. It also checks lossless recovery from 32 live slots with 2,048 retained events, then one eviction.
- The expiry trace uses the real 30-second grace period alongside the other traces. The server uses `std::time::Instant` (lines 1424, 1447 and 2089).

The model excludes database recovery, earlier form answers, purges, multiple hubs, token revocation and owner TTL expiry.
It also excludes pagination, grace-table pressure, heartbeat frames and interleavings inside admission or guard cleanup.

## Verification record

At `c0876ef`, the [manifest](fv.json) defines 53 TLC checks. Two variants pass. Four checks record F1 and F2. All 47 mutant checks break their target invariant. They use 46 distinct changes.

| TLC variant | Requirement | Distinct states | Depth |
|---|---|---:|---:|
| `at-sync` | 25 invariants at the sync commit | 16,101 | 10 |
| `at-sync-f1-head-agrees` | F1 breaks `headAgrees` | 130 | 3 |
| `at-sync-f1-strictly-increasing` | F1 breaks `strictlyIncreasing` | 297 | 4 |
| `at-sync-f2-owner-coverage` | F2 breaks `ownerCoverage` | 127 | 3 |
| `at-sync-f2-watched-delivery` | F2 breaks `watchedDelivery` | 294 | 4 |
| `fixed` | All 29 invariants with both modeled fixes | 16,099 | 10 |

Quint generated 200 random walks and 38 witnesses with seed `0x5eed` and at most 12 steps per walk.
Rust replayed 2,588 steps in 238 traces, including 861 inspections. The named witnesses cover all 20 actions after initialization.

The [mutation runner](code_mutants.py) defines 50 isolated Rust mutations in `events.rs` inside a temporary workspace copy.
Each change must produce `MISMATCH:` in `replay_quint`. The runner checks the original source before and after the mutations.

| Group | Rust mutations (`code_mutants.py`) |
|---|---|
| Filters and visibility (11) | `blank`, `multiple`, `reroute`, `artifact`, `ask`, `peer`, `wake`, `recorded-owner`, `private-kind`, `replies-only`, `owner-reply` |
| Reducer and retention (9) | `cancel`, `stale`, `timeout-phase`, `gap`, `inclusive`, `count-cap`, `byte-cap`, `early-eviction`, `oversize` |
| Slots, watchers, and grace (12) | `leak-slot`, `leak-principal`, `drop-both`, `leak-watcher`, `per-cap`, `global-cap`, `prune-active`, `owner-space`, `retain-grace`, `overwrite`, `watcher-cap`, `release-live-sse` |
| Sequence, broadcast, and lag (8) | `skip-live`, `lag-recovery`, `ignore-lag`, `skip-seq`, `broadcast`, `equal-reset`, `initial-head`, `live-cursor` |
| Wait and SSE framing (10) | `header`, `no-grace`, `timeout-zero`, `wait-reset`, `wait-gap`, `stream-cursor`, `sse-id`, `sse-gap`, `sse-reset`, `short-sse` |

## Run the checks

Rust reads the [trace archive](traces.itf.jsonl.gz) directly. Use Quint 0.33.1 to generate a new archive.
The recorded run used one TLC worker and a separate loopback endpoint. The JVM options set the heap limit to 2 GiB.
The commands below use the runner defaults for the endpoint and heap.
Set `FV_MJS` to the path of `fv.mjs` from the `formal-verification` skill.
Run each command from the repository root.

```sh
node "$FV_MJS" check formal/events-sse-wait/fv.json --workers 1
node "$FV_MJS" check formal/events-sse-wait/fv.json --only at-sync-f1-head-agrees --trace --workers 1
node "$FV_MJS" check formal/events-sse-wait/fv.json --only at-sync-f2-watched-delivery --trace --workers 1
node "$FV_MJS" drift formal/events-sse-wait/fv.json
node "$FV_MJS" traces formal/events-sse-wait/fv.json
cargo test --locked --offline -p postbox-server --test events_sse_wait_model -- --nocapture
cargo clippy --locked --offline -p postbox-server --test events_sse_wait_model -- -D warnings
python3 formal/events-sse-wait/code_mutants.py
```

## See Also

- [Formal Verification Models](../README.md)
- [Thread Engine Formal Model](../thread-engine/README.md)
- [Auth and Delivery Formal Model](../auth-toctou/README.md)
- [Peer Wait Graph Verification](../peer-wait-graph/README.md)
- [Architecture](../../docs/ARCHITECTURE.md)
