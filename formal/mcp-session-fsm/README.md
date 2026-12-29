# MCP session and daemon startup verification

Concurrent tool calls must share one peer registration.
Only a tool call may restart a stopped local daemon during recovery.
Shutdown must cancel timers and prevent late writes. Local startup must publish credentials atomically in a private directory.

At `fd63efb`, two callback sequences violate these rules.
A late resolver writes both connection caches after shutdown. An idle reconnect can start a daemon after a successful health check.
The `fixed` model checks two proposed changes. The plugin code still has both behaviors.

## Target and tool choice

This model covers [server.mjs](../../plugins/antigravity/mcp/server.mjs) and [daemon.mjs](../../plugins/antigravity/mcp/daemon.mjs) at `fd63efb5688fe20db08730338ddb7cddac2edaf4` (`fd63efb`).
All three plugins contain identical copies of both files.

This target has higher concurrency risk than two other plugin candidates:

1. `transitionWatchState` (`server.mjs:196-248`) updates the state of one `postbox_watch` call.
   [events-sse-wait](../events-sse-wait/README.md) verifies server-side `/api/wait` semantics.
2. [publish_files.mjs](../../plugins/antigravity/mcp/publish_files.mjs) handles each upload separately. It does not own a shared reconnect timer.

[The Quint model](mcpSessionFsm.qnt) describes the order of callbacks across `await` points, timers, HTTP replies, and child exits.
Quint 0.33.1 can express each callback and its promise jobs as one action.
TLC checks every reachable state within bounds, verifies fair progress, and reports shortest counterexamples.
`quint run --mbt` exports Informal Trace Format (ITF) walks for Node.js replay.

## Open findings at `fd63efb`

Line citations refer to `plugins/antigravity/mcp/server.mjs` and `plugins/antigravity/mcp/daemon.mjs`.
[live.mjs](live.mjs) runs the real handler with a read-only observation hook, native timers, and a local HTTP server.

### F1: Late connection resolution writes caches after shutdown

Violates `ShutdownQuiescesPeer` (`at-sync` in [fv.json](fv.json)).

1. Create a handler with `createMcpRequestHandler` and send `initialize` (`server.mjs:2371-2397`).
2. Let `registerInBackground` enter `Registering` and block `ensureConn` on `GET /healthz` (`server.mjs:1946-1956,2036-2057`).
3. Call `handle.shutdown()` before `/healthz` responds (`server.mjs:2312-2318`).
4. Answer `/healthz` with HTTP 200 `{}` so `inflightConn` resolves (`server.mjs:1949-1955`).
5. Inspect `session.conn`, `lastConn`, `session.registration.phase`, and `session.registerTask`.

**Evidence:** `ensureConn` writes `session.conn` and `lastConn` without a close check (`server.mjs:1950-1954`).
The live probe observed both references after shutdown. `session.conn` changed from absent to present.
The handler retained a connection, but `preparing()` prevented registration (`server.mjs:2040-2041,2058`). The phase stayed `Closed` with no task.
This result applies to a retained handler. The stdio process exits after shutdown (`server.mjs:2560-2586`).

**Proposed fix:** Guard both writes in `ensureConn` (`server.mjs:1952-1953`) with `if (!isClosed())`.
In [mcpSessionFsm.qnt](mcpSessionFsm.qnt), `fixed` sets `CACHE_AFTER_CLOSE = false` and passes `ShutdownQuiescesPeer`.

### F2: An idle reconnect can request local startup after a stop

Violates `NoIdleDaemonRestart` (`at-sync-idle` in [fv.json](fv.json)).

1. Send `initialize` and answer the local health check with HTTP 200.
2. Reset `POST /api/peers/register` to clear `session.conn` and enter `Backoff` (`server.mjs:2297-2304`).
3. Fire the reconnect timer and answer preflight `GET /healthz` with HTTP 200 `{}` (`server.mjs:2042-2055`).
4. Stop the local daemon before `ensurePostboxConnection` sends its second `/healthz` check (`server.mjs:2057`, `daemon.mjs:1528-1530`).
5. Observe daemon startup with zero active tool calls (`daemon.mjs:1565-1616`).

**Evidence:** The first check runs in `registerInBackground` (`server.mjs:2046`). The resolver checks health again before `spawn` (`daemon.mjs:1528,1594`).
The live probe ran this case and a heartbeat reset (`server.mjs:2218-2222`).
It also replayed the shortest TLC path. Registration returned 401 and a second `initialize` started preflight from `Failed`.
The timer paths require only one `initialize`.
Each case made two resolver calls and zero tool calls. A real child process recorded `serve --local` and exited instead of starting a service.
The failed start left the handler in `Failed`, with no automatic retry.

**Proposed fix:** Pass `allowSpawn: false` through `ensureConn` on idle retries. Check it before bootstrap or spawn on a failed local health check.
Keep startup available to tool calls. If a tool joins a failed idle lookup, let it retry with startup enabled.
In [mcpSessionFsm.qnt](mcpSessionFsm.qnt), `fixed` sets `ALLOW_IDLE_SPAWN = false` and passes `NoIdleDaemonRestart`.

## Properties

### Fifteen safety invariants

`Mutants` lists [fv.json](fv.json) checks on `fixed` without `mutant-`.

| Invariant | Semantics | Mutants |
|---|---|---|
| `RegistrationPromisePhaseConsistency` | `Registering` has a task, probe, or dial for its generation; active requests match one task until drain. | `wrong-owner`, `sync-finally`, `retain-task` |
| `StaleProbeCannotDropCurrentRegistration` | A stale preflight reply, or one after a tool sets `registerTask` or `conn`, cannot change the active attempt. | `probe-owner`, `probe-success` |
| `SingleReconnectTimerInBackoffOnly` | Exactly one reconnect timer runs in `Backoff`; zero run in other phases. | `leak-retry`, `duplicate-retry`, `omit-retry` |
| `ConcurrentToolCallsShareOneRegistration` | At most one `/api/peers/register` request runs; waiting tools have a dial or `registerTask`. | `no-join` |
| `ShutdownQuiescesPeer` | After `shutdown`, the peer stays `Closed` with zero timers, zero intervals, and no late cache writes. | `keep-heartbeat`, `revive-closed` |
| `RegisteredRequiresLiveGeneration` | `registrationGen` matches `attempts`; `Online` requires `conn`, matching `handle`, zero failures, and one matching interval. | `reuse-generation`, `no-heartbeat`, `wrong-handle` |
| `HeartbeatOwnership` | Only the current generation handles heartbeats. `401`/reset clear `conn`, `403` re-registers, `200`/`503` keep state. | `stale-heartbeat`, `ignore-forgotten`, `lose-on-503`, `keep-dead-connection` |
| `LocalPreflight` | `Retry` or `Initialize` with a lost local connection starts a `/healthz` probe for its generation. | `skip-local-check` |
| `RetryDeadline` | `Backoff` sets `delay` to `10`, `20`, or `25` ms from `failures`; other phases keep `0`. | `flat-retry`, `uncapped` |
| `RegistrationOutcome` | Success sets `Online`. A reset or 503 starts backoff. A 401, 403 or synchronous throw sets `Failed`. A reset or 401 clears the connection. | `reset-cache`, `all-transient`, `no-transient`, `drop-on-503` |
| `CloseCompensation` | At most one `/api/peers/disconnect` runs, zero before close; post-close `Accepted` runs one disconnect. | `no-compensation` |
| `NoIdleDaemonRestart` | Idle reconnect never spawns a local daemon; failed probes (`401`, `403`, `503`, `Timeout`) never enter `Rechecking`. | `ignore-health` |
| `StartupBoundary` | `Remote` reaches `RemoteReady` without local setup; `BadDir`/`BadBind` reject unbound; local runs enforce `0700` and loopback. | `remote-mode`, `private-dir` |
| `AtomicCredentials` | Published files use `0600`. A bad scope, link or rename error leaves no new file. Temporary files do not remain. | `reject-link`, `wrong-scope`, `file-mode`, `no-rename`, `orphan-temp` |
| `DaemonOwnership` | Three cases start a child. Only a live `StartLocal` child gets `postbox.pid`. `StartFailed` rejects. Local success requires a token. | `stale-pid`, `no-pid`, `lose-local-token` |

A plain resolver error during background registration also sets `Failed`. A rejected tool lookup alone does not fail a concurrent preflight.
The tests distinguish a real startup rejection (`DialError`) from an injected transient refusal (`DialRefused`).

### Three temporal properties

[temporal.py](temporal.py) checks both variants on the full transition relation.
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
  `Daemon` models `ensurePostboxConnection` across eleven separate fixtures (`Remote`, `Warm`, `Fresh`, `BadBind`, `BadDir`, `FileLink`, `WrongScope`, `RenameError`, `StartLocal`, `OtherWinner`, `StartFailed`).
  `boots` counts synchronous `Bootstrapping` entries. A thrown exception rejects the promise instead of emitting `FAIL`.
  `bound` records a local health request, not creation of a listening socket.
- **Bounds:** `MAX_ATTEMPTS = 3`, `MAX_TOOLS = 2` (TLC), `BASE_MS = 10`, and `CAP_MS = 25` (`10`, `20`, `25` ms).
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

| Check | Result at `fd63efb` |
|---|---|
| TLC, `at-sync` / `at-sync-idle` | Expected violations of `ShutdownQuiescesPeer` (F1) and `NoIdleDaemonRestart` (F2). |
| TLC, `at-sync-rest` and `sampling` (13 invariants) | Both pass: `12,509` distinct states, depth `18`. |
| TLC, `fixed` (all 15 invariants) | Pass: `8,599` distinct states, depth `18`. |
| TLC, temporal properties | All `3` pass for both `at-sync` and `fixed`. |
| [Corpus](traces.itf.jsonl.gz) | `232` traces (`220` random, `12` witnesses), `965` actions plus `2,641` inspections, `33` event kinds. |
| [Model mutants](fv.json) | Each of `37` changes to `fixed` violated its target. All `42` manifest outcomes matched. |
| [Code mutants](code_mutants.py) | Replay detected all `37` changes (`27` in `server.mjs`, `10` in `daemon.mjs`). Both controls passed. |

The `sampling` variant increases the probability of overlap without adding transitions. It uses seed `0x5eed` and at most `16` steps.
It sampled `300` distinct model states and `403` distinct edges. TLC checks all reachable states within the bounds.
A second export matched byte for byte. SHA-256: `f72d651c253bd4dd6c45b3f603f21c0590b23cc48b1672482b346b6368b15feb`.

### What replay compares and fakes

- **Compares:** [mcp_session_fsm_conformance.test.mjs](../../plugins/claude-code/test/mcp_session_fsm_conformance.test.mjs) checks byte-identity across all three plugins.
  [replay.mjs](replay.mjs) checks `#meta`, scenarios, action maps, all `33` events, and teardown (`Closed`, zero pending requests).
  Its `races()` suite checks five probe replies across overlap, online, and shutdown, plus stale heartbeats, `25` ms cap, and `SyncThrow`.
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
It runs clean before/after controls, a negative control (`server.mjs:264`, `failures: 0 + 0`, passes), and a positive control (`failures: 1`, fails).
Only exit `42` with `MISMATCH trace <label> field <name>` counts as a kill.
[temporal.py](temporal.py) detected three lost callbacks: registration, a connection lookup after close, and the final daemon health reply.

## Run the checks

Run these commands in Bash from the repository root. Replay passed on Linux with Node.js 22.24.0 and 26.13.1.
Set `FV_MJS` to `fv.mjs`. Put Quint `0.33.1`, Java 21 and Python 3 on `PATH`.
[endpoint.mjs](endpoint.mjs) assigns a free `localhost` port per `quint verify` run; `TMPDIR` isolates temp files.

```bash
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export TMPDIR="$tmp"
export NODE_OPTIONS="--import=$PWD/formal/mcp-session-fsm/endpoint.mjs"

node "$FV_MJS" drift formal/mcp-session-fsm
node "$FV_MJS" check formal/mcp-session-fsm --workers 1
node "$FV_MJS" check formal/mcp-session-fsm --only at-sync --only at-sync-idle --trace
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
