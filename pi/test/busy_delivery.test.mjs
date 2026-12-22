import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import registerPostboxExtension, { matchesSubscriptionTarget, restoreSubscriptionLedger } from "../src/index.mjs";
import { fakeClient } from "./helpers/fake_hub.mjs";

const peer = "worker@desk";
const message = (seq, text = `message ${seq}`) => ({ kind: "peer_message", seq, from: "lead@desk", to: peer, text });
const post = (seq, thread_id = "topic") => ({ kind: "thread_reply", seq, via: "human", actor: "owner", notify_peer: peer, thread_id, body: `post ${seq}` });

/**
 * A Pi with the parts of its run loop that decide when a message is read: messages sent without
 * a turn join the session at the end of the turn, a run asked for while Pi settles starts after
 * that, and anything sent as "steer" into a run is lost, as after Esc.
 */
async function pi(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const hooks = {};
  const store = [];
  const history = [];
  const boundary = [];
  const errors = [];
  const runs = [];
  const state = { active: false, compacting: false, settling: false };
  let deferred = [];
  const watcher = new EventEmitter();
  const subs = new Map();
  watcher.start = () => {};
  watcher.stop = () => subs.clear();
  watcher.subscribe = ({ target, once }) => {
    const id = String(subs.size + 1);
    subs.set(id, { id, target, once });
    return { id, unsubscribe: () => subs.delete(id) };
  };
  const client = fakeClient({}, peer);
  client.createWatcher = () => watcher;
  client.register = async () => ({ event_seq: 0 });
  const ctx = { mode: "rpc", isIdle: () => !state.active && !state.compacting,
    sessionManager: { getSessionId: () => "session", getBranch: () => store } };
  const text = (m) => /(message|post) \d+/g[Symbol.match](m.content).join("+");
  const begin = (m) => {
    assert.equal(state.compacting, false, "no run starts during a compaction");
    state.active = true;
    history.push(m);
    runs.push(text(m));
    hooks.agent_start({}, ctx);
  };
  const ext = registerPostboxExtension({
    registerTool() {}, registerCommand() {}, on(type, hook) { hooks[type] = hook; },
    appendEntry(customType, data) { store.push({ type: "custom", customType, data: structuredClone(data) }); },
    sendMessage(m, options) {
      if (state.active && options.triggerTurn === false) boundary.push(m);
      else if (state.active) errors.push(new Error(`${text(m)} went into Pi's queue`));
      else if (options.triggerTurn && state.settling) deferred.push(m);
      else if (options.triggerTurn) begin(m);
      else history.push(m);
    },
  }, { client, onError: (err) => errors.push(err) });
  await hooks.session_start({}, ctx);
  t.after(async () => {
    await hooks.session_shutdown({}, ctx);
    assert.deepEqual(errors, []);
  });
  const request = () => hooks.context_with_system({ messages: history.map((m) => ({ role: "custom", ...m })) });
  const turn = (outcome = "completed") => {
    const result = hooks.turn_end({ outcome }, ctx);
    history.push(...boundary.splice(0));
    return result;
  };
  return {
    state, runs, hooks, ctx, ext, request, turn, tick: (ms) => t.mock.timers.tick(ms),
    read: () => history.map(text),
    delivered: () => [...restoreSubscriptionLedger(store, "session").delivered],
    receive(ev) {
      for (const sub of [...subs.values()]) if (matchesSubscriptionTarget(sub.target, ev)) watcher.emit("reply", ev, sub);
    },
    prompt() { state.active = true; hooks.agent_start({}, ctx); },
    settle(aborted = false, during = () => {}) {
      if (!aborted) assert.equal(hooks.agent_before_settle({ outcome: "completed" }, ctx), undefined);
      state.active = false;
      state.settling = true;
      hooks.agent_settled({ aborted }, ctx);
      during();
      state.settling = false;
      for (const m of deferred.splice(0)) if (state.active) errors.push(new Error(`${text(m)} waits for a whole run`)); else begin(m);
    },
  };
}

test("a busy session reads each message at its next turn, in order, and asks for one more model call", async t => {
  const a = await pi(t);
  a.prompt();
  a.receive(message(1));
  a.receive(message(2));
  assert.deepEqual(a.read(), [], "Esc and Alt+Up have nothing to lose: Postbox holds them");
  assert.deepEqual(a.turn(), { continue: true });
  assert.deepEqual(a.read(), ["message 1", "message 2"]);
  a.request();
  assert.equal(a.turn(), undefined, "read once: no further call");
  assert.deepEqual(a.delivered(), [1, 2]);
  a.settle();
  assert.deepEqual(a.runs, []);
});

test("Esc: the session keeps the messages, starts no run, and the next request reads them", async t => {
  const a = await pi(t);
  a.prompt();
  a.receive(message(1));
  a.turn("aborted");
  a.receive(message(2));
  a.settle(true);
  assert.deepEqual(a.read(), ["message 1", "message 2"]);
  assert.deepEqual(a.runs, []);
  a.prompt();
  a.request();
  a.turn();
  assert.deepEqual(a.delivered(), [1, 2]);
  assert.deepEqual(a.read(), ["message 1", "message 2"]);
});

for (const [name, stop] of [
  ["before the batch reached the session", a => a.turn("aborted")],
  ["between the turn and its next request", a => a.turn()],
  ["during the request that has the batch", a => { a.turn(); a.request(); a.turn("aborted"); }],
]) {
  test(`Esc ${name}: a later post on the topic still wakes the session`, async t => {
    const a = await pi(t);
    a.prompt();
    a.receive(post(1));
    a.tick(5_000);
    stop(a);
    a.settle(true);
    assert.deepEqual(a.read(), ["post 1"]);
    a.receive(post(2));
    a.tick(5_000);
    assert.deepEqual(a.runs, ["post 2"]);
    a.request();
    a.turn();
    assert.deepEqual(a.delivered(), [1, 2]);
  });
}

test("a failed turn: a retry reads the message at its end, and without a retry it starts one run", async t => {
  const a = await pi(t);
  a.prompt();
  a.receive(message(1));
  assert.equal(a.turn("error"), undefined);
  assert.deepEqual(a.turn(), { continue: true });
  a.request();
  a.turn();
  a.receive(message(2));
  a.receive(message(3));
  a.turn("error");
  a.settle();
  assert.deepEqual(a.read(), ["message 1", "message 2", "message 3"]);
  assert.deepEqual(a.runs, ["message 3"], "the last message starts the run that reads both");
});

test("messages that arrive while Pi settles share one run and never wait for another", async t => {
  const a = await pi(t);
  a.prompt();
  a.settle(false, () => { a.receive(message(1)); a.receive(message(2)); });
  assert.deepEqual(a.runs, ["message 1"]);
  a.turn();
  assert.deepEqual(a.read(), ["message 1", "message 2"]);
});

test("a slow settle: a second message joins the run that the first one asked for", async t => {
  const a = await pi(t);
  a.prompt();
  a.settle(false, () => { a.receive(message(1)); a.receive(message(2)); a.tick(3_000); });
  assert.deepEqual(a.runs, ["message 1"]);
  assert.deepEqual(a.turn(), { continue: true });
  assert.deepEqual(a.read(), ["message 1", "message 2"]);
});

test("a run that never begins does not hold later messages for ever", async t => {
  const a = await pi(t);
  a.state.settling = true;
  a.receive(message(1));
  a.receive(message(2));
  a.tick(29_000);
  assert.deepEqual(a.runs, []);
  a.state.settling = false;
  a.tick(1_500);
  assert.deepEqual(a.runs, ["message 2"]);
});

test("a call that another extension takes back is asked for again, until a request has the message", async t => {
  const a = await pi(t);
  a.prompt();
  a.receive(message(1));
  a.turn();
  const ask = () => a.hooks.agent_before_settle({ outcome: "completed" }, a.ctx);
  assert.deepEqual(ask(), { continue: true });
  a.request();
  assert.equal(ask(), undefined);
});

test("a wait cancelled after its message was written asks for one call, not for ever", async t => {
  const a = await pi(t);
  a.prompt();
  const watch = a.ext.subscribeReply({ target: { kind: "thread", thread_id: "other" }, since: 0 });
  a.receive({ ...post(1, "other"), notify_peer: undefined });
  assert.deepEqual(a.turn(), { continue: true });
  watch.unsubscribe();
  a.request();
  assert.equal(a.hooks.agent_before_settle({ outcome: "completed" }, a.ctx), undefined);
});

test("nothing starts a run during a compaction; the messages start one after it", async t => {
  const a = await pi(t);
  a.receive(post(1));
  a.state.compacting = true;
  a.receive(message(2));
  a.tick(6_000);
  assert.deepEqual(a.runs, []);
  a.state.compacting = false;
  a.tick(250);
  assert.deepEqual(a.read(), ["message 2", "post 1"]);
  assert.deepEqual(a.runs, ["post 1"]);
});

test("a cancelled wait and a closed session leave nothing to deliver", async t => {
  const a = await pi(t);
  a.prompt();
  const watch = a.ext.subscribeReply({ target: { kind: "thread", thread_id: "other" }, since: 0 });
  a.receive({ ...post(1, "other"), notify_peer: undefined });
  watch.unsubscribe();
  assert.equal(a.turn(), undefined);
  a.receive(message(2));
  await a.hooks.session_shutdown({}, a.ctx);
  a.settle();
  a.tick(1_000);
  assert.deepEqual(a.read(), []);
});
