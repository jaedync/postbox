//! Replay each trace of `formal/session-address` against the real `AddressBook`, and compare every answer and every
//! record.

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;

use flate2::read::GzDecoder;
use postbox_core::address::{AddressBook, AddressRecord, Claim, Decision, Graces, Holder, LastUse, Usage};
use serde_json::Value;

/// The graces of the model.
const GRACES: Graces = Graces { stream: 1, start: 2, back: 2 };

fn num(v: &Value) -> u64 {
    v["#bigint"].as_str().map_or_else(|| v.as_u64().unwrap(), |n| n.parse().unwrap())
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap()
}

fn pairs(map: &Value) -> impl Iterator<Item = (&str, &Value)> {
    map["#map"].as_array().unwrap().iter().map(|pair| (text(&pair[0]), &pair[1]))
}

fn of<'a>(map: &'a Value, key: &str) -> Option<&'a Value> {
    pairs(map).find(|(k, _)| *k == key).map(|(_, v)| v)
}

fn texts(list: &Value) -> Vec<String> {
    list.as_array().unwrap().iter().map(|v| text(v).to_owned()).collect()
}

fn who(state: &Value, window: &str) -> (&'static str, &'static str, &'static str) {
    match (window, text(&state["stranger"]["tag"])) {
        ("other", "Thief") => ("q", "s", "file"),
        ("other", _) => ("p", "t", "copy"),
        _ => ("p", "s", "file"),
    }
}

/// `addresses.rs usages()` gives these facts in the hub.
fn usage(state: &Value, principal: &str, address: &str) -> Usage {
    let old_client = address == "a" && state["old"]["tag"] == "Known";
    match of(&state["owners"], address).map(text) {
        Some(owner) if owner != principal => Usage::Taken,
        _ if old_client => Usage::Taken,
        Some(_) => Usage::Idle,
        None => Usage::Unknown,
    }
}

/// The model counts the time that is left, and uses the number of a closed stream again. The book has a clock and gives
/// each stream a new number.
struct Replay {
    book: AddressBook,
    now: u64,
    streams: BTreeMap<(String, u64), u64>,
}

/// Run one step of the model and return the answer in the words of the model.
fn step(replay: &mut Replay, old: &Value, new: &Value) -> Option<(String, Option<String>)> {
    let picks = &new["mbt::nondetPicks"];
    let pick = |name: &str| &picks[name]["value"];
    let Replay { book, now, streams } = replay;
    let now_at = now;
    let now = *now_at;
    let said = |ok: bool| Some((if ok { "Accepted" } else { "Refused" }.to_owned(), None));
    let action = text(&new["mbt::actionTaken"]);
    match action {
        "claim" => {
            let (window, name) = (text(pick("w")), text(pick("name")));
            let (principal, session, file) = who(old, window);
            let current = text(&of(&old["windows"], window).unwrap()["address"]);
            let mut last = texts(of(&old["files"], file).unwrap());
            last.reverse();
            let claim = Claim {
                principal,
                session,
                window,
                current: Some(current).filter(|a| !a.is_empty()),
                last: &last,
                name,
            };
            let head = old["log"].as_array().unwrap().len() as u64;
            // The hub always gets a name. An empty one stands for a name in use.
            let facts = |a: &str| if a.is_empty() { Usage::Taken } else { usage(old, principal, a) };
            Some(match book.decide(&claim, facts, head, now) {
                Decision::Grant(record) => {
                    let address = record.address.clone();
                    let idle = book.idle(&claim, &address, facts, now);
                    // The model keeps the whole answer while it is on its way.
                    if pick("heard") == false {
                        let mut model = texts(&of(&new["late"], window).unwrap()["idle"]["#set"]);
                        model.sort_unstable();
                        assert_eq!(idle, model, "the idle addresses");
                    }
                    book.commit(book.hand_over(record, &idle, facts, now), now);
                    ("Granted".into(), Some(address))
                }
                Decision::Wait { until } => ("Wait".into(), Some((until - now).to_string())),
                Decision::NameTaken => ("NameTaken".into(), None),
            })
        }
        "open" | "beat" | "quit" => {
            let window = text(pick("w"));
            let (principal, ..) = who(old, window);
            let address = text(&of(&old["windows"], window).unwrap()["address"]);
            said(match action {
                "open" => {
                    let stream = book.open(address, principal, window);
                    if let Ok((stream, _)) = stream {
                        let model = num(&of(&new["windows"], window).unwrap()["stream"]);
                        streams.insert((address.to_owned(), model), stream);
                    }
                    stream.is_ok()
                }
                "beat" => book.beat(address, principal, window, now).is_ok(),
                _ => book.release(address, principal, window, now).is_ok(),
            })
        }
        "close" => {
            let key = (text(pick("a")).to_owned(), num(pick("stream")));
            book.close(&key.0, streams[&key], now);
            None
        }
        "oldRegisters" => {
            let free = book.check_free("a", now).is_ok();
            if free {
                book.forget("a");
            }
            said(free)
        }
        "hubStarts" => {
            let kept = if pick("newDatabase") == true { Vec::new() } else { book.records().cloned().collect() };
            (*book, _) = AddressBook::restore(kept, GRACES, now);
            None
        }
        "tick" => {
            *now_at += 1;
            None
        }
        "start" | "breaks" | "kill" | "send" | "oldStops" | "asks" | "hears" => None,
        other => panic!("no code for the action {other}"),
    }
}

/// Is the address free for another client now? The model has the same facts in `links`.
fn is_free(state: &Value, address: &str, held: bool) -> bool {
    !held
        || match of(&state["links"], address) {
            None => num(&state["back"]) == 0,
            Some(link) => link["tag"] == "Closed" && num(&link["value"]) == 0,
        }
}

fn compare(book: &AddressBook, now: u64, state: &Value) {
    let records: BTreeMap<&str, &AddressRecord> = book.records().map(|r| (r.address.as_str(), r)).collect();
    assert_eq!(records.keys().copied().collect::<Vec<_>>(), {
        let mut names: Vec<_> = pairs(&state["records"]).map(|(a, _)| a).collect();
        names.sort_unstable();
        names
    });
    for (address, model) in pairs(&state["records"]) {
        let record = records[address];
        let window = text(&model["window"]).to_owned();
        let held = model["held"] == true;
        assert_eq!(record.principal, text(&model["id"]["principal"]), "{address}");
        assert_eq!(record.session, text(&model["id"]["session"]), "{address}");
        assert_eq!(record.since, num(&model["since"]), "{address}");
        assert_eq!(record.holder, if held { Holder::Held { window } } else { Holder::Released { window } });
        assert_eq!(book.check_free(address, now).is_ok(), is_free(state, address, held), "{address} is free");
    }
    // An open stream has no time of a last use yet.
    let mut order: Vec<_> = records.values().filter(|r| r.used_at != LastUse::Now).collect();
    order.sort_unstable_by_key(|r| r.used_at);
    let mut model = texts(&state["order"]);
    model.retain(|a| records[a.as_str()].used_at != LastUse::Now);
    assert_eq!(order.iter().map(|r| r.address.clone()).collect::<Vec<_>>(), model, "the last use");
}

#[test]
fn the_address_book_does_what_the_model_does() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../formal/session-address/traces.itf.jsonl.gz");
    let lines = BufReader::new(GzDecoder::new(File::open(path).unwrap())).lines();
    let (mut traces, mut steps) = (0, 0);
    let mut seen = BTreeMap::<String, usize>::new();
    for line in lines {
        let trace: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let states = trace["states"].as_array().unwrap();
        let mut replay = Replay { book: AddressBook::new(GRACES), now: 1_000, streams: BTreeMap::new() };
        for (at, pair) in states.windows(2).enumerate() {
            let (old, new) = (&pair[0], &pair[1]);
            let action = text(&new["mbt::actionTaken"]);
            let run = std::panic::AssertUnwindSafe(|| {
                if let Some((tag, value)) = step(&mut replay, old, new) {
                    let answer = &new["answer"];
                    assert_eq!(tag, text(&answer["tag"]));
                    if let Some(value) = value {
                        let model = &answer["value"];
                        assert_eq!(value, model.as_str().map_or_else(|| num(model).to_string(), str::to_owned));
                    }
                }
                compare(&replay.book, replay.now, new);
            });
            if let Err(panic) = std::panic::catch_unwind(run) {
                let why = panic.downcast_ref::<String>().cloned().unwrap_or_default();
                panic!("MISMATCH trace {traces} step {} ({action}): {why}", at + 1);
            }
            *seen.entry(format!("{action}:{}", text(&new["answer"]["tag"]))).or_default() += 1;
            steps += 1;
        }
        traces += 1;
    }
    println!("{traces} traces, {steps} steps: {seen:?}");
    assert!(traces >= 100);
    for kind in [
        "claim:Granted", "claim:Wait", "claim:NameTaken", "open:Accepted", "open:Refused", "beat:Accepted",
        "beat:Refused", "quit:Accepted", "quit:Refused", "oldRegisters:Accepted", "oldRegisters:Refused",
        "close:Nothing", "hubStarts:Nothing",
    ] {
        assert!(seen.contains_key(kind), "no trace has {kind}");
    }
}
