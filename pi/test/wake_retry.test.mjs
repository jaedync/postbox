import assert from "node:assert/strict";
import test from "node:test";
import register from "../src/index.mjs";
import { direct, flush, post, session } from "../../formal/pi-wake-ledger/session.mjs";

async function open(t, host) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const h = await session(register, { host });
  t.after(h.stop);
  return { h, tick: ms => t.mock.timers.tick(ms) };
}

for (const fault of ["throw", "reject", "prepare"]) {
  test("persistent " + fault + " failures back off, cap the delay, and warn once per streak", async t => {
    const times = [];
    let fail = true;
    const { h, tick } = await open(t, ({ api, state }) => {
      const send = api.sendMessage;
      api.sendMessage = (message, options) => {
        times.push(Date.now() - 1_000_000);
        if (!fail) return send(message, options);
        if (fault === "throw") throw new Error("refused");
        if (fault === "reject") return Promise.reject(new Error("refused"));
        state.active = true;
        queueMicrotask(() => { state.active = false; });
      };
    });
    h.client.receive(direct(1, "first"));
    const advance = async steps => {
      for (let i = 0; i < steps; i++) { await flush(); tick(250); }
      await flush();
    };
    await advance(40);
    assert.deepEqual(times, [0, 250, 750, 1750, 3750, 7750]);
    assert.equal(h.errors.length, 1);
    await advance(330);
    assert.deepEqual(times.slice(-4), [15750, 31750, 61750, 91750]);
    assert.equal(h.errors.length, 1);
    fail = false;
    await advance(117);
    assert.equal(h.history.length, 1);
    h.start(); h.request(); h.turn("completed"); h.settle(false);
    fail = true;
    h.client.receive(direct(2, "second"));
    await advance(1);
    assert.equal(h.errors.length, 2);
    assert.equal(times.at(-1) - times.at(-2), 250);
  });
}

test("a trailing Keep failure preserves the trigger for the preceding Wake", async t => {
  let rejectKeep, attempts = 0;
  const { h, tick } = await open(t, ({ api, offers }) => {
    const send = api.sendMessage;
    api.sendMessage = (message, options) => {
      if (message.details.seq === 2 && ++attempts <= 2) {
        offers.push({ message, options });
        if (attempts === 1) return new Promise((_, reject) => { rejectKeep = reject; });
        throw new Error("last send failed");
      }
      return send(message, options);
    };
  });
  h.start(); h.request();
  h.client.receive(direct(2, "keep"));
  h.turn("aborted"); h.settle(true);
  // The later Wake enters held before the asynchronous Keep failure.
  h.state.compact = true;
  h.client.receive(direct(3, "wake"));
  rejectKeep(new Error("append failed"));
  await flush();
  h.state.compact = false;
  tick(250); tick(250);
  assert.deepEqual(h.offers.map(o => [o.message.details.seq, o.options.triggerTurn]),
    [[2, false], [3, false], [2, true], [2, true]]);
  assert.deepEqual(h.history.map(m => m.details.seq), [3, 2]);
});

test("an always-idle adapter does not resend an accepted forum wake after 30 seconds", async t => {
  const { h, tick } = await open(t, ({ ctx }) => { ctx.isIdle = () => true; });
  h.client.receive(post(1, "first"));
  tick(5000); tick(30_000);
  assert.equal(h.offers.length, 1);
  assert.deepEqual(h.errors, []);
});
