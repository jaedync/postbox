# MCP session and daemon startup verification

Concurrent tool calls must share one peer registration.
Only a tool call may restart a stopped local daemon during recovery.
Shutdown must cancel timers and prevent late writes.
Local startup must publish credentials atomically in a private directory.

This model verifies the shipped code at the `syncCommit` recorded in [fv.json](fv.json).
Both callback races found at `fd63efb` are now fixed in the plugins and in the `at-sync` model.
The `at-sync` and `sampling` checks each pass all 15 invariants.

## Target and tool choice

This model covers [server.mjs](../../plugins/antigravity/mcp/server.mjs) and [daemon.mjs](../../plugins/antigravity/mcp/daemon.mjs) at the `syncCommit` recorded in [fv.json](fv.json).
All three plugins contain identical copies of both files.

This target has higher concurrency risk than two other plugin candidates:

1. `transitionWatchState` (`server.mjs:221-273`) updates the state of one `postbox_watch` call.
   [events-sse-wait](../events-sse-wait/README.md) verifies server-side `/api/wait` semantics.
2. [publish_files.mjs](../../plugins/antigravity/mcp/publish_files.mjs) handles each upload separately. It does not own a shared reconnect timer.

[The Quint model](mcpSessionFsm.qnt) describes the order of callbacks across `await` points, timers, HTTP replies, and child exits.
Quint 0.33.1 models each callback and its promise jobs as one action.
TLC checks every reachable state within the bounds, verifies fair progress, and reports shortest counterexamples.
`quint run --mbt` exports Informal Trace Format (ITF) walks for Node.js replay.

## Historical findings from `fd63efb` and shipped fixes

The two findings below reproduce callback races that existed at `fd63efb5688fe20db08730338ddb7cddac2edaf4` (`fd63efb`).
Historical reproduction citations refer to `plugins/antigravity/mcp/server.mjs` and `plugins/antigravity/mcp/daemon.mjs` at `fd63efb`.
Shipped fix citations refer to the synced plugin files at `syncCommit` in [fv.json](fv.json).
[live.mjs](live.mjs) runs the real handler with a read-only observation hook, native timers, and a local HTTP server.

### F1: Late connection resolution writes caches after shutdown

**Historical reproduction at `fd63efb`:** Violated `ShutdownQuiescesPeer` (`at-sync` at `fd63efb`).

1. Create a handler with `createMcpRequestHandler` and send `initialize` (`server.mjs:2371-2397`).
2. Let `registerInBackground` enter `Registering` and block `ensureConn` on `GET /healthz` (`server.mjs:1946-1956,2036-2057`).
3. Call `handle.shutdown()` before `/healthz` responds (`server.mjs:2312-2318`).
4. Answer `/healthz` with HTTP 200 `{}` so `inflightConn` resolves (`server.mjs:1949-1955`).
5. Inspect `session.conn`, `lastConn`, `session.registration.phase`, and `session.registerTask`.

At `fd63efb`, `ensureConn` wrote `session.conn` and `lastConn` without a close check (`server.mjs:1950-1954`).
The live probe at `fd63efb` observed both references after shutdown, and `session.conn` changed from absent to present.
The handler retained a connection, while `preparing()` prevented registration (`server.mjs:2040-2041,2058`). The phase stayed `Closed` with no task.
That result applied to a retained handler, because the stdio process exits after shutdown (`server.mjs:2560-2586`).

**Shipped fix and verification:** `ensureConn` now guards both cache writes with `if (!isClosed())` (`server.mjs:2117-2120`).
In [mcpSessionFsm.qnt](mcpSessionFsm.qnt), `at-sync` sets `CACHE_AFTER_CLOSE = false` and passes `ShutdownQuiescesPeer`.
The `mutant-late-cache` check removes this guard and violates `ShutdownQuiescesPeer`.
In [live.mjs](live.mjs), after `handle.shutdown()` and late `/healthz` resolution, both `session.conn` and `lastConn` stay empty.
The phase stays `Closed` with `registerTask` absent.
[replay.mjs](replay.mjs) checks the same sequence (`Initialize Shutdown Ready`), and [code_mutants.py](code_mutants.py) catches the `late-cache` mutation (`server.mjs:2117`).

### F2: An idle reconnect can request local startup after a stop

**Historical reproduction at `fd63efb`:** Violated `NoIdleDaemonRestart` (`at-sync-idle` at `fd63efb`).

1. Send `initialize` and answer the local health check with HTTP 200.
2. Reset `POST /api/peers/register` to clear `session.conn` and enter `Backoff` (`server.mjs:2297-2304`).
3. Fire the reconnect timer and answer preflight `GET /healthz` with HTTP 200 `{}` (`server.mjs:2042-2055`).
4. Stop the local daemon before `ensurePostboxConnection` sends its second `/healthz` check (`server.mjs:2057`, `daemon.mjs:1528-1530`).
5. Observe daemon startup with zero active tool calls (`daemon.mjs:1565-1616`).

At `fd63efb`, the first check ran in `registerInBackground` (`server.mjs:2046`), and the resolver checked health again before `spawn` (`daemon.mjs:1528,1594`).
The live probe at `fd63efb` ran this case and a heartbeat reset (`server.mjs:2218-2222`).
It also replayed the shortest TLC path: registration returned 401 and a second `initialize` started preflight from `Failed`.
The timer paths required only one `initialize`.
Each case made two resolver calls and zero tool calls. A real child process recorded `serve --local` and exited instead of starting a service.
The failed start left the handler in `Failed` with no automatic retry.

**Shipped fix and verification:** `registerInBackground` passes `lastConn === null` to `ensureConn` (`server.mjs:2224`), which forwards `allowSpawn` to `ensurePostboxConnection` (`server.mjs:2091,2113`).
Idle retries after a known connection run with `allowSpawn: false`.
In `ensurePostboxConnection`, a failed local `/healthz` check with `options.allowSpawn === false` throws `ECONNREFUSED` before credential bootstrap or child spawn (`daemon.mjs:1567-1569`).
Tool calls keep `allowSpawn: true` (`server.mjs:2101`).
If an active tool joins a failed idle lookup, `ensureConn` retries with `allowSpawn: true` while the handler is open (`server.mjs:2103-2112`).
In [mcpSessionFsm.qnt](mcpSessionFsm.qnt), `at-sync` sets `ALLOW_IDLE_SPAWN = false`, models joined tool retries in `afterLookup`, and passes `NoIdleDaemonRestart`.
The `mutant-idle-spawn` check removes the `allowSpawn` guard and violates `NoIdleDaemonRestart`.
In [live.mjs](live.mjs), all three real scenarios (`initialize`, `register`, and `heartbeat`) end in `Backoff` with zero daemon spawn and zero tool calls.
[replay.mjs](replay.mjs) checks the idle `Stopped` case (`Backoff`, `idleSpawn: false`) and shutdown during a joined lookup (`Closed`, `Quiet`).
It also checks tools joining a failed idle lookup and retrying with `allowSpawn: true` (`Connecting`, then `Online`).
[code_mutants.py](code_mutants.py) catches the `idle-spawn` mutation (`daemon.mjs:1567`).

## Properties

### Fifteen safety invariants

`Mutants` lists [fv.json](fv.json) checks on `at-sync` without `mutant-`.

| Invariant | Semantics | Mutants |
|---|---|---|
| `RegistrationPromisePhaseConsistency` | `Registering` has a task, probe, or dial for its generation; active requests match one task until drain. | `wrong-owner`, `sync-finally`, `retain-task` |
| `StaleProbeCannotDropCurrentRegistration` | A stale preflight reply, or one after a tool sets `registerTask` or `conn`, cannot change the active attempt. | `probe-owner`, `probe-success` |
| `SingleReconnectTimerInBackoffOnly` | Exactly one reconnect timer runs in `Backoff`; zero run in other phases. | `leak-retry`, `duplicate-retry`, `omit-retry` |
| `ConcurrentToolCallsShareOneRegistration` | At most one `/api/peers/register` request runs; waiting tools have a dial or `registerTask`. | `no-join` |
| `ShutdownQuiescesPeer` | After `shutdown`, the peer stays `Closed` with zero timers, zero intervals, and no late cache writes. | `keep-heartbeat`, `revive-closed`, `late-cache` |
| `RegisteredRequiresLiveGeneration` | `registrationGen` matches `attempts`; `Online` requires `conn`, matching `handle`, zero failures, and one matching interval. | `reuse-generation`, `no-heartbeat`, `wrong-handle` |
| `HeartbeatOwnership` | Only the current generation handles heartbeats. `401`/reset clear `conn`, `403` re-registers, `200`/`503` keep state. | `stale-heartbeat`, `ignore-forgotten`, `lose-on-503`, `keep-dead-connection` |
| `LocalPreflight` | `Retry` or `Initialize` with a lost local connection starts a `/healthz` probe for its generation. | `skip-local-check` |
| `RetryDeadline` | `Backoff` sets `delay` to `10`, `20`, or `25` ms from `failures`; other phases keep `0`. | `flat-retry`, `uncapped` |
| `RegistrationOutcome` | Success sets `Online`. A reset or 503 starts backoff. A 401, 403 or synchronous throw sets `Failed`. A reset or 401 clears the connection. | `reset-cache`, `all-transient`, `no-transient`, `drop-on-503` |
| `CloseCompensation` | At most one `/api/peers/disconnect` runs, zero before close; post-close `Accepted` runs one disconnect. | `no-compensation` |
| `NoIdleDaemonRestart` | Idle reconnect never spawns a local daemon; failed probes (`401`, `403`, `503`, `Timeout`) never enter `Rechecking`. | `ignore-health`, `idle-spawn` |
| `StartupBoundary` | `Remote` reaches `RemoteReady` without local setup; `BadDir`/`BadBind` reject unbound; local runs enforce `0700` and loopback. | `remote-mode`, `private-dir` |
| `AtomicCredentials` | Published files use `0600`. A bad scope, link or rename error leaves no new file. Temporary files do not remain. | `reject-link`, `wrong-scope`, `file-mode`, `no-rename`, `orphan-temp` |
| `DaemonOwnership` | Three cases start a child. Only a live `StartLocal` child gets `postbox.pid`. `StartFailed` rejects. Local success requires a token. | `stale-pid`, `no-pid`, `lose-local-token` |

A plain resolver error during background registration also sets `Failed`. A rejected tool lookup alone does not fail a concurrent preflight.
The tests distinguish a real startup rejection (`DialError`) from an injected transient refusal (`DialRefused`).

### Three temporal properties

[temporal.py](temporal.py) checks `at-sync` on the full transition relation (`8,629` distinct states, depth `18`).
TLC assumes weak fairness separately for connection replies, registration replies, preflights, heartbeats, and daemon startup.
Each continuously enabled class must eventually make progress. Shutdown, timers and tool calls do not satisfy that obligation.
This assumption does not guarantee successful registration or a specific response time.

- `AttemptsSettle`: Under `Fair`, every `Registering` state eventually leaves `Registering`.
- `DrainOnClose`: After closure, the registration, connection lookup, both preflights, and heartbeat eventually finish.
- `StartupSettles`: Under `Fair`, every `Resolving` startup eventually reaches `Rejected` or `LocalReady`.

## Mapping, assumptions, bounds, and exclusions

- **Node.js 26.13.1 rules:** Each action models one synchronous segment plus drained microtasks (`internal/process/task_queues.js:63-104`), without timer interleaving.
  `setTimeout` clears on fire; `setInterval` stays active until `clearInterval` (`timers.js:123-181`, `internal/timers.js:653-691`).
- **State projection:** `Peer` models one handler with `autoRegister: true` and `deduplicated: false`.
  `Online` means registered. `Failed` waits for a caller, while `Backoff` arms a timer.
  `Idle`, `Registering`, and `Closed` complete the six phases.
  `Dial` distinguishes foreground lookups (`Connecting`, `allowSpawn: true`) from idle rechecks (`Rechecking`, `allowSpawn: false`).
  If tools join a failed `Rechecking` lookup while the handler is open, `afterLookup` starts one shared `Connecting` retry.
  `Daemon` models `ensurePostboxConnection` across eleven separate fixtures (`Remote`, `Warm`, `Fresh`, `BadBind`, `BadDir`, `FileLink`, `WrongScope`, `RenameError`, `StartLocal`, `OtherWinner`, `StartFailed`).
  `boots` counts synchronous `Bootstrapping` entries. A thrown exception rejects the promise instead of emitting `FAIL`.
  `bound` records a local health request, not creation of a listening socket.
- **Bounds:** `MAX_ATTEMPTS = 3`, `MAX_PROBES = 2`, `MAX_TOOLS = 2` (TLC), `BASE_MS = 10`, and `CAP_MS = 25` (`10`, `20`, `25` ms).
  `MAX_ATTEMPTS` bounds new starts (`start` and `call`).
  A tool with a pending lookup can start generation four after two failed probes: `Initialize Ready Reset Retry Call Probe401 Retry Probe403 Ready`.
  Two preflights can overlap. Either response can arrive first. The model permits one pending heartbeat and one pending connection lookup.
  It checks the registration count independently. It issues peer operations from an online session and treats their first responses as immediate.
  It excludes tool failures outside `Online`, such as a send reset while registration remains in `Backoff`.
  The session model uses local connections. A separate replay checks that remote recovery skips local preflight.
- **Exclusions:** TLC excludes clock time, crash durability, arbitrary filesystem races, and concurrent starters beyond `OtherWinner`.
  The startup fixtures use a local IPv4 address or an explicit URL. They do not enumerate saved account configurations.
  The model excludes `autoRegister: false`, ACP deduplication, `refreshWorkspaceRoots`, metadata heartbeats, `stopManagedDaemon`, and Windows permissions.
  It also excludes keep-alive retry (`REUSED_SOCKET_RESET_CODES`), `startStdioServer`, and tools outside `postbox_open_ui` and `postbox_send`.

## Verification record, replay, and mutations

The results below apply to `syncCommit` in [fv.json](fv.json) on Linux with Node.js 26.13.1.

| Check | Result at `syncCommit` |
|---|---|
| TLC, `at-sync` (all 15 invariants) | Pass: `8,629` distinct states, depth `18`. |
| TLC, `sampling` (all 15 invariants) | Pass: `8,629` distinct states, depth `18`. |
| TLC, temporal properties | All `3` pass on `at-sync` (`8,629` distinct states, depth `18`); all `3` lost-callback controls caught. |
| [Corpus](traces.itf.jsonl.gz) | `232` walks (`220` random, `12` witnesses), `3,611` steps (`1,090` non-`Inspect`, `2,521` `Inspect`), `33` event kinds. |
| [Model mutants](fv.json) | All `39` mutants on `at-sync` violated their target invariant. All `41` manifest outcomes matched. |
| [Code mutants](code_mutants.py) | Replay detected all `39` JS mutations (`28` in `server.mjs`, `11` in `daemon.mjs`). Controls passed. |
| [Live probe](live.mjs) | F1 keeps both connection caches empty in `Closed`. F2 ends in `Backoff` with zero spawn across all `3` scenarios. |

The `sampling` variant increases the probability of overlap without adding transitions. It uses seed `0x5eed` and at most `16` steps.
TLC checks all reachable states within the bounds.
Corpus SHA-256: `85c7d7a3860c8ff99d08136d183a39fa10e03a23ce902ec0ac47765b278f2f23`.

### What replay compares and fakes

- **Compares:** [mcp_session_fsm_conformance.test.mjs](../../plugins/claude-code/test/mcp_session_fsm_conformance.test.mjs) checks byte-identity across all three plugins.
  [replay.mjs](replay.mjs) checks `#meta`, scenarios, action maps, all `33` events, and teardown (`Closed`, zero pending requests).
  Its `races()` suite checks late resolution after shutdown and stopped local daemons after preflight.
  It also checks tools that join a failed idle lookup and retry with `allowSpawn: true`.
  Separate tests cancel a watch during the lookup by request ID and by end of input.
  Other race tests cover five probe replies across overlap, online, and shutdown, plus stale heartbeats, the `25` ms cap, and `SyncThrow`.
  The corpus reaches two pending probes. The separate race tests deliver their replies in both orders.
  Eight simultaneous calls share one registration. A ninth call joins the same task before the response.
  [session.mjs](session.mjs) compares `22` peer fields, active timers, promises, and public state.
  The model records `stale`, `badBeat`, `badDial`, and `badHealth` as history flags. Replay checks the actual fields before and after each reply.
  [startup.mjs](startup.mjs) compares `10` `Daemon` fields, `0700`/`0600` modes, symlink refusals, zero `.tmp` files, JSON payloads, and errors.
- **Harness:** Replay runs the real reducers and handlers with HTTP over loopback (`Connection: close`) and temporary directories.
  [observe.mjs](observe.mjs) hooks `server.mjs` via `registerHooks` for `inspect()`, trace counters, and handler-local timers without replacing HTTP timers.
  [wire.mjs](wire.mjs) matches sockets via `diagnostics_channel` (`_http_client.js:630-633,1089-1153`), gates replies, resets sockets, and emits `"timeout"`.
  A native 100 ms timeout in `live.mjs` produced `{ ok: false, status: 0, body: null }`.
  [session.mjs](session.mjs) injects `DialRefused` and `SyncThrow`. [child.mjs](child.mjs) supplies synthetic CLI output and a child that stays alive or exits.
  To test early exit, the fixture advances the resolver clock beyond the startup deadline before the last health response.
  The resolver uses real filesystem calls (`fs.js:774-784,1351-1362,2472-2485` in Node.js 26.13.1).

### Mutation and temporal controls

[code_mutants.py](code_mutants.py) runs each edit in a temp copy with fresh `TMPDIR` and rejects leftover temp files.
It runs clean before and after controls, a negative control (`server.mjs:289`, `failures: 0 + 0`, passes), and a positive control (`failures: 1`, fails).
Only exit `42` with `MISMATCH trace <label> field <name>` counts as a kill.
[temporal.py](temporal.py) verifies all three temporal properties on `at-sync` (`8,629` distinct states, depth `18`).
It also detects all three lost callbacks: registration, a connection lookup after close, and the final daemon health reply.

## Run the checks

Run these commands in Bash from the repository root. Checks passed on Linux with Node.js 26.13.1.
Set `FV_MJS` to `fv.mjs`. Put Quint `0.33.1`, Java 21, and Python 3 on `PATH`.
[endpoint.mjs](endpoint.mjs) assigns a free `localhost` port per `quint verify` run; `TMPDIR` isolates temp files.

```bash
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export TMPDIR="$tmp"
export NODE_OPTIONS="--import=$PWD/formal/mcp-session-fsm/endpoint.mjs"

node "$FV_MJS" drift formal/mcp-session-fsm
node "$FV_MJS" check formal/mcp-session-fsm --workers 1
node "$FV_MJS" check formal/mcp-session-fsm --only mutant-late-cache --only mutant-idle-spawn --trace --workers 1
node "$FV_MJS" traces formal/mcp-session-fsm
sha256sum formal/mcp-session-fsm/traces.itf.jsonl.gz

unset NODE_OPTIONS
python3 -I formal/mcp-session-fsm/temporal.py
node --test plugins/claude-code/test/mcp_session_fsm_conformance.test.mjs
node formal/mcp-session-fsm/live.mjs
python3 -I formal/mcp-session-fsm/code_mutants.py
```

## See Also

- [Formal verification models](../README.md)
- [Event journal, SSE, and wait verification](../events-sse-wait/README.md)
- [Architecture](../../docs/ARCHITECTURE.md)
