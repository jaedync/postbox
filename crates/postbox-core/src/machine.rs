//! Explicit thread state machine, atomic claim leases, human-authority trust
//! boundary, and anti-storm subscription dispatch.
//!
//! `formal/thread-engine/postbox.qnt` models the bounded transitions.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Closed principal identity stamped by the server from authentication context.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "via", rename_all = "snake_case")]
pub enum Principal {
    Human { id: String },
    Agent { id: String },
    Public,
}

impl Principal {
    pub fn is_human(&self) -> bool {
        matches!(self, Principal::Human { .. })
    }

    pub fn via_label(&self) -> &'static str {
        match self {
            Principal::Human { .. } => "human",
            Principal::Agent { .. } => "agent",
            Principal::Public => "public",
        }
    }
}

/// Target of a `WaitingAgent` thread.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Target {
    Any,
    Agent(String),
}

impl Target {
    pub fn matches(&self, agent_id: &str) -> bool {
        match self {
            Target::Any => true,
            Target::Agent(id) => id == agent_id,
        }
    }

    pub fn as_str(&self) -> &str {
        match self {
            Target::Any => "any",
            Target::Agent(id) => id.as_str(),
        }
    }
}

/// Closed thread lifecycle state (no loose booleans).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum ThreadState {
    Inbox,
    Working { owner: String, lease_until: u64 },
    WaitingAgent { target: Target },
    Snoozed { wake_at: u64 },
    Settled,
}

/// How a subscribed agent receives thread events.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubMode {
    Wake,
    Digest,
    Silent,
}

/// Human-authority approval gate state.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ApprovalState {
    pub pending: bool,
    /// Server-stamped provenance of who satisfied the approval (`None` or `Some("human")`).
    pub approved_by: Option<String>,
}

/// Anti-storm and lease configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Config {
    pub lease_ttl: u64,
    #[serde(default)]
    pub max_hops: Option<u32>,
    #[serde(default)]
    pub max_wakes_per_agent: Option<u32>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            lease_ttl: 1800,
            max_hops: None,
            max_wakes_per_agent: None,
        }
    }
}

/// Complete, immutable snapshot of one thread's coordination state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadRecord {
    pub state: ThreadState,
    pub approval: ApprovalState,
    pub hop_count: u32,
    pub subscriptions: BTreeMap<String, SubMode>,
    pub wakes_sent: BTreeMap<String, u32>,
    pub digests_sent: BTreeMap<String, u32>,
    pub clock: u64,
}

impl ThreadRecord {
    pub fn new(agents: impl IntoIterator<Item = String>) -> Self {
        let mut subscriptions = BTreeMap::new();
        let mut wakes_sent = BTreeMap::new();
        let mut digests_sent = BTreeMap::new();
        for a in agents {
            subscriptions.insert(a.clone(), SubMode::Wake);
            wakes_sent.insert(a.clone(), 0);
            digests_sent.insert(a, 0);
        }
        Self {
            state: ThreadState::WaitingAgent {
                target: Target::Any,
            },
            approval: ApprovalState::default(),
            hop_count: 0,
            subscriptions,
            wakes_sent,
            digests_sent,
            clock: 0,
        }
    }
}

/// Commands accepted by the single transition function `apply`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum Command {
    SetSubscription {
        agent: String,
        mode: SubMode,
    },
    AgentClaim {
        agent: String,
    },
    AgentRenew {
        agent: String,
    },
    AgentHandoff {
        agent: String,
        next_target: Target,
    },
    AgentAskHuman {
        agent: String,
    },
    AgentSettle {
        agent: String,
    },
    AgentAck {
        agent: String,
    },
    /// Explicit human consent for the pending gate. Only this command stamps `approved_by`.
    HumanApprove {
        principal: Principal,
    },
    /// Human answers the pending gate without consent (a plain answer or an explicit decline).
    /// Closes the gate (`pending = false`) and never stamps `approved_by`.
    HumanAnswer {
        principal: Principal,
    },
    /// Human withdraws consent that an earlier `HumanApprove` stamped (for example a later
    /// decline on the same request). Needs `approved_by` set and no pending gate.
    HumanRevoke {
        principal: Principal,
    },
    /// Clear prior human approval when a linked artifact publishes a new revision.
    /// Never grants consent, never closes a pending gate, and never changes thread phase.
    ClearApproval,
    HumanHandoff {
        principal: Principal,
        next_target: Target,
    },
    HumanSnooze {
        principal: Principal,
        wake_at: u64,
    },
    HumanSettle {
        principal: Principal,
    },
    Tick {
        now: u64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryKind {
    Wake,
    Digest,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeliveryEvent {
    pub agent: String,
    pub kind: DeliveryKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransitionOutcome {
    pub next: ThreadRecord,
    pub deliveries: Vec<DeliveryEvent>,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum TransitionError {
    #[error("human authority required; received principal via `{0}`")]
    HumanAuthorityRequired(&'static str),
    #[error("thread is not claimable by `{agent}` in current state")]
    NotClaimable { agent: String },
    #[error("agent `{agent}` does not hold an active working lease")]
    NotActiveOwner { agent: String },
    #[error("cannot settle while a human approval gate is pending")]
    ApprovalPending,
    #[error("thread cannot transition from current state")]
    InvalidState,
    #[error("snooze wake_at ({wake_at}) must be strictly after clock ({clock})")]
    InvalidWakeTime { wake_at: u64, clock: u64 },
    #[error("clock cannot move backwards ({now} < {current})")]
    ClockRegression { now: u64, current: u64 },
}

fn require_human(principal: &Principal) -> Result<(), TransitionError> {
    if principal.is_human() {
        Ok(())
    } else {
        Err(TransitionError::HumanAuthorityRequired(
            principal.via_label(),
        ))
    }
}

fn dispatch_deliveries(
    next: &mut ThreadRecord,
    sender_agent: Option<&str>,
    target: &Target,
    enforce_hop_cap: bool,
    cfg: Config,
) -> Vec<DeliveryEvent> {
    let can_wake_hop = !enforce_hop_cap
        || cfg.max_hops.is_none_or(|cap| next.hop_count < cap);
    let mut deliveries = Vec::new();
    let mut woke_any = false;

    for (peer, mode) in &next.subscriptions {
        // Hard anti-storm rule: an agent never wakes itself.
        if sender_agent == Some(peer.as_str()) {
            continue;
        }
        if !target.matches(peer) {
            continue;
        }
        let wakes_so_far = next.wakes_sent.get(peer).copied().unwrap_or(0);
        let digests_so_far = next.digests_sent.get(peer).copied().unwrap_or(0);
        let under_wake_cap = cfg
            .max_wakes_per_agent
            .is_none_or(|cap| wakes_so_far < cap);
        match mode {
            SubMode::Wake if can_wake_hop && under_wake_cap => {
                next.wakes_sent
                    .insert(peer.clone(), wakes_so_far.saturating_add(1));
                deliveries.push(DeliveryEvent {
                    agent: peer.clone(),
                    kind: DeliveryKind::Wake,
                });
                woke_any = true;
            }
            SubMode::Wake if !can_wake_hop => {
                if cfg
                    .max_wakes_per_agent
                    .is_none_or(|cap| digests_so_far < cap)
                {
                    next.digests_sent
                        .insert(peer.clone(), digests_so_far.saturating_add(1));
                }
                deliveries.push(DeliveryEvent {
                    agent: peer.clone(),
                    kind: DeliveryKind::Digest,
                });
            }
            SubMode::Digest => {
                if cfg
                    .max_wakes_per_agent
                    .is_none_or(|cap| digests_so_far < cap)
                {
                    next.digests_sent
                        .insert(peer.clone(), digests_so_far.saturating_add(1));
                }
                deliveries.push(DeliveryEvent {
                    agent: peer.clone(),
                    kind: DeliveryKind::Digest,
                });
            }
            SubMode::Wake | SubMode::Silent => {}
        }
    }

    if enforce_hop_cap && woke_any {
        next.hop_count = next.hop_count.saturating_add(1);
    }
    deliveries
}

/// Single pure transition function for all Postbox thread state changes.
pub fn apply(
    current: &ThreadRecord,
    cmd: &Command,
    cfg: Config,
) -> Result<TransitionOutcome, TransitionError> {
    let mut next = current.clone();
    let mut deliveries = Vec::new();

    match cmd {
        Command::SetSubscription { agent, mode } => {
            next.subscriptions.insert(agent.clone(), *mode);
            next.wakes_sent.entry(agent.clone()).or_insert(0);
            next.digests_sent.entry(agent.clone()).or_insert(0);
        }
        Command::AgentClaim { agent } => match &current.state {
            ThreadState::WaitingAgent { target }
                if target.matches(agent) && cfg.lease_ttl > 0 && current.clock < u64::MAX =>
            {
                next.state = ThreadState::Working {
                    owner: agent.clone(),
                    lease_until: current.clock.saturating_add(cfg.lease_ttl),
                };
            }
            _ => {
                return Err(TransitionError::NotClaimable {
                    agent: agent.clone(),
                })
            }
        },
        Command::AgentRenew { agent } => match &current.state {
            ThreadState::Working { owner, lease_until }
                if owner == agent && current.clock < *lease_until =>
            {
                let extended = current.clock.saturating_add(cfg.lease_ttl);
                next.state = ThreadState::Working {
                    owner: owner.clone(),
                    lease_until: extended.max(*lease_until),
                };
            }
            _ => {
                return Err(TransitionError::NotActiveOwner {
                    agent: agent.clone(),
                })
            }
        },
        Command::AgentHandoff { agent, next_target } => match &current.state {
            ThreadState::Working { owner, .. } if owner == agent => {
                next.state = ThreadState::WaitingAgent {
                    target: next_target.clone(),
                };
                deliveries = dispatch_deliveries(
                    &mut next,
                    Some(agent.as_str()),
                    next_target,
                    true,
                    cfg,
                );
            }
            _ => {
                return Err(TransitionError::NotActiveOwner {
                    agent: agent.clone(),
                })
            }
        },
        Command::AgentAskHuman { agent } => match &current.state {
            ThreadState::Working { owner, .. } if owner == agent => {
                next.state = ThreadState::Inbox;
                // A previous answer belongs to the previous request.
                next.approval = ApprovalState {
                    pending: true,
                    approved_by: None,
                };
            }
            _ => {
                return Err(TransitionError::NotActiveOwner {
                    agent: agent.clone(),
                })
            }
        },
        Command::AgentSettle { agent } => match &current.state {
            ThreadState::Working { owner, .. } if owner == agent => {
                if current.approval.pending {
                    return Err(TransitionError::ApprovalPending);
                }
                next.state = ThreadState::Settled;
            }
            _ => {
                return Err(TransitionError::NotActiveOwner {
                    agent: agent.clone(),
                })
            }
        },
        Command::AgentAck { .. } => {
            // Zero-token receipt: no state change, no hops, no wakeups.
        }
        Command::HumanApprove { principal } => {
            require_human(principal)?;
            if !current.approval.pending {
                return Err(TransitionError::InvalidState);
            }
            next.state = ThreadState::Settled;
            next.approval.pending = false;
            next.approval.approved_by = Some("human".to_string());
            next.hop_count = 0;
        }
        Command::HumanAnswer { principal } => {
            require_human(principal)?;
            if !current.approval.pending {
                return Err(TransitionError::InvalidState);
            }
            next.approval.pending = false;
            next.approval.approved_by = None;
        }
        Command::HumanRevoke { principal } => {
            require_human(principal)?;
            if current.approval.pending || current.approval.approved_by.is_none() {
                return Err(TransitionError::InvalidState);
            }
            next.approval.approved_by = None;
        }
        Command::ClearApproval => {
            if current.approval.pending || current.approval.approved_by.is_none() {
                return Err(TransitionError::InvalidState);
            }
            next.approval.approved_by = None;
        }
        Command::HumanHandoff {
            principal,
            next_target,
        } => {
            require_human(principal)?;
            if matches!(current.state, ThreadState::Working { .. }) {
                return Err(TransitionError::InvalidState);
            }
            next.state = ThreadState::WaitingAgent {
                target: next_target.clone(),
            };
            next.hop_count = 0;
            deliveries = dispatch_deliveries(&mut next, None, next_target, false, cfg);
        }
        Command::HumanSnooze { principal, wake_at } => {
            require_human(principal)?;
            if !matches!(
                current.state,
                ThreadState::Inbox | ThreadState::WaitingAgent { .. }
            ) {
                return Err(TransitionError::InvalidState);
            }
            if *wake_at <= current.clock {
                return Err(TransitionError::InvalidWakeTime {
                    wake_at: *wake_at,
                    clock: current.clock,
                });
            }
            next.state = ThreadState::Snoozed { wake_at: *wake_at };
        }
        Command::HumanSettle { principal } => {
            require_human(principal)?;
            if matches!(current.state, ThreadState::Settled) {
                return Err(TransitionError::InvalidState);
            }
            next.state = ThreadState::Settled;
            // Settling closes a pending gate but is not consent: approved_by stays unchanged.
            next.approval.pending = false;
            next.hop_count = 0;
        }
        Command::Tick { now } => {
            if *now < current.clock {
                return Err(TransitionError::ClockRegression {
                    now: *now,
                    current: current.clock,
                });
            }
            next.clock = *now;
            match &current.state {
                ThreadState::Working { lease_until, .. } if *now >= *lease_until => {
                    next.state = ThreadState::WaitingAgent {
                        target: Target::Any,
                    };
                }
                ThreadState::Snoozed { wake_at } if *now >= *wake_at => {
                    next.state = ThreadState::Inbox;
                }
                _ => {}
            }
        }
    }

    Ok(TransitionOutcome { next, deliveries })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::{rngs::StdRng, Rng, SeedableRng};

    #[test]
    fn agent_cannot_forge_human_approval() {
        let cfg = Config {
            lease_ttl: 2,
            max_hops: Some(2),
            max_wakes_per_agent: Some(8),
        };
        let r0 = ThreadRecord::new(["a1".into(), "a2".into()]);
        let r1 = apply(
            &r0,
            &Command::AgentClaim { agent: "a1".into() },
            cfg,
        )
        .unwrap()
        .next;
        let r2 = apply(
            &r1,
            &Command::AgentAskHuman { agent: "a1".into() },
            cfg,
        )
        .unwrap()
        .next;

        // Agent and public principals are strictly rejected.
        let err_agent = apply(
            &r2,
            &Command::HumanApprove {
                principal: Principal::Agent { id: "a1".into() },
            },
            cfg,
        )
        .unwrap_err();
        assert_eq!(err_agent, TransitionError::HumanAuthorityRequired("agent"));

        let err_pub = apply(
            &r2,
            &Command::HumanApprove {
                principal: Principal::Public,
            },
            cfg,
        )
        .unwrap_err();
        assert_eq!(err_pub, TransitionError::HumanAuthorityRequired("public"));

        // Human succeeds and stamps approved_by = "human".
        let r3 = apply(
            &r2,
            &Command::HumanApprove {
                principal: Principal::Human { id: "owner".into() },
            },
            cfg,
        )
        .unwrap()
        .next;
        assert_eq!(r3.state, ThreadState::Settled);
        assert!(!r3.approval.pending);
        assert_eq!(r3.approval.approved_by.as_deref(), Some("human"));
    }

    fn asked(cfg: Config) -> ThreadRecord {
        let r0 = ThreadRecord::new(["a1".into(), "a2".into()]);
        let r1 = apply(&r0, &Command::AgentClaim { agent: "a1".into() }, cfg)
            .unwrap()
            .next;
        apply(&r1, &Command::AgentAskHuman { agent: "a1".into() }, cfg)
            .unwrap()
            .next
    }

    fn human() -> Principal {
        Principal::Human { id: "owner".into() }
    }

    #[test]
    fn human_answer_closes_gate_without_granting_consent() {
        let cfg = Config::default();
        let r = asked(cfg);
        let out = apply(&r, &Command::HumanAnswer { principal: human() }, cfg)
            .unwrap()
            .next;
        assert!(!out.approval.pending);
        assert_eq!(out.approval.approved_by, None);
        assert_eq!(out.state, ThreadState::Inbox);
        // A second answer without a new gate is not a valid transition.
        assert_eq!(
            apply(&out, &Command::HumanAnswer { principal: human() }, cfg).unwrap_err(),
            TransitionError::InvalidState
        );
    }

    #[test]
    fn human_answer_requires_human_principal() {
        let cfg = Config::default();
        let r = asked(cfg);
        for (p, via) in [
            (Principal::Agent { id: "a2".into() }, "agent"),
            (Principal::Public, "public"),
        ] {
            assert_eq!(
                apply(&r, &Command::HumanAnswer { principal: p }, cfg).unwrap_err(),
                TransitionError::HumanAuthorityRequired(via)
            );
        }
    }

    #[test]
    fn reask_clears_stale_approval() {
        let cfg = Config::default();
        let r = asked(cfg);
        let approved = apply(&r, &Command::HumanApprove { principal: human() }, cfg)
            .unwrap()
            .next;
        assert_eq!(approved.approval.approved_by.as_deref(), Some("human"));
        let reopened = apply(
            &approved,
            &Command::HumanHandoff {
                principal: human(),
                next_target: Target::Any,
            },
            cfg,
        )
        .unwrap()
        .next;
        let claimed = apply(&reopened, &Command::AgentClaim { agent: "a1".into() }, cfg)
            .unwrap()
            .next;
        let reasked = apply(&claimed, &Command::AgentAskHuman { agent: "a1".into() }, cfg)
            .unwrap()
            .next;
        assert!(reasked.approval.pending);
        assert_eq!(reasked.approval.approved_by, None, "old consent must not cover a new gate");
    }

    #[test]
    fn human_revoke_withdraws_consent_only_after_approval() {
        let cfg = Config::default();
        let r = asked(cfg);
        // No consent while the gate is pending.
        assert_eq!(
            apply(&r, &Command::HumanRevoke { principal: human() }, cfg).unwrap_err(),
            TransitionError::InvalidState
        );
        let approved = apply(&r, &Command::HumanApprove { principal: human() }, cfg)
            .unwrap()
            .next;
        assert_eq!(
            apply(&approved, &Command::HumanRevoke { principal: Principal::Agent { id: "a1".into() } }, cfg)
                .unwrap_err(),
            TransitionError::HumanAuthorityRequired("agent")
        );
        let revoked = apply(&approved, &Command::HumanRevoke { principal: human() }, cfg)
            .unwrap()
            .next;
        assert_eq!(revoked.approval.approved_by, None);
        assert_eq!(revoked.state, approved.state);
        assert!(!revoked.approval.pending);
    }

    #[test]
    fn default_config_uses_1800s_lease_and_no_default_wake_or_hop_caps() {
        let cfg = Config::default();
        assert_eq!(cfg.lease_ttl, 1800, "default lease_ttl must be 1800 seconds");

        let mut rec = ThreadRecord::new(["a1".into(), "a2".into()]);
        for round in 0..80u32 {
            let cur = if round % 2 == 0 { "a1" } else { "a2" };
            let next_peer = if round % 2 == 0 { "a2" } else { "a1" };
            let claimed = apply(
                &rec,
                &Command::AgentClaim { agent: cur.into() },
                cfg,
            )
            .unwrap();
            assert_eq!(
                claimed.next.state,
                ThreadState::Working {
                    owner: cur.into(),
                    lease_until: 1800,
                }
            );
            let out = apply(
                &claimed.next,
                &Command::AgentHandoff {
                    agent: cur.into(),
                    next_target: Target::Agent(next_peer.into()),
                },
                cfg,
            )
            .unwrap();
            assert_eq!(
                out.deliveries,
                vec![DeliveryEvent {
                    agent: next_peer.into(),
                    kind: DeliveryKind::Wake,
                }],
                "round {round} must emit Wake without default hop or wake caps"
            );
            rec = out.next;
        }
        assert_eq!(rec.hop_count, 80);
        assert_eq!(rec.wakes_sent["a1"], 40);
        assert_eq!(rec.wakes_sent["a2"], 40);
        assert_eq!(cfg.max_hops, None);
        assert_eq!(cfg.max_wakes_per_agent, None);
    }

    #[test]
    fn explicit_wake_and_hop_caps_override_uncapped_defaults() {
        let cfg = Config {
            lease_ttl: 60,
            max_hops: Some(2),
            max_wakes_per_agent: Some(1),
        };
        let mut rec = ThreadRecord::new(["a1".into(), "a2".into()]);

        // Round 0: a1 -> a2 wakes a2 (a2 wakes = 1, hops = 1).
        rec = apply(&rec, &Command::AgentClaim { agent: "a1".into() }, cfg)
            .unwrap()
            .next;
        let out0 = apply(
            &rec,
            &Command::AgentHandoff {
                agent: "a1".into(),
                next_target: Target::Agent("a2".into()),
            },
            cfg,
        )
        .unwrap();
        assert_eq!(
            out0.deliveries,
            vec![DeliveryEvent {
                agent: "a2".into(),
                kind: DeliveryKind::Wake,
            }]
        );
        rec = out0.next;

        // Round 1: a2 -> a1 wakes a1 (a1 wakes = 1, hops = 2).
        rec = apply(&rec, &Command::AgentClaim { agent: "a2".into() }, cfg)
            .unwrap()
            .next;
        let out1 = apply(
            &rec,
            &Command::AgentHandoff {
                agent: "a2".into(),
                next_target: Target::Agent("a1".into()),
            },
            cfg,
        )
        .unwrap();
        assert_eq!(
            out1.deliveries,
            vec![DeliveryEvent {
                agent: "a1".into(),
                kind: DeliveryKind::Wake,
            }]
        );
        rec = out1.next;

        // Round 2: hop cap 2 reached -> downgrades Wake to Digest.
        rec = apply(&rec, &Command::AgentClaim { agent: "a1".into() }, cfg)
            .unwrap()
            .next;
        let out2 = apply(
            &rec,
            &Command::AgentHandoff {
                agent: "a1".into(),
                next_target: Target::Agent("a2".into()),
            },
            cfg,
        )
        .unwrap();
        assert_eq!(
            out2.deliveries,
            vec![DeliveryEvent {
                agent: "a2".into(),
                kind: DeliveryKind::Digest,
            }]
        );
        assert_eq!(out2.next.hop_count, 2);

        // Human handoff resets hops, but per-agent wake cap (1) still suppresses a2 wake.
        let out3 = apply(
            &out2.next,
            &Command::HumanHandoff {
                principal: human(),
                next_target: Target::Agent("a2".into()),
            },
            cfg,
        )
        .unwrap();
        assert!(out3.deliveries.is_empty());
        assert_eq!(out3.next.wakes_sent["a2"], 1);
    }

    #[test]
    fn clear_approval_removes_stamped_consent_and_preserves_state() {
        let cfg = Config::default();
        let pending = asked(cfg);
        // Refused while pending or unapproved.
        assert_eq!(
            apply(&pending, &Command::ClearApproval, cfg).unwrap_err(),
            TransitionError::InvalidState
        );
        let approved = apply(&pending, &Command::HumanApprove { principal: human() }, cfg)
            .unwrap()
            .next;
        let cleared = apply(&approved, &Command::ClearApproval, cfg).unwrap().next;
        assert_eq!(cleared.approval.approved_by, None);
        assert!(!cleared.approval.pending);
        assert_eq!(cleared.state, ThreadState::Settled);
        // Repeated clear returns InvalidState (idempotent refusal).
        assert_eq!(
            apply(&cleared, &Command::ClearApproval, cfg).unwrap_err(),
            TransitionError::InvalidState
        );
    }

    #[test]
    fn human_settle_never_grants_consent() {
        let cfg = Config::default();
        let r = asked(cfg);
        let settled = apply(&r, &Command::HumanSettle { principal: human() }, cfg)
            .unwrap()
            .next;
        assert_eq!(settled.state, ThreadState::Settled);
        assert!(!settled.approval.pending);
        assert_eq!(settled.approval.approved_by, None);
    }

    #[test]
    fn randomized_property_fuzz_1000_sequences() {
        let configs = [
            Config {
                lease_ttl: 3,
                max_hops: Some(2),
                max_wakes_per_agent: Some(10),
            },
            Config {
                lease_ttl: 3,
                max_hops: None,
                max_wakes_per_agent: None,
            },
        ];
        let agents = ["a1", "a2", "a3"];
        let mut rng = StdRng::seed_from_u64(0x5057_B0A7);

        for cfg in configs {
            for _ in 0..1000 {
                let mut rec = ThreadRecord::new(agents.iter().map(|s| s.to_string()));
                for _ in 0..40 {
                    let a = agents[rng.random_range(0..agents.len())].to_string();
                    let target = match rng.random_range(0..4) {
                        0 => Target::Any,
                        i => Target::Agent(agents[i - 1].to_string()),
                    };
                    let cmd = match rng.random_range(0..15) {
                        0 => Command::SetSubscription {
                            agent: a,
                            mode: match rng.random_range(0..3) {
                                0 => SubMode::Wake,
                                1 => SubMode::Digest,
                                _ => SubMode::Silent,
                            },
                        },
                        1 => Command::AgentClaim { agent: a },
                        2 => Command::AgentRenew { agent: a },
                        3 => Command::AgentHandoff {
                            agent: a,
                            next_target: target,
                        },
                        4 => Command::AgentAskHuman { agent: a },
                        5 => Command::AgentSettle { agent: a },
                        6 => Command::AgentAck { agent: a },
                        7 => Command::HumanApprove {
                            principal: Principal::Human { id: "h".into() },
                        },
                        8 => Command::HumanHandoff {
                            principal: Principal::Human { id: "h".into() },
                            next_target: target,
                        },
                        9 => Command::HumanSnooze {
                            principal: Principal::Human { id: "h".into() },
                            wake_at: rec.clock + 1,
                        },
                        10 => Command::HumanSettle {
                            principal: Principal::Human { id: "h".into() },
                        },
                        11 => Command::HumanAnswer {
                            principal: Principal::Human { id: "h".into() },
                        },
                        12 => Command::HumanRevoke {
                            principal: Principal::Human { id: "h".into() },
                        },
                        13 => Command::ClearApproval,
                        _ => Command::Tick { now: rec.clock + 1 },
                    };

                    let prev_by = rec.approval.approved_by.clone();
                    if let Ok(outcome) = apply(&rec, &cmd, cfg) {
                        // Check every invariant after every valid step.
                        if let Command::AgentHandoff { ref agent, .. } = cmd {
                            assert!(
                                !outcome
                                    .deliveries
                                    .iter()
                                    .any(|d| d.agent == *agent && d.kind == DeliveryKind::Wake),
                                "self-wake detected"
                            );
                        }
                        rec = outcome.next;
                        if let Some(max_hops) = cfg.max_hops {
                            assert!(rec.hop_count <= max_hops);
                        }
                        assert!(rec.approval.approved_by.is_none()
                            || rec.approval.approved_by.as_deref() == Some("human"));
                        if rec.state == ThreadState::Settled {
                            assert!(!rec.approval.pending);
                        }
                        // A live gate never carries consent from an earlier gate.
                        if rec.approval.pending {
                            assert!(rec.approval.approved_by.is_none());
                        }
                        // Only HumanApprove may stamp consent.
                        if rec.approval.approved_by.is_some() {
                            assert!(
                                matches!(cmd, Command::HumanApprove { .. })
                                    || prev_by.is_some(),
                                "consent appeared without HumanApprove: {cmd:?}"
                            );
                        }
                        if let ThreadState::Working { lease_until, .. } = rec.state {
                            assert!(lease_until > rec.clock);
                        }
                        if let ThreadState::Snoozed { wake_at } = rec.state {
                            assert!(wake_at > rec.clock);
                        }
                        if let Some(max_wakes) = cfg.max_wakes_per_agent {
                            for w in rec.wakes_sent.values() {
                                assert!(*w <= max_wakes);
                            }
                        }
                    }
                }
            }
        }
    }
}
