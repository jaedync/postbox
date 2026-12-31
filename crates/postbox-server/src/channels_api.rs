//! Channels over the threads of today:
//! - `GET /api/channels`: the channels, the channel of each thread, and what each agent reports as its work
//! - `POST /api/channels`, `PATCH /api/channels/{name}`: a person makes, describes or archives a channel
//! - `POST /api/channels/{name}/threads`: start a thread in this channel, or write nothing
//! - `PUT /api/threads/{id}/channel`: put a thread in a channel. An agent does it one time, and a person moves it
//! - `PUT /api/channels/{name}/view`: how far this reader is in a channel, a mute, and which posts send a push
//! - `DELETE /api/push/channels`: each channel sends a push only for a question again
//! - `PUT /api/me/work`: an agent reports that it works or is idle, with one line about the work
//!
//! Work reports stay in memory. They describe this moment, and an agent sends a new one after a restart.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, MutexGuard};

use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{delete, get, patch, post, put};
use axum::{Extension, Json, Router};
use postbox_core::{Principal, ThreadState};
use postbox_store::channels::{clean_channel_name, nearest_channel, person_key, Channel, ChannelChange, ChannelView, ChannelViewChange, Mover, Placement};
use postbox_store::{workers::WorkerPost, Store};
use serde::{Deserialize, Serialize};

use crate::events::ResponseEventKind;
use crate::federation::CachedAuth;
use crate::forum_api::effective_message_principal;
use crate::{map_store_err, now_secs, principal_actor, AppState, HubEvent};

type ApiError = (StatusCode, String);

const MAX_NOTE_CHARS: usize = 140;
const MAX_STEPS: u32 = 10_000;
const MAX_REPORTS: usize = 1024;
const REPORT_TTL_SECS: u64 = 24 * 3600;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkState {
    Working,
    Idle,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkReport {
    state: WorkState,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    channel: Option<String>,
    #[serde(default)]
    done: Option<u32>,
    #[serde(default)]
    total: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct Work {
    handle: String,
    state: WorkState,
    /// When the agent entered this state.
    since: u64,
    /// The last report. A long gap in the working state means that the agent stalled.
    at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    channel: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    steps: Option<Steps>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
struct Steps {
    done: u32,
    total: u32,
}

#[derive(Default)]
struct WorkBoard(Mutex<HashMap<String, Work>>);

impl WorkBoard {
    fn lock(&self) -> Result<MutexGuard<'_, HashMap<String, Work>>, ApiError> {
        self.0.lock().map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into()))
    }

    /// The board without the reports that are too old.
    fn current(&self, now: u64) -> Result<MutexGuard<'_, HashMap<String, Work>>, ApiError> {
        let mut board = self.lock()?;
        board.retain(|_, work| now.saturating_sub(work.at) < REPORT_TTL_SECS);
        Ok(board)
    }

    /// Take the report of one agent. Old reports make room first, also when nobody opens the page.
    fn take(&self, id: String, report: WorkReport, handle: String, now: u64) -> Result<Work, ApiError> {
        let mut board = self.current(now)?;
        let work = next_work(board.get(&id), report, handle, now)?;
        if !board.contains_key(&id) && board.len() >= MAX_REPORTS {
            return Err((StatusCode::TOO_MANY_REQUESTS, format!("at most {MAX_REPORTS} agents report work")));
        }
        board.insert(id, work.clone());
        Ok(work)
    }

    fn list(&self, now: u64) -> Result<Vec<Work>, ApiError> {
        let board = self.current(now)?;
        let mut all: Vec<_> = board.values().cloned().collect();
        all.sort_by(|a, b| a.handle.cmp(&b.handle));
        Ok(all)
    }
}

fn bad(message: impl Into<String>) -> ApiError {
    (StatusCode::BAD_REQUEST, message.into())
}

/// The next work of an agent. `since` moves only when the state changes, so a report of a new step
/// does not restart the clock. A new turn without a note keeps the last one.
fn next_work(before: Option<&Work>, report: WorkReport, handle: String, now: u64) -> Result<Work, ApiError> {
    let note = report.note.map(|note| note.split_whitespace().collect::<Vec<_>>().join(" "));
    if note.as_ref().is_some_and(|note| note.chars().count() > MAX_NOTE_CHARS) {
        return Err(bad(format!("a work note has at most {MAX_NOTE_CHARS} characters")));
    }
    let steps = match (report.done, report.total) {
        (Some(done), Some(total)) if done <= total && (1..=MAX_STEPS).contains(&total) => Some(Steps { done, total }),
        (None, None) => None,
        _ => return Err(bad("send done and total together, with done at most total")),
    };
    let channel = report.channel.map(|name| clean_channel_name(&name).map_err(map_store_err)).transpose()?;
    let same = before.filter(|work| work.state == report.state);
    Ok(Work {
        handle,
        state: report.state,
        since: same.map_or(now, |work| work.since),
        at: now,
        note: note.or_else(|| before.and_then(|work| work.note.clone())).filter(|note| !note.is_empty()),
        channel: channel.or_else(|| before.and_then(|work| work.channel.clone())),
        steps: steps.or_else(|| same.and_then(|work| work.steps)),
    })
}

fn caller(state: &AppState, headers: &HeaderMap, auth: &CachedAuth) -> Result<Principal, ApiError> {
    let principal = state
        .authenticate_headers_with(headers, auth.0.as_ref())
        .map_err(|status| (status, "unauthorized".into()))?;
    match principal {
        Principal::Public => Err((StatusCode::UNAUTHORIZED, "token required".into())),
        known => Ok(known),
    }
}

fn view_key(principal: &Principal, headers: &HeaderMap) -> String {
    match effective_message_principal(principal, headers) {
        Principal::Human { id } => person_key(&id),
        Principal::Agent { id } => format!("agent:{id}"),
        Principal::Public => String::new(),
    }
}

fn require_human(principal: &Principal) -> Result<(), ApiError> {
    match principal {
        Principal::Human { .. } => Ok(()),
        _ => Err((StatusCode::FORBIDDEN, "only a person can make or change a channel".into())),
    }
}

fn announce(state: &AppState, kind: &str, thread_id: Option<String>, at: u64) {
    // A hub without an open page has no receiver for this event.
    let _ = state.events.send(HubEvent {
        kind: kind.into(),
        thread_id,
        phase: None,
        actor_handle: None,
        deliveries: Vec::new(),
        at,
    });
}

fn poisoned<T>(_: T) -> ApiError {
    (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned".into())
}

#[derive(Serialize)]
struct Directory {
    channels: Vec<Channel>,
    placements: BTreeMap<String, String>,
    work: Vec<Work>,
    /// The marks and mutes of the caller.
    views: Vec<ChannelView>,
}

async fn directory(
    State(state): State<Arc<AppState>>,
    Extension(board): Extension<Arc<WorkBoard>>,
    auth: CachedAuth,
    headers: HeaderMap,
) -> Result<Json<Directory>, ApiError> {
    let reader = view_key(&caller(&state, &headers, &auth)?, &headers);
    let (channels, placements, views) = {
        let store = state.store.lock().map_err(poisoned)?;
        (
            store.list_channels().map_err(map_store_err)?,
            store.list_placements().map_err(map_store_err)?,
            store.list_channel_views(&reader).map_err(map_store_err)?,
        )
    };
    let placements = placements.into_iter().map(|p| (p.thread_id, p.channel)).collect();
    // An agent reports the folder of its project. The channel follows the channels of now, also one made after the report.
    let mut work = board.list(now_secs())?;
    for entry in &mut work {
        let nearest = |folder: String| nearest_channel(&folder, channels.iter().map(|channel| channel.name.as_str())).map(String::from);
        entry.channel = entry.channel.take().and_then(nearest);
    }
    Ok(Json(Directory { channels, placements, work, views }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewChannel {
    name: String,
    #[serde(default)]
    purpose: String,
}

async fn create(
    State(state): State<Arc<AppState>>,
    auth: CachedAuth,
    headers: HeaderMap,
    Json(body): Json<NewChannel>,
) -> Result<(StatusCode, Json<Channel>), ApiError> {
    require_human(&caller(&state, &headers, &auth)?)?;
    let at = now_secs();
    let channel = state.store.lock().map_err(poisoned)?
        .create_channel(&body.name, &body.purpose, at)
        .map_err(map_store_err)?;
    announce(&state, "channel_updated", None, at);
    Ok((StatusCode::CREATED, Json(channel)))
}

async fn change(
    State(state): State<Arc<AppState>>,
    auth: CachedAuth,
    headers: HeaderMap,
    AxumPath(name): AxumPath<String>,
    Json(body): Json<ChannelChange>,
) -> Result<Json<Channel>, ApiError> {
    require_human(&caller(&state, &headers, &auth)?)?;
    let at = now_secs();
    let channel = state.store.lock().map_err(poisoned)?
        .change_channel(&name, &body, at)
        .map_err(map_store_err)?;
    announce(&state, "channel_updated", None, at);
    Ok(Json(channel))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Place {
    channel: String,
}

async fn place(
    State(state): State<Arc<AppState>>,
    auth: CachedAuth,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<Place>,
) -> Result<Json<Placement>, ApiError> {
    let mover = match caller(&state, &headers, &auth)? {
        Principal::Human { .. } => Mover::Person,
        _ => Mover::Agent,
    };
    let at = now_secs();
    let placed = state.store.lock().map_err(poisoned)?
        .place_thread(&id, &body.channel, mover, at)
        .map_err(map_store_err)?;
    announce(&state, "channel_updated", Some(id), at);
    Ok(Json(placed))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewThread {
    slug: String,
    title: String,
    /// The thread is for a person to read. Without it, the thread waits for an agent.
    #[serde(default)]
    inbox: bool,
    /// A second request of the same author with the same key makes no second thread.
    #[serde(default)]
    key: Option<String>,
}

async fn start_thread(
    State(state): State<Arc<AppState>>,
    auth: CachedAuth,
    headers: HeaderMap,
    AxumPath(name): AxumPath<String>,
    Json(body): Json<NewThread>,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    let actor = principal_actor(&effective_message_principal(&caller(&state, &headers, &auth)?, &headers));
    let named = WorkerPost::parse(None, body.key.as_deref()).map_err(map_store_err)?;
    let (first, phase) = if body.inbox { (ThreadState::Inbox, "inbox") } else { (Store::target_any(), "waiting_agent") };
    let at = now_secs();
    let (thread, new) = state.store.lock().map_err(poisoned)?
        .create_thread_in(&name, &body.slug, &body.title, first, actor.as_deref().zip(named.key()), at)
        .map_err(map_store_err)?;
    if new {
        let deliveries = Vec::new();
        state.event_journal.publish(ResponseEventKind::ThreadStateChanged { thread_id: thread.id.clone(), phase: phase.into(), actor, deliveries }, at);
        announce(&state, "thread_created", Some(thread.id.clone()), at);
    }
    let mut out = serde_json::to_value(&thread).map_err(|err| (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()))?;
    out["event_seq"] = state.event_journal.head_seq().into();
    Ok((if new { StatusCode::CREATED } else { StatusCode::OK }, Json(out)))
}

async fn change_view(
    State(state): State<Arc<AppState>>,
    auth: CachedAuth,
    headers: HeaderMap,
    AxumPath(name): AxumPath<String>,
    Json(body): Json<ChannelViewChange>,
) -> Result<Json<ChannelView>, ApiError> {
    let principal = caller(&state, &headers, &auth)?;
    if body.push.is_some() && !matches!(principal, Principal::Human { .. }) {
        return Err((StatusCode::FORBIDDEN, "only a person gets a push".into()));
    }
    let reader = view_key(&principal, &headers);
    let at = now_secs();
    let view = state.store.lock().map_err(poisoned)?
        .change_channel_view(&reader, &name, &body, at)
        .map_err(map_store_err)?;
    // The other screens of this reader drop their marks too.
    announce(&state, "channel_updated", None, at);
    Ok(Json(view))
}

async fn reset_push(
    State(state): State<Arc<AppState>>,
    auth: CachedAuth,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    let principal = caller(&state, &headers, &auth)?;
    if !matches!(principal, Principal::Human { .. }) {
        return Err((StatusCode::FORBIDDEN, "only a person gets a push".into()));
    }
    let changed = state.store.lock().map_err(poisoned)?
        .reset_push_choices(&view_key(&principal, &headers))
        .map_err(map_store_err)?;
    if changed {
        announce(&state, "channel_updated", None, now_secs());
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn report_work(
    State(state): State<Arc<AppState>>,
    Extension(board): Extension<Arc<WorkBoard>>,
    auth: CachedAuth,
    headers: HeaderMap,
    Json(body): Json<WorkReport>,
) -> Result<Json<Work>, ApiError> {
    let principal = caller(&state, &headers, &auth)?;
    let Principal::Agent { id } = effective_message_principal(&principal, &headers) else {
        return Err((StatusCode::FORBIDDEN, "only an agent reports its work".into()));
    };
    let handle = state.store.lock().map_err(poisoned)?.lookup_handle(&id).map_err(map_store_err)?;
    let handle = handle.ok_or_else(|| (StatusCode::CONFLICT, "register this peer first".to_string()))?;
    let at = now_secs();
    let work = board.take(id, body, handle, at)?;
    announce(&state, "work_updated", None, at);
    Ok(Json(work))
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/channels", get(directory).post(create))
        .route("/api/channels/{name}", patch(change))
        .route("/api/channels/{name}/threads", post(start_thread))
        .route("/api/channels/{name}/view", put(change_view))
        .route("/api/push/channels", delete(reset_push))
        .route("/api/threads/{id}/channel", put(place))
        .route("/api/me/work", put(report_work))
        .layer(Extension(Arc::new(WorkBoard::default())))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report(state: WorkState) -> WorkReport {
        WorkReport { state, note: None, channel: None, done: None, total: None }
    }

    fn next(before: Option<&Work>, report: WorkReport, now: u64) -> Work {
        next_work(before, report, "builder".into(), now).unwrap()
    }

    #[test]
    fn a_step_does_not_restart_the_clock_and_a_new_state_does() {
        let first = next(None, WorkReport { note: Some("Run  the\nchecks".into()), ..report(WorkState::Working) }, 100);
        assert_eq!((first.since, first.note.as_deref()), (100, Some("Run the checks")));
        let step = next(Some(&first), WorkReport { done: Some(2), total: Some(5), ..report(WorkState::Working) }, 160);
        assert_eq!((step.since, step.at, step.steps), (100, 160, Some(Steps { done: 2, total: 5 })));
        assert_eq!(step.note.as_deref(), Some("Run the checks"));
        let idle = next(Some(&step), report(WorkState::Idle), 200);
        assert_eq!((idle.since, idle.steps), (200, None));
        assert_eq!(next(Some(&idle), report(WorkState::Idle), 260).since, 200);
    }

    #[test]
    fn a_report_with_half_a_measure_or_a_long_note_is_refused() {
        for (done, total) in [(Some(1), None), (None, Some(3)), (Some(4), Some(3)), (Some(0), Some(0))] {
            assert!(next_work(None, WorkReport { done, total, ..report(WorkState::Working) }, "a".into(), 1).is_err());
        }
        let long = WorkReport { note: Some("x".repeat(141)), ..report(WorkState::Working) };
        assert!(next_work(None, long, "a".into(), 1).is_err());
    }

    #[test]
    fn the_reports_of_yesterday_make_room_when_nobody_opens_the_page() {
        let board = WorkBoard::default();
        let put = |id: usize, now| board.take(format!("a{id}"), report(WorkState::Idle), "a".into(), now);
        for id in 0..MAX_REPORTS {
            put(id, 100).unwrap();
        }
        assert_eq!(put(MAX_REPORTS, 101).unwrap_err().0, StatusCode::TOO_MANY_REQUESTS);
        put(0, 101).expect("an agent that is on the board can always report");
        put(MAX_REPORTS, 100 + REPORT_TTL_SECS).unwrap();
        assert_eq!(board.list(100 + REPORT_TTL_SECS).unwrap().len(), 2);
    }

    #[test]
    fn a_report_of_yesterday_leaves_the_list() {
        let board = WorkBoard::default();
        let work = next(None, report(WorkState::Idle), 100);
        board.lock().unwrap().insert("a".into(), work);
        assert_eq!(board.list(100 + REPORT_TTL_SECS - 1).unwrap().len(), 1);
        assert!(board.list(100 + REPORT_TTL_SECS).unwrap().is_empty());
    }
}
