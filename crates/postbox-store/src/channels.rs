//! Channels group threads by project. The thread engine never reads them, so a move between channels
//! cannot change an approval, a lease or a wake. A thread without a row here is in no channel.
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use crate::{insert_thread_on_tx, Store, StoreError, ThreadSummary};

/// The place of each thread that has no channel. It needs no row in `channels`.
pub const GENERAL: &str = "general";
pub const MAX_CHANNEL_NAME: usize = 40;
pub const MAX_CHANNEL_PURPOSE: usize = 200;

pub(crate) fn init_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS channels (
            name TEXT PRIMARY KEY NOT NULL,
            purpose TEXT NOT NULL DEFAULT '',
            state TEXT NOT NULL CHECK (state IN ('open','archived')),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS thread_channels (
            thread_id TEXT PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
            channel TEXT NOT NULL REFERENCES channels(name),
            placed_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_thread_channels_channel ON thread_channels(channel);
        CREATE TABLE IF NOT EXISTS channel_views (
            principal_id TEXT NOT NULL,
            channel TEXT NOT NULL,
            seen_at INTEGER NOT NULL DEFAULT 0,
            muted INTEGER NOT NULL DEFAULT 0 CHECK (muted IN (0,1)),
            PRIMARY KEY(principal_id, channel)
        );",
    )?;
    // The first release of channels had no push choice.
    let has_push = |conn: &Connection| -> rusqlite::Result<bool> {
        conn.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('channel_views') WHERE name = 'push')", [], |r| r.get(0))
    };
    if !has_push(conn)? {
        let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
        if !has_push(&tx)? {
            tx.execute(
                "ALTER TABLE channel_views ADD COLUMN push TEXT NOT NULL DEFAULT 'questions'
                 CHECK (push IN ('all','questions','none'))",
                [],
            )?;
        }
        tx.commit()?;
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChannelState {
    Open,
    Archived,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelEvent {
    Archive,
    Reopen,
    /// A thread moves into this channel.
    Place,
}

/// The only place that decides what a channel accepts. `None` refuses the event.
pub fn transition_channel(state: ChannelState, event: ChannelEvent) -> Option<ChannelState> {
    match (state, event) {
        (_, ChannelEvent::Archive) => Some(ChannelState::Archived),
        (_, ChannelEvent::Reopen) => Some(ChannelState::Open),
        (ChannelState::Open, ChannelEvent::Place) => Some(ChannelState::Open),
        (ChannelState::Archived, ChannelEvent::Place) => None,
    }
}

impl ChannelState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Archived => "archived",
        }
    }

    fn parse(raw: &str) -> rusqlite::Result<Self> {
        match raw {
            "open" => Ok(Self::Open),
            "archived" => Ok(Self::Archived),
            other => Err(rusqlite::Error::InvalidParameterName(format!("channel state {other}"))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Channel {
    pub name: String,
    pub purpose: String,
    pub state: ChannelState,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Placement {
    pub thread_id: String,
    pub channel: String,
}

/// `None` keeps a value.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChannelChange {
    pub purpose: Option<String>,
    pub state: Option<ChannelState>,
}

/// Who puts a thread in a channel. An agent gives a thread its first channel, and only a person moves it later:
/// a move can take a new post out of the sight of the reader.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mover {
    Person,
    Agent,
}

/// Which posts of a channel send a push to a person.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PushChoice {
    All,
    /// Only a question or a form that waits for the person. A channel without a choice has this rule.
    #[default]
    Questions,
    None,
}

impl PushChoice {
    fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Questions => "questions",
            Self::None => "none",
        }
    }

    fn parse(raw: &str) -> rusqlite::Result<Self> {
        match raw {
            "all" => Ok(Self::All),
            "questions" => Ok(Self::Questions),
            "none" => Ok(Self::None),
            other => Err(rusqlite::Error::InvalidParameterName(format!("push choice {other}"))),
        }
    }
}

/// The reader key of a person in `channel_views`.
pub fn person_key(principal_id: &str) -> String {
    format!("human:{principal_id}")
}

/// The channel of a thread.
pub(crate) fn channel_of_thread(conn: &Connection, thread_id: &str) -> rusqlite::Result<String> {
    let channel = conn
        .prepare_cached("SELECT channel FROM thread_channels WHERE thread_id = ?1")?
        .query_row([thread_id], |row| row.get(0))
        .optional()?;
    Ok(channel.unwrap_or_else(|| GENERAL.to_string()))
}

/// What a person chose for a channel, and how far this person is in it.
pub(crate) fn push_view(conn: &Connection, principal_id: &str, channel: &str) -> rusqlite::Result<(PushChoice, i64)> {
    let view = conn
        .prepare_cached(
            "SELECT CASE WHEN muted AND push = 'all' THEN 'questions' ELSE push END, seen_at
             FROM channel_views WHERE principal_id = ?1 AND channel = ?2",
        )?
        .query_row(params![person_key(principal_id), channel], |row| Ok((PushChoice::parse(&row.get::<_, String>(0)?)?, row.get(1)?)))
        .optional()?;
    Ok(view.unwrap_or_default())
}

/// What one reader did with a channel. It follows the reader from the phone to the desktop.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ChannelView {
    pub channel: String,
    pub seen_at: u64,
    pub muted: bool,
    pub push: PushChoice,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChannelViewChange {
    pub seen_at: Option<u64>,
    pub muted: Option<bool>,
    pub push: Option<PushChoice>,
}

/// A channel name is a project folder name in lower case, so agents can derive it without a question.
pub fn clean_channel_name(raw: &str) -> Result<String, StoreError> {
    let name = raw.trim().trim_start_matches('#').to_ascii_lowercase();
    let allowed = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_' || b == b'.';
    let starts_well = name.bytes().next().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    if starts_well && name.len() <= MAX_CHANNEL_NAME && name.bytes().all(allowed) {
        return Ok(name);
    }
    Err(StoreError::InvalidInput(format!(
        "a channel name has 1 to {MAX_CHANNEL_NAME} letters, digits, '-', '_' or '.', and starts with a letter or a digit"
    )))
}

/// The channel for the folder of a project. A folder without a channel of its own belongs to the channel with the
/// longest name that starts the name of the folder: `engine-core` belongs to `engine`.
pub fn nearest_channel<'a>(folder: &str, names: impl IntoIterator<Item = &'a str>) -> Option<&'a str> {
    let starts = |name: &str| folder.strip_prefix(name).is_some_and(|rest| rest.is_empty() || rest.starts_with(['-', '_', '.']));
    names.into_iter().filter(|name| starts(name)).max_by_key(|name| name.len())
}

fn clean_line(raw: &str, max: usize, what: &str) -> Result<String, StoreError> {
    let text = raw.trim();
    if text.chars().count() > max || text.chars().any(char::is_control) {
        return Err(StoreError::InvalidInput(format!("{what} is one line of at most {max} characters")));
    }
    Ok(text.to_string())
}

fn takes_threads(conn: &Connection, name: &str) -> Result<(), StoreError> {
    let state: Option<String> = conn
        .query_row("SELECT state FROM channels WHERE name = ?1", params![name], |row| row.get(0))
        .optional()?;
    let state = state.ok_or_else(|| StoreError::ChannelNotFound(name.to_string()))?;
    transition_channel(ChannelState::parse(&state)?, ChannelEvent::Place)
        .ok_or_else(|| StoreError::ChannelArchived(name.to_string()))?;
    Ok(())
}

fn channel_of(row: &Row<'_>) -> rusqlite::Result<Channel> {
    Ok(Channel {
        name: row.get(0)?,
        purpose: row.get(1)?,
        state: ChannelState::parse(&row.get::<_, String>(2)?)?,
        created_at: row.get::<_, i64>(3)? as u64,
        updated_at: row.get::<_, i64>(4)? as u64,
    })
}

const COLUMNS: &str = "name, purpose, state, created_at, updated_at";

/// The name and the purpose of a new channel, as the store saves them.
pub fn clean_new_channel(name: &str, purpose: &str) -> Result<(String, String), StoreError> {
    let name = clean_channel_name(name)?;
    if name == GENERAL {
        return Err(StoreError::InvalidInput(format!("#{GENERAL} is there already: it holds the threads without a channel")));
    }
    Ok((name, clean_line(purpose, MAX_CHANNEL_PURPOSE, "a channel purpose")?))
}

impl Store {
    pub fn list_channels(&self) -> Result<Vec<Channel>, StoreError> {
        let mut stmt = self.conn.prepare_cached(&format!("SELECT {COLUMNS} FROM channels ORDER BY name"))?;
        let rows = stmt.query_map([], channel_of)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn get_channel(&self, name: &str) -> Result<Channel, StoreError> {
        let name = clean_channel_name(name)?;
        self.conn
            .query_row(&format!("SELECT {COLUMNS} FROM channels WHERE name = ?1"), params![name], channel_of)
            .optional()?
            .ok_or(StoreError::ChannelNotFound(name))
    }

    pub fn create_channel(&mut self, name: &str, purpose: &str, now: u64) -> Result<Channel, StoreError> {
        let (name, purpose) = clean_new_channel(name, purpose)?;
        let added = self.conn.execute(
            "INSERT INTO channels(name, purpose, state, created_at, updated_at) VALUES(?1, ?2, 'open', ?3, ?3)
             ON CONFLICT(name) DO NOTHING",
            params![name, purpose, now as i64],
        )?;
        if added == 0 {
            return Err(StoreError::ChannelExists(name));
        }
        self.get_channel(&name)
    }

    pub fn change_channel(&mut self, name: &str, change: &ChannelChange, now: u64) -> Result<Channel, StoreError> {
        let tx = self.conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let name = clean_channel_name(name)?;
        let current = tx
            .query_row(&format!("SELECT {COLUMNS} FROM channels WHERE name = ?1"), params![name], channel_of)
            .optional()?
            .ok_or_else(|| StoreError::ChannelNotFound(name.clone()))?;
        let purpose = match &change.purpose {
            Some(text) => clean_line(text, MAX_CHANNEL_PURPOSE, "a channel purpose")?,
            None => current.purpose,
        };
        let state = match change.state {
            Some(ChannelState::Archived) => transition_channel(current.state, ChannelEvent::Archive),
            Some(ChannelState::Open) => transition_channel(current.state, ChannelEvent::Reopen),
            None => Some(current.state),
        }
        .ok_or_else(|| StoreError::ChannelArchived(name.clone()))?;
        tx.execute(
            "UPDATE channels SET purpose = ?2, state = ?3, updated_at = ?4 WHERE name = ?1",
            params![name, purpose, state.as_str(), now as i64],
        )?;
        tx.commit()?;
        self.get_channel(&name)
    }

    /// Start a thread in this channel, or write nothing: a channel that is gone or archived never sees the title.
    /// `named` is the author and the key of the request. A second request with them gives the first thread, and `false`.
    pub fn create_thread_in(
        &mut self,
        channel: &str,
        slug: &str,
        title: &str,
        state: postbox_core::ThreadState,
        named: Option<(&str, &str)>,
        now: u64,
    ) -> Result<(ThreadSummary, bool), StoreError> {
        let name = clean_channel_name(channel)?;
        if let Some((author, key)) = named
            && let Some(before) = self.earlier_thread(author, key)?
        {
            return Ok((before, false));
        }
        let tx = self.conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        takes_threads(&tx, &name)?;
        let (id, _) = insert_thread_on_tx(&tx, slug, title, state, [], now)?;
        tx.execute("INSERT INTO thread_channels(thread_id, channel, placed_at) VALUES(?1, ?2, ?3)", params![id, name, now as i64])?;
        if let Some((author, key)) = named {
            tx.execute("INSERT INTO thread_keys(thread_id, author, thread_key) VALUES(?1, ?2, ?3)", params![id, author, key])?;
        }
        tx.commit()?;
        Ok((self.get_thread(&id)?, true))
    }

    /// Put a thread in a channel, or move it there. A thread is in one channel at a time. An agent names the folder of
    /// its project, so its thread goes to the nearest channel. A person names the channel itself.
    pub fn place_thread(&mut self, thread_id: &str, channel: &str, mover: Mover, now: u64) -> Result<Placement, StoreError> {
        let tx = self.conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut name = clean_channel_name(channel)?;
        if mover == Mover::Agent {
            let mut stmt = tx.prepare_cached("SELECT name FROM channels")?;
            let names = stmt.query_map([], |row| row.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
            if let Some(nearest) = nearest_channel(&name, names.iter().map(String::as_str)) {
                name = nearest.to_string();
            }
        }
        takes_threads(&tx, &name)?;
        let known: Option<i64> = tx
            .query_row("SELECT 1 FROM threads WHERE id = ?1 AND trashed_at IS NULL", params![thread_id], |row| row.get(0))
            .optional()?;
        known.ok_or_else(|| StoreError::ThreadNotFound(thread_id.to_string()))?;
        let before: Option<String> = tx
            .query_row("SELECT channel FROM thread_channels WHERE thread_id = ?1", params![thread_id], |row| row.get(0))
            .optional()?;
        let moves = before.as_deref() != Some(name.as_str());
        if let (Mover::Agent, true, Some(before)) = (mover, moves, before) {
            return Err(StoreError::ThreadPlaced(before));
        }
        if moves {
            // What a person saw in the channel of before says nothing about this one. So the next post sends a push again.
            tx.execute("DELETE FROM push_posts WHERE thread_id = ?1", params![thread_id])?;
        }
        tx.execute(
            "INSERT INTO thread_channels(thread_id, channel, placed_at) VALUES(?1, ?2, ?3)
             ON CONFLICT(thread_id) DO UPDATE SET channel = excluded.channel, placed_at = excluded.placed_at",
            params![thread_id, name, now as i64],
        )?;
        tx.commit()?;
        Ok(Placement { thread_id: thread_id.to_string(), channel: name })
    }

    /// `general` holds the threads without a channel, so a reader can have a view of it without a row in `channels`.
    pub fn change_channel_view(
        &mut self,
        principal_id: &str,
        channel: &str,
        change: &ChannelViewChange,
        now: u64,
    ) -> Result<ChannelView, StoreError> {
        let name = clean_channel_name(channel)?;
        if name != GENERAL {
            self.get_channel(&name)?; // One row for each real channel, so a reader cannot fill the table.
        }
        if change.muted == Some(true) && change.push == Some(PushChoice::All) {
            return Err(StoreError::InvalidInput("a muted channel does not send all posts".into()));
        }
        // A mute sets a push of all posts back to questions, and a push of all posts ends a mute.
        // The mark only moves forward: a phone that was offline must not make old posts new again.
        let seen_at = change.seen_at.unwrap_or(0).min(now) as i64;
        self.conn.execute(
            "INSERT INTO channel_views(principal_id, channel, seen_at, muted, push)
             VALUES(?1, ?2, ?3, coalesce(?4, 0), coalesce(?5, 'questions'))
             ON CONFLICT(principal_id, channel) DO UPDATE SET
                seen_at = max(seen_at, excluded.seen_at),
                muted = coalesce(?4, muted AND ?5 IS NOT 'all'),
                push = coalesce(?5, iif(?4 IS 1 AND push = 'all', 'questions', push))",
            params![principal_id, name, seen_at, change.muted, change.push.map(PushChoice::as_str)],
        )?;
        let views = self.list_channel_views(principal_id)?;
        views.into_iter().find(|view| view.channel == name).ok_or(StoreError::ChannelNotFound(name))
    }

    /// Set each channel of a reader back to the rule without a choice. Return whether there was a choice.
    pub fn reset_push_choices(&mut self, principal_id: &str) -> Result<bool, StoreError> {
        let changed = self.conn.execute(
            "UPDATE channel_views SET push = 'questions' WHERE principal_id = ?1 AND push <> 'questions'",
            params![principal_id],
        )?;
        Ok(changed > 0)
    }

    pub fn list_channel_views(&self, principal_id: &str) -> Result<Vec<ChannelView>, StoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT channel, seen_at, muted, push FROM channel_views WHERE principal_id = ?1 ORDER BY channel",
        )?;
        let rows = stmt.query_map(params![principal_id], |row| {
            Ok(ChannelView {
                channel: row.get(0)?,
                seen_at: row.get::<_, i64>(1)? as u64,
                muted: row.get(2)?,
                push: PushChoice::parse(&row.get::<_, String>(3)?)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The channel of each thread that is not in the trash.
    pub fn list_placements(&self) -> Result<Vec<Placement>, StoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT p.thread_id, p.channel FROM thread_channels p JOIN threads t ON t.id = p.thread_id
             WHERE t.trashed_at IS NULL ORDER BY p.thread_id",
        )?;
        let rows = stmt.query_map([], |row| Ok(Placement { thread_id: row.get(0)?, channel: row.get(1)? }))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use postbox_core::Config;

    fn store_with(names: &[&str]) -> Store {
        let mut store = Store::open_in_memory(Config::default()).unwrap();
        for name in names {
            store.create_channel(name, "", 10).unwrap();
        }
        store
    }

    fn thread(store: &mut Store, slug: &str) -> String {
        store.create_thread(slug, slug, Store::target_any(), [], 10).unwrap().id
    }

    #[test]
    fn a_name_is_a_folder_name_in_lower_case() {
        assert_eq!(clean_channel_name(" #Postbox ").unwrap(), "postbox");
        assert_eq!(clean_channel_name("acme.site_2").unwrap(), "acme.site_2");
        for bad in ["", "#", "-x", "a b", "a/b", "é", &"x".repeat(41)] {
            assert!(matches!(clean_channel_name(bad), Err(StoreError::InvalidInput(_))), "{bad}");
        }
    }

    #[test]
    fn nobody_makes_the_channel_of_the_threads_without_a_channel() {
        let mut store = store_with(&[]);
        assert!(matches!(store.create_channel(" #General", "", 10), Err(StoreError::InvalidInput(_))));
        assert!(store.list_channels().unwrap().is_empty());
    }

    #[test]
    fn a_name_is_used_once() {
        let mut store = store_with(&["postbox"]);
        assert!(matches!(store.create_channel("Postbox", "again", 11), Err(StoreError::ChannelExists(_))));
        assert_eq!(store.list_channels().unwrap().len(), 1);
    }

    #[test]
    fn a_thread_is_in_one_channel_and_can_move() {
        let mut store = store_with(&["a", "b"]);
        let id = thread(&mut store, "t");
        assert!(store.list_placements().unwrap().is_empty());
        store.place_thread(&id, "a", Mover::Person, 11).unwrap();
        store.place_thread(&id, "#B", Mover::Person, 12).unwrap();
        let placed = store.list_placements().unwrap();
        assert_eq!(placed, [Placement { thread_id: id.clone(), channel: "b".into() }]);
        assert!(matches!(store.place_thread(&id, "none", Mover::Person, 13), Err(StoreError::ChannelNotFound(_))));
        assert!(matches!(store.place_thread("none", "a", Mover::Person, 13), Err(StoreError::ThreadNotFound(_))));
        assert_eq!(store.list_placements().unwrap(), placed);
    }

    #[test]
    fn an_archived_channel_keeps_its_threads_and_takes_no_new_one() {
        let mut store = store_with(&["a"]);
        let (old, new) = (thread(&mut store, "old"), thread(&mut store, "new"));
        store.place_thread(&old, "a", Mover::Person, 11).unwrap();
        let archive = ChannelChange { state: Some(ChannelState::Archived), ..Default::default() };
        assert_eq!(store.change_channel("a", &archive, 12).unwrap().state, ChannelState::Archived);
        assert!(matches!(store.place_thread(&new, "a", Mover::Person, 13), Err(StoreError::ChannelArchived(_))));
        assert_eq!(store.list_placements().unwrap().len(), 1);
        let reopen = ChannelChange { state: Some(ChannelState::Open), ..Default::default() };
        store.change_channel("a", &reopen, 14).unwrap();
        store.place_thread(&new, "a", Mover::Person, 15).unwrap();
        assert_eq!(store.list_placements().unwrap().len(), 2);
    }

    #[test]
    fn a_thread_starts_in_its_channel_or_not_at_all() {
        let mut store = store_with(&["a", "old"]);
        let archive = ChannelChange { state: Some(ChannelState::Archived), ..Default::default() };
        store.change_channel("old", &archive, 11).unwrap();
        let start = |store: &mut Store, channel: &str, key: &str| store.create_thread_in(channel, "s", "Secret", Store::target_any(), Some(("agent", key)), 12);
        assert!(matches!(start(&mut store, "old", "1"), Err(StoreError::ChannelArchived(_))));
        assert!(matches!(start(&mut store, "none", "1"), Err(StoreError::ChannelNotFound(_))));
        assert!(store.list_threads(None).unwrap().is_empty(), "a refusal writes nothing");
        let (first, new) = start(&mut store, "a", "1").unwrap();
        assert!(new);
        assert_eq!(store.list_placements().unwrap(), [Placement { thread_id: first.id.clone(), channel: "a".into() }]);
        store.change_channel("a", &archive, 13).unwrap();
        let (again, new) = start(&mut store, "a", "1").unwrap();
        assert_eq!((again.id, new), (first.id, false), "a repeat gives the first thread, also when the channel closed after it");
    }

    #[test]
    fn a_change_keeps_the_values_that_it_does_not_name() {
        let mut store = store_with(&["a"]);
        let purpose = ChannelChange { purpose: Some("The hub".into()), ..Default::default() };
        store.change_channel("a", &purpose, 11).unwrap();
        let archive = ChannelChange { state: Some(ChannelState::Archived), ..Default::default() };
        let channel = store.change_channel("a", &archive, 12).unwrap();
        assert_eq!((channel.state, channel.purpose.as_str()), (ChannelState::Archived, "The hub"));
        let none = ChannelChange { purpose: Some(" ".into()), ..Default::default() };
        let channel = store.change_channel("a", &none, 13).unwrap();
        assert_eq!((channel.state, channel.purpose.as_str()), (ChannelState::Archived, ""));
        let long = ChannelChange { purpose: Some("two\nlines".into()), ..Default::default() };
        assert!(matches!(store.change_channel("a", &long, 14), Err(StoreError::InvalidInput(_))));
    }

    #[test]
    fn the_mark_of_a_reader_only_moves_forward_and_belongs_to_one_reader() {
        let mut store = store_with(&["a"]);
        let seen = |at| ChannelViewChange { seen_at: Some(at), ..Default::default() };
        assert_eq!(store.change_channel_view("owner", "a", &seen(50), 60).unwrap().seen_at, 50);
        assert_eq!(store.change_channel_view("owner", "a", &seen(40), 61).unwrap().seen_at, 50);
        assert_eq!(store.change_channel_view("owner", "a", &seen(900), 62).unwrap().seen_at, 62);
        let mute = ChannelViewChange { muted: Some(true), ..Default::default() };
        let view = store.change_channel_view("owner", "a", &mute, 63).unwrap();
        assert_eq!((view.seen_at, view.muted), (62, true));
        assert!(store.change_channel_view("owner", "a", &seen(63), 64).unwrap().muted);
        // A muted channel never sends all posts.
        let mut after = |muted, push| {
            let view = store.change_channel_view("owner", "a", &ChannelViewChange { seen_at: None, muted, push }, 65)?;
            Ok::<_, StoreError>((view.muted, view.push))
        };
        assert_eq!(after(None, Some(PushChoice::All)).unwrap(), (false, PushChoice::All));
        assert_eq!(after(Some(true), None).unwrap(), (true, PushChoice::Questions));
        assert_eq!(after(None, Some(PushChoice::None)).unwrap(), (true, PushChoice::None));
        assert_eq!(after(Some(false), None).unwrap(), (false, PushChoice::None));
        assert_eq!(after(Some(false), Some(PushChoice::All)).unwrap(), (false, PushChoice::All));
        assert_eq!(after(None, None).unwrap(), (false, PushChoice::All));
        assert!(after(Some(true), Some(PushChoice::All)).is_err());
        assert!(store.list_channel_views("other").unwrap().is_empty());
        assert!(matches!(store.change_channel_view("owner", "none", &seen(63), 65), Err(StoreError::ChannelNotFound(_))));
        assert_eq!(store.change_channel_view("owner", GENERAL, &seen(63), 65).unwrap().channel, GENERAL);
    }

    #[test]
    fn a_folder_without_a_channel_of_its_own_belongs_to_the_channel_that_starts_its_name() {
        let names = ["engine", "engine-web", "eng"];
        let find = |folder| nearest_channel(folder, names.iter().copied());
        assert_eq!(find("engine"), Some("engine"));
        assert_eq!(find("engine-core"), Some("engine"));
        assert_eq!(find("engine.core"), Some("engine"));
        assert_eq!(find("engine-web-api"), Some("engine-web"), "the longest name wins");
        assert_eq!(find("engines"), None, "a name ends at '-', '_' or '.'");
        assert_eq!(find("web"), None);

        let mut store = store_with(&["engine"]);
        let (ours, exact) = (thread(&mut store, "ours"), thread(&mut store, "exact"));
        assert_eq!(store.place_thread(&ours, "engine-core", Mover::Agent, 11).unwrap().channel, "engine");
        assert_eq!(store.place_thread(&ours, "engine-tools", Mover::Agent, 12).unwrap().channel, "engine");
        assert!(matches!(store.place_thread(&exact, "engine-core", Mover::Person, 13), Err(StoreError::ChannelNotFound(_))));
        assert!(matches!(store.place_thread(&exact, "other", Mover::Agent, 14), Err(StoreError::ChannelNotFound(_))));
    }

    #[test]
    fn an_agent_gives_a_thread_its_first_channel_and_only_a_person_moves_it() {
        let mut store = store_with(&["a", "b"]);
        let id = thread(&mut store, "t");
        store.place_thread(&id, "a", Mover::Agent, 11).unwrap();
        store.place_thread(&id, "a", Mover::Agent, 12).unwrap();
        assert!(matches!(store.place_thread(&id, "b", Mover::Agent, 13), Err(StoreError::ThreadPlaced(at)) if at == "a"));
        assert_eq!(store.place_thread(&id, "b", Mover::Person, 14).unwrap().channel, "b");
    }

    #[test]
    fn a_thread_in_the_trash_leaves_the_list_and_a_purge_removes_its_row() {
        let mut store = store_with(&["a"]);
        let id = thread(&mut store, "t");
        store.place_thread(&id, "a", Mover::Person, 11).unwrap();
        store.conn.execute("UPDATE threads SET trashed_at = 12 WHERE id = ?1", params![id]).unwrap();
        assert!(store.list_placements().unwrap().is_empty());
        store.conn.execute("DELETE FROM threads WHERE id = ?1", params![id]).unwrap();
        let rows: i64 = store.conn.query_row("SELECT count(*) FROM thread_channels", [], |row| row.get(0)).unwrap();
        assert_eq!(rows, 0);
    }
}
