//! Test adapters for a message post and the commands behind a linked form answer.

use postbox_core::{
    Command, Config, DeliveryEvent, DeliveryKind, Principal, SubMode, Target, ThreadRecord,
    ThreadState, TransitionError, TransitionOutcome, apply,
};

pub fn human() -> Principal {
    Principal::Human { id: "h".into() }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    Accept,
    Decline,
}

#[derive(Debug)]
pub enum Step {
    Command(Command),
    Post(Principal),
    FormAnswered(Answer),
}

impl Step {
    pub fn run(
        &self,
        rec: &ThreadRecord,
        cfg: Config,
    ) -> Result<TransitionOutcome, TransitionError> {
        match self {
            Self::Command(cmd) => apply(rec, cmd, cfg),
            // Store::append_message (crates/postbox-store/src/lib.rs:747-793)
            // does not call apply or write state_json. Project only the record.
            Self::Post(Principal::Human { .. } | Principal::Agent { .. }) => {
                Ok(TransitionOutcome {
                    next: rec.clone(),
                    deliveries: vec![],
                })
            }
            Self::Post(Principal::Public) => panic!("not a modeled author"),
            Self::FormAnswered(answer) => form_answered(rec, *answer, cfg),
        }
    }

    // Check events too: Digest can still be emitted after its counter saturates.
    pub fn expected_deliveries(&self, rec: &ThreadRecord, cfg: Config) -> Vec<DeliveryEvent> {
        let (sender, target) = match self {
            Self::Command(Command::AgentHandoff { agent, next_target }) => {
                (Some(agent), next_target)
            }
            Self::Command(Command::HumanHandoff { next_target, .. }) => (None, next_target),
            Self::FormAnswered(answer)
                if rec.state == ThreadState::Inbox
                    || (rec.approval.pending
                        && (*answer == Answer::Accept
                            || !matches!(rec.state, ThreadState::Working { .. }))) =>
            {
                (None, &Target::Any)
            }
            _ => return vec![],
        };
        let capped = sender.is_some()
            && cfg.max_hops.is_some_and(|cap| rec.hop_count >= cap);
        rec.subscriptions
            .iter()
            .filter_map(|(agent, mode)| {
                if sender == Some(agent) || !target.matches(agent) {
                    return None;
                }
                let under_wake_cap = cfg
                    .max_wakes_per_agent
                    .is_none_or(|cap| rec.wakes_sent[agent] < cap);
                let kind = match mode {
                    SubMode::Digest => DeliveryKind::Digest,
                    SubMode::Wake if capped => DeliveryKind::Digest,
                    SubMode::Wake if under_wake_cap => DeliveryKind::Wake,
                    SubMode::Silent | SubMode::Wake => return None,
                };
                Some(DeliveryEvent {
                    agent: agent.clone(),
                    kind,
                })
            })
            .collect()
    }
}

// Replay post_answers for a single current, revision-bound form. Form
// selection, implicit store ticks and event publication are outside this test.
fn form_answered(
    rec: &ThreadRecord,
    answer: Answer,
    cfg: Config,
) -> Result<TransitionOutcome, TransitionError> {
    let cleared = rec.approval.pending && answer == Answer::Accept;
    let mut outcome = if cleared {
        let approved = apply(rec, &Command::HumanApprove { principal: human() }, cfg)?;
        assert_eq!(approved.next.state, ThreadState::Settled);
        assert!(!approved.next.approval.pending);
        assert_eq!(approved.next.approval.approved_by.as_deref(), Some("human"));
        approved
    } else if rec.approval.pending {
        apply(rec, &Command::HumanAnswer { principal: human() }, cfg)?
    } else if answer == Answer::Decline && rec.approval.approved_by.is_some() {
        apply(rec, &Command::HumanRevoke { principal: human() }, cfg)?
    } else {
        TransitionOutcome {
            next: rec.clone(),
            deliveries: vec![],
        }
    };
    if (rec.state == ThreadState::Inbox || rec.approval.pending)
        && !matches!(outcome.next.state, ThreadState::Working { .. })
    {
        let route = Command::HumanHandoff {
            principal: human(),
            next_target: Target::Any,
        };
        let sent = apply(&outcome.next, &route, cfg)?;
        outcome.deliveries.extend(sent.deliveries);
        outcome.next = sent.next;
    }
    Ok(outcome)
}

// Check all competing agents at each reachable record, not just the one
// chosen by the simulator. Do not advance the trace for these refusals.
pub fn check_guards(rec: &ThreadRecord, cfg: Config) {
    for id in rec.subscriptions.keys() {
        if matches!(&rec.state, ThreadState::WaitingAgent { target } if target.matches(id)) {
            continue;
        }
        if let ThreadState::Working { owner, .. } = &rec.state
            && id != owner
        {
            // A former claimant cannot keep acting on a transferred lease.
            for cmd in [
                Command::AgentRenew { agent: id.clone() },
                Command::AgentHandoff {
                    agent: id.clone(),
                    next_target: Target::Any,
                },
                Command::AgentAskHuman { agent: id.clone() },
                Command::AgentSettle { agent: id.clone() },
            ] {
                assert_eq!(
                    apply(rec, &cmd, cfg),
                    Err(TransitionError::NotActiveOwner { agent: id.clone() }),
                    "{cmd:?} while {owner} holds the lease"
                );
            }
        }
        let claim = Command::AgentClaim { agent: id.clone() };
        assert_eq!(
            apply(rec, &claim, cfg),
            Err(TransitionError::NotClaimable { agent: id.clone() })
        );
    }
    if let ThreadState::Working { owner, .. } = &rec.state
        && rec.approval.pending
    {
        let settle = Command::AgentSettle {
            agent: owner.clone(),
        };
        assert_eq!(
            apply(rec, &settle, cfg),
            Err(TransitionError::ApprovalPending)
        );
    }
    if rec.state == ThreadState::Settled {
        assert_eq!(
            apply(rec, &Command::HumanSettle { principal: human() }, cfg),
            Err(TransitionError::InvalidState)
        );
        for id in rec.subscriptions.keys() {
            let settle = Command::AgentSettle { agent: id.clone() };
            assert_eq!(
                apply(rec, &settle, cfg),
                Err(TransitionError::NotActiveOwner { agent: id.clone() })
            );
        }
    }
}
