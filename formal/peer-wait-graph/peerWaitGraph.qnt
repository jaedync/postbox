// Paths below start at crates/postbox-server/src unless noted. Line numbers: f72615a.
module peerWaitGraph {
  // Disjoint fixtures share one engine. Graph includes two independent A -> B IDs.
  type Fixture = Graph | Self | Timers | OfflineGap | StaleGap | Local | Remote | Missing | Clash | Inbound | ReturnGap
  pure val CASES = Set(Graph, Self, Timers, OfflineGap, StaleGap, Local, Remote, Missing, Clash, Inbound, ReturnGap)
  pure val IDS = Set(0, 1, 2, 3)
  pure val CAP = 2 // liveness.rs:28,308-317. Fourth ID can stay pending through eviction.
  pure val TIMES = Set(30, 60, 180, 300)
  pure val STALE = 60 // federation/peers.rs:27-30, seconds since last heartbeat
  pure val OFFLINE = 180
  pure val PRUNE = 300
  pure val DEFAULT_MS = 30000 // liveness.rs:21-24,332-343
  pure val MAX_MS = 300000
  pure val RETURN_OK = false // Success uses the same lock boundary as refusal.
  pure val RESERVE_RETURN = false
  pure val FIXED = false // Proposed changes only. Traces always use the source at sync.

  type Pair = AB | BC | CA | AA | BA | Empty
  pure val PAIRS = Set(AB, BC, CA, AA, BA)
  type Presence = Online | Stale | Offline | Pruned | Unknown
  type Return = NoRoute | Waiting | Sending | Delivered
  type Route = Queue | Forward | Ambiguous | NotFound
  type Reason = NoFailure | Timeout | PeerOffline | PeerStale | PeerNotFound | CycleDetected | Cancelled
  type Phase = Fresh | Pending | Replied | Failed | Evicted
  // at is created_at while pending and the commit time after resolution (liveness.rs:88-107).
  type Ask = { phase: Phase, reason: Reason, reply: str, at: int, deadline: int }
  pure val NONE = { phase: Fresh, reason: NoFailure, reply: "", at: 0, deadline: 0 }
  type State = {
    fixture: Fixture, inbound: Return, now: int, seen: int, peer: Presence, handle: bool, touched: int, traffic: bool,
    asks: int -> Ask, edges: int -> Pair, adj: Pair -> int, waiters: Set[int],
    notified: Set[int], history: List[int], reused: bool
  }
  var s: State
  type Result = Started | Accepted | Forwarded | Conflict | DuplicateAskId | Cycle | Refused
              | Completed | AlreadyTerminal | FailRetry | Forbidden | Swept | Removed | Revived | Observed
              | Received | InFlight | Busy | Retriable | Returned | Recorded
  var result: Result
  // One-step observations for invariants and witnesses. They never enable actions.
  var broken_terminal: bool
  var lost_pending: bool
  var bad_responder: bool
  var wrong_route: bool
  var missed_wake: bool
  var parallel_drop: bool
  var stale_revival: bool
  var bad_tick: bool
  var pending_survived: bool

  pure def gap(f: Fixture): bool = f == OfflineGap or f == StaleGap
  pure def slots(f: Fixture): Set[int] =
    if (f == Graph) IDS else if (f == Timers or gap(f)) Set(0, 1) else Set(0)
  pure def pair(f: Fixture, i: int): Pair =
    if (f == Self) AA else if (gap(f) and i == 1) BA
    else if (i == 2) BC else if (i == 3) CA else AB
  pure def terminal(a: Ask): bool = a.phase == Replied or a.phase == Failed
  pure def pending(w: State): Set[int] = IDS.filter(i => w.asks.get(i).phase == Pending)
  pure def down(p: Presence): bool = p == Stale or p == Offline or p == Pruned
  pure def unavailable(p: Presence): Reason = if (p == Stale) PeerStale else PeerOffline

  // LivenessInner::new (liveness.rs:299-306), registration (federation/peers.rs:598-631),
  // disconnect (1492) or a tick (federation/types.rs:262-284) before admission.
  action create(f: Fixture): bool = all {
    s' = {
      fixture: f, inbound: NoRoute, now: 0, seen: 0, touched: 0, handle: f != Missing, traffic: false,
      peer: if (f == OfflineGap) Offline else if (f == StaleGap) Stale
            else if (f == Missing) Unknown else Online,
      asks: IDS.mapBy(_ => NONE), edges: IDS.mapBy(_ => Empty),
      adj: PAIRS.mapBy(_ => 0), waiters: Set(), notified: Set(), history: [], reused: false,
    },
    result' = Started, broken_terminal' = false, lost_pending' = false,
    bad_responder' = false, wrong_route' = false, missed_wake' = false,
    parallel_drop' = false, stale_revival' = false, bad_tick' = false, pending_survived' = false,
  }
  action init = {
    nondet fixture = CASES.oneOf()
    create(fixture)
  }

  // Bounded BFS from target back to asker (liveness.rs:169-216). The only
  // paths in this alphabet have length zero, one or two before the first cycle.
  pure def closes(w: State, p: Pair): bool = {
    val ab = w.adj.get(AB) > 0
    val bc = w.adj.get(BC) > 0
    val ca = w.adj.get(CA) > 0
    match p {
      | AA => true
      | AB => w.adj.get(BA) > 0 or (bc and ca)
      | BA => ab
      | BC => ca and ab
      | CA => ab and bc
      | Empty => false
    }
  }

  // LivenessInner::record_terminal, liveness.rs:308-317. Keep the queue separate
  // from the slots. A repeated ID can occur in the queue twice at sync.
  pure def remember(w: State, i: int, a: Ask): State = {
    val queue = w.history.append(i)
    val records = w.asks.set(i, a)
    if (queue.length() > CAP) {
      val oldest = queue.head()
      val drop = records.get(oldest).phase != Pending
      { ...w, history: queue.tail(),
        asks: if (drop) records.set(oldest, { ...NONE, phase: Evicted }) else records }
    } else { ...w, history: queue, asks: records }
  }
  pure def failure(r: Reason, at: int): Ask = { ...NONE, phase: Failed, reason: r, at: at }

  // Single terminal transition (liveness.rs:123-138,532-564,597-632,683-714).
  // All callers hold the engine mutex. Only pending records have a sender.
  pure def finish(w: State, i: int, a: Ask): State = {
    val edge = w.edges.get(i)
    val removed = { ...w, edges: w.edges.set(i, Empty),
      adj: w.adj.setBy(edge, n => n - 1), waiters: w.waiters.exclude(Set(i)),
      notified: if (w.waiters.contains(i)) w.notified.union(Set(i)) else w.notified }
    remember(removed, i, a)
  }

  // federation/state.rs:241-284, relay.rs:165-182,620-646. A short reference
  // resolves to b@node, except for Clash. Missing has no durable fallback.
  pure def resolve(w: State): Route =
    if (w.fixture == Clash) Ambiguous
    else if (w.fixture == Remote) Forward
    else if (FIXED and w.peer == Unknown) NotFound
    else Queue
  pure def rawMs(f: Fixture, i: int): int =
    if (f == Timers and i == 0) DEFAULT_MS else if (f == Graph) 1001 else MAX_MS + 1
  pure def ttl(ms: int): int = {
    val bounded = if (ms > MAX_MS) MAX_MS else if (ms < 1) 1 else ms
    (bounded + 999) / 1000
  }

  // One mutex region in register_ask (liveness.rs:352-410,219-232).
  // resolve_liveness_peer (federation/state.rs:286-310) gives canonical endpoints.
  pure def insert(w: State, i: int, p: Pair): State = {
    val a = { ...NONE, phase: Pending, at: w.now, deadline: w.now + ttl(rawMs(w.fixture, i)) }
    { ...w, asks: w.asks.set(i, a), edges: w.edges.set(i, p), adj: w.adj.setBy(p, n => n + 1),
      waiters: w.waiters.union(Set(i)), notified: w.notified.exclude(Set(i)),
      traffic: w.traffic or w.fixture == Local,
      reused: w.reused or terminal(w.asks.get(i)) }
  }

  // Wake set: sends after dropping the mutex (liveness.rs:555-562,618-625,693-711).
  // Tokio 1.54.1 sync/oneshot.rs:622-647,1171-1207 consumes the sender once.
  // Only the engine fixture holds the receiver; wait:false drops it (relay.rs:849-855).
  pure def wakes(old: State, after: State): Set[int] = after.notified.exclude(old.notified)
  pure def validSweep(old: State, after: State): bool = pending(old).forall(i => {
    val expired = old.asks.get(i).deadline <= after.now
    val mustFail = expired or after.peer == Stale or after.peer == Offline or
      (after.peer == Pruned and old.peer != Pruned)
    val expected = if (expired) Timeout else unavailable(after.peer)
    if (mustFail) after.asks.get(i) == failure(expected, after.now)
    else after.asks.get(i) == old.asks.get(i) or
      (old.peer == Pruned and after.asks.get(i) == failure(PeerOffline, after.now))
  })

  // Ghost obligations compare pre-state, command and actual result, not trace labels.
  action commit(after: State, out: Result, authorized: bool): bool = all {
    s' = after, result' = out,
    broken_terminal' = IDS.exists(i => {
      val before = s.asks.get(i)
      val a = after.asks.get(i)
      terminal(before) and a != before and a.phase != Evicted
    }),
    lost_pending' = pending(s).exists(i => {
      val a = after.asks.get(i)
      not(terminal(a)) and a != s.asks.get(i)
    }),
    bad_responder' = (not(authorized) and (out != Forbidden or after != s)),
    wrong_route' = ((out == Accepted and (s.fixture == Remote or s.fixture == Clash)) or
                   (out == Forwarded and s.fixture != Remote)),
    missed_wake' = (wakes(s, after) != (if (out == Refused and s.fixture == Local and not(FIXED)) Set(0)
      else pending(s).filter(i => terminal(after.asks.get(i))))),
    parallel_drop' = (s.adj.get(AB) == 2 and after.adj.get(AB) == 1),
    stale_revival' = (s.peer == Stale and after.peer == Online),
    pending_survived' = (IDS.exists(i => terminal(s.asks.get(i)) and after.asks.get(i).phase == Evicted)
      and pending(s).intersect(pending(after)) != Set()),
    bad_tick' = (out == Swept and not(validSweep(s, after))),
  }

  // relay.rs:689-754 registers before checking presence. Gap fixtures keep the
  // lock boundary visible. The other fixtures use stable routes through dispatch.
  action admit(i: int): bool = {
    val p = pair(s.fixture, i)
    val old = s.asks.get(i)
    val route = resolve(s)
    if (s.fixture == ReturnGap and (FIXED or RESERVE_RETURN)) commit(s, DuplicateAskId, true)
    else if (route == Ambiguous) commit(s, Conflict, true)
    else if (old.phase == Pending or (FIXED and terminal(old))) commit(s, DuplicateAskId, true)
    else if (route == NotFound) commit(remember(s, i, failure(PeerNotFound, s.now)), Refused, true)
    else if (FIXED and p == AB and down(s.peer))
      commit(remember({ ...s, traffic: s.traffic or s.fixture == Local }, i, failure(unavailable(s.peer), s.now)), Refused, true)
    else if (s.fixture == Local and s.peer == Offline)
      commit(finish(insert(s, i, p), i, failure(PeerOffline, s.now)), Refused, true)
    else if (closes(s, p)) commit(remember(s, i, failure(CycleDetected, s.now)), Cycle, true)
    else commit(insert(s, i, p), if (route == Forward) Forwarded else Accepted, true)
  }
  // Fresh IDs, plus the concurrent reverse request in relay.rs:689-743.
  action submit(i: int): bool = all {
    s.fixture != Inbound, s.asks.get(i).phase == Fresh,
    not(gap(s.fixture)) or i == 0 or s.asks.get(0).phase != Fresh,
    if (s.fixture == Timers) (s.now == 0 or s.now == STALE) and s.peer == Online else s.now == 0,
    admit(i),
  }
  // Active duplicate (liveness.rs:362-366) and same-asker reuse (relay.rs:376-400,669-681).
  action duplicate(i: int): bool = all { s.asks.get(i).phase == Pending, admit(i) }
  action reopen = all {
    s.fixture == Local, s.now == 0, s.peer == Online,
    s.asks.get(0).phase == Replied, not(s.reused), admit(0),
  }
  // check_target_liveness (liveness.rs:799-810), relay.rs:745-754, after registration.
  action verifyTarget = all {
    gap(s.fixture), s.asks.get(0).phase == Pending,
    commit(finish(s, 0, failure(unavailable(s.peer), s.now)), Refused, true),
  }

  // relay.rs:303-344,991-1030. Owner or human may reply, not another agent.
  // The fallback has no watcher or remote inbound route (1032-1134).
  action respond(i: int, allowed: bool): bool = {
    val old = s.asks.get(i)
    all {
      old.phase == Pending or terminal(old),
      if (not(allowed)) commit(s, Forbidden, allowed)
      else if (old.phase != Pending) commit(s, AlreadyTerminal, allowed)
      else commit(finish(s, i, { ...NONE, phase: Replied, reply: "answer", at: s.now }), Completed, allowed),
    }
  }
  action answer(i: int): bool = all {
    s.fixture == Graph or s.fixture == Timers or (s.fixture == Local and s.now == 0) or s.fixture == Remote,
    respond(i, true),
  }
  action wrongPeer = all { s.fixture == Local, s.asks.get(0).phase == Pending, respond(0, false) }
  // liveness.rs:595-632. Retry either terminal event after a reply or failure.
  action cancel(i: int): bool = all {
    s.fixture == Graph or s.fixture == Timers,
    s.asks.get(i).phase == Pending or terminal(s.asks.get(i)),
    if (s.asks.get(i).phase != Pending) commit(s, FailRetry, true)
    else commit(finish(s, i, failure(Cancelled, s.now)), Completed, true),
  }

  // PeerEvent::Tick (federation/types.rs:262-284,385-400). A configured remote
  // route stays online. Removed and missing peers have no snapshot entry.
  pure def tickPeer(w: State, t: int): Presence = {
    val age = t - w.seen
    if (w.peer == Pruned or w.peer == Unknown or w.fixture == Remote) w.peer
    else if (age >= PRUNE) Pruned
    else if (w.peer == Offline or age >= OFFLINE) Offline
    else if (age >= STALE) Stale else Online
  }
  // liveness.rs:634-714,735-756. AppState takes the snapshot BEFORE pruning,
  // so a local TTL prune sees Offline. A removed route has no match at all.
  pure def expire(w: State, i: int, status: Presence): State = {
    val a = w.asks.get(i)
    if (a.phase != Pending) w
    else if (w.now >= a.deadline) finish(w, i, failure(Timeout, w.now))
    else if (status == Offline or status == Stale or (FIXED and status == Pruned))
      finish(w, i, failure(unavailable(status), w.now))
    else w
  }
  // federation/state.rs:654-704, peers.rs:76-147, liveness.rs:846-911.
  // Only Local has a SQLite handle under test. Traffic protects both endpoints
  // (crates/postbox-store/src/forum.rs:429-446,1125-1173), even after resolution.
  pure def sweep(w: State, t: int, p: Presence): State = {
    val status = if (p == Pruned and w.peer != Pruned) Offline else p
    val activePeer = p == Online or p == Stale
    val keep = activePeer or t - w.touched < PRUNE or w.traffic
    val after = { ...w, now: t, peer: p, handle: w.handle and (w.fixture != Local or keep) }
    // At most two simultaneous timers. The queue cannot overflow here.
    expire(expire(after, 0, status), 1, status)
  }
  // liveness.rs:897-911. Model one uninterrupted snapshot, sweep and prune.
  action advance(t: int): bool = all {
    s.fixture == Timers or s.fixture == Local or s.fixture == Remote,
    t > s.now, commit(sweep(s, t, tickPeer(s, t)), Swept, true),
  }
  // federation/peers.rs:1492-1496,1572-1578 (leading edge of the sweep).
  action disconnect = all {
    s.fixture == Timers or (s.fixture == Local and s.now == 0), s.peer == Online,
    commit(sweep(s, s.now, Offline), Swept, true),
  }
  // federation/peers.rs:1199-1201,1284-1314 and 598-631. Neither operation
  // calls register_ask. A pruned peer needs a new registry entry.
  // A fast unchanged heartbeat skips the SQLite touch (peers.rs:971-979,
  // 1043-1050,1231-1246). A new registration always touches the row.
  action revive(touch: bool): bool = commit({ ...s, peer: Online, seen: s.now, handle: true,
    touched: if (touch) s.now else s.touched }, Revived, true)
  action heartbeat = all { s.fixture == Timers or s.fixture == Local, s.peer == Stale or s.peer == Offline,
    revive(s.peer == Offline or s.now - s.touched >= 300) }
  action register = all { s.fixture == Timers or s.fixture == Local, down(s.peer), revive(true) }
  // federation/peers.rs:1583-1623. Route removal does not itself call sweep.
  action removeRoute = all {
    s.fixture == Remote, s.peer == Online, s.asks.get(0).phase == Pending,
    commit({ ...s, peer: Pruned }, Removed, true),
  }
  // An inbound ask reserves a return route, NOT a local wait edge
  // (federation/forward.rs:519-665). The fixture has a registered endpoint.
  action receive = all {
    s.fixture == Inbound, s.inbound == NoRoute,
    commit({ ...s, inbound: Waiting }, Received, true),
  }
  // federation/relay.rs:997-1003,1032-1053,1099-1134,1192-1233. Stop at
  // the outbound await. A second reply must observe the in-flight request.
  action returnReply = all {
    s.inbound != NoRoute,
    if (s.inbound == Delivered) commit(s, AlreadyTerminal, true)
    else if (s.inbound == Sending) commit(s, Busy, true)
    else commit({ ...s, inbound: Sending }, InFlight, true),
  }
  // federation/relay.rs:1054-1097; federation/types.rs:481-507. HTTP 503
  // restores the route. On success record_remote_replied (liveness.rs:412-433)
  // retains the answer without waiting on a local receiver.
  action retryReturn = all {
    s.inbound == Sending, commit({ ...s, inbound: Waiting }, Retriable, true),
  }
  action finishReturn = all {
    s.inbound == Sending,
    commit(remember({ ...s, inbound: Delivered }, 0, { ...NONE, phase: Replied, reply: "answer" }), Returned, true),
  }
  // ReturnGap starts immediately after relay.rs:1056-1058 or :1078-1080
  // removes the inbound route. Another worker can register the same ID
  // before :1059-1063 or :1081-1083. Both writers replace the record, drop
  // its sender and leave the graph untouched (liveness.rs:412-433,464-482).
  // The fixed variant reserves the ID until this step.
  action recordReturn = {
    val outcome = if (RETURN_OK) { ...NONE, phase: Replied, reply: "answer" }
                  else failure(Cancelled, s.now)
    all {
      s.fixture == ReturnGap, not(terminal(s.asks.get(0))),
      commit(remember({ ...s, waiters: Set() }, 0, outcome), Recorded, true),
    }
  }
  // get_lifecycle (liveness.rs:716-722) is read-only even after eviction.
  action inspect = all { s.now > 0 or s.fixture == Self or s.fixture == Missing or s.fixture == ReturnGap or gap(s.fixture), commit(s, Observed, true) }

  action step = any {
    nondet i = slots(s.fixture).oneOf()
    submit(i),
    nondet i = slots(s.fixture).oneOf()
    duplicate(i),
    reopen, verifyTarget,
    nondet i = slots(s.fixture).oneOf()
    answer(i),
    wrongPeer,
    nondet i = slots(s.fixture).oneOf()
    cancel(i),
    nondet t = TIMES.oneOf()
    advance(t),
    disconnect, heartbeat, register, removeRoute, inspect,
    receive, returnReply, retryReturn, finishReturn, recordReturn,
  }

  // Independent cycle oracle: enumerate all simple rings in PAIRS, using
  // edges_by_ask rather than the adjacency counts used by the detector.
  val active = IDS.map(i => s.edges.get(i))
  val waitGraphAcyclic = not(active.contains(AB) and
    (active.contains(BA) or (active.contains(BC) and active.contains(CA)))) and not(active.contains(AA))
  val noSelfWaitEdge = s.adj.get(AA) == 0
  val edgeBijection = all {
    IDS.forall(i => s.edges.get(i) == (if (s.asks.get(i).phase == Pending) pair(s.fixture, i) else Empty)),
    PAIRS.forall(p => s.adj.get(p) == IDS.filter(i => s.edges.get(i) == p).size()),
  }
  val terminalAskImmutable = not(broken_terminal) and
    IDS.forall(i => terminal(s.asks.get(i)) implies s.edges.get(i) == Empty)
  val terminalHistoryBounded = all {
    not(lost_pending), s.history.length() <= CAP,
    s.history.length() == IDS.filter(i => terminal(s.asks.get(i))).size(),
    IDS.filter(i => terminal(s.asks.get(i))) == s.history.indices().map(j => s.history.nth(j)),
  }
  val sweepClearsStaleOrOfflineTargets = result == Swept implies (not(down(s.peer)) or pending(s) == Set())
  val validResponderOnly = not(bad_responder)
  val handleTableConsistent = all {
    s.fixture == Local implies all {
      (s.peer == Online or s.peer == Stale or s.traffic or pending(s) != Set()) implies s.handle,
      (s.peer == Pruned and not(s.traffic)) implies not(s.handle),
      s.peer == Offline implies (s.handle == (s.traffic or s.now - s.touched < 300)),
    },
    result == Revived implies (s.peer == Online and s.seen == s.now),
    (s.fixture == Local or s.fixture == Timers) implies all {
      (s.now - s.seen >= 300) == (s.peer == Pruned),
      s.peer == Online implies s.now - s.seen < 60,
      s.peer == Stale implies (60 <= s.now - s.seen and s.now - s.seen < 180),
    },
  }
  val deadlineAndReason = all {
    not(bad_tick),
    pending(s).forall(i => {
      val a = s.asks.get(i)
      a.at <= s.now and a.deadline > s.now and a.deadline <= a.at + 300
    }),
  }
  val waiterConservation = not(missed_wake) and s.waiters == pending(s)
  val targetRouting = all {
    not(wrong_route),
    s.fixture == Missing implies (s.asks.get(0).phase == Fresh or s.asks.get(0).reason == PeerNotFound),
    s.fixture == Inbound implies all {
      s.edges.get(0) == Empty,
      (s.inbound == Delivered) == (s.asks.get(0).phase == Replied),
      result == Retriable implies s.inbound == Waiting,
      (result == Busy or result == InFlight) implies s.inbound == Sending,
    },
  }
  val checkBeforeWait = gap(s.fixture) implies s.edges.get(0) == Empty

  // Negated reachability goals for fv.mjs traces.
  val witnessThreeHop = not(result == Cycle and s.adj.get(AB) > 0 and s.adj.get(BC) > 0)
  val witnessSelf = not(s.fixture == Self and result == Cycle)
  val witnessParallelDrop = not(parallel_drop)
  val witnessHistory = not(pending_survived)
  val witnessStaleRevival = not(s.fixture == Local and stale_revival and s.asks.get(0).reason == PeerStale)
  val witnessWrongPeer = result != Forbidden
  val witnessTimeout = not(s.fixture == Timers and s.now == 30 and result == Swept and s.asks.get(0).reason == Timeout)
  val witnessCascade = not(result == Swept and s.asks.get(0).reason == PeerOffline and s.asks.get(1).reason == PeerOffline)
  val witnessLateReply = not(s.fixture == Remote and result == AlreadyTerminal and s.asks.get(0).reason == Timeout)
  val witnessPrune = not(s.fixture == Local and s.peer == Pruned and not(s.handle))
  val witnessPinned = not(s.fixture == Local and s.peer == Pruned and s.traffic and s.handle and s.asks.get(0).reason == PeerStale)
  val witnessOfflineCleanup = not(s.fixture == Local and s.peer == Offline and not(s.handle))
  val witnessOrphan = not(result == Recorded and s.edges.get(0) == AB)
  val witnessRetry = result != Retriable
  val witnessForwardBusy = result != Busy
  val witnessForwardedReply = result != Returned
  val witnessOffline = not(s.fixture == Local and result == Refused)
  val witnessUnknown = not(s.fixture == Missing and result == Accepted)
  val witnessReopened = not(s.reused and result == Accepted)
  val witnessRemoved = not(s.fixture == Remote and result == Swept and s.peer == Pruned and s.asks.get(0).phase == Pending)
  val witnessReverse = not(gap(s.fixture) and result == Cycle)
}
