# Event journal, SSE, and wait verification

The event journal assigns sequence numbers, retains a bounded replay window, and broadcasts live updates to `/api/events` and `/api/wait`.
Each stream must deliver matching events once or report the missing history. An incorrect cursor can hide a reply.

At `9577fbe`, the journal refuses publication at sequence exhaustion. The server reserves an owner slot before it accepts a new HTTP ask watcher.
All 29 invariants hold in the bounded model.

[Quint](eventsSseWait.qnt) specifies the transitions. TLC checks every reachable state in each fixture.
The [Rust replay](../../crates/postbox-server/tests/events_sse_wait_model.rs) compares each trace with the journal, reducer and HTTP handlers.

## Safety checks

The last column lists the [manifest](fv.json) names without the `mutant-` prefix.
Each mutant starts from `at-sync` and must break the named invariant.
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
| `watchedDelivery` | The server delivers a reply for an active watcher-only ask to the waiting caller. | `lose-owner-reply`, `unseen-reply` |
| `recordedOwner` | An immutable recorded peer owner overrides short-name matching after address reassignment. | `ignore-recorded` |
| `validQuery` | Blank or multiple target parameters return HTTP 400. | `accept-multiple`, `accept-blank` |
| `targetExact` | Each target selects its event kinds. Only the thread filter excludes rerouted thread replies by that flag. | `rerouted`, `no-review`, `no-failed`, `wake-digest` |
| `visibility` | The server rejects restricted targets, filters private events and applies `replies_only`. | `omit-private-filter`, `ignore-only` |

## Findings fixed at `9577fbe`

The steps below reproduce both defects at `0349eda`.
Line references point to [events.rs](../../crates/postbox-server/src/events.rs) at `9577fbe` unless they name another file.

### F1: Sequence exhaustion at `u64::MAX`

1. Start the in-memory journal at `u64::MAX - 2` with `EventJournal::with_persistence`.
2. Publish one event to assign `u64::MAX - 1`.
3. Publish two more events.
4. Compare each ID with `head_seq()`.

**At `0349eda`:** `next_seq` saturated at `u64::MAX`, so the three publications issued `MAX - 1`, `MAX`, and `MAX`.
Because `head_seq()` subtracted one from `next_seq`, it stayed at `MAX - 1`.
The first `MAX` broke `headAgrees`, and the second broke `strictlyIncreasing`.
A reader that deduplicates by ID could omit the repeated event.

**Fix:** Under `publish_gate`, `publish_recorded` rejects publication if `next_seq` equals `0` or `u64::MAX` (lines 1821-1829).
The check occurs before persistence, ring insertion and broadcast.
`publish` returns the unpublished input with `seq == 0`, and `try_publish` returns `None` (lines 1589-1597).
`EventJournal::build` stores `0` in `next_seq` if `initial_head_seq` equals `u64::MAX` (line 1301).
`JournalInner::head_seq` maps `0` back to `u64::MAX`, and `missed_after` uses `head_seq()` for an empty ring (lines 754-764).
Normal SQLite startup reads an `i64` (`crates/postbox-store/src/lib.rs:890-900`), so synthetic heads test this boundary.

`sequence_exhaustion_at_sync` checks live delivery and replay after two refusals. The restored-head test also checks the counter (lines 3364-3387).
In [eventsSseWait.qnt](eventsSseWait.qnt), `SAFE_SEQUENCE = true` matches this guard (lines 29 and 145-153).
The `witnessCeiling` trace ends in `Exhausted` after one publication.

### F2: Watcher-only wait at owner capacity

1. Open and cancel waits for 2,047 distinct ask IDs. Each cancellation clears the active key and keeps the owner record.
2. Open and cancel one more wait (`detach`). The owner table now holds 2,048 records.
3. Open an agent wait for a new ask without recorded participants (`admit`).
4. Send a reply from another peer (`answer`).

**At `0349eda`:** Ask registration accepted the wait without an owner slot, which broke `ownerCoverage`.
The active watcher key allowed the RPC reply (`crates/postbox-server/src/liveness.rs:867-888`), and the journal advanced to sequence 1.
With no owner and no recorded participants, the visibility filter omitted the reply (lines 426-454 and 1755-1781).
The wait returned HTTP 408 with `{"matched":false,"timeout":true,"last_seq":1}`, which broke `watchedDelivery`.
A reconnect from cursor 1 omitted the reply.

**Fix:** `register_ask_watcher` checks the active key limit and reserves ownership before it increases the watcher count (lines 1484-1537 and 1961).
At capacity, `claim_or_refresh_watcher_owner` removes expired entries. An existing owner can still reconnect.
If a new owner needs a slot and none is free, `/api/wait` and `/api/events` return HTTP 429 (lines 2654 and 2894).
The response includes `ask_watcher_limit_exceeded` and `Retry-After: 5` (lines 967-976).
`arm_ask_watcher_grace` also calls `claim_or_refresh_watcher_owner` first and omits grace insertion on failure (lines 2103-2115).

`full_owner_table_at_sync` checks both routes, zero watchers, zero subscribers and unchanged subscription capacity.
The same test confirms that a reconnect for an existing owner (`old0`) gets HTTP 200 at sequence 1.
In [eventsSseWait.qnt](eventsSseWait.qnt), `REQUIRE_OWNER = true` matches this guard (lines 30 and 301-309).
`witnessFullOwner` covers rejection at capacity, and `witnessOwnerSuccess` checks HTTP 200 with one free owner slot.

## Scope and assumptions

TLC explores every enabled order within each of 12 fixtures. The checks cover safety within these bounds, not progress or arbitrary Rust schedules.

- `Stream`, `Poll` and `Deadline` use four publications at most, two replay slots and two live slots. The subscription and the snapshot share one lock.
- Seven cursor modes cover an omitted cursor, zero, the head, an ahead cursor, two header cases and the previous ID.
- A gap starts when the oldest retained ID exceeds the cursor plus one. For an empty ring, the missed count covers all IDs after the cursor through the head.
- A reset sets the SSE ID to the head. A loss frame reports `missed` without setting an ID.
- `Stream` continues after replay. `Poll` stops at the first match. `Deadline` checks the 408 response without concurrent writers.
- `Bytes` uses serialized sizes of 8 MiB, 8 MiB plus one byte, and 16 MiB plus one byte. Ordinary small events count as one unit.
- A single event above 16 MiB clears the ring. The live broadcast still carries the event (lines 781-818 and 1920-1930).
- `Ceiling` maps 6 to `u64::MAX`. The replay uses the actual maximum.
- `Filters` checks ten events, seven queries, four caller roles and both values of `replies_only`. `Recorded` changes the peer owner after publication.
- `Machine` checks the independent wait reducer across six phases and six inputs. The HTTP loops use their own control flow.
- `Slots` uses six handles, three principals and two ask IDs. It permits three slots, two per principal and one distinct active ask.
- `Grace` and `Expiry` check cleanup on a winning reply and after 30 seconds. `Owners` starts with one free entry inside the 330-second owner lifetime.

### Platform and replay

- Rust uses the Axum router and in-memory SQLite. Authentication and lease reads run synchronously (`lib.rs:289-312,317-341`).
- The replay measures remaining capacity with pending waits. It checks HTTP 429, the reason, `Retry-After: 5` and capacity after cancellation.
- Tokio 1.54.1 creates a receiver at the current tail (`sync/broadcast.rs:953-971`). A send advances that tail (lines 660-695).
- After lag, the subscriber takes another snapshot and rejoins the channel (`sync/broadcast.rs:1334-1354,1424-1427` and `events.rs:1142-1156`).
- Rust checks the raw replay response at the current head. This exposes duplicate IDs before the stream removes them.
- Each drain consumes ready items without an intervening writer. A hub frame follows the journal frames in the biased select (lines 2953-3023).
- The SSE task releases the guard after the response channel closes (lines 2922-2923 and 2956, `sync/mpsc/bounded.rs:862-864`).
- Rust checks the full 2,048-key registry separately. It also checks lossless recovery from 32 live slots with 2,048 retained events, then one eviction.
- The expiry trace uses the real 30-second grace period alongside the other traces. The server uses `std::time::Instant` (lines 1431, 1454 and 2116).

The model excludes database recovery, earlier form answers, purges, multiple hubs, token revocation and owner TTL expiry.
It also excludes pagination, grace-table pressure, heartbeat frames and interleavings inside admission or guard cleanup.

## Verification record

At `9577fbe`, the [manifest](fv.json) defines 49 TLC checks for Quint `0.33.1`: `at-sync` and 48 model mutants.
TLC verified all 29 invariants at `at-sync` in 16,099 distinct states at depth 10.
All 48 mutant checks broke their target invariants. They used 46 distinct changes.

| Regression check | Invariant | Distinct states | Depth |
|---|---|---:|---:|
| `mutant-stale-head` | `headAgrees` | 130 | 3 |
| `mutant-reuse-last` | `strictlyIncreasing` | 297 | 4 |
| `mutant-admit-without-owner` | `ownerCoverage` | 127 | 3 |
| `mutant-unseen-reply` | `watchedDelivery` | 294 | 4 |
| `mutant-stale-grace` | `graceLifecycle` | 296 | 4 |

Quint generated 200 random walks and 38 named witnesses from `at-sync` with seed `0x5eed` and up to 12 steps per walk.
Rust replayed 2,586 steps in 238 traces, including 864 inspections.
The named witnesses cover all 20 actions after initialization.

The [mutation runner](code_mutants.py) defines 53 isolated Rust mutations in `events.rs` inside a temporary workspace copy.
All 53 mutations produced `MISMATCH:` in `replay_quint`. The original source passed both control runs.
The `stale-grace` mutant disables both expiry checks (lines 1433 and 1459). Either check alone removes expired grace.
The `witnessExpiry` trace detected the stale entry after the 30-second deadline.

| Group | Rust mutations (`code_mutants.py`) |
|---|---|
| Filters and visibility (11) | `blank`, `multiple`, `reroute`, `artifact`, `ask`, `peer`, `wake`, `recorded-owner`, `private-kind`, `replies-only`, `owner-reply` |
| Reducer and retention (9) | `cancel`, `stale`, `timeout-phase`, `gap`, `inclusive`, `count-cap`, `byte-cap`, `early-eviction`, `oversize` |
| Slots, watchers, and grace (14) | `leak-slot`, `leak-principal`, `drop-both`, `leak-watcher`, `per-cap`, `global-cap`, `prune-active`, `owner-space`, `admit-without-owner`, `stale-grace`, `retain-grace`, `overwrite`, `watcher-cap`, `release-live-sse` |
| Sequence, broadcast, and lag (9) | `skip-live`, `lag-recovery`, `ignore-lag`, `reuse-last`, `skip-seq`, `broadcast`, `equal-reset`, `initial-head`, `live-cursor` |
| Wait and SSE framing (10) | `header`, `no-grace`, `timeout-zero`, `wait-reset`, `wait-gap`, `stream-cursor`, `sse-id`, `sse-gap`, `sse-reset`, `short-sse` |

## Run the checks

Rust reads the [trace archive](traces.itf.jsonl.gz) directly. Use Quint 0.33.1 to generate a new archive.
The recorded run used one TLC worker and a separate loopback endpoint. The JVM options set the heap limit to 2 GiB.
The commands below use the runner defaults for the endpoint and heap.
Set `FV_MJS` to the path of `fv.mjs` from the `formal-verification` skill.
Run each command from the repository root.

```sh
node "$FV_MJS" check formal/events-sse-wait/fv.json --workers 1
node "$FV_MJS" check formal/events-sse-wait/fv.json --only mutant-stale-head --trace --workers 1
node "$FV_MJS" check formal/events-sse-wait/fv.json --only mutant-unseen-reply --trace --workers 1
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
