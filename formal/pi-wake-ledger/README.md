# Pi wake ledger verification

Each accepted wake must remain recoverable until one completed turn accounts for its ID.
A failed dispatch can stall a topic. An incorrect recovery decision can start work twice or skip a reply.
These transitions affect delivery across sessions. Rendering and heartbeat timing have narrower effects.

[Quint 0.33.1](piWakeLedger.qnt) defines the typed transitions. TLC checks every reachable state within each fixture and reports short counterexamples.
Quint also generates Informal Trace Format (ITF) walks for [Node replay](../../pi/test/pi_wake_ledger_conformance.test.mjs).
The [manifest](fv.json) records the code at `2ab352a` and the expected results. The proposed repairs apply only to the model.

## Findings at `2ab352a`

### 1. A fresh post skips an interrupted batch in the archive

1. Submit forum note 1.
2. Advance the clock by 5,000 ms.
3. Start a turn with that batch in the request.
4. Abort the turn.
5. Settle the run.
6. Reset the journal cursor to zero.
7. Submit a new human note 1 on the same topic.
8. Reload the session.

At step 7, `retain_topic` scans only `pending` (`index.mjs:467-479,1175-1178`).
The archived batch stays `Interrupted` instead of becoming `Retained`. The archive does not block the new window.
Reload clears both overlays. Even without a reset, reload starts recovery for a retained batch (`index.mjs:1326-1337,1514-1515`).

The Pi probe recorded one extra send with the same batch ID in both cases. Context filtering kept one copy.
The code supports crash recovery. The stricter policy distinguishes an interrupted batch that a later post supersedes from other unfinished work.
The model checks both maps and preserves that decision across reload.

### 2. A failed send leaves a queued batch without a retry

1. Submit a forum post.
2. Inject a synchronous `sendMessage` exception at dispatch.
3. Advance the clock to the quiet deadline.
4. Submit a fresh note on the same topic.
5. Advance the clock by another 5,000 ms.

The extension clears `held` before dispatch and leaves the overlay at `Queued` (`index.mjs:979-1000,1086-1090`).
The first durable batch stays `Ready`. The fresh note stays `Waiting`.
The injected exception produced one attempt and zero history messages at idle and at a busy turn boundary.

Pi 1.12.0 also reports a rejected `_prepareRun` through `send_message`, outside the extension's catch block.
The probe recorded the same stall. At a busy boundary, Postbox requested a continuation after the only send failed. Pi rejected the request because the context had no new input.
The model assumes a failure signal and restores the failed item to `held`. It schedules a retry at the next boundary or idle check.

### 3. Two stale responses after overflow lose 129 events

1. Open replay at sequence zero.
2. Send matching frames 1 through 129 to exceed `MAX_PENDING = 128`.
3. Return a timeout or an empty batch with `lastSeq: 0`.
4. Return another timeout or empty batch at zero.
5. Send frame 130.

At step 2, the reducer sets `through = 129` and `spilled = true`, then clears `pending`.
The first response clears `spilled` but leaves `through = 129` and `after = 0`.
The second response enters `Live` with zero ready events (`replay.mjs:61-64,88-91`). All four response pairs lost events 1 through 129.

The real `PostboxWatcher` requested offsets 0 and 0 from an HTTP fixture. It delivered only event 130.
The fixture supplied two stale empty pages. The probe confirms client data loss under that input, not that a consistent hub produces it.

`witnessDoubleDrain` and `witnessDoubleBatch` each end with zero deliveries. In `witnessSuffixOnly`, frame 130 arrives before the replies. Only that frame survives.

Normal overlap gives a different result. Full pages through 100 and 200 both set `hasMore: true`.
The second page reaches the spill boundary and ends HTTP replay (`replay.mjs:76-91`).
SSE supplied event 201, so the watcher delivered all 201 events.
The proposed model keeps the spill boundary until a complete snapshot covers the missing range.

### 4. A fresh post between Esc and settlement can stay blocked

1. Start an empty request.
2. Accept the first addressed forum batch while Pi runs the request.
3. Abort the turn before the request includes that batch.
4. Deliver another human post on the same topic before `agent_settled`.
5. Settle with `aborted: true`.
6. Advance the clock by 60 seconds.

At step 4, the first batch still has the `Queued` overlay. The new post cannot retain it yet.
Settlement changes the first batch to `Interrupted` after the schedule check (`index.mjs:499-512,1128-1142`).
The window stays hidden (`forum.mjs:60-77`). The probe recorded one pickup and one send without a new turn.

Moving step 4 after settlement produced two pickups. The second send started a turn.
The model treats the abort boundary as the cutoff. After `set_aside`, it checks fresh posts again and schedules their windows.

## Safety properties

The table lists all 34 safety invariants and the mutant for each property.

| Property | Safety Guarantee | Mutant | Seeded Mutation |
| --- | --- | --- | --- |
| `NoLostOrDuplicateDelivery` | Each accepted ID stays pending or archived until its single completion. | `discard-archive` | `index.mjs:384` drops the evacuation write. |
| `EpochArchiveConsistency` | A fresh post retains the interrupted batch on its topic in either map. | `omit-retain` | `index.mjs:475` omits the retention transition. |
| `NoRevivedBatch` | Reload starts recovery for an unfinished batch unless a later post supersedes it. | `skip-archive` | `index.mjs:1106` skips every archived recovery. |
| `ResetIsolation` | Reset increments the epoch and rebases the cursor before sequence reuse. | `reuse-epoch` | `index.mjs:375` reuses the old epoch. |
| `CompletionCache` | The delivered cache contains only completed sequences from the current epoch. | `forget-delivered` | `index.mjs:323` drops the delivered sequence. |
| `BusyDeliveryLivenessSafety` | Pi or the held queue accounts for each queued forum batch. | `drop-queued` | `index.mjs:1090` marks the batch and does not schedule it. |
| `HeldOwnership` | Held wakes remain outstanding and separate from sent wakes. Idle sessions keep a timer. | `no-idle-watch` | `index.mjs:1028` skips the idle watch during compaction. |
| `ExactTurn` | A request matches the outstanding IDs in its history across both maps. | `current-only` | `index.mjs:1205` rejects archived context matches. |
| `BoundaryContinuation` | An unread boundary append requests a continuation before the next request. | `no-continuation` | `index.mjs:1249` omits the continuation request. |
| `Interruption` | Abort changes an included queued batch to interrupted. | `ignore-abort` | `index.mjs:493` keeps a stopped request queued. |
| `QueueOnce` | Pi accepts each ID once per runtime, with one possible recovery copy after reload. | `double-send` | `index.mjs:988` submits the same message twice. |
| `DeferredStart` | When Pi defers a turn start during settlement, the ledger arms the start watchdog. | `no-start-watch` | `index.mjs:993` omits the deferred start watchdog. |
| `SingleOwnerForumPickup` | Only the winning batch can deliver. A negative recovery result also binds a late request. | `ignore-owner` | `index.mjs:362` also dispatches rejected notifications. |
| `ReceiptValidation` | A receipt with a foreign ID requires a retry. | `foreign-id` | `forum.mjs:20` allows an ID outside the request. |
| `StaleReceipt` | A receipt from the old epoch adds no pickup entry. | `late-receipt` | `index.mjs:1043` ignores the epoch after the pickup await. |
| `RecoveryAddress` | After a peer rename, pickup recovery includes the previous peer address. | `old-address` | `index.mjs:1041` omits the previous peer address. |
| `PickupResult` | Each valid response records one decision, including empty acceptance. | `omit-pickup` | `index.mjs:1045` skips the pickup entry. |
| `ReplaySpillCompleteness` | Replay stays active until a complete snapshot covers the spill. | `no-spill-flag` | `replay.mjs:54` drops the spill flag on overflow. |
| `BufferBound` | The queue stays within the cap and preserves the outstanding spill boundary. | `over-cap` | `replay.mjs:52` allows one extra pending frame. |
| `ReplayOrder` | An intermediate page advances to its last match and returns the expected ordered interval. | `old-after` | `replay.mjs:86` leaves the cursor before the page. |
| `SnapshotFence` | A timeout or snapshot below the spill cannot end replay. | `early-drain` | `replay.mjs:61` treats an old timeout as current. |
| `RebaseClearsQueue` | A stream rebase clears buffered frames from the previous sequence space. | `ignore-rebase` | `replay.mjs:35` ignores the reset boundary. |
| `ClosedIsFinal` | After cancellation closes replay, replay stays closed and never enters the live state. | `live-close` | `replay.mjs:33` switches to live on cancellation. |
| `PeerReplayFailClosed` | Only a matching release and sufficient offline evidence allow replay in the ten peer cases. | `hub-slack` | `index.mjs:580` gives hub timestamps local slack. |
| `VerifiedOnly` | An identity for a different peer cannot enable handoff replay. | `wrong-peer` | `index.mjs:626` accepts a mismatched identity. |
| `InboxContinuity` | Recovery keeps direct and forum wakes while it rewinds handoffs to registration. | `skip-rewind` | `index.mjs:916` resumes at the latest message instead of registration. |
| `SuppressSelf` | The connection checks the canonical actor and drops self-authored wakes. | `self-wake` | `connection.mjs:93` ignores the canonical actor. |
| `WakeFilter` | The connection wake filter admits wake traffic and drops digest events. | `allow-digest` | `connection.mjs:104` accepts digest traffic. |
| `ResumeCursor` | Every frame advances the cursor, including a suppressed frame. | `stale-cursor` | `connection.mjs:202` keeps the previous cursor. |
| `RetryDeadline` | A retry respects both the delay and the attempt count. | `early-retry` | `connection.mjs:246` opens the transport before the deadline. |
| `OneContextCopy` | A request includes one copy per ID, even after recovery. | `duplicate-context` | `index.mjs:1193` keeps both copies. |
| `RequestRescue` | Before settlement, unread text requests another model call. | `omit-rescue` | `index.mjs:1125` skips that request. |
| `FreshTopicProgress` | A fresh post after abort has a visible window or starts pickup after settlement. | `block-retained` | `forum.mjs:60` blocks a retained topic. |
| `MatchAdvances` | The subscription cursor reaches the end of each output interval. | `drop-matches` | `client.mjs:870` skips every match. |

## Scope and bounds

The covered JavaScript files are [index.mjs](../../pi/src/index.mjs), [forum.mjs](../../pi/src/forum.mjs), [replay.mjs](../../pi/src/replay.mjs), [connection.mjs](../../pi/src/connection.mjs) and [client.mjs](../../pi/src/client.mjs).
[notifications.rs](../../crates/postbox-store/src/notifications.rs) defines pickup ownership. [events.rs](../../crates/postbox-server/src/events.rs) defines snapshot cursors.

TLC explores eleven separate fixtures:

- `Topic`, `Busy`, `Collision` and `Compact` use two wake IDs, one reset to zero and at most one send failure.
  They cover a fresh post on either topic, a completed or aborted turn, a deferred start and a compaction boundary.
- `EscGap` checks one fresh addressed reply before or after settlement of an aborted run.
- `Pickup` starts two sessions with separate batches for one notification. The first session can rename once and issue two requests.
  A delayed transaction can run before or after a recovery request.
- `Spill` starts with frames 1 through 127. It accepts up to 130 live frames and reads up to 201 matches in pages of 100.
  `shortPage` permits two stale replies at cursor zero (`r.checks < 2`). Each can be a timeout or an empty batch.
  `Pages` opens at head 5 and tests smaller pages, reset, overlap and cancellation. Both use consecutive sequences.
- `Transport` allows two frames and two attempts per retry sequence. `Access` checks ten release and presence cases.
  `Identity` permits one direct message and one forum reply before verification.

The model checks bounded safety. It excludes eventual progress, arbitrary sequence gaps, storage failures, model providers and combinations across fixtures.
A wake needs a matching request before completion. A send attempt alone does not establish completion.

## Verification record

| Check | Expected result |
| --- | --- |
| `at-sync` and `at-sync-reload` | Violate `EpochArchiveConsistency` and `NoRevivedBatch`. |
| `at-sync-send` | Violates `BusyDeliveryLivenessSafety`. |
| `at-sync-spill` and `at-sync-buffer` | Violate `ReplaySpillCompleteness` and the boundary clause of `BufferBound`. |
| `at-sync-esc` and `at-sync-boundary` | Violate `FreshTopicProgress` and `BoundaryContinuation`. |
| `at-sync-snapshot` | A second stale response violates `SnapshotFence`. |
| `at-sync-rest` | The other 26 properties hold. |
| `fixed` | All 34 properties hold under the proposed policies. |
| 34 model mutants | Each change to `fixed` breaks its named property. |

The corpus contains 260 random walks and 40 witnesses from `at-sync` with seed `0x5eed` and at most 22 steps each.
The SHA-256 of `traces.itf.jsonl.gz` is `e0b9ceb21c965cf21011429ecfbc916b1e07d58d68a715c36decf9fe1392f12b`.
Node checks 6,112 steps, including 3,814 read-only inspections. The test adds an observation method in memory and compares the live ledger with the branch fold.
The [session fixture](session.mjs) controls transport, timers, pending responses and Pi callbacks.
The test compares the first and last deliveries with the model. A cursor of 130 alone cannot establish delivery of earlier frames.
It simulates rejected preparation before the first request. The history observation counts accepted messages, not disk writes.

The address change reuses the callback closure to exercise the ledger guard. A Pi reload normally creates a new runtime.
The tests inject malformed receipts and mismatched identities at callback boundaries. The client also validates wire responses.
The small replay fixture tests reducer inputs. The actual watcher uses 100-item pages and keeps the legacy fallback after a switch.

The [mutation runner](code_mutants.mjs) requires a replay mismatch for each of 45 changes in temporary copies and passes both clean controls.

The [Pi probe](live.mjs) uses the Pi 1.12.0 runtime binding and `AgentSession` methods with a simulated provider boundary.
It also uses the real watcher with a local HTTP fixture.
The [hub probe](hub.mjs) checks competing pickups, saved results and three snapshot pages against a prebuilt Postbox CLI.

## Run the checks

Run these commands in Bash from the repository root. Use Node.js 22.15 or later.
Set `FV_MJS` to the formal verification script. Set `PI_PACKAGE` to the Pi 1.12.0 package folder.
Set `POSTBOX_BIN` to a prebuilt Postbox binary before the full Pi tests.

```bash
export JAVA_TOOL_OPTIONS=-Xmx2g _JAVA_OPTIONS=-Xmx2g
node "$FV_MJS" drift formal/pi-wake-ledger/fv.json
node "$FV_MJS" check formal/pi-wake-ledger/fv.json --workers 1
node "$FV_MJS" check formal/pi-wake-ledger/fv.json --only at-sync-snapshot --workers 1 --trace
node "$FV_MJS" traces formal/pi-wake-ledger/fv.json
node --test pi/test/pi_wake_ledger_conformance.test.mjs
node formal/pi-wake-ledger/code_mutants.mjs
node formal/pi-wake-ledger/live.mjs
node formal/pi-wake-ledger/hub.mjs
test -x "$POSTBOX_BIN" || exit 1
pi_timed=pi/test/live_daemon.test.mjs
[[ -f "$pi_timed" ]] || { echo "verify-all error: ${pi_timed} is missing" >&2; exit 1; }
pi_tests=()
for file in pi/test/*.test.mjs; do [[ "$file" == "$pi_timed" ]] || pi_tests+=("$file"); done
node --test "${pi_tests[@]}"
node --test "$pi_timed"
```

## See Also

- [Formal verification overview](../README.md)
- [Pi extension guide](../../pi/README.md)
