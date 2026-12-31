# Session Addresses

An address such as `pi-dev-0164@machine` gets private messages, so one window at a time has it.
A client says which session it is, and the hub answers with the address.

## Register a Session

Add these optional fields to `POST /api/peers/register`:

- `session`: a stable key of the session. Pi makes it from the session ID, the file path and the host name, and the session [keeps it when its file moves](#files-that-move-and-copies).
- `window`: a random ID of the process. Without it, the session gets the proposed name, and several processes can share that name.
- `last`: the addresses that the session had, the latest first (at most 16). The hub skips an entry that is no address.
- `current`: the address that this process has now.

The answer has the `address` to use and `hold: {since, journal, idle}`.
Events up to `since` are not for this session.
`journal` names the database that numbers the events. After a change, saved event numbers mean nothing.
`idle` has the other addresses of the session that no window uses.

## Which Address a Session Gets

The hub uses the first rule that applies:

1. A window that registers again keeps its address.
2. A free address of the session comes next. If there are several, the session gets the one in use last.
   A window that ran until the hub stopped was in use later than one that ended before.
3. When the hub has no record of an address, the session gets it from `current` or `last` if nobody uses it.
   From `last`, that is the first entry, or an address that the database never saw.
4. Otherwise the session gets the proposed name, or a similar name if that one is in use.

A window that slept does not get its address back at once when an older client had it in the meantime.
It waits until no other window of the session is in doubt, because one of them can go on with its questions.

An address belongs to its principal and its session. Another principal with the same `session` gets another address.
A new database has no owners. If two logins used one session file, the first one that registers can get the address of the other one, and the messages that wait there.
A window that is back within 35 seconds after the hub start keeps its address.

## What a Window Takes From Another One

Messages stay with their address. The questions that a session asked do not: the owner must reach the session also when the window that asked has ended.
The window that gets `idle` goes on with the questions of these addresses, and Pi writes that in the session file before it opens its event stream.
Until then, other claims of the session wait. The hub gives each idle address to one window.
A window that runs hears about one in the answer to its heartbeat (`work_left: true`), ends its event stream and registers again.
An address that an older client took from a window is in `idle` too, for each window that names it in `last` or `current`. The session file says which window took the questions first.
The hub has no record of such an address, so no heartbeat tells about it. A window that runs goes on with its questions after the next registration.
Between a registration and its answer, a window has no event stream.

## Files That Move, and Copies

The session file says which key the session has and which file it is: the file number and the time of its birth.
A file that moves on its disk keeps both, and a copy gets others.

| What happened | What the session gets |
| --- | --- |
| The file moved on its disk, or the machine has another host name | Its address and its questions |
| The file was replaced at the same place, for example by an editor | Its address and its questions |
| The file is a copy: also after a move to another disk, or a restore at another place | An address of its own |
| The file went to another machine and back | The address that it had there before |
| A tool wrote the file again, and its place or the host name changed before the next start | An address of its own |
| The place changed, and the disk saves no birth of a file | An address of its own |

When a session does not go on with the last address in its file, its agent gets a message. It names the address that has the messages and the answers.

Files from earlier versions say less:

- A file from the first version with session keys does not say which file it is. If it moved before this rule, it counts as a copy, and its agent gets the message.
- A file from an older client has no key, so nothing tells a move from a copy. After a move, it keeps its address and its questions. A copy goes on with the same questions, so an answer reaches both sessions. The one that starts first gets the address.

These cases look like a move, and they are copies:

- A clone or a snapshot of a whole disk keeps the number and the birth of each file.
- A copy from before the move of the original can go to the place where the original was.

In both cases, two files can get one address, and the session that starts first has it.

## How Long a Window Has Its Address

The window sends the header `X-Postbox-Hold: <window> <address>` with each request.
It has the address while its event stream is open, until it disconnects.

One rule applies to each read of an address, to heartbeats and to disconnects:

- With the header, the window must have the address, and the request must name the same one.
- Without the header, no window may have the address. A token with human scope can still read events.

An event stream without the header gets no peer message for an address that a window has.
The stream of a window ends when the window does not have its address any more.

| Event | The hub keeps the address for |
| --- | --- |
| The stream ends | 3 seconds |
| The window registered, but opened no stream | 15 seconds |
| The hub started, or a heartbeat came without a stream | 35 seconds |

A claim in that time waits up to 5 seconds, or until the window connects or stops.
A window that disconnected does not come back, so the next start has the address at once, also after a hub start.

## Errors

| Status | Code | What to do |
| --- | --- | --- |
| `409` | `address_not_held` | Close the event stream and register again. Another window can have the address and its questions now, so open no stream before the answer. |
| `409` | `address_in_use` | A window has the address. Use another name. |
| `503` | `address_in_doubt` | The last window can still come back. Register again later. |

## Older Clients and Hubs

A client that sends no `session` registers as before, but it cannot take an address that a window has.
After a crash of such a client, the hub counts it as online for up to 3 minutes. A session that starts in this time gets a new address, and the messages stay at the old one.
The questions of an older client do not stay: the first window with these rules goes on with them, also while the older client runs.
An older client can take the address of a window that sleeps or has ended. The messages go to that client then, and the questions stay with the session.
If another window of the session runs at that time and did not take the questions yet, it goes on with them after its next registration.
If two windows that run register again at the same moment, both can go on with them. Then an answer reaches both.
While an older client has an address of a session, the session can get one more. That address stays, and a later window of the session can get it with its messages.
An older client can also count as online for up to 3 minutes after a clean stop, because its last heartbeat can arrive after its disconnect.
An older hub ignores the new fields and sends no `hold`. Then each start of a session gets a new address, so update the hub first.
If you go back to an older version and then forward again, a session gets a free address that this hub recorded before. It does not get an address that the older version gave it, and the messages that wait there stay unread.
The version from before the rule for files that move reads the same session files. When a file moved, that version gives the session another address. The session keeps that one in later versions, and its agent gets a message about the first one.

Older clients chose short random names, so two session files can have one address. It goes to the session that had it last: only the latest address in a file counts.
An older address in the file stays without a session, and the messages that wait there stay too.
If you copied a session file before the update, the copy has the same latest address. The session that starts first gets it.

## Short Names

A name without a machine, such as `pi-dev-0164`, means the session that runs with this name.
If none runs, it means the stored address with this name, so the message waits there.
If there are several, the hub answers `409` with `ambiguous_peer`.

## See Also

- [API Reference](API.md)
- [Address model](../formal/session-address/README.md)
- [Peer session history](SESSION_HISTORY.md)
