# Pi wake ledger verification

Each accepted wake must remain recoverable until one completed turn accounts for its ID.
A failed send can stall a topic.
A wrong recovery decision can start work twice or skip a reply.
These transitions affect delivery across sessions. Rendering and heartbeat timing have narrower effects.

[Quint 0.33.1](piWakeLedger.qnt) defines the typed state transitions for the extension.
TLC checks every reachable state within each fixture and reports short counterexamples.
Quint also generates Informal Trace Format (ITF) walks for [Node replay](../../pi/test/pi_wake_ledger_conformance.test.mjs).
The [manifest](fv.json) records the current `syncCommit` and the expected checks.
The 15-second replay timeout changes the duration of a request. The model uses the outcome of that request.
The [Pi probe](live.mjs), the [hub probe](hub.mjs), and the [mutation runner](code_mutants.mjs) test the live runtime, the hub contract, and seeded code changes.

## Historical reproductions at `2ab352a`

### 1. A fresh post skips an interrupted batch in the archive

1. Submit forum note 1.
2. Advance the clock by 5,000 ms.
3. Start a turn with that batch in the request.
4. Abort the turn.
5. Settle the run.
6. Reset the journal cursor to zero.
7. Submit a new human note 1 on the same topic.
8. Reload the session.

At `2ab352a`, `retain_topic` scanned only `pending` (`index.mjs:467-479,1175-1178`).
At step 7, the archived batch stayed `Interrupted` instead of `Retained`. Archived batches did not block the new window.
At step 8, reload cleared both overlays and started recovery for the retained batch even without a reset (`index.mjs:1326-1337,1514-1515`).
The Pi probe recorded one extra send with the same batch ID in both cases, while context filtering kept one visible copy.

### 2. A failed send leaves a queued batch without a retry

1. Submit a forum post.
2. Inject a synchronous `sendMessage` exception at dispatch.
3. Advance the clock to the quiet deadline.
4. Submit a fresh note on the same topic.
5. Advance the clock by another 5,000 ms.

At `2ab352a`, `deliverHeld` cleared `held` before dispatch and left the overlay at `Queued` (`index.mjs:979-1000,1086-1090`).
The first durable batch stayed `Ready`, and the fresh note stayed `Waiting`.
The injected exception produced one send attempt and zero history messages at idle and at a busy turn boundary.
Pi 1.12.0 also reported a rejected `_prepareRun` through `send_message`, outside the catch block of the extension, which caused the same stall.
At a busy boundary, Postbox requested a continuation after the only send failed.
Pi rejected that request because the context contained no new input.

### 3. Two stale responses after overflow lose 129 events

1. Open replay at sequence zero.
2. Send matching frames 1 through 129 to exceed `MAX_PENDING = 128`.
3. Return a timeout or an empty batch with `lastSeq: 0`.
4. Return a second timeout or empty batch with `lastSeq: 0`.
5. Send frame 130.

At `2ab352a`, step 2 set `through = 129` and `spilled = true`, then cleared `pending`.
The first stale response cleared `spilled` and kept `through = 129` and `after = 0`.
The second stale response entered `Live` with zero ready events (`replay.mjs:61-64,88-91`).
All four stale pairs lost events 1 through 129.
The real `PostboxWatcher` requested offsets `0` and `0` from the HTTP fixture and delivered only event 130.
The fixture supplied the stale responses. This check does not establish that a consistent hub produces those responses.
Under normal overlap, pages through 100 and 200 both set `hasMore: true`.
The second page ended HTTP replay early (`replay.mjs:76-91`), and SSE supplied event 201.

### 4. A fresh post between Esc and settlement stays blocked

1. Start an empty request.
2. Accept the first addressed forum batch while Pi runs the request.
3. Abort the turn before the request includes that batch.
4. Deliver a second human post on the same topic before `agent_settled`.
5. Settle the run with `aborted: true`.
6. Advance the clock by 60 seconds.

At step 4, the first batch still had the `Queued` overlay. The extension could not yet retain it.
At step 5, settlement changed the first batch to `Interrupted` after the schedule check (`index.mjs:499-512,1128-1142`), and the new window stayed hidden (`forum.mjs:60-77`).
The Pi probe recorded one pickup and one send without a new turn.
When step 4 ran after settlement, the probe recorded two pickups and the second send started a turn.

## Verification at `980fc5e`

The 398 non-daemon tests and the 8 separate daemon tests passed on Node.js 26.13.1.
The [Pi probe](live.mjs) and the [hub probe](hub.mjs) verified the runtime behavior against Pi 1.12.0 and a prebuilt Postbox CLI:

1. **Archive retention and reload.**
   `retain_topic` scans both `pending` and `archived` (`index.mjs:486-504`) and records `supersededBy` on the branch (`index.mjs:332-344,1220-1223`; `forum.mjs:42`).
   The probe checked five reset points (`Quiet`, `Start`, `Request`, `Abort`, `Settle`) and a run without reset.
   Each run showed one visible copy and zero repeat sends.
2. **Send failure recovery.**
   `sendWake`, `retrySend`, and `watchForIdle` hold a refused or rejected wake, clear its `Queued` overlay, and schedule a retry (`index.mjs:482-485,1016-1112`).
   `turn_end` requests a continuation only after a successful append (`index.mjs:1353-1361`).
   In [live.mjs](live.mjs), idle throws, busy throws, and a rejected `_prepareRun` after a `void` call each took two attempts for the first post.
   At the busy boundary, the extension did not request an empty continuation, and Pi did not grant one.
   All three cases completed both wake IDs.
   The deferred direct wake also reached completion on the second attempt.
   The [unit tests](../../pi/test/wake_delivery_regressions.test.mjs) cover a user prompt and a different custom trigger before the idle check.
3. **Replay spill fence.**
   For batched replay, `transitionReplay` keeps `Replaying` and `spilled: true` until a final snapshot covers the spill boundary (`replay.mjs:59-76,87-107`).
   In [live.mjs](live.mjs), all four stale `DRAIN` and `BATCH` pairs kept `spilled: true` on `Replaying` and recovered events 1 through 201.
   The real `PostboxWatcher` requested HTTP offsets `[0, 100, 200]` on normal overlap and `[0, 0, 0, 100, 200]` after two stale responses.
   Both runs delivered exactly 201 events.
   The [HTTP tests](../../pi/test/replay_batched.test.mjs) also inject a refusal, an unordered page and an empty intermediate page.
   After overflow, the watcher retries each error from the last verified cursor with a delay (`client.mjs:1251-1266,1288-1331`).
4. **Esc settlement gap.**
   After an abort, `turn_end` records fresh posts in `afterAbort`, and `forumSchedule` skips them until settlement (`index.mjs:488-491,522`; `forum.mjs:61`).
   At settlement, `agent_settled` runs `retainTopic` and `flushForum` after `set_aside` (`index.mjs:537-539,1241-1246`).
   In [live.mjs](live.mjs), both Esc arrival orders produced 2 pickups, `[false, true]` triggers, and completion of IDs `[1, 2]`.
5. **Hub contract.**
   [hub.mjs](hub.mjs) passed against a prebuilt Postbox binary for competing pickups, saved recovery results, and three batched snapshot pages.

### Follow-up fixes from `42a4c55` to `980fc5e`

1. **Replay after overflow.** `transitionReplay` prevents cursor rewind on stale `BATCH` and `DRAIN` responses. If a page makes no progress, `PostboxWatcher` delays its next request and reports one warning. A `cursor_reset` replaces the old spill boundary.
2. **Persistent send and preparation failures.** The retry delay doubles from 250 ms to 30 seconds. Postbox reports an identical error once per failure sequence. For each fault, the Pi 1.12.0 probe recorded six attempts and one Postbox warning in ten simulated seconds. Both cases recovered. Pi reports its own `send_message` events separately.
3. **Deferred action order.** Agent hooks keep a deferred wake pending while an earlier trigger runs. On Pi 1.12.0, both earlier-trigger cases deliver exactly one copy and no extra continuation. At `42a4c55`, both sent duplicate copies and a continuation.
4. **Mixed `Keep` and `Wake` entries.** When a `Keep` send with `triggerTurn: true` fails, `sendWake` holds it as `Wake`. The retry keeps the trigger for the earlier `Wake`.
5. **Always-idle adapters.** Some adapters return `void` and stay idle after an immediate send. For these adapters, `sendWake` keeps only the start timeout. The 30-second check does not resend the batch.

## Safety properties

Each of the 34 invariants has a model mutant and a matching change to the JavaScript code.
The last column gives the source line at `980fc5e`.

| Property | Safety Guarantee | Mutant | Seeded Mutation |
| --- | --- | --- | --- |
| `NoLostOrDuplicateDelivery` | Each accepted ID stays pending or archived until its single completion. | `discard-archive` | `index.mjs:399` drops the evacuation write. |
| `EpochArchiveConsistency` | A fresh post retains each interrupted batch on its topic across resets and reloads. | `omit-retain` | `index.mjs:499` omits the retention transition. |
| `NoRevivedBatch` | Reload starts recovery for an unfinished batch unless a later post supersedes it. | `skip-archive` | `index.mjs:1198` skips every archived recovery. |
| `ResetIsolation` | Reset increments the epoch and rebases the cursor before sequence reuse. | `reuse-epoch` | `index.mjs:390` reuses the old epoch. |
| `CompletionCache` | The delivered cache contains only completed sequences from the current epoch. | `forget-delivered` | `index.mjs:325` drops the delivered sequence. |
| `BusyDeliveryLivenessSafety` | Pi or the held queue accounts for each queued batch. A failed batch stays in the queue. | `drop-queued` | `index.mjs:1182` marks the batch and does not schedule it. |
| `HeldOwnership` | Held wakes remain outstanding and separate from sent wakes. Idle sessions keep a timer. | `no-idle-watch` | `index.mjs:1118` skips the idle watch during compaction. |
| `ExactTurn` | A request matches the outstanding IDs in its history across both maps. | `current-only` | `index.mjs:1309` rejects archived context matches. |
| `BoundaryContinuation` | A successful append requests a continuation. A failed append alone cannot request one. | `no-continuation` | `index.mjs:1358` omits the continuation request. |
| `Interruption` | Abort changes an included queued batch to interrupted. | `ignore-abort` | `index.mjs:518` keeps a stopped request queued. |
| `QueueOnce` | Pi accepts each ID once per runtime, with one possible recovery copy after reload. | `double-send` | `index.mjs:1052` submits the same message twice. |
| `DeferredStart` | An idle timer covers preparation and a deferred start. An earlier turn must not cause a duplicate. | `no-start-watch` | `index.mjs:1022` omits the deferred start watchdog. |
| `SingleOwnerForumPickup` | Only the winning batch can deliver. A negative recovery result also binds a late request. | `ignore-owner` | `index.mjs:377` also dispatches rejected notifications. |
| `ReceiptValidation` | A receipt with a foreign ID requires a retry. | `foreign-id` | `forum.mjs:20` allows an ID outside the request. |
| `StaleReceipt` | A receipt from the old epoch adds no pickup entry. | `late-receipt` | `index.mjs:1135` ignores the epoch after the pickup await. |
| `RecoveryAddress` | After a peer rename, pickup recovery includes the previous peer address. | `old-address` | `index.mjs:1133` omits the previous peer address. |
| `PickupResult` | Each valid response records one decision, including empty acceptance. | `omit-pickup` | `index.mjs:1137` skips the pickup entry. |
| `ReplaySpillCompleteness` | Replay stays active until a complete snapshot covers the spill. | `no-spill-flag` | `replay.mjs:54` drops the spill flag on overflow. |
| `BufferBound` | The queue stays within the cap and preserves the outstanding spill boundary. | `over-cap` | `replay.mjs:52` allows one extra pending frame. |
| `ReplayOrder` | An intermediate page advances to its last match and returns the expected ordered interval. | `old-after` | `replay.mjs:104` leaves the cursor before the page. |
| `SnapshotFence` | A timeout or snapshot below the spill cannot end replay. | `early-drain` | `replay.mjs:72` treats an old timeout as current. |
| `RebaseClearsQueue` | A stream rebase clears buffered frames from the previous sequence space. | `ignore-rebase` | `replay.mjs:35` ignores the reset boundary. |
| `ClosedIsFinal` | After cancellation closes replay, replay stays closed and never enters the live state. | `live-close` | `replay.mjs:33` switches to live on cancellation. |
| `PeerReplayFailClosed` | Only a matching release and sufficient offline evidence allow replay in the ten peer cases. | `hub-slack` | `index.mjs:609` gives hub timestamps local slack. |
| `VerifiedOnly` | An identity for a different peer cannot enable handoff replay. | `wrong-peer` | `index.mjs:655` accepts a mismatched identity. |
| `InboxContinuity` | Recovery keeps direct and forum wakes while it rewinds handoffs to registration. | `skip-rewind` | `index.mjs:945` resumes at the latest message instead of registration. |
| `SuppressSelf` | The connection checks the canonical actor and drops self-authored wakes. | `self-wake` | `connection.mjs:93` ignores the canonical actor. |
| `WakeFilter` | The connection wake filter admits wake traffic and drops digest events. | `allow-digest` | `connection.mjs:104` accepts digest traffic. |
| `ResumeCursor` | Every frame advances the cursor, including a suppressed frame. | `stale-cursor` | `connection.mjs:202` keeps the previous cursor. |
| `RetryDeadline` | Retries respect their deadlines. A repeated refusal produces one warning. | `early-retry` | `connection.mjs:246` opens the transport before the deadline. |
| `OneContextCopy` | A request includes one copy per ID, even after recovery. | `duplicate-context` | `index.mjs:1297` keeps both copies. |
| `RequestRescue` | Before settlement, unread text requests another model call. | `omit-rescue` | `index.mjs:1217` skips that request. |
| `FreshTopicProgress` | A fresh post after abort has a visible window or starts pickup after settlement. | `block-retained` | `forum.mjs:61` blocks a retained topic. |
| `MatchAdvances` | The subscription cursor reaches the end of each output interval. | `drop-matches` | `client.mjs:872` skips every match. |

### Regression mutants

The 17 additional mutants cover the four defects and the follow-up checks. Each mutant violated its named invariant.

| Finding | Mutant | Change | Invariant |
| --- | --- | --- | --- |
| 1 | `pending-only` | `index.mjs:493` skips interrupted batches in the archive. | `EpochArchiveConsistency` |
| 1 | `forget-retention` | `forum.mjs:42` ignores the saved post ID on reload. | `NoRevivedBatch` |
| 2 | `drop-refused` | `index.mjs:1032` drops a refused wake instead of holding it. | `BusyDeliveryLivenessSafety` |
| 2 | `drop-rejected` | `index.mjs:1105` skips the retry when preparation returns to idle. | `BusyDeliveryLivenessSafety` |
| 2 | `drop-promise` | `index.mjs:1061` reports a rejected promise without a retry. | `BusyDeliveryLivenessSafety` |
| 2 | `empty-continuation` | `index.mjs:1356` requests a continuation even if all appends fail. | `BoundaryContinuation` |
| 2 | `no-deferred-retry` | `index.mjs:1057` drops a deferred direct wake after preparation fails. | `BusyDeliveryLivenessSafety` |
| 2 | `other-trigger` | `index.mjs:1675` skips recovery when another extension starts a turn. | `BusyDeliveryLivenessSafety` |
| 2 | `premature-retry` | `index.mjs:1680` retries before Pi runs its deferred action. | `DeferredStart` |
| 2 | `flat-backoff` | `index.mjs:1096` retries every 250 ms. | `RetryDeadline` |
| 2 | `repeat-warning` | `index.mjs:1036` reports the same failure again. | `RetryDeadline` |
| 3 | `spill-overlap` | `replay.mjs:94` finishes an incomplete spill on overlap. | `ReplaySpillCompleteness` |
| 3 | `stale-drain` | `replay.mjs:73` clears the spill flag on a stale timeout. | `SnapshotFence` |
| 3 | `stale-batch` | `replay.mjs:96` clears the spill flag on a stale final page. | `SnapshotFence` |
| 3 | `rewind-drain` | `replay.mjs:71` rewinds the verified cursor on a stale response. | `ReplayOrder` |
| 3 | `rewind-batch` | `replay.mjs:91` rewinds the verified cursor on a stale response. | `ReplayOrder` |
| 4 | `skip-gap` | `index.mjs:1241` leaves posts after Esc blocked at settlement. | `FreshTopicProgress` |

## Scope and bounds

The covered JavaScript files are [index.mjs](../../pi/src/index.mjs), [forum.mjs](../../pi/src/forum.mjs), [replay.mjs](../../pi/src/replay.mjs), [connection.mjs](../../pi/src/connection.mjs), and [client.mjs](../../pi/src/client.mjs).
[notifications.rs](../../crates/postbox-store/src/notifications.rs) defines pickup ownership, and [events.rs](../../crates/postbox-server/src/events.rs) defines snapshot cursors.

TLC checks 13 separate bounded fixtures:

1. `Topic`, `Busy`, `Collision`, and `Compact` use two wake IDs, one reset to zero, and at most one send or preparation fault.
   They cover a fresh post on either topic, a completed or aborted turn, a deferred start, and a compaction boundary.
   They also cover synchronous exceptions, a rejected promise at idle and failed preparation at idle or after settlement.
   A competing user or custom trigger can start before the idle check.
2. `EscGap` checks one fresh addressed reply before or after settlement of an aborted run.
3. `Pickup` starts two sessions with separate batches for one notification.
   The first session can rename once and issue two requests, and a delayed transaction can commit before or after recovery.
4. `Spill` starts with frames 1 through 127, accepts up to 130 live frames, and reads up to 201 matches in pages of 100.
   `shortPage` allows two stale replies from cursor zero, including after a full page. Each can be a timeout or an empty batch.
5. `Pages` opens at head 5 and checks smaller pages, reset, overlap, and cancellation.
   Both replay fixtures use consecutive sequences.
6. `Transport` allows two frames and two attempts per retry sequence.
7. `Access` checks ten release and presence cases.
8. `Identity` allows one direct message and one forum reply before verification.
9. `Ahead` runs one earlier action and one deferred Postbox action. The earlier turn must not append the deferred message.
10. `SendRetry` checks ten consecutive refusals. The test checks both sides of each retry deadline before the next refusal.

The model checks bounded safety only.
It excludes eventual progress, arbitrary sequence gaps, storage failures, live model providers, and combinations across fixtures.
It also excludes the address that a session takes again from its session file ([address.mjs](../../pi/src/address.mjs)), after a crash or without an answer from the hub.
`PeerReplayFailClosed` covers only a start after a clean release that the hub confirms.
The [event-order test](../../pi/test/keep_address.test.mjs) runs crash, restart, second process, fork, copied file, reboot, hub outage, replaced hub database and second machine orders against the extension.
Separate Node tests cover `Keep` retries after Esc, promise rejections at `turn_end` and HTTP errors during a spill.
The Esc fixture uses the aborted `turn_end` callback as the cutoff for fresh posts.
A wake requires a matching request before completion, because a send attempt alone does not establish completion.

## Verification record

| Check | Result at `980fc5e` |
| --- | --- |
| TLC, `at-sync` | All 34 properties hold. TLC checked 3,320 distinct states to depth 18. |
| TLC, 51 model mutants | Each mutant violated its named property. |
| [Node conformance test](../../pi/test/pi_wake_ledger_conformance.test.mjs) | 310 traces, 6,237 steps and 68 event kinds match. |
| [JavaScript mutation runner](code_mutants.mjs) | The replay detects all 62 changes. Both clean controls pass. |
| [Pi 1.12.0 probe](live.mjs) | All four regression checks pass. |
| [Hub probe](hub.mjs) | One winner per notification, stable receipts and 201 ordered matches in three pages. |

The [corpus](traces.itf.jsonl.gz) contains 260 random walks and 50 witnesses from `at-sync`.
Quint used seed `0x5eed` and at most 22 steps per trace.
The SHA-256 of `traces.itf.jsonl.gz` is `5bb43358c0729e7b1afae2d3f59af17aae3a2a2fef80b1993aa8374d4ec986c3`.

The conformance test checks 2,360 transitions and 3,877 read-only inspections.
It compares the live ledger with the entries on the active branch.
The [session fixture](session.mjs) controls transport, timers, pending responses and Pi callbacks.
The test checks each delivery in order. A cursor of 130 alone cannot establish delivery of earlier frames.
History counts accepted messages, not disk writes.

The address change reuses the callback closure to exercise the ledger guard. A Pi reload normally creates a new runtime.
The tests inject malformed receipts and mismatched identities at callback boundaries. The client also validates wire responses.
The small replay fixture tests reducer inputs. The actual watcher uses 100-item pages and keeps the legacy fallback after a switch.

The mutation runner changes temporary copies, one location at a time.
Only a mismatch during replay counts as detection. The runner rejects syntax and import errors.

The [Pi probe](live.mjs) uses the Pi 1.12.0 runtime binding and `AgentSession` methods with a simulated provider boundary.
It also uses the real watcher with a local HTTP fixture.
The [hub probe](hub.mjs) checks competing pickups, saved results and three snapshot pages against a prebuilt Postbox CLI.

## Run the checks

Run these commands in Bash from the repository root.
Use Node.js 22.15 or later.
Set `FV_MJS` to the formal verification script.
Set `PI_PACKAGE` to the Pi 1.12.0 package folder.
Set `POSTBOX_BIN` to a prebuilt Postbox binary before the full Pi tests.

```bash
export JAVA_TOOL_OPTIONS=-Xmx2g _JAVA_OPTIONS=-Xmx2g
node "$FV_MJS" drift formal/pi-wake-ledger/fv.json
# Set a separate local server port for each Quint conversion.
hook='import { createServer } from "node:net";
import { once } from "node:events";
if (process.argv[2] === "verify") {
  const listener = createServer().listen(0, "localhost");
  await once(listener, "listening");
  const { port } = listener.address();
  listener.close();
  await once(listener, "close");
  process.argv.push("--server-endpoint=localhost:" + port);
}'
encoded=$(node -p 'encodeURIComponent(process.argv[1])' "$hook")
NODE_OPTIONS="--import=data:text/javascript,$encoded" \
  node "$FV_MJS" check formal/pi-wake-ledger/fv.json --workers 1
node "$FV_MJS" traces formal/pi-wake-ledger/fv.json
sha256sum formal/pi-wake-ledger/traces.itf.jsonl.gz
node --test pi/test/pi_wake_ledger_conformance.test.mjs
node formal/pi-wake-ledger/code_mutants.mjs
node formal/pi-wake-ledger/live.mjs
node formal/pi-wake-ledger/hub.mjs
test -x "$POSTBOX_BIN" || exit 1
pi_timed=pi/test/live_daemon.test.mjs
[[ -f "$pi_timed" ]] || { echo "verify-all error: ${pi_timed} is missing" >&2; exit 1; }
pi_tests=()
for file in pi/test/*.test.mjs; do [[ "$file" == "$pi_timed" ]] || pi_tests+=("$file"); done
node --test --test-concurrency=3 "${pi_tests[@]}"
node --test "$pi_timed"
```

## See Also

- [Formal verification overview](../README.md)
- [Pi extension guide](../../pi/README.md)
