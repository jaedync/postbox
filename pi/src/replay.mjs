import { setTimeout as delay } from "node:timers/promises";
import { computeBackoffDelay } from "./connection.mjs";

// Retain only a small live suffix. The journal covers a longer overlap.
const MAX_PENDING = 128;
const MAX_ATTEMPTS = 3;
const TIMEOUT_MS = 3000;
const live = Object.freeze({ phase: "Live" });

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
      const ready = [...state.pending, event.payload].sort((a, b) => a.seq - b.seq);
      return { state: live, ready };
    }
    return { state: { ...state, after }, ready: [event.payload] };
  }
  return { state, ready: [] };
}

// Read until the first overlap, not indefinitely. A transient failure must
// not let a newer live event consume the subscription while retrying.
export async function readReplayPage(url, token, signal, backoff) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  for (let attempt = 1; ; attempt++) {
    let response;
    try {
      response = await fetch(url, {
        headers, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      if (response.status === 200 || response.status === 408) {
        const result = await response.json();
        if (response.status === 408 && result?.timeout === true && Number.isSafeInteger(result.last_seq) && result.last_seq >= 0) {
          return result;
        }
        if (response.status === 200 && result?.matched === true && Number.isSafeInteger(result.event?.seq) && result.event.seq > 0) {
          return result;
        }
        throw new Error("Invalid replay response");
      }
      await response.body?.cancel();
      throw new Error("Replay HTTP " + response.status);
    } catch (err) {
      const permanent = response && response.status >= 400 && response.status < 500 &&
        ![408, 429].includes(response.status);
      if (signal.aborted || permanent || attempt >= MAX_ATTEMPTS) throw err;
      await delay(computeBackoffDelay(attempt, backoff), undefined, { signal });
    }
  }
}
