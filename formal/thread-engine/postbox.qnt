// One thread, with the clock relative to the time of the initial post.
// Rust line numbers below refer to crates/postbox-core/src/machine.rs.
module postbox {
  pure val AGENTS = Set("a1", "a2")
  pure val TARGETS = Set("a1", "a2", "any")
  pure val OPENINGS = TARGETS.union(Set("inbox"))
  pure val LEASE_TTL = 2
  // Enough for one renewal, expiry, a second claim and its expiry.
  pure val MAX_CLOCK = 5
  pure val MAX_HOPS = 2
  pure val MAX_WAKES = 3

  // Principal:14-31. Only Human and Agent have commands here. A clock tick
  // is internal, not a principal. An agent id never confers human authority.
  type Actor = Human | Agent(str) | Timer
  pure val AUTHORS = Set(Human).union(AGENTS.map(a => Agent(a)))
  type Phase = Inbox | Working | WaitingAgent | Snoozed | Settled
  type Mode = Wake | Digest | Silent
  type Answer = Accept | Decline
  pure val SUB_MODES = Set(Wake, Digest, Silent)

  // ThreadState:61-67, ApprovalState:80-84 and ThreadRecord:106-114.
  // Keep the phase payloads separate to detect a stale owner, lease or timer.
  type Thread = {
    phase: Phase, owner: str, target: str, lease_until: int, wake_at: int,
    approval_pending: bool, approved_by: str, hop_count: int,
    subs: str -> Mode, wakes: str -> int, digests: str -> int, clock: int
  }
  var rec: Thread
  // Rust returns either a record to commit or an error. A rejected attempt
  // cannot produce deliveries or a new record (machine.rs:211-233,303-486).
  type Reply = Applied | NotClaimable | NotActiveOwner | ApprovalPending | InvalidState
  var reply: Reply

  // One-step observations, not extra product state. A check compares the
  // proposed record with the old one, before the single atomic assignment.
  type Event = Ordinary | Posted | Claim | Settle | Answered(Answer) | Expired | Woke
             | Downgraded | Asked | Extended | Reclaimed | AnsweredUnderLease
             | Approved | PlainAnswer | Revoked | RevisionCleared
  var observation: Event
  var bad_claim: bool
  var changed_others_lease: bool
  var changed_on_post: bool
  var changed_on_error: bool
  var self_wake: bool
  var bad_approval: bool
  var changed_retry: bool
  var lost_answer: bool

  // POST /api/threads: crates/postbox-server/src/lib.rs:757-766 and
  // crates/postbox-store/src/lib.rs:249-256. ThreadRecord::new:117-138.
  action createThread(opening: str): bool = all {
    rec' = {
      phase: if (opening == "inbox") Inbox else WaitingAgent,
      target: if (opening == "inbox") "" else opening,
      owner: "", lease_until: 0, wake_at: 0,
      approval_pending: false, approved_by: "", hop_count: 0,
      subs: AGENTS.mapBy(_ => Wake), wakes: AGENTS.mapBy(_ => 0),
      digests: AGENTS.mapBy(_ => 0), clock: 0,
    },
    reply' = Applied,
    observation' = Ordinary,
    bad_claim' = false,
    changed_others_lease' = false,
    changed_on_post' = false,
    changed_on_error' = false,
    self_wake' = false,
    bad_approval' = false,
    changed_retry' = false,
    lost_answer' = false,
  }
  action init = {
    nondet opening = OPENINGS.oneOf()
    createThread(opening)
  }

  // crates/postbox-server/src/artifacts_api.rs:511-643. One current,
  // in-scope form revision. Decline also represents a plain, non-consenting answer.
  pure def answerOK(old: Thread, after: Thread, answer: Answer): bool = {
    val consent = answer == Accept and old.approval_pending
    val stamp = if (consent) "human" else if (answer == Decline) "" else old.approved_by
    val working_decline = old.phase == Working and old.approval_pending and answer == Decline
    val routed = all {
      after.phase == WaitingAgent and after.target == "any" and after.hop_count == 0,
      AGENTS.forall(a => {
        val wake = old.subs.get(a) == Wake and old.wakes.get(a) < MAX_WAKES
        val digest = old.subs.get(a) == Digest and old.digests.get(a) < MAX_WAKES
        after.wakes.get(a) == old.wakes.get(a) + (if (wake) 1 else 0) and
        after.digests.get(a) == old.digests.get(a) + (if (digest) 1 else 0)
      }),
    }
    all {
      not(after.approval_pending) and after.approved_by == stamp,
      if (working_decline or (old.phase != Inbox and not(old.approval_pending)))
        after == { ...old, approval_pending: false, approved_by: stamp }
      else routed,
    }
  }

  // apply:303-486. Err returns no outcome, so the store has nothing to commit
  // (crates/postbox-store/src/lib.rs:721-744). Even an unchanged Ok on retry
  // would produce another write and state event.
  action attempt(after: Thread, actor: Actor, event: Event, result: Reply): bool = all {
    rec' = after,
    reply' = result,
    changed_on_error' = (result != Applied and after != rec),
    changed_on_post' = (event == Posted and (result != Applied or after != rec)),
    changed_others_lease' = match actor {
      | Agent(a) => rec.phase == Working and rec.owner != a and
        (after.phase != Working or after.owner != rec.owner or after.lease_until != rec.lease_until)
      | _ => false
    },
    // Retain only the witness information. Never split equivalent states by
    // their full event history. The checks below always see the actual event.
    observation' = match event {
      | Answered(answer) =>
        if (rec.phase == Inbox and rec.approval_pending) event
        else if (rec.phase == Working and rec.approval_pending and answer == Accept) AnsweredUnderLease
        else Ordinary
      | Asked => if (rec.approved_by == "human") Asked else Ordinary
      | Posted => if (rec.approval_pending) Posted else Ordinary
      | Claim => if (result == Applied and observation == Expired) Reclaimed else Ordinary
      | Approved => Ordinary
      | PlainAnswer => if (rec.phase == Inbox) PlainAnswer else Ordinary
      | Revoked => if (rec.phase == Settled) Revoked else Ordinary
      | RevisionCleared => RevisionCleared
      | Settle => Ordinary
      | _ => event
    },
    bad_claim' = (event == Claim and result == Applied and
      (rec.phase != WaitingAgent or after.phase != Working or actor != Agent(after.owner) or
        (rec.target != "any" and rec.target != after.owner))),
    self_wake' = match actor {
      | Agent(a) => after.wakes.get(a) > rec.wakes.get(a)
      | _ => false
    },
    bad_approval' = any {
      rec.approval_pending and not(after.approval_pending) and actor != Human,
      rec.approved_by != after.approved_by and after.approved_by == "human" and
        (actor != Human or not(rec.approval_pending) or not(event == Approved or event == Answered(Accept))),
      rec.approved_by == "human" and after.approved_by != "human" and
        not(event == Asked or event == Revoked or event == RevisionCleared or event == Answered(Decline)),
      event == Approved and (after.approved_by != "human" or after.phase != Settled),
      (event == PlainAnswer or event == Revoked or event == RevisionCleared) and
        after != { ...rec, approval_pending: false, approved_by: "" },
      event == Asked and (after.phase != Inbox or not(after.approval_pending)),
    },
    changed_retry' = (event == Settle and rec.phase == Settled and
      (after != rec or result != (if (actor == Human) InvalidState else NotActiveOwner))),
    lost_answer' = match event {
      | Answered(answer) => not(answerOK(rec, after, answer))
      | _ => false
    },
  }

  // A successful apply:485 supplies a new record, including on a no-op ack.
  action update(after: Thread, actor: Actor, event: Event): bool =
    attempt(after, actor, event, Applied)

  // thread post: crates/postbox-cli/src/main.rs:842-853,
  // crates/postbox-store/src/lib.rs:747-793. Append a message, not a command.
  // Messages, reads, delivery tracking and the reply event are outside rec.
  action post(author: Actor): bool = update(rec, author, Posted)

  // SetSubscription:312-316. Both agents already have counter entries.
  action setSub(a: str, mode: Mode): bool = all {
    rec.subs.get(a) != mode,
    update({ ...rec, subs: rec.subs.set(a, mode) }, Agent(a), Ordinary),
  }

  // AgentClaim:317-331. Both contenders can try first; only the matching
  // one can leave WaitingAgent. The lease deadline must fit the clock bound.
  action agentClaim(a: str): bool = all {
    rec.phase == WaitingAgent or rec.phase == Working,
    LEASE_TTL > 0 and rec.clock + LEASE_TTL <= MAX_CLOCK,
    if (rec.phase == WaitingAgent and (rec.target == "any" or rec.target == a))
      update({ ...rec, phase: Working, owner: a, target: "",
               lease_until: rec.clock + LEASE_TTL }, Agent(a), Claim)
    else attempt(rec, Agent(a), Claim, NotClaimable),
  }

  // AgentRenew:332-347. A same-deadline renewal is a stutter.
  action agentRenew(a: str): bool = all {
    rec.phase == Working and rec.owner == a and rec.clock < rec.lease_until,
    rec.clock + LEASE_TTL <= MAX_CLOCK,
    rec.clock + LEASE_TTL >= rec.lease_until,
    update({ ...rec, lease_until: rec.clock + LEASE_TTL }, Agent(a),
           if (rec.clock + LEASE_TTL > rec.lease_until) Extended else Ordinary),
  }

  // dispatch_deliveries:244-300. Human routes reset hops. A digest is still
  // emitted at saturation; its counter stops at MAX_WAKES.
  pure def handoff(old: Thread, sender: Actor, dest: str): Thread = {
    val human = sender == Human
    val can_wake_hop = human or old.hop_count < MAX_HOPS
    val peers = AGENTS.filter(p => sender != Agent(p) and (dest == "any" or dest == p))
    val woke = peers.filter(p => old.subs.get(p) == Wake and can_wake_hop and old.wakes.get(p) < MAX_WAKES)
    val digested = peers.filter(p => old.subs.get(p) == Digest or (old.subs.get(p) == Wake and not(can_wake_hop)))
    {
      ...old, phase: WaitingAgent, target: dest, owner: "", lease_until: 0, wake_at: 0,
      hop_count: if (human) 0 else if (woke != Set()) old.hop_count + 1 else old.hop_count,
      wakes: AGENTS.mapBy(p => if (woke.contains(p)) old.wakes.get(p) + 1 else old.wakes.get(p)),
      digests: AGENTS.mapBy(p => if (digested.contains(p) and old.digests.get(p) < MAX_WAKES)
                                  old.digests.get(p) + 1 else old.digests.get(p)),
    }
  }

  // AgentHandoff:348-366.
  action agentHandoff(a: str, dest: str): bool = all {
    rec.phase == Working and rec.owner == a,
    update(handoff(rec, Agent(a), dest), Agent(a),
      if (rec.hop_count == MAX_HOPS and AGENTS.exists(p =>
        p != a and (dest == "any" or dest == p) and rec.subs.get(p) == Wake)) Downgraded else Ordinary),
  }

  // AgentAskHuman:367-381. A previous answer does not apply to this gate.
  action agentAskHuman(a: str): bool = all {
    rec.phase == Working and rec.owner == a,
    update({ ...rec, phase: Inbox, owner: "", lease_until: 0,
             approval_pending: true, approved_by: "" }, Agent(a), Asked),
  }

  // AgentSettle:382-394, including the gate refusal and a repeated command.
  action agentSettle(a: str): bool = all {
    (rec.phase == Working and rec.owner == a) or rec.phase == Settled,
    if (rec.phase == Settled) attempt(rec, Agent(a), Settle, NotActiveOwner)
    else if (rec.approval_pending) attempt(rec, Agent(a), Settle, ApprovalPending)
    else update({ ...rec, phase: Settled, owner: "", lease_until: 0 }, Agent(a), Settle),
  }

  // AgentAck:395-397. No deliveries and no change to the record.
  action agentAck(a: str): bool = update(rec, Agent(a), Ordinary)

  // HumanApprove:398-407 and HumanSettle:453-462.
  pure def humanClose(old: Thread): Thread = {
    ...old, phase: Settled, owner: "", target: "", lease_until: 0, wake_at: 0,
    approval_pending: false, approved_by: old.approved_by,
    hop_count: 0,
  }
  action humanApprove: bool = all {
    rec.approval_pending,
    update({ ...humanClose(rec), approved_by: "human" }, Human, Approved),
  }

  // HumanAnswer:426-433, HumanRevoke:434-440, and ClearApproval:441-446 change only the gate, never the current lease.
  action humanAnswer: bool = all {
    rec.approval_pending,
    update({ ...rec, approval_pending: false, approved_by: "" }, Human, PlainAnswer),
  }
  action humanRevoke: bool = all {
    not(rec.approval_pending) and rec.approved_by == "human",
    update({ ...rec, approved_by: "" }, Human, Revoked),
  }
  action clearApproval(actor: Actor): bool = all {
    not(rec.approval_pending) and rec.approved_by == "human",
    update({ ...rec, approved_by: "" }, actor, RevisionCleared),
  }

  // HumanHandoff:423-436.
  action humanHandoff(dest: str): bool = all {
    rec.phase != Working,
    update(handoff(rec, Human, dest), Human, Ordinary),
  }

  // HumanSnooze:437-452.
  action humanSnooze: bool = all {
    rec.phase == Inbox or rec.phase == WaitingAgent,
    rec.clock + 1 <= MAX_CLOCK,
    update({ ...rec, phase: Snoozed, target: "", wake_at: rec.clock + 1 }, Human, Ordinary),
  }

  // HumanSettle:453-462. On retry the caller must not commit an outcome.
  action humanSettle: bool =
    if (rec.phase == Settled) attempt(rec, Human, Settle, InvalidState)
    else update(humanClose(rec), Human, Settle)

  // artifacts_api.rs:511-643, post_answers: HumanHandoff refuses a live owner. HumanApprove first
  // settles the thread, while HumanAnswer preserves an existing owner.
  action formAnswered(answer: Answer): bool = {
    val consent = answer == Accept and rec.approval_pending
    val decided = if (consent) { ...humanClose(rec), approved_by: "human" }
                  else if (answer == Decline) { ...rec, approval_pending: false, approved_by: "" }
                  else rec
    val route = (rec.phase == Inbox or rec.approval_pending) and decided.phase != Working
    update(if (route) handoff(decided, Human, "any") else decided, Human, Answered(answer))
  }

  // Tick:463-484. Expiry and wake run exactly at the deadline.
  action tick: bool = {
    val now = rec.clock + 1
    val expired = rec.phase == Working and now >= rec.lease_until
    val woke = rec.phase == Snoozed and now >= rec.wake_at
    all {
      now <= MAX_CLOCK,
      update({ ...rec, clock: now,
               phase: if (expired) WaitingAgent else if (woke) Inbox else rec.phase,
               owner: if (expired) "" else rec.owner,
               target: if (expired) "any" else rec.target,
               lease_until: if (expired) 0 else rec.lease_until,
               wake_at: if (woke) 0 else rec.wake_at },
             Timer, if (expired) Expired else if (woke) Woke else Ordinary),
    }
  }

  // Commands of apply:311-484 and the composition above.
  action step = any {
    nondet author = AUTHORS.oneOf()
    post(author),
    nondet a = AGENTS.oneOf()
    nondet m = SUB_MODES.oneOf()
    setSub(a, m),
    nondet a = AGENTS.oneOf()
    agentClaim(a),
    nondet a = AGENTS.oneOf()
    agentRenew(a),
    nondet a = AGENTS.oneOf()
    nondet t = TARGETS.oneOf()
    agentHandoff(a, t),
    nondet a = AGENTS.oneOf()
    agentAskHuman(a),
    nondet a = AGENTS.oneOf()
    agentSettle(a),
    nondet a = AGENTS.oneOf()
    agentAck(a),
    humanApprove,
    humanAnswer,
    humanRevoke,
    nondet author = AUTHORS.oneOf()
    clearApproval(author),
    nondet t = TARGETS.oneOf()
    humanHandoff(t),
    humanSnooze,
    humanSettle,
    nondet answer = Set(Accept, Decline).oneOf()
    formAnswered(answer),
    tick,
  }

  val claimExclusivity = all {
    not(bad_claim),
    not(changed_others_lease),
    rec.phase == Working implies (AGENTS.contains(rec.owner) and rec.lease_until > rec.clock),
    rec.phase != Working implies (rec.owner == "" and rec.lease_until == 0),
  }
  val humanAuthorityOnly = all {
    not(bad_approval),
    rec.approved_by == "" or rec.approved_by == "human",
    rec.approval_pending implies rec.approved_by == "",
    rec.phase == Settled implies not(rec.approval_pending),
  }
  val antiStormBounded = all {
    not(self_wake),
    rec.hop_count <= MAX_HOPS,
    AGENTS.forall(a => rec.wakes.get(a) <= MAX_WAKES),
  }
  val stateConsistency = all {
    not(changed_on_error),
    rec.phase == WaitingAgent implies TARGETS.contains(rec.target),
    rec.phase != WaitingAgent implies rec.target == "",
    rec.phase == Snoozed implies rec.wake_at > rec.clock,
    rec.phase != Snoozed implies rec.wake_at == 0,
    rec.clock >= 0 and rec.clock <= MAX_CLOCK,
    rec.hop_count >= 0,
  }
  val postPreservesThread = not(changed_on_post)
  val settleIdempotent = not(changed_retry)
  val answersRouted = not(lost_answer)

  // Negative assertions: each named witness trace must reach the event.
  val witnessPostDuringGate = observation != Posted
  val witnessLeaseExpired = observation != Expired
  val witnessLeaseExtended = observation != Extended
  val witnessReclaimed = observation != Reclaimed
  val witnessBusyClaim = not(rec.phase == Working and reply == NotClaimable)
  val witnessBlockedSettle = reply != ApprovalPending
  val witnessAgentRetry = reply != NotActiveOwner
  val witnessHumanRetry = reply != InvalidState
  val witnessSnoozeWoke = observation != Woke
  val witnessHumanApproved = rec.approved_by != "human"
  val witnessHopCapReached = observation != Downgraded
  val witnessPlainAnswer = observation != PlainAnswer
  val witnessRevoked = observation != Revoked
  val witnessRevisionCleared = observation != RevisionCleared
  val witnessReasked = observation != Asked
  val witnessAccepted = observation != Answered(Accept)
  val witnessDeclined = observation != Answered(Decline)
  val witnessAcceptedDuringLease = observation != AnsweredUnderLease
  val witnessGateWithOwner = not(rec.approval_pending and rec.phase == Working)
  val witnessAgentSettledWithHops = not(rec.phase == Settled and rec.hop_count > 0)
}
