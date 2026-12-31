// The watches of a session with several windows: two windows on one session file, starts, crashes, a hub restart and an
// address that changes. An answer of the owner must reach the session that asked, once.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { startHub, until } from "./helpers/live_hub.mjs";

async function setup(t) {
  const hub = await startHub(t);
  const windows = [];
  const file = path.join(hub.dir, "session.jsonl");
  let marks = 0;
  const world = {
    hub, file,
    async open(options) {
      const window = await hub.window(file, options);
      windows.push(window);
      return window;
    },
    ask: (window, title) => window.call("publish", { title, fields: [{ label: "Go?", type: "confirm" }] }),
    /** The owner answers. The text of the answer is in no other answer. */
    async answer({ details: { artifact, revision } }, feedback) {
      const route = `/api/artifacts/${artifact.id}/answers`;
      const { server_rev: rev } = await hub.owner.httpJson("GET", route);
      await hub.owner.httpJson("POST", route, { expected_rev: rev, artifact_rev: revision.rev, answers: { go: true }, feedback });
    },
    has: (window, text) => window.texts().filter((said) => said.includes(text)).length,
    /** Each text reached one window, once. The hub sends its events in order, so a last message ends the wait. */
    async once(live, ...texts) {
      const mark = `mark ${marks += 1}`;
      for (const window of live) await hub.owner.send({ to: window.client.peer, text: mark });
      await until(mark, () => live.every((window) => world.has(window, mark)));
      for (const text of texts) {
        assert.equal(windows.reduce((sum, window) => sum + world.has(window, text), 0), 1, `${text}: ${JSON.stringify(windows.map((w) => [w.client.peer, w.texts()]))}`);
      }
    },
  };
  return world;
}

/** The answers to the registrations of this window take as long as the test wants, and its heartbeats go on. */
function holdAnswers({ client }) {
  const { register } = client;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let isHeld = false;
  client.register = async (...args) => {
    const answer = await register.apply(client, args);
    isHeld = true;
    await held;
    return answer;
  };
  return { isHeld: () => isHeld, release };
}

/** An older client registers with this address, when the hub sees no window there any more. */
async function takeAddress(hub, address) {
  let older;
  await until("the older client has the address", async () => {
    try {
      older = await hub.peer(address, undefined, "team");
      return true;
    } catch (err) {
      if (err.status !== 409) throw err; // The window can still come back.
      return false;
    }
  });
  return older;
}

test("the next window goes on with the watches of both windows that ended, and a second one takes none of them", async (t) => {
  const world = await setup(t);
  const [a, b] = [await world.open(), await world.open()];
  assert.notEqual(a.client.peer, b.client.peer);
  const [fromA, fromB] = [await world.ask(a, "Plan A"), await world.ask(b, "Plan B")];
  await world.answer(fromA, "early A");
  await until("A has it", () => world.has(a, "early A"));
  a.crash();
  await b.stop();
  await world.answer(fromA, "late A");
  await world.answer(fromB, "late B");

  const c = await world.open();
  await until("both", () => world.has(c, "late A") && world.has(c, "late B"));
  const d = await world.open();
  assert.deepEqual(new Set([c.client.peer, d.client.peer]), new Set([a.client.peer, b.client.peer]));
  await world.answer(fromA, "live A");
  await world.once([c, d], "early A", "late A", "late B", "live A");
  assert.equal(world.has(c, "live A"), 1);

  // The hub restarts, and both windows end. One start gets everything again.
  await world.hub.restart();
  await until("both are back", async () => (await world.hub.owner.listPeers()).filter((p) => p.status === "online").length >= 2);
  await until("both listen", () => [c, d].every((w) => w.listens()));
  await world.answer(fromB, "after the restart");
  await world.once([c, d], "after the restart");
  c.crash();
  await d.stop();
  await world.answer(fromA, "last A");
  await world.answer(fromB, "last B");
  const e = await world.open();
  await until("both", () => world.has(e, "last A") && world.has(e, "last B"));
  await world.once([e], "early A", "late A", "late B", "live A", "after the restart", "last A", "last B");
});

for (const end of ["crash", "stop"]) {
  test(`one of the windows that run goes on with the questions of a window that ended with ${end}`, async (t) => {
    const world = await setup(t);
    const [a, b, c] = [await world.open(), await world.open(), await world.open()];
    const page = await world.ask(a, "Plan");
    await a[end]();
    await until("a window has the watch", () => b.watches().length + c.watches().length === 1);
    await world.answer(page, "after the end");
    await until("the answer", () => world.has(b, "after the end") || world.has(c, "after the end"));
    await world.once([b, c], "after the end");
  });
}

test("an answer that a window saved and did not show reaches the next window", async (t) => {
  const world = await setup(t);
  const [a, b] = [await world.open({ deaf: true }), await world.open()];
  const page = await world.ask(a, "Plan");
  await world.answer(page, "saved only");
  await until("the answer is in the file", () => fs.readFileSync(world.file, "utf8").includes("saved only"));
  a.crash();
  await b.stop();
  const c = await world.open();
  await until("the answer", () => world.has(c, "saved only"));
  await c.stop();
  const [d, e] = [await world.open(), await world.open()];
  await world.once([d, e], "saved only");
});

test("a window that slept gets its address back, without what another window did in the meantime", async (t) => {
  const world = await setup(t);
  const wire = await world.hub.wire();
  const a = await world.open({ url: wire.url });
  const { peer } = a.client;
  const before = await world.ask(a, "Before");
  wire.cut();
  const b = await world.open();
  assert.equal(b.client.peer, peer, "the hub saw no window for its time");
  await world.hub.owner.send({ to: peer, text: "for the session" });
  await world.answer(before, "in the meantime");
  await until("b has both", () => world.has(b, "for the session") && world.has(b, "in the meantime"));
  const during = await world.ask(b, "During");
  await b.stop();
  await wire.mend();
  await until("a is back", () => a.listens());
  assert.equal(a.client.peer, peer);
  await world.answer(before, "later 1");
  await world.answer(during, "later 2");
  await until("a has both", () => world.has(a, "later 1") && world.has(a, "later 2"));
  await world.once([a], "for the session", "in the meantime", "later 1", "later 2");
});

test("a window that slept listens to nothing until it knows what the hub said", async (t) => {
  const world = await setup(t);
  const wire = await world.hub.wire();
  const [a, b] = [await world.open({ url: wire.url }), await world.open()];
  const page = await world.ask(a, "Plan");
  wire.cut();
  await until("b has the watch", () => b.watches().length === 1);
  // The hub gives the address to this window again, and the answer gets lost.
  const register = a.client.register;
  let lost = 0;
  a.client.register = async (...args) => {
    await register.apply(a.client, args);
    lost += 1;
    throw new Error("the answer got lost");
  };
  await wire.mend();
  await until("the hub gave the address two times", () => lost >= 2);
  assert.deepEqual(a.watches(), [], "the watch is with b now");
  await world.answer(page, "answer 1");
  await until("b has it", () => world.has(b, "answer 1"));
  a.client.register = register;
  await until("a is back", () => a.listens());
  await world.answer(page, "answer 2");
  await world.once([a, b], "answer 1", "answer 2");
});

// A window that runs goes on with the work of one that ended, and one request of that fails.
const FAILURES = [
  ...[500, 429, 401, 403, 404, "lost"].map((fault) => ["/api/peers/register", fault, 1]),
  ["/api/peers/register", { late: 502 }, 2], ["/api/me", 500, 1], ["/api/wait", 500, 1], ["/api/events", 500, 2],
  ["the record take", null, 2], ["the record add", null, 2],
];

test("a window that runs listens again after each request or record that fails, and says it once", async (t) => {
  const world = await setup(t);
  const way = await world.hub.proxy();
  const a = await world.open({ url: way.url });
  for (const [what, fault, times] of FAILURES) {
    const name = `${what} ${fault?.late ?? fault ?? ""}`;
    const b = await world.open();
    const page = await world.ask(b, name);
    let failed = 0;
    let isJoining = false; // The first registration after the end of b.
    way.fault = (method, url) => {
      const { pathname } = new URL(url, way.url);
      isJoining ||= pathname === "/api/peers/register";
      if (!isJoining || pathname !== what || failed >= times) return null;
      failed += 1;
      return fault;
    };
    a.refuseRecords(({ op }) => isJoining && what === `the record ${op}` && failed < times && Boolean(failed += 1));
    a.errors.length = 0;
    await b.stop();
    await until(`${name}: a listens`, () => failed === times && a.listens() && a.watches().some(({ artifact_id: id }) => id === page.details.artifact.id));
    await world.answer(page, name);
    await until(`${name}: the answer`, () => world.has(a, name));
    await world.once([a], name);
    assert.equal(new Set(a.errors).size, a.errors.length, `${name}: ${a.errors}`);
  }
});

for (const seed of [2, 3]) {
  test(`each window that runs hears its messages after a hub that failed at random requests (${seed})`, async (t) => {
    const world = await setup(t);
    const way = await world.hub.proxy();
    let state = seed;
    const random = (n) => { state = (state * 48271) % 2147483647; return state % n; };
    let requests = 0;
    way.fault = () => {
      requests += 1;
      return [500, 429, 401, "lost", { late: 502 }, { late: 500 }, null, null, null, null, null, null][random(12)];
    };
    const live = [];
    for (let step = 0; step < 10; step += 1) {
      const move = live.length ? random(5) : 0;
      if (move <= 1 && live.length < 3) live.push(await world.open({ url: way.url, wait: false }));
      else if (move === 2) await live.splice(random(live.length), 1)[0].stop();
      else if (move === 3) live.splice(random(live.length), 1)[0].crash();
      else if (step === 5) await world.hub.restart();
      const goal = requests + 4 * live.length;
      await until("the windows asked the hub", () => requests >= goal, 30_000);
      const listener = live.find((window) => window.listens());
      if (listener) await world.hub.owner.send({ to: listener.client.peer, text: `during ${step}` });
    }
    way.fault = () => null;
    if (!live.length) live.push(await world.open({ url: way.url, wait: false }));
    await until("each window listens", () => live.every((window) => window.listens()), 60_000);
    assert.equal(new Set(live.map((window) => window.client.peer)).size, live.length, "one window for each address");
    await world.once(live);
  });
}

test("the first window of this version goes on with the watches of an older client that still runs", async (t) => {
  const world = await setup(t);
  // The older client says no session to the hub, and its records have no address.
  await world.hub.peer("old@desk", undefined, "team");
  const publisher = await world.hub.session("publisher@desk", { principal: "team" });
  const page = await world.ask(publisher, "Plan");
  await publisher.stop();
  const { id, thread_id } = page.details.artifact;
  const record = (key, target, auto = false) => JSON.stringify({ type: "custom", customType: "postbox-subscription", id: key,
    data: { op: "add", sessionId: "session", key, target, since: 0, once: false, auto } }) + "\n";
  fs.writeFileSync(world.file, record("auto-peer:old@desk", { kind: "peer", peer: "old@desk" }, true) + record("old", { kind: "artifact", artifact_id: id, thread_id }));

  const a = await world.open();
  assert.notEqual(a.client.peer, "old@desk", "the older client has it");
  assert.equal(a.watches().length, 1);
  const b = await world.open();
  assert.deepEqual(b.watches(), [], "one window has the watch");
  await world.answer(page, "early");
  await world.once([a, b], "early");
  assert.equal(world.has(a, "early"), 1);
  await a.stop();
  await until("b has the watch", () => b.watches().length === 1);
  await world.answer(page, "late");
  await world.once([b], "early", "late");
});

test("an answer that an older client showed after a step back does not come again", async (t) => {
  const world = await setup(t);
  const a = await world.open();
  const page = await world.ask(a, "Plan");
  await a.stop();
  await world.answer(page, "shown by the older client");
  const { event } = await world.hub.owner.httpJson("GET", `/api/wait?artifact_id=${page.details.artifact.id}&since=0&timeout_ms=1000&kind=form_answered`);
  // The older client gets another address, and its records do not say which one.
  const records = [
    { op: "add", key: "auto-peer:old@desk", target: { kind: "peer", peer: "old@desk" }, since: 0, once: false, auto: true },
    { op: "pending", key: `auto-artifact:${page.details.artifact.id}`, seq: event.seq, id: "wake", event },
    { op: "delivered", seq: event.seq, id: "wake", epoch: 0 },
  ];
  for (const data of records) fs.appendFileSync(world.file, JSON.stringify({ type: "custom", customType: "postbox-subscription", id: data.op, data: { sessionId: "session", ...data } }) + "\n");
  await world.answer(page, "after that");
  const b = await world.open();
  assert.equal(b.client.peer, a.client.peer);
  await until("the last answer", () => world.has(b, "after that"));
  await world.once([b], "after that");
  assert.equal(world.has(b, "shown by the older client"), 0);
});

test("a claim waits until the window that goes on with the work of its address has the answer of the hub", async (t) => {
  const world = await setup(t);
  const [wire, way] = [await world.hub.wire(), await world.hub.proxy()];
  const a = await world.open({ url: wire.url });
  const page = await world.ask(a, "Plan");
  const b = await world.open({ url: way.url });
  const answers = holdAnswers(b);
  wire.cut();
  await until("the hub gave the work to b", answers.isHeld);
  let beats = 0;
  way.fault = (_method, url) => { beats += Number(url.startsWith("/api/peers/heartbeat")); return null; };
  await until("heartbeats of b", () => beats >= 2);
  let asked = 0;
  const claim = a.client.register;
  a.client.register = (...args) => { asked += 1; return claim.apply(a.client, args); };
  await wire.mend();
  await until("a asked", () => asked >= 1);
  await until("the hub had time for the claim of a", () => beats >= 5);
  assert.equal(a.listens(), false, "its address is in doubt");
  answers.release();
  await until("both listen", () => a.listens() && b.listens());
  await world.answer(page, "one answer");
  await world.once([a, b], "one answer");
  assert.equal(world.has(b, "one answer"), 1);
});

test("a window hears the answer to a question that it asked after another window took the ones before", async (t) => {
  const world = await setup(t);
  const way = await world.hub.proxy();
  const [a, b] = [await world.open({ url: way.url }), await world.open()];
  const { peer } = a.client;
  const first = await world.ask(a, "First");
  // Its stream and its heartbeats do not reach the hub, and its other requests do.
  way.fault = (_method, url) => /^\/api\/(events|peers)/.test(url) ? 503 : null;
  way.drop();
  await until("b has the first question", () => b.watches().length === 1);
  const second = await world.ask(a, "Second");
  assert.equal(second.error, false, second.text);
  way.fault = () => null;
  await until("a is back", () => a.listens());
  assert.equal(a.client.peer, peer);
  await world.answer(first, "answer to the first");
  await world.answer(second, "answer to the second");
  await until("both answers", () => world.has(b, "answer to the first") && world.has(a, "answer to the second"));
  await world.once([a, b], "answer to the first", "answer to the second");

  await a.stop();
  await b.stop();
  await world.answer(first, "last to the first");
  await world.answer(second, "last to the second");
  const c = await world.open();
  await until("both answers", () => world.has(c, "last to the first") && world.has(c, "last to the second"));
  await world.once([c], "answer to the first", "answer to the second", "last to the first", "last to the second");
});

for (const end of ["sleep", "stop"]) test(`the questions of a session go on when an older client takes its address after a ${end}`, async (t) => {
  const world = await setup(t);
  const wire = await world.hub.wire();
  const a = await world.open({ url: wire.url });
  const { peer } = a.client;
  const page = await world.ask(a, "Plan");
  await world.answer(page, "answer 1");
  await until("a has it", () => world.has(a, "answer 1"));
  if (end === "stop") await a.stop();
  else wire.cut();
  const older = await takeAddress(world.hub, peer);
  await world.hub.owner.send({ to: peer, text: "for the older client" });
  await world.answer(page, "answer 2");
  if (end === "sleep") await wire.mend();
  const b = end === "stop" ? await world.open() : a;
  await until("another address", () => b.client.peer !== peer && b.listens());
  assert.deepEqual(await older.inbox(), ["for the older client"]);
  await world.answer(page, "answer 3");
  await until("the last answer", () => world.has(b, "answer 3"));
  await world.once([b], "answer 1", "answer 2", "answer 3");

  // The older client ends. A window that starts then takes no question a second time.
  await older.disconnect();
  const c = await world.open();
  await world.answer(page, "answer 4");
  await until("the last answer", () => world.has(b, "answer 4"));
  await world.once([b, c], "answer 1", "answer 2", "answer 3", "answer 4");
  assert.deepEqual([b, c].map((window) => window.watches().length), [1, 0]);
});

test("a window that runs goes on with the questions at an address that an older client took, after its next registration", async (t) => {
  const world = await setup(t);
  const way = await world.hub.proxy();
  // It read the session file before the other window had its address.
  const b = await world.open({ url: way.url });
  const a = await world.open();
  const page = await world.ask(a, "Plan");
  way.fault = (_method, url) => url.startsWith("/api/peers/heartbeat") ? 503 : null;
  await a.stop();
  await takeAddress(world.hub, a.client.peer);
  let refused = 0;
  way.fault = (_method, url) => url.startsWith("/api/peers/heartbeat") && !refused && (refused += 1) ? 409 : null;
  await until("b has the watch", () => b.watches().length === 1);
  await world.answer(page, "the answer");
  await until("the answer", () => world.has(b, "the answer"));
  await world.once([b], "the answer");
});

test("a window that slept waits for the window that goes on with its questions, also when an older client had its address", async (t) => {
  const world = await setup(t);
  const [wire, way] = [await world.hub.wire(), await world.hub.proxy()];
  const [a, b, c] = [await world.open({ url: wire.url }), await world.open({ url: way.url }), await world.open({ url: way.url })];
  const { peer } = a.client;
  const page = await world.ask(a, "Plan");
  await until("no window can come back from the hub start", async () => (await world.hub.owner.httpJson("GET", "/api/admin/status")).uptime_secs > 35, 60_000);
  // The others do not hear that a sleeps before the older client was there.
  way.fault = (_method, url) => url.startsWith("/api/peers/heartbeat") ? 503 : null;
  wire.cut();
  await (await takeAddress(world.hub, peer)).disconnect();
  await c.stop();
  const answers = holdAnswers(b);
  let beats = 0;
  way.fault = (_method, url) => { beats += Number(url.startsWith("/api/peers/heartbeat")); return null; };
  await until("the hub gave the work to b", answers.isHeld);
  let asked = 0;
  const { register } = a.client;
  a.client.register = (...args) => { asked += 1; return register.apply(a.client, args); };
  await wire.mend();
  await until("a asked", () => asked >= 1);
  const goal = beats + 3;
  await until("the hub had time for the claim of a", () => beats >= goal);
  assert.equal(a.listens(), false, "its questions are in doubt");
  answers.release();
  await until("both listen", () => a.listens() && b.listens());
  assert.equal(a.client.peer, peer);
  await world.answer(page, "one answer");
  await world.once([a, b], "one answer");
});

test("a window that slept gets another address, and its watches stay with the window that has them now", async (t) => {
  const world = await setup(t);
  const wire = await world.hub.wire();
  const a = await world.open({ url: wire.url });
  const b = await world.open();
  const page = await world.ask(a, "Plan");
  await world.hub.owner.send({ to: b.client.peer, text: "for b" });
  await until("b has it", () => world.has(b, "for b"));
  wire.cut();
  const c = await world.open();
  assert.equal(c.client.peer, a.client.peer);
  await b.stop();
  await world.answer(page, "answer 1");
  await wire.mend();
  await until("a has the address of b", () => a.client.peer === b.client.peer && a.listens());
  await world.answer(page, "answer 2");
  await world.once([a, c], "for b", "answer 1", "answer 2");
});
