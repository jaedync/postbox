# Thread engine verification

A thread can have one active lease. A new request for human approval must not inherit a previous answer. A repeated settle must not commit twice.

These rules interact. A handoff can move a pending gate to another worker. An answer can arrive while that worker holds a lease. A mistake can cause duplicate work, a stale approval, or a lost handoff.

[Quint](postbox.qnt) specifies the transitions. TLC checks every reachable state within the bounds below. The [Rust replay](../../crates/postbox-core/tests/formal_conformance.rs) checks generated examples against `postbox_core::apply`. It does not exhaustively verify the Rust implementation.

## Seven safety checks

| Invariant | Requirement |
|---|---|
| `claimExclusivity` | Only a matching agent can claim a waiting thread. Only the owner can change an active lease through an agent command. A working thread has a future deadline. Other phases have no lease. |
| `humanAuthorityOnly` | Only `Principal::Human` (`via: human`) can clear a pending gate. Only explicit approval sets `approved_by: "human"`. A fresh ask removes that stamp. No settled thread or stamped gate can remain pending. |
| `antiStormBounded` | An agent cannot wake itself. The hop count and each agent's wake count stay within their limits. |
| `stateConsistency` | Only `WaitingAgent` has a target. Only `Snoozed` has a wake time, which must be in the future. An error cannot change the record. |
| `postPreservesThread` | A message post leaves the coordination record unchanged, including its clock, gate and lease. |
| `settleIdempotent` | A retry leaves the complete record unchanged. Human retries return `InvalidState`. Agent retries return `NotActiveOwner`. Neither returns an outcome to commit. |
| `answersRouted` | An in-scope answer closes a pending gate. A decline cannot grant consent. The result must follow the routing and counter rules below. |

A repeated settle must return `Err`, not an unchanged `Ok`. The store writes every successful outcome and adds an audit entry. The server publishes a state event after success. See `crates/postbox-store/src/lib.rs:721-744` and `crates/postbox-server/src/lib.rs:1050-1105`.

Unless noted, server and store line numbers refer to `2d07800`. Core line numbers refer to the checked revision in `fv.json`.

## Scope and assumptions

- Start with **one fresh thread**. `POST /api/threads` selects `Inbox` or `WaitingAgent` for `any`, `a1` or `a2`. The fixture starts at clock zero. Both agents subscribe in `Wake` mode. Each can switch to `Digest` or `Silent`.
- `thread post` appends a message to an existing thread. It does not run a command. The replay projects only its effect on `ThreadRecord`. The standalone [store probe](store_probe.rs) checks real message writes in all five phases with synthetic human and agent authors.
- Each step models a call to `apply`, a message post or the answer composition below. The model includes successful commands, busy and mistargeted claims, a blocked owner settle and both settle retries. Other invalid inputs are outside the model. The replay also checks stale owners against renew, handoff, ask and settle.
- `AgentAskHuman` opens a new gate in `Inbox`. Handoff, snooze, wake, expiry and claim preserve it. A human can also resolve it directly with approve, answer or settle. Only approval grants consent. The model starts with typed actors. It does not check how the server obtains those actors.
- `LEASE_TTL = 2`, `MAX_CLOCK = 5`. Ticks advance by one. Claims and renewals must fit the clock bound. This allows renewal, expiry, a second claim and another expiry. A snooze lasts one tick. Production `Config::default()` sets `lease_ttl = 1800`. The Rust property test also uses longer snoozes and clock jumps.
- `MAX_HOPS = 2`, `MAX_WAKES = 3`. These model explicit caller overrides (`Some(2)` and `Some(3)`). Production `Config::default()` sets `max_hops = None` and `max_wakes_per_agent = None`. A wake beyond an explicit hop limit becomes a digest. Digest counters saturate, but a digest can still be emitted. Human handoffs reset hops, not the per-agent budgets.
- `ClearApproval` clears `approved_by` when a linked artifact publishes a new revision. It requires `approved_by` to be set and no pending gate, and it leaves thread phase and active leases unchanged.

### What `form_answered` means here

The model assumes one current, linked form revision. The server checks the revision and the scope before these transitions.
The [test adapter](../../crates/postbox-core/tests/support/mod.rs) follows `post_answers` in `crates/postbox-server/src/artifacts_api.rs`.
The [server tests](../../crates/postbox-server/tests/integration/consent_semantics.rs) cover incomplete answers, old forms and revision checks.

1. For a complete, revision-bound confirmation (`Accept`), run `HumanApprove` on the pending gate.
2. For a plain answer or a decline (`Decline`), run `HumanAnswer` on the pending gate. This closes it without consent.
3. A later decline on the approved revision runs `HumanRevoke`. This removes the approval stamp.
4. Route a closed request or an inbox answer to `any`. A live lease prevents the handoff unless approval first settles the thread.

Routing does **not** promise a wake. For example, three human handoffs to `any` exhaust both wake budgets. The next inbox answer still returns the thread to `WaitingAgent` without a `DeliveryEvent`.

The two commands use the same logical clock. Real `Store::apply_command` can tick before a command when time advances. An error discards that implicit tick. The probe checks selected examples, not all store interleavings.

The model does not select the current form, match revisions, or exclude stale answers. It does not check SQL atomicity across commands, crash recovery, delivery stages, the event journal, transport or eventual pickup. The drift check covers the core and replay adapters, not the server or store.

## Findings on the previous code

### A second request kept an old approval stamp

1. Claim a thread and ask a human.
2. Approve the request and hand the thread back to the agent.
3. Claim again and ask again.

At `2d07800`, the Rust record had both `pending: true` and `approved_by: "human"`. The old model allowed the same result. TLC found this sequence at depth 7 when the stronger check ran on that model. The pending flag still blocked agent settlement.

`AgentAskHuman` now clears the old stamp. This prevents new contradictions. It does not migrate records that already contain both values.

### A lease could start with no remaining time

1. Use a zero lease duration, or advance the clock to `u64::MAX`.
2. Claim a waiting thread.

Rust returned `Working` with a deadline equal to its clock. It now returns `NotClaimable`. If saturation still gives a future deadline, the claim succeeds. These arithmetic boundaries have a direct Rust regression test, not a TLC proof.

## Verification record

### TLC search

| Model | Clock | Safety checks | Generated states | Distinct states | Depth |
|---|---:|---:|---:|---:|---:|
| `2d07800` | 0 through 3 | 4 | 29,439,469 | 2,428,146 | 29 |
| `e1518b0` | 0 through 5 | 7 | 48,022,086 | 2,404,181 | 27 |
| Current (`ClearApproval`) | 0 through 5 | 7 | - | 2,720,981 | 26 |

All searches passed their stated checks. With parallel workers, TLC reported depth 26 or 27 for the same reachable states. State counts include more than the Rust record. The previous model kept permanent flags for past witness events. The current model keeps short observations and typed replies. It also excludes the stale stamp. The counts do not measure relative coverage.

The [manifest](fv.json) defines each mutant as a single change to the model. All 20 checks gave the expected result. The unmodified model passed. Each of the 19 mutants violated the named invariant. The table omits the `mutant-` prefix.

| Invariant | Mutants |
|---|---|
| `claimExclusivity` | `skip-cas-claim`, `ignore-claim-target`, `foreign-settle`, `keep-owner-on-expire` |
| `humanAuthorityOnly` | `agent-settles-pending-approval`, `claim-drops-gate`, `stale-approval`, `settle-grants-consent`, `retain-revoked-consent`, `retain-revised-approval`, `answer-grants-consent` |
| `antiStormBounded` | `allow-self-wake`, `skip-hop-cap` |
| `stateConsistency` | `keep-wake-on-snooze-end` |
| `postPreservesThread` | `post-clears-gate` |
| `settleIdempotent` | `commit-human-retry`, `commit-agent-retry` |
| `answersRouted` | `drop-answer-handoff`, `approve-declined-answer` |

### Rust replay

- Quint generated 200 random traces and 20 witnesses with seed `0x5eed`, up to 25 steps each. The 220 traces cover all four openings and all 17 actions.
- Rust matched 5,248 steps: 4,615 successful results and 633 refusals. These include 88 `NotClaimable`, 280 `NotActiveOwner`, 264 `InvalidState` and one `ApprovalPending`.
- Each step checks the typed reply and all record fields. For a success, the replay also checks deliveries. It verifies each witness against the last Rust transition, not just its label.
- Separate witnesses cover approval, a plain answer, a decline, withdrawal of consent and revision approval clearing (`witnessRevisionCleared`).

[Workflow properties](../../crates/postbox-core/tests/workflow.rs) use five synthetic agents, 256 sequences of 100 valid steps and seed `0x50175eed`. They include 296 accepts and 274 declines with pending gates. The original 1,000 mixed sequences remain in `machine.rs`.

### Earlier mutation checks on Rust before consent separation

Each change ran alone in a temporary copy. The replay detected 15 changes to core code and three to the test adapters. They included the 15 model variants and three more owner checks for renew, handoff and ask. For the two expiry mutants, Rust delayed the deadline check by one tick. Its enum cannot retain a field from another phase.

The replay also rejected a changed reply, a changed record after refusal and two swapped witness labels. It did not detect removal of the zero-duration guard. The fixed model lifetime and small clock exclude those inputs. The direct lease boundary test detected that change. The original code and traces passed again after restoration.

## Run the checks

Use Quint 0.33.1 and the `fv.mjs` runner from the `formal-verification` skill. Set `FV_MJS` to the runner path. Run these commands from the repository root.

```sh
node "$FV_MJS" check formal/thread-engine
node "$FV_MJS" check formal/thread-engine --only mutant-stale-approval --trace
node "$FV_MJS" traces formal/thread-engine
cargo test --offline -p postbox-core -- --nocapture
cargo clippy --offline -p postbox-core --all-targets -- -D warnings
node "$FV_MJS" drift formal/thread-engine
```

The checked-in traces suffice for `cargo test`. The store probe uses in-memory SQLite. Compile it separately to avoid a dependency from the core back to the store. Use Bash:

```bash
cargo build --offline -p postbox-core -p postbox-store
out="${CARGO_TARGET_DIR:-target}/debug"
search=()
for dir in "$out/deps" "$out"/build/*/*/out; do
  [[ ! -d "$dir" ]] || search+=(-L "dependency=$dir")
done
rustc --edition=2024 -D warnings --test formal/thread-engine/store_probe.rs \
  "${search[@]}" --extern "postbox_core=$out/libpostbox_core.rlib" \
  --extern "postbox_store=$out/libpostbox_store.rlib" -o "$out/store-probe"
"$out/store-probe"
```

## See Also

- [Formal Verification Models](../README.md)
- [Auth and Delivery Formal Model](../auth-toctou/README.md)
- [Architecture](../../docs/ARCHITECTURE.md)
