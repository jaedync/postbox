//! One agent session posts for the workers that it runs, for example for a swarm. The post has the name of its worker,
//! and the session stays its author: a reader sees `otto/scout`, and an answer goes to otto.
//!
//! The author can also give a post or a new thread a key. A second try with the same key makes no second one.
use rusqlite::{params, Connection, OptionalExtension};

use crate::forum::sanitize_agent_display_name;
use crate::{Store, StoreError, StoredMessage, ThreadSummary};

pub const MAX_POST_KEY: usize = 120;

pub(crate) fn init_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS worker_posts (
            message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
            thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
            author TEXT NOT NULL,
            worker TEXT,
            post_key TEXT,
            UNIQUE(thread_id, author, post_key)
        );
        CREATE TABLE IF NOT EXISTS thread_keys (
            thread_id TEXT PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
            author TEXT NOT NULL,
            thread_key TEXT NOT NULL,
            UNIQUE(author, thread_key)
        );",
    )?;
    Ok(())
}

/// The worker and the key of a post, both checked.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WorkerPost {
    worker: Option<String>,
    key: Option<String>,
}

impl WorkerPost {
    pub fn parse(worker: Option<&str>, key: Option<&str>) -> Result<Self, StoreError> {
        let worker = worker
            .map(|raw| {
                sanitize_agent_display_name(raw).ok_or_else(|| {
                    StoreError::InvalidInput("the name of a worker has letters, digits, '-', '_' or '.', and names such as 'owner' are taken".into())
                })
            })
            .transpose()?;
        let key = key.map(str::trim);
        if key.is_some_and(|key| key.is_empty() || key.len() > MAX_POST_KEY || key.chars().any(char::is_control)) {
            return Err(StoreError::InvalidInput(format!("a post key has 1 to {MAX_POST_KEY} characters")));
        }
        Ok(Self { worker, key: key.map(String::from) })
    }

    pub fn is_empty(&self) -> bool {
        self.worker.is_none() && self.key.is_none()
    }

    pub fn key(&self) -> Option<&str> {
        self.key.as_deref()
    }

    /// The name that a reader sees. A handle never has a slash, so this is never the name of another agent.
    pub fn shown_as(&self, handle: &str) -> String {
        self.worker.as_ref().map_or_else(|| handle.to_string(), |worker| format!("{handle}/{worker}"))
    }
}

impl Store {
    /// The thread that this author made with this key before.
    pub fn earlier_thread(&self, author: &str, key: &str) -> Result<Option<ThreadSummary>, StoreError> {
        let id: Option<String> = self
            .conn
            .prepare_cached("SELECT thread_id FROM thread_keys WHERE author = ?1 AND thread_key = ?2")?
            .query_row([author, key], |row| row.get(0))
            .optional()?;
        id.map(|id| self.get_thread(&id)).transpose()
    }

    pub fn name_thread(&mut self, thread_id: &str, author: &str, key: &str) -> Result<(), StoreError> {
        self.conn.execute(
            "INSERT INTO thread_keys(thread_id, author, thread_key) VALUES(?1, ?2, ?3)",
            [thread_id, author, key],
        )?;
        Ok(())
    }

    /// The post that this author made with this key before, and the worker that it was for.
    pub fn earlier_post(&self, thread_id: &str, author: &str, post: &WorkerPost) -> Result<Option<(StoredMessage, WorkerPost)>, StoreError> {
        let Some(key) = &post.key else { return Ok(None) };
        let found = self
            .conn
            .prepare_cached(
                "SELECT m.id, m.kind, m.body, m.created_at, w.worker, m.via FROM worker_posts w JOIN messages m ON m.id = w.message_id
                 WHERE w.thread_id = ?1 AND w.author = ?2 AND w.post_key = ?3",
            )?
            .query_row(params![thread_id, author, key], |row| {
                let before = WorkerPost { worker: row.get(4)?, key: Some(key.clone()) };
                let msg = StoredMessage {
                    id: row.get(0)?,
                    thread_id: thread_id.to_string(),
                    via: row.get(5)?,
                    author: author.to_string(),
                    author_handle: String::new(),
                    kind: row.get(1)?,
                    body: row.get(2)?,
                    created_at: row.get::<_, i64>(3)?.max(0) as u64,
                    reactions: Vec::new(),
                    read_by: Vec::new(),
                };
                Ok((msg, before))
            })
            .optional()?;
        found
            .map(|(mut msg, before)| {
                msg.author_handle = self.lookup_handle(author)?.unwrap_or_default();
                Ok((msg, before))
            })
            .transpose()
    }

    /// Call this in the transaction that saves the post.
    pub fn name_post(&mut self, msg: &StoredMessage, post: &WorkerPost) -> Result<(), StoreError> {
        if !post.is_empty() {
            self.conn.execute(
                "INSERT INTO worker_posts(message_id, thread_id, author, worker, post_key) VALUES(?1, ?2, ?3, ?4, ?5)",
                params![msg.id, msg.thread_id, msg.author, post.worker, post.key],
            )?;
        }
        Ok(())
    }

    /// Show each post of a worker under its name. The session wrote it, so it is not a reader of it.
    pub(crate) fn show_workers(&self, thread_id: &str, messages: &mut [StoredMessage]) -> Result<(), StoreError> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT message_id, worker FROM worker_posts WHERE thread_id = ?1 AND worker IS NOT NULL")?;
        let mut workers = stmt
            .query_map([thread_id], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<std::collections::HashMap<String, String>>>()?;
        for msg in messages.iter_mut().filter(|_| !workers.is_empty()).collect::<Vec<_>>() {
            if let Some(worker) = workers.remove(&msg.id) {
                msg.author_handle = format!("{}/{worker}", msg.author_handle);
                msg.read_by.retain(|reader| reader.principal_id != msg.author);
            }
        }
        Ok(())
    }
}
