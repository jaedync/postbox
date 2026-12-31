// Run against the installed Pi 1.12.0 core. No model, provider or account is needed.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";
import register, { PostboxWatcher, restoreSubscriptionLedger } from "../../pi/src/index.mjs";
import { initialReplay, transitionReplay } from "../../pi/src/replay.mjs";
import { flush, post, session, direct, transport } from "./session.mjs";

if (!process.env.PI_PACKAGE) throw new Error("Set PI_PACKAGE to the Pi package folder.");
const core = pathToFileURL(process.env.PI_PACKAGE + "/dist/core/");
const { AgentSession } = await import(new URL("agent-session.js", core));
const { createExtensionRuntime, loadExtensionFromFactory } = await import(new URL("extensions/loader.js", core));
const observations = {};

// Use the actual runtime binding, idle getter, append queue, start and rejection paths.
// Stop before the provider call. The driver supplies the request and turn callbacks.
async function host({ api, ctx, history, offers, state }) {
  const runtime = createExtensionRuntime();
  const errors = [];
  const pi = Object.assign(Object.create(AgentSession.prototype), {
    _pendingToolNames: new Set(), _recordSelection() {}, _finishCancelledRetry() {},
    _handlePostAgentRun: async () => false, _runBeforeSettleBoundary: async () => false,
    _extensionRunner: { emit: event => state.onSettle?.(event) },
    agent: { prompt: async () => {
      // The driver supplies the final outcome instead of invoking a provider.
      await new Promise(resolve => { state.complete = resolve; });
      state.complete = null;
    } },
    _pendingCustomMessages: [], _deferredSettledActions: [], _isAgentRunActive: false,
    _prepareRun: async ({ message }) => {
      if (state.fault === "Reject") throw new Error("prepare failed");
      history.push(message);
      return [message];
    },
    _appendCustomMessage(message) { history.push(message); },
    _flushPendingBashMessages() {}, _emit() {},
  });
  pi._bindExtensionCore({
    bindCore(actions, context) { Object.assign(runtime, actions); ctx.isIdle = context.isIdle; },
    emitError(event) { errors.push(event); },
  });
  let bound;
  await loadExtensionFromFactory((ext) => { bound = ext; }, process.cwd(), {}, runtime);
  api.sendMessage = (message, options) => {
    offers.push({ message, options });
    if (state.fault === "Throw") {
      // Isolate a synchronous adapter fault. A bound Pi normally reports errors asynchronously.
      createExtensionRuntime().sendMessage(message, options);
    }
    bound.sendMessage(message, options);
  };
  Object.assign(state, { pi, errors, async finish(abort = false) {
    await flush();
    if (state.complete) {
      pi._agentRunAbortRequested = abort;
      state.complete();
      await flush();
    }
    assert.deepEqual(errors, []);
  } });
}

// Pi drains settled actions in order, including a complete run for each trigger.
async function earlierTrigger(source) {
  const h = await session(register, { host });
  const { pi } = h.state;
  const turns = [];
  try {
    pi._isAgentRunActive = true;
    h.start(); h.request(); h.turn("completed");
    h.client.receive(post(1, "deferred"));
    mock.timers.tick(5000);
    pi._preparePrompt = async text => ({ text, images: [] });
    pi._validateModelAndAuth = async () => {};
    pi._prepareRun = async trigger => {
      h.hooks.before_agent_start(trigger, h.ctx);
      const message = trigger.message ?? { role: "user", content: trigger.prompt };
      h.history.push(message);
      return [message];
    };
    pi.agent.prompt = async messages => {
      h.start();
      turns.push(messages[0].customType ?? messages[0].role);
      h.request();
      const { requested } = await boundary(h, "stop");
      pi._flushPendingCustomMessages();
      if (requested) { turns.push("continuation"); h.request(); h.turn("completed"); }
    };
    let first = true;
    h.state.onSettle = async event => {
      if (first) {
        first = false;
        if (source === "user") await pi.prompt("first prompt");
        else await pi.sendCustomMessage({ customType: "other", content: "another extension" }, { triggerTurn: true });
      }
      h.settle(event.aborted);
    };
    await pi._emitAgentSettled();
    mock.timers.tick(30_000);
    await flush();
    assert.deepEqual(h.state.errors, []);
    return { source, turns, copies: h.history.filter(m => m.customType === "postbox-reply").length,
      errors: h.errors.length, delivered: [...restoreSubscriptionLedger(h.store, "branch").delivered] };
  } finally { await h.stop(); }
}

async function persistentFailure(fault) {
  const h = await session(register, { host });
  try {
    h.state.fault = fault;
    h.client.receive(direct(1, "retry"));
    for (let n = 0; n < 40; n++) {
      await flush();
      mock.timers.tick(250);
    }
    await flush();
    const attempts = h.offers.length;
    const warnings = h.errors.length;
    assert.equal(attempts, 6);
    assert.equal(warnings, 1);
    const runtimeErrors = h.state.errors.splice(0).map(e => e.event);
    assert.deepEqual(runtimeErrors, fault === "Reject" ? Array(6).fill("send_message") : []);
    h.state.fault = "None";
    mock.timers.tick(5750);
    await flush();
    assert.equal(h.history.length, 1);
    h.start(); h.request(); h.turn("completed");
    await h.state.finish();
    return { fault, attempts, warnings, recovered: h.history.length };
  } finally { await h.stop(); }
}

async function boundaries() {
  const h = await session(register, { host });
  const { pi } = h.state;
  try {
    pi._compactionAbortController = new AbortController();
    assert.equal(h.ctx.isIdle(), false);
    h.client.receive(direct(1, "held"));
    assert.equal(h.offers.length, 0);
    pi._compactionAbortController = undefined;
    mock.timers.tick(250);
    assert.equal(h.ctx.isIdle(), false);
    h.start();
    h.request();
    h.client.receive(direct(2, "next"));
    assert.ok(h.turn("completed"));
    assert.equal(pi._pendingCustomMessages.length, 1);
    assert.equal(h.history.length, 1);
    pi._flushPendingCustomMessages();
    assert.equal(h.history.length, 2);
    h.request();
    h.turn("completed");
    h.client.receive(direct(3, "deferred"));
    h.state.onSettle = event => {
      assert.equal(event.type, "agent_settled");
      h.settle(event.aborted);
      assert.equal(pi._deferredSettledActions.length, 1);
      assert.equal(h.ctx.isIdle(), true);
    };
    await h.state.finish();
    assert.equal(h.history.length, 3);
    assert.equal(h.ctx.isIdle(), false);
    observations.boundaries = h.offers.map(o => o.options.triggerTurn);
    h.state.onSettle = null;
    await h.state.finish();
  } finally { await h.stop(); }
}

async function archive(reset) {
  const h = await session(register, { host });
  let next;
  try {
    h.client.receive(post(1, "first"));
    mock.timers.tick(5000);
    if (reset === "Quiet") h.reset();
    h.start();
    if (reset === "Start") h.reset();
    h.request();
    if (reset === "Request") h.reset();
    h.turn("aborted");
    if (reset === "Abort") h.reset();
    h.state.onSettle = event => h.settle(event.aborted);
    await h.state.finish(true);
    if (reset === "Settle") h.reset();
    h.client.receive(post(reset ? 1 : 2, "fresh"));
    const ledger = restoreSubscriptionLedger(h.store, "branch");
    await h.stop();
    const client = transport();
    client.register = async () => ({ event_seq: reset ? 1 : 2 });
    next = await session(register, { store: h.store, client, host });
    const copies = [...h.history, ...next.history];
    const visible = next.hooks.context_with_system({ messages: copies })?.messages ?? copies;
    const [old] = reset ? ledger.archived.values() : ledger.pending.values();
    assert.equal(old.forum.supersededBy, ledger.pending.get(reset ? 1 : 2).id);
    assert.equal(next.offers.length, 0);
    assert.equal(visible.length, 1);
    return { archived: ledger.archived.size, pending: ledger.pending.size,
      sameBatch: next.offers[0]?.message.details.id === h.offers[0].message.details.id,
      offersAfterReload: next.offers.length, visible: visible.length };
  } finally {
    if (next) await next.state.finish();
    await (next ?? h).stop();
  }
}

// index.mjs:560-575,1337-1221. An addressed post can arrive after Esc but before settlement.
async function gap(beforeSettle) {
  const h = await session(register, { host });
  const { pi } = h.state;
  try {
    pi._isAgentRunActive = true;
    h.start();
    h.request();
    const receive = seq => h.client.receive({ ...post(seq, "note " + seq), delivery_id: randomUUID() });
    const accept = async rpc => { rpc.resolve({ accepted: rpc.ids }); await flush(); };
    receive(1);
    mock.timers.tick(5000);
    await accept(h.client.calls[0]);
    await boundary(h, "aborted");
    pi._agentRunAbortRequested = true;
    h.state.onSettle = event => h.settle(event.aborted);
    if (beforeSettle) receive(2);
    await pi._emitAgentSettled();
    if (!beforeSettle) receive(2);
    mock.timers.tick(60000);
    assert.equal(h.client.calls.length, 2);
    await accept(h.client.calls[1]);
    const triggers = h.offers.map(o => o.options.triggerTurn);
    assert.deepEqual(triggers, [false, true]);
    h.start();
    h.request();
    h.turn("completed");
    const { delivered } = restoreSubscriptionLedger(h.store, "branch");
    assert.deepEqual([...delivered], [1, 2]);
    return { pickups: h.client.calls.length, triggers, delivered: [...delivered] };
  } finally {
    await h.state.finish();
    await h.stop();
  }
}

// AS:589-620,717-735. A lone failed send leaves no runnable model context.
async function boundary(h, stopReason) {
  const { pi } = h.state;
  let requested;
  pi._findPersistedMessageEntryId = () => "assistant";
  pi._extensionRunner.hasHandlers = name => name === "turn_end";
  pi._extensionRunner.emitBoundary = event => {
    requested = h.turn(event.outcome);
    return { entries: [], continue: requested };
  };
  pi._extensionRunner.emitError = event => h.state.errors.push(event);
  pi._commitBoundaryDrafts = () => {};
  pi._createBoundaryPreviewManager = () => ({
    buildSessionProjection: () => ({ entries: [], messages: [{ role: "assistant", content: [] }] }),
  });
  Object.assign(pi.agent, { hasQueuedMessages: () => false, peekQueuedMessages: () => [] });
  const granted = await pi._dispatchTurnEndBoundary({ stopReason }, []);
  return { requested, granted };
}

async function refusal(fault, busy = false) {
  const h = await session(register, { host });
  try {
    if (busy) {
      h.state.pi._isAgentRunActive = true;
      h.start();
      h.request();
    }
    h.state.fault = fault;
    h.client.receive(post(1, "first"));
    mock.timers.tick(5000);
    if (busy) {
      assert.equal(h.offers.length, 0);
      observations.continuation = await boundary(h, "stop");
      h.state.pi._flushPendingCustomMessages();
    }
    await flush();
    const runtimeErrors = h.state.errors.splice(0).map(e => e.event);
    assert.deepEqual(runtimeErrors, fault === "Reject" ? ["send_message"] : []);
    h.state.fault = "None";
    h.state.onSettle = event => h.settle(event.aborted);
    // AS:785-808. A failed boundary append gives Pi no continuation. Settlement
    // runs the deferred trigger and awaits the provider, which finish() releases.
    if (busy) assert.deepEqual(observations.continuation, { requested: false, granted: false });
    const settled = busy ? h.state.pi._emitAgentSettled() : null;
    mock.timers.tick(250);
    await flush();
    const attempts = h.offers.length;
    assert.equal(attempts, 2);
    assert.equal(h.history.length, 1);
    assert.equal(h.history[0].details.id, h.offers[0].message.details.id);
    assert.equal(h.offers[1].options.triggerTurn, true);
    assert.equal(h.errors.length, 1);
    h.start();
    h.request();
    h.client.receive(post(2, "fresh"));
    mock.timers.tick(5000);
    const continued = await boundary(h, "stop");
    assert.deepEqual(continued, { requested: true, granted: true });
    h.state.pi._flushPendingCustomMessages();
    h.request();
    h.turn("completed");
    await h.state.finish();
    await settled;
    const { delivered } = restoreSubscriptionLedger(h.store, "branch");
    assert.deepEqual([...delivered], [1, 2]);
    return { attempts, history: h.history.length, extensionErrors: h.errors.length,
      runtimeErrors, delivered: [...delivered], continued };
  } finally { await h.stop(); }
}

// AS:785-808,1564-1577. A deferred call can return to idle before any timer fires.
async function deferredRejection() {
  const h = await session(register, { host });
  try {
    const { pi } = h.state;
    pi._isAgentRunActive = true;
    h.start();
    h.request();
    h.turn("completed");
    h.client.receive(direct(1, "after turn"));
    h.state.fault = "Reject";
    h.state.onSettle = event => h.settle(event.aborted);
    await assert.rejects(pi._emitAgentSettled(), /prepare failed/);
    assert.equal(h.ctx.isIdle(), true);
    assert.equal(h.history.length, 0);
    h.state.fault = "None";
    mock.timers.tick(30_000);
    await flush();
    assert.equal(h.offers.length, 2);
    assert.equal(h.history[0].details.id, h.offers[0].message.details.id);
    h.start();
    h.request();
    h.turn("completed");
    await h.state.finish();
    const { delivered } = restoreSubscriptionLedger(h.store, "branch");
    assert.deepEqual([...delivered], [1]);
    return { attempts: h.offers.length, delivered: [...delivered] };
  } finally { await h.stop(); }
}

const frame = seq => post(seq, "item " + seq);
const page = since => Array.from({ length: Math.min(100, 201 - since) }, (_, i) => frame(since + i + 1));
function spill(stale = false) {
  let state = initialReplay(0);
  function step(event) { state = transitionReplay(state, event).state; }
  step({ type: "OPEN", cursor: "0" });
  for (let seq = 1; seq <= 129; seq++) step({ type: "FRAME", payload: frame(seq) });
  if (stale) step({ type: "BATCH", events: [], lastSeq: 0, hasMore: false });
  const { spilled, through } = state;
  step({ type: "BATCH", events: page(0), lastSeq: 100, hasMore: true });
  if (stale) step({ type: "FRAME", payload: frame(130) });
  step({ type: "BATCH", events: page(100), lastSeq: 200, hasMore: true });
  assert.equal(state.phase, "Replaying");
  assert.equal(state.spilled, true);
  assert.equal(state.after, 200);
  return { spilled, through, lastEventSeq: 200, hasMore: true, phase: state.phase };
}

// replay.mjs:68-76,87-107. A second stale answer can follow a spill even
// when both answers use the same cursor. Observe both HTTP response forms.
function doubleShort(first, second) {
  let state = initialReplay(0);
  const delivered = [];
  function step(event) {
    const result = transitionReplay(state, event);
    state = result.state;
    delivered.push(...result.ready.map(e => e.seq));
  }
  step({ type: "OPEN", cursor: "0" });
  for (let seq = 1; seq <= 129; seq++) step({ type: "FRAME", payload: frame(seq) });
  assert.equal(state.through, 129);
  const stale = type => step({ type, events: [], lastSeq: 0, hasMore: false });
  stale(first);
  const { spilled, through, after } = state;
  stale(second);
  const phase = state.phase;
  assert.equal(phase, "Replaying");
  assert.equal(spilled && state.spilled, true);
  for (const since of [0, 100, 200]) {
    step({ type: "BATCH", events: page(since), lastSeq: Math.min(201, since + 100), hasMore: since < 200 });
  }
  assert.equal(state.phase, "Live");
  assert.deepEqual(delivered, Array.from({ length: 201 }, (_, i) => i + 1));
  return { first, second, spilled, through, after, phase, delivered: delivered.length };
}

// Delay the first HTTP response until the real watcher has seen 129 SSE frames.
// The stream can still supply 201 even when the client stops reading HTTP pages.
async function watcherOverlap(stale = false) {
  const requests = [], replies = [], warnings = [];
  let stream, first;
  const send = seq => stream.write("id: " + seq + "\ndata: " + JSON.stringify(frame(seq)) + "\n\n");
  const reply = (res, since) => {
    if (stale && requests.length <= 2) {
      res.end(JSON.stringify({ events: [], last_seq: 0, has_more: false }));
      if (requests.length === 2) send(130);
      return;
    }
    res.end(JSON.stringify({ events: page(since),
      last_seq: Math.min(since + 100, 201), has_more: since + 100 < 201 }));
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/events") {
      stream = res;
      res.writeHead(200, { "Content-Type": "text/event-stream", "X-Postbox-Cursor": "0" });
      res.write(":connected\n\n");
    } else if (url.pathname === "/api/events/replay") {
      const since = Number(url.searchParams.get("since"));
      requests.push(since);
      if (requests.length > 1) return reply(res, since);
      first = res;
      for (let seq = 1; seq <= 129; seq++) send(seq);
    } else res.writeHead(404).end();
  });
  server.listen(0, "localhost");
  await once(server, "listening");
  const watcher = new PostboxWatcher({ baseUrl: "http://localhost:" + server.address().port });
  try {
    watcher.on("event", e => { if (e.seq === 129) reply(first, 0); });
    const done = new Promise((resolve, reject) => {
      watcher.on("replay_error", err => warnings.push(err.message));
      watcher.on("reply", e => {
        replies.push(e.seq);
        if (e.seq === 200) send(201);
        if (e.seq === 201) resolve();
      });
      AbortSignal.timeout(10000).addEventListener("abort", () => reject(new Error("watcher timeout")));
    });
    watcher.subscribe({ target: { thread_id: "notes" }, since: 0, once: false });
    watcher.start();
    await done;
    assert.deepEqual(warnings, stale ? ["Replay cursor did not advance"] : []);
    assert.deepEqual(requests, stale ? [0, 0, 0, 100, 200] : [0, 100, 200]);
    assert.deepEqual(replies, Array.from({ length: 201 }, (_, i) => i + 1));
    return { requests, delivered: replies.length, first: replies[0] };
  } finally {
    watcher.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000000 });
try {
  observations.earlier = [];
  for (const source of ["other", "user"]) observations.earlier.push(await earlierTrigger(source));
  assert.deepEqual(observations.earlier, ["other", "user"].map(source => ({
    source, turns: [source, "postbox-reply"], copies: 1, errors: 0, delivered: [1],
  })));
  observations.persistent = [await persistentFailure("Throw"), await persistentFailure("Reject")];
  await boundaries();
  observations.beforeSettle = await gap(true);
  observations.afterSettle = await gap(false);
  observations.archive = {};
  for (const after of ["Quiet", "Start", "Request", "Abort", "Settle"]) {
    observations.archive[after] = await archive(after);
  }
  observations.current = await archive(null);
  observations.throw = await refusal("Throw");
  observations.boundaryThrow = await refusal("Throw", true);
  observations.reject = await refusal("Reject");
  observations.deferredReject = await deferredRejection();
} finally { mock.timers.reset(); }
observations.spill = spill();
observations.staleSpill = spill(true);
const responses = ["DRAIN", "BATCH"];
observations.doubleShort = responses.flatMap(a => responses.map(b => doubleShort(a, b)));
observations.watcher = await watcherOverlap();
observations.staleWatcher = await watcherOverlap(true);
console.log(JSON.stringify(observations, null, 2));
