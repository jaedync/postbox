import assert from "node:assert/strict";
import test from "node:test";
import register, { restoreSubscriptionLedger } from "../src/index.mjs";
import { effectiveForumPhase } from "../src/forum.mjs";
import { delivery, direct, flush, post, session, transport } from "../../formal/pi-wake-ledger/session.mjs";

function clock(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  return ms => t.mock.timers.tick(ms);
}

const ledger = h => restoreSubscriptionLedger(h.store, "branch");

for (const reset of [false, true]) {
  test("a later post supersedes the interrupted batch on reload, reset=" + reset, async t => {
    const tick = clock(t);
    const h = await session(register);
    h.client.receive(post(1, "old"));
    tick(5000);
    h.start();
    h.request();
    h.turn("aborted");
    h.settle(true);
    if (reset) h.reset();
    const seq = reset ? 1 : 2;
    h.client.receive(post(seq, "new"));
    const saved = ledger(h);
    await h.stop();
    const client = transport();
    client.register = async () => ({ event_seq: seq });
    const next = await session(register, { store: h.store, client });
    t.after(next.stop);
    assert.equal(next.offers.length, 0, "reload must not reoffer the interrupted batch");
    const [prior] = reset ? saved.archived.values() : saved.pending.values();
    assert.equal(effectiveForumPhase(prior.forum), "Retained");
    tick(5000);
    assert.deepEqual(next.history.map(m => m.details.seqs), [[seq]]);
    assert.notEqual(next.history[0].details.id, h.history[0].details.id);
    next.start();
    const messages = [...h.history, ...next.history];
    next.hooks.context_with_system({ messages }, next.ctx);
    next.turn("completed");
    const done = ledger(next);
    assert.equal(done.archived.size + done.pending.size, 0);
    assert.deepEqual([...done.delivered], reset ? [1] : [1, 2]);
  });
}

// Pi's bound API returns void. A rejected preparation goes idle without agent_start.
// Other host adapters can throw or return a rejected promise directly.
function failFirst(fault) {
  return ({ api, state, offers }) => {
    const send = api.sendMessage;
    api.sendMessage = (message, options) => {
      api.sendMessage = send;
      offers.push({ message, options });
      if (fault === "throw") throw new Error("refused");
      if (fault === "reject") return Promise.reject(new Error("refused"));
      state.active = true;
      queueMicrotask(() => { state.active = false; });
    };
  };
}

for (const fault of ["throw", "reject", "void"]) {
  test("idle delivery retries after " + fault + " without another post", async t => {
    const tick = clock(t);
    const h = await session(register, { host: failFirst(fault) });
    t.after(h.stop);
    h.client.receive(post(1, "first"));
    h.client.receive(post(2, "second"));
    tick(5000);
    await flush();
    assert.equal(h.history.length, 0);
    tick(250);
    assert.equal(h.offers.length, 2);
    assert.deepEqual(h.history.map(m => m.details.id), [h.offers[0].message.details.id]);
    assert.equal(h.offers[1].options.triggerTurn, true);
    if (fault !== "void") assert.deepEqual(h.errors.map(e => e.message), ["refused"]);
    h.start();
    h.request();
    tick(30_000);
    assert.equal(h.turn("completed"), false);
    h.settle(false);
    assert.equal(h.offers.length, 2);
    assert.deepEqual([...ledger(h).delivered], [1, 2]);
  });
}

for (const fault of ["throw", "reject"]) {
  test("busy delivery retries after " + fault + " and requests no empty continuation", async t => {
    const tick = clock(t);
    const h = await session(register, { host: failFirst(fault) });
    t.after(h.stop);
    h.start();
    h.request();
    h.client.receive(post(1, "held"));
    tick(5000);
    const result = await h.hooks.turn_end({ outcome: "completed" }, h.ctx);
    assert.equal(result?.continue ?? false, false);
    assert.equal(h.hooks.agent_before_settle({ outcome: "completed" })?.continue ?? false, false);
    assert.deepEqual(h.errors.map(e => e.message), ["refused"]);
    h.settle(false);
    assert.deepEqual(h.offers.map(o => o.options.triggerTurn), [false, true]);
    assert.equal(h.history[0].details.id, h.offers[0].message.details.id);
    h.start();
    h.request();
    h.turn("completed");
    assert.deepEqual([...ledger(h).delivered], [1]);
  });
}

test("a partial boundary failure continues for the accepted message and retries only the failed one", async t => {
  const tick = clock(t);
  const h = await session(register, { host: failFirst("throw") });
  t.after(h.stop);
  h.start();
  h.request();
  h.client.receive(post(1, "held"));
  tick(5000);
  h.client.receive(direct(2, "accepted"));
  assert.equal(h.turn("completed"), true);
  h.request();
  assert.equal(h.turn("completed"), true);
  h.request();
  assert.equal(h.turn("completed"), false);
  assert.deepEqual(h.history.map(m => m.details.seq), [2, 1]);
  assert.deepEqual([...ledger(h).delivered], [2, 1]);
});

test("a failed Esc append retries without starting a turn or blocking a fresh post", async t => {
  const tick = clock(t);
  const h = await session(register, { host: failFirst("throw") });
  t.after(h.stop);
  h.start();
  h.request();
  h.client.receive(post(1, "before Esc"));
  tick(5000);
  h.turn("aborted");
  h.settle(true);
  tick(250);
  assert.deepEqual(h.offers.map(o => o.options.triggerTurn), [false, false]);
  h.client.receive(post(2, "new"));
  tick(5000);
  assert.deepEqual(h.offers.map(o => o.options.triggerTurn), [false, false, true]);
});

test("a user prompt before the idle check rescues failed Pi preparation at the boundary", async t => {
  const tick = clock(t);
  const h = await session(register, { host: failFirst("void") });
  t.after(h.stop);
  h.client.receive(post(1, "first"));
  tick(5000);
  await flush();
  h.state.active = true;
  h.hooks.before_agent_start({ messageType: "user" }, h.ctx);
  h.start();
  h.request();
  assert.equal(h.turn("completed"), true);
  assert.deepEqual(h.offers.map(o => o.options.triggerTurn), [true, false]);
  h.request();
  h.turn("completed");
  assert.deepEqual([...ledger(h).delivered], [1]);
});

// A deferred start can fail before a timer observes Pi in its busy state.
async function deferredFailure(t, wake) {
  const tick = clock(t);
  const h = await session(register, { host: ({ api, offers }) => {
    const send = api.sendMessage;
    api.sendMessage = (message, options) => {
      api.sendMessage = send;
      offers.push({ message, options });
    };
  } });
  t.after(h.stop);
  h.start();
  h.request();
  h.turn("completed");
  h.client.receive(wake);
  tick(5000);
  h.settle(false);
  assert.equal(h.offers.length, 1);
  assert.equal(h.history.length, 0);
  return { h, tick };
}

test("a direct promise rejection bypasses the deferred start timeout", async t => {
  const tick = clock(t);
  const h = await session(register, { host: failFirst("reject") });
  t.after(h.stop);
  h.client.receive(direct(1, "first"));
  await flush();
  tick(250);
  assert.equal(h.offers.length, 2);
  assert.equal(h.history[0].details.id, h.offers[0].message.details.id);
});

test("deferred direct wake retries when Pi rejects preparation before the watchdog", async t => {
  const { h, tick } = await deferredFailure(t, direct(1, "late"));
  tick(30_000);
  assert.equal(h.offers.length, 2);
  assert.equal(h.history[0].details.id, h.offers[0].message.details.id);
  h.start();
  h.request();
  h.turn("completed");
  assert.deepEqual([...ledger(h).delivered], [1]);
});

for (const messageType of ["user", "custom"]) {
  test("a competing " + messageType + " start rescues a failed send", async t => {
    let h, advance;
    if (messageType === "user") {
      ({ h, tick: advance } = await deferredFailure(t, post(1, "lost")));
    } else {
      const tick = clock(t);
      h = await session(register, { host: failFirst("void") });
      t.after(h.stop);
      h.client.receive(post(1, "lost"));
      tick(5000);
      await flush();
    }
    h.state.active = true;
    h.hooks.before_agent_start({ messageType, message: { customType: "another-extension" } }, h.ctx);
    h.start();
    h.request();
    if (advance) {
      // Pi can still hold our callback behind the user prompt. Only the
      // watchdog after settlement can distinguish it from a dropped action.
      assert.equal(h.turn("completed"), false);
      assert.equal(h.offers.length, 1);
      h.settle(false);
      advance(30_000);
      assert.equal(h.offers.length, 2);
      h.hooks.before_agent_start({ messageType: "custom", message: h.history[0] }, h.ctx);
      h.start();
    } else assert.equal(h.turn("completed"), true);
    assert.equal(h.history[0].details.id, h.offers[0].message.details.id);
    h.request();
    h.turn("completed");
    assert.deepEqual([...ledger(h).delivered], [1]);
  });
}

test("a matching custom start accepts the original wake without a retry", async t => {
  const tick = clock(t);
  const h = await session(register);
  t.after(h.stop);
  h.client.receive(post(1, "original"));
  tick(5000);
  h.hooks.before_agent_start({ messageType: "custom", message: h.history[0] }, h.ctx);
  h.start();
  h.request();
  assert.equal(h.turn("completed"), false);
  assert.equal(h.offers.length, 1);
  assert.deepEqual(h.errors, []);
});

test("a post waiting before Esc does not cause a new turn at settlement", async t => {
  const tick = clock(t);
  const h = await session(register);
  t.after(h.stop);
  h.start();
  h.request();
  h.client.receive(post(1, "held"));
  tick(5000);
  h.client.receive(post(2, "already waiting"));
  h.turn("aborted");
  h.settle(true);
  tick(60_000);
  assert.deepEqual(h.offers.map(o => o.options.triggerTurn), [false]);
});

test("a fresh addressed post after Esc and before settlement opens a new pickup window", async t => {
  const tick = clock(t);
  const h = await session(register);
  t.after(h.stop);
  const receive = seq => h.client.receive({ ...post(seq, "note " + seq), delivery_id: delivery.slice(0, -1) + seq });
  const accept = async rpc => { rpc.resolve({ accepted: rpc.ids }); await flush(); };
  h.start();
  h.request();
  receive(1);
  tick(5000);
  await accept(h.client.calls[0]);
  h.turn("aborted");
  receive(2);
  h.settle(true);
  tick(60_000);
  assert.equal(h.client.calls.length, 2);
  await accept(h.client.calls[1]);
  assert.deepEqual(h.offers.map(o => o.options.triggerTurn), [false, true]);
  h.start();
  h.request();
  h.turn("completed");
  assert.deepEqual([...ledger(h).delivered], [1, 2]);
});
