// Formal model of the Postbox thread lifecycle, atomic claim leases,
// human-authority trust boundary, and anti-storm subscription dispatch.
// Mirrors crates/postbox-core/src/machine.rs.
module postbox {
  pure val AGENTS = Set("a1", "a2")
  pure val TARGETS = Set("a1", "a2", "any")
  pure val SUB_MODES = Set("wake", "digest", "silent")
  pure val LEASE_TTL = 2
  pure val MAX_CLOCK = 3
  pure val MAX_HOPS = 2
  pure val MAX_WAKES = 3

  // Explicit closed thread state (crates/postbox-core/src/machine.rs:ThreadState).
  var phase: str            // "inbox" | "working" | "waiting_agent" | "snoozed" | "settled"
  var owner: str            // "" unless phase == "working"
  var target: str           // "" unless phase == "waiting_agent"
  var lease_until: int      // 0 unless phase == "working"
  var wake_at: int          // 0 unless phase == "snoozed"

  // Trust boundary: only Principal::Human (via: human) may satisfy approval_pending.
  var approval_pending: bool
  var approved_by: str      // "" | "human" | "agent" | "public"

  // Anti-storm subscription dispatch.
  var hop_count: int
  var subs: str -> str      // agent -> "wake" | "digest" | "silent"
  var wakes: str -> int
  var digests: str -> int
  var clock: int

  // Ghost variables (witnesses and safety counters; not compared in conformance replay).
  var self_wakes: int
  var double_claims: int
  var lease_expired_seen: bool
  var snooze_woke_seen: bool
  var hop_cap_downgraded_seen: bool

  action init = all {
    phase' = "waiting_agent",
    owner' = "",
    target' = "any",
    lease_until' = 0,
    wake_at' = 0,
    approval_pending' = false,
    approved_by' = "",
    hop_count' = 0,
    subs' = AGENTS.mapBy(_ => "wake"),
    wakes' = AGENTS.mapBy(_ => 0),
    digests' = AGENTS.mapBy(_ => 0),
    clock' = 0,
    self_wakes' = 0,
    double_claims' = 0,
    lease_expired_seen' = false,
    snooze_woke_seen' = false,
    hop_cap_downgraded_seen' = false,
  }

  // Subscribe or change delivery mode (crates/postbox-core/src/machine.rs:apply::SetSubscription).
  action setSub(a: str, mode: str): bool = all {
    AGENTS.contains(a),
    SUB_MODES.contains(mode),
    subs.get(a) != mode,
    subs' = subs.set(a, mode),
    phase' = phase,
    owner' = owner,
    target' = target,
    lease_until' = lease_until,
    wake_at' = wake_at,
    approval_pending' = approval_pending,
    approved_by' = approved_by,
    hop_count' = hop_count,
    wakes' = wakes,
    digests' = digests,
    clock' = clock,
    self_wakes' = self_wakes,
    double_claims' = double_claims,
    lease_expired_seen' = lease_expired_seen,
    snooze_woke_seen' = snooze_woke_seen,
    hop_cap_downgraded_seen' = hop_cap_downgraded_seen,
  }

  // Atomic CAS claim by an agent (crates/postbox-core/src/machine.rs:apply::AgentClaim).
  action agentClaim(a: str): bool = all {
    AGENTS.contains(a),
    phase == "waiting_agent",
    target == "any" or target == a,
    clock + LEASE_TTL <= MAX_CLOCK,
    double_claims' = if (phase == "working" and owner != a) double_claims + 1 else double_claims,
    phase' = "working",
    owner' = a,
    target' = "",
    lease_until' = clock + LEASE_TTL,
    wake_at' = 0,
    approval_pending' = approval_pending,
    approved_by' = approved_by,
    hop_count' = hop_count,
    subs' = subs,
    wakes' = wakes,
    digests' = digests,
    clock' = clock,
    self_wakes' = self_wakes,
    lease_expired_seen' = lease_expired_seen,
    snooze_woke_seen' = snooze_woke_seen,
    hop_cap_downgraded_seen' = hop_cap_downgraded_seen,
  }

  // Lease renewal by active owner (crates/postbox-core/src/machine.rs:apply::AgentRenew).
  action agentRenew(a: str): bool = all {
    AGENTS.contains(a),
    phase == "working",
    owner == a,
    clock < lease_until,
    clock + LEASE_TTL <= MAX_CLOCK,
    clock + LEASE_TTL > lease_until,
    lease_until' = clock + LEASE_TTL,
    phase' = phase,
    owner' = owner,
    target' = target,
    wake_at' = wake_at,
    approval_pending' = approval_pending,
    approved_by' = approved_by,
    hop_count' = hop_count,
    subs' = subs,
    wakes' = wakes,
    digests' = digests,
    clock' = clock,
    self_wakes' = self_wakes,
    double_claims' = double_claims,
    lease_expired_seen' = lease_expired_seen,
    snooze_woke_seen' = snooze_woke_seen,
    hop_cap_downgraded_seen' = hop_cap_downgraded_seen,
  }

  // Agent posts handoff to another agent/topic with anti-storm wakeup quotas
  // (crates/postbox-core/src/machine.rs:apply::AgentHandoff).
  action agentHandoff(a: str, next_target: str): bool = {
    val can_wake_hop = hop_count < MAX_HOPS
    val recipients = AGENTS.filter(p =>
      p != a and (next_target == "any" or next_target == p)
    )
    val woke = recipients.filter(p => subs.get(p) == "wake" and can_wake_hop and wakes.get(p) < MAX_WAKES)
    val digested = recipients.filter(p =>
      subs.get(p) == "digest" or (subs.get(p) == "wake" and not(can_wake_hop))
    )
    all {
      AGENTS.contains(a),
      TARGETS.contains(next_target),
      phase == "working",
      owner == a,
      phase' = "waiting_agent",
      owner' = "",
      target' = next_target,
      lease_until' = 0,
      wake_at' = 0,
      approval_pending' = approval_pending,
      approved_by' = approved_by,
      hop_count' = if (woke != Set()) hop_count + 1 else hop_count,
      subs' = subs,
      wakes' = AGENTS.mapBy(p => if (woke.contains(p)) wakes.get(p) + 1 else wakes.get(p)),
      digests' = AGENTS.mapBy(p => if (digested.contains(p) and digests.get(p) < MAX_WAKES) digests.get(p) + 1 else digests.get(p)),
      clock' = clock,
      self_wakes' = if (woke.contains(a)) self_wakes + 1 else self_wakes,
      double_claims' = double_claims,
      lease_expired_seen' = lease_expired_seen,
      snooze_woke_seen' = snooze_woke_seen,
      hop_cap_downgraded_seen' = (hop_cap_downgraded_seen or (not(can_wake_hop) and recipients.exists(p => subs.get(p) == "wake"))),
    }
  }

  // Agent escalates thread to human inbox with approval gate
  // (crates/postbox-core/src/machine.rs:apply::AgentAskHuman).
  action agentAskHuman(a: str): bool = all {
    AGENTS.contains(a),
    phase == "working",
    owner == a,
    phase' = "inbox",
    owner' = "",
    target' = "",
    lease_until' = 0,
    wake_at' = 0,
    approval_pending' = true,
    approved_by' = "",
    hop_count' = hop_count,
    subs' = subs,
    wakes' = wakes,
    digests' = digests,
    clock' = clock,
    self_wakes' = self_wakes,
    double_claims' = double_claims,
    lease_expired_seen' = lease_expired_seen,
    snooze_woke_seen' = snooze_woke_seen,
    hop_cap_downgraded_seen' = hop_cap_downgraded_seen,
  }

  // Agent settles thread ONLY when no human approval gate is pending
  // (crates/postbox-core/src/machine.rs:apply::AgentSettle).
  action agentSettle(a: str): bool = all {
    AGENTS.contains(a),
    phase == "working",
    owner == a,
    not(approval_pending),
    phase' = "settled",
    owner' = "",
    target' = "",
    lease_until' = 0,
    wake_at' = 0,
    approval_pending' = approval_pending,
    approved_by' = approved_by,
    hop_count' = hop_count,
    subs' = subs,
    wakes' = wakes,
    digests' = digests,
    clock' = clock,
    self_wakes' = self_wakes,
    double_claims' = double_claims,
    lease_expired_seen' = lease_expired_seen,
    snooze_woke_seen' = snooze_woke_seen,
    hop_cap_downgraded_seen' = hop_cap_downgraded_seen,
  }

  // Zero-token ack reaction: zero state change, zero hops, zero wakeups
  // (crates/postbox-core/src/machine.rs:apply::AgentAck).
  action agentAck(a: str): bool = all {
    AGENTS.contains(a),
    phase' = phase,
    owner' = owner,
    target' = target,
    lease_until' = lease_until,
    wake_at' = wake_at,
    approval_pending' = approval_pending,
    approved_by' = approved_by,
    hop_count' = hop_count,
    subs' = subs,
    wakes' = wakes,
    digests' = digests,
    clock' = clock,
    self_wakes' = self_wakes,
    double_claims' = double_claims,
    lease_expired_seen' = lease_expired_seen,
    snooze_woke_seen' = snooze_woke_seen,
    hop_cap_downgraded_seen' = hop_cap_downgraded_seen,
  }

  // Human approves pending gate via: human (crates/postbox-core/src/machine.rs:apply::HumanApprove).
  action humanApprove: bool = all {
    approval_pending,
    phase' = "settled",
    owner' = "",
    target' = "",
    lease_until' = 0,
    wake_at' = 0,
    approval_pending' = false,
    approved_by' = "human",
    hop_count' = 0,
    subs' = subs,
    wakes' = wakes,
    digests' = digests,
    clock' = clock,
    self_wakes' = self_wakes,
    double_claims' = double_claims,
    lease_expired_seen' = lease_expired_seen,
    snooze_woke_seen' = snooze_woke_seen,
    hop_cap_downgraded_seen' = hop_cap_downgraded_seen,
  }

  // Human hands off or reopens thread to agents, resetting hop budget
  // (crates/postbox-core/src/machine.rs:apply::HumanHandoff).
  action humanHandoff(next_target: str): bool = {
    val recipients = AGENTS.filter(p => next_target == "any" or next_target == p)
    val woke = recipients.filter(p => subs.get(p) == "wake" and wakes.get(p) < MAX_WAKES)
    val digested = recipients.filter(p => subs.get(p) == "digest")
    all {
      TARGETS.contains(next_target),
      phase != "working",
      phase' = "waiting_agent",
      owner' = "",
      target' = next_target,
      lease_until' = 0,
      wake_at' = 0,
      approval_pending' = approval_pending,
      approved_by' = approved_by,
      hop_count' = 0,
      subs' = subs,
      wakes' = AGENTS.mapBy(p => if (woke.contains(p)) wakes.get(p) + 1 else wakes.get(p)),
      digests' = AGENTS.mapBy(p => if (digested.contains(p) and digests.get(p) < MAX_WAKES) digests.get(p) + 1 else digests.get(p)),
      clock' = clock,
      self_wakes' = self_wakes,
      double_claims' = double_claims,
      lease_expired_seen' = lease_expired_seen,
      snooze_woke_seen' = snooze_woke_seen,
      hop_cap_downgraded_seen' = hop_cap_downgraded_seen,
    }
  }

  // Human snoozes thread until clock + 1 (crates/postbox-core/src/machine.rs:apply::HumanSnooze).
  action humanSnooze: bool = all {
    phase == "inbox" or phase == "waiting_agent",
    clock + 1 <= MAX_CLOCK,
    phase' = "snoozed",
    owner' = "",
    target' = "",
    lease_until' = 0,
    wake_at' = clock + 1,
    approval_pending' = approval_pending,
    approved_by' = approved_by,
    hop_count' = hop_count,
    subs' = subs,
    wakes' = wakes,
    digests' = digests,
    clock' = clock,
    self_wakes' = self_wakes,
    double_claims' = double_claims,
    lease_expired_seen' = lease_expired_seen,
    snooze_woke_seen' = snooze_woke_seen,
    hop_cap_downgraded_seen' = hop_cap_downgraded_seen,
  }

  // Human answers the pending gate without consent: a plain answer or an explicit decline
  // (crates/postbox-core/src/machine.rs:apply::HumanAnswer). Never stamps approved_by.
  action humanAnswer: bool = all {
    approval_pending,
    phase' = phase,
    owner' = owner,
    target' = target,
    lease_until' = lease_until,
    wake_at' = wake_at,
    approval_pending' = false,
    approved_by' = "",
    hop_count' = hop_count,
    subs' = subs,
    wakes' = wakes,
    digests' = digests,
    clock' = clock,
    self_wakes' = self_wakes,
    double_claims' = double_claims,
    lease_expired_seen' = lease_expired_seen,
    snooze_woke_seen' = snooze_woke_seen,
    hop_cap_downgraded_seen' = hop_cap_downgraded_seen,
  }

  // Human withdraws earlier consent, for example a later decline on the approved request
  // (crates/postbox-core/src/machine.rs:apply::HumanRevoke).
  action humanRevoke: bool = all {
    approved_by == "human",
    not(approval_pending),
    phase' = phase,
    owner' = owner,
    target' = target,
    lease_until' = lease_until,
    wake_at' = wake_at,
    approval_pending' = false,
    approved_by' = "",
    hop_count' = hop_count,
    subs' = subs,
    wakes' = wakes,
    digests' = digests,
    clock' = clock,
    self_wakes' = self_wakes,
    double_claims' = double_claims,
    lease_expired_seen' = lease_expired_seen,
    snooze_woke_seen' = snooze_woke_seen,
    hop_cap_downgraded_seen' = hop_cap_downgraded_seen,
  }

  // Human settles thread from any non-settled phase (crates/postbox-core/src/machine.rs:apply::HumanSettle).
  // Settling closes a pending gate but is not consent.
  action humanSettle: bool = all {
    phase != "settled",
    phase' = "settled",
    owner' = "",
    target' = "",
    lease_until' = 0,
    wake_at' = 0,
    approval_pending' = false,
    approved_by' = approved_by,
    hop_count' = 0,
    subs' = subs,
    wakes' = wakes,
    digests' = digests,
    clock' = clock,
    self_wakes' = self_wakes,
    double_claims' = double_claims,
    lease_expired_seen' = lease_expired_seen,
    snooze_woke_seen' = snooze_woke_seen,
    hop_cap_downgraded_seen' = hop_cap_downgraded_seen,
  }

  // Logical clock tick: expires stale leases and wakes snoozed threads
  // (crates/postbox-core/src/machine.rs:apply::Tick).
  action tick: bool = {
    val next_c = clock + 1
    val lease_exp = phase == "working" and next_c >= lease_until
    val snooze_wake = phase == "snoozed" and next_c >= wake_at
    all {
      clock < MAX_CLOCK,
      clock' = next_c,
      phase' = if (lease_exp) "waiting_agent" else if (snooze_wake) "inbox" else phase,
      owner' = if (lease_exp) "" else owner,
      target' = if (lease_exp) "any" else target,
      lease_until' = if (lease_exp) 0 else lease_until,
      wake_at' = if (snooze_wake) 0 else wake_at,
      approval_pending' = approval_pending,
      approved_by' = approved_by,
      hop_count' = hop_count,
      subs' = subs,
      wakes' = wakes,
      digests' = digests,
      self_wakes' = self_wakes,
      double_claims' = double_claims,
      lease_expired_seen' = (lease_expired_seen or lease_exp),
      snooze_woke_seen' = (snooze_woke_seen or snooze_wake),
      hop_cap_downgraded_seen' = hop_cap_downgraded_seen,
    }
  }

  action step = any {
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
    nondet t = TARGETS.oneOf()
    humanHandoff(t),
    humanSnooze,
    humanSettle,
    tick,
  }

  // --- Invariants ---
  val claimExclusivity = all {
    double_claims == 0,
    phase == "working" implies (AGENTS.contains(owner) and lease_until > clock),
    phase != "working" implies (owner == "" and lease_until == 0),
  }

  val humanAuthorityOnly = all {
    approved_by == "" or approved_by == "human",
    phase == "settled" implies not(approval_pending),
  }

  // A live gate never carries consent from an earlier gate.
  val noStaleConsent = approval_pending implies approved_by == ""

  val antiStormBounded = all {
    self_wakes == 0,
    hop_count <= MAX_HOPS,
    AGENTS.forall(a => wakes.get(a) <= MAX_WAKES),
  }

  val stateConsistency = all {
    Set("inbox", "working", "waiting_agent", "snoozed", "settled").contains(phase),
    phase == "waiting_agent" implies TARGETS.contains(target),
    phase != "waiting_agent" implies target == "",
    phase == "snoozed" implies wake_at > clock,
    phase != "snoozed" implies wake_at == 0,
    clock >= 0 and clock <= MAX_CLOCK,
    hop_count >= 0,
  }

  // --- Witnesses for conformance trace coverage ---
  val witnessLeaseExpired = not(lease_expired_seen)
  val witnessSnoozeWoke = not(snooze_woke_seen)
  val witnessHumanApproved = approved_by != "human"
  val witnessHopCapReached = not(hop_cap_downgraded_seen)
}
