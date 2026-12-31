// Postbox 980fc5ee4f78c3f58f544a1c7ded95eb51b13fe8. JS paths are under pi/src/.
// AS = Pi 1.12.0 dist/core/agent-session.js. Names in comments identify synchronous segments.
module piWakeLedger {
  pure val WAKE_IDS = Set(1, 2)
  pure val MAX_PENDING = 128
  pure val PAGE_SIZE = 100
  pure val JOURNAL = 201
  pure val SMALL_HEAD = 5
  pure val MAX_ATTEMPT = 2
  pure val BASE_DELAY = 250
  pure val RELEASE = 20
  pure val SLACK = 2

  type Fixture = Topic | Busy | Collision | Compact | Pickup | EscGap | Spill | Pages | Transport | Access | Identity | Ahead | SendRetry
  type Op = Begin | Receive | Same | Other | Second | Reset | Quiet | Refused | AsyncRefused | Rejected | Preempt | CheckIdle
          | Start | Request | Complete | FailedSend | Abort | Settle | Reload | Reoffer
          | CommitA | CommitB | ReplyA | ReplyB | Malformed | Lost | Retry | Rename | Invalidate | Late | CommitOld | ReplyOld
          | Open | Frame | More | Final | Short | Timeout | Single | Rebase | Close | AfterClose
          | Connect | Connected | Error | Early | Due | Self | Match | Digest | Disconnect
          | FirstReceipt | Escape | Followup | FinishEsc | Deadline | SecondReceipt | BeforeSettle
          | Decide | Direct | Forum | Wrong | Verified | Obsolete | Inspect
          | PriorStart | PriorSettle | OwnStart | OwnComplete | SendAgain
  type Run = Idle | Starting | Preparing | Running | Settling
  type Stage = Rest | Compaction | Preparation | Deferred | BeforeRequest | Reading | Finished | Stopped
  type Overlay = Absent | Queued | Interrupted | Retained
  type Fault = Clean | Throw | Reject | PromiseFault | OtherTrigger
  // IDs identify different durable wakes even when a reset reuses sequence 1.
  // completed is a ghost log of IDs in delivered records, independent of the dedup cache.
  type Wake = {
    n: int, epoch: int, last: int, pending: Set[int], archive: Set[int], marked: Set[int], completed: List[int],
    ready: bool, overlay: Overlay, held: List[int], history: List[int], turn: Set[int],
    runState: Run, stage: Stage, unread: bool, timer: bool, more: bool, triggers: List[int],
    fault: Fault, same: bool, resumed: bool, reboot: bool, duplicate: bool, resetAfterStop: bool, rescued: bool, visible: int
  }
  type Owner = Free | A | B
  type OldCall = NoCall | OnWire | Answered | Ignored
  type Claim = Calling | Committed | Delay | Won | Denied | Stale | Retired
  type Race = { owner: Owner, a: Claim, b: Claim, calls: int, renamed: bool, old: OldCall, veto: bool,
                recover: bool, errors: int, invalid: bool, accepted: bool, recorded: int }
  type GapPhase = FirstRPC | Held | Between | Arrived | Aside | Scheduled | Blocked | SecondRPC | Sent
  type Gap = { phase: GapPhase, overlay: Overlay, visible: bool, early: bool, calls: int }
  type Phase = Waiting | Replaying | Live | Closed
  // A contiguous interval [lo, hi] represents actual ordered output. 0,0 means empty.
  // debt is a ghost: the last dropped SSE position until a complete snapshot covers it.
  type Replay = { phase: Phase, delivered: int, after: int, through: int, count: int, spilled: bool, head: int,
                  lo: int, hi: int, debt: int, rebased: bool, checks: int, first: int, firstTimeout: bool, exact: bool }
  type Link = Disconnected | Connecting | Streaming | Backoff
  type Effect = None | Dial | Schedule | Ignore | Suppress | Deliver | Shut
  type Connection = { kind: Link, cursor: int, attempt: int, delay: int, effect: Effect, observed: int }
  type Case = Exact | Local | Later | Online | Missing | Unknown | Foreign | NoRelease | NoClock | ShortName
  type Peer = { example: Case, replay: bool, seen: int, verified: bool, wrong: bool,
                late: bool, since: int, rewind: int, direct: bool, forum: bool }
  type DeferredQueue = PendingStart | PriorRunning | AwaitOwn | OwnRunning | Consumed | Duplicated
  type RetryState = { failures: int, waitMs: int, warnings: int }
  type State = { fixture: Fixture, queue: DeferredQueue, retryState: RetryState, g: Gap, w: Wake, c: Race, r: Replay, k: Connection, p: Peer }
  var s: State
  var op: Op

  // index.mjs:263-274,601-620,1128-1143,1261-1267,1426-1469. Busy and Collision seed an empty request.
  pure def initialWake(busy: bool, compact: bool): Wake = {
    n: 0, epoch: 0, last: 0, pending: Set(), archive: Set(), marked: Set(), completed: [],
    ready: false, overlay: Absent, held: [], history: [], turn: Set(), runState: if (busy) Running else Idle,
    stage: if (busy) Reading else if (compact) Compaction else Rest, unread: false, timer: false,
    more: false, triggers: [], fault: Clean, same: false, resumed: false, reboot: false, duplicate: false, resetAfterStop: false, rescued: false, visible: 0
  }
  // replay.mjs:22-24,37-56. Spill seeds the prefix 1..127 via real FRAME calls.
  pure def initialReplay(full: bool): Replay = {
    phase: if (full) Replaying else Waiting, delivered: 0, after: 0, through: if (full) 0 else -1,
    count: if (full) MAX_PENDING - 1 else 0, head: if (full) MAX_PENDING - 1 else 0,
    spilled: false, debt: 0, lo: 0, hi: 0, rebased: false, checks: 0, first: 0, firstTimeout: false, exact: true
  }
  // index.mjs:1269-1275,1300-1329,1571-1590,1758-1779; connection.mjs:25-30.
  // Pickup seeds two separate branches, each with an outstanding RPC for one delivery ID.
  action init = {
    nondet f = Set(Topic, Busy, Collision, Compact, Pickup, EscGap, Spill, Pages, Transport, Access, Identity, Ahead, SendRetry).oneOf()
    all {
      op' = Begin,
      s' = { fixture: f, queue: PendingStart, retryState: { failures: 0, waitMs: 0, warnings: 0 }, w: initialWake(f == Busy or f == Collision, f == Compact),
        c: { owner: Free, a: Calling, b: Calling, calls: 1, renamed: false, old: NoCall, veto: false, recover: false,
             errors: 0, invalid: false, accepted: false, recorded: 0 },
        g: { phase: FirstRPC, overlay: Absent, visible: false, early: false, calls: 1 },
        r: initialReplay(f == Spill),
        k: { kind: Disconnected, cursor: 0, attempt: 0, delay: 0, effect: None, observed: 0 },
        p: { example: Exact, replay: false, seen: 0, verified: false, wrong: false,
             late: false, since: 0, rewind: 0, direct: false, forum: false } }
    }
  }
  // All actions commit through this boundary. op distinguishes callbacks with identical effects.
  // client.mjs:1378-1387. Each fixture writes its state before any nested callback.
  action record(updated: State, e: Op): bool = all { s' = updated, op' = e }
  val w = s.w
  val c = s.c
  val r = s.r
  val k = s.k
  val p = s.p
  val g = s.g
  val ledger = Set(Topic, Busy, Collision, Compact).contains(s.fixture)
  val forumFirst = s.fixture == Topic or s.fixture == Busy
  val live = w.pending.union(w.archive)
  pure def members(xs: List[int]): Set[int] = xs.indices().map(i => xs.nth(i))
  // index.mjs:811-821,1165-1226. Observe the durable and volatile changes together.
  action wake(x: Wake, e: Op): bool = record({ ...s, w: x }, e)

  // index.mjs:515-518,1156-1226,1230-1259. AS:2040-2077. Only the last held message starts a run.
  // A refusal targets the first (forum) item. Other successful sends can reach Pi first.
  pure def dispatch(x: Wake, start: bool, refuse: bool): Wake = {
    val items = x.held
    val sent = if (refuse) items.tail() else items
    val retry = if (refuse) [items.head()] else []
    val phase = if (refuse) Absent else if (x.ready and x.overlay == Absent and members(sent).contains(1)) Queued else x.overlay
    val trigger = start and sent.length() > 0
    val defer = trigger and x.runState == Settling
    val running = if (defer) Starting else if (trigger) Preparing else if (x.runState == Settling) Idle else x.runState
    { ...x, held: retry, overlay: phase, history: x.history.concat(sent), runState: running,
      stage: if (defer) Deferred else if (trigger) Preparation else x.stage,
      triggers: if (trigger) x.triggers.append(sent.nth(sent.length() - 1)) else x.triggers,
      timer: trigger or (retry.length() > 0 and running == Idle),
      unread: x.unread or (not(start) and sent.length() > 0), fault: if (refuse) Throw else x.fault }
  }
  // index.mjs:1145,1254-1259. AS:1173-1180,1564-1577. Preparation already makes Pi busy.
  pure def enqueue(x: Wake, id: int, refuse: bool): Wake = {
    val y = { ...x, held: x.held.append(id) }
    if (x.stage == Rest) dispatch(y, true, refuse)
    else { ...y, timer: x.runState == Idle or x.runState == Starting or x.runState == Preparing }
  }
  // index.mjs:328-344,1394-1424. The first post in a forum waits for the quiet timer.
  action receive = {
    val x = { ...w, n: 1, last: 1, pending: Set(1) }
    all { w.n == 0, wake(if (forumFirst) x else enqueue(x, 1, false), Receive) }
  }
  // index.mjs:387-399,508-513,1293-1322,1351; forum.mjs:54-79. One unaddressed batch.
  action quiet(refuse: bool): bool = all {
    forumFirst, w.n == 1, not(w.ready), w.pending.contains(1), not(refuse) or w.stage == Rest,
    wake(enqueue({ ...w, ready: true, overlay: Queued }, 1, refuse), if (refuse) Refused else Quiet),
  }
  // index.mjs:1192; AS:1564-1577,2955-2964. Preparation rejects after the void extension call returns.
  // The idle timer sees a return to idle without agent_start and retries in the same callback (index.mjs:1230-1251).
  action reject = {
    val refusedStart = { ...w, fault: Reject, stage: Rest, runState: Idle, history: [], held: [1], overlay: Absent }
    all { (forumFirst and w.stage == Preparation) or (s.fixture == Collision and w.stage == Deferred),
      w.n == 1, w.fault == Clean,
      wake(dispatch(refusedStart, true, false), Rejected) }
  }
  // index.mjs:1828-1834,1261-1267; AS:1621-1632. A different trigger starts after our own preparation failed.
  action preempt = all {
    (forumFirst and w.stage == Preparation) or (s.fixture == Collision and w.stage == Deferred),
    w.n == 1, w.fault == Clean,
    wake({ ...w, fault: OtherTrigger, stage: BeforeRequest, runState: Running, timer: false,
           history: [], overlay: Absent, held: [1] }, Preempt),
  }
  // index.mjs:1165-1208. A promise adapter can reject immediately. The microtask runs before the idle timer.
  action asyncRefusal = all {
    forumFirst, w.n == 1, not(w.ready), w.pending.contains(1), w.stage == Rest,
    wake({ ...w, fault: PromiseFault, ready: true, held: [1], timer: true, triggers: [1] }, AsyncRefused),
  }
  // index.mjs:420-442,574-584,1709-1715. The hub rebases the active cursor to zero.
  action reset = all {
    w.n == 1, w.epoch == 0, not(forumFirst) or w.ready,
    val retry = w.ready and w.overlay == Absent and members(w.held).contains(1)
    val x = { ...w, epoch: w.epoch + 1, last: 0, archive: w.pending, pending: Set(), marked: Set(),
              overlay: if (retry) Queued else w.overlay, resetAfterStop: w.stage == Rest and w.overlay == Interrupted }
    wake(if (retry and w.stage == Rest) dispatch(x, true, false) else x, Reset),
  }
  // index.mjs:365-377,519-537,1360-1363,1411-1423; forum.mjs:61-78. The second post can name a different topic.
  action another(same: bool): bool = {
    val interrupted = w.overlay == Interrupted
    val retain = same and interrupted and (w.pending.contains(1) or w.archive.contains(1))
    val seq = if (w.epoch == 1) 1 else 2
    val x = { ...w, n: 2, last: seq, pending: w.pending.union(Set(2)), same: same,
      resumed: same and interrupted, overlay: if (retain) Retained else w.overlay }
    all {
      w.n == 1, not(forumFirst) or w.ready,
      if (s.fixture == Topic) (w.stage == Rest and (interrupted or w.fault != Clean)) else not(same),
      val y = if (x.held.length() > 0 and x.stage == Rest) dispatch(x, true, false) else x
      wake(if (s.fixture == Topic) y else enqueue(x, 2, false),
        if (s.fixture != Topic) Second else if (same) Same else Other),
    }
  }
  // index.mjs:1402-1414. A delayed auto-peer copy must not schedule an already consumed wake.
  action duplicate = all {
    w.n == 1, w.epoch == 0, not(w.duplicate), w.marked.contains(1),
    wake({ ...w, duplicate: true }, Reoffer),
  }
  // index.mjs:1234-1250. This timer fires after compaction, or after a repaired send failure.
  action idleCheck = all {
    w.timer, w.held.length() > 0, Set(Rest, Compaction).contains(w.stage),
    wake(dispatch({ ...w, stage: Rest }, true, false), CheckIdle),
  }
  // index.mjs:1261-1267. AS:797-806,1005-1008. Deferred actions run after settlement.
  action start = all {
    Set(Preparation, Deferred).contains(w.stage),
    wake({ ...w, stage: BeforeRequest, runState: Running, timer: false }, Start),
  }
  // index.mjs:1354-1358; AS:1707-1726. A later handler can cancel the first continuation.
  action beforeSettle = all {
    w.stage == BeforeRequest, w.unread, not(w.rescued),
    wake({ ...w, rescued: w.unread }, BeforeSettle),
  }
  // index.mjs:1425-1469. Matching history includes archived IDs, not just current sequence numbers.
  action request = all {
    w.stage == BeforeRequest,
    wake({ ...w, stage: Reading, unread: false, more: false, rescued: false,
           visible: members(w.history).size(),
           turn: members(w.history).intersect(w.pending.union(w.archive)) }, Request),
  }
  // index.mjs:345-359,542-557,586-596,1471-1502. AS:593-617,899-903.
  action turn(abort: bool, refuse: bool): bool = {
    val ids = if (abort) Set() else w.turn
    val current = ids.intersect(w.pending)
    val seqs = current.map(i => if (w.epoch == 1) 1 else i)
    val deliver = not(abort) and w.held.length() > 0
    // AS:617-620,717-735. A sole failed send adds no runnable custom message.
    val runnable = deliver and (not(refuse) or w.held.length() > 1)
    val overlay = if (ids.contains(1)) Absent
      else if (w.turn.contains(1) and w.overlay == Queued) Interrupted
      else if (w.ready and w.overlay == Absent and members(w.held).contains(1)) Queued else w.overlay
    val x = { ...w, pending: w.pending.exclude(ids), archive: w.archive.exclude(ids),
      marked: w.marked.union(seqs), completed: w.completed.concat((if (w.epoch == 0) [1,2] else [2,1]).select(i => ids.contains(i))),
      overlay: overlay, ready: w.ready and not(ids.contains(1)), turn: Set(), more: runnable,
      stage: if (abort) Stopped else if (runnable) BeforeRequest else Finished }
    all {
      w.stage == Reading, w.n > 0 or (s.fixture == Collision and not(abort)), not(forumFirst) or w.ready or not(live.contains(1)),
      not(refuse) or (deliver and w.held.head() == 1 and w.fault == Clean and forumFirst),
      wake(if (deliver) dispatch(x, false, refuse) else x,
           if (abort) Abort else if (refuse) FailedSend else Complete),
    }
  }
  // index.mjs:558-573,1365-1386. Esc keeps the text but cannot start a run.
  action settle = {
    val startRun = w.stage == Finished
    val queued = w.overlay == Queued or (w.ready and members(w.held).contains(1))
    val aside = queued and not(startRun and members(w.held).contains(1))
    val x = { ...w, runState: Settling, stage: Rest, overlay: if (aside) Interrupted else w.overlay }
    val y = dispatch(x, startRun, false)
    all { Set(Finished, Stopped).contains(w.stage), wake({ ...y, unread: false, more: false }, Settle) }
  }
  // index.mjs:1571-1590,1733-1777,1318-1345. Replay the branch, not the volatile overlay.
  // index.mjs:365-377,1360-1363; forum.mjs:41-44. Only the ID of the superseding post survives reload.
  action reload = {
    val keep = w.resumed
    val x = { ...w, reboot: true, held: [], overlay: if (keep) Retained else Queued, last: w.last }
    all {
      s.fixture == Topic, w.n == 2, w.stage == Rest, w.fault == Clean,
      wake(if (keep) x else enqueue(x, 1, false), Reload),
    }
  }
  // index.mjs:1269-1291. Keep the owner and both request phases across each await.
  action race(x: Race, e: Op): bool = record({ ...s, c: x }, e)
  // crates/postbox-store/src/notifications.rs:173-258. The first normal transaction wins.
  // Recovery can read a saved result. It cannot claim a new notification for an old address.
  action commitA = all {
    c.a == Calling,
    race({ ...c, a: Committed, veto: c.recover and c.owner == Free,
           owner: if (c.owner == Free and not(c.recover)) A else c.owner }, CommitA),
  }
  // crates/postbox-store/src/notifications.rs:225-254. B uses a distinct batch ID.
  action commitB = all {
    c.b == Calling,
    race({ ...c, b: Committed, owner: if (c.owner == Free) B else c.owner }, CommitB),
  }
  // index.mjs:401-418,1274-1281,1318-1322; forum.mjs:17-22. An empty receipt retires the loser.
  action replyA = {
    val won = c.owner == A
    all { c.a == Committed,
      race({ ...c, a: if (won) Won else Denied, accepted: won, recorded: c.recorded + 1 }, ReplyA) }
  }
  // index.mjs:401-418,1274-1281,1318-1322. Independent response order for B.
  action replyB = all {
    c.b == Committed, race({ ...c, b: if (c.owner == B) Won else Denied }, ReplyB),
  }
  // index.mjs:493-506,1276-1290; forum.mjs:17-22,48-50. A foreign ID is not an empty receipt.
  action failed(malformed: bool): bool = {
    val acceptsForeign = false
    val retryable = not(malformed and acceptsForeign)
    all { c.a == Committed, c.calls < MAX_ATTEMPT,
      race({ ...c, a: if (retryable) Delay else Denied, errors: c.errors + 1, invalid: malformed },
           if (malformed) Malformed else Lost) }
  }
  // index.mjs:481-491,1323-1329. Expiry of the backoff preserves the frozen batch.
  action retry = all {
    c.a == Delay, race({ ...c, a: Calling, calls: c.calls + 1, invalid: false }, Retry),
  }
  // index.mjs:1272-1275,1579-1580,1734-1737,1775-1777,1852-1885,1915. A reload discards volatile backoff.
  action rename = all {
    c.calls == 1, Set(Delay, Calling, Committed).contains(c.a),
    race({ ...c, a: Calling, calls: c.calls + 1, renamed: true, recover: true, invalid: false,
           old: if (c.a == Delay) NoCall else if (c.a == Calling) OnWire else Answered }, Rename),
  }
  // crates/postbox-store/src/notifications.rs:225-242. A negative recovery record fences a delayed original.
  action commitOld = all {
    c.old == OnWire,
    race({ ...c, old: Answered, owner: if (c.owner == Free and not(c.veto)) A else c.owner }, CommitOld),
  }
  // index.mjs:1275,1579-1586. The extension now holds a different ledger object, even at the same epoch.
  action replyOld = all {
    c.old == Answered, race({ ...c, old: Ignored }, ReplyOld),
  }
  // index.mjs:420-442,574-584,1709-1715. The old owner loses its unfinished batch.
  action invalidate = all {
    c.a == Committed, race({ ...c, a: Stale }, Invalidate),
  }
  // index.mjs:1274-1276. A late receipt cannot append to the new epoch.
  action late = all {
    c.a == Stale, race({ ...c, a: Retired, recorded: c.recorded }, Late),
  }

  // index.mjs:1365-1386,1471-1502. Preserve the interval between the two callbacks.
  action gap(x: Gap, e: Op): bool = record({ ...s, g: x }, e)
  // index.mjs:1269-1281,1318-1329. The busy session receives its first valid pickup receipt.
  action firstReceipt = all {
    g.phase == FirstRPC, gap({ ...g, phase: Held, overlay: Queued }, FirstReceipt),
  }
  // index.mjs:1471-1498. The pending batch was not in the aborted request.
  action escape = all { g.phase == Held, gap({ ...g, phase: Between }, Escape) }
  // index.mjs:519-537,1420-1424. Only an interrupted batch becomes retained.
  action followup = {
    val retained = g.overlay == Interrupted
    val nextPhase = if (g.phase == Between) Arrived else Scheduled
    all { Set(Between, Aside).contains(g.phase),
      gap({ ...g, phase: nextPhase, overlay: if (retained) Retained else g.overlay,
            visible: retained, early: g.phase == Between }, Followup) }
  }
  // index.mjs:558-573,1365-1386; forum.mjs:61-78. Before set_aside, a queued batch blocks its key.
  // index.mjs:520-524,555,1381-1386. Only posts observed since abort qualify for this second check.
  action finishEsc = {
    val fresh = g.phase == Arrived
    val resume = fresh
    all { Set(Between, Arrived).contains(g.phase),
      gap({ ...g, phase: if (fresh) Scheduled else Aside, overlay: if (resume) Retained else Interrupted,
            visible: resume }, FinishEsc) }
  }
  // index.mjs:1293-1329,1346-1351. A timer cannot start a pickup for a hidden window.
  action deadline = all {
    g.phase == Scheduled,
    gap({ ...g, phase: if (g.visible) SecondRPC else Blocked, visible: false,
          calls: if (g.visible) 2 else 1 }, Deadline),
  }
  // index.mjs:1275-1280,1318-1322,1351. The second acceptance reaches an idle dispatcher.
  action secondReceipt = all {
    g.phase == SecondRPC, gap({ ...g, phase: Sent }, SecondReceipt),
  }

  // replay.mjs:10-24,32-109. Only consecutive matching sequences occur in these fixtures.
  // Emit intervals instead of materializing up to 201 integers in each TLC state.
  pure def terminal(x: Replay, phase: Phase, lo: int, hi: int): Replay = {
    ...x, phase: phase, after: -1, through: -1, spilled: false, count: 0, lo: lo, hi: hi
  }
  // client.mjs:877-886,1238-1255. A repeating subscription emits each new sequence once.
  // The contiguous ready interval determines progress independently of the JS subscription.
  action replay(x: Replay, e: Op): bool = {
    val forward = x.hi > r.delivered
    val last = if (e == Rebase) 0 else if (forward) x.hi else r.delivered
    // A surviving suffix can begin at 130. Its cursor alone cannot prove delivery of 1..129.
    val first = if (e == Rebase) 0 else if (r.first == 0) x.lo else r.first
    record({ ...s, r: { ...x, delivered: last, first: first } }, e)
  }
  // replay.mjs:37-46; client.mjs:1258-1262. The small stream opens at sequence 5.
  action open = all {
    r.phase == Waiting, replay({ ...r, phase: Replaying, head: SMALL_HEAD, through: SMALL_HEAD }, Open),
  }
  // replay.mjs:47-57; client.mjs:1228-1236,1238-1255. An overflow transfers the entire prefix to replay.
  action frame = {
    val seq = r.head + 1
    val spill = r.count == MAX_PENDING
    all { r.phase == Replaying, seq <= (if (s.fixture == Spill) MAX_PENDING + 2 else SMALL_HEAD + 2),
      replay({ ...r, head: seq, count: if (spill) 0 else r.count + 1,
        through: if (spill) seq else r.through, spilled: spill or r.spilled,
        debt: if (r.count == MAX_PENDING) seq else r.debt, lo: 0, hi: 0 }, Frame) }
  }
  // replay.mjs:77-105; client.mjs:1306-1329,1341-1343. last_seq equals the last match on a full page.
  // crates/postbox-server/src/events.rs:2079-2098. Final snapshots can instead report the head.
  action page(single: bool): bool = {
    val span = if (s.fixture == Spill) PAGE_SIZE else if (single) 1 else 3
    val last = r.after + span
    val reached = last >= r.through or (r.count > 0 and last >= r.head - r.count + 1)
    val finish = reached and not(r.spilled)
    val hi = if (r.count > 0 and r.head > last) r.head else last
    val out = if (finish) terminal(r, Live, r.after + 1, hi)
              else { ...r, after: last, lo: r.after + 1, hi: last,
                count: if (r.spilled and last >= r.head) 0 else r.count }
    all {
      r.phase == Replaying, not(single) or s.fixture == Pages,
      last < (if (s.fixture == Spill) JOURNAL else SMALL_HEAD + 2),
      replay({ ...out, exact: out.lo == r.after + 1 and out.hi == (if (finish and r.head > last) r.head else last)
        and (finish or out.after == last) }, if (single) Single else More),
    }
  }
  // replay.mjs:68-76,87-107. A snapshot at zero predates all the arriving frames.
  action shortPage(timeout: bool): bool = {
    val behind = r.spilled and 0 < r.through
    val clamped = if (r.after > 0) r.after else 0
    val updated = if (behind) { ...r, after: clamped, spilled: true, lo: 0, hi: 0, exact: r.exact and clamped >= r.after }
      else if (r.count == 0) terminal(r, Live, 0, 0)
      else terminal(r, Live, r.head - r.count + 1, r.head)
    all {
      r.phase == Replaying, s.fixture == Spill, (r.after == 0 or r.spilled), r.checks < 2,
      replay({ ...updated, checks: r.checks + 1, firstTimeout: if (r.checks == 0) timeout else r.firstTimeout },
             if (timeout) Timeout else Short),
    }
  }
  // replay.mjs:87-107; client.mjs:1323-1327. The final page contains the rest of the journal.
  action finalPage = {
    val hi = if (s.fixture == Spill) JOURNAL else SMALL_HEAD + 2
    all {
      r.phase == Replaying, s.fixture != Spill or r.after == 2 * PAGE_SIZE,
      replay(terminal({ ...r, debt: 0 }, Live, r.after + 1, hi), Final),
    }
  }
  // replay.mjs:34-36; client.mjs:1360-1374. Reset aborts the outstanding replay.
  action rebase = all {
    s.fixture == Pages, r.phase == Replaying, not(r.rebased),
    replay({ ...initialReplay(false), rebased: true }, Rebase),
  }
  // replay.mjs:33,47-51; client.mjs:1179-1187. Closing discards buffered events.
  action close = all {
    r.phase != Closed, replay(terminal({ ...r, debt: 0 }, Closed, 0, 0), Close),
  }
  // replay.mjs:33. A frame in a closed reducer cannot re-open it.
  action afterClose = all { r.phase == Closed, replay(r, AfterClose) }

  // connection.mjs:147-155; client.mjs:1378-1396. Record effects with their transition.
  action link(x: Connection, e: Op): bool = record({ ...s, k: x }, e)
  // connection.mjs:157-168. Client transport is HTTP. Cursor zero is the initial string "0".
  action connect = all {
    k.kind == Disconnected, link({ ...k, kind: Connecting, attempt: 1, effect: Dial }, Connect),
  }
  // connection.mjs:170-178. No new baseline in the response.
  action connected = all {
    k.kind == Connecting, link({ ...k, kind: Streaming, attempt: 0, effect: None }, Connected),
  }
  // connection.mjs:37-49,179-195,222-238. The fixture clock starts each retry at zero.
  action error = {
    val n = if (k.kind == Streaming) 1 else k.attempt
    val delay = if (n == 1) BASE_DELAY else 2 * BASE_DELAY
    all { Set(Streaming, Connecting).contains(k.kind),
      link({ ...k, kind: Backoff, attempt: n, delay: delay, effect: Schedule }, Error) }
  }
  // connection.mjs:243-260. Sample both sides of the retry deadline.
  action retryTimer(early: bool): bool = all {
    k.kind == Backoff, k.attempt < MAX_ATTEMPT,
    link(if (early) { ...k, effect: Ignore }
         else { ...k, kind: Connecting, attempt: k.attempt + 1, delay: 0, effect: Dial }, if (early) Early else Due),
  }
  // connection.mjs:63-120,200-220. A canonical self actor overrides a matched delivery.
  action event(e: Op): bool = {
    val effect = if (e == Self) Suppress else if (e == Match) Deliver else None
    all { k.kind == Streaming, k.cursor < 2,
      link({ ...k, cursor: k.cursor + 1, effect: effect, observed: k.observed + 1 }, e) }
  }
  // connection.mjs:147-155. A closed connection preserves its resume cursor.
  action disconnect = all {
    k.kind != Disconnected,
    link({ ...k, kind: Disconnected, attempt: 0, delay: 0, effect: Shut }, Disconnect),
  }

  // index.mjs:648-668,678-710. Keep release decisions separate from live identity checks.
  action peer(x: Peer, e: Op): bool = record({ ...s, p: x }, e)
  // index.mjs:648-668. Local releases tolerate two seconds; the hub clock has no allowance.
  action decide(example: Case): bool = {
    val seen = if (example == Local) RELEASE + SLACK else if (example == Later) RELEASE + 1 else RELEASE
    val slack = if (example == Local) SLACK else 0
    val ok = example != NoRelease and example != Foreign and example != Missing and example != Unknown
      and example != Online and example != NoClock and example != ShortName and seen <= RELEASE + slack
    peer({ ...p, example: example, replay: ok }, Decide)
  }
  // index.mjs:1071-1087,1394-1424; client.mjs:956-965. Direct and forum events remain active.
  action receivePeer(isForum: bool): bool = all {
    not(p.verified), if (isForum) not(p.forum) else not(p.direct),
    peer({ ...p, seen: p.seen + 1, direct: p.direct or not(isForum), forum: p.forum or isForum },
         if (isForum) Forum else Direct),
  }
  // index.mjs:678-710,1071-1087. An identity event can win before whoami resolves.
  action verify(wrong: bool): bool = {
    val accept = not(wrong)
    all { not(p.verified), not(wrong) or not(p.wrong),
      peer({ ...p, wrong: p.wrong or wrong, verified: accept,
        since: if (accept) p.seen else p.since, rewind: if (accept) p.since else p.rewind },
        if (wrong) Wrong else Verified) }
  }
  // index.mjs:683-688,706-710. The original request resolves after the identity event.
  action obsolete = all { p.verified, not(p.late), peer({ ...p, late: true }, Obsolete) }

  // index.mjs:601-620. Read-only inspection lets TLC check terminal states without deadlock.
  action inspect = record(s, Inspect)
  // index.mjs:1230-1252,1707-1731; client.mjs:1258-1346. Timers, replies and callbacks can interleave.
  // AS:785-808,1773-1777,2059-2064; index.mjs:1828-1834,1261-1267.
  // The earlier action may start a complete run while Pi still holds our trigger.
  action priorStart = all {
    s.queue == PendingStart,
    record({ ...s, queue: PriorRunning }, PriorStart),
  }
  // index.mjs:1366-1380. The end of the earlier action arms the deferred watchdog again.
  action priorSettle = all {
    s.queue == PriorRunning, record({ ...s, queue: AwaitOwn }, PriorSettle),
  }
  // index.mjs:1828-1834,1261-1267. Pi now invokes the original Postbox callback.
  action ownStart = all {
    s.queue == AwaitOwn, record({ ...s, queue: OwnRunning }, OwnStart),
  }
  // index.mjs:1469-1503. Exactly one request accounts for the queued batch.
  action ownComplete = all {
    s.queue == OwnRunning, record({ ...s, queue: Consumed }, OwnComplete),
  }
  // index.mjs:1165-1180,1230-1252; connection.mjs:37-49. A repeated refusal has one diagnostic.
  action sendAgain = {
    val prev = s.retryState
    val nextWait = if (prev.failures == 0) BASE_DELAY else if (prev.waitMs >= 15000) 30000 else 2 * prev.waitMs
    all { prev.failures < 10,
      record({ ...s, retryState: { failures: prev.failures + 1, waitMs: nextWait,
        warnings: if (prev.failures == 0) 1 else prev.warnings } }, SendAgain) }
  }
  action step = any {
    all { s.fixture == Ahead, any { priorStart, priorSettle, ownStart, ownComplete } },
    all { s.fixture == SendRetry, sendAgain },
    all { ledger, not(w.reboot), any {
      receive, quiet(false), quiet(true), asyncRefusal, reject, preempt, reset, another(false), another(true), duplicate,
      idleCheck, start, request, beforeSettle, turn(false, false), turn(false, true), turn(true, false), settle, reload,
    } },
    all { ledger, w.reboot, any { start, request } },
    all { s.fixture == EscGap, any { firstReceipt, escape, followup, finishEsc, deadline, secondReceipt } },
    all { s.fixture == Pickup, any {
      commitA, commitB, replyA, replyB, failed(false), failed(true), retry, rename, commitOld, replyOld, invalidate, late,
    } },
    all { Set(Spill, Pages).contains(s.fixture), any {
      open, frame, page(false), page(true), shortPage(false), shortPage(true), finalPage, rebase, close, afterClose,
    } },
    all { s.fixture == Transport, any {
      connect, connected, error, retryTimer(true), retryTimer(false), event(Self), event(Match), event(Digest), disconnect,
    } },
    all { s.fixture == Access,
      nondet example = Set(Exact, Local, Later, Online, Missing, Unknown, Foreign, NoRelease, NoClock, ShortName).oneOf()
      decide(example) },
    all { s.fixture == Identity, any { receivePeer(true), receivePeer(false), verify(true), verify(false), obsolete } },
    inspect,
  }
  // Safety only. Eventual delivery also needs a successful send, a request and a completed turn.
  val NoLostOrDuplicateDelivery = {
    val done = members(w.completed)
    live.union(done) == WAKE_IDS.filter(i => i <= w.n) and live.intersect(done) == Set()
      and done.size() == w.completed.length() and w.pending.intersect(w.archive) == Set()
  }
  val EpochArchiveConsistency = not(w.resumed) or w.overlay == Retained
  val NoRevivedBatch = not(w.reboot) or (w.stage == Rest) == w.resumed
  val ResetIsolation = (op != Reset or (w.last == 0 and w.epoch == 1)) and (w.epoch == 0 or (not(w.pending.contains(1)) and w.last <= 1))
    and (not(w.archive.contains(1)) or w.epoch == 1)
  val CompletionCache = w.marked == members(w.completed).filter(i => i > w.epoch).map(i => i - w.epoch)
  val BusyDeliveryLivenessSafety = (op != Rejected or members(w.history).contains(1))
    and (op != Preempt or members(w.held).contains(1))
    and (w.overlay != Queued or members(w.held).contains(1) or members(w.history).contains(1))
    and (not(w.ready) or w.overlay != Absent or members(w.held).contains(1))
  val HeldOwnership = members(w.held).subseteq(live) and members(w.held).intersect(members(w.history)) == Set()
    and (w.runState != Idle or w.held.length() == 0 or w.timer)
  val ExactTurn = w.turn.subseteq(members(w.history).intersect(live)) and
    (op != Request or w.turn == members(w.history).intersect(live))
  val BoundaryContinuation = (not(w.more) or w.stage == BeforeRequest) and (not(w.unread) or w.more)
  val Interruption = op != Abort or not(w.ready and members(w.history).contains(1)) or w.overlay == Interrupted
  val QueueOnce = w.history.length() == members(w.history).size() + (if (w.reboot and not(w.resumed)) 1 else 0)
  val OneContextCopy = op != Request or w.visible == members(w.history).size()
  val RequestRescue = op != BeforeSettle or w.rescued
  val FreshTopicProgress = g.phase != Blocked and (g.phase != Scheduled or g.visible)
  val MatchAdvances = r.hi == 0 or r.delivered == r.hi
  val DeferredStart = s.queue != Duplicated and (w.stage == Deferred) == (w.runState == Starting) and (w.stage != Deferred or w.timer)
    and (w.stage == Preparation) == (w.runState == Preparing) and (w.stage != Preparation or w.timer)
  val SingleOwnerForumPickup = (c.a != Won or c.owner == A) and (c.b != Won or c.owner == B)
    and not(c.a == Won and c.b == Won) and (not(c.veto) or c.owner != A)
  val ReceiptValidation = not(c.invalid) or c.a == Delay
  val StaleReceipt = not(Set(Stale, Retired).contains(c.a)) or c.recorded == 0
  val RecoveryAddress = c.renamed == c.recover
  val PickupResult = (c.a == Won) == c.accepted and c.recorded == (if (Set(Won, Denied).contains(c.a)) 1 else 0)
  val ReplaySpillCompleteness = r.phase != Live or r.debt == 0
  val BufferBound = r.count <= MAX_PENDING and (r.debt == 0 or r.through >= r.debt)
  val ReplayOrder = r.exact and r.lo <= r.hi
  val SnapshotFence = not(Set(Short, Timeout).contains(op) and r.head > MAX_PENDING) or r.phase == Replaying
  val RebaseClearsQueue = op != Rebase or (r.phase == Waiting and r.count == 0 and r.after == 0)
  val ClosedIsFinal = not(Set(Close, AfterClose).contains(op)) or (r.phase == Closed and r.hi == 0 and r.count == 0)
  val PeerReplayFailClosed = op != Decide or p.replay == Set(Exact, Local).contains(p.example)
  val VerifiedOnly = op != Wrong or not(p.verified)
  val InboxContinuity = p.rewind == 0 and (not(p.verified) or p.since == p.seen)
    and p.seen == (if (p.direct) 1 else 0) + (if (p.forum) 1 else 0)
  val SuppressSelf = op != Self or k.effect == Suppress
  val WakeFilter = (op != Match or k.effect == Deliver) and (op != Digest or k.effect == None)
  val ResumeCursor = k.cursor == k.observed
  val RetryDeadline = (s.retryState.failures == 0 or (s.retryState.warnings == 1 and
    s.retryState.waitMs == [250,500,1000,2000,4000,8000,16000,30000,30000,30000].nth(s.retryState.failures - 1)))
    and (op != Early or k.kind == Backoff) and (op != Due or k.attempt == 2)
    and (k.kind != Backoff or k.delay == k.attempt * BASE_DELAY)
  // Negated coverage goals for the at-sync implementation, not safety assumptions.
  val witnessEscGap = not(g.early and g.phase == Sent)
  val witnessControl = not(not(g.early) and g.phase == Sent)
  val witnessRescue = op != BeforeSettle
  val witnessDedup = not(w.reboot and op == Request)
  val witnessArchive = not(w.reboot and w.resumed and w.resetAfterStop)
  val witnessRetain = not(w.reboot and w.resumed and w.epoch == 0)
  val witnessOther = not(w.reboot and not(w.same) and w.epoch == 1)
  val witnessThrow = not(w.fault == Throw and w.n == 2 and s.fixture == Topic and w.same)
  val witnessReject = not(op == Rejected and w.history == [1] and forumFirst)
  val witnessDeferredReject = not(op == Rejected and s.fixture == Collision)
  val witnessCustom = not(op == Preempt and forumFirst)
  val witnessUser = not(op == Preempt and s.fixture == Collision)
  val witnessPromise = not(w.fault == PromiseFault and op == CheckIdle)
  val witnessBoundary = not(s.fixture == Busy and op == FailedSend and w.history == [])
  val witnessRetryBoundary = not(s.fixture == Busy and w.fault == Throw and w.stage == Deferred)
  val witnessBusy = not(s.fixture == Busy and w.completed.length() == 2)
  val witnessCollision = not(s.fixture == Collision and w.completed.length() == 2 and w.epoch == 1)
  val witnessArchiveRead = not(w.archive.contains(1) and w.turn.contains(1) and w.pending.contains(2))
  val witnessCompaction = not(op == CheckIdle and w.history == [1,2])
  val witnessSettle = not(w.stage == Deferred)
  val witnessEsc = not(s.fixture == Busy and op == Settle and w.overlay == Interrupted and w.stage == Rest and w.fault == Clean)
  val witnessRepeat = not(w.duplicate)
  val witnessOwnerA = not(c.a == Won and c.b == Denied)
  val witnessOwnerB = not(c.b == Won and c.a == Denied)
  val witnessRecover = not(c.a == Won and c.renamed)
  val witnessRename = not(c.a == Denied and c.renamed and c.owner == Free)
  val witnessOld = not(c.old == Ignored and c.veto and c.a == Denied)
  val witnessWinner = not(c.old == Ignored and c.renamed and c.a == Won)
  val witnessReceipt = not(c.invalid)
  val witnessRetry = not(c.a == Won and c.calls == MAX_ATTEMPT and not(c.renamed))
  val witnessLate = not(c.owner == A and c.a == Retired)
  val witnessSpill = not(op == More and r.debt > 0 and r.checks == 0 and r.phase == Replaying and r.hi == 200)
  val witnessStaleSpill = not(op == More and r.debt > 0 and r.checks > 0 and r.phase == Replaying and r.hi == 200)
  val fenced = r.checks == 2 and r.phase == Replaying and r.debt == 129 and r.delivered == 0
  val witnessDoubleDrain = not(fenced and r.firstTimeout and op == Timeout)
  val witnessDoubleBatch = not(fenced and not(r.firstTimeout) and op == Short)
  val witnessSuffix = not(fenced and r.count == 1 and r.head == 130)
  val witnessRecovered = not(r.checks == 2 and r.head > MAX_PENDING and op == Final and r.first == 1 and r.delivered == JOURNAL)
  val witnessStaleAfter = not(op == Short and r.after == PAGE_SIZE and r.spilled)
  val witnessLateTimeout = not(op == Timeout and r.after == PAGE_SIZE and r.spilled)
  val witnessEarlier = s.queue != Consumed
  val witnessBackoff = s.retryState.failures != 10
  val witnessShort = not(op == Short and r.phase == Replaying)
  val witnessTimeout = not(op == Timeout and r.phase == Replaying)
  val witnessTail = not(op == Final and s.fixture == Pages and r.head == 7)
  val witnessReset = not(op == Rebase and s.fixture == Pages)
  val witnessPage = not(op == Single and r.phase == Live)
  val witnessClose = op != AfterClose
  val witnessWrong = op != Wrong
  val witnessIdentity = not(p.direct and p.forum and p.late)
  val witnessRetryTime = not(k.kind == Backoff and k.attempt == MAX_ATTEMPT)
}
