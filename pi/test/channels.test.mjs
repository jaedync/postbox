import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { channelNameFrom, createWorkReporter, placeThread, readProjectChannel } from "../src/channels.mjs";
import { createMailbox } from "../src/mailbox.mjs";

const failure = (status) => Object.assign(new Error("HTTP " + status), { status });

function fakeClient(answer = () => ({})) {
  const calls = [];
  return { calls, httpJson: async (method, path, body) => { calls.push([method, path, body]); return answer(method, path, body); } };
}

/** The reports do not hold a run, so the test lets their requests finish. */
const settled = () => new Promise((done) => setImmediate(done));

test("a channel name comes from a project name, and other text has none", () => {
  assert.equal(channelNameFrom("Pi Extras"), "pi-extras");
  assert.equal(channelNameFrom("#kiln"), "kiln");
  assert.equal(channelNameFrom("../etc"), null);
  assert.equal(channelNameFrom("x".repeat(41)), null);
  assert.equal(channelNameFrom(undefined), null);
});

test("each worktree of a project has the channel of the project, and a folder without git has none", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "postbox-channel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "My-Project");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("worktree", "add", "-q", join(root, "other-name"));
  assert.equal(await readProjectChannel(repo, {}), "my-project");
  assert.equal(await readProjectChannel(join(root, "other-name"), {}), "my-project");
  assert.equal(await readProjectChannel(root, {}), null);
  assert.equal(await readProjectChannel(root, { POSTBOX_CHANNEL: "infra" }), "infra");
});

test("a new thread goes to its channel, and an unknown channel leaves it in general", async () => {
  const client = fakeClient((_, path) => { if (path.includes("/t2/")) throw failure(404); });
  assert.equal(await placeThread(client, "t1", "kiln"), " in #kiln");
  assert.deepEqual(client.calls[0], ["PUT", "/api/threads/t1/channel", { channel: "kiln" }]);
  assert.equal(await placeThread(client, "t2", "kiln"), ". The hub has no channel #kiln, so the thread is in general");
  assert.equal(await placeThread(client, "t3", null), "");
  const nearest = { httpJson: async () => ({ thread_id: "t5", channel: "engine" }) };
  assert.equal(await placeThread(nearest, "t5", "engine-core"), " in #engine", "the hub names the channel that it took");
  // The thread exists already, so a failure must not look like a failed call.
  assert.match(await placeThread(fakeClient(() => { throw failure(500); }), "t4", "kiln"), /did not take the channel \(500\)/);
});

test("a session reports work at its start, again during a long run, and its end", async () => {
  const client = fakeClient();
  let now = 1000;
  const work = createWorkReporter(client, { now: () => now, channelOf: async () => "kiln", onError: assert.fail });
  const ctx = { cwd: "/x", sessionManager: { getSessionName: () => "Fix the lease" } };
  work.start(ctx);
  await settled();
  work.turn(ctx);
  await settled();
  assert.deepEqual(client.calls.map(([, , body]) => body), [{ state: "working", note: "Fix the lease", channel: "kiln" }]);
  now += 61_000;
  work.turn(ctx);
  await settled();
  assert.equal(client.calls.length, 2, "a long run says that it still works");
  work.settle(ctx);
  await settled();
  assert.deepEqual(client.calls.at(-1), ["PUT", "/api/me/work", { state: "idle", channel: "kiln" }]);
});

test("a long session name fits the hub, and a slow start does not come after the end", async () => {
  const seen = [];
  const slow = Promise.withResolvers();
  const client = { httpJson: async (_method, _path, body) => { if (body.state === "working") await slow.promise; seen.push(body); } };
  const work = createWorkReporter(client, { channelOf: async () => null, onError: assert.fail });
  const ctx = { sessionManager: { getSessionName: () => "é".repeat(200) } };
  work.start(ctx);
  work.settle(ctx);
  await settled();
  assert.deepEqual(seen, [], "the end waits for the start");
  slow.resolve();
  await settled();
  assert.deepEqual(seen.map((body) => body.state), ["working", "idle"]);
  assert.equal([...seen[0].note].length, 140);
});

test("a hub that takes no reports from this session gets one request and then none", async () => {
  // 404 and 405: a hub without channels. 401 and 403: a session without the token of an agent.
  for (const status of [404, 405, 401, 403]) {
    const client = fakeClient(() => { throw failure(status); });
    const work = createWorkReporter(client, { channelOf: async () => null, onError: assert.fail });
    for (const step of [work.start, work.settle, work.start]) {
      step({});
      await settled();
    }
    assert.equal(client.calls.length, 1, String(status));
  }
});

test("a report that fails goes to the error handler, and the next one goes out", async () => {
  const errors = [];
  let status = 503;
  const client = fakeClient(() => { if (status) throw failure(status); });
  const work = createWorkReporter(client, { channelOf: async () => null, onError: (error) => errors.push(error.status) });
  work.start({});
  await settled();
  status = 0;
  work.settle({});
  await settled();
  assert.deepEqual([errors, client.calls.length], [[503], 2]);
});

test("the agent reads who has its post and who does not", async () => {
  const id = "01a28000-0000-7000-8000-000000000001";
  let answer = {};
  const client = Object.assign(fakeClient(), {
    baseUrl: "http://hub", getThread: async () => ({ id, title: "Lease" }), postMessage: async () => ({ id: "m1", ...answer }),
    listPeers: async () => ["otto", "mira"].map((name) => ({ address: `${name}@desk`, status: "online" })),
  });
  const post = async (...names) => (await createMailbox(client).send({ to: [id, ...names], text: "Please review" })).text;
  assert.equal(await post(), 'Posted on "Lease".');
  assert.match(await post("otto"), /Nobody was woken: this Postbox server is too old/);
  answer = {
    notified: [{ notify_peer: "otto@desk", delivery_id: "d1" }],
    not_woken: [{ name: "mira", reason: "away" }, { name: "max", reason: "limit" }, { name: "new", reason: "a later reason" }],
  };
  assert.match(await post("otto", "mira"), / Woke otto@desk\. Not woken: mira \(it does not listen now\), max \(this thread has used .*\), new \(a later reason\)\.$/);
});
