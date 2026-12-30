import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { createConnectionState, transition } from "../src/connection.mjs";
import { effectiveForumPhase, forumSchedule } from "../src/forum.mjs";
import { initialReplay, transitionReplay } from "../src/replay.mjs";
import { transitionReplySubscription } from "../src/client.mjs";
import {
  address, delivery, direct, flush, peer, post, session, topic, transport,
} from "../../formal/pi-wake-ledger/session.mjs";

const suite = new URL("../../formal/pi-wake-ledger/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("fv.json", suite)));
const corpus = gunzipSync(readFileSync(new URL(manifest.traces.out, suite))).toString().trim().split("\n");

// Add a read-only observation point to the module instance in this test process.
// The runtime, timers, RPC continuations and all reducers remain the product code.
async function observeExtension() {
  const entry = new URL("../src/index.mjs?observe", import.meta.url);
  const hook = registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (url !== entry.href) return result;
      const anchor = "getWatcher: () => watcher,";
      const source = Buffer.from(result.source).toString();
      assert.equal(source.split(anchor).length, 2, "Review the extension observation point");
      return { ...result, source: source.replace(anchor,
        anchor + " inspect: () => ({ledger, volatile, held, run, unread, heldTimer, preparing, sendFailures}),") };
    },
  });
  try { return await import(entry.href); } finally { hook.deregister(); }
}
const { default: register, restoreSubscriptionLedger, decidePeerReplay } = await observeExtension();

function decode(_key, value) {
  if (!value || typeof value !== "object") return value;
  if ("#bigint" in value) return Number(value["#bigint"]);
  if ("#set" in value) return new Set(value["#set"]);
  if (value.tag === "Some") return value.value;
  if (value.tag) return value.tag;
  return value;
}

const label = i => "wake-" + i;
const number = wake => Number((wake.event.body ?? wake.event.text).slice(5));
const ids = wakes => new Set([...wakes].map(number));
function observe(h) {
  const data = h.extension.inspect();
  assert.deepEqual(data.ledger, restoreSubscriptionLedger(h.store, "branch"), "live ledger differs from branch fold");
  return data;
}

// pi/src/index.mjs:1491-1514,1701-1703. A restart uses new runtime objects and the same branch.
async function wakeFixture(fixture, tick) {
  let h = await session(register);
  const isForum = fixture === "Topic" || fixture === "Busy";
  let prior = [], offered = [], more = false, rescued = false, visible = 0;
  const first = (isForum ? post : direct)(1, label(1));
  if (fixture === "Busy" || fixture === "Collision") { h.start(); h.request(); }
  if (fixture === "Compact") h.state.compact = true;

  async function drive(op, prev) {
    const seq = prev?.epoch ? 1 : 2;
    switch (op) {
      case "Receive": case "Reoffer": return h.client.receive(first);
      case "Other": case "Same": return h.client.receive(post(seq, label(2), op === "Same" ? topic : "other"));
      case "Second": return h.client.receive(direct(seq, label(2)));
      case "Reset": return h.reset();
      case "AsyncRefused": h.state.fault = "Reject"; return tick(5000);
      case "Refused": case "Quiet":
        if (op === "Refused") h.state.fault = "Throw";
        return tick(5000);
      case "Rejected":
        // AS:1564-1577,2955-2964. Pi rejects preparation after accepting a void call.
        h.state.active = false;
        h.history.pop();
        return tick(prev.stage === "Deferred" ? 30_000 : 250);
      case "Preempt":
        // A deferred callback reached its own preparation before that failed.
        if (prev.stage === "Deferred") {
          h.hooks.before_agent_start({ messageType: "custom", message: h.history.at(-1) }, h.ctx);
        }
        h.history.pop();
        h.state.active = true;
        h.hooks.before_agent_start(isForum ? { messageType: "custom", message: { customType: "other" } }
          : { messageType: "user" }, h.ctx);
        return h.start();
      case "CheckIdle": h.state.compact = false; return tick(250);
      case "Start":
        if (prev.stage === "Deferred") {
          h.hooks.before_agent_start({ messageType: "custom", message: h.history.at(-1) }, h.ctx);
        }
        return h.start();
      case "BeforeSettle":
        rescued = h.hooks.agent_before_settle({ outcome: "completed" })?.continue ?? false;
        return;
      case "Request": {
        const messages = [...prior, ...h.history];
        visible = (h.hooks.context_with_system({ messages })?.messages ?? messages).length;
        more = rescued = false;
        return;
      }
      case "Abort": case "Complete": case "FailedSend":
        if (op === "FailedSend") h.state.fault = "Throw";
        more = h.turn(op === "Abort" ? "aborted" : "completed");
        return;
      case "Settle": more = false; return h.settle(prev.stage === "Stopped");
      case "Reload": {
        prior = h.history;
        offered = h.offers;
        await h.stop();
        const client = transport();
        client.register = async () => ({ event_seq: seq });
        h = await session(register, { store: h.store, client });
        return;
      }
      default: assert.fail("Unknown wake action " + op);
    }
  }

  function check({ w }) {
    const { ledger, volatile, held, run, unread, heldTimer } = observe(h);
    const byId = new Map(h.store.filter(e => e.data.op === "pending" && e.data.event)
      .map(({ data }) => [data.id, number(data)]));
    const delivered = h.store.filter(e => e.data.op === "delivered").map(e => byId.get(e.data.id));
    const batch = [...ledger.pending.values(), ...ledger.archived.values()].find(x => number(x) === 1)?.forum;
    const entry = ledger.active.get("auto-peer:" + peer);
    assert.equal(ledger.epoch, w.epoch);
    assert.equal(entry.lastSeq, w.last);
    assert.equal(byId.size, w.n);
    assert.deepEqual(ids(ledger.pending.values()), w.pending);
    assert.deepEqual(ids(ledger.archived.values()), w.archive);
    assert.deepEqual(ledger.delivered, w.marked);
    assert.deepEqual(delivered, w.completed);
    assert.equal(batch?.phase === "Ready", w.ready);
    // Retention survives a reload through the branch record, not a stale overlay.
    const overlay = w.reboot && w.resumed ? "Absent" : w.overlay;
    assert.equal(volatile.batchPhase.get(batch?.id) ?? "Absent", overlay);
    assert.equal(volatile.batchPhase.size, overlay === "Absent" ? 0 : 1);
    assert.equal(batch?.supersededBy, w.resumed ? ledger.pending.get(w.last).id : undefined);
    if (w.resumed) assert.equal(effectiveForumPhase(batch, volatile), "Retained");
    assert.deepEqual([...held.keys()].map(number), w.held);
    assert.ok([...held.values()].every(mode => mode === "Wake"));
    assert.deepEqual(new Set([...volatile.inTurn].map(id => byId.get(id))), w.turn);
    assert.equal(run, w.runState);
    assert.equal(unread, w.unread);
    assert.equal(heldTimer !== null, w.timer);
    assert.equal(more, w.more);
    assert.equal(rescued, w.rescued);
    assert.equal(visible, w.visible);
    const errors = { Clean: [], Throw: ["send refused"], PromiseFault: ["send rejected"],
      Reject: ["Pi returned to idle before the Postbox turn started."],
      OtherTrigger: ["Pi started another turn before the Postbox turn."] };
    assert.deepEqual(h.errors.map(e => e.message), errors[w.fault]);
    const index = m => Number(/wake-(\d+)/.exec(m.content)?.[1]);
    assert.deepEqual([...prior, ...h.history].map(index), w.history);
    const starts = [...offered, ...h.offers].filter(o => o.options.triggerTurn && o.fault !== "Throw");
    assert.ok(starts.every(o => o.options.deliverAs === "steer"));
    assert.deepEqual(starts.map(o => index(o.message)), w.triggers);
    if (fixture === "Topic" && w.n === 2) {
      const windows = [...forumSchedule(ledger.pending, volatile).windows];
      const blocked = w.pending.has(1) && w.same && w.overlay !== "Retained";
      assert.equal(windows.length, blocked ? 0 : 1, "fresh topic visibility");
    }
  }
  return { drive: (op, prev) => drive(op, prev.w), check, stop: () => h.stop() };
}

// pi/src/index.mjs:553-568,1213-1271,1286-1306. Both orders start with a
// frozen addressed batch and an empty request. Only the second post moves.
async function gapFixture(tick) {
  const h = await session(register);
  h.start();
  h.request();
  const send = seq => h.client.receive({ ...post(seq, label(seq)), delivery_id: delivery.slice(0, -1) + seq });
  send(1);
  tick(5000);
  return {
    drive(op) {
      switch (op) {
        case "FirstReceipt": case "SecondReceipt": {
          const rpc = h.client.calls.at(-1);
          return rpc.resolve({ accepted: rpc.ids });
        }
        case "Escape": return h.turn("aborted");
        case "Followup": return send(2);
        case "FinishEsc": return h.settle(true);
        case "Deadline": return tick(60000);
        default: assert.fail("Unknown settlement action " + op);
      }
    },
    check({ g }) {
      const { ledger, volatile, held, run } = observe(h);
      const windows = [...forumSchedule(ledger.pending, volatile).windows];
      const first = ledger.pending.get(1).forum;
      const second = ledger.pending.get(2)?.forum;
      const waiting = ["Arrived", "Scheduled", "Blocked"].includes(g.phase);
      const queued = ["Held", "Between", "Arrived"].includes(g.phase);
      const settled = !queued && g.phase !== "FirstRPC";
      assert.equal(volatile.batchPhase.get(first.id) ?? "Absent", g.overlay);
      assert.equal(run, g.phase === "Sent" ? "Preparing" : settled ? "Idle" : "Running");
      assert.equal(first.supersededBy, g.overlay === "Retained" ? ledger.pending.get(2).id : undefined);
      assert.equal(held.size, Number(queued));
      assert.equal(windows.length, Number(g.visible));
      assert.equal(h.client.calls.length, g.calls);
      assert.equal(effectiveForumPhase(second, volatile), waiting ? "Waiting" :
        g.phase === "SecondRPC" ? "PickingUp" : g.phase === "Sent" ? "Queued" : null);
      assert.deepEqual(h.offers.map(o => o.options.triggerTurn),
        g.phase === "Sent" ? [false, true] : settled ? [false] : []);
      assert.deepEqual(h.errors, []);
    },
    stop: h.stop,
  };
}

// notifications.rs:173-258. A transaction records the first ordinary owner and
// replays that receipt on a retry. A recover_for call never takes fresh work.
async function pickupFixture(tick) {
  const a = await session(register);
  const b = await session(register);
  const attempts = new Map();
  const results = new Map();
  let owner = null, old, veto = false, returned = false;
  const event = { ...post(1, label(1)), delivery_id: delivery };
  a.client.receive(event);
  b.client.receive(event);
  tick(5000);
  const frozen = a.client.calls[0]?.batch;
  const call = h => h.client.calls.at(-1);
  function commit(rpc) {
    const { ids, batch, old } = rpc;
    if (!results.has(batch)) {
      const take = !old && owner === null;
      if (old && owner === null) veto = true;
      if (take) owner = batch;
      results.set(batch, take ? ids : []);
    }
    attempts.set(rpc, results.get(batch));
  }
  function reply(rpc) {
    assert.ok(attempts.has(rpc));
    rpc.resolve({ accepted: attempts.get(rpc) });
  }
  async function drive(op) {
    switch (op) {
      case "CommitA": return commit(call(a));
      case "CommitB": return commit(call(b));
      case "CommitOld": return commit(old);
      case "ReplyOld": returned = true; return reply(old);
      case "ReplyA": case "Late": return reply(call(a));
      case "ReplyB": return reply(call(b));
      case "Malformed": return call(a).resolve({ accepted: ["foreign"] });
      case "Lost": return call(a).reject(new Error("lost reply"));
      case "Retry": return tick(5000);
      case "Invalidate": return a.reset();
      case "Rename": {
        // Reuse the callback closure. Only the owner object distinguishes an old receipt at the same epoch.
        if (!a.errors.length) old = call(a);
        await a.stop();
        a.client.peer = address;
        await a.hooks.session_start({}, a.ctx);
        return;
      }
      default: assert.fail("Unknown pickup action " + op);
    }
  }
  function checkPeer(h, phase) {
    const { ledger, volatile } = observe(h);
    const rpc = call(h);
    assert.deepEqual(rpc.ids, [delivery]);
    assert.equal(rpc.thread, topic);
    const batch = ledger.pending.get(1)?.forum;
    const inflight = phase === "Calling" || phase === "Committed";
    const retired = phase === "Stale" || phase === "Retired";
    assert.equal(ledger.epoch, Number(retired));
    assert.equal(ledger.skipped.has(1), phase === "Denied");
    assert.equal(ledger.archived.size, 0);
    assert.equal(volatile.pickup.size, Number(inflight || phase === "Delay"));
    assert.equal(effectiveForumPhase(batch, volatile), inflight ? "PickingUp" :
      phase === "Delay" ? "AwaitingPickup" : phase === "Won" ? "Queued" : null);
    if (inflight) assert.equal(attempts.has(rpc), phase === "Committed");
    if (phase === "Delay") {
      const retry = volatile.pickup.get(rpc.batch);
      assert.equal(retry.phase, "Backoff");
      assert.equal(retry.due - Date.now(), 5000);
    }
    assert.deepEqual(h.history.map(m => m.details.id), phase === "Won" ? [rpc.batch] : []);
  }
  function check({ c }) {
    checkPeer(a, c.a);
    checkPeer(b, c.b);
    assert.notEqual(frozen, call(b).batch);
    assert.equal(call(a).batch, frozen, "pickup identity changed");
    assert.equal(call(a).old, c.recover ? peer : undefined);
    assert.equal(a.client.peer, c.renamed ? address : peer);
    assert.equal(a.client.calls.length, c.calls);
    assert.equal(a.errors.length, c.errors);
    assert.equal(veto, c.veto);
    assert.equal(old ? returned ? "Ignored" : attempts.has(old) ? "Answered" : "OnWire" : "NoCall", c.old);
    assert.equal(owner, c.owner === "Free" ? null : c.owner === "A" ? frozen : call(b).batch);
    const entries = a.store.filter(e => e.data.op === "pickup");
    assert.equal(entries.length, c.recorded);
    assert.deepEqual(entries.flatMap(e => e.data.accepted), c.accepted ? [delivery] : []);
    assert.deepEqual(b.errors, []);
  }
  return { drive, check, async stop() { await b.stop(); await a.stop(); } };
}

function accessFixture() {
  let decision = "deny";
  return {
    drive(op, _, picks) {
      assert.equal(op, "Decide");
      const which = picks.example;
      const release = { peer, at: 20, clock: which === "Local" ? undefined : "hub" };
      const item = {
        address: which === "ShortName" ? "reader" : peer,
        status: ["Online", "ShortName"].includes(which) ? "online" : "offline",
        last_seen_at: { Local: 22, Later: 21, NoClock: null }[which] ?? 20,
      };
      if (which === "NoClock") delete item.last_seen_at;
      decision = decidePeerReplay({
        release: which === "NoRelease" ? null : release,
        currentPeer: which === "Foreign" ? address : peer,
        peers: which === "Missing" ? null : [which === "Unknown" ? null : item],
      });
    },
    check({ p }) { assert.equal(decision, p.replay ? "replay" : "deny"); },
  };
}

async function identityFixture() {
  const client = transport();
  let finish, first = true;
  client.whoami = async () => {
    if (first) { first = false; throw new Error("offline"); }
    return new Promise(resolve => { finish = resolve; });
  };
  const h = await session(register, { client });
  h.start();
  return {
    drive(op, { p }) {
      switch (op) {
        case "Direct": return client.receive(direct(p.seen + 1, "direct"));
        case "Forum": return client.receive(post(p.seen + 1, "forum"));
        case "Wrong": return client.emit("identity", { peer: address, principal_id: "foreign" });
        case "Verified": return client.emit("identity", { peer, principal_id: "reader" });
        case "Obsolete": return finish({ peer, principal_id: "stale" });
        default: assert.fail("Unknown identity action " + op);
      }
    },
    check({ p }) {
      const { ledger, held } = observe(h);
      assert.equal(client.subscriptions.size, 1);
      const [sub] = client.subscriptions.values();
      assert.equal(sub.target.wake_agent ?? null, p.verified ? "reader" : null);
      assert.equal(sub.since, p.rewind);
      assert.equal(client.listenerCount("identity"), Number(!p.verified));
      assert.equal(h.errors.length, 1 + Number(p.wrong));
      const entry = ledger.active.get("auto-peer:" + peer);
      assert.equal(entry.since, p.since);
      assert.equal(entry.lastSeq, p.seen);
      assert.equal(ledger.pending.size, p.seen);
      assert.equal(held.size, Number(p.direct));
      assert.equal([...ledger.pending.values()].some(w => w.forum?.phase === "Waiting"), p.forum);
    },
    stop: h.stop,
  };
}

const range = (lo, hi) => lo ? Array.from({ length: hi - lo + 1 }, (_, i) => lo + i) : [];
function replayFixture(full) {
  let state = initialReplay(0), ready = [], head = 0, delivered = [];
  const staleResponses = [];
  let subscription = { phase: "Active", lastSeq: 0 };
  const frame = seq => post(seq, label(seq));
  function apply(event) {
    if (event.type === "DRAIN" || (event.type === "BATCH" && !event.events.length)) {
      staleResponses.push(event.type);
    }
    const result = transitionReplay(state, event);
    state = result.state;
    ready = result.ready.map(e => e.seq);
    for (const seq of ready) {
      const step = transitionReplySubscription(subscription, { type: "MATCH", seq }, false);
      subscription = step.state;
      if (step.emit) delivered.push(seq);
    }
  }
  if (full) {
    apply({ type: "OPEN", cursor: "0" });
    while (head < 127) apply({ type: "FRAME", payload: frame(++head) });
  }
  function drive(op) {
    switch (op) {
      case "Open": head = 5; return apply({ type: "OPEN", cursor: "5" });
      case "Frame": return apply({ type: "FRAME", payload: frame(++head) });
      case "Single": return apply({ type: "PAGE", payload: frame(state.after + 1) });
      case "Short": return apply({ type: "BATCH", events: [], hasMore: false, lastSeq: 0 });
      case "Timeout": return apply({ type: "DRAIN", lastSeq: 0 });
      case "More": case "Final": {
        const lastSeq = op === "More" ? state.after + (full ? 100 : 3) : (full ? 201 : 7);
        return apply({ type: "BATCH", hasMore: op === "More", lastSeq,
          events: range(state.after + 1, lastSeq).map(frame) });
      }
      case "Rebase":
        delivered = [];
        subscription = transitionReplySubscription(subscription, { type: "CURSOR_RESET", headSeq: 0 }, false).state;
        head = 0;
        return apply({ type: "RESET", after: subscription.lastSeq });
      case "Close": return apply({ type: "CLOSE" });
      case "AfterClose": return apply({ type: "FRAME", payload: frame(head + 1) });
      default: assert.fail("Unknown replay action " + op);
    }
  }
  function check({ r }) {
    assert.equal(state.phase, r.phase);
    assert.equal(state.after ?? -1, r.after);
    assert.equal(state.through ?? -1, r.through);
    assert.equal(state.spilled ?? false, r.spilled);
    assert.equal(head, r.head);
    assert.deepEqual((state.pending ?? []).map(e => e.seq), range(head - r.count + 1, head));
    assert.deepEqual(ready, range(r.lo, r.hi));
    assert.equal(subscription.lastSeq, r.delivered);
    assert.equal(staleResponses.length, r.checks);
    assert.equal(staleResponses[0] === "DRAIN", r.firstTimeout);
    // A lone surviving suffix at 130 must not imply delivery of the missing prefix.
    assert.deepEqual(delivered, range(r.first, r.delivered));
  }
  return { drive, check };
}

function transportFixture() {
  let state = createConnectionState("0"), effects = [];
  const self = { selfPrincipal: [peer] };
  const inputs = {
    Connect: { type: "CONNECT", transport: "http" }, Connected: { type: "CONNECTED" },
    Error: { type: "ERROR", now: 0 }, Early: { type: "RETRY_TIMER", now: 249 },
    Due: { type: "RETRY_TIMER", now: 250 }, Disconnect: { type: "DISCONNECT" },
  };
  const effectsByName = {
    Dial: "OpenTransport", Schedule: "ScheduleRetry", Ignore: "Ignored", Suppress: "SuppressSelfWake",
    Deliver: "DeliverWake", Shut: "CloseTransport",
  };
  return {
    drive(op) {
      const event = { actor: op === "Self" ? "group::" + peer : "other",
        deliveries: [{ agent: peer, kind: op === "Digest" ? "digest" : "wake" }] };
      const input = inputs[op] ?? { type: "EVENT_RECEIVED", eventId: String(Number(state.cursor) + 1), event };
      ({ state, effects } = transition(state, input, self));
    },
    check({ k }) {
      assert.equal(state.kind, k.kind === "Streaming" ? "Live" : k.kind);
      assert.equal(state.cursor, String(k.cursor));
      assert.equal(state.attempt ?? 0, k.attempt);
      assert.equal(state.nextRetryAt ?? 0, k.delay);
      assert.deepEqual(effects.map(e => e.type), k.effect === "None" ? [] : [effectsByName[k.effect]]);
      if (k.effect === "Dial" || k.effect === "Deliver") assert.equal(effects[0].cursor, state.cursor);
      if (k.effect === "Schedule") assert.equal(effects[0].at, k.delay);
    },
  };
}

// AS:785-808. The first deferred callback runs a whole turn before our callback.
async function aheadFixture(tick) {
  const h = await session(register);
  h.start(); h.request(); h.turn("completed");
  h.client.receive(post(1, label(1)));
  tick(5000);
  h.settle(false);
  const original = h.history.pop();
  let continued = false;
  return {
    drive(op) {
      switch (op) {
        case "PriorStart":
          h.state.active = true;
          h.hooks.before_agent_start({ messageType: "user" }, h.ctx);
          h.start();
          return h.request();
        case "PriorSettle":
          continued = h.turn("completed");
          return h.settle(false);
        case "OwnStart":
          h.state.active = true;
          h.hooks.before_agent_start({ messageType: "custom", message: original }, h.ctx);
          h.history.push(original);
          h.start();
          return h.request();
        case "OwnComplete": h.turn("completed"); return h.settle(false);
        default: assert.fail("Unknown earlier action " + op);
      }
    },
    check({ queue }) {
      const { ledger, held, preparing, run, heldTimer } = observe(h);
      const started = ["OwnRunning", "Consumed"].includes(queue);
      const waiting = ["PendingStart", "AwaitOwn"].includes(queue);
      assert.equal(run, waiting ? "Starting" : queue === "Consumed" ? "Idle" : "Running");
      assert.equal(heldTimer !== null, waiting);
      assert.equal(preparing?.forum?.id, started ? undefined : original.details.id);
      assert.equal(held.size, 0);
      assert.equal(h.offers.length, 1);
      assert.equal(continued, false);
      assert.deepEqual(h.history, started ? [original] : []);
      assert.deepEqual([...ledger.delivered], queue === "Consumed" ? [1] : []);
      assert.deepEqual(h.errors, []);
    },
    stop: h.stop,
  };
}

// The clock advances to both sides of the model deadline. Read the observations
// in check() so only a semantic mismatch counts as a mutation detection.
async function sendRetryFixture(tick) {
  const h = await session(register);
  let early = false;
  return {
    drive(op, { retryState: prev }) {
      assert.equal(op, "SendAgain");
      h.state.fault = "Throw";
      if (prev.failures === 0) return h.client.receive(direct(1, label(1)));
      tick(prev.waitMs - 1);
      early = h.offers.length !== prev.failures;
      tick(1);
    },
    check({ retryState }) {
      const { held, heldTimer, sendFailures } = observe(h);
      assert.equal(early, false);
      assert.equal(sendFailures, retryState.failures);
      assert.equal(h.offers.length, retryState.failures);
      assert.equal(h.errors.length, retryState.warnings);
      assert.equal(held.size, Number(retryState.failures > 0));
      assert.equal(heldTimer !== null, retryState.failures > 0);
      assert.deepEqual(h.history, []);
    },
    stop: h.stop,
  };
}

function setup(fixture, tick) {
  switch (fixture) {
    case "Ahead": return aheadFixture(tick);
    case "SendRetry": return sendRetryFixture(tick);
    case "Pickup": return pickupFixture(tick);
    case "EscGap": return gapFixture(tick);
    case "Access": return accessFixture();
    case "Identity": return identityFixture();
    case "Spill": case "Pages": return replayFixture(fixture === "Spill");
    case "Transport": return transportFixture();
    case "Topic": case "Busy": case "Collision": case "Compact": return wakeFixture(fixture, tick);
    default: assert.fail("Unknown fixture " + fixture);
  }
}

// The op tag distinguishes action parameters that Quint does not put in nondetPicks.
const actions = {
  init: "Begin", another: "Same Other Second", quiet: "Quiet Refused", asyncRefusal: "AsyncRefused", reject: "Rejected",
  duplicate: "Reoffer", idleCheck: "CheckIdle", turn: "Complete FailedSend Abort", failed: "Malformed Lost",
  page: "Single More", shortPage: "Short Timeout", finalPage: "Final", retryTimer: "Early Due",
  event: "Self Match Digest", receivePeer: "Direct Forum", verify: "Wrong Verified",
};
async function replay(trace, tick, counts) {
  const { states, "#meta": meta } = trace;
  const fixture = states[0]["mbt::nondetPicks"].f;
  const h = await setup(fixture, tick);
  try {
    for (const [i, st] of states.entries()) {
      const { s, op, "mbt::actionTaken": action, "mbt::nondetPicks": picks } = st;
      const tags = actions[action] ?? action[0].toUpperCase() + action.slice(1);
      assert.ok(tags.split(" ").includes(op), action + ": " + op);
      assert.equal(s.fixture, fixture);
      if (op === "Decide") assert.equal(picks.example, s.p.example);
      if (i > 0 && action !== "inspect") {
        await h.drive(op, states[i - 1].s, picks);
        await flush();
        counts.add(op);
      }
      try { h.check(s); } catch (err) {
        if (err.code !== "ERR_ASSERTION") throw err;
        throw new Error("MISMATCH trace " + (meta.witness ?? meta.index) + " step " + i + " " + fixture + "/" + op +
          ": " + err.message, { cause: err });
      }
    }
  } finally { await h.stop?.(); }
}

test("Pi wake ledger matches the at-sync Quint walks and witnesses", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000000 });
  const { traces } = manifest;
  assert.equal(corpus.length, traces.n + traces.witnesses.length);
  const counts = new Set();
  let steps = 0;
  for (const [i, line] of corpus.entries()) {
    const trace = JSON.parse(line, decode);
    const meta = trace["#meta"];
    assert.equal(meta.check, "at-sync");
    assert.equal(meta.seed, traces.seed);
    assert.equal(meta.index ?? meta.witness, traces.witnesses[i - traces.n] ?? i);
    assert.equal(trace.states[0].op, "Begin");
    await replay(trace, ms => t.mock.timers.tick(ms), counts);
    steps += trace.states.length - 1;
  }
  t.diagnostic(corpus.length + " traces, " + steps + " steps, " + counts.size + " event kinds");
});
