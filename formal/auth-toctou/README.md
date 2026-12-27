# Auth, ticket, and delivery TOCTOU verification

Only a valid human token can satisfy a `via: human` gate. Token revocation, logout, and password rotation must invalidate credentials and single-use event tickets atomically. Delivery stages must advance monotonically on explicit targets only. Non-owner agents, read tokens, and foreign relays must never observe or forge traffic for another peer.

Async lock boundaries in `postbox-server` and `postbox-store` can introduce time-of-check to time-of-use (TOCTOU) races when a handler yields across PBKDF2 hashing or drops a mutex before committing state.

[Quint](postbox_protocol.qnt) models each lock segment and async boundary at commit `3d15f85`. TLC explores every interleaving within the bounds below and verifies that 17 deliberate security mutants each break their declared safety invariant.

## Five safety invariants

| Invariant | Requirement |
|---|---|
| `AgentCannotSatisfyHumanGate` | Only a human principal can satisfy a `via: human` form gate. No built-in password exists in any mode (`PB-BV02`). A hub without `--passwordless-lan` never mints a LAN session, and a proxied or public client never gets one in any mode. |
| `PasswordRotationAtomic` | A login verified against a stale password hash never mints a human token after rotation (`PB-FV02`). A revoked human token never overwrites `admin_password_hash` or revokes active sessions (`PB-FV03`). A LAN session is never minted after a password is set. Only a live human caller in `--mode local` can remove the password. |
| `RevokedTokenCannotOpenNewStream` | Token revocation, logout, and password rotation invalidate active tickets and block in-flight ticket mints (`PB-FV01`). Every event ticket is single-use (`PB-B04`). |
| `DeliveryStageMonotonic` | Form delivery stages advance monotonically (`WaitingHuman -> Sent -> Delivered -> PickedUp`). `SubscriptionTarget::All` replays never advance form deliveries (`PB-B02`). |
| `NoForeignPeerLeak` | Non-owner `Agent` and `Read` tokens never observe foreign private peer events (`PB-B02`). Neither `Agent` nor a `Relay` bound to another machine can forge `POST /api/federation/forward` (`PB-B01`). |

## Modeled TOCTOU and bootstrap defenses (`3d15f85`)

1. **`PB-FV01` (`crates/postbox-server/src/federation/auth.rs:317-355`, `crates/postbox-server/src/federation/state.rs:262-264,540-578`):** `POST /api/events/ticket` snapshots `token_cache_generation()` before resolving the caller token and checks that the generation is unchanged under `event_tickets.lock()`.
2. **`PB-FV02` (`crates/postbox-server/src/password_auth.rs:530-587`):** `POST /api/auth/login` re-checks `admin_password_hash` under `state.store.lock()` after off-thread PBKDF2 completes.
3. **`PB-FV03` (`crates/postbox-server/src/password_auth.rs:754-819`, `crates/postbox-store/src/auth_settings.rs:507-560`):** `POST /api/auth/password` allows initial Hub setup or password rotation for `Principal::Human` only, and calls `rotate_password_hash_atomic` inside one `IMMEDIATE` SQLite transaction that verifies caller liveness and expected password hash before updating the hash and revoking other human tokens.
4. **LAN session (`crates/postbox-server/src/lan_access.rs:200-247`, `crates/postbox-store/src/auth_settings.rs:355-398`):** `POST /api/auth/lan-session` accepts only a direct LAN peer, then checks the password under `state.store.lock()` and again inside the `IMMEDIATE` transaction that inserts the token.
5. **Password removal (`crates/postbox-server/src/password_auth.rs:823-860`, `crates/postbox-store/src/auth_settings.rs:419-436`):** `POST /api/auth/password/remove` works in `--mode local` only. It verifies the caller and the expected password hash again inside the transaction that deletes the hash.

## Scope and bounds

- Three configurations pass: `faithful` (`--mode hub`), `faithful-hub-lan` (`--mode hub --passwordless-lan`) and `faithful-local` (`--mode local`).
- 6 tokens (`th1`, `th2`, `ta1`, `ta2`, `tr1`, `trel2`), `MAX_TICKETS = 2`, `MAX_LOGIN_OPS = 1`, `MAX_PW_OPS = 1`, `MAX_REPLAY_OPS = 2`, 1 form thread, and 1 private peer event.
- With `MAX_PW_OPS = 1`, TLC verifies the `PB-FV03` caller-revocation TOCTOU and human-only initial Hub setup exhaustively within 5,720,832 distinct states for `faithful`, 7,451,136 for `faithful-hub-lan` and 10,893,312 for `faithful-local`; concurrent dual-setup and dual-rotation password hash CAS are covered by live integration tests in `crates/postbox-server/tests/integration/w12c_toctou_fixes.rs`.
- Covered server and store files are listed in [fv.json](fv.json). `scripts/verify-all.sh` checks manifest integrity and git drift against `syncCommit`.
- Live Rust integration tests for `PB-FV01`, `PB-FV02`, and `PB-FV03` run in `crates/postbox-server/tests/integration/w12c_toctou_fixes.rs`.
- Passwordless access trusts every direct LAN peer: the model does not separate the owner from another program on the LAN. A password is the control for that. `crates/postbox-server/tests/integration/lan_passwordless.rs` tests the peer, `Host` and proxy-header rules.
- Out of model scope: a password that `postbox password set --local-db` writes from another process, the token cache of the server, and a human token that a LAN session makes. `crates/postbox-server/tests/integration/lan_passwordless.rs` and `crates/postbox-cli/tests/cli.rs` test the first two, and `docs/DEPLOYMENT.md` gives the procedure for the third.
- Out of model scope: broadcast lag channels in `/api/wait` and `/api/events`, expired-ticket cookie fallback, human `X-Postbox-Peer` delivery acks, and form consent withdrawal (covered in `formal/thread-engine/`).

## Mutant checks

The [manifest](fv.json) defines 20 TLC checks: 3 faithful configurations (must pass) and 17 single-change mutants (each must violate its named invariant).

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
| `mutant-lan-session-hub-default` | `AgentCannotSatisfyHumanGate` |
| `mutant-lan-session-proxied-client` | `AgentCannotSatisfyHumanGate` |
| `mutant-lan-session-toctou` | `PasswordRotationAtomic` |
| `mutant-password-remove-hub-mode` | `PasswordRotationAtomic` |
| `mutant-password-remove-revoked-caller` | `PasswordRotationAtomic` |

## Run the checks

Run from the repository root:

```sh
# Fast manifest, drift, and Quint typecheck (wired into scripts/verify-all.sh)
./scripts/verify-formal-auth.sh --drift-only

# Full exhaustive TLC check on the 3 faithful configurations and all 17 mutants
./scripts/verify-formal-auth.sh

# Run a single named check
./scripts/verify-formal-auth.sh --only mutant-pb-fv01-mint-toctou
```
