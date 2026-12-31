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
  type Id = { principal: str, session: str }
  /// The holder is `Held` or `Released` (address.rs:22-29).
  type Record = { id: Id, window: str, held: bool, since: int }
  /// address.rs:43-49. A number is the time that is left, so the model needs no clock and no end of time.
  type Link = Open(Set[int]) | Beating(int) | Closed(int)
  type Phase = Free | Connected | InDoubt(int)
  type Answer = Nothing | Granted(str) | Wait(int) | NameTaken | Refused | Accepted
  /// `Off` never started. A dead window never comes back, because each process has its own window.
  type Life = Off | Up | Dead
  type Window = { life: Life, address: str, stream: int }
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
  pure def less(x: int): int = if (x > 0) x - 1 else 0
  pure def max(x: int, y: int): int = if (x > y) x else y

  /// address.rs phase().
  def phase(a: str): Phase =
    if (not(records.get(a).held)) Free
    else if (not(links.keys().contains(a))) (if (back > 0) InDoubt(back) else Free)
    else match links.get(a) {
      | Open(_) => Connected
      | Beating(left) => if (left > 0) Connected else Free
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
    val own = order.lastOf(a => a.in(mine) and records.get(a).window == w)
    val others = mine.filter(a => records.get(a).window != w)
    val doubt = others.fold(0, (until, a) => match phase(a) {
      | InDoubt(u) => max(until, u)
      | _ => until
    })
    val free = order.lastOf(a => a.in(others) and phase(a) == Free)
    def unbound(a) = not(records.keys().contains(a)) and not(taken(a, id.principal))
    def unknown(a) = unbound(a) and not(owners.keys().contains(a))
    val current = windows.get(w).address
    val last = files.get(fileOf(w)).lastOf(a => unbound(a))
    if (own != "") { answer: Granted(own), since: records.get(own).since }
    else if (current != "" and unbound(current)) {
      if (unknown(current) or back == 0) { answer: Granted(current), since: 0 } else { answer: Wait(back), since: 0 }
    }
    else if (doubt > 0) { answer: Wait(doubt), since: 0 }
    else if (free != "") { answer: Granted(free), since: records.get(free).since }
    else if (last != "" and back > 0) { answer: Wait(back), since: 0 }
    else if (last != "") { answer: Granted(last), since: 0 }
    else if (name != "" and unknown(name)) { answer: Granted(name), since: log.length() }
    else { answer: NameTaken, since: 0 }
  }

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
  /// The windows of the session that run, and those whose end the hub can't know yet.
  def present: int = WINDOWS.filter(w => w != "other" and (windows.get(w).life == Up or
    (windows.get(w).life == Dead and records.keys().exists(a => records.get(a).window == w and phase(a) == Connected)))).size()

  // ---------------------------------------------------------------- frames
  /// The replay compares each answer. No promise needs it, so the checks leave it out and have fewer states.
  action say(what: Answer): bool = answer' = if (SPOKEN) what else Nothing
  action hubStays = all { records' = records, order' = order, owners' = owners, epoch' = epoch, links' = links,
    back' = back }
  action worldStays = all { stranger' = stranger, outages' = outages }
  action clientsStay = all { windows' = windows, old' = old, files' = files, saved' = saved, recent' = recent }
  action ghostsStay = all { stolen' = stolen, moved' = moved, wrongChoice' = wrongChoice }

  // ---------------------------------------------------------------- start
  action init = {
    nondet who = STRANGERS.oneOf()
    // The session file is from an old client that still runs, or it is new. A copy that is older than the update names
    // the same address, and nothing tells the two files apart: this model leaves that copy out.
    nondet running = Set(true, false).oneOf()
    val upgrade = HAS_OLD and who == OldClient and running
    all {
      records' = Map(), order' = [], owners' = if (upgrade) Map("a" -> "p") else Map(), log' = [], epoch' = 0,
      links' = Map(), back' = 0,
      windows' = WINDOWS.mapBy(_ => { life: Off, address: "", stream: 0 }),
      old' = if (upgrade) Known else Gone,
      files' = if (upgrade) Map("file" -> ["a"], "copy" -> []) else Map("file" -> [], "copy" -> []),
      saved' = Map(), stranger' = who, outages' = 0, answer' = Nothing,
      recent' = Set(), most' = 0, stolen' = false, moved' = false, wrongChoice' = false,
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
      hubClaim(w, d),
      match d.answer {
        | Granted(a) => all {
            // index.mjs takeAddress() and attachInbox(): the file names the address from now on.
            windows' = if (heard) windows.set(w, { ...x, address: a, stream: if (x.address == a) x.stream else 0 }) else windows,
            files' = if (heard) files.setBy(fileOf(w), l => l.without(a).append(a)) else files,
            recent' = if (heard) recent.union(Set(w)) else recent,
            stolen' = (stolen or WINDOWS.exists(v => v != w and counts(v, a)) or (a == "a" and old != Gone)),
            moved' = (moved or (heard and x.address != "" and a != x.address and
              (holds(x.address, w) or (not(records.keys().exists(b => holds(b, w))) and not(records.keys().contains(x.address))
                and not(taken(x.address, idOf(w).principal)) and not(x.address == "a" and old != Gone))))),
            wrongChoice' = (wrongChoice or (records.keys().contains(a) and records.get(a).window != w and
              records.keys().exists(b => b != a and records.get(b).id == idOf(w) and phase(b) == Free
                and [a, b] == order.foldl([], (l, y) => if (y == a or y == b) l.append(y) else l)))),
          }
        | _ => all { windows' = windows, files' = files, recent' = recent, ghostsStay }
      },
      old' = old, saved' = saved, log' = log, worldStays, say(d.answer), most' = max(most, present),
    }
  }
  action hubClaim(w: str, d: Decision): bool = all {
    match d.answer {
      | Granted(a) => all {
          records' = records.put(a, { id: idOf(w), window: w, held: true, since: d.since }),
          order' = order.without(a).append(a),
          owners' = owners.put(a, idOf(w).principal),
          // address.rs commit(): an open stream stays open.
          links' = if (links.keys().contains(a) and isOpen(links.get(a))) links else links.put(a, Closed(START_GRACE)),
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
    val spare = STREAMS.exclude(if (links.keys().contains(a)) match links.get(a) { | Open(ids) => ids | _ => Set() } else Set())
    val id = spare.fold(9, (least, i) => if (i < least) i else least)
    all {
      x.life == Up, a != "", spare != Set(),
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
        links' = links, windows' = windows.set(w, { ...x, stream: 0 }), log' = log, saved' = saved, recent' = recent,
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
      if (left != Set()) all { links' = links.put(a, Open(left)), order' = order }
      else all { links' = links.put(a, Closed(STREAM_GRACE)), order' = order.without(a).append(a) },
      records' = records, owners' = owners, epoch' = epoch, back' = back,
      clientsStay, worldStays, ghostsStay, log' = log, say(Nothing), most' = max(most, present),
    }
  }
  /// The connection of a window that runs breaks. The hub sees it with `close`.
  action breaks(w: str): bool = all {
    windows.get(w).stream > 0, windows.get(w).life == Up,
    windows' = windows.setBy(w, x => { ...x, stream: 0 }),
    recent' = recent.union(Set(w)),
    hubStays, worldStays, ghostsStay, log' = log, old' = old, files' = files, saved' = saved,
    say(Nothing), most' = max(most, present),
  }

  /// address.rs beat().
  action beat(w: str): bool = {
    val x = windows.get(w)
    val ok = holds(x.address, w)
    all {
      x.life == Up, x.address != "",
      links' = if (not(ok)) links
        else if (links.keys().contains(x.address) and isOpen(links.get(x.address))) links
        else links.put(x.address, Beating(RETURN_GRACE)),
      recent' = if (ok) recent.union(Set(w)) else recent,
      say(if (ok) Accepted else Refused),
      records' = records, order' = order, owners' = owners, epoch' = epoch, back' = back,
      windows' = windows, old' = old, files' = files, saved' = saved, log' = log, worldStays, ghostsStay,
      most' = max(most, present),
    }
  }

  /// The process ends. The hub sees the end of its stream with `close`.
  def dead(w: str): str -> Window = windows.set(w, { life: Dead, address: "", stream: 0 })
  action kill(w: str): bool = all {
    windows.get(w).life == Up,
    windows' = dead(w), recent' = recent.exclude(Set(w)),
    hubStays, worldStays, ghostsStay, log' = log, old' = old, files' = files, saved' = saved,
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
      say(if (ok) Accepted else Refused),
      owners' = owners, epoch' = epoch, back' = back,
      old' = old, files' = files, saved' = saved, log' = log, worldStays, ghostsStay, most' = max(most, present),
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
  /// Two clients count on one address: one slept so long that the other one got it. Only the database can tell who has it.
  def twoCount: bool = ADDRESSES.exists(a =>
    WINDOWS.filter(w => windows.get(w).life == Up and windows.get(w).address == a).size() + (if (a == "a" and old != Gone) 1 else 0) > 1)
  /// The hub starts again (address.rs restore()), with its database or with a new one.
  action hubStarts(newDatabase: bool): bool = all {
    if (newDatabase) not(twoCount) else true,
    outages < MAX_OUTAGES, outages' = outages + 1, stranger' = stranger,
    if (newDatabase) all { records' = Map(), order' = [], owners' = Map(), log' = [], epoch' = epoch + 1 }
    else all { records' = records, order' = order, owners' = owners, log' = log, epoch' = epoch },
    links' = Map(), back' = RETURN_GRACE,
    windows' = windows.keys().mapBy(w => { ...windows.get(w), stream: 0 }),
    recent' = WINDOWS.filter(w => windows.get(w).life == Up and holds(windows.get(w).address, w)),
    old' = if (old == Known) Unseen else old,
    files' = files, saved' = saved, ghostsStay, say(Nothing), most' = max(most, present),
  }
  /// The heartbeat of an old client comes before the grace of a hub start ends.
  action tick: bool = all {
    old != Unseen or back > 1,
    back' = less(back), recent' = Set(),
    links' = links.keys().mapBy(a => match links.get(a) {
      | Open(ids) => Open(ids)
      | Beating(left) => if (left > 1) Beating(left - 1) else Closed(0)
      | Closed(left) => Closed(less(left))
    }),
    records' = records, order' = order, owners' = owners, epoch' = epoch, windows' = windows, old' = old, files' = files,
    saved' = saved, worldStays, ghostsStay, log' = log, say(Nothing), most' = max(most, present),
  }

  action step = any {
    nondet w = WINDOWS.oneOf()
    any {
      start(w),
      nondet name = PROPOSALS.get(w).filter(a => not(chance(a))).union(Set("")).oneOf()
      nondet heard = Set(true, false).oneOf()
      claim(w, name, heard),
      open(w), breaks(w), beat(w), kill(w), quit(w),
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
  /// A session has no more addresses than it had windows at one time, so a start takes an old one.
  val NoSpareAddress = records.keys().filter(a => records.get(a).id == { principal: "p", session: "s" }).size() <= most
  /// Of two free addresses, a start takes the one in use last.
  val LatestFirst = not(wrongChoice)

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
}
