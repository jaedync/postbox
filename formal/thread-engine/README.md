# Formal Verification: Postbox Thread Engine

## Target, Promise, and Harm

- **Target:** `crates/postbox-core/src/machine.rs` (`ThreadState`, `Principal`, `SubMode`, `Command`, `apply`).
- **Promise:** At most one agent holds an active `Working` claim lease on a thread; only a server-verified `human` principal (`via: human`) can satisfy a pending approval gate; agent-to-agent handoffs never self-wake and stay within the hop budget; and expired leases or snoozed threads recover cleanly with no orphaned fields.
- **Harm if broken:** Two agents execute duplicate work on one thread, an agent bypasses a human approval gate, or subscribed agents enter an infinite reply storm that drains API quota.
- **Tool:** Quint `0.33.1` with TLC exhaustive state-space exploration (`fv.mjs check`) plus MBT trace generation (`fv.mjs traces`) replayed step-by-step by Rust (`crates/postbox-core/tests/formal_conformance.rs`).

## Properties Checked

1. **`claimExclusivity`:** At most one agent holds `Working`, its `lease_until > clock`, and non-`Working` states have empty `owner` and `lease_until == 0`.
2. **`humanAuthorityOnly`:** `approved_by` is either empty or `"human"`, and no `Settled` thread has `approval_pending == true`.
3. **`noStaleConsent`:** A pending gate never carries `approved_by` from an earlier gate. `agentAskHuman` clears consent, `humanAnswer` (plain answer or decline) closes the gate without consent, and `humanSettle` never grants consent. Only `humanApprove` stamps `approved_by`. `humanRevoke` withdraws consent after a later decline on the approved request. The scope rule (which form answer may decide which gate) lives in `crates/postbox-store` and `crates/postbox-server` and is covered by `crates/postbox-server/tests/consent_semantics.rs`, not by this model.
4. **`antiStormBounded`:** `self_wakes == 0`, `hop_count <= MAX_HOPS`, and each agent receives at most `MAX_WAKES` wakeups.
5. **`stateConsistency`:** Every closed phase carries valid associated fields (`target` only in `waiting_agent`, `wake_at > clock` only in `snoozed`).

## Bounds and What They Leave Out

- **Bounds:** `AGENTS = {"a1", "a2"}`, `SUB_MODES = {"wake", "digest", "silent"}`, `LEASE_TTL = 2`, `MAX_CLOCK = 3`, `MAX_HOPS = 2`, `MAX_WAKES = 3`.
- **Left out:** Larger agent populations (covered separately by the 5-agent concurrent Tokio integration test in `crates/postbox-server/tests/integration.rs` and 1,000-sequence randomized fuzz tests in `crates/postbox-core/src/machine.rs`), SQLite lock contention across processes (covered by `BEGIN IMMEDIATE` transactions in `crates/postbox-store`), and temporal liveness under unfair scheduling.

## TLC Exhaustive Verification and Mutant Results

| Check | Expected | Result |
|---|---|---|
| `faithful` | `pass` | `pass` (all 5 invariants hold across every reachable state within bounds) |
| `mutant-skip-cas-claim` | `violates claimExclusivity` | `violates claimExclusivity` |
| `mutant-agent-settles-pending-approval` | `violates humanAuthorityOnly` | `violates humanAuthorityOnly` |
| `mutant-reask-keeps-stale-consent` | `violates noStaleConsent` | `violates noStaleConsent` |
| `mutant-allow-self-wake` | `violates antiStormBounded` | `violates antiStormBounded` |
| `mutant-skip-hop-cap` | `violates antiStormBounded` | `violates antiStormBounded` |
| `mutant-keep-owner-on-expire` | `violates claimExclusivity` | `violates claimExclusivity` |
| `mutant-keep-wake-on-snooze-end` | `violates stateConsistency` | `violates stateConsistency` |

- **Findings:** `0` defects in the clean state-machine design.
- **Survivors:** `0`. Every invariant is broken by at least one model mutant.

## Conformance Replay and Real Code Mutation Checks

- **Traces:** `204` ITF traces (`200` random up to 25 steps + `4` witnesses covering lease expiry, snooze wake, human approval, and hop-cap downgrade to digest) in `traces.itf.jsonl.gz`.
- **Real Rust mutations proven to fail `formal_conformance`:**
  1. `M1-allow-self-wake` (disabling `sender_agent == Some(peer)` filter) -> caught.
  2. `M2-skip-hop-cap` (forcing `can_wake_hop = true`) -> caught via `witnessHopCapReached`.
  3. `M3-keep-lease-on-expire` (disabling lease expiry in `Tick`) -> caught.
  4. `M4-keep-snooze-on-wake` (disabling snooze wake in `Tick`) -> caught.

## Commands

```sh
quint verify --invariant=inv formal/thread-engine/postbox.qnt
cargo test --offline --workspace
```
