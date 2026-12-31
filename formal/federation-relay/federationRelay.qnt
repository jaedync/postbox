// Postbox 2ab352a. Paths start at crates/postbox-server/src/federation/ unless noted.
module federationRelay {
  type Fixture = Return | Pinned | OutAsk | Blocking | OutSend | Local | Wall
  pure val WALL_CLOCK = true // Manual 7-day probe in live_expiry.rs, separate from fast CI replay.
  pure val FAST = Set(Return, Pinned, OutAsk, Blocking, OutSend, Local)
  pure val CASES = if (WALL_CLOCK) FAST.union(Set(Wall)) else FAST
  pure val MAX_ATTEMPTS = 2 // Caller retries. One POST per attempt (relay.rs:457-492).
  pure val TTL = 604800 // state.rs:179,224-238 (7-day default remote reply TTL)
  // A sweep can win during the five-second POST (relay.rs:476). Local asks
  // exercise uncapped timeouts above 5 minutes (300001 ms -> 301 s, ../liveness.rs:21-22,330-341).
  pure val ASK_MS = 3000
  pure val RESPONSES = Set(200, 302, 400, 401, 403, 408, 409, 429, 500, 503)
  pure val ACCEPT_REDIRECT = true // relay.rs:480
  pure val MARK_BEFORE_REUSE = false // forward.rs:542-556,612-626

  // First and Second identify concrete HTTP endpoints, not protocol generation numbers.
  type Link = First | Down | Second
  type Route = Absent | Pending | InFlight
  type Life = Fresh | Waiting | Replied | Timeout | Cancelled | Offline
  type Job = Idle | Posting | Accepted | Duplicate | WaitingRx
  type Op = Boot | Remove | Connect | Begin | Receive | Finish | Abort | Sweep | RepeatAsk
          | Reserve | Reverse | Answer | Collect | Drain | Restart | Inspect | ReuseAtExpiry
  type State = {
    fixture: Fixture, link: Link, route: Route, life: Life, job: Job, wire: Link,
    attempts: int, head: int, remoteHead: int, cursor: int, sent: int,
    queued: bool, reverse: bool, restarted: bool, age: int
  }
  var s: State
  // Ghost pre-state for safety predicates. Events never consult it.
  var pre: State
  var op: Op
  var arg: int // HTTP response at the transport boundary, or zero
  var http: int // zero denotes an internal step or a suspended request
  var value: int // returned cursor, drain count or number of failed asks

  pure def inbound(w: State): bool = Set(Return, Pinned, Wall).contains(w.fixture)
  pure def outbound(w: State): bool = Set(OutAsk, Blocking).contains(w.fixture)
  pure def terminal(w: State): bool = w.life != Fresh and w.life != Waiting
  pure def active(w: State): bool = w.job != Idle and w.job != WaitingRx
  pure def inc(b: bool): int = if (b) 1 else 0

  // ../lib.rs:173-276, peers.rs:417-507,560-571,649-672,694.
  // Return fixtures start just after forward.rs:521-666. Prime other origins with
  // one unrelated peer_send (forward.rs:480-518) to distinguish a cursor from zero.
  pure def initial(f: Fixture): State = {
    val incoming = Set(Return, Pinned, Wall).contains(f)
    { fixture:f, link:if (f == Wall) Down else First,
      route:if (incoming) Pending else Absent, life:Fresh, job:Idle, wire:Down,
      attempts:0, head:1, remoteHead:0, cursor:0, sent:0,
      queued:incoming, reverse:false, restarted:false, age:0 }
  }
  // ../lib.rs:173-276 and forward.rs:480-518,521-666 establish the initial state.
  action init = {
    nondet fixture = CASES.oneOf()
    all { s' = initial(fixture), pre' = initial(fixture), op' = Boot,
          arg' = 0, http' = 0, value' = 0 }
  }

  // Common observations at mod.rs:81-96. Each caller cites its Rust segment.
  action record(e: Op, n: int, w: State, status: int, data: int): bool = all {
    s' = w, pre' = s, op' = e, arg' = n, http' = status, value' = data
  }
  pure def done(w: State): State = { ...w, job:Idle, wire:Down }
  pure def failWait(w: State, reason: Life): State =
    { ...w, life:reason, head:w.head + 1 } // ../liveness.rs:920-950

  // peers.rs:1438-1624,1628-1691; ../liveness.rs:664-730,1003-1018.
  // Directory writes and their notifications finish before the next client operation.
  action remove = all {
    s.link == First,
    val fails = s.life == Waiting
    val removed = if (fails) failWait(s, Offline) else s
    record(Remove, 0, { ...removed, link:Down }, 200, inc(fails))
  }
  // peers.rs:560-571,649-672,694. A new directory entry leaves a captured URL alone.
  action connect = all {
    s.fixture != Wall, s.link != Second,
    record(Connect, 0, { ...s, link:Second }, 200, s.head)
  }
  // ../lib.rs:207-213,222-226,247-276; state.rs:342-376. Quiescent sender reload only.
  action restart = all {
    s.fixture == OutSend, s.job == Idle, not(s.restarted),
    record(Restart, 0, { ...s, restarted:true }, 0, 0)
  }

  // relay.rs:1124-1144,1206-1242,1299-1340; types.rs:481-509.
  // Only a pending route can reserve the POST. A missing URL preserves the route.
  action beginReply = all {
    inbound(s), s.fixture != Wall, s.age < TTL,
    val target = if (s.fixture == Pinned) First else s.link
    if (s.route == InFlight) record(Begin, 0, s, 409, 0)
    else if (s.route == Absent) record(Begin, 0, s, 404, 0)
    else if (target == Down) record(Begin, 0, s, 502, 0)
    else all {
      s.attempts < MAX_ATTEMPTS,
      record(Begin, 0, { ...s, route:InFlight, job:Posting, wire:target, attempts:s.attempts+1 }, 0, 0)
    }
  }
  // relay.rs:641-667,704-707,717-798,848-880; ../liveness.rs:353-408.
  action beginAsk = all {
    outbound(s), s.life == Fresh, s.link != Down,
    record(Begin, 0, { ...s, life:Waiting, job:Posting, wire:s.link, attempts:1, cursor:s.head }, 0, 0)
  }
  // relay.rs:727-782,832-845,895-932. Local calls use the uncontended inbox gate.
  action beginLocal = all {
    s.fixture == Local, s.life == Fresh,
    if (s.link == Down) record(Begin, 0, failWait(s, Offline), 503, 0)
    else record(Begin, 0, { ...s, life:Waiting, queued:true, head:s.head+1, cursor:s.head }, 202, s.head)
  }
  // relay.rs:494-540; http_client.rs:276-306,513-569. The destination is a snapshot.
  action beginSend = all {
    s.fixture == OutSend, s.link != Down, s.job == Idle, s.attempts < MAX_ATTEMPTS,
    record(Begin, 0, { ...s, job:Posting, wire:s.link, attempts:s.attempts+1 }, 0, 0)
  }
  // forward.rs:71-128,215-248,282-294,480-518; peers.rs:260-309.
  // Two fresh transport nonces, one send correlation key, within the cache TTL.
  action receive = all {
    s.fixture == OutSend, s.job == Posting,
    if (s.remoteHead > 0) record(Receive, 0, { ...s, job:Duplicate }, 409, 0)
    else record(Receive, 0, { ...s, job:Accepted, remoteHead:s.remoteHead+1, queued:true }, 200, 0)
  }

  // relay.rs:457-492. The plain HTTP client returns the parsed status unchanged
  // (http_client.rs:214-268,525-569). A 302 never reaches the destination handler.
  pure def accepted(code: int): bool = code < 300 or (ACCEPT_REDIRECT and code < 400)
  pure def refused(code: int): bool =
    code >= 400 and code < 500 and not(Set(401, 403, 408, 429).contains(code))

  // relay.rs:1146-1204; ../liveness.rs:410-432,461-497. The reservation lasts
  // through the terminal write under federation.inner. Network I/O holds no lock.
  action finishReply(code: int): bool = all {
    inbound(s), s.job == Posting,
    val end = done(s)
    if (accepted(code)) record(Finish, code, { ...end, route:Absent, life:Replied }, 200, 0)
    else if (refused(code)) record(Finish, code, { ...end, route:Absent, life:Cancelled }, 502, 0)
    else record(Finish, code, { ...end, route:Pending }, 502, 0)
  }
  // relay.rs:533-561. A gateway can lose the acknowledgement after delivery.
  action finishSend(code: int): bool = all {
    s.fixture == OutSend, active(s),
    (if (s.job == Accepted) Set(200, 503) else if (s.job == Duplicate) Set(409) else Set(302, 503)).contains(code),
    val end = done(s)
    if (accepted(code)) record(Finish, code, { ...end, sent:s.sent+1 }, 200, 0)
    else record(Finish, code, end, 502, 0)
  }
  // relay.rs:1008-1048. Only the sweep, reply or route removal resolves this receiver.
  pure def resolution(l: Life): int =
    if (l == Replied) 200 else if (l == Timeout) 504 else 503
  // relay.rs:873-893,941-935. fail_ask only removes an unresolved edge.
  action finishAsk(code: int): bool = all {
    outbound(s), s.job == Posting, Set(200, 302, 503).contains(code),
    val end = done(s)
    if (not(accepted(code)) and s.life == Waiting)
      record(Finish, code, failWait(end, Cancelled), 502, 0)
    else if (s.fixture == OutAsk) record(Finish, code, end, 202, s.cursor)
    else if (s.life == Waiting) record(Finish, code, { ...end, job:WaitingRx }, 0, 0)
    else record(Finish, code, end, resolution(s.life), 0)
  }
  // relay.rs:1033-1048. Tokio 1.54.1 sync/oneshot.rs:622-658,1271-1297.
  action collect = all {
    s.job == WaitingRx, terminal(s),
    record(Collect, 0, done(s), resolution(s.life), 0)
  }
  // relay.rs:1274-1294. Tokio 1.54.1 runtime/task/harness.rs:502-509 drops the
  // blocked future on cancellation. Other POSTs have no reply guard.
  action abort = all {
    active(s),
    val end = done(s)
    record(Abort, 0, { ...end, route:if (s.route == InFlight) Pending else s.route }, 0, 0)
  }

  // relay.rs:1094-1122,1235-1242; forward.rs:668-704; ../liveness.rs:560-592.
  // The reply can arrive before the transport response, or after a timeout.
  action answer = all {
    not(inbound(s)), s.life != Fresh,
    if (s.life == Waiting) record(Answer, 0, { ...s, life:Replied, head:s.head+1 }, 200, 0)
    else record(Answer, 0, s, 404, 0)
  }
  // relay.rs:722-724,768-770,783-809; ../liveness.rs:361-364.
  // A local ask with the same ID tests both the remote reservation and local history.
  action reserve = all {
    s.fixture != Wall, s.route != Absent or s.life != Fresh,
    not(s.age == TTL and s.route == Pending),
    val reserved = s.route != Absent or s.life != Fresh
    record(Reserve, 0, s, if (reserved) 409 else 202, 0)
  }
  // forward.rs:537-561. An inbound duplicate must not enqueue a second ask.
  action repeatAsk = all {
    inbound(s), s.fixture != Wall, not(s.age == TTL and s.route == Pending),
    val taken = s.route != Absent or terminal(s)
    record(RepeatAsk, 0, s, if (taken) 409 else 200, 0)
  }
  // relay.rs:783-831; ../liveness.rs:173-232,366-387,920-950. The reverse
  // ask r would close the only two-edge cycle, so it never gets an edge.
  action reverseAsk = all {
    s.life == Waiting, not(s.reverse),
    record(Reverse, 0, { ...s, reverse:true, head:s.head+1 }, 409, 0)
  }
  // ../liveness.rs:736-812,891-902,1003-1018; state.rs:224-238,661-694.
  // A POST can start just before the TTL. After rollback at the boundary the next sweep
  // must collect the pending route. The sweep time is explicit in the Rust API.
  action sweep = all {
    if (inbound(s)) all {
      s.fixture != Wall, s.route != Absent, s.age < TTL or s.route == Pending,
      if (s.route == Pending) record(Sweep, TTL, { ...s, route:Absent, life:Timeout, age:TTL }, 0, 0)
      else record(Sweep, TTL, { ...s, age:TTL }, 0, 0)
    } else all {
      outbound(s), s.life == Waiting,
      record(Sweep, ASK_MS, failWait(s, Timeout), 0, 1)
    }
  }
  // forward.rs:537-556,612-645. At sync the check runs *after* the sweep but
  // *before* record_remote_expired. No concurrent thread is needed for this order.
  action reuseAtExpiry = all {
    s.fixture == Wall, s.age == 0,
    val expired = { ...s, life:Timeout, age:TTL }
    if (MARK_BEFORE_REUSE) record(ReuseAtExpiry, TTL, { ...expired, route:Absent }, 409, 0)
    else record(ReuseAtExpiry, TTL, { ...expired, route:Pending, head:s.head+1, queued:true }, 200, 0)
  }
  // relay.rs:1342-1370; peers.rs:349-408. Terminal asks disappear at drain,
  // but a send remains visible even if the sender lost the acknowledgement.
  action drain = all {
    not(outbound(s)), not(s.age == TTL and s.route == Pending and s.fixture != Wall),
    val visible = s.queued and not(terminal(s))
    record(Drain, 0, { ...s, queued:false }, 200, inc(visible))
  }
  // peers.rs:729-788; ../events.rs:1372-1378. Directory ticks are inert here.
  action inspect = record(Inspect, 0, s, 200, s.head)

  // Interleave mod.rs:81-96 with ../liveness.rs:1003-1018 and suspended calls.
  action step = any {
    remove, connect, restart, beginReply, beginAsk, beginLocal, beginSend, receive,
    nondet replyCode = RESPONSES.oneOf()
    finishReply(replyCode),
    nondet sendCode = Set(200, 302, 409, 503).oneOf()
    finishSend(sendCode),
    nondet askCode = Set(200, 302, 503).oneOf()
    finishAsk(askCode),
    abort, answer, collect, reserve, repeatAsk, reverseAsk, sweep, reuseAtExpiry, drain, inspect,
  }

  // HTTP failure must not count as acceptance. A terminal concurrent answer
  // takes precedence over a failed ask POST (relay.rs:873-893).
  val positiveAck = (op == Finish and arg >= 300 and not(terminal(pre))) implies http == 502
  val expiredIdFenced = (op == ReuseAtExpiry or (op == RepeatAsk and pre.life == Timeout)) implies
    (http == 409 and s.life == Timeout and s.route == Absent and s.head == pre.head)
  val oneFlight = inbound(s) implies ((s.route == InFlight) == active(s))
  val busyConflict = (op == Begin and pre.route == InFlight) implies (http == 409 and s == pre)
  val missingRetry = (op == Begin and pre.fixture == Return and pre.link == Down and pre.route == Pending)
    implies (http == 502 and s == pre)
  val targetSnapshot = (op == Begin and active(s) and not(active(pre))) implies
    (s.wire == (if (s.fixture == Pinned) First else s.link) and s.wire != Down)
  val stableFlight = ((active(pre) and active(s)) implies s.wire == pre.wire) and
    (op == Finish implies s.link == pre.link)
  val abortRestores = (op == Abort and inbound(s)) implies (s.route == Pending and s.life == Fresh)
  val retryClass = (op == Finish and inbound(s) and Set(401,403,408,429,500,503).contains(arg))
    implies (s.route == Pending and s.life == Fresh and http == 502)
  val refusalCloses = (op == Finish and inbound(s) and Set(400,409).contains(arg))
    implies (s.route == Absent and s.life == Cancelled and http == 502)
  val replyCommits = (op == Finish and inbound(s) and arg == 200)
    implies (s.route == Absent and s.life == Replied and http == 200)
  val expiryScope = (op == Sweep and inbound(s)) implies
    (if (pre.job == Posting) s.route == InFlight and s.life == Fresh else s.route == Absent and s.life == Timeout)
  val correlationReserved = op == Reserve implies (http == 409 and s == pre)
  val noDuplicateAsk = op == RepeatAsk implies (http == 409 and s == pre)
  val oncePerSend = s.remoteHead <= 1 and ((op == Receive and pre.remoteHead == 1) implies
    (http == 409 and s.queued == pre.queued))
  val sendReceipt = (op == Finish and s.fixture == OutSend) implies
    (s.sent == pre.sent + inc(http == 200) and (arg == 200 implies http == 200))
  val drainExact = (op == Drain) implies (not(s.queued) and value == inc(pre.queued and
    (pre.life == Fresh or pre.life == Waiting)))
  val noLostCursor = (http == 202 and (op == Begin or op == Finish)) implies
    (value == 1 and value <= s.head)
  val headMonotone = s.head >= pre.head and s.remoteHead >= pre.remoteHead
  val terminalStable = terminal(pre) implies s.life == pre.life
  val rejectLate = (op == Answer and terminal(pre)) implies (http == 404 and s == pre)
  val timeoutCloses = (op == Sweep and outbound(s)) implies
    (s.life == Timeout and s.head == pre.head+1 and value == 1)
  val cancelOnFailure = (op == Finish and outbound(s) and pre.life == Waiting and arg == 503)
    implies (s.life == Cancelled and s.head == pre.head+1 and http == 502)
  val waitResult = (s.fixture == Blocking and terminal(pre) and (op == Finish or op == Collect))
    implies (s.job == Idle and http == (if (s.life == Replied) 200 else if (s.life == Offline) 503 else 504))
  val rejectCycle = (op == Reverse) implies (http == 409 and s.reverse and s.life == Waiting and s.head == pre.head+1)
  val failOffline = (op == Begin and s.fixture == Local and pre.link == Down)
    implies (http == 503 and s.life == Offline and not(s.queued))
  val removalCloses = (op == Remove and pre.life == Waiting) implies
    (value == 1 and s.life == Offline and s.head == pre.head+1)

  // Inverted reachability properties for fv.mjs traces.
  val witnessRedirect = not(op == Finish and s.fixture == Return and arg == 302)
  val witnessSendRedirect = not(op == Finish and s.fixture == OutSend and arg == 302)
  val witnessAskRedirect = not(op == Finish and s.fixture == OutAsk and pre.life == Waiting and arg == 302)
  val witnessExpiredRepeat = not(op == RepeatAsk and pre.life == Timeout)
  val witnessBusy = not(op == Begin and http == 409)
  val witnessCollision = not(op == Reserve and pre.route == InFlight)
  val witnessRetry = not(op == Begin and s.attempts == 2 and s.route == InFlight and pre.route == Pending)
  val witnessMissing = not(op == Begin and http == 502)
  val witnessSwap = not(op == Begin and s.fixture == Pinned and s.link == Second and s.wire == First)
  val witnessCaptured = not(op == Connect and active(s) and s.wire == First)
  val witnessReconnected = not(op == Begin and s.fixture == Return and s.wire == Second)
  val witnessAborted = not(op == Abort and inbound(s))
  val witnessExpired = not(op == Sweep and s.life == Timeout and inbound(s))
  val witnessOverTTL = not(op == Sweep and s.route == InFlight)
  val witnessAckLost = not(op == Finish and pre.job == Accepted and arg == 503)
  val witnessReplay = not(op == Receive and http == 409)
  val witnessReload = not(op == Restart and s.remoteHead == 1)
  val witnessSend = not(op == Finish and pre.job == Accepted and arg == 200 and s.sent == 1 and http == 200)
  val witnessInbox = not(op == Drain and value == 1 and s.fixture == OutSend)
  val witnessFiltered = not(op == Drain and pre.queued and terminal(s))
  val witnessEarly = not(op == Finish and s.fixture == OutAsk and s.life == Replied and arg == 503)
  val witnessResolution = not(op == Collect and s.life == Replied)
  val witnessTimeout = not(op == Collect and http == 504)
  val witnessOffline = not(op == Begin and http == 503)
  val witnessLocal = not(op == Answer and http == 200 and s.fixture == Local)
  val witnessCycle = not(op == Reverse)
  val witnessCancel = not(op == Finish and s.life == Cancelled and outbound(s))
  val witnessRemoved = not(op == Answer and s.link == Second and s.life == Offline and outbound(s))
  val witnessReply200 = not(op == Finish and inbound(s) and arg == 200)
  val witnessReply400 = not(op == Finish and inbound(s) and arg == 400)
  val witnessReply401 = not(op == Finish and inbound(s) and arg == 401)
  val witnessReply403 = not(op == Finish and inbound(s) and arg == 403)
  val witnessReply408 = not(op == Finish and inbound(s) and arg == 408)
  val witnessReply409 = not(op == Finish and inbound(s) and arg == 409)
  val witnessReply429 = not(op == Finish and inbound(s) and arg == 429)
  val witnessReply500 = not(op == Finish and inbound(s) and arg == 500)
  val witnessReply503 = not(op == Finish and inbound(s) and arg == 503)
}
