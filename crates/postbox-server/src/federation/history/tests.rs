use super::*;

#[test]
fn randomized_histories_are_bounded_and_only_record_observed_edges() {
    // Mix equivalent repeated calls, skipped sweeps and exact deadline boundaries.
    let mut seed = 0x8ab0_8ba5_8ad1_3386_u64;
    let mut draw = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed as usize
    };
    for _ in 0..100 {
        let mut row = SessionHistory {
            peer: "agent@lab".into(),
            handle: "agent".into(),
            last_seen_at: None,
            events: VecDeque::new(),
        };
        let mut now = 1;
        for _ in 0..1000 {
            now += [0, 1, 59, 60, 61, 179, 180, 181, 600][draw() % 9];
            let action = [
                Observation::Tick,
                Observation::Heartbeat,
                Observation::Register,
                Observation::Disconnect,
                Observation::Restart,
            ][draw() % 5];
            let before = row.clone();
            let changed = transition(&mut row, action, now);
            assert_eq!(changed, before.events != row.events);
            assert!(row.events.len() <= MAX_EVENTS);
            assert!(
                row.events
                    .iter()
                    .zip(row.events.iter().skip(1))
                    .all(|(a, b)| a.at >= b.at && a.kind != b.kind)
            );
            match action {
                Observation::Heartbeat | Observation::Register => {
                    assert!(row.active());
                    assert_eq!(row.last_seen_at, Some(now));
                    if !before.active() && !before.events.is_empty() {
                        assert_eq!(row.events[0].kind, Fact::Returned);
                    }
                }
                Observation::Restart | Observation::Disconnect => {
                    assert!(!row.active());
                    assert_eq!(row.last_seen_at, before.last_seen_at);
                    if matches!(action, Observation::Restart) && !before.active() {
                        assert_eq!(before, row, "restarts do not implicate closed sessions");
                    }
                }
                Observation::Tick if !before.active() => assert_eq!(before, row),
                Observation::Tick => {
                    let age = now - before.last_seen_at.unwrap();
                    assert_eq!(row.active(), age < PEER_OFFLINE_AFTER_SECS);
                    if age >= PEER_OFFLINE_AFTER_SECS {
                        assert_eq!(row.events[0].kind, Fact::HeartbeatExpired);
                        assert_eq!(row.events[1].kind, Fact::HeartbeatOverdue);
                    } else if age >= PEER_STALE_AFTER_SECS {
                        assert_eq!(row.events[0].kind, Fact::HeartbeatOverdue);
                    } else {
                        assert_eq!(before, row);
                    }
                }
            }
            assert!(
                !transition(&mut row, action, now),
                "duplicate signal {action:?}"
            );
        }
    }
}

#[test]
fn regular_heartbeats_touch_only_memory_until_the_batched_checkpoint() {
    let state = AppState::new(Store::open_in_memory(Default::default()).unwrap());
    let targets = [("worker@lab".into(), "worker".into())];
    let persisted = || {
        store(&state)
            .unwrap()
            .session_history(SessionLookup::Peer("worker@lab"))
            .unwrap()
            .unwrap()
    };
    lock(&state)
        .unwrap()
        .observe(&state, &targets, Observation::Heartbeat, 1);
    for at in 2..=601 {
        lock(&state)
            .unwrap()
            .observe(&state, &targets, Observation::Heartbeat, at);
        sweep_due(&state, at).unwrap();
        let disk = persisted();
        assert_eq!(disk.events.len(), 1);
        assert_eq!(disk.events[0].kind, Fact::Heartbeat);
        assert_eq!(
            disk.last_seen_at,
            Some(1 + ((at - 1) / CHECKPOINT_SECS) * CHECKPOINT_SECS)
        );
    }
    lock(&state)
        .unwrap()
        .observe(&state, &targets, Observation::Heartbeat, 620);
    lock(&state)
        .unwrap()
        .observe(&state, &targets, Observation::Disconnect, 622);
    let disk = persisted();
    assert_eq!(disk.last_seen_at, Some(620));
    assert_eq!(
        disk.events[0],
        SessionEvent {
            kind: Fact::Disconnected,
            at: 622
        }
    );
    assert!(lock(&state).unwrap().open.is_empty());
}
