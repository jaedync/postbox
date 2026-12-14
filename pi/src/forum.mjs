export const FORUM_QUIET_MS = 5_000;
export const FORUM_LIMIT_MS = 30_000;
export const MAX_NOTIFICATION_IDS = 2048;

export function isDeliveryId(id) {
  return typeof id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
}

export function validDeliveryIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_NOTIFICATION_IDS) return false;
  for (const id of ids) if (!isDeliveryId(id)) return false;
  return new Set(ids).size === ids.length;
}

// Only a well-formed subset proves which attempts the hub accepted. A missing
// or malformed response is not an empty receipt: it must be retried.
export function validPickup(ids, accepted) {
  if (!Array.isArray(accepted) || accepted.length > ids.length) return false;
  const requested = new Set(ids);
  for (const id of accepted) if (!requested.delete(id)) return false;
  return true;
}

export function forumKey(event) {
  return JSON.stringify([event.notify_peer, event.thread_id]);
}

// Derive work from the ledger, not a second queue. A late note cannot postpone
// a due window. A frozen batch blocks only its own peer and thread.
export function forumSchedule(pending) {
  const windows = new Map();
  const running = new Set();
  const batches = new Map();
  for (const [seq, wake] of pending) {
    const batch = wake.forum;
    if (!batch || batch.phase === "Retained") continue;
    const key = forumKey(wake.event);
    if (batch.phase !== "Waiting") {
      running.add(key);
      if (batch.phase === "AwaitingPickup" || batch.phase === "Ready") batches.set(batch, wake);
      continue;
    }
    const { at } = batch;
    let window = windows.get(key);
    if (!window) {
      window = { first: at, due: at + FORUM_QUIET_MS, seqs: [] };
      windows.set(key, window);
    } else if (at < window.due) {
      window.due = Math.min(window.first + FORUM_LIMIT_MS, at + FORUM_QUIET_MS);
    }
    window.seqs.push(seq);
  }
  for (const key of running) windows.delete(key);
  return { windows: windows.values(), batches };
}
