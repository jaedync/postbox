//! The hub side of session addresses. The rules are in `postbox_core::address`; this file finds the
//! facts, saves each decision and answers over HTTP.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::http::{HeaderMap, StatusCode};
use postbox_core::Principal;
use postbox_core::address::{AddressBook, AddressRecord, Claim, Decision, Graces, InUse, NotHeld, Usage, means};
use postbox_store::{Store, StoreError};
use serde::{Deserialize, Serialize};
use tokio::sync::MutexGuard as AsyncMutexGuard;

use super::state::FederationState;
use super::types::PeerStatus;
use super::validation::{MAX_IDENTIFIER_LEN, lock_inner, normalize_peer_ref, parse_peer_identity};
use crate::AppState;

/// `<window> <address>` on each request of a window that must have its address.
const HOLD_HEADER: &str = "x-postbox-hold";
/// A client that starts waits this long. After that it asks again later.
const MAX_WAIT: Duration = Duration::from_secs(5);
const MAX_LAST: usize = 16;

type ApiError = (StatusCode, String);

/// The session part of a registration. An old client does not send it.
#[derive(Default, Deserialize)]
pub(super) struct SessionClaim {
    session: Option<String>,
    /// Absent for a name that the user chose.
    window: Option<String>,
    current: Option<String>,
    #[serde(default)]
    last: Vec<String>,
}

/// What a session must know about its address. An old hub does not send it.
#[derive(Serialize)]
pub(super) struct Hold {
    #[serde(skip)]
    pub(super) address: String,
    /// Events up to this number are not for this session.
    since: u64,
    /// The identity of the database that numbers the events.
    journal: String,
    /// The other addresses of the session that no window uses: this window goes on with their work.
    idle: Vec<String>,
}

/// A change of the system clock must not move a deadline.
fn now_ms() -> u64 {
    static START: LazyLock<(Duration, Instant)> =
        LazyLock::new(|| (SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default(), Instant::now()));
    u64::try_from((START.0 + START.1.elapsed()).as_millis()).unwrap_or(u64::MAX)
}

fn internal(error: impl std::fmt::Display) -> ApiError {
    (StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
}

fn not_held(_: NotHeld) -> ApiError {
    (StatusCode::CONFLICT, "address_not_held: this window does not have the address; register again".into())
}

fn in_use(_: InUse) -> ApiError {
    (StatusCode::CONFLICT, "address_in_use: a window of another client has the address".into())
}

pub(super) fn load(store: &Store) -> Result<AddressBook, StoreError> {
    let (book, stopped) = AddressBook::restore(store.session_addresses()?, Graces::default(), now_ms());
    store.save_session_addresses(&stopped)?;
    Ok(book)
}

/// Lock order: the book, then the store. Take no other lock while you hold the book.
fn book(state: &AppState) -> Result<MutexGuard<'_, AddressBook>, ApiError> {
    state.federation.addresses.lock().map_err(|_| internal("address lock poisoned"))
}

fn store(state: &AppState) -> Result<MutexGuard<'_, Store>, ApiError> {
    state.store.lock().map_err(|_| internal("lock poisoned"))
}

/// The window and the address in the header of a request.
fn header(headers: &HeaderMap) -> Result<Option<(&str, String)>, ApiError> {
    let Some(raw) = headers.get(HOLD_HEADER) else { return Ok(None) };
    let (window, address) = raw
        .to_str()
        .ok()
        .and_then(|v| v.split_once(' '))
        .ok_or((StatusCode::BAD_REQUEST, format!("invalid {HOLD_HEADER}")))?;
    Ok(Some((window, normalize_peer_ref(address))))
}

/// The window that must have this address, or none for a client without windows. A request names one address only.
fn window_of<'h>(headers: &'h HeaderMap, address: &str) -> Result<Option<&'h str>, ApiError> {
    match header(headers)? {
        Some((_, held)) if held != address => Err(not_held(NotHeld)),
        named => Ok(named.map(|(window, _)| window)),
    }
}

pub(crate) fn id(principal: &Principal) -> &str {
    match principal {
        Principal::Human { id } | Principal::Agent { id } => id,
        Principal::Public => "",
    }
}

fn short(value: Option<&String>) -> Result<Option<&str>, ApiError> {
    match value.map(|v| v.trim()) {
        Some(v) if v.is_empty() || v.len() > 128 || v.contains(char::is_whitespace) => {
            Err((StatusCode::BAD_REQUEST, "session and window must be 1..=128 characters without spaces".into()))
        }
        other => Ok(other),
    }
}

/// Another name in the style of a taken one: `pi-dev-0164` becomes `pi-dev-5f02c1`.
fn another_name(address: &str) -> String {
    let (name, machine) = address.split_once('@').unwrap_or((address, "local"));
    let base = match name.rsplit_once('-') {
        Some((base, tail)) if !base.is_empty() && tail.chars().all(|c| c.is_ascii_hexdigit()) => base,
        _ => name,
    };
    let base: String = base.chars().take(MAX_IDENTIFIER_LEN - 7).collect();
    format!("{base}-{:06x}@{machine}", rand::random::<u32>() >> 8)
}

/// How this hub sees each address that the claim names.
fn usages(
    state: &AppState,
    principal: &str,
    addresses: impl Iterator<Item = String>,
) -> Result<HashMap<String, Usage>, ApiError> {
    let mut found = HashMap::new();
    let store = store(state)?;
    for address in addresses {
        let usage = match store.lookup_peer_owner(&address).map_err(internal)? {
            None => Usage::Unknown,
            Some(owner) if owner == principal => Usage::Idle,
            Some(_) => Usage::Taken,
        };
        found.insert(address, usage);
    }
    drop(store);
    let inner = lock_inner(state)?;
    for (address, usage) in &mut found {
        if inner.peers.get(address).is_some_and(|p| p.owner_principal_id != principal || p.status != PeerStatus::Offline) {
            *usage = Usage::Taken;
        }
    }
    Ok(found)
}

/// Decide which address a registration gets. The caller keeps the ownership lock until the address
/// is in the registry, so two registrations can't get one address. Nothing is saved before `check` accepts the address.
pub(super) async fn admit<'a>(
    state: &'a AppState,
    principal: &str,
    is_human: bool,
    claim: &SessionClaim,
    asked: &str,
    check: impl Fn(&str) -> Result<(), ApiError>,
) -> Result<(AsyncMutexGuard<'a, ()>, Option<Hold>), ApiError> {
    let (session, window) = (short(claim.session.as_ref())?, short(claim.window.as_ref())?);
    // A session file can have an old name without a machine. That is no address, and nobody gets it.
    let address = |name: &String| {
        parse_peer_identity(Some(name), None, None).ok().map(|(address, ..)| address)
    };
    let last: Vec<String> = claim.last.iter().filter_map(address).take(MAX_LAST).collect();
    let current = claim.current.as_ref().and_then(address);
    let mut name = asked.to_owned();
    let give_up = tokio::time::Instant::now() + MAX_WAIT;
    let changes = &state.federation.address_changes;
    loop {
        let mut change = std::pin::pin!(changes.notified());
        change.as_mut().enable();
        let gate = state.federation.lock_ownership().await;
        let now = now_ms();
        if window.is_none() && !is_human {
            let owner = store(state)?.lookup_peer_owner(asked).map_err(internal)?;
            if owner.is_some_and(|owner| owner != principal) {
                return Ok((gate, None)); // The registration refuses this, and the record stays as it is.
            }
        }
        if window.is_none() {
            check(asked)?;
        }
        let Some(session) = session else {
            // An old client, another harness or a person takes the address without a session.
            let mut book = book(state)?;
            book.check_free(asked, now).map_err(in_use)?;
            if book.get(asked).is_some() {
                store(state)?.delete_session_address(asked).map_err(internal)?;
                book.forget(asked);
            }
            return Ok((gate, None));
        };
        let head = state.event_journal.head_seq();
        let mut idle = Vec::new();
        let decision = if let Some(window) = window {
            let named = last.iter().chain(&current).cloned().chain([name.clone()]);
            let usages = usages(state, principal, named)?;
            let usage = |a: &str| usages.get(a).copied().unwrap_or(Usage::Taken);
            let claim = Claim { principal, session, window, current: current.as_deref(), last: &last, name: &name };
            let decision = book(state)?.decide(&claim, usage, head, now);
            if let Decision::Grant(record) = &decision {
                check(&record.address)?;
                let mut book = book(state)?;
                if book.decide(&claim, usage, head, now) != decision {
                    continue; // The last window came back.
                }
                idle = book.idle(&claim, &record.address, usage, now);
                let records = book.hand_over(record.clone(), &idle, usage, now);
                store(state)?.save_session_addresses(&records).map_err(internal)?;
                book.commit(records, now);
            }
            decision
        } else {
            let known = last.iter().any(|a| a == asked);
            let mut book = book(state)?;
            let record = book.share(principal, session, asked, known, head, now).map_err(in_use)?;
            store(state)?.save_session_address(&record).map_err(internal)?;
            book.commit(vec![record.clone()], now);
            Decision::Grant(record)
        };
        match decision {
            Decision::Grant(AddressRecord { address, since, .. }) => {
                let journal = store(state)?.journal_identity().map_err(internal)?;
                return Ok((gate, Some(Hold { address, since, journal, idle })));
            }
            Decision::NameTaken => name = another_name(&name),
            Decision::Wait { until } => {
                drop(gate);
                if tokio::time::Instant::now() >= give_up {
                    return Err((
                        StatusCode::SERVICE_UNAVAILABLE,
                        "address_in_doubt: the last window of this session can still come back; try again".into(),
                    ));
                }
                let at = tokio::time::Instant::now() + Duration::from_millis(until.saturating_sub(now) + 1);
                // The last window can come back before that, and then the doubt is over.
                tokio::select! {
                    () = change => {}
                    () = tokio::time::sleep_until(at.min(give_up)) => {}
                }
            }
        }
    }
}

/// Who can read an address: the window that has it, or a client without windows while no window has it.
/// A request that names no address must still come from a window that has its own one.
pub(crate) fn check(state: &AppState, principal: &str, headers: &HeaderMap, address: Option<&str>) -> Result<(), ApiError> {
    let held = header(headers)?;
    let Some(address) = address.or(held.as_ref().map(|(_, held)| held.as_str())) else { return Ok(()) };
    match window_of(headers, address)? {
        Some(window) => book(state)?.check(address, principal, window).map_err(not_held),
        None => book(state)?.check_free(address, now_ms()).map_err(in_use),
    }
}

/// A heartbeat shows that a window runs, also while its stream is closed. The answer says if another window of the session
/// left work.
pub(super) fn beat(state: &AppState, principal: &Principal, headers: &HeaderMap, address: &str) -> Result<bool, ApiError> {
    let now = now_ms();
    let Some(window) = window_of(headers, address)? else {
        return book(state)?.check_free(address, now).map_err(in_use).map(|()| false);
    };
    let mut book = book(state)?;
    book.beat(address, id(principal), window, now).map_err(not_held)?;
    state.federation.address_changes.notify_waiters();
    Ok(book.is_work_left(address, now))
}

/// A clean stop. The next start of the session can have the address at once.
pub(super) fn release(state: &AppState, principal: &Principal, headers: &HeaderMap, address: &str) -> Result<(), ApiError> {
    let now = now_ms();
    let mut book = book(state)?;
    match window_of(headers, address)? {
        Some(window) => {
            let record = book.release(address, id(principal), window, now).map_err(not_held)?;
            store(state)?.save_session_address(&record).map_err(internal)?;
        }
        None => book.check_free(address, now).map_err(in_use)?,
    }
    drop(book);
    state.federation.address_changes.notify_waiters();
    Ok(())
}

/// A person gave the address away.
pub(super) fn forget(state: &AppState, address: &str) -> Result<(), ApiError> {
    let mut book = book(state)?;
    store(state)?.delete_session_address(address).map_err(internal)?;
    book.forget(address);
    Ok(())
}

/// The window is connected until this value drops.
pub(crate) struct OpenStream {
    state: Arc<AppState>,
    principal: String,
    window: String,
    address: String,
    stream: u64,
}

/// What an event stream does with an event.
pub(crate) enum Pass {
    Send,
    /// It is for the window that has the address.
    Skip,
    /// The window of this stream does not have its address any more.
    End,
}

/// An event for an address goes only to the window that has it. `to` is the address of a peer message.
pub(crate) fn pass(state: &AppState, stream: Option<&OpenStream>, to: Option<&str>) -> Result<Pass, ApiError> {
    let book = book(state)?;
    if stream.is_some_and(|s| book.check(&s.address, &s.principal, &s.window).is_err()) {
        return Ok(Pass::End);
    }
    let is_own = |to: &str| stream.is_some_and(|s| means(to, &s.address));
    Ok(match to {
        Some(to) if !is_own(to) && book.check_free(to, now_ms()).is_err() => Pass::Skip,
        _ => Pass::Send,
    })
}

pub(crate) fn open_stream(
    state: &Arc<AppState>,
    principal: &str,
    headers: &HeaderMap,
) -> Result<Option<OpenStream>, ApiError> {
    let Some((window, address)) = header(headers)? else { return Ok(None) };
    let (stream, first) = book(state)?.open(&address, principal, window).map_err(not_held)?;
    let (principal, window) = (principal.to_owned(), window.to_owned());
    let open = OpenStream { state: Arc::clone(state), principal, window, address, stream };
    if first.is_some() {
        save_latest(state, &open.address)?;
    }
    state.federation.address_changes.notify_waiters();
    Ok(Some(open))
}

impl Drop for OpenStream {
    fn drop(&mut self) {
        let closed = match self.state.federation.addresses.lock() {
            Ok(mut book) => book.close(&self.address, self.stream, now_ms()),
            Err(_) => None,
        };
        // Only the time of the last use goes to the disk. A hub that stops before that has "now" there, which is right too.
        if closed.is_some()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            let (state, address) = (Arc::clone(&self.state), self.address.clone());
            runtime.spawn_blocking(move || {
                if let Err((_, error)) = save_latest(&state, &address) {
                    tracing::warn!(%error, "cannot save the last use of an address");
                }
            });
        }
    }
}

/// Save what the book says now: a new claim can come between the close and this write.
fn save_latest(state: &AppState, address: &str) -> Result<(), ApiError> {
    let book = book(state)?;
    match book.get(address) {
        Some(record) => store(state)?.save_session_address(record).map_err(internal),
        None => Ok(()),
    }
}

impl FederationState {
    pub(crate) fn load_addresses(&self, store: &Store) -> Result<(), StoreError> {
        let loaded = load(store)?;
        if let Ok(mut book) = self.addresses.lock() {
            *book = loaded;
        }
        Ok(())
    }
}
