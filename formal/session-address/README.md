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
| `NoSpareAddress` | A session has no more addresses than it had windows at one time. | `no-wait` |
| `LatestFirst` | Of two free addresses, a start takes the one in use last. The hub stop is a use of each open stream. | `oldest-first`, `stop-is-no-use` |
| `OneWatcher` | An answer of the owner goes to one window. | `idle-keeps-holder`, `stream-after-refusal` |
| `NoWatchLost` | The only window of a session waits for the answers to all questions of the session. | `work-stays` |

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

Both windows waited for the same answer. Now a window has no event stream from a refusal until the answer to its claim.
The check `mutant-stream-after-refusal` keeps this rule. The [watch test](../../pi/test/window_watch.test.mjs) shows it with a real hub.

## Scope and bounds

Each check runs separately, because all windows and clients together have too many states.

| Check | Fixture |
| --- | --- |
| `at-sync` | Two windows of one session, a client from before this rule, one hub start and one message. |
| `other-session` | One window of the session, a window of another principal or of a copied file, one hub start and one message. |
| `three-windows` | Three windows of one session with one stream each, without a hub start or a message. |
| `two-messages` | Two windows of one session, one hub start and two messages. |
| `hub-start-order` | Three windows of one session with one stream each and one hub start. No message and no lost connection. |
| `questions` | Two windows of one session, one question to the owner and one hub start. |

A hub start keeps the database or has a new one.
The end of a process, the end of its stream at the hub, and a lost answer are separate steps.
The graces are 1, 2 and 2 ticks. The hub uses 3, 15 and 35 seconds.

The model leaves out:

- progress: it does not show that a window gets an address in the end
- a copy of a session file from before the update, because it names the same address as the original
- a new random name that equals a name of the lost database
- a new database while two windows count on the same address, because one of them slept past its grace
- a heartbeat of an older client that comes later than the grace of a hub start
- names that a user chose, which several processes can share
- more than one question, and two questions about one page

The [process test](../../pi/test/session_address.test.mjs) runs real hubs and real Pi processes: kill -9, clean stops, two windows, copies, forks, hub starts and a new database.

## Verification record

| Check | Result |
| --- | --- |
| TLC, `at-sync` | All 7 properties hold: 2,060,593 distinct states, depth 35. |
| TLC, `other-session` | All 7 properties hold: 1,765,296 distinct states, depth 24. |
| TLC, `three-windows` | All 7 properties hold: 4,092,479 distinct states, depth 39. |
| TLC, `two-messages` | All 7 properties hold: 3,113,512 distinct states, depth 31. |
| TLC, 16 model mutants | Each mutant violated its named property. |
| Rust replay | 311 traces and 9,225 steps match. |
| [Rust mutation runner](code_mutants.mjs) | The replay detects all 19 changes. Both clean controls pass. |

The [corpus](traces.itf.jsonl.gz) comes from the fixture `replay`, which has all windows and clients together.
It is too large for TLC, so it only makes traces.

## Run the checks

Set `FV_MJS` to `fv.mjs` of the `formal-verification` skill, and use Quint `0.33.1`. The checks take about 25 minutes.

```sh
node "$FV_MJS" check formal/session-address/fv.json --workers 4
node "$FV_MJS" drift formal/session-address/fv.json
node "$FV_MJS" traces formal/session-address/fv.json
cargo test --offline -p postbox-core --test session_address_conformance
node formal/session-address/code_mutants.mjs
```

## See Also

- [Formal Verification Models](../README.md)
- [Session addresses](../../docs/SESSION_ADDRESSES.md)
- [Pi Wake Ledger Verification](../pi-wake-ledger/README.md)
