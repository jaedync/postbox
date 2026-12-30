//! An agent can wake other agents with a post. In each thread the wakes of one hour have a limit: two agents that wake
//! each other stop there, because the post that finds no wake left wakes nobody. A post of a person starts the count
//! again. The count comes from the deliveries, so there is no state to keep in step.
use rusqlite::params;

use crate::notifications::{ForumNotification, Recipient, insert_delivery};
use crate::{Store, StoreError, StoredMessage};

pub const DEFAULT_WAKES_PER_HOUR: u32 = 60;
pub const WAKES_PER_HOUR_ENV: &str = "POSTBOX_AGENT_WAKES_PER_HOUR";
const HOUR: u64 = 3600;

/// The limit from the environment. Zero turns the wakes of agents off.
pub(crate) fn env_wakes_per_hour() -> u32 {
    let Ok(raw) = std::env::var(WAKES_PER_HOUR_ENV) else {
        return DEFAULT_WAKES_PER_HOUR;
    };
    raw.trim().parse().unwrap_or_else(|_| {
        tracing::warn!("{WAKES_PER_HOUR_ENV} is not a whole number; using {DEFAULT_WAKES_PER_HOUR}");
        DEFAULT_WAKES_PER_HOUR
    })
}

impl Store {
    pub fn agent_wakes_per_hour(&self) -> u32 {
        self.agent_wakes_per_hour
    }

    pub fn set_agent_wakes_per_hour(&mut self, limit: u32) {
        self.agent_wakes_per_hour = limit;
    }

    /// Make a delivery of a new post for each agent that it wakes, in the order of `to`, until the limit of the
    /// thread. Call this in the transaction that saves the post: then no other post can use the same wakes.
    pub fn wake_agents(
        &mut self,
        msg: &StoredMessage,
        to: &[Recipient<'_>],
        now: u64,
    ) -> Result<Vec<ForumNotification>, StoreError> {
        let limit = self.agent_wakes_per_hour as usize;
        let tx = self.begin_write()?;
        let used: usize = tx
            .prepare_cached(
                "SELECT COUNT(*) FROM messages m JOIN forum_notifications n ON n.message_id = m.id
                 WHERE m.thread_id = ?1 AND m.via = 'agent' AND n.requested_at + ?2 > ?3 AND m.rowid >
                    (SELECT COALESCE(MAX(rowid), 0) FROM messages WHERE thread_id = ?1 AND via = 'human')",
            )?
            .query_row(params![msg.thread_id, HOUR, now], |row| row.get(0))?;
        let woken = to
            .iter()
            .take(limit.saturating_sub(used))
            .map(|recipient| insert_delivery(&tx, msg, *recipient, now))
            .collect::<Result<_, _>>()?;
        tx.commit()?;
        Ok(woken)
    }
}
