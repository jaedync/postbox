# Form delivery and approval scopes

A thread can hold multiple form artifacts, revisions, and human answers.
Each answer must keep its delivery stage and pickup agent when the newest live form changes.
Approval scopes must grant consent only for complete, revision-bound answers inside the current gate.

At `38a1620`, the model of the current implementation satisfies 16 of 20 safety invariants.
Four checks confirm three live findings (`F1`, `F2`, and `F3`), and three on-disk Rust tests reproduce them.
The `fixed` model variant enables all three proposed fixes and satisfies all 20 invariants.

[Quint](deliveryApprovalScopes.qnt) specifies the transitions and SQLite query rules.
TLC checks every reachable state inside each fixture in the [manifest](fv.json).
The [Rust replay](../../crates/postbox-server/tests/delivery_approval_scopes_model.rs) checks traces against the Axum router and SQLite.
The exhaustive results apply to the bounded model. They do not prove progress or exhaust all Rust thread schedules.

## Twenty safety checks

The last column lists [manifest](fv.json) mutant names without the `mutant-` prefix.
The first 34 mutants start from `at-sync`, and the last four start from `fixed`.

| Invariant | Requirement | Model mutants |
|---|---|---|
| `liveOrder` | Live delivery selects the active form with the highest creation order, or none when no form is active. | `oldest`, `include-trash` |
| `exactVersion` | Live delivery matches the server revision, stage, and durable row of the active form after an edit. | `wrong-version`, `borrow-row`, `skip-sync` |
| `oldFormIsolated` | An edit or answer on a superseded form leaves the durable row and live delivery unchanged. | `old-edit` |
| `trashPreservesScope` | Trash and restore change visibility but preserve the durable delivery row and gate. | `keep-trash`, `keep-thread` |
| `freshGate` | Asking a human opens `Inbox` with `pending: true`, clears prior approval stamps, and sets `answer_floor`. | `reset-floor`, `old-stamp` |
| `scopeSound` | Answers on superseded forms, hidden threads, or versions with an answer ID at or below `answer_floor` leave pending gates unchanged. | `allow-older`, `floor-edge` |
| `explicitConsent` | Only a complete, revision-bound, in-scope confirmation grants approval and stamps the approving form and revision. | `unbound`, `missing-confirm`, `partial` |
| `decisionComplete` | An in-scope answer closes the pending gate to `WaitingAgent` and classifies a false confirm as `Declined`. | `no-decline` |
| `matchingWithdrawal` | An answer without positive consent on the approved form revision on an active thread withdraws approval. | `skip-withdrawal` |
| `unrelatedConsentStable` | Answers on another form or another revision leave an existing approval unchanged. | `other-revision`, `other-artifact` |
| `staleWriteRefused` | Writes to trashed forms return 404. Stale revision or `server_rev` writes return 409 without state changes. | `wrong-conflict` |
| `ackTargetExact` | A hidden thread returns 404. A stale answer returns 409. A matching acknowledgment before submission returns 400. | `wrong-target`, `ignore-version`, `accept-waiting`, `no-live-answer` |
| `monotoneAck` | Explicit and automatic receipts advance delivery monotonically, record agent handles, and allow direct pickup from `Sent`. | `stale-mark`, `skip-direct`, `lose-delivery` |
| `pickupLocked` | After a receipt reaches `PickedUp`, later acknowledgments keep its stage and pickup agent. | `replace-pickup` |
| `legacyFailClosed` | Backfill cannot approve. A decline, malformed data, or a later request keeps the gate open. A reply can mark pickup. | `approve-legacy`, `late-request`, `declined-legacy`, `malformed-legacy`, `miss-reply` |
| `backfillOnce` | Backfill migrates a legacy thread once and skips it without changes on later calls. | `repeat-backfill` |
| `stageAcrossSwitch` | Switching live forms keeps the delivery stage of a form version at or above its prior peak. | `one-slot` |
| `pickupAcrossSwitch` | Switching live forms preserves the pickup agent of a picked-up form version. | `forget-pickup` |
| `withdrawalAfterRestore` | After restore, a matching withdrawal during trash must have cleared the approval. | `discard-hidden` |
| `sameSecondReask` | Backfill keeps `pending: true` when a legacy ask shares the second of an accepted answer. | `trust-tie` |

## Live findings at `38a1620`

Store source paths start at `crates/postbox-store/src/`.
Three separate on-disk tests in [delivery_approval_scopes_model.rs](../../crates/postbox-server/tests/delivery_approval_scopes_model.rs) reproduce every finding.

### F1: Switching live forms resets delivery stage and pickup agent

1. Publish form `f1`.
2. Submit a human answer on `f1` (`rev 1`, `server_rev 1`).
3. Claim the thread. This marks `f1` as `picked_up`.
4. Publish form `f2`.
5. Trash `f2`.

TLC found the same five operations for `at-sync-f1-stage` and `at-sync-f1-pickup`.
In `pickup_after_switch_at_sync`, the same answer on `f1` returns as `sent` without a pickup handle.
The primary key of `form_deliveries` is `thread_id` alone (`delivery.rs:20-22,585-675`). Publishing `f2` overwrites the durable row for `f1`.
The reverse switch also loses a pickup. See `witnessRestoredLoss` for a restore after a write to `f1`.

- **Likely effect:** Clients show a handled answer as `sent`, so another agent can pick up the same answer again.
- **Proposed fix:** Key `form_deliveries` on `(thread_id, artifact_id)` so each form keeps its receipt row (`KEEP_BOTH = true` in `fixed`).

### F2: Withdrawal during thread trash leaves approval active after restore

1. Publish form `f1`.
2. Claim the thread.
3. Call `ask_human`.
4. Submit `Yes` on `f1`.
5. Trash the thread.
6. Submit `No` on `f1`.
7. Restore the thread.

TLC found `at-sync-f2-withdrawal` after these seven operations.
`withdrawal_during_thread_trash_at_sync` confirms `approved_by` stays `"human"` while `f1` stores `No` at `server_rev 2`.
The handler saves the answer before it calls `get_thread` (`crates/postbox-server/src/artifacts_api.rs:767-789,853-877`).
The lookup excludes threads in trash (`lib.rs:1738-1743`). The handler skips `HumanRevoke` and reports `unchanged`.

- **Likely effect:** A human receives HTTP 200 for a decline, yet restoring the thread keeps `approved_by = human`.
- **Proposed fix:** Allow the answer transaction to apply a matching withdrawal to a hidden parent (`REVOKE_HIDDEN = true`).
  This needs a scoped write as well as a lookup. The normal command path requires an active thread (`lib.rs:1515-1524`).

### F3: Same-second legacy ask clears a pending gate without approval

1. Seed a legacy thread with an accepted human answer and no delivery or scope row.
2. Insert `agent_ask_human` in the audit log after the answer at the same second.
3. Run `backfill_answered_forms`.

In `at-sync-f3-legacy-tie`, one step sets up the legacy rows. A second step runs the migration.
In `same_second_legacy_reask_at_sync`, `pending` becomes `false` and `approved_by` stays `None`.
The strict time comparison at `delivery.rs:463-474` ignores a request in the same second.

- **Likely effect:** Migration closes an open request and moves the thread out of `inbox` with no consent.
- **Proposed fix:** Use `audit.at >= ?2` in `backfill_answered_forms` (`GUARD_TIES = true`).
  This conservative rule also keeps a request open if the answer follows the request within the same second.

## Scope, bounds, and limitations

The model uses five separate fixtures. TLC checks every enabled order inside each fixture, not combinations across fixtures.

- Bounds: two form slots (`FORMS = Set(1, 2)`), `MAX_REV = 2`, and `MAX_GATES = 2`.
- `Legacy` has one answer and three operations. `Receipts` allows seven operations. The other fixtures allow eight.
- `Archive` allows three answers. Each other nonlegacy fixture allows two. At the bound, only read-only inspections remain.
- `Scope` tests two forms, form trash, claim, ask, and all eight inputs.
- `Combined` tests two forms, trash for form 2, claim, ask, `Yes`, `No`, and `Current` acknowledgments.
- `Archive` tests one form, thread trash, claim, ask, all eight inputs, and `Current` acknowledgments on trashed threads.
- `Receipts` tests two forms, rejected submissions, six target cases, and automatic marks. It uses complete positive answers.
- `Legacy` tests `Accepted`, `Rejected`, and `Malformed` answers with `Earlier`, `Later`, and `SameSecond` asks and optional agent replies.

Each run starts one thread with one human and two agents. Each form has one required text field and two optional confirms.
A new form starts at revision 1 and server version 0. A revision update increments both counters. An answer increments only the server version.
An edit to an older form never changes creation order. The highest SQLite row ID breaks creation time ties.

The gate stores the maximum answer ID at each ask. The model compares the first answer ID of a revision with that floor.
An independent check records which revisions already had answers at the ask.
Only a complete, bound answer with both confirms true grants consent. A false confirm takes priority over missing fields.
An unbound positive answer cannot grant approval. It also does not withdraw an existing approval.
A later decline on the approved revision withdraws consent even if another form is now live.
The scope row retains the historical stamp after withdrawal. The next ask clears it.

`Current` addresses the live receipt. `Artifact` also checks the ID. `Answer` checks the ID and server version.
Without a live form, `Answer` returns 409. The other targets return 400.
The model tracks delivery and pickup identities, not wall clock values. Rust also checks that the corresponding timestamps exist.

The replay calls the Axum router for publication, commands, answers, acknowledgments, trash and restore.
It calls the store for automatic marks and the SQLite migration. A second connection reads the committed rows.
Each action represents a completed operation. The answer and its decision share one immediate transaction (`crates/postbox-server/src/events.rs:1552-1600`).
Nested writes use savepoints (`lib.rs:830-882`). The model assumes no competing writer between the migration precheck and the transaction.
Trace walks use shared in-memory SQLite, and the three finding tests use on-disk SQLite files.
The model excludes purge, expiry, other answer writers, SQLite contention, authentication, journal replay, and crash recovery.

## Verification record

Verification at `38a1620` used Quint `0.33.1`, TLC with one worker, an isolated loopback endpoint, and 2 GiB heaps.
All 44 manifest checks matched expectations. Each of the 38 model mutants violated its target invariant.

| TLC check | Outcome | Distinct states | Depth |
|---|---|---:|---:|
| `at-sync` | 16 live invariants pass | 48,413 | 10 |
| `at-sync-f1-stage` | Violates `stageAcrossSwitch` | 1,103 | 6 |
| `at-sync-f1-pickup` | Violates `pickupAcrossSwitch` | 1,103 | 6 |
| `at-sync-f2-withdrawal` | Violates `withdrawalAfterRestore` | 11,564 | 8 |
| `at-sync-f3-legacy-tie` | Violates `sameSecondReask` | 67 | 3 |
| `fixed` | All 20 invariants pass (model only) | 53,572 | 10 |

Quint generated 240 random walks and 39 witnesses from `at-sync` with seed `0x5eed`. Each random walk has eight steps.
Rust matched 2,135 steps across 11 actions, including 283 read-only inspections. `replay_quint` checks the final transition of each witness.
All three separate on-disk reproduction tests passed.

The [mutation runner](code_mutants.py) checks that `replay_quint` catches isolated source defects in `delivery.rs`, `trash.rs`, and `artifacts_api.rs`.
It copies tracked workspace inputs to a temporary directory outside the checkout and runs 39 isolated Rust mutations plus two controls.
Both clean controls passed. All 39 mutations produced a `MISMATCH trace` assertion inside `replay_quint`.
The first 34 model mutants have Rust counterparts with the same names.
Five more Rust mutations check form trash, thread restore, answer identity, pickup handles and acknowledgment of hidden threads.

## Run the checks

Run the Rust checks from the repository root with the supplied trace file.
For TLC or new traces, set `FV_MJS` to the `formal-verification` script `fv.mjs`.
Use Quint `0.33.1` to regenerate the corpus. Set `CARGO_TARGET_DIR` outside the checkout for the mutation run.

```sh
node "$FV_MJS" check formal/delivery-and-approval-scopes/fv.json --workers 1
node "$FV_MJS" check formal/delivery-and-approval-scopes/fv.json --only at-sync-f1-stage --trace --workers 1
node "$FV_MJS" drift formal/delivery-and-approval-scopes/fv.json
node "$FV_MJS" traces formal/delivery-and-approval-scopes/fv.json
cargo test --locked --offline -p postbox-server --test delivery_approval_scopes_model -- --nocapture
cargo clippy --locked --offline -p postbox-server --test delivery_approval_scopes_model -- -D warnings
python3 formal/delivery-and-approval-scopes/code_mutants.py
```

## See Also

- [Formal Verification Models](../README.md)
- [Thread Engine Formal Model](../thread-engine/README.md)
- [Auth and Delivery Formal Model](../auth-toctou/README.md)
- [Peer Wait Graph Formal Model](../peer-wait-graph/README.md)
- [Architecture](../../docs/ARCHITECTURE.md)
