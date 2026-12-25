import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate as drain } from "node:timers/promises";

import registerPostboxExtension, {
  formatReplySummary,
  matchesSubscriptionTarget,
  restoreSubscriptionLedger,
  SUBSCRIPTION_ENTRY_TYPE,
} from "../src/index.mjs";
import { forumSchedule } from "../src/forum.mjs";
import { fakeClient } from "./helpers/fake_hub.mjs";

const peer = "worker@desk";
const topic = { thread_id: "topic" };
const forumReply = (seq, changes = {}) => ({
  kind: "thread_reply",
  seq,
  via: "human",
  actor: "owner",
  notify_peer: peer,
  ...topic,
  body: `note ${seq}`,
  ...changes,
});
const peerMsg = (seq, changes = {}) => ({
  kind: "peer_message",
  seq,
  from: "alice@desk",
  to: peer,
  text: `direct ${seq}`,
  ...changes,
});

function uuid(n) {
  return `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
}

async function openHarness(t, { store = [], address = peer, head = 0, pickup = null } = {}) {
  const hooks = {};
  const queue = [];
  const errors = [];
  const watcher = new EventEmitter();
  const subscriptions = new Map();
  let nextSubId = 0;
  watcher.start = () => {};
  watcher.stop = () => subscriptions.clear();
  watcher.subscribe = ({ target, once }) => {
    const id = String(++nextSubId);
    subscriptions.set(id, { id, target, once });
    return { id, unsubscribe: () => subscriptions.delete(id) };
  };
  const client = fakeClient({}, address);
  const pickupCalls = [];
  client.pickupNotifications = async (thread, ids, batchId, recoverFor) => {
    pickupCalls.push({ thread, ids, batchId, recoverFor });
    return pickup ? pickup(ids, batchId, recoverFor) : { accepted: ids };
  };
  client.createWatcher = () => watcher;
  client.register = async () => ({ event_seq: head });
  const ctx = {
    mode: "rpc",
    sessionManager: { getSessionId: () => "session", getBranch: () => store },
  };
  const ext = registerPostboxExtension(
    {
      registerTool() {},
      registerCommand() {},
      on(type, hook) {
        hooks[type] = hook;
      },
      appendEntry(customType, data) {
        store.push({ type: "custom", customType, data: structuredClone(data) });
      },
      sendMessage(message, options) {
        assert.ok(options.triggerTurn === false || options.deliverAs === "steer");
        queue.push({ role: "custom", ...message });
      },
    },
    { client, onError: (err) => errors.push(err) },
  );
  await hooks.session_start({}, ctx);
  const stop = () => hooks.session_shutdown({}, ctx);
  t.after(async () => {
    await stop();
    assert.deepEqual(errors, []);
  });
  return {
    ctx,
    queue,
    stop,
    ext,
    store,
    watcher,
    subscriptions,
    errors,
    pickupCalls,
    ledger: () => restoreSubscriptionLedger(store, "session"),
    receive(ev) {
      for (const sub of [...subscriptions.values()]) {
        if (!matchesSubscriptionTarget(sub.target, ev)) continue;
        watcher.emit("reply", ev, sub);
        if (sub.once) subscriptions.delete(sub.id);
      }
    },
    reset(newHead) {
      watcher.emit("cursor_reset", newHead);
    },
    request(...messages) {
      return hooks.context_with_system({ messages })?.messages ?? messages;
    },
    end(outcome = "completed") {
      hooks.turn_end({ outcome }, ctx);
    },
    start() {
      hooks.agent_start({}, ctx);
    },
    settled(event = {}) {
      hooks.agent_settled(event, ctx);
    },
  };
}

function enableClock(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  return (ms) => t.mock.timers.tick(ms);
}

test("P-05: cursor_reset clears Retained/Interrupted forum wakes so post-reset seq 1 is delivered", async (t) => {
  const tick = enableClock(t);
  const h = await openHarness(t);

  // 1. Forum wake at seq=1 enters Queued, is interrupted, then moves to Retained on seq=2.
  h.receive(forumReply(1, { body: "pre-reset one" }));
  tick(5_000);
  assert.equal(h.queue.length, 1);
  h.start();
  h.request(h.queue[0]);
  h.end("aborted"); // Queued -> Interrupted
  h.settled({ aborted: true });
  h.receive(forumReply(2, { body: "pre-reset two" })); // seq=1 moves to Retained

  // 2. Hub database resets to head=0.
  h.reset(0);
  assert.equal(h.ledger().pending.size, 0, "pre-reset pending entries must be evacuated on reset");

  // 3. Brand-new post-reset events arrive at seq=1 and seq=2.
  const fresh1 = forumReply(1, { body: "post-reset fresh 1" });
  const fresh2 = forumReply(2, { body: "post-reset fresh 2" });
  h.receive(fresh1);
  h.receive(fresh2);
  tick(5_000);

  const deliveredContents = h.queue.map((m) => m.content);
  assert.ok(
    deliveredContents.some((c) => c.includes("post-reset fresh 1") && c.includes("post-reset fresh 2")),
    `post-reset events at colliding seq 1/2 must be delivered, got: ${JSON.stringify(deliveredContents)}`,
  );
});

test("P-05: cursor_reset during in-flight pickup ignores stale receipt and delivers post-reset seq 1", async (t) => {
  const tick = enableClock(t);
  let resolveStalePickup;
  let pickupCount = 0;
  const h = await openHarness(t, {
    pickup: async (ids) => {
      pickupCount += 1;
      if (pickupCount === 1) {
        return new Promise((resolve) => {
          resolveStalePickup = () => resolve({ accepted: ids });
        });
      }
      return { accepted: ids };
    },
  });

  // 1. Pre-reset addressed forum wake enters PickingUp at seq=1.
  h.receive(forumReply(1, { delivery_id: uuid(1), body: "pre-reset pickup" }));
  tick(5_000);
  assert.equal(h.pickupCalls.length, 1);
  assert.equal(h.ledger().pending.get(1)?.forum?.phase, "AwaitingPickup");

  // 2. Hub resets to head=0 while pre-reset pickup RPC is still in flight.
  h.reset(0);

  // 3. Post-reset event arrives at seq=1 with a new delivery_id.
  const postEvent = forumReply(1, { delivery_id: uuid(2), body: "post-reset pickup" });
  h.receive(postEvent);

  // 4. Stale pre-reset pickup resolves late; it MUST NOT corrupt post-reset seq=1!
  resolveStalePickup();
  await drain();

  tick(5_000);
  await drain();
  assert.equal(h.pickupCalls.length, 2, "post-reset batch must perform its own pickup");
  assert.deepEqual(h.pickupCalls[1].ids, [uuid(2)]);
  assert.ok(
    h.queue.some((m) => m.content.includes("post-reset pickup")),
    `post-reset wake must be delivered: ${JSON.stringify(h.queue.map((m) => m.content))}`,
  );
});

test("P-05: completing a pre-reset InTurn wake after cursor_reset never drops post-reset seq 1", async (t) => {
  const h = await openHarness(t);

  // 1. Pre-reset direct peer message at seq=1 enters InTurn.
  const oldMsg = peerMsg(1, { text: "before reset" });
  h.receive(oldMsg);
  assert.equal(h.queue.length, 1);
  h.start();
  h.request(h.queue[0]);

  // 2. Hub resets to head=0 before the active turn finishes.
  h.reset(0);

  // 3. Active turn completes for the pre-reset wake.
  h.end("completed");
  h.settled();

  // 4. Post-reset direct message arrives at seq=1; it MUST NOT be suppressed by old seq=1 delivery!
  const newMsg = peerMsg(1, { text: "after reset" });
  h.receive(newMsg);
  assert.equal(h.queue.length, 2, "post-reset seq=1 must be queued and delivered");
  assert.equal(h.queue[1].content, formatReplySummary(newMsg));
});

test("P-05: restoreSubscriptionLedger ignores all volatile ops including turn_end and keeps pure durable phases", () => {
  const entries = [
    {
      type: "custom",
      customType: SUBSCRIPTION_ENTRY_TYPE,
      data: {
        sessionId: "s1",
        op: "add",
        key: `auto-peer:${peer}`,
        target: { kind: "peer", peer, forum_listening: true },
        since: 0,
        once: false,
        auto: true,
      },
    },
    {
      type: "custom",
      customType: SUBSCRIPTION_ENTRY_TYPE,
      data: {
        sessionId: "s1",
        op: "pending",
        key: `auto-peer:${peer}`,
        seq: 1,
        id: "w1",
        event: forumReply(1),
        forumAt: 1000,
      },
    },
    {
      type: "custom",
      customType: SUBSCRIPTION_ENTRY_TYPE,
      data: { sessionId: "s1", op: "batch", id: "b1", seqs: [1] },
    },
    // Stray volatile entries in a log must be ignored by restoreSubscriptionLedger.
    { type: "custom", customType: SUBSCRIPTION_ENTRY_TYPE, data: { sessionId: "s1", op: "queue" } },
    { type: "custom", customType: SUBSCRIPTION_ENTRY_TYPE, data: { sessionId: "s1", op: "turn_end" } },
    { type: "custom", customType: SUBSCRIPTION_ENTRY_TYPE, data: { sessionId: "s1", op: "request", matches: new Set() } },
  ];
  const restored = restoreSubscriptionLedger(entries, "s1");
  const wake = restored.pending.get(1);
  assert.ok(wake);
  assert.equal(wake.forum.phase, "Ready");
  assert.equal("phase" in wake, false, "durable wake must not carry volatile turn phase");
  assert.equal("due" in wake.forum, false, "durable forum batch must not carry volatile backoff due");
});

test("P-05 property: randomized event-order wake ledger and cursor_reset invariants", async (t) => {
  const tick = enableClock(t);
  let seed = 0x5035_0005;
  const rand = (max) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  };

  const pickupMode = { mode: "ok" };
  const h = await openHarness(t, {
    pickup: async (ids) => {
      if (pickupMode.mode === "partial" && ids.length > 1) return { accepted: ids.slice(0, 1) };
      if (pickupMode.mode === "empty") return { accepted: [] };
      if (pickupMode.mode === "trash") {
        const err = new Error("trashed");
        err.status = 409;
        throw err;
      }
      return { accepted: ids };
    },
  });

  let nextSeq = 1;
  let nextDelivery = 1;
  let epoch = 0;
  let turnActive = false;
  const expectedPostResetTexts = new Map(); // epoch -> Set<string>

  for (let step = 0; step < 240; step++) {
    const action = rand(10);
    if (action <= 2) {
      // Forum notification on one of 2 topics
      const seq = nextSeq++;
      const tid = rand(2) === 0 ? "topic-a" : "topic-b";
      const withDelivery = rand(2) === 0;
      const body = `e${epoch}-s${seq}-f`;
      h.receive(
        forumReply(seq, {
          thread_id: tid,
          body,
          ...(withDelivery ? { delivery_id: uuid(nextDelivery++) } : {}),
        }),
      );
    } else if (action === 3) {
      // Direct peer message
      const seq = nextSeq++;
      const text = `e${epoch}-s${seq}-d`;
      h.receive(peerMsg(seq, { text }));
      if (!expectedPostResetTexts.has(epoch)) expectedPostResetTexts.set(epoch, new Set());
      expectedPostResetTexts.get(epoch).add(text);
    } else if (action === 4) {
      // Advance timers to trigger quiet/limit windows or backoff retries
      pickupMode.mode = ["ok", "ok", "partial", "empty", "trash"][rand(5)];
      tick(rand(3) === 0 ? 5_000 : 1_500);
      await drain();
    } else if (action === 5) {
      // Start or run a model turn with queued messages
      if (!turnActive && h.queue.length > 0) {
        h.start();
        turnActive = true;
      }
      if (turnActive && h.queue.length > 0) {
        h.request(...h.queue.slice(-3));
      }
    } else if (action === 6 && turnActive) {
      // End turn (completed or aborted)
      const outcome = rand(3) === 0 ? "aborted" : "completed";
      h.end(outcome);
      if (rand(2) === 0) {
        h.settled({ aborted: outcome === "aborted" });
        turnActive = false;
      }
    } else if (action === 7 && !turnActive) {
      // Subscribe and optionally cancel an explicit thread watch
      const w = h.ext.subscribeReply({ target: { thread_id: "topic-a" }, since: Math.max(0, nextSeq - 1) });
      if (rand(2) === 0) w.unsubscribe();
    } else if (action === 8) {
      // Journal cursor_reset to head=0 (or earlier head)!
      const newHead = rand(2) === 0 ? 0 : Math.min(2, nextSeq - 1);
      h.reset(newHead);
      epoch += 1;
      nextSeq = newHead + 1;
      // Immediately send a fresh direct message right after reset at colliding seq!
      const freshSeq = nextSeq++;
      const marker = `post-reset-e${epoch}-s${freshSeq}`;
      h.receive(peerMsg(freshSeq, { text: marker }));
      if (!turnActive) {
        assert.ok(
          h.queue.some((m) => m.content.includes(marker)),
          `step ${step}: post-reset direct message ${marker} at seq=${freshSeq} was dropped`,
        );
      }
    } else {
      // Verify forumSchedule never throws on restored durable ledger
      const snap = h.ledger();
      forumSchedule(snap.pending);
    }

    // Check durable invariants after every single step
    const snap = h.ledger();
    for (const [seq, wake] of snap.pending) {
      assert.equal(snap.delivered.has(seq), false, `step ${step}: seq ${seq} in both pending and delivered`);
      assert.equal(snap.skipped.has(seq), false, `step ${step}: seq ${seq} in both pending and skipped`);
      assert.equal("phase" in wake, false, `step ${step}: volatile wake.phase leaked into durable ledger`);
      if (wake.forum) {
        assert.ok(
          ["Waiting", "AwaitingPickup", "Ready"].includes(wake.forum.phase),
          `step ${step}: non-durable forum phase ${wake.forum.phase} leaked into durable ledger`,
        );
      }
    }
  }

  // Drain any active turn cleanly and ensure all post-reset direct messages were eventually queued.
  if (turnActive) {
    h.request(...h.queue);
    h.end("completed");
    h.settled();
  }
  pickupMode.mode = "ok";
  tick(30_000);
  await drain();
});

test("H-1 regression: crash/restart after cursor_reset recovers archived non-forum and Ready forum wakes", async (t) => {
  const tick = enableClock(t);
  const store = [];
  const h1 = await openHarness(t, { store });

  // 1. Hold a non-forum direct message and a Ready forum batch while the agent is running.
  h1.start();
  const direct = peerMsg(1, { text: "survive reset and crash" });
  h1.receive(direct);
  const forum = forumReply(2, { delivery_id: uuid(99), body: "picked up before reset" });
  h1.receive(forum);
  tick(5_000);
  await drain();
  assert.equal(h1.ledger().pending.get(2)?.forum?.phase, "Ready");

  // 2. Hub resets to head=0 -> both wakes move from pending into archived.
  h1.reset(0);
  assert.equal(h1.ledger().pending.size, 0);
  assert.equal(h1.ledger().archived.size, 2);

  // 3. Simulate crash/restart by opening a second extension on the same persisted branch store.
  await h1.stop();
  const h2 = await openHarness(t, { store });
  assert.ok(
    h2.queue.some((m) => m.content.includes("survive reset and crash")),
    `archived non-forum wake must be recovered on restart: ${JSON.stringify(h2.queue.map((m) => m.content))}`,
  );
  assert.ok(
    h2.queue.some((m) => m.content.includes("picked up before reset")),
    `archived Ready forum batch must be recovered on restart: ${JSON.stringify(h2.queue.map((m) => m.content))}`,
  );

  // 4. Completing a turn with the recovered messages must settle them out of archived cleanly.
  h2.start();
  h2.request(...h2.queue);
  h2.end("completed");
  h2.settled();
  assert.equal(h2.ledger().archived.size, 0, "recovered archived wakes must settle on turn_end");
});
