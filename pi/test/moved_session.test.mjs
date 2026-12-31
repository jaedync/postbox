// A session file that moves, a machine that gets another host name, and a copy of a file. The session keeps its address, its
// messages and the answers of the owner. A copy gets none of them, and its agent hears why.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { startHub, until } from "./helpers/live_hub.mjs";

const NOTICE = "Nothing shows that this session file is the original";
const LEFT = "gave this session the address";

async function setup(t) {
  const hub = await startHub(t);
  const { hostname } = os;
  t.after(() => { os.hostname = hostname; });
  let marks = 0;
  const world = {
    hub,
    file: path.join(hub.dir, "session.jsonl"),
    named: (name) => { os.hostname = () => name; },
    ask: (window, title) => window.call("publish", { title, fields: [{ label: "Go?", type: "confirm" }] }),
    async answer({ details: { artifact, revision } }, feedback) {
      const route = `/api/artifacts/${artifact.id}/answers`;
      const { server_rev: rev } = await hub.owner.httpJson("GET", route);
      await hub.owner.httpJson("POST", route, { expected_rev: rev, artifact_rev: revision.rev, answers: { go: true }, feedback });
    },
    has: (window, text) => window.texts().filter((said) => said.includes(text)).length,
    /** The hub sends its events in order, so what reached a window before this message is all of it. */
    async settled(...windows) {
      const mark = `mark ${marks += 1}`;
      for (const { client } of windows) await hub.owner.send({ to: client.peer, text: mark });
      await until(mark, () => windows.every((window) => world.has(window, mark)));
    },
  };
  return world;
}

const MOVES = {
  "its file moves": (world, file) => {
    const to = path.join(world.hub.dir, "elsewhere", "renamed.jsonl");
    fs.mkdirSync(path.dirname(to));
    fs.renameSync(file, to);
    return to;
  },
  "the machine gets another host name": (world, file) => { world.named("cafe.lan"); return file; },
  "both change": (world, file) => { world.named("cafe.lan"); return MOVES["its file moves"](world, file); },
};
for (const [what, move] of Object.entries(MOVES)) {
  for (const end of ["stop", "crash"]) test(`a session keeps its address and its questions when ${what} after a ${end}`, async (t) => {
    const world = await setup(t);
    world.named("desk.local");
    const a = await world.hub.window(world.file);
    const { peer } = a.client;
    const page = await world.ask(a, "Plan");
    await a[end]();
    await world.hub.owner.send({ to: peer, text: "while it was away" });
    await world.answer(page, "answer 1");
    const file = move(world, world.file);

    const b = await world.hub.window(file);
    assert.equal(b.client.peer, peer);
    await world.answer(page, "answer 2");
    await until("the last answer", () => world.has(b, "answer 2"));
    await world.settled(b);
    assert.deepEqual(["while it was away", "answer 1", "answer 2", NOTICE].map((text) => world.has(b, text)), [1, 1, 1, 0]);

    // The next start is at the new place, and the one after that has the first name again.
    for (const name of ["cafe.lan", "desk.local"]) {
      await b.stop();
      world.named(name);
      const next = await world.hub.window(file);
      assert.equal(next.client.peer, peer, name);
      await world.settled(next);
      assert.deepEqual([next.watches().length, world.has(next, "answer"), world.has(next, NOTICE)], [1, 0, 0]);
      await next.stop();
    }
  });
}

test("a copy gets no address, message or answer of its original, also when it starts first or the original moved", async (t) => {
  const world = await setup(t);
  const { hub, file } = world;
  const a = await hub.window(file);
  const { peer } = a.client;
  const page = await world.ask(a, "Plan");
  await a.stop();
  await hub.owner.send({ to: peer, text: "for the original" });
  await world.answer(page, "answer 1");
  const [copy, moved] = ["copy.jsonl", "moved.jsonl"].map((name) => path.join(hub.dir, name));
  fs.copyFileSync(file, copy);
  fs.renameSync(file, moved);

  const b = await hub.window(copy);
  assert.notEqual(b.client.peer, peer);
  assert.equal(world.has(b, NOTICE), 1, "its agent hears that no answer comes");
  assert.equal(world.has(b, peer), 1, "and which address has them");
  const c = await hub.window(moved);
  assert.equal(c.client.peer, peer);
  await until("the original has both", () => world.has(c, "for the original") && world.has(c, "answer 1"));

  // A copy at the first place of the original, made after the original started at its new place.
  fs.copyFileSync(moved, file);
  const d = await hub.window(file);
  assert.equal(new Set([b, c, d].map(({ client }) => client.peer)).size, 3);
  await c.stop();
  await world.answer(page, "answer 2");
  await world.settled(b, d);
  assert.deepEqual([b, d].map((w) => [w.watches().length, world.has(w, "for the original"), world.has(w, "answer 1") + world.has(w, "answer 2")]), [[0, 0, 0], [0, 0, 0]]);

  // Each copy is a session of its own from now on, and it hears the notice one time.
  const { peer: own } = d.client;
  await d.stop();
  const again = await hub.window(file);
  assert.deepEqual([again.client.peer, world.has(again, NOTICE)], [own, 0]);
  const last = await hub.window(moved);
  assert.equal(last.client.peer, peer);
  await until("the last answer", () => world.has(last, "answer 2"));
  await world.settled(last, again);
  assert.deepEqual([world.has(last, "answer 1"), world.has(last, "answer 2"), world.has(again, "answer 2")], [0, 1, 0]);
});

/** A copy of the file of a session that has an address. */
async function copied(t) {
  const world = await setup(t);
  const { peer } = (await world.hub.window(world.file)).client;
  const copy = path.join(world.hub.dir, "copy.jsonl");
  fs.copyFileSync(world.file, copy);
  return { ...world, copy, peer };
}

test("the agent of a copy hears about the original one time, also when it was busy at the start", async (t) => {
  const { hub, copy, peer, has, settled } = await copied(t);
  const busy = await hub.window(copy, { deaf: true });
  assert.deepEqual([has(busy, NOTICE), busy.errors], [0, ["the agent is busy"]]);
  busy.wake();
  await settled(busy); // Its agent reads a message and ends its run.
  await until("the notice", () => has(busy, NOTICE));
  await settled(busy);
  assert.deepEqual([has(busy, NOTICE), has(busy, peer)], [1, 1]);
  await busy.stop();
  const next = await hub.window(copy);
  await settled(next);
  assert.equal(has(next, NOTICE), 0);
});

test("the next start of a copy tells what a busy agent did not hear", async (t) => {
  const { hub, copy, peer, has, settled } = await copied(t);
  const busy = await hub.window(copy, { deaf: true });
  await busy.stop();
  const next = await hub.window(copy);
  assert.deepEqual([next.client.peer, has(next, NOTICE), has(next, peer)], [busy.client.peer, 1, 1]);
  await next.stop();
  const last = await hub.window(copy);
  await settled(last);
  assert.equal(has(last, NOTICE), 0);
});

const COPIES = {
  "a copy": copied,
  "a copy on a disk that saves no birth of a file": async (t) => {
    const { statSync } = fs;
    const use = (stat) => { fs.statSync = stat; syncBuiltinESMExports(); };
    t.after(() => use(statSync));
    use((...args) => {
      const stats = statSync(...args);
      return stats && Object.assign(stats, { birthtimeNs: 0n });
    });
    return copied(t);
  },
  "a copy where its original was before it moved": async (t) => {
    const world = await setup(t);
    const first = await world.hub.window(world.file);
    await first.stop();
    const moved = path.join(world.hub.dir, "moved.jsonl");
    fs.renameSync(world.file, moved);
    const { peer } = (await world.hub.window(moved)).client;
    fs.copyFileSync(moved, world.file);
    return { ...world, copy: world.file, peer };
  },
};
for (const [what, make] of Object.entries(COPIES)) {
  test(`${what} hears about the original when its first start ends after any number of records`, async (t) => {
    const world = await make(t);
    const file = world.copy;
    const before = fs.readFileSync(file, "utf8");
    const said = [];
    for (let count = 0, wasFull = true; wasFull; count += 1) {
      fs.writeFileSync(file, before);
      let left = count;
      wasFull = false;
      const refuse = () => { left -= 1; wasFull ||= left < 0; return left < 0; };
      const busy = await world.hub.window(file, { deaf: true, refuse, wait: false });
      await until("the end of the start", () => busy.errors.length);
      busy.refuseRecords(() => true);
      await busy.stop();
      const next = await world.hub.window(file);
      await world.settled(next);
      said.push([count, next.client.peer === world.peer, world.has(next, NOTICE), world.has(next, world.peer)]);
      await next.stop();
    }
    assert.deepEqual(said, said.map((_, count) => [count, false, 1, 1]));
    assert.ok(said.length > 2, "the start saves more than one record");
  });
}

test("the first record of a session has its address, because a hub with a new database asks the session for it", async (t) => {
  const { hub, file } = await setup(t);
  fs.writeFileSync(file, ""); // Pi makes the file before the session gets its address.
  const { client } = await hub.window(file);
  const [first] = fs.readFileSync(file, "utf8").split("\n");
  assert.equal(JSON.parse(first).data.target?.peer, client.peer);
});

test("of two windows of a copy, one agent hears about the original", async (t) => {
  const { hub, copy, has, settled } = await copied(t);
  const busy = await hub.window(copy, { deaf: true });
  const other = await hub.window(copy);
  assert.equal(has(other, NOTICE), 1);
  busy.wake();
  await settled(busy, other);
  await settled(busy, other);
  assert.deepEqual([has(busy, NOTICE), has(other, NOTICE)], [0, 1]);
});

test("the agent of a copy with a name that the user chose hears nothing", async (t) => {
  const { hub, copy, has, settled } = await copied(t);
  const named = await hub.window(copy, { peer: "chosen@desk" });
  await settled(named);
  await settled(named);
  assert.deepEqual([named.client.peer, has(named, NOTICE)], ["chosen@desk", 0]);
});

for (const oldest of [false, true]) test(`a session that got another address from an earlier version, after a move and a step back, keeps it and hears about the first one${oldest ? ", also after a still older version" : ""}`, async (t) => {
  const world = await setup(t);
  const { hub, file } = world;
  const a = await hub.window(file);
  const { peer } = a.client;
  await world.ask(a, "Plan");
  await a.stop();
  const moved = path.join(hub.dir, "moved.jsonl");
  fs.renameSync(file, moved);
  // That version makes the key from the place, whatever the file says, and saves no place.
  const before = fs.readFileSync(moved, "utf8");
  fs.writeFileSync(moved, "");
  const older = await hub.window(moved);
  const { peer: other } = older.client;
  assert.notEqual(other, peer);
  const page = await world.ask(older, "Next plan");
  await older.stop();
  const its = fs.readFileSync(moved, "utf8").split("\n").filter((line) => !line.includes('"op":"place"'));
  fs.writeFileSync(moved, before + its.join("\n"));
  // The records of a client from before the session keys say no session.
  const old = "pi-old-1111@desk";
  if (oldest) fs.appendFileSync(moved, JSON.stringify({ type: "custom", customType: "postbox-subscription", id: "old",
    data: { op: "add", sessionId: "session", key: `auto-peer:${old}`, target: { kind: "peer", peer: old }, since: 0, once: false, auto: true } }) + "\n");

  const b = await hub.window(moved);
  assert.equal(b.client.peer, other);
  await world.answer(page, "answer 1");
  await until("the answer", () => world.has(b, "answer 1"));
  assert.deepEqual([LEFT, peer, NOTICE, old].map((text) => world.has(b, text)), [1, 1, 0, 0]);
  await b.stop();
  const c = await hub.window(moved);
  await world.settled(c);
  assert.deepEqual([c.client.peer, c.watches().length, world.has(c, LEFT)], [other, 1, 0]);
});

test("a file that goes to another machine and back has its first address again, and its agent hears what stays there", async (t) => {
  const world = await setup(t);
  const { hub, file } = world;
  world.named("desk.local");
  const a = await hub.window(file);
  const { peer } = a.client;
  const page = await world.ask(a, "Plan");
  await a.stop();
  await world.answer(page, "answer 1");
  const there = path.join(hub.dir, "there.jsonl");
  fs.copyFileSync(file, there);
  world.named("lap.local");
  const b = await hub.window(there);
  assert.notEqual(b.client.peer, peer);
  const other = await world.ask(b, "Other plan");
  await b.stop();
  await world.answer(other, "answer 2");
  fs.rmSync(file);
  fs.copyFileSync(there, file);
  world.named("desk.local");
  const c = await hub.window(file);
  assert.equal(c.client.peer, peer);
  await world.settled(c);
  assert.deepEqual(["answer 1", "answer 2", NOTICE, b.client.peer].map((text) => world.has(c, text)), [1, 0, 1, 1]);
});

test("a file that has a key but does not say which file it is keeps its address at its place, and counts as a copy after a move", async (t) => {
  const world = await setup(t);
  const { hub, file } = world;
  const a = await hub.window(file);
  const { peer } = a.client;
  await world.ask(a, "Plan");
  await a.stop();
  // That version saved the key of the session, and no place.
  const lines = fs.readFileSync(file, "utf8").split("\n").filter((line) => !line.includes('"op":"place"'));
  fs.writeFileSync(file, lines.join("\n"));
  const moved = path.join(hub.dir, "moved.jsonl");
  fs.copyFileSync(file, moved); // As after a move: its place is new, and it does not say which file it is.

  const b = await hub.window(file);
  assert.deepEqual([b.client.peer, b.watches().length, world.has(b, NOTICE)], [peer, 1, 0]);
  const c = await hub.window(moved);
  assert.notEqual(c.client.peer, peer);
  assert.deepEqual([c.watches().length, world.has(c, NOTICE), world.has(c, peer)], [0, 1, 1]);
});
