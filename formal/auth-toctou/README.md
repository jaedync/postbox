# Auth, ticket, and delivery TOCTOU verification

Only a valid human token can satisfy a `via: human` gate. Token revocation, logout, and password rotation must invalidate credentials and single-use event tickets atomically. Delivery stages must advance monotonically on explicit targets only. Non-owner agents, read tokens, and foreign relays must never observe or forge traffic for another peer.

Async lock boundaries in `postbox-server` and `postbox-store` can introduce time-of-check to time-of-use (TOCTOU) races when a handler yields across PBKDF2 hashing or drops a mutex before committing state.

[Quint](postbox_protocol.qnt) models each lock segment and async boundary at commit `321862b`. TLC explores every interleaving within the bounds below and verifies that 12 deliberate security mutants each break their declared safety invariant.

## Five safety invariants

| Invariant | Requirement |
|---|---|
| `AgentCannotSatisfyHumanGate` | Only a human principal can satisfy a `via: human` form gate. Default password login never mints a human token in Hub mode or after a human token exists. |
| `PasswordRotationAtomic` | A login verified against a stale password hash never mints a human token after rotation (`PB-FV02`). A revoked human token never overwrites `admin_password_hash` or revokes active sessions (`PB-FV03`). |
| `RevokedTokenCannotOpenNewStream` | Token revocation, logout, and password rotation invalidate active tickets and block in-flight ticket mints (`PB-FV01`). Every event ticket is single-use (`PB-B04`). |
| `DeliveryStageMonotonic` | Form delivery stages advance monotonically (`WaitingHuman -> Sent -> Delivered -> PickedUp`). `SubscriptionTarget::All` replays never advance form deliveries (`PB-B02`). |
| `NoForeignPeerLeak` | Non-owner `Agent` and `Read` tokens never observe foreign private peer events (`PB-B02`). Neither `Agent` nor a `Relay` bound to another machine can forge `POST /api/federation/forward` (`PB-B01`). |

## Modeled TOCTOU and bootstrap defenses (`321862b`)

1. **`PB-FV01` (`crates/postbox-server/src/federation/auth.rs:312-350`, `crates/postbox-server/src/federation/state.rs:262-264,540-578`):** `POST /api/events/ticket` snapshots `token_cache_generation()` before resolving the caller token and checks that the generation is unchanged under `event_tickets.lock()`.
2. **`PB-FV02` (`crates/postbox-server/src/password_auth.rs:523-610`):** `POST /api/auth/login` re-checks `admin_password_hash` and local-default eligibility under `state.store.lock()` after off-thread PBKDF2 completes.
3. **`PB-FV03` (`crates/postbox-server/src/password_auth.rs:707-840`, `crates/postbox-store/src/auth_settings.rs:344-415`):** `POST /api/auth/password` allows initial Hub setup or password rotation for `Principal::Human` only, and calls `rotate_password_hash_atomic` inside one `IMMEDIATE` SQLite transaction that verifies caller liveness and expected password hash before updating the hash and revoking other human tokens.

## Scope and bounds

- `HUB_MODE = true`, 6 tokens (`th1`, `th2`, `ta1`, `ta2`, `tr1`, `trel2`), `MAX_TICKETS = 2`, `MAX_LOGIN_OPS = 1`, `MAX_PW_OPS = 1`, `MAX_REPLAY_OPS = 2`, 1 form thread, and 1 private peer event.
- With `MAX_PW_OPS = 1`, TLC verifies the `PB-FV03` caller-revocation TOCTOU and human-only initial Hub setup exhaustively within 5,720,832 distinct states; concurrent dual-setup and dual-rotation password hash CAS are covered by live integration tests in `crates/postbox-server/tests/integration/w12c_toctou_fixes.rs`.
- Covered server and store files are listed in [fv.json](fv.json). `scripts/verify-all.sh` checks manifest integrity and git drift against `syncCommit`.
- Live Rust integration tests for `PB-FV01`, `PB-FV02`, and `PB-FV03` run in `crates/postbox-server/tests/integration/w12c_toctou_fixes.rs`.
- Out of model scope: broadcast lag channels in `/api/wait` and `/api/events`, expired-ticket cookie fallback, human `X-Postbox-Peer` delivery acks, and form consent withdrawal (covered in `formal/thread-engine/`).

## Mutant checks

The [manifest](fv.json) defines 13 TLC checks: `faithful` (must pass) and 12 single-change mutants (each must violate its named invariant).

| Mutant | Expected violation |
|---|---|
| `mutant-pw-initial-setup-non-human` | `AgentCannotSatisfyHumanGate` |
| `mutant-pb-fv01-mint-toctou` | `RevokedTokenCannotOpenNewStream` |
| `mutant-pb-fv02-login-toctou` | `PasswordRotationAtomic` |
| `mutant-pb-fv03-rotate-toctou` | `PasswordRotationAtomic` |
| `mutant-pb-bv02-default-password` | `AgentCannotSatisfyHumanGate` |
| `mutant-pb-b02-all-stream-leak` | `NoForeignPeerLeak` |
| `mutant-pb-b02-all-mutates-delivery` | `DeliveryStageMonotonic` |
| `mutant-pb-b04-revocation-keeps-tickets` | `RevokedTokenCannotOpenNewStream` |
| `mutant-pb-b04-ticket-reusable` | `RevokedTokenCannotOpenNewStream` |
| `mutant-delivery-regression` | `DeliveryStageMonotonic` |
| `mutant-pb-b01-agent-forward-spoof` | `NoForeignPeerLeak` |
| `mutant-pb-b01-cross-machine-relay-spoof` | `NoForeignPeerLeak` |

## Run the checks

Run from the repository root:

```sh
# Fast manifest, drift, and Quint typecheck (wired into scripts/verify-all.sh)
./scripts/verify-formal-auth.sh --drift-only

# Full exhaustive TLC check on faithful model and all 11 mutants
./scripts/verify-formal-auth.sh

# Run a single named check
./scripts/verify-formal-auth.sh --only mutant-pb-fv01-mint-toctou
```
