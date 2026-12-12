/**
 * Explicit closed connection and watcher state machine for Postbox.
 *
 * States (closed discriminated union):
 * - Disconnected { cursor }
 * - Connecting   { transport: "unix" | "http", attempt, cursor }
 * - Live         { transport: "unix" | "http", cursor }
 * - Backoff      { transport: "unix" | "http", attempt, nextRetryAt, lastError, cursor }
 *
 * Pure reducer: `transition(state, event, config)` performs zero I/O and returns
 * `{ state, effects }`.
 */

export const DEFAULT_BACKOFF = Object.freeze({
  baseDelayMs: 250,
  maxDelayMs: 30_000,
});

const VALID_TRANSPORTS = new Set(["unix", "http"]);

/**
 * Create the initial disconnected state.
 * @param {string | null} [cursor]
 */
export function createConnectionState(cursor = null) {
  return Object.freeze({
    kind: "Disconnected",
    cursor: typeof cursor === "string" && cursor.length > 0 ? cursor : null,
  });
}

/**
 * Compute capped exponential backoff delay in milliseconds.
 * @param {number} attempt 1-based consecutive failure count
 * @param {{ baseDelayMs?: number, maxDelayMs?: number }} [backoff]
 */
export function computeBackoffDelay(attempt, backoff = DEFAULT_BACKOFF) {
  const base =
    typeof backoff?.baseDelayMs === "number" && backoff.baseDelayMs > 0
      ? backoff.baseDelayMs
      : DEFAULT_BACKOFF.baseDelayMs;
  const max =
    typeof backoff?.maxDelayMs === "number" && backoff.maxDelayMs >= base
      ? backoff.maxDelayMs
      : Math.max(base, DEFAULT_BACKOFF.maxDelayMs);
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const exponent = Math.min(safeAttempt - 1, 30);
  return Math.min(base * 2 ** exponent, max);
}

export function normalizeSelfSet(selfPrincipal) {
  const set = new Set();
  if (typeof selfPrincipal === "string" && selfPrincipal.length > 0) {
    set.add(selfPrincipal);
  } else if (Array.isArray(selfPrincipal) || selfPrincipal instanceof Set) {
    for (const item of selfPrincipal) {
      if (typeof item === "string" && item.length > 0) set.add(item);
    }
  }
  return set;
}

export function matchesSelfIdentity(value, selfPrincipal) {
  if (typeof value !== "string" || value.length === 0) return false;
  const selfSet = normalizeSelfSet(selfPrincipal);
  if (selfSet.size === 0) return false;
  if (selfSet.has(value)) return true;
  for (const self of selfSet) {
    if (value.endsWith(`::${self}`) || self.endsWith(`::${value}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Determine whether an incoming event should wake `selfPrincipal`.
 * Hard anti-storm rule: an actor never wakes itself (across canonical `token::peer`, `peer`, and `principal`).
 *
 * @param {Record<string, unknown> | null | undefined} event
 * @param {string | string[] | Set<string> | null | undefined} selfPrincipal
 * @returns {{ deliver: boolean, reason: string }}
 */
export function filterWakeEvent(event, selfPrincipal) {
  if (!event || typeof event !== "object") {
    return { deliver: false, reason: "invalid_event" };
  }
  if (event.kind === "resync") {
    return { deliver: false, reason: "control_event" };
  }
  const selfSet = normalizeSelfSet(selfPrincipal);
  if (selfSet.size > 0) {
    if (matchesSelfIdentity(event.actor, selfSet) || matchesSelfIdentity(event.from, selfSet)) {
      return { deliver: false, reason: "self_actor" };
    }
  }

  if (Array.isArray(event.deliveries)) {
    if (selfSet.size > 0) {
      const matched = event.deliveries.some(
        (d) =>
          d &&
          typeof d === "object" &&
          d.kind === "wake" &&
          matchesSelfIdentity(d.agent, selfSet),
      );
      if (matched) {
        return { deliver: true, reason: "wake_matched" };
      }
      return { deliver: false, reason: "no_wake_delivery" };
    }
    const anyWake = event.deliveries.some(
      (d) => d && typeof d === "object" && d.kind === "wake",
    );
    return anyWake
      ? { deliver: true, reason: "wake_matched" }
      : { deliver: false, reason: "no_wake_delivery" };
  }

  return { deliver: true, reason: "non_self_event" };
}

function nextCursor(current, incoming) {
  return typeof incoming === "string" && incoming.length > 0 ? incoming : current;
}

function validTransport(transport, fallback = "http") {
  return VALID_TRANSPORTS.has(transport) ? transport : fallback;
}

/**
 * Single pure transition function for the Postbox connection & watcher lifecycle.
 *
 * @param {object} state
 * @param {object} event
 * @param {{ selfPrincipal?: string | null, backoff?: { baseDelayMs?: number, maxDelayMs?: number } }} [config]
 * @returns {{ state: object, effects: object[] }}
 */
export function transition(state, event, config = {}) {
  if (!state || typeof state !== "object" || !event || typeof event !== "object") {
    return { state, effects: [{ type: "Ignored", reason: "invalid_arguments" }] };
  }

  const backoffCfg = config.backoff ?? DEFAULT_BACKOFF;
  const selfPrincipal = config.selfPrincipal ?? null;

  if (event.type === "DISCONNECT") {
    if (state.kind === "Disconnected") {
      return { state, effects: [] };
    }
    return {
      state: Object.freeze({ kind: "Disconnected", cursor: state.cursor ?? null }),
      effects: [{ type: "CloseTransport" }],
    };
  }

  switch (state.kind) {
    case "Disconnected": {
      if (event.type === "CONNECT") {
        const transport = validTransport(event.transport, "http");
        const cursor = state.cursor ?? null;
        return {
          state: Object.freeze({ kind: "Connecting", transport, attempt: 1, cursor }),
          effects: [{ type: "OpenTransport", transport, cursor }],
        };
      }
      return { state, effects: [{ type: "Ignored", reason: `cannot_${event.type}_while_disconnected` }] };
    }

    case "Connecting": {
      if (event.type === "CONNECTED") {
        const transport = validTransport(event.transport, state.transport);
        const cursor = nextCursor(state.cursor, event.cursor);
        return {
          state: Object.freeze({ kind: "Live", transport, cursor }),
          effects: [],
        };
      }
      if (event.type === "ERROR") {
        const now = typeof event.now === "number" ? event.now : 0;
        const attempt = Math.max(1, state.attempt);
        const delay = computeBackoffDelay(attempt, backoffCfg);
        const nextRetryAt = now + delay;
        const lastError = String(event.error ?? "connection error");
        return {
          state: Object.freeze({
            kind: "Backoff",
            transport: state.transport,
            attempt,
            nextRetryAt,
            lastError,
            cursor: state.cursor,
          }),
          effects: [{ type: "ScheduleRetry", at: nextRetryAt, attempt }],
        };
      }
      return { state, effects: [{ type: "Ignored", reason: `cannot_${event.type}_while_connecting` }] };
    }

    case "Live": {
      if (event.type === "EVENT_RECEIVED") {
        const cursor = nextCursor(state.cursor, event.eventId);
        const nextState =
          cursor === state.cursor
            ? state
            : Object.freeze({ kind: "Live", transport: state.transport, cursor });
        const verdict = filterWakeEvent(event.event, selfPrincipal);
        if (verdict.deliver) {
          return {
            state: nextState,
            effects: [{ type: "DeliverWake", event: event.event, cursor }],
          };
        }
        if (verdict.reason === "self_actor") {
          return {
            state: nextState,
            effects: [{ type: "SuppressSelfWake", reason: verdict.reason }],
          };
        }
        return { state: nextState, effects: [] };
      }
      if (event.type === "ERROR") {
        const now = typeof event.now === "number" ? event.now : 0;
        const attempt = 1;
        const delay = computeBackoffDelay(attempt, backoffCfg);
        const nextRetryAt = now + delay;
        const lastError = String(event.error ?? "stream error");
        return {
          state: Object.freeze({
            kind: "Backoff",
            transport: state.transport,
            attempt,
            nextRetryAt,
            lastError,
            cursor: state.cursor,
          }),
          effects: [{ type: "ScheduleRetry", at: nextRetryAt, attempt }],
        };
      }
      return { state, effects: [{ type: "Ignored", reason: `cannot_${event.type}_while_live` }] };
    }

    case "Backoff": {
      if (event.type === "RETRY_TIMER") {
        const now = typeof event.now === "number" ? event.now : 0;
        if (now < state.nextRetryAt) {
          return { state, effects: [{ type: "Ignored", reason: "retry_timer_too_early" }] };
        }
        const transport = validTransport(event.transport, state.transport);
        const nextAttempt = state.attempt + 1;
        return {
          state: Object.freeze({
            kind: "Connecting",
            transport,
            attempt: nextAttempt,
            cursor: state.cursor,
          }),
          effects: [{ type: "OpenTransport", transport, cursor: state.cursor }],
        };
      }
      if (event.type === "CONNECT") {
        const transport = validTransport(event.transport, state.transport);
        return {
          state: Object.freeze({
            kind: "Connecting",
            transport,
            attempt: 1,
            cursor: state.cursor,
          }),
          effects: [{ type: "OpenTransport", transport, cursor: state.cursor }],
        };
      }
      return { state, effects: [{ type: "Ignored", reason: `cannot_${event.type}_while_backoff` }] };
    }

    default:
      return { state, effects: [{ type: "Ignored", reason: "unknown_state" }] };
  }
}
