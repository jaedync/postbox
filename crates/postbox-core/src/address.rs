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
    /// The next window of the session can have it. The window is the last one, or the one that goes on with its work.
    Released { window: String },
    Held { window: String },
}

/// Orders the addresses of one session. The time of a hub stop is not known, so an open stream has no time yet:
/// whatever ran until the hub stopped was in use last.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum LastUse {
    At(u64),
    /// Its stream is open.
    Now,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AddressRecord {
    pub address: String,
    pub principal: String,
    pub session: String,
    pub holder: Holder,
    /// Events up to this journal number are not for this session.
    pub since: u64,
    pub used_at: LastUse,
}

/// What the hub knows of the connection of a holder.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Link {
    Open { streams: BTreeSet<u64> },
    /// Heartbeats arrive, but no stream is open. The doubt goes on until its time: the window can still go on with the
    /// work of another one, and not know it yet.
    Beating { doubt: u64, until: u64 },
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

/// A name without a machine means the address on each machine.
pub fn means(name: &str, address: &str) -> bool {
    name == address || address.split_once('@').is_some_and(|(short, _)| short == name)
}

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

    /// The state after a hub start. Each holder has time to come back. Save the records that it returns: a stream that
    /// was open at the stop has its time now.
    pub fn restore(mut records: Vec<AddressRecord>, graces: Graces, now: u64) -> (Self, Vec<AddressRecord>) {
        records.sort_by(|a, b| (a.used_at, &a.address).cmp(&(b.used_at, &b.address)));
        let mut book = Self { graces, back_until: now + graces.back, ..Self::default() };
        let mut stopped = Vec::new();
        for mut record in records {
            match record.used_at {
                LastUse::At(at) => book.last_use = at,
                LastUse::Now => {
                    record.used_at = book.next_use(now);
                    stopped.push(record.clone());
                }
            }
            book.records.insert(record.address.clone(), record);
        }
        (book, stopped)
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
            Some(Link::Beating { doubt, .. }) if now < *doubt => *doubt,
            Some(Link::Beating { until, .. }) if now < *until => return Phase::Connected,
            Some(Link::Beating { .. }) => return Phase::Free,
            Some(Link::Closed { until }) => *until,
            None => self.back_until,
        };
        if now < until { Phase::InDoubt { until } } else { Phase::Free }
    }

    fn later(&self, now: u64) -> LastUse {
        LastUse::At(now.max(self.last_use + 1))
    }

    fn next_use(&mut self, now: u64) -> LastUse {
        self.last_use = now.max(self.last_use + 1);
        LastUse::At(self.last_use)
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
                used_at: self.later(now),
            })
        };
        let latest = |best: Option<&AddressRecord>, r: &AddressRecord| best.is_none_or(|b| r.used_at > b.used_at);
        let (mut own, mut left, mut free, mut doubt) = (None, None, None, None);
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
                    let mine = if matches!(record.holder, Holder::Held { .. }) { &mut own } else { &mut left };
                    if latest(*mine, record) {
                        *mine = Some(record);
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
        let current = claim.current.filter(|a| open(a));
        if let Some(address) = current.filter(|a| usage(a) == Usage::Unknown) {
            return grant(address, 0);
        }
        if let Some(until) = doubt {
            return Decision::Wait { until };
        }
        // An older client had it while this window slept. Another window can go on with its work, so this comes after the doubt.
        if let Some(address) = current {
            return take(address);
        }
        // A window that let its address go comes after the doubt: the one that goes on with its work writes that first.
        if let Some(record) = left.or(free) {
            return grant(&record.address, record.since);
        }
        // Older clients chose short random names, so two sessions can have one address with an owner and without a record.
        // It goes to the session that had it last: the latest address in its file.
        let is_ours = |(place, a): &(usize, &String)| open(a) && (*place == 0 || usage(a) == Usage::Unknown);
        if let Some((_, address)) = claim.last.iter().enumerate().find(is_ours) {
            return take(address);
        }
        if !self.records.contains_key(claim.name) && usage(claim.name) == Usage::Unknown {
            grant(claim.name, head)
        } else {
            Decision::NameTaken
        }
    }

    /// No window uses this address, and no window that runs goes on with its work.
    fn is_idle(&self, record: &AddressRecord, now: u64) -> bool {
        let runs = |window: &str| {
            let held = |r: &AddressRecord| matches!(&r.holder, Holder::Held { window: w } if w == window);
            self.records.values().any(|r| held(r) && self.phase(r, now) != Phase::Free)
        };
        match &record.holder {
            Holder::Shared => false,
            Holder::Held { .. } => self.phase(record, now) == Phase::Free,
            Holder::Released { window } => !runs(window),
        }
    }

    /// A window of the session ended, and nobody went on with its work: a window that runs must claim again.
    pub fn is_work_left(&self, address: &str, now: u64) -> bool {
        self.records.get(address).is_some_and(|own| {
            let mut others = self.records.values().filter(|r| r.address != address && r.principal == own.principal);
            others.any(|r| r.session == own.session && self.is_idle(r, now))
        })
    }

    /// The other addresses of the session that no window uses. The window that gets `granted` goes on with their work.
    /// An address without a record is from another database, where its window can still come back, or a client without
    /// sessions has it or had it. Such a client can take the address of a window that sleeps, but not its questions.
    pub fn idle(&self, claim: &Claim<'_>, granted: &str, usage: impl Fn(&str) -> Usage, now: u64) -> Vec<String> {
        let is_settled = now >= self.back_until;
        let named = claim.last.iter().map(String::as_str).chain(claim.current);
        let unrecorded = named.filter(|a| !self.records.contains_key(*a) && (is_settled || usage(a) != Usage::Unknown));
        let recorded = self.records.values().filter(|r| r.principal == claim.principal && r.session == claim.session);
        let mut idle: Vec<String> = recorded
            .filter(|r| match r.holder {
                Holder::Shared => is_settled && usage(&r.address) == Usage::Idle,
                // The answer to its last claim can get lost.
                Holder::Released { ref window } if window == claim.window => true,
                Holder::Released { .. } | Holder::Held { .. } => self.is_idle(r, now),
            })
            .map(|r| r.address.clone())
            .chain(unrecorded.map(str::to_owned))
            .filter(|address| address != granted)
            .collect();
        idle.sort_unstable();
        idle.dedup();
        idle
    }

    /// The records to save and to `commit` for a grant: the address, and the idle ones. A holder of an idle one that
    /// comes back must claim again, and it learns then what it does not have any more. An idle address that this
    /// database never saw gets a record too, and it was in use before each address with one. An address with an owner
    /// and without a record gets none: it can be the present address of another session.
    pub fn hand_over(
        &self,
        granted: AddressRecord,
        idle: &[String],
        usage: impl Fn(&str) -> Usage,
        now: u64,
    ) -> Vec<AddressRecord> {
        let window = match &granted.holder {
            Holder::Held { window } => window.clone(),
            Holder::Shared | Holder::Released { .. } => return vec![granted],
        };
        let times = self.records.values().filter_map(|r| match r.used_at {
            LastUse::At(at) => Some(at),
            LastUse::Now => None,
        });
        let mut first = times.min().unwrap_or(now);
        let mut records = vec![granted.clone()];
        for address in idle.iter().rev() {
            let record = match self.records.get(address) {
                Some(record) => record.clone(),
                None if usage(address) != Usage::Unknown => continue,
                None => {
                    first = first.saturating_sub(1);
                    AddressRecord { address: address.clone(), since: 0, used_at: LastUse::At(first), ..granted.clone() }
                }
            };
            if record.holder != Holder::Shared {
                records.push(AddressRecord { holder: Holder::Released { window: window.clone() }, ..record });
            }
        }
        records
    }

    /// Save the records before this. A window that asks has no stream. It opens one when it has the answer and the work of
    /// the idle addresses, and until then other claims wait. A stream from before the claim counts no more.
    pub fn commit(&mut self, records: Vec<AddressRecord>, now: u64) {
        for record in records {
            if let LastUse::At(at) = record.used_at {
                self.last_use = self.last_use.max(at);
            }
            if matches!(record.holder, Holder::Released { .. }) {
                self.links.remove(&record.address);
            } else {
                self.links.insert(record.address.clone(), Link::Closed { until: now + self.graces.start });
            }
            self.records.insert(record.address.clone(), record);
        }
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
            used_at: self.later(now),
        })
    }

    /// A client without a window can use an address only while no window has it. A name without a machine means
    /// each address with this name.
    pub fn check_free(&self, address: &str, now: u64) -> Result<(), InUse> {
        let is_free = |r: &AddressRecord| self.phase(r, now) == Phase::Free;
        let all_free = if address.contains('@') {
            self.records.get(address).is_none_or(is_free)
        } else {
            self.records.values().filter(|r| means(address, &r.address)).all(is_free)
        };
        if all_free { Ok(()) } else { Err(InUse) }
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

    /// Open the event stream of a window. The number names the stream when it closes. Returns also the record to save
    /// when this is the only stream.
    pub fn open(
        &mut self,
        address: &str,
        principal: &str,
        window: &str,
    ) -> Result<(u64, Option<AddressRecord>), NotHeld> {
        self.check(address, principal, window)?;
        self.last_stream += 1;
        let id = self.last_stream;
        if let Some(Link::Open { streams }) = self.links.get_mut(address) {
            streams.insert(id);
            return Ok((id, None));
        }
        self.links.insert(address.to_owned(), Link::Open { streams: BTreeSet::from([id]) });
        let record = self.records.get_mut(address).ok_or(NotHeld)?;
        record.used_at = LastUse::Now;
        Ok((id, Some(record.clone())))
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
        let doubt = match self.links.get(address) {
            Some(Link::Open { .. }) => return Ok(()),
            Some(Link::Closed { until: doubt } | Link::Beating { doubt, .. }) => *doubt,
            None => now,
        };
        self.links.insert(address.to_owned(), Link::Beating { doubt, until: now + self.graces.back });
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
