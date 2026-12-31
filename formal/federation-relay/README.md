# Federation relay verification

A hub must keep each reply with its ask until delivery, refusal or expiry.
A false acknowledgment can lose a reply. A late timeout can hide a second ask from its target.

At `2ab352a`, the production model satisfies 25 of 27 safety properties.
Live Rust checks confirm two failures: HTTP redirects count as acceptance, and a duplicate can reuse an expiring ID.
The `fixed` model satisfies all 27 properties within the bounds below.

[Quint](federationRelay.qnt) specifies the relay transitions. TLC explores all reachable orders within each fixture and returns short failure traces.
This check targets the interval between dispatch and completion. A routing test cannot check an abort during a POST. A status table cannot check competing replies.
The [Rust replay](../../crates/postbox-server/tests/federation_relay_model.rs) compares the trace with the Axum router, HTTP client and SQLite.

## Twenty-seven safety checks

The last column lists the [manifest](fv.json) mutant names without the `mutant-` prefix.
Each mutant changes one rule in `fixed` and must break the named invariant.

| Invariant | Requirement | Model mutants |
|---|---|---|
| `positiveAck` | An HTTP status of 300 or higher on an open forward returns HTTP 502. | `accept-error` |
| `expiredIdFenced` | A duplicate at expiry returns HTTP 409, keeps the timeout and journal head, and leaves the route absent. | `forget-expiry` |
| `oneFlight` | An inbound return route stays `InFlight` if and only if a forward POST is active. | `skip-reservation` |
| `busyConflict` | A reply attempt on an `InFlight` return route returns HTTP 409 and leaves the state unchanged. | `busy-as-missing` |
| `missingRetry` | A reply attempt on a `Pending` route with no endpoint returns HTTP 502 and keeps the route. | `missing-as-gone` |
| `targetSnapshot` | Each new outbound POST selects the pinned endpoint or the current directory endpoint and never targets `Down`. | `discard-pin` |
| `stableFlight` | An active POST keeps its captured target endpoint, and forward completion leaves the directory link unchanged. | `retarget-flight`, `stale-finish` |
| `abortRestores` | An abort of an in-flight inbound reply restores the route to `Pending` and keeps the lifecycle `Fresh`. | `abort-stuck` |
| `retryClass` | HTTP 401, 403, 408, 429, 500, and 503 on a reply return HTTP 502 and restore the route to `Pending`. | `refuse-401`, `refuse-403`, `refuse-408`, `refuse-429`, `refuse-server` |
| `refusalCloses` | HTTP 400 and 409 on a reply return HTTP 502, remove the route, and record `Cancelled`. | `retry-refusal` |
| `replyCommits` | HTTP 200 on an inbound reply returns HTTP 200, removes the route, and records `Replied`. | `skip-success` |
| `expiryScope` | An inbound sweep preserves an `InFlight` route and expires only a `Pending` route to `Timeout`. | `expire-flight` |
| `correlationReserved` | A local ask with an active or terminal correlation ID returns HTTP 409 without state changes. | `reuse-id` |
| `noDuplicateAsk` | Outside the expiry step, a duplicate inbound `peer_ask` with a known correlation ID returns HTTP 409 without state changes. | `forget-route` |
| `oncePerSend` | The remote hub accepts at most one send per caller and ID during the replay window. | `forget-send` |
| `sendReceipt` | An outbound send increments the receipt count if and only if the caller receives HTTP 200, and transport 200 returns 200. | `omit-receipt` |
| `drainExact` | An inbox drain clears the queue and returns a queued item only while its lifecycle stays `Fresh` or `Waiting`. | `drain-ended` |
| `noLostCursor` | Each HTTP 202 response for a pending ask returns the pre-dispatch cursor at or below the journal head. | `late-cursor` |
| `headMonotone` | Both the local journal head and the remote journal head never decrease across steps or restarts. | `head-reset` |
| `terminalStable` | A terminal ask keeps its lifecycle state across all later steps. | `overwrite-terminal` |
| `rejectLate` | A reply to a terminal ask returns HTTP 404 and leaves the state unchanged. | `late-status` |
| `timeoutCloses` | An outbound sweep at the deadline records `Timeout`, advances the journal head, and reports one failure. | `late-deadline` |
| `cancelOnFailure` | HTTP 503 on a pending outbound ask records `Cancelled`, advances the journal head, and returns HTTP 502. | `leave-wait` |
| `waitResult` | A blocking ask maps terminal `Replied`, `Offline`, and `Timeout` to HTTP 200, 503, and 504. | `timeout-status` |
| `rejectCycle` | A reverse ask that closes a cycle returns HTTP 409, records the failure, and keeps the original wait. | `cycle-status` |
| `failOffline` | A local ask to an offline peer returns HTTP 503, records `Offline`, and queues no message. | `offline-status` |
| `removalCloses` | A disconnect or route removal changes a pending ask to `Offline` and advances the journal head. | `orphan-wait` |

## Open findings at `2ab352a`

Source paths below start at `crates/postbox-server/src/federation/` unless a path names another folder.
The [manual probes](live_expiry.rs) use isolated hubs, the production handlers and a loopback HTTP server.

### F1: HTTP 3xx redirects complete a forward without acceptance

1. Start a fresh hub and a loopback sink that answers `POST /api/federation/forward` with HTTP 302.
2. Register `b@east` at that loopback endpoint with `POST /api/peers/register`.
3. For the reply case, post an inbound `peer_ask` (`correlation_id: "q"`) to `/api/federation/forward`.
4. Post `correlation_id: "q"` with `wait: false` to `/api/peers/send`, `/api/peers/ask`, or `/api/peers/reply`.
5. Repeat steps 1 to 4 for each of the three endpoints.

**At `2ab352a`:** `compare_redirects` confirms that HTTP 302 returns `send` HTTP 200 (`forwarded`) and `ask` HTTP 202 (`pending`).
The `reply` call returns HTTP 200 (`forwarded`). Rust records `Replied` for `q` and deletes the return route.
`http_request_pinned` (`http_client.rs:214-268,464-569`) returns the parsed status unchanged and skips redirects.
The HTTPS client also turns off redirects with `Policy::none()` (`http_client.rs:384`).
`post_forward_envelope` (`relay.rs:457-492`) rejects only `resp.status >= 400` (`relay.rs:480`).
Each path can report success without remote delivery (`relay.rs:533-561,873-951,1137-1204`).
The `at-sync` check records this break of `positiveAck`.

**Fix:** Reject every status outside `200..300` in `post_forward_envelope` (`relay.rs:480`).
Keep `refused` limited to `400..500` without `401`, `403`, `408`, and `429` (`relay.rs:484`).
With this change, a redirect returns HTTP 502. The hub skips the send receipt, cancels an unresolved ask, or restores the reply route.
In [federationRelay.qnt](federationRelay.qnt), `fixed` sets `ACCEPT_REDIRECT = false` and passes `positiveAck`.

### F2: A duplicate ask can reuse an expiring ID

1. Create three isolated routers (`repeat`, `answer`, and `sweep`) without background sweeps or an endpoint for `b@east`.
2. Post the same inbound `peer_ask` (`correlation_id: "q"`) to `/api/federation/forward` on each hub.
3. Wait 604,801 seconds to pass the 7-day (`604,800`-second) return route TTL (`state.rs:179`).
4. On `repeat`, post the same inbound `peer_ask` (`correlation_id: "q"`) to `/api/federation/forward`.
5. On `answer`, post a reply for `correlation_id: "q"` to `/api/peers/reply`.
6. On `sweep`, run `snapshot_peer_presence(now_secs())` (`../liveness.rs:891-902`).
7. On `sweep`, post the duplicate `peer_ask` (`correlation_id: "q"`) to `/api/federation/forward`.
8. Inspect `head_seq()`, `get_lifecycle("q")`, `/api/peers/inbox/a@west`, and `/api/peers/reply` on each hub.

**At `2ab352a`:** `compare_expiry_paths` shows three different results after the 300-second TTL.
On `repeat`, the duplicate ask returns HTTP 200 with journal `seq 2`, lifecycle `Timeout`, and an empty inbox.
A later reply returns HTTP 502 for the missing endpoint.
On `sweep`, the separate sweep records `Timeout` first, so the duplicate returns HTTP 409 (`seq 1`, empty inbox, reply HTTP 404).
On `answer`, the first reply at expiry returns HTTP 404 (`seq 1`, lifecycle `Timeout`, empty inbox).

In `forward_peer_ask` (`forward.rs:541-626`), `sweep_stale_remote_replies(now)` removes the expired route from `pending_remote_replies` (`forward.rs:542`).
The handler checks the terminal history and the route map (`forward.rs:545,554`) before it records expiry (`forward.rs:626`).
This serialized order needs no concurrent thread.
The handler inserts a fresh `Pending` route (`forward.rs:612-622`), drops `federation.inner`, and then records terminal `Timeout` (`forward.rs:626`).
It still enqueues the duplicate ask and publishes journal `seq 2` (`forward.rs:637-648`).
`drain_peer_inbox` (`peers.rs:401-403`) filters ended asks and returns an empty inbox.
`begin_remote_reply_forward` finds the fresh route but no endpoint (`relay.rs:1299-1340`). The reply handler returns HTTP 502 (`relay.rs:1215-1220`).
Two other paths also release the lock before recording expiry. See `peers.rs:398-400` and `state.rs:668,695` with `../liveness.rs:894-896`.
The `at-sync-expiry` check records the serialized break of `expiredIdFenced`.

**Fix:** Record expired remote IDs atomically under `federation.inner -> liveness.inner` in every sweep writer.
Call `state.liveness.record_remote_expired(&expired, now)` under `federation.inner` right after `sweep_stale_remote_replies(now)` in `forward_peer_ask` (`forward.rs:542`).
Remove the deferred calls after `drop(inner)` (`forward.rs:548,556,564,584,597,626`).
Apply that lock order to the inbox drain and the presence sweep.
This matches `execute_peer_ask` (`relay.rs:721-724`) and `begin_remote_reply_forward` (`relay.rs:1304-1320`).
The duplicate then returns HTTP 409. The journal stays at sequence 1, and the route stays absent.
In [federationRelay.qnt](federationRelay.qnt), `fixed` sets `MARK_BEFORE_REUSE = true` and passes `expiredIdFenced`.

## Scope and assumptions

The model defines seven separate fixtures.
TLC checks every enabled action order inside each fixture, not combinations across fixtures.

- `Return` and `Pinned` start after an inbound `peer_ask` (`forward.rs:521-666`). `Pinned` fixes `reply_endpoint` to `First`, while `Return` resolves `First` or `Second` from the directory.
- `OutAsk` sends a non-blocking remote ask (`wait: false`) with a `3000` ms deadline. `Blocking` sends a blocking remote ask (`wait: true`, collecting `WaitingRx`) with a `3000` ms deadline.
- `OutSend` forwards a `peer_send` to a second hub (`remote`) and allows one quiescent sender `Restart`.
- `Local` sends a local ask to a Unix peer with `timeout_ms: 300001` (uncapped, `301` s deadline) and tests `disconnect_peer` (`peers.rs:1429-1615`).
- `Wall` starts with `link: Down` and a `Pending` inbound route to test serialized `reuseAtExpiry` at age `604800`.
- `WALL_CLOCK = true` includes `Wall` in `CASES`. `at-sync-replay` sets `WALL_CLOCK = false` to restrict `CASES` to the six `FAST` fixtures for CI traces.
- Bounds: `MAX_ATTEMPTS = 2` forward attempts (`relay.rs:457-492`) and `TTL = 604800` s (7 days; `state.rs:179,224-238`). `ASK_MS = 3000` ms lets an outbound sweep beat the 5 s HTTP timeout (`relay.rs:476`).
- `RESPONSES` tests ten HTTP codes (`200`, `302`, `400`, `401`, `403`, `408`, `409`, `429`, `500`, `503`). Sends test `200`, `302`, `409`, and `503`. Asks test `200`, `302`, and `503`.
- Each fixture tracks one ID (`q`). A reverse ask (`r`) tests a two-edge cycle. An unrelated send primes the outbound and local cursors.
- `First` and `Second` name concrete loopback HTTP endpoints, not protocol generation numbers.

### What the replay observes

- Tower 0.5.3 polls one request through its response (`util/oneshot.rs:80-104`). Replay calls the production router (`../lib.rs:1566-1608`, `mod.rs:81-96`) as a human operator.
- The [wire harness](wire.rs) captures each real POST on one of two loopback listeners. Both addresses represent one receiving hub.
  The HTTP client attaches a timestamp and nonce (`http_client.rs:276-306`). The test checks frame contents, nonce uniqueness and destination.
- For sends, the harness delivers the captured frame and replay headers to a second router before releasing the response.
  The cache retains a send ID for 601 seconds per store and caller (`forward.rs:25-30,71-128,215-248`).
  A 503 after acceptance represents a lost receipt. The caller can submit the same ID with a new nonce.
- The relay uses one HTTP request per attempt (`relay.rs:457-492`). The caller controls retry timing.
  The model represents outgoing work as an active POST, not a persistent outbox or a reconnect timer.
  A captured endpoint stays fixed during a POST. The directory has no relay generation counter.
  Removal terminates a pending outbound ask. The terminal ID rejects a late answer after a new registration.
- The [state checks](observations.rs) compare the directory, SQLite routes, wait edges, lifecycle, journal heads, replay events and traffic rows after each step.
  The relay publishes a message ID in the journal. Replay compares it with the ID from the next destructive drain.
  The Tokio mutex serializes inbox access (`tokio 1.54.1 sync/mutex.rs:20,434-466`; `peers.rs:259-306,320-405`). The fixtures assume an uncontended gate.
- The private route map has observable effects. A conflicting ask returns 409. A second reply returns 409 during a POST or 404 after completion.
  At trace end, a sweep must expire any remaining route. This distinguishes `Pending` from a stuck `InFlight`.
  Tokio drops a cancelled future before it reports cancellation (`runtime/task/harness.rs:502-509`). The test awaits cancellation and checks the guard rollback (`relay.rs:1274-1294`).
- A blocking ask uses a Tokio receiver (`sync/oneshot.rs:622-658,1271-1297`; `relay.rs:1033-1048`).
  `WaitingRx` represents an outstanding request after response release. Replay checks the observable result at collection, not the scheduler's internal poll order.
- Fast sweeps supply the deadline to `sweep_liveness` or the creation time plus `604,800` seconds to `snapshot_peer_presence` (`../liveness.rs:891-902,1003-1018`).
  A reply can start just before expiry. The direct duplicate path uses `SystemTime` (`../lib.rs:53-58`), so its separate probe waits `604,801` seconds.
- Restart drops the sender after requests finish. The new hub loads routes and the journal head from the same SQLite store (`../lib.rs:207-213,222-226,247-276`).
  See `crates/postbox-store/src/remote_routes.rs:80-152` and `crates/postbox-store/src/lib.rs:890-900,923-1045`.

The model serializes directory writes and expiry writers. It checks safety, not progress or every Rust thread schedule.
It excludes crashes during publication, restarts with outstanding requests, cross-hub cycles, thread handoffs, and watcher-only replies.
It assumes valid inputs, successful storage, and room in the inbox and replay cache.
The HTTP tests use numeric loopback addresses (`validation.rs:869-905`). They exclude DNS, TLS, machine-bound relay credentials and real network timeouts.
The fixtures check one reverse edge, not a protocol hop limit. The relay uses the local wait graph (`../liveness.rs:173-232`).

## Verification record

The [manifest](fv.json) defines 37 TLC checks for Quint 0.33.1. The two failure checks stop at the first counterexample.

| TLC variant | Requirement | Distinct states | Depth |
|---|---|---:|---:|
| `at-sync` | F1 breaks `positiveAck` on HTTP 302 | `63` | `3` |
| `at-sync-expiry` | F2 breaks `expiredIdFenced` at route TTL | `43` | `2` |
| `at-sync-other` | Remaining 25 invariants hold on production transitions | `4064` | `11` |
| `at-sync-replay` | 26 invariants hold on the six fast fixtures | `4053` | `10` |
| `fixed` | All 27 invariants hold with both fixes active | `3809` | `10` |

All 32 model mutants break their target property. Each of the 27 properties has at least one mutant.

Quint generated 200 random traces of up to 18 steps and 37 named witnesses from `at-sync-replay` with seed `0x5eedf3`.
Rust replay passed all 237 traces (3,879 transitions, 37 witnesses) in the [trace archive](traces.itf.jsonl.gz).
It checks the selected action, input choices, pre-state, observable result and next state.
The [witness checks](witness.rs) verify each final condition, including the three HTTP 302 cases and an accepted HTTP 200 send.

The [mutation runner](code_mutants.py) tests 41 changes in `relay.rs` and nine changes in five related files.
The first 31 changes correspond to 31 model mutants. The other 19 test the Rust bindings, response bodies, timeouts and cleanup.
The model-only `retarget-flight` mutant overwrites an active destination on registration. Rust captures a separate endpoint before dispatch (`relay.rs:507-540`).
In its last run, all 50 changes caused replay mismatches, and both clean controls passed before and after the mutations.
That run was before the changes in `relay.rs` up to `5fe0999`.
Compiler errors, timeouts and unrelated panics fail this check.

| Group | Rust mutations (`code_mutants.py`) |
|---|---|
| HTTP status and retry class (6) | `accept-error`, `refuse-401`, `refuse-403`, `refuse-408`, `refuse-429`, `refuse-server` |
| Inbound return routes and completion (15) | `server-stuck`, `skip-reservation`, `busy-as-missing`, `missing-as-gone`, `discard-pin`, `abort-stuck`, `retry-refusal`, `skip-success`, `stale-finish`, `wrong-reply-id`, `retry-stuck`, `lost-refusal`, `clear-other`, `return-unavailable`, `leave-refused-route` |
| Correlation IDs and expiry (5) | `forget-expiry`, `expire-flight`, `reuse-id`, `forget-route`, `wrong-duplicate` |
| Send replay and receipts (5) | `forget-send`, `omit-receipt`, `wrong-send-id`, `false-forward`, `wrong-send-endpoint` |
| Outbound asks, waits, and deadlines (15) | `overwrite-terminal`, `late-status`, `late-deadline`, `leave-wait`, `timeout-status`, `cycle-status`, `offline-status`, `orphan-wait`, `wrong-ask-id`, `recap-timeout`, `wrong-pending`, `wrong-ask-timeout`, `wrong-local`, `wrong-reply`, `wrong-target` |
| Inbox, cursors, and restart (4) | `drain-ended`, `late-cursor`, `head-reset`, `early-cursor` |

## Run the checks

Run each command from the repository root.
The replay and mutation runner read the saved [trace archive](traces.itf.jsonl.gz).
Install Quint `0.33.1` to run TLC or generate new traces.
Set `FV_MJS` to the path of `fv.mjs` from the `formal-verification` skill.
Set `CARGO_TARGET_DIR` to an absolute path outside the checkout.
Build the CLI before the complete server suite. The integration tests run the binary from that directory.
The `--ignored` test command runs `compare_redirects` and `compare_expiry_paths`.
`compare_expiry_paths` waits 604,801 seconds for the 7-day (`604,800`-second) TTL.

```sh
export JAVA_TOOL_OPTIONS=-Xmx2g _JAVA_OPTIONS=-Xmx2g
node "$FV_MJS" check formal/federation-relay/fv.json --workers 1
node "$FV_MJS" check formal/federation-relay/fv.json --only at-sync --trace --workers 1
node "$FV_MJS" check formal/federation-relay/fv.json --only at-sync-expiry --trace --workers 1
node "$FV_MJS" drift formal/federation-relay/fv.json
node "$FV_MJS" traces formal/federation-relay/fv.json
cargo test --locked --offline -p postbox-server --test federation_relay_model -- --exact replay_quint --nocapture
cargo test --locked --offline -p postbox-server --test federation_relay_model -- --ignored --nocapture
cargo build --locked --offline -p postbox-cli --bin postbox
export POSTBOX_BIN="$CARGO_TARGET_DIR/debug/postbox"
cargo test -p postbox-server
cargo clippy --all-targets -- -D warnings
python3 formal/federation-relay/code_mutants.py
```

## See Also

- [Formal Verification Models](../README.md)
- [Thread Engine Formal Model](../thread-engine/README.md)
- [Auth and Delivery Formal Model](../auth-toctou/README.md)
- [Peer Wait Graph Verification](../peer-wait-graph/README.md)
- [Form Delivery and Approval Scopes](../delivery-and-approval-scopes/README.md)
- [Event Journal, SSE, and Wait Verification](../events-sse-wait/README.md)
- [Architecture](../../docs/ARCHITECTURE.md)
