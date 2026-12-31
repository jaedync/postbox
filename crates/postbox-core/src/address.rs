//! Who has the address of a session.
//!
//! An address gets private messages, so at each moment at most one window has it. A client names its
//! session and its window, and this module alone decides. `formal/session-address` checks the rules.
//!
//! A window is connected while its event stream is open. That is a fact and no guess: the system closes
//! the stream of a killed process at once. A stream can also break for a moment, so a closed one leaves
//! the address in doubt for a short time, and a claim in that time waits.

use std::collections::{BTreeSet, HashMap};

/// How long a holder that is not connected keeps its address, in milliseconds.
#[derive(Debug, Clone, Copy)]
pub struct Graces {
    /// After the end of a stream. A live client opens its stream again in this time.
    pub stream: u64,
    /// From the registration to the first stream.
    pub start: u64,
    /// After a hub start, and after a heartbeat without a stream: one heartbeat interval and some slack.
    pub back: u64,
}

impl Default for Graces {
    fn default() -> Self {
        Self { stream: 3_000, start: 15_000, back: 35_000 }
    }
}

/// The durable part of a record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Holder {
    /// A name that the user chose. Many windows can use it at the same time, so nobody holds it.
    Shared,
    /// The next window of the session can have it.
    Released { window: String },
    Held { window: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AddressRecord {
    pub address: String,
    pub principal: String,
    pub session: String,
    pub holder: Holder,
    /// Events up to this journal number are not for this session.
    pub since: u64,
    /// Orders the addresses of one session: the greatest was in use last.
    pub used_at: u64,
}

/// What the hub knows of the connection of a holder.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Link {
    Open { streams: BTreeSet<u64> },
    /// Heartbeats arrive, but no stream is open.
    Beating { until: u64 },
    Closed { until: u64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Free,
    Connected,
    InDoubt { until: u64 },
}

/// How an address without a record is used now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Usage {
    /// This hub never saw it.
    Unknown,
    /// It belongs to the principal that asks, and no client uses it.
    Idle,
    /// Another principal owns it, or a client without a session uses it.
    Taken,
}

/// A window asks for the address of its session.
#[derive(Debug, Clone)]
pub struct Claim<'a> {
    pub principal: &'a str,
    pub session: &'a str,
    pub window: &'a str,
    /// The address that this running window has, when the hub lost its record.
    pub current: Option<&'a str>,
    /// Addresses that the session file names, the latest first.
    pub last: &'a [String],
    /// A new name for a session that has no address.
    pub name: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Grant(AddressRecord),
    /// A holder can still come back. Ask again at this time.
    Wait { until: u64 },
    /// The new name is in use. Ask again with another one.
    NameTaken,
}

/// The window does not have the address. It must claim again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NotHeld;

/// Another window has the address.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InUse;

#[derive(Debug, Default)]
pub struct AddressBook {
    graces: Graces,
    records: HashMap<String, AddressRecord>,
    links: HashMap<String, Link>,
    back_until: u64,
    last_use: u64,
    last_stream: u64,
}

impl AddressBook {
    pub fn new(graces: Graces) -> Self {
        Self { graces, ..Self::default() }
    }

    /// The state after a hub start. Each holder has time to come back.
    pub fn restore(records: Vec<AddressRecord>, graces: Graces, now: u64) -> Self {
        Self {
            graces,
            last_use: records.iter().map(|r| r.used_at).max().unwrap_or(0),
            records: records.into_iter().map(|r| (r.address.clone(), r)).collect(),
            links: HashMap::new(),
            back_until: now + graces.back,
            last_stream: 0,
        }
    }

    pub fn get(&self, address: &str) -> Option<&AddressRecord> {
        self.records.get(address)
    }

    pub fn records(&self) -> impl Iterator<Item = &AddressRecord> {
        self.records.values()
    }

    fn phase(&self, record: &AddressRecord, now: u64) -> Phase {
        if !matches!(record.holder, Holder::Held { .. }) {
            return Phase::Free;
        }
        let until = match self.links.get(&record.address) {
            Some(Link::Open { .. }) => return Phase::Connected,
            Some(Link::Beating { until }) if now < *until => return Phase::Connected,
            Some(Link::Beating { .. }) => return Phase::Free,
            Some(Link::Closed { until }) => *until,
            None => self.back_until,
        };
        if now < until { Phase::InDoubt { until } } else { Phase::Free }
    }

    fn next_use(&mut self, now: u64) -> u64 {
        self.last_use = now.max(self.last_use + 1);
        self.last_use
    }

    /// Decide a claim. Save a granted record, then `commit` it.
    pub fn decide(&self, claim: &Claim<'_>, usage: impl Fn(&str) -> Usage, head: u64, now: u64) -> Decision {
        let grant = |address: &str, since: u64| {
            Decision::Grant(AddressRecord {
                address: address.to_owned(),
                principal: claim.principal.to_owned(),
                session: claim.session.to_owned(),
                holder: Holder::Held { window: claim.window.to_owned() },
                since,
                used_at: now.max(self.last_use + 1),
            })
        };
        let latest = |best: Option<&AddressRecord>, r: &AddressRecord| best.is_none_or(|b| r.used_at > b.used_at);
        let (mut own, mut free, mut doubt) = (None, None, None);
        for record in self.records.values() {
            if record.principal != claim.principal || record.session != claim.session {
                continue;
            }
            let window = match &record.holder {
                Holder::Shared => continue,
                Holder::Held { window } | Holder::Released { window } => window,
            };
            match self.phase(record, now) {
                _ if window == claim.window => {
                    if latest(own, record) {
                        own = Some(record);
                    }
                }
                Phase::Connected => {}
                Phase::InDoubt { until } => doubt = doubt.max(Some(until)),
                Phase::Free if latest(free, record) => free = Some(record),
                Phase::Free => {}
            }
        }
        // A window that starts again or lost the answer keeps its own address.
        if let Some(record) = own {
            return grant(&record.address, record.since);
        }
        // No record: this hub has a new database, or the address is from a client without sessions. After a hub
        // start, the client that has it now can still arrive.
        let open = |address: &str| !self.records.contains_key(address) && usage(address) != Usage::Taken;
        let take = |address: &str| {
            if now < self.back_until { Decision::Wait { until: self.back_until } } else { grant(address, 0) }
        };
        if let Some(address) = claim.current.filter(|a| open(a)) {
            return if usage(address) == Usage::Unknown { grant(address, 0) } else { take(address) };
        }
        if let Some(until) = doubt {
            return Decision::Wait { until };
        }
        if let Some(record) = free {
            return grant(&record.address, record.since);
        }
        if let Some(address) = claim.last.iter().find(|a| open(a)) {
            return take(address);
        }
        if !self.records.contains_key(claim.name) && usage(claim.name) == Usage::Unknown {
            grant(claim.name, head)
        } else {
            Decision::NameTaken
        }
    }

    pub fn commit(&mut self, record: AddressRecord, now: u64) {
        self.last_use = self.last_use.max(record.used_at);
        // A window can claim again while its stream is open.
        if !matches!(self.links.get(&record.address), Some(Link::Open { .. })) {
            self.links.insert(record.address.clone(), Link::Closed { until: now + self.graces.start });
        }
        self.records.insert(record.address.clone(), record);
    }

    /// The record of a name that the user chose. `known` says that the session file names it.
    pub fn share(
        &self,
        principal: &str,
        session: &str,
        address: &str,
        known: bool,
        head: u64,
        now: u64,
    ) -> Result<AddressRecord, InUse> {
        self.check_free(address, now)?;
        let since = match self.records.get(address) {
            Some(r) if r.principal == principal && r.session == session => r.since,
            // Another session used the name, and it got the messages.
            Some(_) => head,
            None if known => 0,
            None => head,
        };
        Ok(AddressRecord {
            address: address.to_owned(),
            principal: principal.to_owned(),
            session: session.to_owned(),
            holder: Holder::Shared,
            since,
            used_at: now.max(self.last_use + 1),
        })
    }

    /// A client without a window can use an address only while no window has it.
    pub fn check_free(&self, address: &str, now: u64) -> Result<(), InUse> {
        match self.records.get(address).map(|r| self.phase(r, now)) {
            None | Some(Phase::Free) => Ok(()),
            Some(Phase::Connected | Phase::InDoubt { .. }) => Err(InUse),
        }
    }

    pub fn forget(&mut self, address: &str) -> bool {
        self.links.remove(address);
        self.records.remove(address).is_some()
    }

    pub fn check(&self, address: &str, principal: &str, window: &str) -> Result<(), NotHeld> {
        match self.records.get(address) {
            Some(AddressRecord { principal: p, holder: Holder::Held { window: w }, .. })
                if p == principal && w == window => Ok(()),
            _ => Err(NotHeld),
        }
    }

    /// Open the event stream of a window. The number names the stream when it closes.
    pub fn open(&mut self, address: &str, principal: &str, window: &str) -> Result<u64, NotHeld> {
        self.check(address, principal, window)?;
        self.last_stream += 1;
        let id = self.last_stream;
        match self.links.get_mut(address) {
            Some(Link::Open { streams }) => {
                streams.insert(id);
            }
            _ => {
                self.links.insert(address.to_owned(), Link::Open { streams: BTreeSet::from([id]) });
            }
        }
        Ok(id)
    }

    /// Close a stream. The close of an old stream can arrive after the window opened a new one.
    /// Returns the record to save when the last one closed.
    pub fn close(&mut self, address: &str, stream: u64, now: u64) -> Option<AddressRecord> {
        let Some(Link::Open { streams }) = self.links.get_mut(address) else { return None };
        if !streams.remove(&stream) || !streams.is_empty() {
            return None;
        }
        self.links.insert(address.to_owned(), Link::Closed { until: now + self.graces.stream });
        let used_at = self.next_use(now);
        let record = self.records.get_mut(address)?;
        record.used_at = used_at;
        Some(record.clone())
    }

    pub fn beat(&mut self, address: &str, principal: &str, window: &str, now: u64) -> Result<(), NotHeld> {
        self.check(address, principal, window)?;
        if !matches!(self.links.get(address), Some(Link::Open { .. })) {
            self.links.insert(address.to_owned(), Link::Beating { until: now + self.graces.back });
        }
        Ok(())
    }

    /// A clean stop. Returns the record to save.
    pub fn release(
        &mut self,
        address: &str,
        principal: &str,
        window: &str,
        now: u64,
    ) -> Result<AddressRecord, NotHeld> {
        self.check(address, principal, window)?;
        self.links.remove(address);
        let used_at = self.next_use(now);
        let record = self.records.get_mut(address).ok_or(NotHeld)?;
        record.holder = Holder::Released { window: window.to_owned() };
        record.used_at = used_at;
        Ok(record.clone())
    }
}
