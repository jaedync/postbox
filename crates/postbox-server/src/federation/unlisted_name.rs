//! A message to a name that is not in the peer list: the sender learns it, and the names near it.

use super::validation::{lock_inner, read_store, MAX_IDENTIFIER_LEN};
use crate::{now_secs, AppState};

/// What to tell the sender when the peer list does not have the name. The message is on its way already,
/// so an error here costs only the note.
pub(super) fn note_for_sender(state: &AppState, to: &str) -> Option<String> {
    // The peer list forgets a session after a while and at a restart, but the session still owns its name.
    let has_owner = read_store(state, |store| {
        Ok(store.has_active_agent_principal(to, now_secs())?
            || if to.contains('@') {
                store.lookup_peer_owner(to)?.is_some()
            } else {
                !store.list_peer_owners_by_short_name(to)?.is_empty()
            })
    });
    let addresses: Vec<String> = match (has_owner, lock_inner(state)) {
        (Ok(false), Ok(inner)) => inner.peers.keys().cloned().collect(),
        (Ok(true), _) => return None,
        (Err((_, error)), _) | (_, Err((_, error))) => {
            tracing::warn!(%error, "could not tell a sender whether a session has the name");
            return None;
        }
    };
    if addresses.iter().any(|address| address == to) {
        return None;
    }
    let mut note = String::from("No session is registered with this name now. The message waits until one reads it under this name.");
    let name = to.split('@').next().unwrap_or_default().to_ascii_lowercase();
    if name.len() > MAX_IDENTIFIER_LEN {
        return Some(note);
    }
    let prefix = format!("{name}-"); // An address often ends with a random part.
    let mut near: Vec<(usize, &String)> = addresses
        .iter()
        .filter_map(|address| {
            let peer = address.split('@').next()?.to_ascii_lowercase();
            let distance = strsim::osa_distance(&name, &peer);
            (distance <= 2 || peer.starts_with(&prefix)).then_some((distance, address))
        })
        .collect();
    near.sort_unstable();
    let near: Vec<&str> = near.into_iter().take(3).map(|(_, address)| address.as_str()).collect();
    if !near.is_empty() {
        note.push_str(&format!(" Names near it: {}.", near.join(", ")));
    }
    Some(note)
}

#[cfg(test)]
mod tests {
    use super::*;
    use postbox_core::Config;
    use postbox_store::Store;

    #[test]
    fn a_store_that_fails_gives_no_note_and_no_error() {
        let state = AppState::new(Store::open_in_memory(Config::default()).unwrap());
        assert!(note_for_sender(&state, "nobody").is_some());
        let broken = std::sync::Arc::clone(&state);
        let _ = std::thread::spawn(move || {
            let _store = broken.store.lock().unwrap();
            panic!("break the store");
        })
        .join();
        assert_eq!(note_for_sender(&state, "nobody"), None);
    }
}
