import assert from "node:assert/strict";
import test from "node:test";

import { createEventPosts } from "../src/event_posts.mjs";

/** A hub that answers each post with the next result of `answers`, or takes it. */
function hub(answers = []) {
  const calls = [];
  const waits = [];
  const client = {
    createThread: async ({ slug, title }) => { calls.push(["thread", slug, title]); return { id: `t${calls.length}` }; },
    httpJson: async (_method, path, { channel }) => { calls.push(["channel", path.split("/")[3], channel]); return { channel }; },
    postMessage: async (thread, message) => {
      calls.push(["post", thread, message.body]);
      const next = answers.shift();
      if (next) throw next;
      return { id: "m" };
    },
  };
  const post = createEventPosts(client, { sleep: async (ms) => { waits.push(ms); }, channelOf: async () => "infra" });
  const send = (event) => new Promise((done) => post({ ...event, done: (error, posted) => done(error?.message ?? posted) }));
  return { calls, waits, post, send, client };
}
const refusal = (status) => Object.assign(new Error(`status ${status}`), { status });

test("the first post of a run makes its thread, and the others are replies in their order", async () => {
  const { calls, send } = hub();
  const sent = [send({ run: "Run 7", title: "Check the fix", body: "one" }), send({ run: "Run 7", body: "two" }), send({ run: "other", thread: "t99", body: "three" })];
  const posted = { thread_id: "t1", path: "/channels#/c/infra/t/t1" };
  assert.deepEqual(await Promise.all(sent), [posted, posted, { thread_id: "t99", path: "/channels#/you/t/t99" }]);
  assert.deepEqual(calls.filter(([, thread]) => thread !== "t99"), [
    ["thread", "run-7", "Check the fix"], ["channel", "t1", "infra"], ["post", "t1", "one"], ["post", "t1", "two"],
  ]);
});

test("the hub gets the worker, the key and the kind of a post", async () => {
  const seen = [];
  const { client, send } = hub();
  client.postMessage = async (_thread, message) => { seen.push(message); };
  await send({ run: "r", body: "Found it", as: "scout", key: "r:1" });
  await send({ run: "r", body: "2/7 Check", kind: "progress" });
  assert.deepEqual(seen, [
    { kind: "message", body: "Found it", as: "scout", key: "r:1" },
    { kind: "progress", body: "2/7 Check", as: undefined, key: undefined },
  ]);
});

test("a post with a key is sent again after no answer, and one without a key is not", async () => {
  const lost = hub([new Error("no answer"), refusal(503)]);
  assert.equal((await lost.send({ run: "r", body: "one", key: "1" })).thread_id, "t1");
  assert.deepEqual([lost.waits, lost.calls.filter(([kind]) => kind === "post").length], [[1000, 4000], 3]);

  const once = hub([new Error("no answer")]);
  assert.equal(await once.send({ run: "r", body: "one" }), "no answer");
  assert.equal((await once.send({ run: "r", body: "two" })).thread_id, "t1", "one failure does not stop the run");
  assert.deepEqual(once.calls.filter(([kind]) => kind === "thread").length, 1);

  const refused = hub([refusal(403)]);
  assert.equal(await refused.send({ run: "r", body: "one", key: "1" }), "status 403");
  assert.deepEqual(refused.waits, []);
});

test("an event without a run or a text makes no thread, and a failed callback is told", async () => {
  const { calls, send, client } = hub();
  for (const event of [undefined, {}, { run: "r" }, { run: " ", body: "x" }, { run: "r", body: 7 }]) assert.match(await send(event), /needs "run" and "body"/);
  assert.deepEqual(calls, []);
  const errors = [];
  const post = createEventPosts(client, { channelOf: async () => null, onError: (error) => errors.push(error.message) });
  post({ run: "r", body: "x", done: () => { throw new Error("broken callback"); } });
  await new Promise((done) => post({ run: "r", body: "y", done }));
  assert.deepEqual(errors, ["broken callback"]);
});
