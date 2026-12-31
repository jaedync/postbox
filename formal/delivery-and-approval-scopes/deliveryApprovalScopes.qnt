// e52118449dbd3f32b00ab27d7ade4a4062971c03. Paths start at crates/postbox-store/src/.
// Server = crates/postbox-server/src/, Core = crates/postbox-core/src/.
module deliveryApprovalScopes {
  type Fixture = Scope | Archive | Receipts | Combined | Legacy
  pure val CASES = Set(Scope, Archive, Receipts, Combined, Legacy)
  pure val FORMS = Set(1, 2) // creation order, including SQLite rowid ties
  pure val MAX_REV = 2
  pure val MAX_GATES = 2
  pure def limit(f: Fixture): int = if (f == Legacy) 3 else if (f == Receipts) 7 else 8
  pure def answerLimit(f: Fixture): int = if (f == Archive) 3 else 2
  pure val KEEP_BOTH = true // Each form keeps a receipt. The thread row mirrors the live form.
  pure val REVOKE_HIDDEN = true // F2: include a hidden parent in the withdrawal transaction
  pure val GUARD_TIES = true // F3: preserve pending on ambiguous legacy timestamps
  pure val CLEAR_APPROVAL_ON_REVISION = true // D3: clear prior human approval on any new artifact revision

  type Life = Absent | Active | Trashed
  type Phase = WaitingAgent | Working | Inbox
  type Stage = WaitingHuman | Sent | Delivered | PickedUp
  type Target = Current | Artifact | Answer | OldAnswer | OtherArtifact | OtherAnswer
  type Input = Yes | No | Omitted | Partial | PartialNo | UnboundYes | UnboundNo | UnboundOmitted
  type Consent = Positive | Negative | Incomplete
  type LegacyData = NoData | Accepted | Rejected | Malformed
  type Request = Earlier | Later | SameSecond
  type Result = Start | Published | Revised | Claimed | Asked | Approved | Declined | Answered
              | Unchanged | Withdrawn | Conflict | NotFound | HiddenForm | RestoredForm
              | HiddenThread | RestoredThread | Advanced | Same | Stale | Invalid | Missing
              | Marked | Ignored | Seeded | Migrated | Skipped | Observed | Worded
  type Form = { life: Life, rev: int, server: int, first: int }
  type Receipt = { id: int, server: int, stage: Stage, delivered: int, picked: int }
  type Gate = { phase: Phase, pending: bool, approved: bool, floor: int, id: int, rev: int }
  type World = {
    fixture: Fixture, forms: int -> Form, thread: Life, gate: Gate, seq: int, asks: int,
    row: Receipt, reserve: Receipt, data: LegacyData, request: Request, reply: bool
  }
  pure val EMPTY = { life: Absent, rev: 0, server: 0, first: 0 }
  pure val NONE = { id: 0, server: 0, stage: WaitingHuman, delivered: 0, picked: 0 }
  pure val CLOSED = { phase: WaitingAgent, pending: false, approved: false, floor: -1, id: 0, rev: 0 }
  // Independent edge monitors. They never enable operations or supply a database value.
  type Probe = Plain | Reopened | Superseded | RevisionCleared | OtherForm | HiddenOlder | Switched | Unbound | Omission | Stamped | OlderEdit | HiddenRevoke | RestoredRevoke | FormWaits
  type Checks = {
    probe: Probe, aimed: Target,
    fresh: bool, superseded: bool, trash: bool, opened: bool, scope: bool, consent: bool,
    closure: bool, withdrawal: bool, otherVersion: bool, rejected: bool, target: bool,
    advance: bool, pickup: bool, migration: bool, repeat: bool, revisionCleared: bool, words: bool
  }
  pure val OK = {
    probe: Plain, aimed: Current,
    fresh: true, superseded: true, trash: true, opened: true, scope: true, consent: true,
    closure: true, withdrawal: true, otherVersion: true, rejected: true, target: true,
    advance: true, pickup: true, migration: true, repeat: true, revisionCleared: true, words: true
  }
  var s: World
  var result: Result
  var view: Receipt
  var depth: int
  var check: Checks
  // Ghost history spans periods when a form is not visible.
  var peak: int -> Receipt
  var beforeAsk: Set[int]
  var owesRevoke: bool

  // delivery.rs:14-17,684-737,853-863. A hidden thread does not hide its artifacts from load_record.
  pure def live(w: World): int =
    if (w.forms.get(2).life == Active) 2 else if (w.forms.get(1).life == Active) 1 else 0
  pure def load(w: World): Receipt = {
    val id = live(w)
    val f = w.forms.get(id)
    val r = if (KEEP_BOTH and w.reserve.id == id) w.reserve else w.row
    if (id == 0) NONE
    else if (r.id == id and r.server == f.server) r
    else { ...NONE, id: id, server: f.server, stage: if (f.first > 0) Sent else WaitingHuman }
  }
  // delivery.rs:19-59,297-384,739-774. row mirrors form_deliveries. The pair
  // (row, reserve) represents the two keyed receipts, including a superseded version.
  pure def upsert(w: World, r: Receipt): World =
    { ...w, row: r, reserve: if (KEEP_BOTH and w.row.id != r.id) w.row else w.reserve }
  pure def rank(stage: Stage): int =
    if (stage == PickedUp) 3 else if (stage == Delivered) 2 else if (stage == Sent) 1 else 0
  pure def sameKey(a: Receipt, b: Receipt): bool = a.id == b.id and a.server == b.server
  pure def prior(a: Receipt, b: Receipt): bool = sameKey(a, b) and rank(a.stage) >= rank(b.stage)

  // lib.rs:458-492,1466-1504. One new thread, no other writer of answer IDs, two reserved form slots.
  action init = {
    nondet fixture = CASES.oneOf()
    all {
      s' = { fixture: fixture, forms: Set(0, 1, 2).mapBy(_ => EMPTY), thread: Active,
             gate: CLOSED, seq: 0, asks: 0, row: NONE, reserve: NONE,
             data: NoData, request: Earlier, reply: false },
      result' = Start, view' = NONE, depth' = 0, check' = OK,
      peak' = Set(0, 1, 2).mapBy(_ => NONE), beforeAsk' = Set(), owesRevoke' = false,
    }
  }

  // Server events.rs:1601-1738 and lib.rs:830-883. Nested writes join the outer transaction.
  action commit(w: World, out: Result, tests: Checks, revoke: bool): bool = {
    val v = load(w)
    val best = peak.get(v.id)
    val opened = out == Asked
    all {
      s' = w, result' = out, view' = v, check' = tests, depth' = depth + 1,
      peak' = if (prior(best, v)) peak else peak.set(v.id, v),
      beforeAsk' = if (opened) FORMS.filter(i => s.forms.get(i).first != 0)
                   else beforeAsk.filter(i => s.forms.get(i).rev == w.forms.get(i).rev),
      owesRevoke' = ((owesRevoke or revoke) and w.gate.approved),
    }
  }

  // delivery.rs:646-659. The edit can change the selected row only for the newest live form.
  pure def sync(w: World, id: int): World = {
    val v = load(w)
    if (v.id == id) upsert(w, v) else w
  }
  pure def editChecks(old: World, w: World, id: int, stage: Stage): Checks = {
    val top = id == 2 or w.forms.get(2).life != Active
    val v = load(w)
    { ...OK,
      fresh: not(top) or (v.id == id and v.server == w.forms.get(id).server and
                          v.stage == stage and v.delivered == 0 and v.picked == 0 and w.row == v),
      superseded: top or (w.row == old.row and v == load(old)) }
  }

  // artifacts/publish.rs:191-313,315-456,496-636. Server artifacts_api.rs:283-474.
  action publish(id: int): bool = {
    val f = s.forms.get(id)
    val newForm = f.life == Absent
    val saved = { life: Active, rev: f.rev + 1, server: if (newForm) 0 else f.server + 1, first: 0 }
    val cleared = CLEAR_APPROVAL_ON_REVISION and not(newForm) and not(s.gate.pending) and s.gate.approved
    val g = if (cleared) { ...s.gate, approved: false, id: 0, rev: 0 } else s.gate
    val w = sync({ ...s, forms: s.forms.set(id, saved), gate: g }, id)
    val edits = editChecks(s, w, id, WaitingHuman)
    val revCheck = newForm or not(w.gate.approved)
    val probe = if (cleared) RevisionCleared
                else if (not(newForm) and id != live(w)) OlderEdit else Plain
    all {
      s.thread == Active, f.life != Trashed, f.rev < MAX_REV,
      id == 1 or (s.fixture != Archive and s.forms.get(1).life != Absent),
      commit(w, if (newForm) Published else Revised,
        { ...edits, revisionCleared: revCheck, probe: probe }, false),
    }
  }

  // trash.rs:64-103,216-229,233-329,369-471. Server trash_api.rs:72-126,157-203.
  // delivery.rs:661-682. Only form visibility can switch the thread row.
  action changeTrash(id: int): bool = {
    val old = if (id == 0) s.thread else s.forms.get(id).life
    val hide = old == Active
    val newLife = if (hide) Trashed else Active
    val changed = { ...s.forms.get(id), life: newLife }
    val visible = if (id == 0) { ...s, thread: newLife } else { ...s, forms: s.forms.set(id, changed) }
    val v = load(visible)
    val project = id != 0 and v.id != 0
    val w = if (project) upsert(visible, v) else visible
    val preserved = if (not(project)) w.row == s.row and w.reserve == s.reserve
      else w.row == v and (if (s.row.id == v.id) w.reserve == s.reserve else w.reserve == s.row)
    val probe = if (view.id == 1 and id == 2 and not(hide)) Switched
      else if (id == 0 and not(hide) and check.probe == HiddenRevoke) RestoredRevoke else Plain
    val out = if (id == 0) (if (hide) HiddenThread else RestoredThread)
              else if (hide) HiddenForm else RestoredForm
    val actual = if (id == 0) w.thread else w.forms.get(id).life
    all {
      old != Absent,
      commit(w, out, { ...OK, trash: actual == (if (old == Active) Trashed else Active) and
                         preserved and w.gate == s.gate, probe: probe }, false),
    }
  }

  // delivery.rs:216-295. A direct pickup from Sent does not synthesize a delivery agent.
  pure def advance(r: Receipt, stage: Stage, who: int): Receipt =
    if (stage == Delivered and r.stage == Sent) { ...r, stage: Delivered, delivered: who }
    else if (stage == PickedUp and (r.stage == Sent or r.stage == Delivered))
      { ...r, stage: PickedUp, picked: who }
    else r
  pure def mark(w: World, r: Receipt, stage: Stage, who: int): World = {
    val after = advance(r, stage, who)
    if (after.stage != r.stage) upsert(w, after) else w
  }
  // Core machine.rs:303-486. Server lib.rs:1034-1224. A claim also marks the current delivery.
  action claim = {
    val w = mark({ ...s, gate: { ...s.gate, phase: Working } }, view, PickedUp, 1)
    all {
      s.thread == Active, s.gate.phase == WaitingAgent, s.asks < MAX_GATES,
      commit(w, Claimed, { ...OK, advance: rank(load(w).stage) ==
        (if (view.stage == WaitingHuman) 0 else 3) }, false),
    }
  }
  // Core machine.rs:303-486, lib.rs:1506-1599 and delivery.rs:61-74. Ask resets the whole scope.
  action ask = {
    val g = { ...CLOSED, phase: Inbox, pending: true, floor: s.seq }
    val w = { ...s, gate: g, asks: s.asks + 1 }
    all {
      s.thread == Active, s.gate.phase == Working,
      commit(w, Asked, { ...OK, opened: g.pending and not(g.approved) and g.id == 0 and
                                       g.rev == 0 and g.floor == s.seq }, false),
    }
  }

  // delivery.rs:386-438. crates/postbox-artifacts/src/form.rs:221-264. One required text field and two optional confirms. Either false wins.
  pure def consent(a: Input): Consent =
    if (Set(No, PartialNo, UnboundNo).contains(a)) Negative
    else if (Set(Yes, UnboundYes).contains(a)) Positive else Incomplete
  pure def bound(a: Input): bool = not(Set(UnboundYes, UnboundNo, UnboundOmitted).contains(a))
  // delivery.rs:782-817. The minimum answer ID of this revision suffices for the EXISTS query.
  pure def inScope(w: World, id: int): bool = {
    val floor = if (w.gate.floor < 0) w.seq - 1 else w.gate.floor
    val first = w.forms.get(id).first
    live(w) == id and not(first < w.seq and first <= floor)
  }
  // Server artifacts_api.rs:850-1114, Core machine.rs:303-486, lib.rs:1506-1599 and delivery.rs:819-851.
  // The stamp remains historical after withdrawal. The next ask clears it.
  pure def decide(w: World, id: int, a: Input): Result = {
    val g = w.gate
    val c = consent(a)
    val here = w.thread == Active
    val matches = g.id == id and g.rev == w.forms.get(id).rev
    if (here and g.pending and inScope(w, id)) {
      if (bound(a) and c == Positive) Approved else if (c == Negative) Declined else Answered
    } else if ((here or REVOKE_HIDDEN) and not(g.pending) and g.approved and c != Positive and matches)
      Withdrawn
    else Unchanged
  }
  pure def effect(g: Gate, id: int, rev: int, d: Result): Gate =
    if (d == Approved) { ...g, phase: WaitingAgent, pending: false, approved: true, id: id, rev: rev }
    else if (d == Answered or d == Declined) { ...g, phase: WaitingAgent, pending: false }
    else if (d == Withdrawn) { ...g, approved: false }
    else g

  // artifacts/forms.rs:69-169. Server artifacts_api.rs:850-1114. One commit per HTTP submission.
  action answer(id: int, a: Input): bool = {
    val f = s.forms.get(id)
    val seq = s.seq + 1
    val saved = { ...f, server: f.server + 1, first: if (f.first == 0) seq else f.first }
    val written = sync({ ...s, seq: seq, forms: s.forms.set(id, saved) }, id)
    val d = decide(written, id, a)
    val g = effect(s.gate, id, f.rev, d)
    val w = { ...written, gate: g }
    val eligible = s.thread == Active and view.id == id and not(beforeAsk.contains(id))
    val closes = s.gate.pending and eligible
    val grants = closes and a == Yes
    val same = s.gate.id == id and s.gate.rev == f.rev
    val revoke = s.gate.approved and same and a != Yes and a != UnboundYes
    val expectNo = a == No or a == PartialNo or a == UnboundNo
    val probe = if (d == Answered and a == Partial) Omission
      else if (d == Answered and a == UnboundYes) Unbound
      else if (s.thread != Active) (if (d == Withdrawn) HiddenRevoke else Plain)
      else if (s.gate.pending and view.id != id and not(beforeAsk.contains(id))) Superseded
      else if (s.gate.pending and view.id == id and beforeAsk.contains(id)) Reopened
      else if (s.gate.approved and a == No and s.gate.id != id and f.rev == s.gate.rev) OtherForm
      else if (d == Withdrawn and view.id != id) HiddenOlder
      else if (d == Approved and f.rev == 2) Stamped else Plain
    val tests = { ...editChecks(s, w, id, Sent), probe: probe,
      scope: not(s.gate.pending and not(eligible)) or (g == s.gate and d == Unchanged),
      consent: (g.approved and not(s.gate.approved)) == grants and (d == Approved) == grants and
               (not(grants) or (g.id == id and g.rev == f.rev)),
      closure: not(closes) or (not(g.pending) and g.phase == WaitingAgent and ((d == Declined) == expectNo)),
      withdrawal: not(revoke and s.thread == Active) or (d == Withdrawn and not(g.approved)),
      otherVersion: s.gate.pending or revoke or (g == s.gate and d == Unchanged) }
    all {
      f.life == Active, s.seq < answerLimit(s.fixture),
      commit(w, d, tests, revoke),
    }
  }
  // questions.rs, answer_in_words. Store notifications.rs, prepare_notifications. Server lib.rs, post_message.
  // A person writes in a thread that asks. The post closes a question in words. It is not consent, and a form that
  // waits keeps its question.
  pure def formWaits(w: World): bool = load(w).id != 0 and load(w).stage == WaitingHuman
  action words = {
    val closes = not(formWaits(s))
    val g = if (closes) { ...s.gate, phase: WaitingAgent, pending: false } else s.gate
    // Independent of the receipts: the newest active form has no answer on its current revision.
    val top = if (s.forms.get(2).life == Active) 2 else 1
    val open = s.forms.get(top).life == Active and s.forms.get(top).first == 0
    all {
      s.thread == Active, s.gate.pending,
      commit({ ...s, gate: g }, if (closes) Worded else Unchanged,
        { ...OK, probe: if (closes) Plain else FormWaits,
          words: if (open) g == s.gate else (not(g.pending) and g.phase == WaitingAgent and not(g.approved) and g.id == 0) }, false),
    }
  }
  // artifacts/forms.rs:69-169. Reject writes to trash and obsolete client versions before any change.
  action reject(id: int, staleRev: bool): bool = {
    val f = s.forms.get(id)
    val expectedRev = if (staleRev) f.rev - 1 else f.rev
    val expectedServer = if (staleRev) f.server else f.server - 1
    val out = if (f.life == Trashed) NotFound
              else if (expectedRev != f.rev or expectedServer != f.server) Conflict else Unchanged
    all {
      f.life != Absent, f.life == Trashed or (if (staleRev) f.rev > 1 else f.server > 0),
      commit(s, out, { ...OK, rejected: out == (if (f.life == Trashed) NotFound else Conflict) }, false),
    }
  }
  // delivery.rs:160-182,928-996. Server password_auth.rs:910-1026 and lib.rs:749-779.
  // OtherAnswer uses the same server revision on a different artifact. OldAnswer uses server_rev - 1.
  pure def ackResult(w: World, r: Receipt, t: Target, stage: Stage): Result = {
    val rightId = t != OtherArtifact and t != OtherAnswer
    val rightRev = t != OldAnswer
    val versioned = Set(Answer, OtherAnswer, OldAnswer).contains(t)
    if (w.thread == Trashed) Missing
    else if (r.id == 0) (if (versioned) Stale else Invalid)
    else if (not(rightId and rightRev)) Stale
    else if (r.stage == WaitingHuman) Invalid
    else if (advance(r, stage, 1).stage == r.stage) Same else Advanced
  }
  pure def ackCheck(w: World, v: Receipt, t: Target, stage: Stage, who: int, out: Result, auto: bool): Checks = {
    val valid = Set(Current, Artifact, Answer).contains(t)
    val accept = v.id != 0 and valid and v.stage != WaitingHuman
    val changed = accept and rank(stage) > rank(v.stage)
    val expected = if (auto) (if (changed) Advanced else Same)
                   else if (w.thread != Active) Missing
                   else if (v.id == 0) (if (t == Answer) Stale else Invalid)
                   else if (not(valid)) Stale else if (not(accept)) Invalid
                   else if (changed) Advanced else Same
    val after = load(w)
    val want = if (expected != Advanced) v
               else if (stage == PickedUp) { ...v, stage: PickedUp, picked: who }
               else { ...v, stage: Delivered, delivered: who }
    { ...OK, aimed: t, target: out == expected, advance: after == want,
      pickup: v.stage != PickedUp or after == v }
  }
  action ack(t: Target, stage: Stage, who: int): bool = {
    val out = ackResult(s, view, t, stage)
    val w = if (out == Advanced or out == Same) upsert(s, advance(view, stage, who)) else s
    commit(w, out, ackCheck(w, view, t, stage, who, out, false), false)
  }
  // delivery.rs:865-926. Automatic marks return None on stale, missing and redundant updates.
  action autoMark(t: Target): bool = {
    val stage = if (t == Current) PickedUp else Delivered
    val w = if (t == OldAnswer) s else mark(s, view, stage, 2)
    val out = if (load(w).stage != view.stage) Advanced else Same
    commit(w, if (out == Advanced) Marked else Ignored, ackCheck(w, view, t, stage, 2, out, true), false)
  }

  // Legacy test database: delivery.rs:1201-1248. SameSecond inserts the ask AFTER the answer.
  action seedLegacy(data: LegacyData, request: Request, reply: bool): bool = {
    val f = { life: Active, rev: 1, server: 1, first: 1 }
    val g = { ...CLOSED, phase: Inbox, pending: true }
    val w = { ...s, data: data, request: request, reply: reply, gate: g, forms: s.forms.set(1, f), seq: 1 }
    all { s.data == NoData, commit(w, Seeded, OK, false) }
  }
  // delivery.rs:466-644. One eligible human answer. The immediate transaction
  // rechecks row absence. A reply at the answer timestamp counts as pickup.
  action backfill = {
    val later = s.request == Later or (GUARD_TIES and s.request == SameSecond)
    val close = s.data == Accepted and not(later)
    val g = if (close) CLOSED else s.gate
    val r = if (s.reply) advance(view, PickedUp, 1) else view
    val needed = s.row.id == 0
    val w = if (needed) upsert({ ...s, gate: g }, r) else s
    val out = if (needed) Migrated else Skipped
    val expectOpen = s.data != Accepted or s.request == Later
    val tests = { ...OK,
      migration: not(w.gate.approved) and (not(expectOpen) or w.gate.pending) and
                 (s.data != Accepted or s.request != Earlier or not(w.gate.pending)) and
                 w.row.id == 1 and w.row.server == 1 and
                 w.row.stage == (if (s.reply) PickedUp else Sent) and w.row.picked == (if (s.reply) 1 else 0),
      repeat: if (s.row.id == 0) out == Migrated else (out == Skipped and w == s) }
    all { s.data != NoData, commit(w, out, tests, false) }
  }

  val inputs = if (s.fixture == Receipts) Set(Yes) else if (s.fixture == Combined) Set(Yes, No)
               else Set(Yes, No, Omitted, Partial, PartialNo, UnboundYes, UnboundNo, UnboundOmitted)
  val slots = if (s.fixture == Archive) Set(1) else FORMS
  val trashIds = if (s.fixture == Archive) Set(0) else if (s.fixture == Combined) Set(2) else FORMS
  val targets = if (view.id == 0) Set(Current, Artifact, Answer)
                else Set(Current, Artifact, Answer)
                  .union(if (view.server > 0) Set(OldAnswer) else Set())
                  .union(if (s.forms.get(2).life != Absent) Set(OtherArtifact, OtherAnswer) else Set())
  val autoTargets = if (view.server > 0) Set(Current, Answer, OldAnswer) else Set(Current, Answer)
  val ackEnabled = s.fixture == Receipts or s.fixture == Combined or (s.fixture == Archive and s.thread == Trashed)
  // Read the final state at the bound (delivery.rs:776-780). Keep every terminal path nonblocking.
  action inspect = all { depth == limit(s.fixture), s' = s, view' = view, depth' = depth,
    peak' = peak, beforeAsk' = beforeAsk, owesRevoke' = owesRevoke, result' = Observed, check' = OK }
  action step = any {
    inspect,
    all { depth < limit(s.fixture), s.fixture == Legacy, any {
      nondet data = Set(Accepted, Rejected, Malformed).oneOf()
      nondet request = Set(Earlier, Later, SameSecond).oneOf()
      nondet reply = Set(true, false).oneOf()
      seedLegacy(data, request, reply),
      backfill,
    } },
    all { depth < limit(s.fixture), s.fixture != Legacy, any {
      nondet pubId = slots.oneOf()
      publish(pubId),
      nondet trashId = trashIds.oneOf()
      changeTrash(trashId),
      all { s.fixture != Receipts, any { claim, ask, words } },
      nondet form = slots.oneOf()
      nondet input = inputs.oneOf()
      answer(form, input),
      all { s.fixture == Receipts,
        nondet badId = FORMS.oneOf()
        nondet oldRevision = Set(true, false).oneOf()
        reject(badId, oldRevision) },
      all { ackEnabled, s.forms.get(1).life != Absent,
        nondet target = (if (s.fixture == Receipts) targets else Set(Current)).oneOf()
        nondet stage = Set(Delivered, PickedUp).oneOf()
        nondet who = (if (s.fixture == Receipts) Set(1, 2) else Set(2)).oneOf()
        ack(target, stage, who) },
      all { s.fixture == Receipts, s.forms.get(1).life != Absent,
        nondet automatic = autoTargets.oneOf()
        autoMark(automatic) },
    } },
  }

  // Independent oracle: choose the maximum active creation index, not the row in form_deliveries.
  val liveOrder = (view.id == 0) == FORMS.forall(i => s.forms.get(i).life != Active) and
    (view.id == 0 or s.forms.get(view.id).life == Active) and
    FORMS.forall(i => s.forms.get(i).life != Active or i <= view.id)
  val exactVersion = view.server == s.forms.get(view.id).server and
    ((view.stage == WaitingHuman) == (s.forms.get(view.id).first == 0)) and check.fresh
  val oldFormIsolated = check.superseded
  val trashPreservesScope = check.trash
  val freshGate = check.opened and (s.gate.pending == (s.gate.phase == Inbox)) and
    (not(s.gate.pending) or (not(s.gate.approved) and s.gate.id == 0))
  val scopeSound = check.scope
  val explicitConsent = check.consent and (not(s.gate.approved) or
    (s.gate.id != 0 and s.gate.rev >= 1 and s.gate.rev <= s.forms.get(s.gate.id).rev))
  val decisionComplete = check.closure
  val matchingWithdrawal = check.withdrawal
  val unrelatedConsentStable = check.otherVersion
  val staleWriteRefused = check.rejected
  val ackTargetExact = check.target
  val monotoneAck = check.advance
  val pickupLocked = check.pickup and ((view.stage == PickedUp) == (view.picked != 0))
  val legacyFailClosed = check.migration
  val backfillOnce = check.repeat
  val stageAcrossSwitch = rank(view.stage) >= rank(peak.get(view.id).stage)
  val pickupAcrossSwitch = peak.get(view.id).picked == 0 or view == peak.get(view.id)
  val withdrawalAfterRestore = s.thread == Trashed or not(owesRevoke)
  val sameSecondReask = s.request != SameSecond or s.gate.pending
  val revisionClearsApproval = check.revisionCleared and
    (not(s.gate.approved) or s.gate.rev == s.forms.get(s.gate.id).rev)

  val wordsClose = check.words

  // Negated reachability goals. Rust checks the last edge of each named walk.
  val witnessRevise = result != Revised
  val witnessClaim = result != Claimed
  val witnessAsk = result != Asked
  val witnessBound = result != Approved
  val witnessDecline = result != Declined
  val witnessIncomplete = check.probe != Omission
  val witnessUnbound = check.probe != Unbound
  val witnessWithdrawal = result != Withdrawn
  val witnessReask = not(check.probe == Reopened and s.asks == 2)
  val witnessSuperseded = check.probe != Superseded
  val witnessRevisionClearsApproval = check.probe != RevisionCleared
  val witnessOtherForm = check.probe != OtherForm
  val witnessOlderWithdrawal = check.probe != HiddenOlder
  val witnessStamp = check.probe != Stamped
  val witnessSwitchBack = check.probe != Switched
  val witnessPickupReturn = not(result == HiddenForm and view.id == 1 and view.picked != 0)
  val witnessHiddenEdit = not(check.probe == RestoredRevoke and not(s.gate.approved))
  val witnessHiddenAck = result != Missing
  val witnessStale = not(result == Stale and check.aimed == OldAnswer)
  val witnessOtherAnswer = not(result == Stale and check.aimed == OtherAnswer)
  val witnessAnswerAck = not(result == Advanced and check.aimed == Answer)
  val witnessArtifactAck = not(result == Advanced and check.aimed == Artifact)
  val witnessWaiting = not(result == Invalid and view.id != 0)
  val witnessConflict = result != Conflict
  val witnessTrashReject = result != NotFound
  val witnessDelivered = not(result == Advanced and view.stage == Delivered)
  val witnessDirectPickup = not(result == Advanced and view.stage == PickedUp and view.delivered == 0)
  val witnessBothAgents = not(view.stage == PickedUp and view.delivered > 0 and view.picked != view.delivered)
  val witnessAuto = result != Marked
  val witnessRetry = not(result == Same and view.stage == PickedUp)
  val witnessAutomaticStale = not(result == Ignored and view.stage == Sent)
  val witnessInspect = result != Observed
  val witnessBackfill = result != Skipped
  val witnessLegacyDecline = not(result == Migrated and s.data == Rejected)
  val witnessLegacyLater = not(result == Migrated and s.request == Later and s.data == Accepted)
  val witnessLegacyTie = not(result == Migrated and s.request == SameSecond and s.data == Accepted and s.gate.pending)
  val witnessOldWrite = check.probe != OlderEdit
  val witnessRestoredPickup = not(check.probe == Switched and view.picked != 0)
  val witnessEqualVersions = not(view.id == 2 and view.stage == Sent and s.reserve.id == 1 and
    s.reserve.server == view.server and s.reserve.picked != 0)
  val witnessWords = result != Worded
  val witnessWordsFormWaits = check.probe != FormWaits
  val witnessLegacyMalformed = not(result == Migrated and s.data == Malformed and s.request == Earlier)
}
