# Form delivery and approval scopes

A thread can hold multiple form artifacts, revisions, and human answers.
When the live form changes, each form must keep the delivery stage and pickup agent for its current answer.
Approval scopes must grant consent only for complete, revision-bound answers inside the current gate.

At `e521184`, the store and server include the fixes for `F1`, `F2`, and `F3`.
[Quint](deliveryApprovalScopes.qnt) specifies the transitions and SQLite query rules. TLC checks every reachable state inside each fixture in the [manifest](fv.json).
The [Rust replay](../../crates/postbox-server/tests/delivery_approval_scopes_model.rs) checks traces against the Axum router and SQLite.
TLC checks safety within the stated bounds. The model excludes progress guarantees and Rust thread schedules.

## Twenty-two safety checks

The last column lists [manifest](fv.json) mutant names without the `mutant-` prefix. All 41 mutants start from `at-sync` and must violate their listed invariant.

| Invariant | Requirement | Model mutants |
|---|---|---|
| `liveOrder` | Live delivery selects the active form with the highest creation order, or none when no form is active. | `oldest`, `include-trash` |
| `exactVersion` | Live delivery matches the server revision, stage, and durable row of the active form after an edit. | `wrong-version`, `borrow-row`, `skip-sync` |
| `oldFormIsolated` | An edit or answer on a superseded form leaves the durable row and live delivery unchanged. | `old-edit` |
| `trashPreservesScope` | Trash and restore change visibility and keep the gate. Form visibility changes mirror the live form in the compatibility row and keep the other receipt. | `keep-trash`, `keep-thread` |
| `freshGate` | Asking a human opens `Inbox` with `pending: true`, clears prior approval stamps, and sets `answer_floor`. | `reset-floor`, `old-stamp` |
| `scopeSound` | Answers on superseded forms, hidden threads, or versions answered at or below `answer_floor` leave pending gates unchanged. | `allow-older`, `floor-edge` |
| `explicitConsent` | Only a complete, revision-bound, in-scope confirmation grants approval and stamps the approving form and revision. | `unbound`, `missing-confirm`, `partial` |
| `decisionComplete` | An in-scope answer closes the pending gate to `WaitingAgent` and classifies a false confirm as `Declined`. | `no-decline` |
| `matchingWithdrawal` | An answer without positive consent on the approved form revision on an active thread withdraws approval. | `skip-withdrawal` |
| `unrelatedConsentStable` | Answers on another form leave an existing approval unchanged. | `other-artifact` |
| `staleWriteRefused` | Writes to trashed forms return 404. Stale revision or `server_rev` writes return 409 without state changes. | `wrong-conflict` |
| `ackTargetExact` | A hidden thread returns 404. A stale answer returns 409. A matching acknowledgment before submission returns 400. | `wrong-target`, `ignore-version`, `accept-waiting`, `no-live-answer` |
| `monotoneAck` | Explicit and automatic receipts advance delivery monotonically, record agent handles, and allow direct pickup from `Sent`. | `stale-mark`, `skip-direct`, `lose-delivery` |
| `pickupLocked` | After a receipt reaches `PickedUp`, later acknowledgments keep its stage and pickup agent. | `replace-pickup` |
| `legacyFailClosed` | Backfill cannot approve. A decline, malformed data, or a later request keeps the gate open. A reply can mark pickup. | `approve-legacy`, `late-request`, `declined-legacy`, `malformed-legacy`, `miss-reply` |
| `backfillOnce` | Backfill migrates a legacy thread once and skips it without changes on later calls. | `repeat-backfill` |
| `stageAcrossSwitch` | Switching live forms keeps the delivery stage of a form version at or above its prior peak. | `one-slot` |
| `pickupAcrossSwitch` | Switching live forms preserves the pickup agent of a picked-up form version. | `forget-pickup` |
| `withdrawalAfterRestore` | A matching withdrawal during trash clears the approval before restore. | `discard-hidden` |
| `sameSecondReask` | Backfill keeps `pending: true` when a legacy ask shares the second of an accepted answer. | `trust-tie` |
| `revisionClearsApproval` | Publishing a new artifact revision clears prior human approval and its approval scope. | `revision-keeps-approval` |
| `wordsClose` | A human post in a thread that asks closes a question in words without approval and returns the thread to `WaitingAgent`. A waiting form keeps its question. | `words-over-form`, `words-grant`, `words-keep-gate` |

## Regression cases fixed at `e521184`

Store paths start at `crates/postbox-store/src/`. Each case below began as a counterexample before `e521184`.
Three on-disk tests in [delivery_approval_scopes_model.rs](../../crates/postbox-server/tests/delivery_approval_scopes_model.rs) verify each fixed sequence.

### F1: Switching live forms preserves delivery stage and pickup agent

1. Publish form `f1`.
2. Submit a human answer on `f1` (`rev 1`, `server_rev 1`).
3. Claim the thread. This marks `f1` as `picked_up`.
4. Publish form `f2`.
5. Trash `f2`.

Fixed result: `pickup_after_switch_at_sync` confirms `f1` (`rev 1`, `server_rev 1`) returns as `picked_up` with its pickup handle intact.
`form_delivery_receipts` stores receipts per `(thread_id, artifact_id)`, and `load_record` reads it (`delivery.rs:35-49,684-737`).
`form_deliveries` keeps one compatibility row per thread (`delivery.rs:20-33,739-774`). On trash or restore, `sync_after_form_visibility_change` updates that row and keeps the other receipt (`delivery.rs:661-682`, `trash.rs:369-471`).
`init_schema` reconciles rollback rows on startup, and handle pruning checks `form_delivery_receipts` (`delivery.rs:335-384`, `forum.rs:429-480,484-540`).
A pickup during rollback keeps the original delivery agent on upgrade. The first pickup owner stays fixed.
An immediate purge also updates the live row. Rust tests cover both cases outside the model.
`witnessPickupReturn` and `witnessRestoredPickup` cover both directions. Mutants `one-slot` and `forget-pickup` guard this fix.

### F2: Withdrawal during thread trash clears approval before restore

1. Publish form `f1`.
2. Claim the thread.
3. Call `ask_human`.
4. Submit `Yes` on `f1`.
5. Trash the thread.
6. Submit `No` on `f1`.
7. Restore the thread.

Fixed result: `withdrawal_during_thread_trash_at_sync` confirms step 6 returns `gate_decision: "withdrawn"`, omits `thread`, and records `"withdrawn"` in `form_answer_events`. Step 7 restores the thread with `approved_by` cleared at `server_rev 2`.
For a human answer without consent, `post_answers` calls `revoke_trashed_form_approval` on `ThreadNotFound` (`crates/postbox-server/src/artifacts_api.rs:850-1114`).
`revoke_trashed_form_approval` checks `(artifact_id, artifact_rev)` against `approval_scopes` on the trashed thread and runs `HumanRevoke` without ticking a hidden lease (`lib.rs:1536-1560`).
Answer and revocation share one transaction, so a failed revoke rolls back the answer (`crates/postbox-server/tests/integration/consent_semantics.rs`).
`witnessHiddenEdit` covers hidden withdrawal followed by restore. Mutant `discard-hidden` guards this fix.

### F3: Same-second legacy ask keeps the pending gate open

1. Seed a legacy thread with an accepted human answer and no delivery or scope row.
2. Insert `agent_ask_human` in the audit log after the answer at the same second.
3. Run `backfill_answered_forms`.

Fixed result: `same_second_legacy_reask_at_sync` confirms migration writes the receipt once, keeps `pending: true` in `"inbox"`, and leaves `approved_by` unset. A second call returns `0`.
`backfill_answered_forms` uses `audit.at >= ?2` because whole-second timestamps cannot order an answer and a request inside one second (`delivery.rs:466-644`).
This fail-closed rule also keeps a request open if an answer follows a request in the same second.
`witnessLegacyTie` covers the tie case. Mutant `trust-tie` guards this fix.

## Scope, bounds, and limitations

The model runs five separate fixtures (`Scope`, `Archive`, `Receipts`, `Combined`, and `Legacy`). TLC checks every enabled order inside each fixture, not across fixtures.

- Bounds: two form slots (`FORMS = Set(1, 2)`), `MAX_REV = 2`, and `MAX_GATES = 2`.
- Operations: `Legacy` allows 3, `Receipts` allows 7, and `Scope`, `Archive`, and `Combined` allow 8.
- Answers: `Archive` allows 3, other nonlegacy fixtures allow 2, and `Legacy` seeds 1. Only read-only `inspect` runs at the operation bound.
- `Scope`: two forms, form trash, claim, ask, `words`, and all eight answer inputs.
- `Combined`: two forms, trash for form 2, claim, ask, `words`, `Yes`, `No`, and `Current` acknowledgments.
- `Archive`: one form, thread trash, claim, ask, `words`, all eight inputs, and `Current` acknowledgments on trashed threads.
- `Receipts`: two forms, form trash, rejected writes, six target cases, and automatic marks with `Yes` answers.
- `Legacy`: `Accepted`, `Rejected`, and `Malformed` answers with `Earlier`, `Later`, and `SameSecond` asks and optional agent replies.

Each run starts one thread with one human and two agents. Each form has one required text field and two optional confirms.
A new form starts at revision 1 and `server_rev` 0. A revision update increments both counters, and an answer increments only `server_rev`.
An edit to an older form keeps creation order, and the highest SQLite `rowid` breaks creation-time ties.
In the model, `row` mirrors `form_deliveries` and `(row, reserve)` stores the two per-form receipts in `form_delivery_receipts`.
Form visibility changes mirror the live form in `row` when a form stays active and keep the other receipt in `reserve`. Thread visibility changes and form trash with no active form leave both unchanged.

The gate records the maximum answer ID at each ask. The model compares the first answer ID of a revision with that floor and checks `beforeAsk` independently.
Only a complete, revision-bound answer with both confirms true grants consent. A false confirm overrides missing fields.
An unbound positive answer neither grants approval nor withdraws an existing approval.
A later decline or incomplete answer on the approved revision withdraws consent, even when another form is live or the thread is trashed.
The scope row keeps the historical stamp after withdrawal, and the next ask clears it.

`Current` targets the live receipt, `Artifact` also checks the ID, and `Answer` checks the ID and `server_rev`.
Without a live form, `Answer` returns 409, and `Current` and `Artifact` return 400.
The model tracks delivery and pickup identities, not wall-clock timestamps. Rust also checks timestamp presence.

The replay calls the Axum router for publication, commands, human messages (`POST /api/threads/{id}/messages` for `words`), answers, acknowledgments, trash, and restore. It calls the store for automatic marks and legacy backfill.
A second connection reads committed rows, including both `form_deliveries` and `form_delivery_receipts`. Each action represents one completed operation.
Answer and decision share one immediate transaction (`crates/postbox-server/src/events.rs:1599-1736`) with savepoints for nested writes (`lib.rs:830-883`).
The model assumes no competing writer between the migration precheck and transaction. Trace walks use shared in-memory SQLite. The three regression tests use on-disk files.
The model excludes purge, expiry, other answer writers, SQLite contention, startup schema repair, authentication, journal replay, and crash recovery.

## Verification record

The [manifest](fv.json) configures Quint `0.33.1` and 42 TLC outcomes.
`at-sync` satisfies all 22 safety invariants across 48,266 distinct states (depth 10), and each of the 41 model mutants violates its target invariant.

The generated corpus from `at-sync` with seed `0x5eed` contains 282 traces: 240 eight-step random walks and 42 named witnesses.
The witnesses cover revision approval clearing (`witnessRevisionClearsApproval`), pickup returns (`witnessPickupReturn`, `witnessRestoredPickup`), hidden withdrawal followed by restore (`witnessHiddenEdit`), equal versions (`witnessEqualVersions`), and word answers (`witnessWords`, `witnessWordsFormWaits`).
The corpus covers 2,140 steps across 12 actions. `replay_quint` checks every state, both receipt tables, and the final transition of each witness.

The [mutation runner](code_mutants.py) checks `replay_quint` against isolated source changes in `delivery.rs`, `artifacts/publish.rs`, `trash.rs`, `questions.rs`, and `artifacts_api.rs`.
It copies tracked workspace inputs to a temporary folder outside the checkout and runs 46 isolated Rust changes plus two clean controls.
Each change must cause a `MISMATCH trace` assertion inside `replay_quint`. Both clean controls must pass.
All 41 model mutants have matching Rust changes. Five extra Rust changes cover form trash, thread restore, form identity in answers, pickup handles, and hidden-thread acknowledgments.

## Run the checks

Run the Rust checks from the repository root with the supplied trace file.
Set `FV_MJS` to the `formal-verification` script `fv.mjs` for TLC or new traces.
Use Quint `0.33.1` to regenerate traces. Set `CARGO_TARGET_DIR` outside the checkout before you run `code_mutants.py`.

```sh
node "$FV_MJS" check formal/delivery-and-approval-scopes/fv.json --workers 1
node "$FV_MJS" check formal/delivery-and-approval-scopes/fv.json --only mutant-one-slot --trace --workers 1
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
