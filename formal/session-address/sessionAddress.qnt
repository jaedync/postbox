// Who has the address of a Pi session.
//
// The hub part is the AddressBook (crates/postbox-core/src/address.rs), and each of its functions is one step under
// one lock. The client part is a window: it asks for an address, opens a stream, stops, or dies.
module sessionAddress {
  // ---------------------------------------------------------------- bounds
  /// The graces in this model. The hub uses 3, 15 and 35 seconds, in the same order.
  pure val STREAM_GRACE = 1
  pure val START_GRACE = 2
  pure val RETURN_GRACE = 2
  /// Open streams of one address at one time. The hub gives each stream a new number. This model uses a number again.
  pure val STREAMS = 1.to(2)
  pure val MAX_MESSAGES = 1
  pure val MAX_OUTAGES = 1
  pure val SPOKEN = false

  /// The checks in fv.json choose the windows and the stranger, because all of them together have too many states.
  /// Windows 1 to 3 are of one session. "other" is a window of another principal with the same file, or of a copied file.
  pure val WINDOWS = Set("w1", "w2")
  /// The names that a window can propose. The first name of "other" is in use, for example by chance.
  pure val PROPOSALS = Map("w1" -> Set("a"), "w2" -> Set("b"), "w3" -> Set("c"), "other" -> Set("a", "d"))
  pure val ADDRESSES = Set("a", "b", "c", "d")

  /// Who shares the hub with the session: one of three in each run.
  type Stranger = Thief | Copy | OldClient
  pure val STRANGERS = Set(OldClient)
  pure val HAS_OLD = true
  /// Older clients chose short random names. The file of the session has two of them, and "a", the older one, is also the
  /// latest address in the file of another session (`Copy`).
  pure val SHARED = false
  /// A window asks the owner, and waits for the answer.
  pure val WATCHES = false
  type Id = { principal: str, session: str }
  /// The holder is `Held` or `Released` (address.rs, `Holder`).
  type Record = { id: Id, window: str, held: bool, since: int }
  /// address.rs, `Link`. A number is the time that is left, so the model needs no clock and no end of time.
  type Link = Open(Set[int]) | Beating({ doubt: int, left: int }) | Closed(int)
  type Phase = Free | Connected | InDoubt(int)
  type Answer = Nothing | Granted(str) | Wait(int) | NameTaken | Refused | Accepted
  /// `Off` never started. A dead window never comes back, because each process has its own window.
  type Life = Off | Up | Dead
  /// The stream of a window is a number, 0 for none, or `LOST`: the hub refused its address.
  type Window = { life: Life, address: str, stream: int }
  pure val LOST = -1
  /// A client from before this rule. It has no window, and after a hub start the hub learns of it at its next heartbeat.
  type Old = Gone | Known | Unseen
  type Message = { to: str, id: Id, got: Set[str] }
  /// The position that the session file has for an address: the database and the last event.
  type Saved = { epoch: int, seq: int }

  // The hub. `records`, `order`, `owners` and `log` are on the disk.
  var records: str -> Record
  /// The addresses, the one in use last at the end (used_at).
  var order: List[str]
  var owners: str -> str
  var log: List[Message]
  var epoch: int
  var links: str -> Link
  /// The time that is left after a hub start.
  var back: int

  // The clients.
  var windows: str -> Window
  var old: Old
  /// The addresses in each session file, the latest last, and the position of each one.
  var files: str -> List[str]
  var saved: (str, str) -> Saved
  /// The address whose records in the session file have the question, and the windows that wait for its answer.
  var watch: str
  var watchers: Set[str]

  // The world, and the answer to the last request.
  var stranger: Stranger
  var outages: int
  var answer: Answer
  /// Ghosts for the promises. `recent` has the windows that the hub heard less than one tick ago.
  var recent: Set[str]
  var most: int
  var stolen: bool
  var moved: bool
  var wrongChoice: bool
  /// The addresses in the order of their true last use, the latest at the end. Those that ran until the hub stopped are equal.
  var used: List[Set[str]]
  var watchLost: bool
  /// The answers of the hub that are on their way to a window, while the client still waits for them.
  var late: str -> { address: str, idle: Set[str], left: int }

  // ---------------------------------------------------------------- helpers
  pure val NOBODY: Id = { principal: "", session: "" }
  def idOf(w: str): Id =
    if (w != "other") { principal: "p", session: "s" }
    else if (stranger == Thief) { principal: "q", session: "s" }
    else { principal: "p", session: "t" }
  def fileOf(w: str): str = if (w == "other" and stranger == Copy) "copy" else "file"
  pure def without(list: List[str], x: str): List[str] = list.foldl([], (l, y) => if (y == x) l else l.append(y))
  pure def member(list: List[str], x: str): bool = list.foldl(false, (found, y) => found or y == x)
  pure def lastOf(list: List[str], ok: str => bool): str = list.foldl("", (best, y) => if (ok(y)) y else best)
  pure def used_(list: List[Set[str]], now: Set[str]): List[Set[str]] =
    list.foldl([], (l, g) => if (g.exclude(now) == Set()) l else l.append(g.exclude(now))).append(now)
  pure def less(x: int): int = if (x > 0) x - 1 else 0
  pure def max(x: int, y: int): int = if (x > y) x else y

  /// address.rs phase().
  def phase(a: str): Phase =
    if (not(records.get(a).held)) Free
    else if (not(links.keys().contains(a))) (if (back > 0) InDoubt(back) else Free)
    else match links.get(a) {
      | Open(_) => Connected
      | Beating(b) => if (b.doubt > 0) InDoubt(b.doubt) else if (b.left > 0) Connected else Free
      | Closed(left) => if (left > 0) InDoubt(left) else Free
    }
  /// address.rs check_free().
  def isFree(a: str): bool = not(records.keys().contains(a)) or phase(a) == Free
  /// addresses.rs usages(): another principal owns the address, or a client without a window uses it now.
  def taken(a: str, principal: str): bool =
    (owners.keys().contains(a) and owners.get(a) != principal) or (a == "a" and old == Known)
  def holds(a: str, w: str): bool =
    records.keys().contains(a) and records.get(a).held and records.get(a).id == idOf(w) and records.get(a).window == w

  type Decision = { answer: Answer, since: int }
  /// address.rs decide().
  def decide(w: str, name: str): Decision = {
    val id = idOf(w)
    val mine = records.keys().filter(a => records.get(a).id == id)
    val own = order.lastOf(a => a.in(mine) and records.get(a).window == w and records.get(a).held)
    val left = order.lastOf(a => a.in(mine) and records.get(a).window == w and not(records.get(a).held))
    val others = mine.filter(a => records.get(a).window != w)
    val doubt = others.fold(0, (until, a) => match phase(a) {
      | InDoubt(u) => max(until, u)
      | _ => until
    })
    val free = order.lastOf(a => a.in(others) and phase(a) == Free)
    def unbound(a) = not(records.keys().contains(a)) and not(taken(a, id.principal))
    def unknown(a) = unbound(a) and not(owners.keys().contains(a))
    val current = windows.get(w).address
    // An address with an owner and without a record is from an older client. Only the latest one in the file is ours.
    val had = files.get(fileOf(w))
    def ours(a) = unknown(a) or (unbound(a) and had.nth(had.length() - 1) == a)
    val last = had.lastOf(a => ours(a))
    if (own != "") { answer: Granted(own), since: records.get(own).since }
    else if (current != "" and unknown(current)) { answer: Granted(current), since: 0 }
    else if (doubt > 0) { answer: Wait(doubt), since: 0 }
    // An older client had it while this window slept. Another window can go on with its work.
    else if (current != "" and unbound(current)) {
      if (back == 0) { answer: Granted(current), since: 0 } else { answer: Wait(back), since: 0 }
    }
    // A window that let its address go comes after the doubt: the one that goes on with its work writes that first.
    else if (left != "") { answer: Granted(left), since: records.get(left).since }
    else if (free != "") { answer: Granted(free), since: records.get(free).since }
    else if (last != "" and back > 0) { answer: Wait(back), since: 0 }
    else if (last != "") { answer: Granted(last), since: 0 }
    else if (name != "" and unknown(name)) { answer: Granted(name), since: log.length() }
    else { answer: NameTaken, since: 0 }
  }

  /// address.rs is_idle(): no window uses the address, and no window that runs goes on with its work.
  def isIdle(a: str): bool = phase(a) == Free and (records.get(a).held or
    not(records.keys().exists(b => records.get(b).held and records.get(b).window == records.get(a).window and phase(b) != Free)))
  /// address.rs idle(): the other addresses of the session that this window goes on with. An address with an owner and
  /// without a record is from an older client. It can have taken the address from a window that slept.
  def idle(w: str, granted: str): Set[str] =
    records.keys().filter(a => records.get(a).id == idOf(w) and
      ((not(records.get(a).held) and records.get(a).window == w) or isIdle(a)))
      .union(ADDRESSES.filter(a => files.get(fileOf(w)).member(a) and not(records.keys().contains(a)) and
        (back == 0 or owners.keys().contains(a))))
      .exclude(Set(granted))

  /// A new random name that equals a name of the lost database is outside this model.
  def chance(a: str): bool = epoch > 0 and (files.keys().exists(f => files.get(f).member(a)) or a == "a" and old != Gone)

  /// The position from which a window reads its messages (index.mjs connect()).
  def position(file: str, a: str, since: int): int =
    if (saved.keys().contains((file, a)) and saved.get((file, a)).epoch == epoch) max(saved.get((file, a)).seq, since)
    else since
  /// Give the messages after `from` for the address to a reader.
  def read(list: List[Message], a: str, from: int, who: str): List[Message] =
    list.indices().fold(list, (l, i) =>
      if (i >= from and l.nth(i).to == a) l.replaceAt(i, { ...l.nth(i), got: l.nth(i).got.union(Set(who)) }) else l)

  /// Another window that runs still counts on this address: its stream is open, or it was here a moment ago.
  def counts(v: str, a: str): bool = {
    val x = windows.get(v)
    x.life == Up and x.address == a and (streaming(v) or v.in(recent))
  }
  def streaming(v: str): bool = {
    val x = windows.get(v)
    x.stream > 0 and links.keys().contains(x.address) and match links.get(x.address) {
      | Open(ids) => ids.contains(x.stream)
      | _ => false
    }
  }
  /// The windows of the session that run, and those whose end the hub can't know yet. An older client that has "a" counts
  /// too: the windows can't get this address, so the session needs one more.
  def present: int = WINDOWS.filter(w => w != "other" and (windows.get(w).life == Up or
    (windows.get(w).life == Dead and records.keys().exists(a => records.get(a).window == w and phase(a) == Connected)))).size()
    + (if (old != Gone and not(records.keys().contains("a"))) 1 else 0)

  // ---------------------------------------------------------------- frames
  /// The replay compares each answer. No promise needs it, so the checks leave it out and have fewer states.
  action say(what: Answer): bool = answer' = if (SPOKEN) what else Nothing
  action hubStays = all { records' = records, order' = order, owners' = owners, epoch' = epoch, links' = links,
    back' = back }
  action worldStays = all { stranger' = stranger, outages' = outages }
  action clientsStay = all { windows' = windows, old' = old, files' = files, saved' = saved, recent' = recent }
  action ghostsStay = all { stolen' = stolen, moved' = moved, wrongChoice' = wrongChoice, used' = used, watchStays }
  action watchStays = all { watch' = watch, watchers' = watchers, watchLost' = watchLost, late' = late }

  // ---------------------------------------------------------------- start
  action init = {
    nondet who = STRANGERS.oneOf()
    // The session file is from an old client that still runs, or it is new, or `SHARED`. If both files have the same latest
    // address, nothing tells them apart: this model leaves that copy out.
    nondet running = Set(true, false).oneOf()
    val upgrade = HAS_OLD and who == OldClient and running
    all {
      records' = Map(), order' = [], log' = [], epoch' = 0,
      links' = Map(), back' = 0,
      windows' = WINDOWS.mapBy(_ => { life: Off, address: "", stream: 0 }),
      old' = if (upgrade) Known else Gone,
      owners' = if (SHARED) Map("a" -> "p", "d" -> "p") else if (upgrade) Map("a" -> "p") else Map(),
      files' = if (SHARED) Map("file" -> ["a", "d"], "copy" -> ["a"])
        else if (upgrade) Map("file" -> ["a"], "copy" -> []) else Map("file" -> [], "copy" -> []),
      saved' = Map(), stranger' = who, outages' = 0, answer' = Nothing,
      recent' = Set(), most' = 0, stolen' = false, moved' = false, wrongChoice' = false,
      used' = [], watch' = "", watchers' = Set(), watchLost' = false, late' = Map(),
    }
  }

  // ---------------------------------------------------------------- windows
  /// A process starts. Windows 1 to 3 are equal, so they start in this order.
  action start(w: str): bool = all {
    windows.get(w).life == Off, w != "other" or stranger != OldClient, w == "other" or w == "w1" or windows.get("w1").life != Off,
    if (w == "w3") windows.get("w2").life != Off else true,
    windows' = windows.setBy(w, x => { ...x, life: Up }), recent' = recent,
    hubStays, worldStays, ghostsStay, log' = log, old' = old, files' = files, saved' = saved,
    say(Nothing), most' = max(most, present + 1),
  }

  /// addresses.rs admit(): decide, save and commit under the ownership lock. The answer can get lost.
  action claim(w: str, name: str, heard: bool): bool = {
    val d = decide(w, name)
    val x = windows.get(w)
    all {
      x.life == Up,
      // A window with an address asks only when the hub refused it, or to go on with the work of another window
      // (index.mjs rejoin()). It ends its stream before that.
      x.address == "" or x.stream == LOST or holds(x.address, w),
      hubClaim(w, d),
      match d.answer {
        | Granted(a) => all {
            // index.mjs takeAddress() and attachInbox(): the file names the address from now on.
            windows' = if (heard) windows.set(w, { ...x, address: a, stream: 0 }) else waits(w),
            files' = if (heard) files.setBy(fileOf(w), l => l.without(a).append(a)) else files,
            recent' = if (heard) recent.union(Set(w)) else recent,
            stolen' = (stolen or WINDOWS.exists(v => v != w and counts(v, a)) or (a == "a" and old != Gone)),
            moved' = (moved or (heard and x.address != "" and a != x.address and
              (holds(x.address, w) or (not(records.keys().exists(b => holds(b, w))) and not(records.keys().contains(x.address))
                and not(taken(x.address, idOf(w).principal)) and not(x.address == "a" and old != Gone))))),
            wrongChoice' = (wrongChoice or (records.keys().contains(a) and records.get(a).window != w and
              records.keys().exists(b => b != a and records.get(b).id == idOf(w) and phase(b) == Free
                and used.indices().exists(i => used.nth(i).contains(a) and used.indices().exists(j => j > i and used.nth(j).contains(b)))))),
            used' = used.used_(Set(a)),
            // index.mjs takeAddress(): the window folds the records of its address, and takes the questions of the idle ones.
            val takes = watch != "" and w != "other" and (watch == a or watch.in(idle(w, a)))
            if (heard) all {
              watch' = if (takes) a else watch,
              watchers' = if (takes) watchers.union(Set(w)) else watchers.exclude(Set(w)),
              // Nobody else runs, and the hub knows it: now this window waits for the answer.
              watchLost' = (watchLost or (watch != "" and w != "other" and not(takes) and back == 0 and
                WINDOWS.forall(v => v == w or v == "other" or windows.get(v).life != Up) and
                records.keys().forall(b => b == a or records.get(b).id != idOf(w) or phase(b) == Free))),
              late' = without_(w),
            } else all {
              watch' = watch, watchers' = watchers, watchLost' = watchLost,
              late' = if (WATCHES) late.put(w, { address: a, idle: idle(w, a), left: START_GRACE }) else late,
            },
          }
        | _ => all { windows' = waits(w), files' = files, recent' = recent, ghostsStay }
      },
      old' = old, saved' = saved, log' = log, worldStays, say(d.answer), most' = max(most, present),
    }
  }
  /// index.mjs rejoin(): a window with an address has no stream until it has the answer.
  def waits(w: str): str -> Window = windows.setBy(w, x => { ...x, stream: if (x.address == "") 0 else LOST })
  def without_(w: str): str -> { address: str, idle: Set[str], left: int } =
    late.keys().exclude(Set(w)).mapBy(v => late.get(v))
  /// The answer comes later. The window uses what the hub said then, and the records that the file has now.
  action hears(w: str): bool = all {
    late.keys().contains(w), windows.get(w).life == Up,
    val l = late.get(w)
    val takes = watch != "" and w != "other" and (watch == l.address or watch.in(l.idle))
    all {
      windows' = windows.setBy(w, x => { ...x, address: l.address, stream: 0 }),
      files' = files.setBy(fileOf(w), list => list.without(l.address).append(l.address)),
      recent' = recent.union(Set(w)),
      watch' = if (takes) l.address else watch,
      watchers' = if (takes) watchers.union(Set(w)) else watchers.exclude(Set(w)),
    },
    watchLost' = watchLost, late' = without_(w),
    stolen' = stolen, moved' = moved, wrongChoice' = wrongChoice, used' = used,
    hubStays, worldStays, log' = log, old' = old, saved' = saved, say(Nothing), most' = max(most, present),
  }
  action hubClaim(w: str, d: Decision): bool = all {
    match d.answer {
      | Granted(a) => val free = idle(w, a) val fresh = free.exclude(records.keys()).exclude(owners.keys()) all {
          // addresses.rs admit(): the windows of the idle addresses must claim again (address.rs hand_over()).
          // An address that this database never saw gets a record, and it comes before the others in `order`.
          records' = records.keys().union(fresh).mapBy(b =>
              if (b.in(fresh)) { id: idOf(w), window: w, held: false, since: 0 }
              else if (b.in(free)) { ...records.get(b), held: false, window: w } else records.get(b))
            .put(a, { id: idOf(w), window: w, held: true, since: d.since }),
          order' = ["a", "b", "c", "d"].select(b => b.in(fresh)).concat(order.without(a).append(a)),
          owners' = owners.put(a, idOf(w).principal),
          // address.rs commit(): a window that asks has no stream. It opens one when it has the answer.
          links' = links.keys().exclude(free).mapBy(b => links.get(b)).put(a, Closed(START_GRACE)),
        }
      | _ => all { records' = records, order' = order, owners' = owners, links' = links }
    },
    epoch' = epoch, back' = back,
  }
  pure def isOpen(l: Link): bool = match l { | Open(_) => true | _ => false }

  /// events.rs sse_events_handler() with address.rs open(). The window closes its last stream first, and the hub can
  /// learn that later. Then the window reads what it missed.
  action open(w: str): bool = {
    val x = windows.get(w)
    val a = x.address
    // The hub gives no number two times. A window can still count on a stream that the hub ended.
    val spare = STREAMS.exclude(if (links.keys().contains(a)) match links.get(a) { | Open(ids) => ids | _ => Set() } else Set())
      .exclude(WINDOWS.filter(v => v != w and windows.get(v).address == a).map(v => windows.get(v).stream))
    val id = spare.fold(9, (least, i) => if (i < least) i else least)
    all {
      // index.mjs rejoin(): after a refusal, no stream until the window has the answer to a claim.
      x.life == Up, a != "", x.stream != LOST, spare != Set(),
      val ok = holds(a, w)
      if (ok) all {
        links' = links.put(a, if (links.keys().contains(a)) match links.get(a) {
          | Open(ids) => Open(ids.union(Set(id)))
          | _ => Open(Set(id))
        } else Open(Set(id))),
        windows' = windows.set(w, { ...x, stream: id }),
        log' = log.read(a, position(fileOf(w), a, records.get(a).since), w),
        saved' = saved.put((fileOf(w), a), { epoch: epoch, seq: log.length() }),
        recent' = recent.union(Set(w)),
        say(Accepted),
      } else all {
        links' = links, windows' = windows.set(w, { ...x, stream: LOST }), log' = log, saved' = saved, recent' = recent,
        say(Refused),
      },
      records' = records, order' = order, owners' = owners, epoch' = epoch, back' = back,
      old' = old, files' = files, worldStays, ghostsStay, most' = max(most, present),
    }
  }

  /// The hub sees the end of a stream that no window reads any more (Drop of OpenStream, address.rs close()).
  action close(a: str, stream: int): bool = {
    val ids = if (links.keys().contains(a)) match links.get(a) { | Open(s) => s | _ => Set() } else Set()
    all {
      ids.contains(stream),
      not(WINDOWS.exists(v => windows.get(v).address == a and windows.get(v).stream == stream)),
      val left = ids.exclude(Set(stream))
      if (left != Set()) all { links' = links.put(a, Open(left)), order' = order, used' = used }
      else all { links' = links.put(a, Closed(STREAM_GRACE)), order' = order.without(a).append(a), used' = used.used_(Set(a)) },
      records' = records, owners' = owners, epoch' = epoch, back' = back,
      stolen' = stolen, moved' = moved, wrongChoice' = wrongChoice, watchStays,
      clientsStay, worldStays, log' = log, say(Nothing), most' = max(most, present),
    }
  }
  /// The connection of a window that runs breaks. The hub sees it with `close`.
  action breaks(w: str): bool = all {
    windows.get(w).stream > 0, windows.get(w).life == Up,
    windows' = windows.setBy(w, x => { ...x, stream: 0 }),
    recent' = if (streaming(w)) recent.union(Set(w)) else recent, // The hub can have ended the stream before.
    hubStays, worldStays, ghostsStay, log' = log, old' = old, files' = files, saved' = saved,
    say(Nothing), most' = max(most, present),
  }

  /// The doubt goes on until its time or the stream.
  def beating(a: str): str -> Link = {
    val doubt = if (links.keys().contains(a)) match links.get(a) {
      | Closed(left) => left
      | Beating(b) => b.doubt
      | Open(_) => 0
    } else 0
    links.put(a, Beating({ doubt: doubt, left: RETURN_GRACE }))
  }
  /// address.rs beat().
  action beat(w: str): bool = {
    val x = windows.get(w)
    val ok = holds(x.address, w)
    all {
      x.life == Up, x.address != "",
      links' = if (not(ok)) links
        else if (links.keys().contains(x.address) and isOpen(links.get(x.address))) links
        else beating(x.address),
      recent' = if (ok) recent.union(Set(w)) else recent,
      say(if (ok) Accepted else Refused),
      records' = records, order' = order, owners' = owners, epoch' = epoch, back' = back,
      windows' = if (ok) windows else windows.set(w, { ...x, stream: LOST }),
      old' = old, files' = files, saved' = saved, log' = log, worldStays, ghostsStay,
      most' = max(most, present),
    }
  }

  /// The process ends. The hub sees the end of its stream with `close`.
  def dead(w: str): str -> Window = windows.set(w, { life: Dead, address: "", stream: 0 })
  action kill(w: str): bool = all {
    windows.get(w).life == Up,
    windows' = dead(w), recent' = recent.exclude(Set(w)),
    stolen' = stolen, moved' = moved, wrongChoice' = wrongChoice, used' = used,
    watch' = watch, watchers' = watchers.exclude(Set(w)), watchLost' = watchLost, late' = without_(w),
    hubStays, worldStays, log' = log, old' = old, files' = files, saved' = saved,
    say(Nothing), most' = max(most, present),
  }
  /// A clean stop: address.rs release().
  action quit(w: str): bool = {
    val a = windows.get(w).address
    val ok = holds(a, w)
    all {
      windows.get(w).life == Up, a != "",
      windows' = dead(w), recent' = recent.exclude(Set(w)),
      records' = if (ok) records.setBy(a, r => { ...r, held: false }) else records,
      links' = if (ok) links.keys().exclude(Set(a)).mapBy(b => links.get(b)) else links,
      order' = if (ok) order.without(a).append(a) else order,
      stolen' = stolen, moved' = moved, wrongChoice' = wrongChoice, used' = if (ok) used.used_(Set(a)) else used,
      watch' = watch, watchers' = watchers.exclude(Set(w)), watchLost' = watchLost, late' = without_(w),
      say(if (ok) Accepted else Refused),
      owners' = owners, epoch' = epoch, back' = back,
      old' = old, files' = files, saved' = saved, log' = log, worldStays, most' = max(most, present),
    }
  }

  // ---------------------------------------------------------------- the old client
  /// It registers without a session (addresses.rs admit(), the first branch), and takes a free address from the book.
  action oldRegisters: bool = all {
    old != Known, stranger == OldClient, HAS_OLD,
    // It has the address from its session file, or it makes a new one.
    if (old == Unseen) true
    else if (owners.keys().contains("a")) owners.get("a") == "p" and files.get("file").member("a") and
      not(epoch > 0 and WINDOWS.exists(w => windows.get(w).address == "a"))
    else not(chance("a")),
    stolen' = (stolen or isFree("a") and WINDOWS.exists(v => counts(v, "a"))), moved' = moved, wrongChoice' = wrongChoice,
    used' = used.used_(Set("a")), watchStays,
    if (isFree("a")) all {
      records' = records.keys().exclude(Set("a")).mapBy(b => records.get(b)),
      order' = order.without("a"),
      links' = links.keys().exclude(Set("a")).mapBy(b => links.get(b)),
      owners' = owners.put("a", "p"),
      old' = Known,
      // It has its own rules for what it missed. This model lets it read everything.
      log' = log.read("a", position("file", "a", 0), "old"),
      files' = files.setBy("file", l => l.without("a").append("a")),
      saved' = saved.put(("file", "a"), { epoch: epoch, seq: log.length() }),
      say(Accepted),
    } else all {
      records' = records, order' = order, links' = links, owners' = owners, old' = old, log' = log, files' = files,
      saved' = saved, say(Refused),
    },
    epoch' = epoch, back' = back, windows' = windows, recent' = recent,
    worldStays, most' = max(most, present),
  }
  action oldStops: bool = all {
    old != Gone, old' = Gone,
    hubStays, worldStays, ghostsStay, log' = log, windows' = windows, files' = files, saved' = saved, recent' = recent,
    say(Nothing), most' = max(most, present),
  }

  // ---------------------------------------------------------------- the world
  /// A message goes to each open stream of the address. The hub keeps it for a later start.
  action send(a: str): bool = {
    val readers = WINDOWS.filter(v => windows.get(v).life == Up and windows.get(v).address == a and streaming(v))
    val read = readers.union(if (a == "a" and old == Known) Set("old") else Set())
    all {
      owners.keys().contains(a), log.length() < MAX_MESSAGES,
      log' = log.append({ to: a, id: if (records.keys().contains(a)) records.get(a).id
        else { principal: owners.get(a), session: "" }, got: read }),
      saved' = read.fold(saved, (m, v) =>
        m.put((if (v == "old") "file" else fileOf(v), a), { epoch: epoch, seq: log.length() + 1 })),
      hubStays, worldStays, ghostsStay, windows' = windows, old' = old, files' = files, recent' = recent,
      say(Nothing), most' = max(most, present),
    }
  }
  /// A window asks the owner. The question is in the records of its address.
  action asks(w: str): bool = all {
    WATCHES, watch == "", w != "other", windows.get(w).life == Up, streaming(w),
    watch' = windows.get(w).address, watchers' = Set(w), watchLost' = watchLost, late' = late,
    stolen' = stolen, moved' = moved, wrongChoice' = wrongChoice, used' = used,
    hubStays, worldStays, clientsStay, log' = log, say(Nothing), most' = max(most, present),
  }
  /// Two clients count on one address: one slept so long that the other one got it. Only the database can tell who has it.
  def twoCount: bool = ADDRESSES.exists(a =>
    WINDOWS.filter(w => windows.get(w).life == Up and windows.get(w).address == a).size() + (if (a == "a" and old != Gone) 1 else 0) > 1)
  /// The hub starts again (address.rs restore()), with its database or with a new one.
  action hubStarts(newDatabase: bool): bool = { val running = links.keys().filter(a => isOpen(links.get(a))) all {
    if (newDatabase) not(twoCount) else true,
    outages < MAX_OUTAGES, outages' = outages + 1, stranger' = stranger,
    if (newDatabase) all { records' = Map(), order' = [], owners' = Map(), log' = [], epoch' = epoch + 1 }
    else all {
      records' = records, owners' = owners, log' = log, epoch' = epoch,
      // A stream that was open at the stop has its time now.
      order' = order.select(a => not(running.contains(a))).concat(["a", "b", "c", "d"].select(a => running.contains(a))),
    },
    links' = Map(), back' = RETURN_GRACE,
    windows' = windows.keys().mapBy(w => { ...windows.get(w), stream: if (windows.get(w).stream == LOST) LOST else 0 }),
    recent' = WINDOWS.filter(w => windows.get(w).life == Up and holds(windows.get(w).address, w)),
    old' = if (old == Known) Unseen else old,
    stolen' = stolen, moved' = moved, wrongChoice' = wrongChoice,
    watch' = watch, watchers' = watchers, watchLost' = watchLost, late' = Map(),
    // Each window that ran until the hub stopped was here last.
    used' = if (newDatabase) [] else if (running == Set()) used else used.used_(running),
    files' = files, saved' = saved, say(Nothing), most' = max(most, present),
  } }
  /// The heartbeat of an old client comes before the grace of a hub start ends.
  action tick: bool = all {
    old != Unseen or back > 1,
    back' = less(back), recent' = Set(),
    links' = links.keys().mapBy(a => match links.get(a) {
      | Open(ids) => Open(ids)
      | Beating(b) => if (b.left > 1) Beating({ doubt: less(b.doubt), left: b.left - 1 }) else Closed(less(b.doubt))
      | Closed(left) => Closed(less(left))
    }),
    records' = records, order' = order, owners' = owners, epoch' = epoch, windows' = windows, old' = old, files' = files,
    saved' = saved, worldStays, log' = log, say(Nothing), most' = max(most, present),
    stolen' = stolen, moved' = moved, wrongChoice' = wrongChoice, used' = used,
    watch' = watch, watchers' = watchers, watchLost' = watchLost,
    // The client waits 10 seconds for an answer, less than the hub waits for the stream (START_GRACE).
    late' = late.keys().filter(w => late.get(w).left > 1).mapBy(w => { ...late.get(w), left: late.get(w).left - 1 }),
  }

  action step = any {
    nondet w = WINDOWS.oneOf()
    any {
      start(w),
      nondet name = PROPOSALS.get(w).filter(a => not(chance(a))).union(Set("")).oneOf()
      nondet heard = Set(true, false).oneOf()
      claim(w, name, heard),
      open(w), breaks(w), beat(w), kill(w), quit(w), asks(w), hears(w),
    },
    nondet a = ADDRESSES.oneOf()
    nondet stream = STREAMS.oneOf()
    close(a, stream),
    nondet a = ADDRESSES.oneOf()
    send(a),
    oldRegisters, oldStops,
    nondet newDatabase = Set(true, false).oneOf()
    hubStarts(newDatabase),
    tick,
  }

  // ---------------------------------------------------------------- promises
  /// No message goes to two windows, at the same time or later.
  val OneReader = log.indices().forall(i => log.nth(i).got.size() <= 1)
  /// A window reads only the messages of its own session. Another principal never does.
  val Private = log.indices().forall(i => {
    val m = log.nth(i)
    m.got.forall(who => if (who == "old") m.id.principal == "p"
      else if (m.id.session == "") idOf(who).principal == m.id.principal
      else idOf(who) == m.id)
  })
  /// A connected window has each message of its address, also those from before its start.
  val NoLoss = WINDOWS.forall(w => {
    val a = windows.get(w).address
    windows.get(w).life == Up and streaming(w) implies log.indices().forall(i =>
      log.nth(i).to != a or log.nth(i).got != Set())
  })
  /// Nobody gets the address of a window that is connected, or that was a moment ago.
  val Patient = not(stolen)
  /// A window that runs keeps its address, while nobody else has it.
  val WindowKeepsAddress = not(moved)
  /// A session has no more addresses than it had clients at one time, so a start takes an old one.
  /// After a new database, nothing tells the hub that an address in the file is from a client before this rule, or that
  /// `d` is from another principal: it writes a record for the session.
  val NoSpareAddress = records.keys().filter(a => records.get(a).id == { principal: "p", session: "s" }
      and not(epoch > 0 and stranger == Thief and a == "d" and not(records.get(a).held))).size()
    <= most + (if (HAS_OLD and stranger == OldClient and epoch > 0) 1 else 0)
  /// The present address of a session does not go to another one that had it before.
  val PresentStays = not(SHARED) or not(records.keys().contains("a")) or records.get("a").id.session == "t"
  /// Of two free addresses, a start takes the one in use last.
  val LatestFirst = not(wrongChoice)
  /// An answer of the owner goes to one window.
  val OneWatcher = watchers.filter(w => streaming(w)).size() <= 1
  /// The only window of a session waits for the answers to all questions of the session.
  val NoWatchLost = not(watchLost)

  // Negated goals: each one gives a trace for the conformance test.
  val witnessBack = not(windows.get("w1").life == Dead and windows.get("w2").address == "a" and streaming("w2"))
  val witnessWaited = not(windows.get("w1").life == Dead and log.indices().exists(i => log.nth(i).got == Set("w2") and log.nth(i).to == "a"))
  val witnessThird = not(windows.get("w3").address == "b" and windows.get("w1").life == Up)
  /// The third window chooses between two free addresses.
  val witnessChoice = not(match answer {
    | Granted(got) => windows.get("w3").address == got and got.in(Set("a", "b")) and Set("a", "b").forall(a =>
        records.keys().contains(a) and records.get(a).id == idOf("w3") and (a == got or phase(a) == Free))
    | _ => false
  })
  val witnessLateClose = not(links.keys().exists(a => match links.get(a) { | Open(ids) => ids.size() > 1 | _ => false }))
  val witnessRefusedOpen = not(windows.keys().exists(w => windows.get(w).address != "" and answer == Refused and windows.get(w).life == Up))
  val witnessNewDatabase = not(epoch == 1 and windows.keys().exists(w => windows.get(w).address != "" and streaming(w) and log.length() > 0))
  val witnessNameTaken = answer != NameTaken
  val witnessOldBack = not(old == Known and windows.get("w1").address == "a")
  val witnessUpgrade = not(old == Gone and windows.get("w1").address == "a" and order == ["a"] and saved.keys().contains(("file", "a")))
  val witnessWaitBoot = not(outages == 1 and match answer { | Wait(left) => left == back | _ => false })

  // One witness for each rule that random runs show rarely or never. Each trace ends with the step that shows the rule.
  /// The session file has this address, and it is not the latest one there.
  def older(a: str): bool = files.get("file").member(a) and files.get("file").nth(files.get("file").length() - 1) != a
  /// The new database has a record for an address that nobody had since then. hand_over() wrote it.
  def unseen(a: str): bool = records.keys().contains(a) and epoch == 1 and not(used.indices().exists(i => used.nth(i).contains(a)))
  /// After a new database, a window has its address again at once. A start with this file has to wait, and it would get
  /// the latest address.
  val witnessCurrent = not(epoch == 1 and back > 0 and match answer {
    | Granted(got) => records.keys() == Set(got) and older(got)
    | _ => false
  })
  /// An older client had the address of a window that slept. The window waits, because another one is in doubt. A claim
  /// without a grant changes nothing in the hub, so decide() gives the same answer after it.
  val witnessSlept = not(back == 0 and match answer {
    | Wait(_) => WINDOWS.exists(w => {
        val a = windows.get(w).address
        a != "" and not(records.keys().contains(a)) and not(taken(a, "p")) and
          WINDOWS.forall(v => v == w or windows.get(v).life != Up or decide(v, "").answer != answer)
      })
    | _ => false
  })
  /// A start does not get the address of an older client that is not the latest one in the file.
  val witnessOlderIdle = not(answer == NameTaken and
    owners.keys().exists(a => older(a) and not(records.keys().contains(a)) and not(taken(a, "p"))))
  /// After a new database, a start waits for an address that is not the latest one in the file.
  val witnessOlderUnknown = not(windows.get("other").life != Up and match answer {
    | Wait(_) => records.keys().forall(a => phase(a) == Connected) and
        WINDOWS.forall(w => windows.get(w).address == "" or records.keys().contains(windows.get(w).address)) and
        records.keys().exists(a => files.get("file").member(a) and not(older(a)))
    | _ => false
  })
  /// Two windows ran until the hub stopped, and a third address was in use before.
  val witnessHubStop = not(outages == 1 and epoch == 0 and used.indices().exists(i =>
    i == used.length() - 1 and used.nth(i).size() == 2 and order.length() == 3))
  /// The granted address comes after the idle one, which was in use before each address with a record.
  val witnessUnseen = not(order == ["b", "a"] and unseen("b"))
  /// A window that runs has the questions of an idle address. Another window does not take them.
  val witnessOtherWork = not(match answer {
    | Granted(got) => records.keys().exists(b => not(records.get(b).held) and records.get(b).id == records.get(got).id and
        records.get(b).window != records.get(got).window and
        records.keys().exists(a => records.get(a).held and records.get(a).window == records.get(b).window and phase(a) != Free))
    | _ => false
  })
}
