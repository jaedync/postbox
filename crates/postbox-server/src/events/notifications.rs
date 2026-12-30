//! Write addressed replies and their replay envelopes before notifying any subscriber.
use std::sync::Arc;

use postbox_core::TransitionOutcome;
use postbox_store::notifications::{ForumNotification, NotificationRequest};
use postbox_store::{StoreError, StoredMessage};

use crate::federation::resolve_effective_principal_key;

use super::{EventJournal, JournalStorage, MAX_REPLAY_BYTES, ResponseEventKind, SequencedEvent};

impl ResponseEventKind {
    pub(crate) fn thread_reply(
        msg: &StoredMessage,
        receipt: Option<&ForumNotification>,
        rerouted: bool,
        notified: &[Box<str>],
    ) -> Self {
        Self::ThreadReply {
            thread_id: msg.thread_id.clone(),
            message_id: Box::from(msg.id.as_str()),
            actor: msg.author.clone(),
            actor_handle: Some(msg.author_handle.clone()),
            via: Box::from(msg.via.as_str()),
            body: Box::from(msg.body.as_str()),
            message_kind: Box::from(msg.kind.as_str()),
            notify_peer: receipt.map(|n| Box::from(n.notify_peer.as_str())),
            delivery_id: receipt.map(|n| Box::from(n.delivery_id.as_str())),
            rerouted,
            notified: Box::from(notified),
        }
    }

    /// The post of a person answered the question in words of this thread. The reply says that to each watcher of the
    /// thread, so this event is only for the subscribers that do not get the post.
    pub(crate) fn thread_changed(thread: &str, person: &str, change: &TransitionOutcome) -> Self {
        Self::ThreadStateChanged {
            thread_id: thread.into(),
            phase: postbox_store::phase_label(&change.next.state).into(),
            actor: Some(person.into()),
            deliveries: change.deliveries.clone(),
        }
    }
}

pub(crate) struct Publication {
    pub first_seq: u64,
    pub replies: Vec<(StoredMessage, ForumNotification)>,
}

impl EventJournal {
    pub(crate) fn publish_notifications(
        &self,
        thread: &str,
        sender: &str,
        request: NotificationRequest<'_>,
        at: u64,
    ) -> Result<Publication, StoreError> {
        // Same lock order as publish_recorded. Hold the store through the live
        // broadcast so a concurrent purge cannot put deleted content back.
        let _guard = self
            .publish_gate
            .lock()
            .expect("journal publisher poisoned");
        let JournalStorage::Wal(store) = &self.storage else {
            unreachable!("AppState journals are backed by the store")
        };
        let mut store = store.lock().expect("store mutex poisoned");
        self.sync_sqlite_window_with_store(&store);
        let rerouted = matches!(request, NotificationRequest::Reroute { .. });
        let named: Vec<String> = match &request {
            NotificationRequest::Post { recipients, .. } => recipients
                .iter()
                .map(|to| resolve_effective_principal_key(to.principal, Some(to.address)))
                .collect(),
            NotificationRequest::Reroute { .. } => Vec::new(),
        };
        let mut batch = store.prepare_notifications(thread, sender, request, at, MAX_REPLAY_BYTES)?;
        batch.tell_only(|subscriber| named.iter().all(|agent| agent != subscriber));
        let persisted_head = batch.persisted_event_seq()?;
        let first_seq = self
            .inner
            .lock()
            .expect("journal mutex poisoned")
            .next_seq
            .max(persisted_head.saturating_add(1));
        // Each agent of a post to several agents learns who else has it.
        let notified: Vec<Box<str>> = match batch.replies() {
            all @ [_, _, ..] if !rerouted => all
                .iter()
                .map(|(_, n)| Box::from(n.notify_peer.as_str()))
                .collect(),
            _ => Vec::new(),
        };
        // Only the first event is a new reply. The others are more deliveries of it, as after a reroute.
        let replies = batch.replies().iter().enumerate().map(|(i, (msg, receipt))| {
            ResponseEventKind::thread_reply(
                msg,
                Some(receipt),
                rerouted || (i > 0 && !notified.is_empty()),
                &notified,
            )
        });
        let answered = batch.answered().map(|change| ResponseEventKind::thread_changed(thread, sender, change));
        let kinds: Vec<_> = replies.chain(answered).collect();
        let mut events = Vec::with_capacity(kinds.len());
        let mut replay = Vec::with_capacity(kinds.len());
        let mut bytes = 0;
        for (i, event) in kinds.into_iter().enumerate() {
            let event = SequencedEvent { seq: first_seq + i as u64, at, event };
            let json = serde_json::to_string(&event)?;
            bytes += json.len();
            if bytes > MAX_REPLAY_BYTES {
                return Err(StoreError::NotificationBatchTooLarge);
            }
            replay.push(json);
            events.push(Arc::new(event));
        }
        let keep_froms = {
            let inner = self.inner.lock().expect("journal mutex poisoned");
            if events.len() > inner.capacity {
                return Err(StoreError::NotificationBatchTooLarge);
            }
            inner.simulate_retention_keep_froms(
                events.iter().zip(&replay).map(|(ev, json)| (ev.seq, json.len())),
            )
        };
        let sqlite_keep_froms: Vec<u64> = keep_froms.iter().map(|(_, sql)| *sql).collect();
        let replies = batch.commit_with_keep_froms(first_seq, &sqlite_keep_froms, &replay)?;
        let mut inner = self.inner.lock().expect("journal mutex poisoned");
        for ((event, json), (ram_keep_from, sqlite_keep_from)) in
            events.into_iter().zip(replay).zip(keep_froms)
        {
            debug_assert!(event.seq >= inner.next_seq);
            inner.next_seq = event.seq.saturating_add(1);
            let json_len = json.len();
            inner.retain_event(Arc::clone(&event), json_len, ram_keep_from);
            inner.retain_sqlite_event(event.seq, json_len, sqlite_keep_from);
            // No subscribers is normal. The transaction already committed replay.
            let _ = self.tx.send(event);
        }
        Ok(Publication { first_seq, replies })
    }
}
