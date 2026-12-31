//! A question in words: an agent asks a person, and no form waits. The next post of a person in the thread answers it.
use postbox_core::{Command, Config, Principal, Target, ThreadRecord, ThreadState, TransitionError, TransitionOutcome, apply};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};

use crate::{Store, StoreError, delivery};

/// The question in words that a thread asks now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenQuestion {
    /// The next question of the thread has a higher number.
    pub id: u64,
    /// The agent that asks. Its texts have the same author.
    pub author: String,
    pub asked_at: u64,
    /// The last text of the agent itself before it asked, and not of its workers. None when it wrote nothing, or when an older hub took the question.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_id: Option<String>,
}

/// The record of a request. Its command comes first, because other queries look at the start of the record (push.rs).
#[derive(Serialize)]
struct Request<'a> {
    #[serde(flatten)]
    command: &'a Command,
    #[serde(skip_serializing_if = "Option::is_none")]
    text_id: Option<String>,
}

/// The record of a command. A request also names the last text of its agent: the clock has seconds, so the time cannot
/// tell that text from one that came after the request. It is in the record and not in a column, because an older hub
/// after a rollback would leave the text of the last question in a column.
pub(crate) fn audit_detail(conn: &Connection, thread_id: &str, cmd: &Command) -> Result<String, StoreError> {
    let Command::AgentAskHuman { agent } = cmd else { return Ok(serde_json::to_string(cmd)?) };
    let text_id = conn
        .prepare_cached(
            "SELECT id FROM messages m
             WHERE thread_id = ?1 AND via = 'agent' AND author = ?2
               AND kind NOT IN ('progress', 'form', 'form_answer', 'file')
               AND NOT EXISTS (SELECT 1 FROM worker_posts w WHERE w.message_id = m.id AND w.worker IS NOT NULL)
             ORDER BY created_at DESC, rowid DESC LIMIT 1",
        )?
        .query_row([thread_id, agent], |row| row.get(0))
        .optional()?;
    Ok(serde_json::to_string(&Request { command: cmd, text_id })?)
}

/// The last request of an agent. The caller knows that the thread waits for a person and that no form waits.
pub(crate) fn last_request(conn: &Connection, thread_id: &str) -> rusqlite::Result<Option<OpenQuestion>> {
    conn.prepare_cached(
        "SELECT id, actor, at, json_extract(detail, '$.text_id') FROM audit
         WHERE thread_id = ?1 AND action = 'command' AND detail LIKE '%\"agent_ask_human\"%'
         ORDER BY at DESC, id DESC LIMIT 1",
    )?
    .query_row([thread_id], |row| Ok(OpenQuestion { id: row.get(0)?, author: row.get(1)?, asked_at: row.get(2)?, text_id: row.get(3)? }))
    .optional()
}

/// Older hubs kept a question in words open after the reply of a person. This closes each of them, one time. The clock
/// has seconds, so a post in the second of the question does not count. No agent wakes for it, and a reminder stays.
pub(crate) fn close_answered(conn: &Connection, cfg: Config) -> Result<usize, StoreError> {
    const ANSWERED: &str = "SELECT id, person, updated_at FROM (
            SELECT t.id, t.updated_at, (
                SELECT m.author FROM messages m
                WHERE m.thread_id = t.id AND m.via = 'human' AND m.kind != 'form_answer' AND m.created_at > (
                    SELECT MAX(a.at) FROM audit a
                    WHERE a.thread_id = t.id AND a.action = 'command' AND a.detail LIKE '%\"agent_ask_human\"%')
                ORDER BY m.created_at LIMIT 1) AS person
            FROM threads t
            WHERE t.trashed_at IS NULL AND json_extract(t.state_json, '$.approval.pending') = 1)
        WHERE person IS NOT NULL";
    let answered: Vec<(String, String, u64)> = conn
        .prepare(ANSWERED)?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    if answered.is_empty() {
        return Ok(0);
    }
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let mut closed = 0;
    for (thread, id, at) in answered {
        let person = Principal::Human { id };
        let Some(answer) = Store::close_question(&tx, cfg, &thread, &person, at)? else { continue };
        if !matches!(answer.next.state, ThreadState::Snoozed { .. }) {
            Store::back_to_agents(&tx, cfg, &thread, answer, &person, at)?;
        }
        closed += 1;
    }
    tx.commit()?;
    Ok(closed)
}

impl Store {
    /// The post of a person answers a question in words. As with the answer of a form, that is not consent, and the
    /// thread goes back to the agents. A form that still waits keeps its question. Returns the new state, or None
    /// when no question in words waits.
    pub fn answer_in_words(
        &mut self,
        thread_id: &str,
        person: &Principal,
        now: u64,
    ) -> Result<Option<TransitionOutcome>, StoreError> {
        let cfg = self.cfg;
        let tx = self.begin_write()?;
        let outcome = Self::answer_in_words_on_tx(&tx, cfg, thread_id, person, now)?;
        tx.commit()?;
        Ok(outcome)
    }

    pub(crate) fn answer_in_words_on_tx(
        tx: &Connection,
        cfg: Config,
        thread_id: &str,
        person: &Principal,
        now: u64,
    ) -> Result<Option<TransitionOutcome>, StoreError> {
        Self::close_question(tx, cfg, thread_id, person, now)?
            .map(|answered| Self::back_to_agents(tx, cfg, thread_id, answered, person, now))
            .transpose()
    }

    fn close_question(
        tx: &Connection,
        cfg: Config,
        thread_id: &str,
        person: &Principal,
        now: u64,
    ) -> Result<Option<TransitionOutcome>, StoreError> {
        if !matches!(person, Principal::Human { .. }) {
            return Ok(None);
        }
        let raw: Option<String> = tx
            .query_row(
                "SELECT state_json FROM threads WHERE id = ?1 AND trashed_at IS NULL",
                params![thread_id],
                |r| r.get(0),
            )
            .optional()?;
        let raw = raw.ok_or_else(|| StoreError::ThreadNotFound(thread_id.to_string()))?;
        let mut current: ThreadRecord = serde_json::from_str(&raw)?;
        if !current.approval.pending || delivery::form_waits(tx, thread_id)? {
            return Ok(None);
        }
        if now > current.clock {
            current = apply(&current, &Command::Tick { now }, cfg)?.next;
        }
        let answer = Command::HumanAnswer { principal: person.clone() };
        Self::write_command(tx, cfg, thread_id, current, &answer, person, now).map(Some)
    }

    fn back_to_agents(
        tx: &Connection,
        cfg: Config,
        thread_id: &str,
        answered: TransitionOutcome,
        person: &Principal,
        now: u64,
    ) -> Result<TransitionOutcome, StoreError> {
        let back = Command::HumanHandoff { principal: person.clone(), next_target: Target::Any };
        match Self::write_command(tx, cfg, thread_id, answered.next.clone(), &back, person, now) {
            Ok(outcome) => Ok(outcome),
            // An agent works in the thread already.
            Err(StoreError::Transition(TransitionError::InvalidState)) => Ok(answered),
            Err(error) => Err(error),
        }
    }
}
