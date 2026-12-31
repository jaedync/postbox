// An agent wakes other agents by name with a post in a thread.
//
// Two fixtures share the module. `Hub` has the limit of a thread and the agents that listen while they wait.
// `Session` has the events of one post and an agent that gets them in its inbox and in a watch of the thread.
module agentWakes {
  // ---------------------------------------------------------------- bounds
  /// POSTBOX_AGENT_WAKES_PER_HOUR in this model.
  pure val LIMIT = 1
  /// One tick is NEXT_REQUEST_SECS, 10 seconds (federation/post_watches.rs:14).
  pure val HOUR = 360
  pure val GRACE = 1
  pure val MAX_POSTS = 3
  pure val MAX_WAITS = 2
  pure val MAX_MOVES = 2
  /// The agents of the hub. "kim" waits all the time, "otto" comes and goes, and "mira" only writes.
  pure val AGENTS = Set("mira", "otto", "kim")
  pure val WAITERS = Set("otto")
  pure val AUTHORS = Set("mira", "otto")
  /// "nora" has no address, so no agent has this name.
  pure val NAMES = Set(["otto"], ["mira"], ["kim", "otto"], ["otto", "kim"], ["otto", "otto"], ["nora", "otto"])
  pure val ME = "otto"

  type Fixture = Hub | Session
  type Reason = Unknown | Away | Yourself | Limit
  /// federation/post_watches.rs:18-23.
  type Watch = Gone | Open(int) | Between(int)
  type Refusal = { name: str, reason: Reason }
  type Post = { person: bool, author: str, at: int, names: List[str], woken: List[str], refused: List[Refusal] }
  /// `to` is empty for the reply itself. `again` is the field `rerouted`: a watch of the thread does not get it.
  type Event = { seq: int, post: int, to: str, again: bool }

  var fixture: Fixture
  var now: int
  var moves: int
  var posts: List[Post]
  var watch: str -> Watch
  /// Ghosts: the open requests of each agent, and the time until which its last timeout keeps it.
  var waits: str -> int
  var kept: str -> int

  // The session of ME. The ledger survives a restart, and the inbox starts again after the registration.
  var events: List[Event]
  var started: int
  var inbox: int
  var thread: int
  var had: Set[int]
  var shown: List[int]
  var confirmed: Set[int]
  /// Ghosts: the posts that the watch left to the inbox before the session started again, and whether it did.
  var left: Set[int]
  var restarts: int

  // ---------------------------------------------------------------- helpers
  pure def has(list: List[str], x: str): bool = list.foldl(false, (found, y) => found or y == x)
  pure def setOf(list: List[str]): Set[str] = list.foldl(Set(), (got, y) => got.union(Set(y)))

  /// PostWatches::listens (federation/post_watches.rs:39-45).
  pure def listens(w: Watch, at: int): bool = match w {
    | Gone => false
    | Open(_) => true
    | Between(until) => at < until
  }

  /// Wakes::resolve (notifications.rs:116-165): the names in their order, and each address one time.
  pure def resolve(author: str, names: List[str], w: str -> Watch, at: int): { to: List[str], refused: List[Refusal], seen: Set[str] } =
    names.foldl({ to: [], refused: [], seen: Set() }, (r, name) =>
      def refuse(why) = { ...r, refused: r.refused.append({ name: name, reason: why }), seen: r.seen.union(Set(name)) }
      if (not(name.in(AGENTS))) refuse(Unknown)
      else if (name.in(r.seen)) r
      else if (name == author) refuse(Yourself)
      else if (not(listens(w.get(name), at))) refuse(Away)
      else { ...r, to: r.to.append(name), seen: r.seen.union(Set(name)) })

  /// The deliveries of agents in this hour after the last post of a person (postbox-store agent_wakes.rs:43-50).
  pure def used(list: List[Post], at: int): int = list.foldl(0, (n, p) =>
    if (p.person) 0
    else if (p.at + HOUR > at) n + p.woken.length()
    else n)

  /// Store::wake_agents (agent_wakes.rs:51-56) and Wakes::deliver (notifications.rs:182-213).
  pure def agentPost(list: List[Post], author: str, names: List[str], w: str -> Watch, at: int): Post =
    val r = resolve(author, names, w, at)
    val spent = used(list, at)
    val left = if (LIMIT > spent) LIMIT - spent else 0
    val n = if (r.to.length() < left) r.to.length() else left
    val woken = r.to.slice(0, n)
    val over = r.to.slice(n, r.to.length()).foldl([], (got, name) => got.append({ name: name, reason: Limit }))
    { person: false, author: author, at: at, names: names, woken: woken, refused: r.refused.concat(over) }

  /// The events of one post. A person: one delivery for each agent, and a watch gets the first one
  /// (events/notifications.rs:66-90). An agent: the reply first, then the deliveries (notifications.rs:204-211).
  pure def eventsOf(p: Post, post: int, last: int): List[Event] =
    val first = if (p.person) [] else [{ seq: last + 1, post: post, to: "", again: false }]
    p.woken.foldl(first, (got, peer) =>
      got.append({ seq: last + 1 + got.length(), post: post, to: peer, again: got.length() > 0 }))

  /// ownDeliveryComes (pi/src/index.mjs:259-272): the inbox has this post, or it will get it.
  pure def ownDeliveryComes(e: Event, peers: List[str], start: int, had_: Set[int]): bool =
    def place(who) = if (who == "") -1 else peers.indices().filter(i => peers[i] == who).fold(0, (_, i) => i)
    val mine = e.seq + place(ME) - place(e.to)
    has(peers, ME) and e.to != ME and (mine > start or mine.in(had_))

  // ---------------------------------------------------------------- hub
  action sameHub = all { fixture' = fixture, now' = now, moves' = moves, posts' = posts, watch' = watch, waits' = waits, kept' = kept }
  action sameSession = all {
    fixture' = fixture,
    events' = events, started' = started, inbox' = inbox, thread' = thread, had' = had, shown' = shown,
    confirmed' = confirmed, left' = left, restarts' = restarts,
  }

  action advance(by: int): bool = all {
    fixture == Hub, moves < MAX_MOVES,
    now' = now + by, moves' = moves + 1,
    posts' = posts, watch' = watch, waits' = waits, kept' = kept, sameSession,
  }

  /// PostWatches::open (post_watches.rs:48-59), when a request with `listen=true` starts to wait.
  action openWait(a: str): bool = all {
    fixture == Hub, waits.get(a) < MAX_WAITS,
    watch' = watch.set(a, match watch.get(a) {
      | Open(n) => Open(n + 1)
      | Between(_) => Open(1)
      | Gone => Open(1)
    }),
    waits' = waits.set(a, waits.get(a) + 1), kept' = kept.set(a, 0),
    now' = now, moves' = moves, posts' = posts, sameSession,
  }

  /// PostWatches::close (post_watches.rs:62-72): a timeout, or an event, an error or a closed connection.
  action closeWait(a: str, timedOut: bool): bool = all {
    fixture == Hub, waits.get(a) > 0,
    watch' = watch.set(a, match watch.get(a) {
      | Open(n) => if (n > 1) Open(n - 1) else if (timedOut) Between(now + GRACE) else Gone
      | Between(until) => Between(until)
      | Gone => Gone
    }),
    waits' = waits.set(a, waits.get(a) - 1),
    kept' = kept.set(a, if (waits.get(a) == 1 and timedOut) now + GRACE else 0),
    now' = now, moves' = moves, posts' = posts, sameSession,
  }

  action postOfAgent(author: str, names: List[str]): bool = all {
    fixture == Hub, posts.length() < MAX_POSTS,
    posts' = posts.append(agentPost(posts, author, names, watch, now)),
    now' = now, moves' = moves, watch' = watch, waits' = waits, kept' = kept, sameSession,
  }

  action postOfPerson: bool = all {
    fixture == Hub, posts.length() < MAX_POSTS,
    posts' = posts.append({ person: true, author: "owner", at: now, names: [], woken: [], refused: [] }),
    now' = now, moves' = moves, watch' = watch, waits' = waits, kept' = kept, sameSession,
  }

  // ---------------------------------------------------------------- session
  /// A post that the hub saved for these agents. Its events come in one transaction, so their numbers have no gap.
  action saved(person: bool, peers: List[str]): bool = all {
    fixture == Session, posts.length() < 2,
    val p = { person: person, author: if (person) "owner" else "nora", at: now, names: peers, woken: peers, refused: [] }
    all { posts' = posts.append(p), events' = events.concat(eventsOf(p, posts.length(), events.length())) },
    fixture' = fixture, now' = now, moves' = moves, watch' = watch, waits' = waits, kept' = kept,
    started' = started, inbox' = inbox, thread' = thread, had' = had, shown' = shown, confirmed' = confirmed,
    left' = left, restarts' = restarts,
  }

  /// The session registers. Its inbox starts at the last event of that moment (pi/src/index.mjs, session_start). The
  /// ledger of the branch keeps the watch of the thread and the posts that it had.
  action restart(at: int): bool = all {
    fixture == Session, restarts < 1, at >= inbox, at <= events.length(),
    started' = at, inbox' = at, restarts' = restarts + 1,
    events' = events, thread' = thread, had' = had, shown' = shown, confirmed' = confirmed, left' = left, sameHub,
  }

  /// The next event for the inbox: a delivery to ME. The agent confirms it and reads the post (index.mjs:1399-1434).
  action inboxGets: bool =
    val mine = events.indices().filter(i => events[i].seq > inbox and events[i].to == ME)
    all {
      fixture == Session, mine != Set(),
      val e = events[mine.fold(events.length() - 1, (a, b) => if (b < a) b else a)]
      all {
        inbox' = e.seq,
        shown' = if (e.seq.in(had)) shown else shown.append(e.post),
        had' = had.union(Set(e.seq)),
        confirmed' = confirmed.union(Set(e.seq)),
      },
      events' = events, started' = started, thread' = thread, left' = left, restarts' = restarts, sameHub,
    }

  /// The next event for the watch of the thread: a reply that is not `again` (events.rs, replies of a thread).
  action threadGets: bool =
    val coming = events.indices().filter(i => events[i].seq > thread and not(events[i].again))
    all {
      fixture == Session, coming != Set(),
      val e = events[coming.fold(events.length() - 1, (a, b) => if (b < a) b else a)]
      val leaves = e.seq.in(had) or ownDeliveryComes(e, posts[e.post].woken, started, had)
      all {
        thread' = e.seq,
        shown' = if (leaves) shown else shown.append(e.post),
        had' = if (leaves) had else had.union(Set(e.seq)),
        confirmed' = if (not(leaves) and e.to == ME) confirmed.union(Set(e.seq)) else confirmed,
        left' = if (leaves and restarts == 0) left.union(Set(e.post)) else left,
      },
      events' = events, started' = started, inbox' = inbox, restarts' = restarts, sameHub,
    }

  // ---------------------------------------------------------------- run
  action init = all {
    nondet f = Set(Hub, Session).oneOf()
    fixture' = f,
    now' = 0, moves' = 0, posts' = [],
    watch' = AGENTS.mapBy(a => if (a == "kim") Open(1) else Gone), waits' = WAITERS.mapBy(_ => 0), kept' = WAITERS.mapBy(_ => 0),
    events' = [], started' = 0, inbox' = 0, thread' = 0, had' = Set(), shown' = [], confirmed' = Set(),
    left' = Set(), restarts' = 0,
  }

  action step = any {
    nondet by = Set(GRACE, HOUR).oneOf()
    advance(by),
    nondet a = WAITERS.oneOf()
    openWait(a),
    nondet a = WAITERS.oneOf()
    nondet timedOut = Set(true, false).oneOf()
    closeWait(a, timedOut),
    nondet author = AUTHORS.oneOf()
    nondet names = NAMES.oneOf()
    postOfAgent(author, names),
    postOfPerson,
    nondet person = Set(true, false).oneOf()
    nondet peers = Set(["otto"], ["mira"], ["mira", "otto"], ["otto", "mira"]).oneOf()
    saved(person, peers),
    nondet at = 0.to(6).oneOf()
    restart(at),
    inboxGets,
    threadGets,
  }

  // ---------------------------------------------------------------- promises
  /// Two agents cannot wake each other without end: after a post of a person, one hour has at most LIMIT wakes.
  val TalkEnds = fixture == Hub implies posts.indices().forall(i => posts[i].person or
    0.to(i).filter(j => not(posts[j].person) and posts[j].at + HOUR > posts[i].at
      and j.to(i).forall(k => not(posts[k].person)))
      .fold(0, (n, j) => n + posts[j].woken.length()) <= LIMIT)

  /// The limit takes no more than it must: a wake is refused only when the wakes of the hour are used.
  val LimitIsExact = fixture == Hub implies posts.indices().forall(i =>
    val p = posts[i]
    p.refused.indices().exists(r => p.refused[r].reason == Limit) implies
      0.to(i).filter(j => not(posts[j].person) and posts[j].at + HOUR > p.at and j.to(i).forall(k => not(posts[k].person)))
        .fold(0, (n, j) => n + posts[j].woken.length()) == LIMIT)

  /// The author reads one answer for each name: woken, or not woken and why.
  val EachNameHasAnAnswer = posts.indices().forall(i =>
    val p = posts[i]
    val refused = p.refused.foldl(Set(), (got, r) => got.union(Set(r.name)))
    and {
      p.person or setOf(p.names) == setOf(p.woken).union(refused),
      setOf(p.woken).intersect(refused) == Set(),
      setOf(p.woken).size() == p.woken.length(),
      not(has(p.woken, p.author)),
    })

  /// An agent listens exactly while it waits, and for one moment after a timeout. The list needs no heartbeat.
  val ListensWhileItWaits = fixture == Hub implies WAITERS.forall(a =>
    listens(watch.get(a), now) == (waits.get(a) > 0 or now < kept.get(a)))

  /// No post comes two times.
  val ReadOnce = shown.indices().forall(i => shown.indices().forall(j => i == j or shown[i] != shown[j]))

  val caughtUp = fixture == Session
    and events.indices().forall(i => events[i].seq > thread implies events[i].again)
    and events.indices().forall(i => events[i].seq > inbox implies events[i].to != ME)
  def isShown(post: int): bool = shown.indices().exists(i => shown[i] == post)

  /// A session that did not start again reads each post of the thread.
  val NoPostLost = (caughtUp and restarts == 0) implies posts.indices().forall(i => isShown(i))

  /// A restart loses one kind of post: the watch left it to the inbox, and the session ended before the inbox had it.
  /// The hub has no confirmation for it, so the author sees that the agent does not have it. Each other post comes.
  val NoSilentLoss = caughtUp implies posts.indices().forall(i => isShown(i) or (i.in(left) and
    events.indices().exists(k => events[k].post == i and events[k].to == ME and not(events[k].seq.in(confirmed)))))

  // ---------------------------------------------------------------- witnesses
  val witnessLimit = posts.indices().forall(i => posts[i].refused.indices().forall(r => posts[i].refused[r].reason != Limit))
  val limited = posts.indices().filter(i => posts[i].refused.indices().exists(r => posts[i].refused[r].reason == Limit))
  val witnessLimitInOnePost = not(limited.exists(i => posts[i].woken.length() == 1))
  val witnessLimitTwoTimes = limited.size() < 2
  val witnessPersonThenLimit = not(posts.length() == 3 and posts[0].woken.length() > 0 and posts[1].person and posts[2].woken.length() == 1 and posts[2].refused.length() == 1)
  val witnessAgainAfterPerson = not(posts.length() >= 3 and posts[1].person and posts[2].woken.length() > 0 and posts[0].woken.length() > 0)
  val witnessGrace = posts.indices().forall(i => posts[i].woken.length() == 0 or fixture == Session or not(has(posts[i].woken, "otto")) or waits.get("otto") > 0)
  val witnessHourEnds = not(posts.length() == 2 and now >= HOUR and posts[1].woken.length() > 0 and posts[0].woken.length() > 0)
  val witnessWatchBrings = not(restarts == 1 and shown.length() > 0 and confirmed == Set())
  val witnessLeaves = not(fixture == Session and thread > 0 and shown == [] and posts.length() == 2)
  val witnessBoth = not(fixture == Session and restarts == 1 and shown.length() == 2 and thread == events.length() - 1)
}
