// All JS citations are relative to
// plugins/antigravity/mcp/. Node 26.13.1 internal/process/task_queues.js:63-104:
// drain promise jobs between I/O callbacks. No timer interleaves with this drain.
module mcpSessionFsm {
  // Admission bound. An existing lookup can still start generation four.
  pure val MAX_ATTEMPTS = 3
  pure val MAX_PROBES = 2
  pure val MAX_TOOLS = 2
  pure val BASE_MS = 10
  pure val CAP_MS = 25
  pure val CACHE_AFTER_CLOSE = false
  pure val ALLOW_IDLE_SPAWN = false

  // Online is the registered phase. Failed waits for a caller, unlike Backoff.
  type Phase = Idle | Registering | Online | Backoff | Failed | Closed
  type Dial = Quiet | Connecting | Rechecking | Spawning
  type Scenario = Session | Remote | Warm | Fresh | BadBind | BadDir | FileLink
                | WrongScope | RenameError | StartLocal | OtherWinner | StartFailed
  type Stage = Initial | Resolving | RemoteReady | Starting | LocalReady | Rejected
  type Op = Begin | Initialize | Call | Retry | Ready | SyncThrow | DialError | DialRefused | Stopped
          | Accepted | Unavailable | Unauthorized | Forbidden | Reset
          | Healthy | Probe401 | Probe403 | Probe503 | Timeout
          | Pulse | BeatOK | Beat401 | Beat403 | Beat503 | BeatReset | Peer403 | Peer401 | PeerReset
          | Shutdown | Resolve | Existing | Launch | Listening | Inspect

  // Nonzero task, probe and beat are the actual generations holding the await.
  // attempts is a ghost count independent of registrationGen. late and stale
  // record forbidden writes, even if a later transition restores the same phase.
  type Peer = {
    phase: Phase, gen: int, attempts: int, failures: int, delay: int, timers: int,
    interval: int, handle: int, conn: bool, last: bool, dial: Dial, background: bool,
    task: int, requests: int, tools: int, probe: int, older: int, beat: int, disconnects: int,
    closed: bool, late: bool, stale: bool, badBeat: bool, badDial: bool, badHealth: bool, idleSpawn: bool
  }
  type Daemon = {
    stage: Stage, privateDir: bool, bound: bool, boots: int, saved: bool,
    privateFile: bool, temp: bool, launches: int, ownsPid: bool, hasToken: bool
  }
  var scenario: Scenario
  var p: Peer
  var d: Daemon
  var op: Op

  // server.mjs:264-266,1971-2042; daemon.mjs:57-59. Separate fresh handlers.
  action init = {
    nondet isSession = Set(true, false).oneOf()
    nondet fixture = Set(Remote, Warm, Fresh, BadBind, BadDir, FileLink,
                         WrongScope, RenameError, StartLocal, OtherWinner, StartFailed).oneOf()
    all {
      scenario' = if (isSession) Session else fixture, op' = Begin,
      p' = { phase: Idle, gen: 0, attempts: 0, failures: 0, delay: 0, timers: 0,
        interval: 0, handle: 0, conn: false, last: false, dial: Quiet, background: false,
        task: 0, requests: 0, tools: 0, probe: 0, older: 0, beat: 0, disconnects: 0,
        closed: false, late: false, stale: false, badBeat: false, badDial: false, badHealth: false, idleSpawn: false },
      d' = { stage: Initial, privateDir: false, bound: false, boots: 0, saved: false,
        privateFile: false, temp: false, launches: 0, ownsPid: false, hasToken: false }
    }
  }

  // server.mjs:269-298,2044-2060. All changed phases cancel the old handles.
  pure def move(x: Peer, phase: Phase): Peer = {
    val n = if (phase == Backoff) x.failures + 1 else if (phase == Registering) x.failures else 0
    val ms = if (n == 1) BASE_MS else if (n == 2) 2 * BASE_MS else CAP_MS
    val kept = 0
    { ...x, phase: phase, failures: n, delay: if (phase == Backoff) ms else 0,
      timers: kept + (if (phase == Backoff) 1 else 0), interval: 0 }
  }
  // server.mjs:279-281,2085,2291. Generation belongs to an attempt, not the socket.
  pure def attempt(x: Peer): Peer = {
    val nextPhase = move(x, Registering)
    { ...nextPhase, gen: x.gen + 1, attempts: x.attempts + 1 }
  }
  // server.mjs:146-174,286-293,2062-2082,2345-2354. A reset invalidates the
  // connection; 503 retains it. Failed does not arm the timer.
  pure def failure(x: Peer, transient: bool, invalidate: bool): Peer = {
    val y = move(x, if (transient) Backoff else Failed)
    { ...y, conn: x.conn and not(invalidate) }
  }
  // server.mjs:2283-2318,2345-2357; daemon.mjs:1055. Promise installation
  // precedes construction. SyncThrow completes catch and finally in that job.
  pure def ensureRegistered(x: Peer, throws: bool): Peer = {
    val y = if (x.phase == Registering) x else attempt(x)
    val owner = { ...y, task: y.gen }
    if (x.phase == Closed or x.phase == Online) x
    else if (y.task == y.gen) y
    else if (throws) {
      val failed = failure(owner, false, false)
      { ...failed, task: 0, tools: 0 }
    } else { ...owner, requests: y.requests + 1 }
  }
  // server.mjs:1982-2005,2104-2109. A tool and a background caller can await
  // the same raw promise. Only a fresh call after preflight is a Rechecking dial.
  pure def connect(x: Peer, bg: bool, kind: Dial): Peer = {
    if (x.conn) ensureRegistered(x, false)
    else { ...x, dial: if (x.dial == Quiet) kind else x.dial, background: bg or x.background }
  }
  // server.mjs:2045-2060,2084-2110,2425-2451. Callback identity, not time,
  // selects the next firing (Node internal/timers.js:653-691).
  pure def registerInBackground(x: Peer): Peer = {
    val y = attempt(x)
    if (not(x.conn) and x.last) { ...y, probe: y.gen, older: x.probe }
    else connect(y, true, Connecting)
  }
  // server.mjs:2045-2060,2586-2599. One commit per callback and its jobs.
  action peer(y: Peer, event: Op): bool = all {
    p' = y, op' = event, d' = d, scenario' = scenario
  }
  // server.mjs:2084-2094,2450. A tool can reset registration before an
  // older preflight returns. Bound the number still on the wire, not the phase.
  val probeCount = if (p.older > 0) 2 else if (p.probe > 0) 1 else 0
  action start = all {
    p.attempts < MAX_ATTEMPTS, Set(Idle, Failed, Backoff).contains(p.phase),
    probeCount < MAX_PROBES or p.conn,
    peer(registerInBackground(p), if (p.phase == Backoff) Retry else Initialize)
  }
  // server.mjs:2500-2508,1534-1542. postbox_open_ui needs no further I/O.
  action call = all {
    p.phase != Closed, p.phase != Online, p.tools < MAX_TOOLS,
    p.attempts < MAX_ATTEMPTS or p.task > 0,
    peer(connect({ ...p, tools: p.tools + 1 }, false, Connecting), Call)
  }
  // server.mjs:1985-2004,2105-2108,2283-2294,2500-2508. Closing the handler
  // guards both the cache writes and ensureRegistered.
  action connected(event: Op): bool = {
    val done = { ...p, dial: Quiet, background: false }
    val cache = p.phase != Closed or CACHE_AFTER_CLOSE
    val resolved = { ...done, conn: cache, last: p.last or cache, late: p.late or (p.closed and cache) }
    all {
      p.dial != Quiet,
      event != SyncThrow or not(p.closed),
      peer(if (p.closed) { ...resolved, tools: 0 } else ensureRegistered(resolved, event == SyncThrow), event)
    }
  }
  // server.mjs:1985-2005,2107-2109,2573-2577. Tool-only resolution errors
  // do not fail a concurrent attempt still awaiting its preflight.
  // daemon.mjs:603-608,1368-1385. Missing binaries and early exit throw
  // plain errors. The no-start refusal is modeled separately by stopped.
  // server.mjs:1984-1993. Only tools that joined a failed idle lookup
  // retry with startup enabled. They share a new foreground lookup.
  pure def afterLookup(x: Peer, failed: Peer): Peer = {
    if (x.dial == Rechecking and x.tools > 0 and not(x.closed))
      { ...failed, tools: x.tools, dial: Connecting, background: false }
    else failed
  }
  action dialError(event: Op): bool = {
    val done = { ...p, dial: Quiet, background: false, tools: 0 }
    val active = p.background and p.phase == Registering
    val y = if (active) failure(done, event == DialRefused, true) else done
    val expected = if (event == DialError) Failed else Backoff
    all { p.dial != Quiet, p.dial != Spawning or event == DialError,
      peer(afterLookup(p, { ...y, badDial: p.badDial or (active and y.phase != expected) }), event) }
  }
  // server.mjs:2093-2106; daemon.mjs:1529-1531,1566-1622. The local daemon
  // can stop after preflight and before the resolver's second health check.
  action stopped = {
    val done = { ...p, dial: Quiet, background: false, tools: 0 }
    val failed = if (p.closed) done else failure(done, true, true)
    all { p.dial == Rechecking,
      peer(if (ALLOW_IDLE_SPAWN) { ...p, dial: Spawning, idleSpawn: true }
           else afterLookup(p, failed), Stopped) }
  }
  // server.mjs:2088-2103; daemon.mjs:1200-1202,1228-1240. All four failed
  // health results become ECONNREFUSED, including HTTP 401 and 403.
  action probeReply(event: Op, prior: bool): bool = {
    val captured = if (prior) p.older else p.probe
    val sameAttempt = p.phase == Registering and captured == p.gen
    val ownsProbe = sameAttempt and p.task != captured and not(p.conn)
    val done = { ...p, probe: if (prior) p.probe else p.older, older: 0 }
    val y = if (event == Healthy) {
      if (ownsProbe) connect(done, true, Rechecking) else done
    } else if (ownsProbe) failure(done, true, false) else done
    val invalid = event != Healthy and done.dial == Quiet and y.dial == Rechecking
    all { captured > 0,
      peer({ ...y, badHealth: p.badHealth or invalid,
        stale: p.stale or (not(sameAttempt and p.task == 0 and not(p.conn)) and y != done) }, event) }
  }
  // server.mjs:2319-2354. An accepted post-close response needs exactly one
  // compensating disconnect, even though shutdown saw no Online peer.
  action registerReply(event: Op): bool = {
    val done = { ...p, task: 0, requests: p.requests - 1, tools: 0 }
    val online = move(done, Online)
    val y = if (p.phase == Closed) {
      { ...done, disconnects: p.disconnects + (if (event == Accepted) 1 else 0) }
    } else if (event == Accepted) { ...online, interval: p.gen, handle: p.gen }
    else failure(done, event == Reset or event == Unavailable, event == Reset or event == Unauthorized)
    all { p.requests > 0, peer(y, event) }
  }
  // server.mjs:2237-2265. At most one interval request remains in flight.
  action heartbeat = all {
    p.phase == Online, p.beat == 0, peer({ ...p, beat: p.gen }, Pulse)
  }
  // server.mjs:284-285,2272-2275,2552-2569. The retry reuses the connection.
  pure def forgotten(x: Peer): Peer = ensureRegistered(move(x, Idle), false)
  // server.mjs:2265-2276. A late 401 must not clear the reused connection.
  action beatReply(event: Op): bool = {
    val done = { ...p, beat: 0 }
    val current = p.phase == Online and p.beat == p.gen
    val y = if (not(current)) done
      else if (event == Beat401 or event == BeatReset) failure(done, event == BeatReset, true)
      else if (event == Beat403) forgotten(done) else done
    val correct = if (p.phase != Online or p.gen != p.beat) y == done
      else if (event == Beat401) (not(y.conn) and y.phase == Failed)
      else if (event == BeatReset) (not(y.conn) and y.phase == Backoff)
      else if (event == Beat403) (y.phase == Registering and y.gen > p.gen)
      else y == done
    all { p.beat > 0, event != Beat403 or not(current) or p.attempts < MAX_ATTEMPTS,
      peer({ ...y, badBeat: p.badBeat or not(correct) }, event) }
  }
  // server.mjs:1766-1778,2552-2569. A 403 on a peer operation can overtake a pulse.
  action peerForgotten = all {
    p.phase == Online, p.attempts < MAX_ATTEMPTS,
    peer(forgotten({ ...p, tools: 1 }), Peer403)
  }
  // server.mjs:2541-2553. Unlike a forgotten peer, an invalid connection
  // cannot serve a retry. An older heartbeat may still have a pending reply.
  action peerLost(event: Op): bool = all {
    p.phase == Online, peer(failure(p, event == PeerReset, true), event)
  }
  // server.mjs:277-278,2360-2390. The await drains separately at registerReply.
  action shutdown = {
    val stoppedPeer = move(p, Closed)
    all { not(p.closed), peer({ ...stoppedPeer, closed: true,
      disconnects: p.disconnects + (if (p.phase == Online) 1 else 0) }, Shutdown) }
  }

  // daemon.mjs:67-135,1399-1417. An exception rejects the resolver; it does
  // not emit a FAIL event. Rejected is an observation of the caller's promise.
  action daemon(y: Daemon, event: Op): bool = all {
    d' = y, op' = event, p' = p, scenario' = scenario
  }
  // daemon.mjs:200-240,316-395,1438-1461,1483-1503,1529. Local cases
  // start with a shared-mode test directory. BadDir is a symbolic link.
  action resolve = {
    val local = { ...d, privateDir: true }
    val y = if (scenario == Remote) { ...d, stage: RemoteReady, hasToken: true }
      else if (scenario == BadDir) { ...d, stage: Rejected }
      else if (scenario == BadBind) { ...local, stage: Rejected }
      else { ...local, stage: Resolving, bound: true }
    all { d.stage == Initial, daemon(y, Resolve) }
  }
  // daemon.mjs:522-575,1248-1293,1529-1614. START_BOOTSTRAP, execFileSync,
  // exclusive creation, chmod and rename have no intervening await. boots
  // counts the synchronous Bootstrapping entries, including rejected ones.
  action health = {
    val launch = Set(StartLocal, OtherWinner, StartFailed).contains(scenario)
    val bootstrap = scenario != Warm
    val invalid = scenario == WrongScope or scenario == FileLink
    val publish = bootstrap and not(invalid) and scenario != RenameError
    val abort = invalid or scenario == RenameError
    val y = { ...d, boots: if (bootstrap) 1 else 0, saved: publish, privateFile: publish,
      temp: false, launches: if (launch) 1 else 0,
      stage: if (abort) Rejected else if (launch) Starting else LocalReady,
      hasToken: not(abort) and not(launch) }
    all { d.stage == Resolving, daemon(y, if (launch) Launch else Existing) }
  }
  // daemon.mjs:1328-1346,1353-1386,1621-1662. A failed recheck after
  // child exit rejects. Only a live child owns the PID.
  action listening = all {
    d.stage == Starting,
    daemon(if (scenario == StartFailed) { ...d, stage: Rejected }
      else { ...d, stage: LocalReady, ownsPid: scenario == StartLocal, hasToken: true }, Listening)
  }
  // server.mjs:1982-2005,2094-2109,2265-2276,2319-2354. Only in-flight
  // I/O enables its response. Different outcomes can reach the same phase.
  action dialReply = all { p.dial != Quiet, any {
    connected(Ready), connected(SyncThrow), dialError(DialError), dialError(DialRefused), stopped
  } }
  // server.mjs:2094-2109,2265-2276,2319-2354. Either probe can finish first.
  action replies = any { dialReply, regReply, preflightReply, pulseReply }
  // server.mjs:2586-2599; daemon.mjs:1451-1460,1554-1563. A terminal snapshot.
  action inspect = peer(p, Inspect)
  // server.mjs:2084-2110,2237-2279,2360-2451,2477-2578; daemon.mjs:1399-1663.
  action ordinary = any {
    all { scenario == Session, any { start, call, replies, heartbeat, peerForgotten, peerLost(Peer401), peerLost(PeerReset), shutdown,
      all { p.closed, p.dial == Quiet, p.requests == 0, p.beat == 0, p.probe == 0, inspect } } },
    all { scenario != Session, any { resolve, health, listening,
      all { Set(RemoteReady, LocalReady, Rejected).contains(d.stage), inspect } } }
  }

  // The sampling variant gives these existing callbacks a second chance in
  // random walks. It adds no transition. TLC still checks the full relation.
  // server.mjs:2084-2110,2237-2278,2307-2354,2500-2508,2552-2569.
  action prefer = all { scenario == Session, any {
    start,
    all { p.dial != Quiet, connected(Ready) },
    all { p.requests > 0, any { registerReply(Accepted), registerReply(Reset) } },
    all { p.probe > 0, p.dial == Quiet, p.requests == 0, call },
    heartbeat,
    all { p.beat > 0, peerForgotten }
  } }
  // server.mjs:2045-2060; daemon.mjs:1399-1663. Default exhaustive relation.
  action step = ordinary

  val RegistrationPromisePhaseConsistency = and {
    p.phase == Registering implies (p.task == p.gen or p.probe == p.gen or (p.background and p.dial != Quiet)),
    p.requests > 0 implies (p.task == p.gen and p.task > 0),
    p.task > 0 implies (p.requests == 1 and (p.phase == Registering or p.phase == Closed)),
  }
  val StaleProbeCannotDropCurrentRegistration = not(p.stale)
  val SingleReconnectTimerInBackoffOnly = p.timers == (if (p.phase == Backoff) 1 else 0)
  val ConcurrentToolCallsShareOneRegistration = and {
    p.requests <= 1, p.tools > 0 implies (p.dial != Quiet or p.task > 0),
  }
  val ShutdownQuiescesPeer = p.closed implies and {
    p.phase == Closed, p.timers == 0, p.interval == 0, not(p.late),
  }
  val RegisteredRequiresLiveGeneration = and {
    p.gen == p.attempts,
    p.phase == Online implies (p.conn and p.handle == p.gen and p.gen > 0 and p.failures == 0),
    p.interval == (if (p.phase == Online) p.gen else 0),
  }
  val HeartbeatOwnership = not(p.badBeat)
  val LocalPreflight = (Set(Retry, Initialize).contains(op) and not(p.conn) and p.last) implies p.probe == p.gen
  val RetryDeadline = if (p.phase == Backoff)
    p.failures >= 1 and p.delay == (if (p.failures == 1) 10 else if (p.failures == 2) 20 else 25)
    else p.delay == 0
  val RegistrationOutcome = and {
    not(p.badDial),
    op == Peer401 implies (not(p.conn) and p.phase == Failed),
    op == PeerReset implies (not(p.conn) and p.phase == Backoff),
    op == Accepted and not(p.closed) implies p.phase == Online,
    (op == Unavailable or op == Reset) and not(p.closed) implies p.phase == Backoff,
    (op == Unauthorized or op == Forbidden or op == SyncThrow) and not(p.closed) implies p.phase == Failed,
    op == Unauthorized and not(p.closed) implies not(p.conn),
    op == Reset and not(p.closed) implies not(p.conn),
    op == Unavailable and not(p.closed) implies p.conn,
  }
  val CloseCompensation = and {
    p.disconnects <= 1, not(p.closed) implies p.disconnects == 0,
    op == Accepted and p.closed implies p.disconnects == 1,
  }
  val NoIdleDaemonRestart = not(p.idleSpawn) and not(p.badHealth)
  val StartupBoundary = d.stage != Initial implies and {
    scenario == Remote implies (d.stage == RemoteReady and d.hasToken and not(d.privateDir)),
    scenario == BadDir or scenario == BadBind implies (d.stage == Rejected and not(d.bound)),
    scenario != Remote and scenario != BadDir implies d.privateDir,
    d.bound == not(Set(Remote, BadDir, BadBind).contains(scenario)),
  }
  val AtomicCredentials = and {
    not(d.temp), d.saved == d.privateFile,
    Set(WrongScope, FileLink, RenameError).contains(scenario) implies
      (not(d.saved) and (d.boots == 0 or d.stage == Rejected)),
    d.stage == LocalReady or d.stage == Starting implies
      (if (scenario == Warm) d.boots == 0 and not(d.saved) else d.boots == 1 and d.saved),
  }
  val DaemonOwnership = and {
    d.launches == (if (Set(StartLocal, OtherWinner, StartFailed).contains(scenario) and d.boots > 0) 1 else 0),
    scenario == StartFailed implies d.stage != LocalReady,
    d.ownsPid == (scenario == StartLocal and d.stage == LocalReady),
    d.stage == LocalReady implies d.hasToken,
  }

  // server.mjs:2094-2109,2265-2276,2319-2354. Fairness belongs to each
  // response class. A shutdown or tool call cannot satisfy a reply obligation.
  action regReply = all { p.requests > 0,
    nondet r = Set(Accepted, Unavailable, Unauthorized, Forbidden, Reset).oneOf()
    registerReply(r) }
  // server.mjs:2094-2103. At most two preflights and bounded new attempts.
  action preflightReply = all { p.probe > 0,
    nondet code = Set(Healthy, Probe401, Probe403, Probe503, Timeout).oneOf()
    nondet previous = Set(false, true).oneOf()
    probeReply(code, previous) }
  // server.mjs:2265-2276. A pending heartbeat reply also drains after closure.
  action pulseReply = all { p.beat > 0,
    nondet b = Set(BeatOK, Beat401, Beat403, Beat503, BeatReset).oneOf()
    beatReply(b) }
  // daemon.mjs:1399-1663. One pending startup per daemon fixture.
  action daemonReply = all { scenario != Session, any { resolve, health, listening } }
  temporal Fair = and {
    dialReply.weakFair((p, d, op, scenario)), regReply.weakFair((p, d, op, scenario)),
    preflightReply.weakFair((p, d, op, scenario)), pulseReply.weakFair((p, d, op, scenario)),
    daemonReply.weakFair((p, d, op, scenario))
  }
  temporal AttemptsSettle = Fair implies always((p.phase == Registering) implies eventually(p.phase != Registering))
  temporal DrainOnClose = Fair implies always(p.closed implies eventually(
    p.task == 0 and p.dial == Quiet and p.probe == 0 and p.older == 0 and p.beat == 0))
  temporal StartupSettles = Fair implies always((d.stage == Resolving) implies eventually(d.stage == Rejected or d.stage == LocalReady))

  // Negated reachability targets for quint run --mbt, not safety claims.
  val witnessPair = p.older == 0
  val witnessExit = not(scenario == StartFailed and d.stage == Rejected)
  val witnessLate = not(p.closed and op == Ready)
  val witnessStopped = op != Stopped
  val witnessOverlap = not(p.probe > 0 and p.task == p.probe)
  val witnessStale = not(p.probe > 0 and p.phase == Online and p.gen > p.probe)
  val witnessLateBeat = not(p.beat > 0 and p.phase == Online and p.gen > p.beat)
  val witnessCap = p.delay != CAP_MS
  val witnessShared = not(p.tools == MAX_TOOLS and p.task > 0)
  val witnessShutdown = not(p.closed and op == Accepted)
  val witnessRace = not(scenario == OtherWinner and d.stage == LocalReady)
  val witnessTimeout = op != Timeout
}
