// crates/postbox-server/src/events.rs at 2d3e3f42215897d5ab9f391937313c582cc71463.
// Section references below use this file unless they name another source.
module eventsSseWait {
  type Fixture = Stream | Poll | Deadline | Bytes | Ceiling | Filters | Machine | Slots | Grace | Owners | Recorded | Expiry
  type Phase = Subscribing | Replaying | Waiting | Matched | TimedOut | Closed
  type Signal = Subscribed | Drained | Stale | Fresh | Timeout | Cancel
  type Target = Every | Thread | Artifact | Ask | Peer | Blank | Multiple
  type Role = Human | Participant | Other | Reader
  type Kind = Form | Review | Reply | Reroute | Wake | Digest | Replied | Failed | Message | Elsewhere
  type Outcome = Start | Sent | Attached | Pumped | Expired | Dropped | Transition | Queried
               | Opened | QuotaFull | RegistryFull | Removed | SharedDrop | Pruned | Armed | Completed | Elapsed
               | Detached | Accepted | Rejected | Delivered | Unseen | Exhausted | Observed

  // 28-39, 1295-1304, 1391-1404. The broadcast capacity equals CAP here.
  pure val CAP = 2
  pure val MAX_BYTES = 16777216
  pure val HALF = 8388608
  pure val LAST = 4
  pure val LIMIT = 3
  pure val PER = 2
  pure val WATCHERS = 1
  pure val IDS = 0.to(5)
  pure val USERS = 0.to(2)
  pure val KEYS = Set(0, 1)
  pure val ALL_KINDS = Set(Form, Review, Reply, Reroute, Wake, Digest, Replied, Failed, Message, Elsewhere)
  // Only the distance to u64::MAX matters in Ceiling. Owners starts with 2047 reserved entries.
  pure val TOP = 6
  pure val OWNER_ROOM = 1
  pure val SAFE_SEQUENCE = true
  pure val REQUIRE_OWNER = true

  type Pool = { active: Set[int], total: int, counts: int -> int, refs: int -> int }
  type State = {
    fixture: Fixture, phase: Phase, cursor: int, pool: Pool,
    head: int, ring: List[int], sizes: List[int], hits: Set[int],
    requested: int, initial: int, mode: int, through: int, pending: List[int], rx: List[int], reset: bool, missed: int,
    // Ghost: all matching publications still owed to this connection, independent of rx.
    due: List[int],
    kindSet: Set[Kind], visible: Set[Kind], selected: Target, status: int, role: Role, only: bool,
    grace: bool, owners: Set[int], issued: List[int]
  }
  var s: State
  var result: Outcome
  // Step observations for wire values and independent checks. No guard reads these.
  var emitted: List[int]
  var lag: int
  var correct: bool

  pure val EMPTY = { active: Set(), total: 0, counts: USERS.mapBy(_ => 0), refs: KEYS.mapBy(_ => 0) }
  action record(w: State, r: Outcome, out: List[int], loss: int, ok: bool): bool = all {
    s' = w, result' = r, emitted' = out, lag' = loss, correct' = ok,
  }
  action commit(w: State, r: Outcome): bool = record(w, r, [], 0, true)

  // 1270-1345, 1370-1376. Sample expensive byte and owner boundaries less often in random walks.
  pure def fixtureFor(n: int): Fixture =
    if (n == 0) Bytes else if (n == 1) Owners else if (n == 2) Expiry else if (n < 12) Ceiling
    else if (n < 64) Stream else if (n < 108) Poll else if (n < 124) Deadline
    else if (n < 134) Recorded else if (n < 164) Filters else if (n < 204) Machine else if (n < 244) Slots else Grace
  action init = {
    nondet sample = 0.to(255).oneOf()
    val f = fixtureFor(sample)
    all { s' = {
      fixture: f, phase: Subscribing, cursor: 0, pool: EMPTY,
      head: if (f == Ceiling) TOP - 2 else if (f == Recorded) 1 else if (f == Filters) 10 else 0,
      ring: [], sizes: [], hits: Set(),
      requested: 0, initial: 0, mode: 0, through: 0, pending: [], rx: [], reset: false, missed: 0, due: [],
      kindSet: Set(), visible: Set(), selected: Every, status: 0, role: Human, only: false,
      grace: false, owners: Set(), issued: []
    }, result' = Start, emitted' = [], lag' = 0, correct' = true }
  }

  // 1406-1428, 1510-1537, 1957-1961. IDs 0,1 share principal and ask. ID 2 is an unfiltered wait.
  // The single connection fixtures reuse ID 2, except for ask-specific waits (0 and 3).
  pure def principal(i: int): int = if (i <= 2) 0 else if (i == 5) 1 else i - 2
  pure def key(i: int): int = if (i < 2) 0 else if (i == 3) 1 else -1
  pure def occupied(p: Pool): Set[int] = KEYS.filter(k => p.refs.get(k) > 0)
  pure def acquire(p: Pool, i: int): Pool = {
    val k = key(i)
    { active: p.active.union(Set(i)), total: p.total + 1,
      counts: p.counts.setBy(principal(i), n => n + 1),
      refs: if (k < 0) p.refs else p.refs.setBy(k, n => n + 1) }
  }
  // 885-920. Drop both guards when the last response or a cancellation ends the request.
  pure def release(p: Pool, i: int): Pool = {
    val k = key(i)
    { active: p.active.exclude(Set(i)), total: p.total - 1,
      counts: p.counts.setBy(principal(i), n => n - 1),
      refs: if (k < 0) p.refs else p.refs.setBy(k, n => n - 1) }
  }
  // 956-986, 1406-1428, 1510-1537, 1957-1961, 2631-2654, 2899-2916. Failed registration drops the slot.
  action reserve(i: int): bool = {
    val p = s.pool
    val k = key(i)
    val busy = p.total >= LIMIT or p.counts.get(principal(i)) >= PER
    val full = k >= 0 and not(occupied(p).contains(k)) and occupied(p).size() >= WATCHERS
    val refuse = p.active.size() >= LIMIT or p.active.filter(j => principal(i) == principal(j)).size() >= PER
    val otherKeys = p.active.map(j => key(j)).exclude(Set(-1, k))
    val blocked = k >= 0 and otherKeys.size() >= WATCHERS
    val status = if (busy) QuotaFull else if (full) RegistryFull else Opened
    val expected = if (refuse) QuotaFull else if (blocked) RegistryFull else Opened
    val afterOpen = if (busy) s else if (full) { ...s, pool: release(acquire(p, i), i) }
                    else { ...s, pool: acquire(p, i) }
    all {
      s.fixture == Slots, not(p.active.contains(i)),
      record(afterOpen, status, [], 0, status == expected),
    }
  }
  // 885-920, 2975-2979. An SSE drop includes the task observing tx.closed().
  action remove(i: int): bool = all {
    s.fixture == Slots, s.pool.active.contains(i),
    commit({ ...s, pool: release(s.pool, i) },
      if (key(i) == 0 and s.pool.refs.get(0) > 1) SharedDrop else Removed),
  }
  // 1429-1441. Counted entries have no age limit. Grace and owner TTLs are separate.
  action prune = all {
    s.fixture == Slots,
    commit({ ...s, pool: { ...s.pool, refs: s.pool.refs } }, Pruned),
  }

  pure def flow(f: Fixture): bool = Set(Stream, Poll, Deadline).contains(f)
  pure def connected(w: State): bool = w.phase == Waiting or w.phase == Replaying
  pure def bytes(ids: List[int], sizes: List[int]): int = ids.foldl(0, (n, i) => n + sizes.nth(i - 1))
  // 781-818. At CAP=2 at most two old entries precede the new publication.
  pure def trim(ids: List[int], sizes: List[int]): List[int] =
    if (ids.length() > CAP or bytes(ids, sizes) > MAX_BYTES) ids.tail() else ids
  pure def retain(ids: List[int], sizes: List[int], weight: int): List[int] =
    if (weight > MAX_BYTES) [] else trim(trim(ids, sizes), sizes)
  // 1813-1818, 1899-1933. Send under inner, including events too large to retain.
  // Tokio 1.54.1 sync/broadcast.rs:660-695. rx includes outstanding sends until a receiver poll.
  action publish(hit: bool, weight: int): bool = {
    val id = s.head + 1
    val sizes = s.sizes.append(weight)
    val live = connected(s)
    all {
      (flow(s.fixture) and s.head < LAST and (s.phase == Subscribing or (live and s.fixture != Deadline)))
        or (s.fixture == Bytes and s.head < 4),
      commit({ ...s, head: id, ring: retain(s.ring.append(id), sizes, weight), sizes: sizes,
        hits: if (hit) s.hits.union(Set(id)) else s.hits,
        rx: if (live) s.rx.append(id) else s.rx,
        due: if (live and hit) s.due.append(id) else s.due }, Sent),
    }
  }
  // 1301, 1371-1375, 1826-1829, 1919-1929. Refuse MAX before persistence or broadcast.
  action publishLast = all {
    s.fixture == Ceiling, s.issued.length() < 3, s.phase != Closed,
    if (SAFE_SEQUENCE and s.head == TOP - 1) commit({ ...s, phase: Closed }, Exhausted)
    else {
      val seq = s.head + 1
      val nextSeq = if (seq == TOP) TOP else seq + 1
      commit({ ...s, issued: s.issued.append(seq), head: nextSeq - 1 }, Sent)
    },
  }

  pure def after(ids: List[int], hits: Set[int], c: int): List[int] =
    ids.select(i => i > c and hits.contains(i))
  pure def gap(w: State, c: int): int = {
    val floor = if (w.ring.length() == 0) w.head + 1 else w.ring.head()
    if (floor > c + 1) floor - c - 1 else 0
  }
  // 1949-2014, 2180-2188, 2635-2654, 2910-2941. Last-Event-ID overrides the URL.
  // Modes: absent, zero, at head, ahead, valid header over ahead, invalid header, previous.
  pure def url(m: int, h: int): int =
    if (m == 0 or m == 2) h else if (m == 3 or m == 4) h + 1
    else if (m == 6 and h > 0) h - 1 else 0
  action attach(m: int): bool = {
    val c = if (m == 4) 0 else url(m, s.head)
    val matches = after(s.ring, s.hits, c)
    val start = if (matches.length() == 0) s.head else c
    val immediate = s.fixture != Stream and matches.length() > 0
    val requested = if (m == 4 or m == 5) 0 else url(m, s.head)
    val ideal = range(1, s.head + 1).select(i => i > requested and i > s.head - CAP and s.hits.contains(i))
    val slot = acquire(s.pool, 2)
    val loss = gap(s, c)
    all {
      flow(s.fixture), s.phase == Subscribing,
      record({ ...s, phase: if (immediate) Matched else if (matches.length() > 0) Replaying else Waiting,
        cursor: if (immediate) matches.head() else start, requested: requested, initial: s.head, mode: m, through: s.head,
        pending: if (immediate) [] else matches, due: if (immediate) [] else ideal,
        reset: c > s.head, missed: loss, pool: if (immediate) release(slot, 2) else slot },
        Attached, if (immediate) [matches.head()] else [], loss,
        c == requested and matches == ideal and start == (if (ideal.length() == 0) s.head else requested)
          and loss == (if (requested + CAP < s.head) s.head - CAP - requested else 0)
          and (c > s.head) == (requested > s.head)),
    }
  }
  // 1118-1157, 2669-2744, 2958-3016. Drain a ready prefix with no intervening writer.
  // Tokio sync/broadcast.rs:1334-1354,1424-1427. Lag replaces rx at the locked snapshot.
  action pump = {
    val behind = s.rx.length() > CAP
    val loss = if (behind) gap(s, s.through) else 0
    val live = after(if (behind) s.ring else s.rx, s.hits, s.through)
    val batch = s.pending.concat(live)
    val once = s.fixture == Poll and batch.length() > 0
    val out = if (once) [batch.head()] else batch
    val want = s.due.select(i => i <= s.through or i > s.head - CAP)
    val expected = if (s.fixture == Poll and want.length() > 0) [want.head()] else want
    val lost = if (s.head > s.through + CAP) s.head - s.through - CAP else 0
    all {
      Set(Stream, Poll).contains(s.fixture), connected(s), s.rx.length() + s.pending.length() > 0,
      record({ ...s, phase: if (once) Matched else Waiting,
        cursor: if (once) batch.head() else s.head, through: s.head,
        pool: if (once) release(s.pool, 2) else s.pool,
        missed: s.missed + loss, pending: [], rx: [], due: [] }, Pumped, out, loss,
        out == expected and loss == lost),
    }
  }
  // 2714-2720, 2835-2849. The 408 response preserves the last consumed cursor and reset flag.
  action expire = all {
    s.fixture == Deadline, s.phase == Waiting,
    commit({ ...s, phase: TimedOut, pool: release(s.pool, 2) }, Expired),
  }
  // 885-898, 2631-2633, 2944-2945, 2978. A wait future or SSE body can drop before consumption.
  action disconnect = all {
    flow(s.fixture), connected(s),
    commit({ ...s, phase: Closed, pool: release(s.pool, 2), pending: [], rx: [], due: [] }, Dropped),
  }
  // 54-134, 629-641. Form has no thread. Message targets peer a. Reroute also notifies a.
  pure def routes(t: Target, k: Kind): bool = match t {
    | Every => true
    | Thread => Set(Review, Reply, Wake, Digest, Reroute).contains(k) and k != Reroute
    | Artifact => k == Form or k == Review
    | Ask => k == Replied or k == Failed
    | Peer => Set(Message, Reroute, Failed).contains(k) or k == Wake
    | _ => false
  }
  // 188-197, 402-485, 2247-2379. The fixture has legacy addresses a and b, not recorded owners.
  // The participant owns a. See federation/validation.rs:149-164 for the short name rule.
  pure def permits(r: Role, k: Kind): bool =
    if (Set(Replied, Failed, Message).contains(k)) r == Human or r == Participant else true
  action query(t: Target, r: Role, replies: bool): bool = {
    val invalid = t == Blank or t == Multiple
    val privateTarget = t == Ask or t == Peer
    val allowed = not(invalid) and (not(privateTarget) or r == Human or r == Participant)
    val raw = ALL_KINDS.filter(k => routes(t, k))
    val shown = if (allowed) raw.filter(k => permits(r, k) and (not(replies) or not(Set(Wake, Digest).contains(k)))) else Set()
    all {
      s.fixture == Filters,
      commit({ ...s, role: r, only: replies, selected: t, kindSet: raw, visible: shown,
        status: if (invalid) 400 else if (allowed) 200 else 403 }, Queried),
    }
  }

  // 188-197, 418-421, 1745-1753, 1922-1929. A durable owner for a overrides its short name.
  // The message targets a. The replay must use the immutable owner from publication.
  action recorded(r: Role): bool = all {
    s.fixture == Recorded,
    commit({ ...s, role: r, kindSet: Set(Message),
      visible: if (r == Human or r == Other) Set(Message) else Set() }, Queried),
  }

  // 682-743. The exported reducer is independent of both HTTP loops.
  pure def transition(p: Phase, e: Signal): Phase =
    if (e == Cancel) Closed
    else if (p == Subscribing and e == Subscribed) Replaying
    else if (p == Replaying and e == Drained) Waiting
    else if (Set(Replaying, Waiting).contains(p) and e == Fresh) Matched
    else if (p == Waiting and e == Timeout) TimedOut
    else p
  action dispatch(e: Signal): bool = {
    val p = transition(s.phase, e)
    val legal = if (e == Cancel) p == Closed else match s.phase {
      | Subscribing => p == (if (e == Subscribed) Replaying else Subscribing)
      | Replaying => p == (if (e == Drained) Waiting else if (e == Fresh) Matched else Replaying)
      | Waiting => p == (if (e == Fresh) Matched else if (e == Timeout) TimedOut else Waiting)
      | _ => p == s.phase
    }
    all {
      s.fixture == Machine,
      record({ ...s, phase: p }, Transition, [], 0, legal),
    }
  }

  // 1957-1973, 2103-2132, 2714-2720. Timeout arms grace before Drop removes the active key.
  action watch = all {
    Set(Grace, Expiry).contains(s.fixture), s.phase == Subscribing,
    commit({ ...s, pool: acquire(s.pool, 0), phase: Waiting }, Opened),
  }
  action arm = all {
    Set(Grace, Expiry).contains(s.fixture), s.phase == Waiting,
    commit({ ...s, pool: release(s.pool, 0), grace: true, phase: TimedOut }, Armed),
  }
  // 1448-1466, 1578-1583; liveness.rs:867-888. The winning watcher-only reply consumes grace.
  action complete = all {
    s.fixture == Grace, s.phase == TimedOut, s.grace,
    commit({ ...s, grace: false, phase: Closed, head: 1 }, Completed),
  }

  // 821-823, 1429-1441, 1448-1466. Advance to the reconnect deadline before pruning.
  action age = all {
    s.fixture == Expiry, s.phase == TimedOut,
    commit({ ...s, phase: Closed, grace: false }, Elapsed),
  }

  // 1483-1537, 1957-1973. The owner record remains after cancellation.
  action detach = all {
    s.fixture == Owners, s.owners == Set(),
    commit({ ...s, owners: Set(0), pool: release(acquire(s.pool, 0), 0) }, Detached),
  }
  // 1502-1505, 1510-1537, 1961. The owner records stay valid between waits.
  action admit = {
    val room = s.owners.size() < OWNER_ROOM
    all {
      s.fixture == Owners, s.phase == Subscribing,
      if (REQUIRE_OWNER and not(room)) commit({ ...s, phase: Closed }, Rejected)
      else commit({ ...s, owners: if (room) s.owners.union(Set(1)) else s.owners,
        phase: Waiting, pool: acquire(s.pool, 3) }, Accepted),
    }
  }
  // 426-454, 1755-1781, 2714-2744. An unrelated responder publishes a watcher-only reply.
  // There are no durable participants. Both delivery paths depend on the owner record.
  action answer = all {
    s.fixture == Owners, s.phase == Waiting,
    if (s.owners.contains(1)) commit({ ...s, phase: Matched, head: 1, cursor: 1, pool: release(s.pool, 3) }, Delivered)
    else commit({ ...s, phase: TimedOut, grace: true, head: 1, cursor: 1, pool: release(s.pool, 3) }, Unseen),
  }
  // 1370-1389. Read the journal after a finite fixture ends.
  action inspect = all {
    (flow(s.fixture) and not(connected(s)) and s.phase != Subscribing)
      or (s.fixture == Bytes and s.head == 4)
      or (s.fixture == Ceiling and (s.issued.length() == 3 or s.phase == Closed))
      or (s.fixture == Expiry and s.phase == Closed)
      or (Set(Grace, Owners).contains(s.fixture) and Set(Closed, Matched, TimedOut).contains(s.phase)),
    commit(s, Observed),
  }

  action step = any {
    all { flow(s.fixture), nondet hit = Set(false, true).oneOf() publish(hit, 1) },
    all { s.fixture == Bytes, nondet weight = Set(HALF, HALF + 1, MAX_BYTES + 1).oneOf() publish(true, weight) },
    publishLast,
    all { flow(s.fixture), nondet m = 0.to(6).oneOf() attach(m) },
    pump, expire, disconnect,
    all { s.fixture == Machine, nondet e = Set(Subscribed, Drained, Stale, Fresh, Timeout, Cancel).oneOf() dispatch(e) },
    all {
      s.fixture == Filters,
      nondet t = Set(Every, Thread, Artifact, Ask, Peer, Blank, Multiple).oneOf()
      nondet r = Set(Human, Participant, Other, Reader).oneOf()
      nondet replies = Set(false, true).oneOf()
      query(t, r, replies),
    },
    all { s.fixture == Recorded, nondet ownerRole = Set(Human, Participant, Other, Reader).oneOf() recorded(ownerRole) },
    all { s.fixture == Slots, nondet i = IDS.oneOf() reserve(i) },
    all { s.fixture == Slots, nondet j = IDS.oneOf() remove(j) },
    prune, watch, arm, complete, age, detach, admit, answer, inspect,
  }

  // Independent oracles. The retained suffix must be maximal as well as bounded.
  val journal = flow(s.fixture) or s.fixture == Bytes
  val monotone = not(journal) or s.head == s.sizes.length()
  val countBound = s.ring.length() <= CAP
  val byteBound = bytes(s.ring, s.sizes) <= MAX_BYTES
  val suffix = not(journal) or {
    val n = s.head - s.ring.length()
    s.ring == range(n + 1, s.head + 1) and
      (n == 0 or s.ring.length() == CAP or bytes(s.ring, s.sizes) + s.sizes.nth(n - 1) > MAX_BYTES)
  }
  val headAgrees = s.issued.length() == 0 or s.head == s.issued.nth(s.issued.length() - 1)
  val strictlyIncreasing = s.issued.indices().forall(i => s.issued.nth(i) == TOP - 1 + i)
  val snapshotExact = result != Attached or correct
  val resetExact = not(flow(s.fixture)) or s.phase == Subscribing or s.reset == (s.requested > s.initial)
  val gapExact = result != Attached or s.missed == (if (s.initial > s.requested + CAP) s.initial - s.requested - CAP else 0)
  val handoff = not(flow(s.fixture) and connected(s)) or
    s.pending.concat(s.rx.select(i => s.hits.contains(i))) == s.due
  val drainExact = result != Pumped or correct
  val drainCursor = result != Pumped or (if (s.phase == Matched) emitted == [s.cursor] else s.cursor == s.head)
  val timeoutCursor = not(Set(Expired, Unseen).contains(result)) or s.cursor == s.head
  val onceOnly = s.fixture != Poll or (emitted.length() <= 1 and (emitted.length() == 0 or s.phase == Matched))
  val closedReducer = result != Transition or correct
  val admissionExact = s.fixture != Slots or correct
  val perPrincipal = USERS.forall(u => s.pool.counts.get(u) <= PER)
  val globalBound = s.pool.total <= LIMIT
  val conserved = s.pool.total == s.pool.active.size() and USERS.forall(u =>
    s.pool.counts.get(u) == s.pool.active.filter(i => principal(i) == u).size())
  val released = s.fixture == Slots or s.fixture == Machine or
    s.pool.total == (if (connected(s)) 1 else 0)
  val registryBound = occupied(s.pool).size() <= WATCHERS
  val watcherCounts = KEYS.forall(k => s.pool.refs.get(k) == s.pool.active.filter(i => key(i) == k).size())
  val graceLifecycle = not(Set(Grace, Expiry).contains(s.fixture)) or s.grace == (s.phase == TimedOut)
  val ownerCoverage = s.fixture != Owners or (s.owners.size() <= OWNER_ROOM and
    (s.phase != Waiting or s.owners.contains(1)))
  val watchedDelivery = s.fixture != Owners or s.head == 0 or (s.phase == Matched and s.cursor == s.head)

  val recordedOwner = s.fixture != Recorded or result != Queried or
    s.visible.contains(Message) == not(Set(Participant, Reader).contains(s.role))
  val validQuery = s.fixture != Filters or result != Queried or (s.status == 400) == Set(Blank, Multiple).contains(s.selected)
  val targetExact = s.fixture != Filters or result != Queried or s.kindSet == match s.selected {
    | Every => ALL_KINDS
    | Thread => Set(Review, Reply, Wake, Digest)
    | Artifact => Set(Review, Form)
    | Ask => Set(Failed, Replied)
    | Peer => Set(Wake, Reroute, Message, Failed)
    | _ => Set()
  }
  val visibility = s.fixture != Filters or result != Queried or {
    val restricted = Set(Other, Reader).contains(s.role)
    val refused = restricted and Set(Ask, Peer).contains(s.selected)
    val privateKinds = if (restricted) Set(Failed, Replied, Message) else Set()
    val states = if (s.only) Set(Digest, Wake) else Set()
    (s.status == 403) == refused and
      s.visible == (if (refused) Set() else s.kindSet.exclude(privateKinds).exclude(states))
  }

  val witnessCeiling = not(result == Exhausted and s.issued == [TOP - 1])
  val witnessFullOwner = not(result == Rejected and s.owners == Set(0))
  val witnessOversize = not(s.fixture == Bytes and s.head == 4 and s.sizes == [HALF, HALF, HALF + 1, MAX_BYTES + 1])
  val witnessOverflow = not(s.fixture == Stream and result == Attached and lag > 0 and s.pending.length() == 2)
  val witnessHeader = not(s.fixture == Stream and result == Attached and s.initial == 2 and s.requested == 0 and s.pending.length() == 2 and s.mode == 4)
  val witnessReset = not(s.fixture == Stream and result == Attached and s.reset and s.initial > 0)
  val witnessWaitReset = not(s.fixture == Deadline and result == Expired and s.reset)
  val witnessWaitTimeout = not(s.fixture == Deadline and result == Expired and s.head > 0 and not(s.reset))
  val witnessReplay = not(s.fixture == Poll and result == Attached and emitted.length() == 1 and s.missed > 0)
  val witnessWaitLive = not(s.fixture == Poll and result == Pumped and s.phase == Matched and s.reset)
  val witnessWaitLag = not(s.fixture == Poll and result == Pumped and s.phase == Matched and lag > 0)
  val witnessStreamLag = not(s.fixture == Stream and result == Pumped and emitted.length() == 2 and lag > 0)
  val witnessHandoff = not(s.fixture == Stream and result == Pumped and emitted.length() == 3 and s.initial > 0)
  val witnessCancel = not(result == Dropped and s.fixture == Poll)
  val witnessDouble = not(result == Opened and s.pool.refs.get(0) == 2)
  val witnessRegistry = not(result == RegistryFull)
  val witnessPer = not(result == QuotaFull and s.pool.total == PER)
  val witnessGlobal = not(result == QuotaFull and s.pool.total == LIMIT)
  val witnessGrace = not(result == Completed)
  val witnessPrune = not(result == Pruned and s.pool.refs.get(0) > 0)
  val witnessRemove = not(result == SharedDrop and s.pool.refs.get(0) == 1)
  val witnessWaiting = not(s.fixture == Machine and s.phase == Waiting)
  val witnessTerminal = not(s.fixture == Machine and s.phase == Matched)
  val witnessTimedOut = not(s.fixture == Machine and s.phase == TimedOut)
  val witnessClosed = not(s.fixture == Machine and s.phase == Closed)
  val witnessPeer = not(result == Queried and s.selected == Peer and s.role == Participant and not(s.only))
  val witnessAsk = not(result == Queried and s.selected == Ask and s.role == Human)
  val witnessReader = not(s.fixture == Filters and result == Queried and s.selected == Every and s.role == Reader)
  val witnessOther = not(s.fixture == Filters and result == Queried and s.selected == Every and s.role == Other)
  val witnessOnly = not(result == Queried and s.selected == Every and s.role == Human and s.only)
  val witnessThread = not(result == Queried and s.selected == Thread and not(s.only))
  val witnessArtifact = not(result == Queried and s.selected == Artifact and s.role == Human)
  val witnessMultiple = not(result == Queried and s.selected == Multiple)
  val witnessBlank = not(result == Queried and s.selected == Blank)
  val witnessOwnerSuccess = result != Delivered
  val witnessRecorded = not(s.fixture == Recorded and result == Queried and s.role == Other)
  val witnessExpiry = result != Elapsed
  val witnessStreamReplay = not(s.fixture == Stream and result == Pumped and s.initial == 2 and emitted == [1, 2])
}
