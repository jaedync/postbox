# Authentication, tickets and delivery

[Quint](postbox_protocol.qnt) models the server and store at `e521184`, with its projection of one active form unchanged. [The manifest](fv.json) lists source locations and test variants.
TLC checks every order of the modeled operations within the bounds below.

A LAN session gives the browser owner access. The server must check both the network and the password before it issues that session.
Password verification can run while a different request changes the password or revokes the caller's token.

## Six safety invariants

| Invariant | Requirement |
|---|---|
| `AgentCannotSatisfyHumanGate` | Only a human can approve a request. Only eligible LAN browsers can get a session without a password. |
| `PasswordRotationAtomic` | Login and LAN access must use the current password state. Password changes require a live human caller. Removal also requires LAN access, a stored hash and no environment password. |
| `RevokedTokenCannotOpenNewStream` | Revocation, logout and rotation invalidate tickets and prevent concurrent ticket creation. Each ticket works once. |
| `RevokedTokenClosesOpenStream` | Revocation, logout and password rotation close open event streams and `/api/wait` requests bound to the ended token. |
| `DeliveryStageMonotonic` | Only explicit targets can advance delivery from WaitingHuman to Sent, Delivered and PickedUp. Replay for all targets cannot advance delivery. |
| `NoForeignPeerLeak` | Only the peer owner can read private peer events. Only a relay for the correct machine can forward messages. |

## Lock boundaries and request checks

Paths below refer to `crates/postbox-server/src` and `crates/postbox-store/src`.

1. **Tickets (PB-FV01).** The server reads the token generation before authentication. It checks that generation again under the ticket lock.
   See `federation/auth.rs:379-424` and `federation/state.rs:380-388,878-915`.
2. **Login (PB-FV02, PB-BV02).** Login has no built-in password. After PBKDF2, the server checks the stored hash again under the store lock.
   See `password_auth.rs:565-632`.
3. **Password setup and rotation (PB-FV03).** A single SQLite `IMMEDIATE` transaction checks the caller and expected hash, changes the password and revokes other human tokens.
   See `password_auth.rs:796-861` and `auth_settings.rs:546-599`.
4. **LAN access.** A direct peer needs a LAN address. A proxy needs explicit trust and a LAN client address.
   A listed proxy must send `X-Forwarded-For`. Only the last entry on the last line identifies the client.
   The entry must be a bare LAN IP address. The host must qualify. Brackets require an IPv6 address without a zone identifier.
   A forwarded host must match.
   The server checks the password under the store lock and again in the transaction that inserts the token.
   See `lan_access/policy.rs:38-81,116-145`, `lan_access.rs:180-229` and `auth_settings.rs:383-431`.
5. **Removal.** Settings and the removal endpoint use the same policy. Local mode enables it by default. Hub mode requires `--passwordless-lan`.
   The caller supplies the current password. SQLite checks the caller and the expected hash again before removal.
   See `password_auth.rs:716-732,864-907` and `auth_settings.rs:289-321,452-475`.
6. **Live streams (D1).** Open SSE streams and `/api/wait` requests subscribe to the token generation watch channel and re-verify the token right after journal subscription.
   Token revocation, password rotation and token expiry close the stream before another event is sent.
   See `federation/state.rs:24-110,385-388` and `events.rs:2532-2829,2847-3044`.

## Scope and bounds

- TLC checks `faithful` (standard hub), `faithful-local` (local server) and `faithful-hub-lan` (hub with LAN access).
- Each run has six tokens, two tickets, one login or LAN request, one password operation and two replays.
  The model has one form thread and one private peer event.
- The model checks nine network cases after parsing. It combines successful direct and proxy requests into one browser identity before the store lock.
  It assumes a same-origin request. It trusts all eligible LAN clients equally.
- The status check covers all four combinations of a stored hash and an environment password.
  TLC starts both with and without a stored password. Removal requires a stored hash and no environment password.
- TLC checks caller revocation during verification. Rust tests concurrent password writes in `crates/postbox-server/tests/integration/w12c_toctou_fixes.rs`.
- Rust tests header parsing, CSRF, cookie attributes, database operations from another process and cache updates outside the model.
  The HTTPS scheme check in `password_auth.rs:406-430` applies to cookies, artifacts and viewers.
  See `artifact_files/policy.rs:45-53`, `artifact_files/serve.rs:463` and `viewer_assets.rs:61-73`.
  See `crates/postbox-server/tests/integration/lan_passwordless.rs` and `crates/postbox-cli/tests/cli.rs`.
- A replay in the model is a successful page. If the hub cannot read the reply history, it answers 503 without events and without a cursor.
  Such an answer changes no modeled state. See `HistoryUnavailable` in `events.rs:1009-1018` and `crates/postbox-server/tests/integration/watch_continuity.rs`.
- The model excludes secondary human tokens from LAN sessions, broadcast lag, expired-ticket fallback and human delivery acknowledgments.
  See [deployment](../../docs/DEPLOYMENT.md#browser-access-on-the-lan) for token management. The [delivery model](../delivery-and-approval-scopes/) covers consent withdrawal.

## LAN conformance

[The fixture](lan-grants.json) lists the six successful requests among 128 one-step traces.
Bits 0 through 6 select LAN access, a LAN peer, proxy headers, proxy trust, a LAN client, an allowed host and a host mismatch.
A request without proxy headers needs a LAN peer outside the proxy list. The client and forwarded host inputs do not apply.
The verification script compares the fixture with Quint. The Rust test sends all 128 requests through the router and checks each response.

Three stricter Rust controls failed as expected. A loopback-only direct rule failed at case 35. Loopback-only proxy trust failed at case 61.
A rule that excluded the custom host failed at case 35.

## Mutant checks

The three server configurations must satisfy all six invariants. Each of the 25 single-change variants must violate the indicated invariant.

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
| `mutant-lan-direct` | `AgentCannotSatisfyHumanGate` |
| `mutant-lan-proxy-without-headers` | `AgentCannotSatisfyHumanGate` |
| `mutant-lan-forwarded-address` | `AgentCannotSatisfyHumanGate` |
| `mutant-lan-host` | `AgentCannotSatisfyHumanGate` |
| `mutant-lan-forwarded-host` | `AgentCannotSatisfyHumanGate` |
| `mutant-password-remove-env` | `PasswordRotationAtomic` |
| `mutant-password-remove-missing` | `PasswordRotationAtomic` |
| `mutant-d1-open-stream-survives-revoke` | `RevokedTokenClosesOpenStream` |

## Run the checks

Run these commands from the repository root:

```sh
./scripts/verify-formal-auth.sh --drift-only
cargo test --offline -p postbox-server --test integration quint_lan_policy_matches_http_sessions
./scripts/verify-formal-auth.sh --strict
./scripts/verify-formal-auth.sh --only mutant-lan-forwarded-host
```

## See Also

- [Formal Verification Models](../README.md)
- [Thread Engine Formal Model](../thread-engine/README.md)
- [Architecture](../../docs/ARCHITECTURE.md)
