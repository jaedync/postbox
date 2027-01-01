# Session address verification

An address receives private messages. If two windows have the same address, one of them reads messages that are not its own.
If a start gets a new address too easily, the messages that wait at the old address are lost for the session.

[Quint](sessionAddress.qnt) defines the address book of the hub, the windows of a session and the clients from before this rule.
TLC checks every reachable state of each fixture.
The [Rust replay](../../crates/postbox-core/tests/session_address_conformance.rs) runs the traces of the model against the address book.
[Session addresses](../../docs/SESSION_ADDRESSES.md) gives the rule in words.

## Safety properties

The last column gives the [manifest](fv.json) names without the `mutant-` prefix.

| Property | Promise | Mutants |
| --- | --- | --- |
| `OneReader` | No message goes to two windows, at the same time or later. | `open-unchecked` |
| `Private` | A window reads only the messages of its own session. | `any-principal`, `any-session` |
| `NoLoss` | A connected window has each message to its address, also those from before its start. | `skip-waiting`, `one-journal` |
| `Patient` | Nobody gets the address of a window that is connected, or that was connected a moment ago. | `hub-start-frees`, `late-close`, `no-stream-grace`, `no-start-grace`, `beat-ignored`, `take-at-once`, `old-client-takes` |
| `WindowKeepsAddress` | A window that runs keeps its address while nobody else has it. | `forget-own`, `free-before-current` |
| `NoSpareAddress` | A session has no more addresses than it had clients at one time. An older client counts while it has an address of the session. After a new database, one from an older client or another login can come on top. | `no-wait`, `no-wait-older` |
| `LatestFirst` | Of two free addresses, a start takes the one in use last. The hub stop is a use of each open stream. | `oldest-first`, `stop-is-no-use` |
| `OneWatcher` | An answer of the owner goes to one window. | `idle-keeps-holder`, `stream-after-refusal`, `beat-ends-doubt`, `claim-keeps-stream`, `current-before-doubt` |
| `NoWatchLost` | The only window of a session waits for the answers to all questions of the session. | `work-stays`, `older-takes-questions` |
| `PresentStays` | An address that an older client used goes to the session that had it last. | `record-for-owned`, `any-older` |

## Faults that the model found

### An address after a new database

The first version of the hub looked for a free address before it looked at the address that a window has now.

1. Two windows of one session run, with the addresses A and B.
2. The hub starts with a new database.
3. The first window gets A again, and stops.
4. The second window registers and says that it has B.

The hub gave A to the second window, and the messages to B had no reader.
Now the address that a window has comes first. The check `mutant-free-before-current` keeps this order.

### The order after a hub stop

The hub saved the time of a use when a stream opened, and again when it closed. A hub that stops saves nothing.

1. Two windows of one session run, with the addresses A and B. B opened its stream later.
2. The window with B stops. The window with A goes on.
3. The hub stops, and the window with A stops too.
4. The hub starts, and the session starts.

The session got B, although A was in use last. Now an open stream has no time in the database, and the next hub start gives it one.
The check `mutant-stop-is-no-use` keeps this rule.

### A stream before the answer to a claim

A window that lost its connection claims its address again. The hub grants it, and the answer gets lost.

1. The first window has the address A and waits for the answer to a question. Its connection breaks for longer than the grace.
2. The second window goes on with this question.
3. The first window claims, and the hub gives A to it again. The answer gets lost.
4. The old event stream of the first window connects again, because the window has A.

Both windows waited for the same answer. Now a window has no event stream from the start of a claim until its answer.
The checks `mutant-stream-after-refusal` and `mutant-claim-keeps-stream` keep this rule.
The [watch test](../../pi/test/window_watch.test.mjs) shows it with a real hub.

### An idle address without a record

The hub starts with a new database, so it has no record of an address that a window used before.

1. A start names this address and gets another one. It goes on with the questions of the idle address.
2. The old window wakes and claims its address. The hub had no record, so it knew nothing about the start that has its questions.

Both windows waited for the same answer. Now the hub writes a record for each idle address that its database never saw.

### An older client in the address of a window

An older client can take an address while its window sleeps. The hub then deletes the record of the address.

1. The window with the address A waits for an answer, and sleeps. An older client takes A, and ends.
2. The second window claims, and the hub names A as idle. The answer is slow.
3. The first window wakes and claims A. The hub gave it at once, because this window had it.

Both windows waited for the same answer. Now the first window waits until no other window of the session is in doubt.
The check `mutant-current-before-doubt` keeps this rule. The [watch test](../../pi/test/window_watch.test.mjs) shows it with a real hub.

### An address too many after an older client

An older client can have the address A while two windows run, so the session gets a third address.

1. The first window sleeps, and an older client takes A. The second window has B.
2. The first window claims. The hub gives it C, but the answer gets lost, and the window sleeps again.
3. The older client ends. The first window claims A, and the hub gives it.

The property counted the windows only, so it failed. No question or message gets lost: C waits for a later window, as the address of an ended window does.
The property counts the older client now, and only while it has the address. The version before has the same rule.

## Faults that a review found

### The questions at an address that an older client took

A window asked the owner at the address A, and ended. An older client took A and went on.
The next window got another address, and the hub did not name A as idle, because a client used it. Nobody waited for the answer.

The questions belong to the session, and only the messages go to the older client. Now the hub names such an address.
The fixtures had no question together with an older client. Now `older-client-takes` has both, and `mutant-older-takes-questions` keeps the rule.

### The end of a doubt

A heartbeat ended the doubt about an answer that was still on its way.

1. A window claims, and the hub grants. The answer is slow.
2. A heartbeat of the window arrives. The hub took it as proof that the window has the address and its questions.
3. Another window starts and goes on with questions that the slow answer also names.

The first model had no late answers, so it could not show this fault. Now it has them, and the hub keeps the doubt until its time or the stream.
The check `mutant-beat-ends-doubt` keeps this rule.

### An address in two session files

Older clients chose short random names. Two sessions of one login had the same address X in their files: an old one for session A, the present one for session B.

1. Session A starts first after the update. The hub gave it a record for X, because X was idle.
2. Session B starts. The hub gave it a new address, and a second window of A got X with the messages for B.

The model had no address with an owner and without a record that a second session names. Now the check `shared-old-address` has one.
The hub writes no record for such an address, and only the latest address in a file goes to its session.
The checks `mutant-record-for-owned` and `mutant-any-older` keep these rules. The [test](../../pi/test/older_address.test.mjs) shows them with a real hub.

## Scope and bounds

Each check runs separately, because all windows and clients together have too many states.

| Check | Fixture |
| --- | --- |
| `at-sync` | Two windows of one session, a client from before this rule, one hub start and one message. |
| `other-session` | One window of the session, a window of another principal or of a copied file, one hub start and one message. |
| `three-windows` | Three windows of one session with one stream each, without a hub start or a message. |
| `two-messages` | Two windows of one session and two messages, without a hub start. |
| `hub-start-order` | Three windows of one session with one stream each and one start of the hub with its database. No message, no lost connection and no lost answer. |
| `shared-old-address` | Two windows of one session and one of another session with a common older address. The rest is as in `hub-start-order`. |
| `questions` | Two windows of one session, one question to the owner and one hub start. |
| `older-client-takes` | As in `questions`, with an older client that can take the address of a window. One stream for each address, and the hub starts with its database. |
| `older-client-steady-hub` | As in `older-client-takes`, but the hub runs all the time. |

Both fixtures with `older-client` in the name leave out two variables, so they have fewer states and the same steps:

- `used` is the order in which windows used the addresses. Only the check of `LatestFirst` reads it, so this property says nothing there. `at-sync` checks it with an older client.
- `saved` is the last message that a session file knows. Only a read of messages uses it, and these fixtures have no message.

`hub-start-order-full` also has lost answers and a new database, and `two-messages-full` has a hub start. They are too large for a normal run.

A hub start keeps the database or has a new one.
The end of a process, the end of its stream at the hub, and a lost answer are separate steps.
The graces are 1, 2 and 2 ticks. The hub uses 3, 15 and 35 seconds.

The model leaves out:

- progress: it does not show that a window gets an address in the end
- a copy of a session file from before the update that has the same latest address as the original
- the questions of an older client
- a window that runs while an older client takes the address of another one: it goes on with the questions there after its next claim
- how a window finds out that its session file moved or is a copy
- after a new database, a login that names the address of another one in its session file: no owner is left
- a new random name that equals a name of the lost database
- a new database while two windows count on the same address, because one of them slept past its grace
- a heartbeat of an older client that comes later than the grace of a hub start
- names that a user chose, which several processes can share
- more than one question, and two questions about one page

The [process test](../../pi/test/session_address.test.mjs) runs real hubs and real Pi processes: kill -9, clean stops, two windows, copies, forks, hub starts and a new database.

## Verification record

The rules for the address of an older client changed in `1f0059a`.
In a fixture without an older client, each address with an owner has a record. So the rules change nothing there, and a result from before them still counts.
`at-sync`, `other-session` and `older-client-takes` have an older client, so they ran again on this version.

| Check | Result |
| --- | --- |
| TLC, `questions` | All properties hold: 1,021,577 distinct states, depth 49. |
| TLC, `two-messages` | All properties hold: 3,138,674 distinct states, depth 46. |
| TLC, `hub-start-order` | All properties hold: 2,478,809 distinct states, depth 41. |
| TLC, `at-sync` | All properties hold: 6,834,157 distinct states, depth 44. `NoSpareAddress` did not count the older client yet, so it was stricter. |
| TLC, `older-client-steady-hub` | All properties hold: 991,514 distinct states, depth 75. |
| TLC, `older-client-takes` | All properties hold: 3,805,392 distinct states, depth 76. |
| TLC, `shared-old-address` | All properties hold: 491,145 distinct states, depth 33. |
| TLC, `other-session` | All properties hold: 3,692,354 distinct states, depth 26. `NoSpareAddress` leaves out another login after a new database, which is a known limit. |
| TLC, `three-windows` | Open. No violation in 6,349,051 distinct states up to depth 23. |
| TLC, `hub-start-order-full` | Open. No violation in 9,665,578 distinct states up to depth 26. |
| TLC, `two-messages-full` | Open. No violation in 9,560,781 distinct states up to depth 23. |
| Random runs | 5,000 runs of up to 40 steps found no violation in `at-sync` and `shared-old-address`. Last run at `9c21854`. |
| TLC, 27 model mutants | 25 violate their named properties. `late-close` and `free-before-current` are open: no violation in 25 minutes each, in 3,571,959 and 2,140,481 distinct states. |
| Rust replay | 318 traces and 9,378 steps match. |
| [Rust mutation runner](code_mutants.mjs) | The replay detects 32 of 32 changes at `8dc3c77`. Both clean controls pass. |

The [corpus](traces.itf.jsonl.gz) comes from the fixture `replay`, which has all windows and clients together.
It is too large for TLC, so it only makes traces.

In the first corpus, most runs came to an end too early: 1,120 starts of a window gave only 81 streams.
No hub start had an open stream or more than one address in the database. So the replay missed eight changes.
Now a die in the fixture makes a hub start, the end of a process and a tick rare.
The die is not in the other fixtures, so their results stay the same.

Random runs still show some rules rarely, and three of them not at all: those of `current-before-doubt`, `none-older` and `idle-from-running`.
Seven witnesses add a trace for each of these rules. Each trace ends with the step that shows the rule:

| Witness | Step | Changes that it detects |
| --- | --- | --- |
| `witnessCurrent` | After a new database, a window claims the address that it has, and another one is the latest in the file. | `current-waits` |
| `witnessSlept` | A window slept, and an older client had its address. It claims while another window is in doubt. | `current-before-doubt` |
| `witnessOlderIdle` | A start finds the address of an older client in the file, but not as the latest one. | `any-older` |
| `witnessOlderUnknown` | As before, but the new database never saw the address. | `none-older` |
| `witnessHubStop` | The hub starts again. Two windows ran until the stop, and a third address was in use before. | `hub-stop-is-no-use` |
| `witnessUnseen` | A window gets its address, and the hub writes a record for another one that its new database never saw. | `idle-without-record`, `idle-comes-last` |
| `witnessOtherWork` | A window claims. Another window that runs went on with the work of a third address. | `idle-from-running` |

## Run the checks

Set `FV_MJS` to `fv.mjs` of the `formal-verification` skill, and use Quint `0.33.1`. The checks take more than one hour.

```sh
node "$FV_MJS" check formal/session-address/fv.json --workers 16
node "$FV_MJS" drift formal/session-address/fv.json
node "$FV_MJS" traces formal/session-address/fv.json
cargo test --offline -p postbox-core --test session_address_conformance
node formal/session-address/code_mutants.mjs
```

## See Also

- [Formal Verification Models](../README.md)
- [Session addresses](../../docs/SESSION_ADDRESSES.md)
- [Pi Wake Ledger Verification](../pi-wake-ledger/README.md)
