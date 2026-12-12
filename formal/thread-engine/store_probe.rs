//! Standalone platform check. See README.md for the offline build command.
//! Keep the production dependency direction: the store depends on the core.

use postbox_core::{Command, Config, Principal, Target, ThreadState, TransitionError};
use postbox_store::{Store, StoreError};

fn post_pair(store: &mut Store, id: &str, at: u64) -> Result<(), StoreError> {
    let before = store.get_thread(id)?;
    let count = store.list_messages(id)?.len();
    for author in [
        Principal::Human { id: "h".into() },
        Principal::Agent { id: "a".into() },
    ] {
        store.append_message(id, &author, "comment", "Synthetic reply", at)?;
        let after = store.get_thread(id)?;
        assert_eq!(after.record, before.record);
        assert_eq!(after.updated_at, at);
    }
    assert_eq!(store.list_messages(id)?.len(), count + 2);
    Ok(())
}

#[test]
fn messages_preserve_all_phases_and_refused_retries_do_not_commit() -> Result<(), StoreError> {
    let mut store = Store::open_in_memory(Config {
        lease_ttl: 2,
        ..Config::default()
    })?;
    let human = Principal::Human { id: "h".into() };
    let a = Principal::Agent { id: "a".into() };
    let b = Principal::Agent { id: "b".into() };
    let thread = store.create_thread(
        "workflow",
        "Synthetic thread",
        ThreadState::WaitingAgent {
            target: Target::Any,
        },
        [],
        0,
    )?;
    let id = &thread.id;
    post_pair(&mut store, id, 1)?;
    let claim = |agent: &str| Command::AgentClaim {
        agent: agent.into(),
    };
    store.apply_command(id, &claim("a"), &a, 2)?;
    // Messages do not tick even at a deadline. The next command does.
    post_pair(&mut store, id, 4)?;
    let reclaimed = store.apply_command(id, &claim("b"), &b, 4)?;
    assert_eq!(
        reclaimed.next.state,
        ThreadState::Working {
            owner: "b".into(),
            lease_until: 6
        }
    );
    store.apply_command(id, &Command::AgentAskHuman { agent: "b".into() }, &b, 5)?;
    post_pair(&mut store, id, 6)?;
    let snooze = Command::HumanSnooze {
        principal: human.clone(),
        wake_at: 9,
    };
    store.apply_command(id, &snooze, &human, 7)?;
    post_pair(&mut store, id, 9)?;
    let settle = Command::HumanSettle {
        principal: human.clone(),
    };
    store.apply_command(id, &settle, &human, 9)?;
    post_pair(&mut store, id, 10)?;

    let before = store.get_thread(id)?;
    assert_eq!(before.record.state, ThreadState::Settled);
    assert!(!before.record.approval.pending);
    assert_eq!(before.record.approval.approved_by, None);
    assert!(matches!(
        store.apply_command(id, &settle, &human, 11),
        Err(StoreError::Transition(TransitionError::InvalidState))
    ));
    let retry = Command::AgentSettle { agent: "b".into() };
    assert!(matches!(
        store.apply_command(id, &retry, &b, 12),
        Err(StoreError::Transition(
            TransitionError::NotActiveOwner { .. }
        ))
    ));
    let after = store.get_thread(id)?;
    assert_eq!(after.record, before.record);
    assert_eq!(after.updated_at, before.updated_at);
    Ok(())
}
