//! Public state-machine behavior with synthetic actors. No server or I/O.

mod support;

use postbox_core::{
    Command, Config, Principal, SubMode, Target, ThreadRecord, ThreadState, TransitionError, apply,
};
use rand::{Rng, SeedableRng, rngs::StdRng};
use support::{Answer, Step, check_guards, human};

const CFG: Config = Config {
    lease_ttl: 3,
    max_hops: Some(2),
    max_wakes_per_agent: Some(4),
};

fn claim(agent: &str) -> Command {
    Command::AgentClaim {
        agent: agent.into(),
    }
}

fn run(commands: &[Command]) -> ThreadRecord {
    commands
        .iter()
        .fold(ThreadRecord::new(["a".into(), "b".into()]), |rec, cmd| {
            apply(&rec, cmd, CFG).unwrap().next
        })
}

#[test]
fn asking_again_opens_a_fresh_gate() {
    let ask = Command::AgentAskHuman { agent: "a".into() };
    let rec = run(&[
        claim("a"),
        ask.clone(),
        Command::HumanApprove { principal: human() },
        Command::HumanHandoff {
            principal: human(),
            next_target: Target::Any,
        },
        claim("a"),
        ask,
    ]);
    assert_eq!(rec.state, ThreadState::Inbox);
    assert!(rec.approval.pending);
    assert_eq!(rec.approval.approved_by, None);
}

#[test]
fn a_settle_retry_is_rejected_before_any_second_commit() {
    let human_settle = Command::HumanSettle { principal: human() };
    let agent_settle = Command::AgentSettle { agent: "b".into() };
    for settle in [&human_settle, &agent_settle] {
        let rec = run(&[
            claim("a"),
            Command::AgentHandoff {
                agent: "a".into(),
                next_target: Target::Any,
            },
            claim("b"),
            settle.clone(),
        ]);
        assert_eq!(rec.state, ThreadState::Settled);
        // Only an Ok outcome can cause a store write or an event.
        assert_eq!(
            apply(&rec, &human_settle, CFG),
            Err(TransitionError::InvalidState)
        );
        for agent in ["a", "b"] {
            let retry = Command::AgentSettle {
                agent: agent.into(),
            };
            assert_eq!(
                apply(&rec, &retry, CFG),
                Err(TransitionError::NotActiveOwner {
                    agent: agent.into()
                })
            );
        }
    }
}

#[test]
fn a_claim_needs_a_representable_future_deadline() {
    for (clock, ttl) in [(u64::MAX, 1), (0, 0)] {
        let rec = run(&[Command::Tick { now: clock }]);
        assert_eq!(
            apply(
                &rec,
                &claim("a"),
                Config {
                    lease_ttl: ttl,
                    ..CFG
                }
            ),
            Err(TransitionError::NotClaimable { agent: "a".into() })
        );
    }
    let rec = run(&[Command::Tick { now: u64::MAX - 1 }, claim("a")]);
    assert_eq!(
        rec.state,
        ThreadState::Working {
            owner: "a".into(),
            lease_until: u64::MAX
        }
    );
}

const AGENTS: [&str; 5] = ["a", "b", "c", "d", "e"];

// Generate enabled commands from the current state, not a stream of mostly
// rejected commands. Include jumps past a deadline as well as exact ticks.
fn next_step(rng: &mut StdRng, rec: &ThreadRecord) -> Step {
    let id = AGENTS[rng.random_range(0..AGENTS.len())];
    let target = if rng.random_bool(0.5) {
        Target::Any
    } else {
        Target::Agent(id.into())
    };
    let choice = rng.random_range(0..18);
    let cmd = match choice {
        16 => return Step::Post(human()),
        17 => return Step::Post(Principal::Agent { id: id.into() }),
        0 => Command::SetSubscription {
            agent: id.into(),
            mode: [SubMode::Wake, SubMode::Digest, SubMode::Silent][rng.random_range(0..3)],
        },
        1 => Command::Tick {
            now: rec.clock + rng.random_range(1..=6),
        },
        2 if rec.state != ThreadState::Settled => Command::HumanSettle { principal: human() },
        3 if rec.approval.pending => Command::HumanApprove { principal: human() },
        4 | 5 if rec.approval.pending || rec.state == ThreadState::Inbox => {
            return Step::FormAnswered(if choice == 4 {
                Answer::Accept
            } else {
                Answer::Decline
            });
        }
        6 | 7
            if matches!(
                rec.state,
                ThreadState::Inbox | ThreadState::WaitingAgent { .. }
            ) =>
        {
            Command::HumanSnooze {
                principal: human(),
                wake_at: rec.clock + rng.random_range(1..=5),
            }
        }
        _ => match &rec.state {
            ThreadState::WaitingAgent { target } => claim(match target {
                Target::Any => id,
                Target::Agent(agent) => agent,
            }),
            ThreadState::Working { owner, lease_until } => {
                let agent = owner.clone();
                match choice {
                    6 => Command::AgentAck { agent },
                    7 => Command::AgentRenew { agent },
                    8 => Command::Tick { now: *lease_until },
                    9 | 10 if !rec.approval.pending => Command::AgentSettle { agent },
                    11..=13 => Command::AgentAskHuman { agent },
                    _ => Command::AgentHandoff {
                        agent,
                        next_target: target,
                    },
                }
            }
            ThreadState::Snoozed { wake_at } if choice < 12 => Command::Tick { now: *wake_at },
            ThreadState::Settled if choice < 7 => Command::AgentAck { agent: id.into() },
            _ => Command::HumanHandoff {
                principal: human(),
                next_target: target,
            },
        },
    };
    Step::Command(cmd)
}

fn check_gate(step: &Step, old: &ThreadRecord, next: &ThreadRecord) {
    match step {
        Step::Command(Command::AgentAskHuman { .. }) => {
            assert_eq!(next.state, ThreadState::Inbox);
            assert!(next.approval.pending);
            assert!(next.approval.approved_by.is_none());
        }
        Step::Command(Command::HumanApprove {
            principal: Principal::Human { .. },
        })
        | Step::FormAnswered(Answer::Accept)
            if old.approval.pending =>
        {
            assert!(!next.approval.pending);
            assert_eq!(next.approval.approved_by.as_deref(), Some("human"));
        }
        Step::Command(Command::HumanSettle { .. }) => {
            assert!(!next.approval.pending);
            assert_eq!(next.approval.approved_by, old.approval.approved_by);
        }
        Step::FormAnswered(Answer::Decline) => {
            assert!(!next.approval.pending);
            assert_eq!(next.approval.approved_by, None);
        }
        Step::Post(_) => assert_eq!(next, old),
        _ => assert_eq!(next.approval, old.approval),
    }
    if let Step::FormAnswered(answer) = step {
        if old.state == ThreadState::Inbox
            || (old.approval.pending
                && (*answer == Answer::Accept || !matches!(old.state, ThreadState::Working { .. })))
        {
            assert_eq!(
                next.state,
                ThreadState::WaitingAgent {
                    target: Target::Any
                }
            );
            assert_eq!(next.hop_count, 0);
        } else {
            assert_eq!(next.state, old.state);
            assert_eq!(next.hop_count, old.hop_count);
        }
        // No intervening ask: an immediate replay must not resend a wake.
        let repeat = step.run(next, CFG).unwrap();
        assert_eq!(&repeat.next, next);
        assert!(repeat.deliveries.is_empty());
    }
}

#[test]
fn an_inbox_answer_routes_even_when_both_wake_budgets_are_exhausted() {
    let max_wakes = CFG.max_wakes_per_agent.unwrap();
    let mut commands = vec![
        Command::HumanHandoff {
            principal: human(),
            next_target: Target::Any
        };
        max_wakes as usize
    ];
    commands.push(claim("a"));
    commands.push(Command::AgentAskHuman { agent: "a".into() });
    let inbox = run(&commands);
    assert_eq!(inbox.state, ThreadState::Inbox);
    assert!(inbox.approval.pending);
    assert!(inbox.wakes_sent.values().all(|&n| n == max_wakes));
    for answer in [Answer::Accept, Answer::Decline] {
        let step = Step::FormAnswered(answer);
        let out = step.run(&inbox, CFG).unwrap();
        assert!(out.deliveries.is_empty());
        check_gate(&step, &inbox, &out.next);
        assert!(!out.next.approval.pending);
        assert_eq!(
            out.next.approval.approved_by.is_some(),
            answer == Answer::Accept
        );
        assert!(apply(&out.next, &claim("b"), CFG).is_ok());
    }
}

#[test]
fn valid_workflows_preserve_gates_leases_and_delivery_limits() {
    let mut rng = StdRng::seed_from_u64(0x5017_5eed);
    let mut accepted = 0;
    let mut declined = 0;
    for sequence in 0..256 {
        let mut rec = ThreadRecord::new(AGENTS.map(String::from));
        for index in 0..100 {
            let step = next_step(&mut rng, &rec);
            let out = step.run(&rec, CFG).unwrap_or_else(|e| {
                panic!("sequence {sequence} step {index}: {step:?} on {rec:?}: {e}")
            });
            assert_eq!(out.deliveries, step.expected_deliveries(&rec, CFG));
            assert!(out.next.clock >= rec.clock);
            if let Some(max_hops) = CFG.max_hops {
                assert!(out.next.hop_count <= max_hops);
            }
            if let Some(max_wakes) = CFG.max_wakes_per_agent {
                assert!(
                    out.next
                        .wakes_sent
                        .values()
                        .chain(out.next.digests_sent.values())
                        .all(|&n| n <= max_wakes)
                );
            }
            match &out.next.state {
                ThreadState::Working { lease_until, .. } => assert!(*lease_until > out.next.clock),
                ThreadState::Snoozed { wake_at } => assert!(*wake_at > out.next.clock),
                ThreadState::Settled => assert!(!out.next.approval.pending),
                _ => {}
            }
            check_guards(&out.next, CFG);
            check_gate(&step, &rec, &out.next);
            if rec.approval.pending
                && let Step::FormAnswered(answer) = step
            {
                match answer {
                    Answer::Accept => accepted += 1,
                    Answer::Decline => declined += 1,
                }
            }
            rec = out.next;
        }
    }
    assert!(accepted > 0 && declined > 0);
    println!("25,600 valid steps: {accepted} accepts and {declined} declines with pending gates");
}
