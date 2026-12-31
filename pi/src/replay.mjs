import { setTimeout as delay } from "node:timers/promises";
import { computeBackoffDelay } from "./connection.mjs";

// Retain only a small live suffix. The journal covers a longer overlap.
const MAX_PENDING = 128;
const OUTAGE_ATTEMPT = 3;
const TIMEOUT_MS = 15_000;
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
  if (event.type === "REBASE") {
    // The reset response can trail the first low frames of the new journal.
    // Only a sequence rollover separates those frames from the old suffix.
    const first = state.pending.findIndex((item, i) => item.seq < (i ? state.pending[i - 1].seq : state.through));
    const pending = first < 0 ? [] : state.pending.slice(first);
    return { state: { ...state, after: event.after, pending, through: null, spilled: false }, ready: [] };
  }
  // SSE can lag behind HTTP. Never emit a frame from a spill page a second time.
  const suffix = () => state.spilled ? state.pending.filter(item => item.seq > state.after) : state.pending;
  if (event.type === "DRAIN") {
    // A timeout sent before the overflow says nothing about the spilled events.
    const last = event.lastSeq ?? state.after;
    const after = Math.max(state.after, last);
    if (state.spilled && (event.hasMore || last < state.through || last < state.after)) {
      return { state: { ...state, after }, ready: [] };
    }
    return { state: live, ready: suffix() };
  }
  if (event.type === "PAGE") {
    const after = event.payload.seq;
    const reached = (state.through !== null && after >= state.through) ||
      (state.pending.length > 0 && after >= state.pending[0].seq);
    if (reached) {
      const ready = mergeOrderedUnique(suffix(), [event.payload]);
      return { state: live, ready };
    }
    return { state: { ...state, after }, ready: [event.payload] };
  }
  if (event.type === "BATCH") {
    const events = Array.isArray(event.events) ? event.events : [];
    const lastEventSeq = events.length > 0 ? events[events.length - 1].seq : null;
    const last = event.hasMore ? lastEventSeq ?? event.lastSeq : event.lastSeq;
    const after = Math.max(state.after, last);
    // After overflow only a complete snapshot can replace the discarded frames.
    // Keep the unconsumed suffix for the final merge, not items already emitted.
    if (state.spilled && (event.hasMore || last < state.through || last < state.after)) {
      const pending = state.pending.filter(item => item.seq > after);
      return { state: { ...state, after, pending }, ready: events };
    }
    if (event.hasMore) {
      const reached = (state.through !== null && after >= state.through) ||
        (state.pending.length > 0 && after >= state.pending[0].seq);
      if (reached) {
        return { state: live, ready: mergeOrderedUnique(events, state.pending) };
      }
      return { state: { ...state, after }, ready: events };
    }
    return { state: live, ready: mergeOrderedUnique(events, suffix()) };
  }
  return { state, ready: [] };
}

/** True when the hub refused the request, so no history will come. After any other failure it still has the history. */
const isRefused = (status) => status >= 400 && status < 500 && ![408, 429].includes(status);

async function readJson(response) {
  try {
    return await response.json();
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error("Invalid replay response");
    throw err;
  }
}

// Read until the first overlap, not indefinitely. A failure or the page of a proxy must not let a newer
// live event consume the subscription, so an outage lasts until the page comes or the caller aborts.
// onOutage reports it once.
export async function readReplayPage(url, token, signal, backoff, onOutage, hold = {}) {
  const headers = { Accept: "application/json", ...hold };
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
        throw new Error("Invalid replay response");
      }
      await response.body?.cancel();
      const err = new Error("Replay HTTP " + response.status);
      err.status = response.status;
      throw err;
    } catch (err) {
      if (signal.aborted || isRefused(err?.status ?? response?.status)) throw err;
      if (attempt === OUTAGE_ATTEMPT) onOutage?.(err);
      await delay(computeBackoffDelay(attempt, backoff), undefined, { signal });
    }
  }
}
