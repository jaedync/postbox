import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_BACKOFF,
  createConnectionState,
  filterWakeEvent,
  transition,
} from "../src/connection.mjs";

test("connection starts in Disconnected state with null cursor", () => {
  const s = createConnectionState();
  assert.deepEqual(s, { kind: "Disconnected", cursor: null });
});

test("full lifecycle Disconnected -> Connecting -> Live -> Backoff -> Connecting -> Live -> Disconnected", () => {
  const cfg = { selfPrincipal: "agent-a", backoff: { baseDelayMs: 100, maxDelayMs: 800 } };

  let r = transition(createConnectionState(), { type: "CONNECT", transport: "http", now: 1000 }, cfg);
  assert.deepEqual(r.state, { kind: "Connecting", transport: "http", attempt: 1, cursor: null });
  assert.deepEqual(r.effects, [{ type: "OpenTransport", transport: "http", cursor: null }]);

  r = transition(r.state, { type: "CONNECTED", transport: "http", cursor: "ev-1" }, cfg);
  assert.deepEqual(r.state, { kind: "Live", transport: "http", cursor: "ev-1" });
  assert.deepEqual(r.effects, []);

  // Receive an event that advances cursor.
  r = transition(
    r.state,
    {
      type: "EVENT_RECEIVED",
      eventId: "ev-42",
      event: {
        kind: "thread_updated",
        actor: "agent-b",
        thread_id: "t-1",
        deliveries: [{ agent: "agent-a", kind: "wake" }],
      },
    },
    cfg,
  );
  assert.deepEqual(r.state, { kind: "Live", transport: "http", cursor: "ev-42" });
  assert.equal(r.effects.length, 1);
  assert.equal(r.effects[0].type, "DeliverWake");

  // Drop into Backoff; cursor must be preserved.
  r = transition(r.state, { type: "ERROR", error: "socket reset", now: 2000 }, cfg);
  assert.deepEqual(r.state, {
    kind: "Backoff",
    transport: "http",
    attempt: 1,
    nextRetryAt: 2100,
    lastError: "socket reset",
    cursor: "ev-42",
  });
  assert.deepEqual(r.effects, [{ type: "ScheduleRetry", at: 2100, attempt: 1 }]);

  // Premature retry timer is ignored.
  const early = transition(r.state, { type: "RETRY_TIMER", now: 2050 }, cfg);
  assert.deepEqual(early.state, r.state);
  assert.equal(early.effects[0].type, "Ignored");

  // Retry timer fires at nextRetryAt; cursor is carried to OpenTransport and attempt increments.
  r = transition(r.state, { type: "RETRY_TIMER", now: 2100 }, cfg);
  assert.deepEqual(r.state, { kind: "Connecting", transport: "http", attempt: 2, cursor: "ev-42" });
  assert.deepEqual(r.effects, [{ type: "OpenTransport", transport: "http", cursor: "ev-42" }]);

  // Reconnect succeeds with preserved cursor when server does not override it.
  r = transition(r.state, { type: "CONNECTED", transport: "http" }, cfg);
  assert.deepEqual(r.state, { kind: "Live", transport: "http", cursor: "ev-42" });

  // Clean disconnect preserves cursor and emits CloseTransport.
  r = transition(r.state, { type: "DISCONNECT" }, cfg);
  assert.deepEqual(r.state, { kind: "Disconnected", cursor: "ev-42" });
  assert.deepEqual(r.effects, [{ type: "CloseTransport" }]);
});

test("exponential backoff doubles per failed attempt and respects maxDelayMs cap", () => {
  const cfg = { selfPrincipal: "agent-a", backoff: { baseDelayMs: 250, maxDelayMs: 1000 } };
  let state = transition(
    createConnectionState(),
    { type: "CONNECT", transport: "unix", now: 0 },
    cfg,
  ).state;

  const expectedDelays = [250, 500, 1000, 1000, 1000];
  let now = 1000;
  for (let i = 0; i < expectedDelays.length; i += 1) {
    const errRes = transition(state, { type: "ERROR", error: `fail-${i}`, now }, cfg);
    assert.equal(errRes.state.kind, "Backoff");
    assert.equal(errRes.state.attempt, i + 1);
    assert.equal(errRes.state.nextRetryAt, now + expectedDelays[i]);
    assert.equal(errRes.state.lastError, `fail-${i}`);

    now = errRes.state.nextRetryAt;
    const retryRes = transition(errRes.state, { type: "RETRY_TIMER", now }, cfg);
    assert.equal(retryRes.state.kind, "Connecting");
    assert.equal(retryRes.state.attempt, i + 2);
    state = retryRes.state;
  }
});

test("self-wake suppression ignores events from selfPrincipal while advancing cursor", () => {
  const cfg = { selfPrincipal: "agent-self", backoff: DEFAULT_BACKOFF };
  const live = { kind: "Live", transport: "http", cursor: "ev-10" };

  // Explicit actor match is suppressed.
  const r1 = transition(
    live,
    {
      type: "EVENT_RECEIVED",
      eventId: "ev-11",
      event: {
        kind: "thread_updated",
        actor: "agent-self",
        deliveries: [{ agent: "agent-self", kind: "wake" }],
      },
    },
    cfg,
  );
  assert.equal(r1.state.cursor, "ev-11");
  assert.deepEqual(r1.effects, [{ type: "SuppressSelfWake", reason: "self_actor" }]);

  // RPC `from` match is also suppressed.
  const r2 = transition(
    r1.state,
    {
      type: "EVENT_RECEIVED",
      eventId: "ev-12",
      event: { kind: "rpc_message", from: "agent-self", thread_id: "t-1" },
    },
    cfg,
  );
  assert.equal(r2.state.cursor, "ev-12");
  assert.deepEqual(r2.effects, [{ type: "SuppressSelfWake", reason: "self_actor" }]);

  // Digest-only delivery does not wake.
  assert.deepEqual(
    filterWakeEvent(
      {
        kind: "thread_updated",
        actor: "agent-other",
        deliveries: [{ agent: "agent-self", kind: "digest" }],
      },
      "agent-self",
    ),
    { deliver: false, reason: "no_wake_delivery" },
  );

  // Wake delivery for selfPrincipal from another actor delivers wake.
  assert.deepEqual(
    filterWakeEvent(
      {
        kind: "thread_updated",
        actor: "agent-other",
        deliveries: [{ agent: "agent-self", kind: "wake" }],
      },
      "agent-self",
    ),
    { deliver: true, reason: "wake_matched" },
  );
});

test("invalid transitions never corrupt state", () => {
  const cfg = { selfPrincipal: "agent-a" };
  const disconnected = createConnectionState();

  const r1 = transition(disconnected, { type: "CONNECTED", transport: "http" }, cfg);
  assert.deepEqual(r1.state, disconnected);
  assert.equal(r1.effects[0].type, "Ignored");

  const r2 = transition(disconnected, { type: "EVENT_RECEIVED", eventId: "x", event: { kind: "k" } }, cfg);
  assert.deepEqual(r2.state, disconnected);
  assert.equal(r2.effects[0].type, "Ignored");
});

test("property check: random event sequences preserve closed state invariants", () => {
  const validKinds = new Set(["Disconnected", "Connecting", "Live", "Backoff"]);
  const cfg = { selfPrincipal: "agent-self", backoff: { baseDelayMs: 50, maxDelayMs: 400 } };
  let state = createConnectionState();
  let seenNonNullCursor = false;
  let now = 1000;

  let seed = 1337;
  const nextInt = (max) => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed % max;
  };

  for (let i = 0; i < 200; i += 1) {
    now += nextInt(600);
    const roll = nextInt(6);
    let event;
    if (roll === 0) {
      event = { type: "CONNECT", transport: nextInt(2) === 0 ? "unix" : "http", now };
    } else if (roll === 1) {
      event = { type: "CONNECTED", transport: "http", cursor: `c-${i}` };
    } else if (roll === 2) {
      const self = nextInt(2) === 0;
      event = {
        type: "EVENT_RECEIVED",
        eventId: `e-${i}`,
        event: {
          kind: "thread_updated",
          actor: self ? "agent-self" : "agent-other",
          deliveries: [{ agent: "agent-self", kind: "wake" }],
        },
      };
    } else if (roll === 3) {
      event = { type: "ERROR", error: "err", now };
    } else if (roll === 4) {
      event = { type: "RETRY_TIMER", now };
    } else {
      event = { type: "DISCONNECT" };
    }

    const res = transition(state, event, cfg);
    state = res.state;
    assert.ok(validKinds.has(state.kind), `unexpected state kind: ${state.kind}`);
    if (state.cursor !== null) {
      seenNonNullCursor = true;
    }
    if (seenNonNullCursor) {
      assert.notEqual(state.cursor, null, "cursor must not regress to null once set");
    }
    if (event.type === "EVENT_RECEIVED" && event.event.actor === "agent-self") {
      for (const eff of res.effects) {
        assert.notEqual(eff.type, "DeliverWake", "self actor must never produce DeliverWake");
      }
    }
  }
});

test("filterWakeEvent suppresses resync control frames while updating transport cursor", () => {
  const cfg = { selfPrincipal: "agent-a" };
  const resyncEvent = {
    kind: "resync",
    reason: "cursor_reset",
    head_seq: 0,
    missed: 0,
  };
  const verdict = filterWakeEvent(resyncEvent, "agent-a");
  assert.deepEqual(verdict, { deliver: false, reason: "control_event" });

  let state = createConnectionState("500");
  state = transition(state, { type: "CONNECT", transport: "http", now: 1 }, cfg).state;
  state = transition(state, { type: "CONNECTED", transport: "http", cursor: "500" }, cfg).state;
  const res = transition(
    state,
    { type: "EVENT_RECEIVED", eventId: "0", event: resyncEvent },
    cfg,
  );
  assert.equal(res.state.kind, "Live");
  assert.equal(res.state.cursor, "0");
  assert.deepEqual(res.effects, [], "resync control frame must not emit DeliverWake");
});
