# Session Addresses

An address such as `pi-dev-0164@machine` gets private messages, so one window at a time has it.
A client says which session it is, and the hub answers with the address.

## Register a Session

Add these optional fields to `POST /api/peers/register`:

- `session`: a stable key of the session. Pi sends a hash of the session ID, the file path and the host name.
- `window`: a random ID of the process. Without it, the session gets the proposed name, and several processes can share that name.
- `last`: the addresses that the session had, the latest first (at most 16).
- `current`: the address that this process has now.

The answer has the `address` to use and `hold: {since, journal}`.
Events up to `since` are not for this session.
`journal` names the database that numbers the events. After a change, saved event numbers mean nothing.

## Which Address a Session Gets

The hub uses the first rule that applies:

1. A window that registers again keeps its address.
2. A free address of the session comes next. If there are several, the session gets the one in use last.
3. When the hub has no record, for example in a new database, the session gets an address from `current` or `last` that nobody uses.
4. Otherwise the session gets the proposed name, or a similar name if that one is in use.

An address belongs to its principal and its session. Another principal with the same `session` gets another address.

## How Long a Window Has Its Address

The window sends the header `X-Postbox-Hold: <window> <address>` with its event stream, replay, inbox, heartbeat and disconnect requests.
It has the address while its event stream is open, until it disconnects.

| Event | The hub keeps the address for |
| --- | --- |
| The stream ends | 3 seconds |
| The window registered, but opened no stream | 15 seconds |
| The hub started, or a heartbeat came without a stream | 35 seconds |

A claim in that time waits up to 5 seconds.

## Errors

| Status | Code | What to do |
| --- | --- | --- |
| `409` | `address_not_held` | Register again. Another window can have the address now. |
| `409` | `address_in_use` | A window has the address. Use another name. |
| `503` | `address_in_doubt` | The last window can still come back. Register again later. |

## Older Clients and Hubs

A client that sends no `session` registers as before, but it cannot take an address that a window has.
An older hub ignores the new fields and sends no `hold`. Then each start of a session gets a new address, so update the hub first.

## See Also

- [API Reference](API.md)
- [Address model](../formal/session-address/README.md)
- [Peer session history](SESSION_HISTORY.md)
