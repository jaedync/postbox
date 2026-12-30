//! An agent can wake other agents with a post. Each thread has a limit, so that two agents cannot wake each other
//! without end.
use postbox_core::{Config, Principal};
use postbox_store::notifications::Recipient;
use postbox_store::{Store, StoredMessage, agent_wakes::DEFAULT_WAKES_PER_HOUR};
use rand::{Rng, SeedableRng, rngs::StdRng};

const HOUR: u64 = 3600;
const PEERS: [&str; 3] = ["a@one", "b@one", "c@one"];

fn open(limit: u32) -> (Store, String) {
    let mut store = Store::open_in_memory(Config::default()).unwrap();
    store.set_agent_wakes_per_hour(limit);
    let id = thread(&mut store, "topic");
    (store, id)
}

fn thread(store: &mut Store, slug: &str) -> String {
    store.create_thread(slug, "Topic", Store::target_any(), [], 1).unwrap().id
}

fn post(store: &mut Store, thread: &str, principal: &Principal, now: u64) -> StoredMessage {
    store.append_message(thread, principal, "message", "text", now).unwrap()
}

fn agent() -> Principal {
    Principal::Agent { id: "agents".into() }
}

fn owner() -> Principal {
    Principal::Human { id: "owner".into() }
}

/// Post as an agent and wake so many agents. Return how many it woke.
fn wake(store: &mut Store, thread: &str, count: usize, now: u64) -> usize {
    let msg = post(store, thread, &agent(), now);
    let to: Vec<_> = PEERS[..count]
        .iter()
        .map(|address| Recipient { address, principal: "agents" })
        .collect();
    let woken = store.wake_agents(&msg, &to, now).unwrap();
    for (receipt, recipient) in woken.iter().zip(&to) {
        assert_eq!(receipt.notify_peer, recipient.address, "the first names win");
        assert_eq!((&receipt.message_id, receipt.requested_at), (&msg.id, now));
    }
    woken.len()
}

#[test]
fn a_thread_has_a_limit_of_agent_wakes_in_an_hour() {
    let (mut store, id) = open(4);
    assert_eq!(wake(&mut store, &id, 3, 100), 3);
    assert_eq!(wake(&mut store, &id, 3, 200), 1, "one of four is left");
    assert_eq!(wake(&mut store, &id, 1, 100 + HOUR - 1), 0);
    assert_eq!(wake(&mut store, &id, 3, 100 + HOUR), 3, "the first three are an hour old");
    assert_eq!(wake(&mut store, &id, 1, 100 + HOUR), 0);
    let other = thread(&mut store, "other");
    assert_eq!(wake(&mut store, &other, 2, 100 + HOUR), 2, "each thread has its own limit");
}

#[test]
fn a_post_of_a_person_starts_the_count_again() {
    let (mut store, id) = open(2);
    assert_eq!(wake(&mut store, &id, 3, 100), 2);
    post(&mut store, &id, &agent(), 101);
    assert_eq!(wake(&mut store, &id, 1, 102), 0, "a post of an agent does not");
    post(&mut store, &id, &owner(), 102);
    assert_eq!(wake(&mut store, &id, 3, 102), 2);
}

#[test]
fn a_limit_of_zero_turns_agent_wakes_off() {
    let (mut store, id) = open(0);
    assert_eq!(wake(&mut store, &id, 2, 100), 0);
    assert_eq!(store.list_messages(&id).unwrap().len(), 1, "the post stays");
}

#[test]
fn the_default_limit_is_high_enough_for_real_work() {
    let store = Store::open_in_memory(Config::default()).unwrap();
    assert_eq!(store.agent_wakes_per_hour(), DEFAULT_WAKES_PER_HOUR);
    assert_eq!(DEFAULT_WAKES_PER_HOUR, 60);
}

/// Random posts of agents and people in two threads, with a clock that also jumps back, against a plain count.
#[test]
fn any_order_of_posts_keeps_the_limit() {
    for seed in 0..200 {
        let mut rng = StdRng::seed_from_u64(seed);
        let limit = rng.random_range(1..6u32);
        let (mut store, first) = open(limit);
        let threads = [first, thread(&mut store, "other")];
        // For each thread: the times of the wakes since the last post of a person.
        let mut log = [Vec::new(), Vec::new()];
        let mut now = 10 * HOUR;
        for step in 0..60 {
            now = match rng.random_range(0..10) {
                0 => now - rng.random_range(0..HOUR / 2),
                1 => now + HOUR,
                _ => now + rng.random_range(0..HOUR / 6),
            };
            let t = rng.random_range(0..2);
            if rng.random_range(0..8) == 0 {
                post(&mut store, &threads[t], &owner(), now);
                log[t].clear();
                continue;
            }
            let asked = rng.random_range(1..=3);
            let recent = log[t].iter().filter(|&&at| at + HOUR > now).count();
            let expect = asked.min((limit as usize).saturating_sub(recent));
            let got = wake(&mut store, &threads[t], asked, now);
            assert_eq!(got, expect, "seed {seed} step {step} limit {limit}");
            log[t].extend(std::iter::repeat_n(now, got));
        }
    }
}
