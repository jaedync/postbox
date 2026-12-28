import { setTimeout as delay } from "node:timers/promises";
import { computeBackoffDelay } from "./connection.mjs";

// Retain only a small live suffix. The journal covers a longer overlap.
const MAX_PENDING = 128;
const MAX_ATTEMPTS = 3;
const TIMEOUT_MS = 3000;
const live = Object.freeze({ phase: "Live" });

function mergeOrderedUnique(first, second) {
  const combined = [...first, ...second].sort((a, b) => a.seq - b.seq);
  const out = [];
  let lastSeq = -1;
  for (const item of combined) {
    if (item.seq === lastSeq) continue;
    lastSeq = item.seq;
    out.push(item);
  }
  return out;
}

export function initialReplay(since) {
  return since === null ? live : { phase: "Waiting", after: since };
}

/**
 * Waiting -> Replaying -> Live. A reset invalidates the old journal prefix.
 * Completion or cancellation closes the queue and releases the pending payloads.
 * Only the requesting subscription receives history. Other subscriptions
 * continue to consume the shared live stream independently.
 */
export function transitionReplay(state, event) {
  if (event.type === "CLOSE" || state.phase === "Closed") return { state: { phase: "Closed" }, ready: [] };
  if (event.type === "RESET" && state.phase !== "Live") {
    return { state: initialReplay(event.after), ready: [] };
  }
  if (event.type === "OPEN" && state.phase === "Waiting") {
    const through = event.cursor === null ? null : Number(event.cursor);
    return {
      state: {
        phase: "Replaying", after: state.after, pending: [], spilled: false,
        through: Number.isSafeInteger(through) ? through : null,
      },
      ready: [],
    };
  }
  if (event.type === "FRAME") {
    if (state.phase === "Live") return { state, ready: [event.payload] };
    // A 408 reset can still rebase an ahead cursor. Only the subscription
    // reducer may reject a low sequence, after the replay result arrives.
    if (state.phase !== "Replaying") return { state, ready: [] };
    if (state.pending.length === MAX_PENDING) {
      // Extend the replay boundary rather than grow an unbounded per-peer queue.
      return { state: { ...state, through: event.payload.seq, pending: [], spilled: true }, ready: [] };
    }
    return { state: { ...state, pending: [...state.pending, event.payload] }, ready: [] };
  }
  if (state.phase !== "Replaying") return { state, ready: [] };
  if (event.type === "DRAIN") {
    // A timeout sent before the overflow says nothing about the spilled events.
    if (state.spilled && event.lastSeq < state.through) {
      return { state: { ...state, after: event.lastSeq, spilled: false }, ready: [] };
    }
    return { state: live, ready: state.pending };
  }
  if (event.type === "PAGE") {
    const after = event.payload.seq;
    const reached = (state.through !== null && after >= state.through) ||
      (state.pending.length > 0 && after >= state.pending[0].seq);
    if (reached) {
      const ready = mergeOrderedUnique(state.pending, [event.payload]);
      return { state: live, ready };
    }
    return { state: { ...state, after }, ready: [event.payload] };
  }
  if (event.type === "BATCH") {
    const events = Array.isArray(event.events) ? event.events : [];
    const lastEventSeq = events.length > 0 ? events[events.length - 1].seq : null;
    if (event.hasMore) {
      const after = lastEventSeq ?? event.lastSeq;
      const reached = (state.through !== null && after >= state.through) ||
        (state.pending.length > 0 && after >= state.pending[0].seq);
      if (reached) {
        return { state: live, ready: mergeOrderedUnique(events, state.pending) };
      }
      return { state: { ...state, after }, ready: events };
    }
    if (state.spilled && event.lastSeq < state.through) {
      return { state: { ...state, after: event.lastSeq, spilled: false }, ready: events };
    }
    return { state: live, ready: mergeOrderedUnique(events, state.pending) };
  }
  return { state, ready: [] };
}

class UnreadableReplay extends Error {}

/** retry: the hub still has the history. limited: try a few times. final: no history will come. */
function replayFailure(err, status) {
  if (err instanceof UnreadableReplay) return "limited";
  const refused = typeof status === "number" && status >= 400 && status < 500 && ![408, 429].includes(status);
  return refused ? "final" : "retry";
}

async function readJson(response) {
  try {
    return await response.json();
  } catch (err) {
    if (err instanceof SyntaxError) throw new UnreadableReplay("Invalid replay response");
    throw err;
  }
}

// Read until the first overlap, not indefinitely. A transient failure must not let a newer live
// event consume the subscription, so an outage lasts until the page comes or the caller aborts.
// onOutage reports it once.
export async function readReplayPage(url, token, signal, backoff, onOutage) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  for (let attempt = 1; ; attempt++) {
    let response;
    try {
      response = await fetch(url, {
        headers, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      if (response.status === 200 || response.status === 408) {
        const contentType = (response.headers.get("content-type") || "").toLowerCase();
        if (contentType.includes("text/event-stream")) {
          await response.body?.cancel();
          const err = new Error("Replay endpoint returned event-stream");
          err.status = 404;
          throw err;
        }
        const result = await readJson(response);
        if (response.status === 408 && result?.timeout === true && Number.isSafeInteger(result.last_seq) && result.last_seq >= 0) {
          return result;
        }
        if (
          response.status === 200 &&
          Array.isArray(result?.events) &&
          Number.isSafeInteger(result.last_seq) &&
          result.last_seq >= 0 &&
          typeof result.has_more === "boolean" &&
          result.events.every((ev) => Number.isSafeInteger(ev?.seq) && ev.seq > 0)
        ) {
          return result;
        }
        if (response.status === 200 && result?.matched === true && Number.isSafeInteger(result.event?.seq) && result.event.seq > 0) {
          return result;
        }
        throw new UnreadableReplay("Invalid replay response");
      }
      await response.body?.cancel();
      const err = new Error("Replay HTTP " + response.status);
      err.status = response.status;
      throw err;
    } catch (err) {
      const failure = replayFailure(err, err?.status ?? response?.status);
      if (signal.aborted || failure === "final" || (failure === "limited" && attempt >= MAX_ATTEMPTS)) throw err;
      if (attempt === MAX_ATTEMPTS) onOutage(err);
      await delay(computeBackoffDelay(attempt, backoff), undefined, { signal });
    }
  }
}
