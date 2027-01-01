// Who has the address of a session: real hubs, and windows in real processes. Each test runs with a small
// stand-in for Pi, and with the real Pi program when this machine has it.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { sessionKey } from "../src/session_address.mjs";
import { PI, startWorld, until } from "./helpers/session_windows.mjs";

test("a session keeps its key when Pi makes its folder behind a link", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-key-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "real"));
  fs.symlinkSync(path.join(dir, "real"), path.join(dir, "link"));
  const file = path.join(dir, "link", "sessions", "project", "one.jsonl");
  const before = sessionKey("s", file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  assert.equal(sessionKey("s", file), before);
  assert.equal(sessionKey("s", path.join(dir, "real", "sessions", "project", "one.jsonl")), before);
});

function check(name, run) {
  for (const realPi of PI ? [false, true] : [false]) {
    test(`${realPi ? "Pi" : "stand-in"}: ${name}`, async (t) => {
      const world = await startWorld(t, { realPi });
      await run(world);
      world.check();
    });
  }
}

for (const stop of ["kill", "quit"]) {
  check(`after ${stop} the next start has the address and the messages that waited`, async (world) => {
    const file = world.session();
    const first = await world.open(file);
    await world.got(first, await world.send(first.peer));
    await first[stop]();
    const waited = await world.send(first.peer);
    const second = await world.open(file);
    assert.equal(second.peer, first.peer);
    await world.got(second, waited, await world.send(first.peer));
  });
}

for (const [firstStop, secondStop] of [["kill", "kill"], ["kill", "quit"], ["quit", "kill"], ["quit", "quit"]]) {
  check(`two windows: the first ends with ${firstStop}, then the second with ${secondStop}`, async (world) => {
    const file = world.session();
    const [a, b] = [await world.open(file), await world.open(file)];
    assert.notEqual(a.peer, b.peer);
    await world.got(a, await world.send(a.peer));
    await world.got(b, await world.send(b.peer));

    await a[firstStop]();
    const toA = await world.send(a.peer);
    const a2 = await world.open(file);
    assert.equal(a2.peer, a.peer, "the address of the window that ended");
    await world.got(a2, toA);

    await b[secondStop]();
    const toB = await world.send(b.peer);
    const b2 = await world.open(file);
    assert.equal(b2.peer, b.peer);
    await world.got(b2, toB, await world.send(b.peer));

    // Both end, in the other order. The address in use last comes first.
    await b2[firstStop]();
    await a2[secondStop]();
    const [lateA, lateB] = [await world.send(a.peer), await world.send(b.peer)];
    const a3 = await world.open(file);
    assert.equal(a3.peer, a.peer);
    const b3 = await world.open(file);
    assert.equal(b3.peer, b.peer);
    await world.got(a3, lateA);
    await world.got(b3, lateB);
  });
}

check("two windows that start at the same moment", async (world) => {
  const file = world.session();
  const first = await world.open(file);
  await first.kill();
  const waited = await world.send(first.peer);
  const both = await Promise.all([world.open(file), world.open(file)]);
  const owner = both.filter((w) => w.peer === first.peer);
  assert.equal(owner.length, 1);
  await world.got(owner[0], waited);
});

for (const signal of ["SIGKILL", "SIGTERM"]) {
  check(`the address in use when the hub stops with ${signal} comes before the one of a window that ended earlier`, async (world) => {
    const file = world.session();
    const [a, b] = [await world.open(file), await world.open(file)];
    await world.got(a, await world.send(a.peer));
    await b.quit();
    await world.stopHub(signal);
    await a.kill();
    await world.startHub();
    const waited = await world.send(a.peer);
    const c = await world.open(file);
    assert.equal(c.peer, a.peer);
    await world.got(c, waited);
  });
}

check("a name that a window has already gives the user of that name nothing", async (world) => {
  const window = await world.open(world.session());
  const named = await world.open(world.session(), { name: window.peer, wait: false });
  await until(() => named.errors.some((error) => error.includes("address_in_use")), "the hub refuses the name");
  for (let i = 0; i < 3; i += 1) await world.got(window, await world.send(window.peer));
  assert.equal(named.errors.length, 1, "it says so once, and it does not ask without a pause");
  await window.quit();
  await until(() => world.online(window.peer), "the user of the name has it now");
  await world.owner.send({ to: window.peer, text: "for the name" });
  await world.got(named, "for the name");
});

check("a copied session file and a fork have addresses of their own", async (world) => {
  const file = world.session();
  const first = await world.open(file);
  await world.got(first, await world.send(first.peer));
  await first.quit();
  const waited = await world.send(first.peer);
  const copies = [await world.open(world.copy(file)), await world.open(world.fork(file))];
  const second = await world.open(file);
  assert.equal(second.peer, first.peer, "the original keeps its address, also when a copy starts first");
  assert.equal(new Set([first.peer, ...copies.map((w) => w.peer)]).size, 3);
  await world.got(second, waited);
  // A copy keeps its own address.
  await copies[0].kill();
  const again = await world.open(copies[0].file);
  assert.equal(again.peer, copies[0].peer);
});

check("a session file that moves keeps its address", async (world) => {
  const file = world.session();
  const first = await world.open(file);
  await world.got(first, await world.send(first.peer));
  await first.kill();
  const waited = await world.send(first.peer);
  const moved = path.join(world.dir, "moved.jsonl");
  fs.renameSync(file, moved);
  const second = await world.open(moved);
  assert.equal(second.peer, first.peer);
  await world.got(second, waited);
});

if (PI) test("Pi: the file of a new session, which Pi makes with the first prompt, keeps its address when it moves", async (t) => {
  const world = await startWorld(t, { realPi: true });
  const [file, moved] = ["new", "moved"].map((name) => path.join(world.dir, `${name}.jsonl`));
  const first = await world.open(file);
  assert.equal(fs.existsSync(file), false, "no prompt yet");
  await world.got(first, await world.send(first.peer));
  await until(() => fs.readFileSync(file, "utf8").includes('"op":"place"'), "the file says which one it is");
  await first.kill();
  const waited = await world.send(first.peer);
  fs.renameSync(file, moved);
  const second = await world.open(moved);
  assert.equal(second.peer, first.peer);
  await world.got(second, waited);
  world.check();
});

check("a hub restart with two windows, and a third one that comes at once", async (world) => {
  const file = world.session();
  const [a, b] = [await world.open(file), await world.open(file)];
  await world.stopHub("SIGTERM");
  await world.startHub();
  const c = await world.open(file);
  await until(async () => await world.online(a.peer) && await world.online(b.peer), "both windows are back");
  assert.equal(new Set([a.peer, b.peer, c.peer]).size, 3);
  assert.deepEqual([a.peers.length, b.peers.length], [1, 1], "nobody changes its address");
  for (const w of [a, b, c]) await world.got(w, await world.send(w.peer));
});

check("a window that ends while the hub is away, and one that starts before the hub", async (world) => {
  const file = world.session();
  const first = await world.open(file);
  await world.got(first, await world.send(first.peer));
  await world.stopHub();
  await first.kill();
  const second = await world.open(file, { wait: false });
  await world.startHub();
  const waited = await world.send(first.peer);
  await until(() => second.peer === first.peer, () => `the old address: ${second.peers} ${second.errors}`);
  await world.got(second, waited, await world.send(first.peer));
});

check("a hub with a new database: a copy whose first start ended after one record keeps its address", async (world) => {
  const file = world.session();
  await (await world.open(file)).kill();
  const copy = world.copy(file);
  const first = await world.open(copy);
  await first.kill();
  const lines = fs.readFileSync(copy, "utf8").split("\n");
  fs.writeFileSync(copy, lines.slice(0, lines.findIndex((line) => line.includes('"left"')) + 1).join("\n") + "\n");
  await world.stopHub();
  world.newDatabase();
  await world.startHub();
  const next = await world.open(copy);
  assert.equal(next.peer, first.peer);
  await world.got(next, await world.send(first.peer));
});

check("a hub with a new database: running windows and a later start keep their addresses", async (world) => {
  const file = world.session();
  const [a, b] = [await world.open(file), await world.open(file)];
  for (const w of [a, b, a, b, a]) await world.got(w, await world.send(w.peer));
  const [first, other] = [a.peer, b.peer];
  await b.kill();
  await world.stopHub();
  world.newDatabase();
  await world.startHub();
  // Until the window tells it, the hub cannot know whose address this is. It says so to the sender.
  const { note } = await world.owner.send({ to: other, text: "nobody has the address" });
  assert.match(note, /No session is registered/);
  await until(() => world.online(first), "the running window is back");
  // These have event numbers that the old database used too.
  for (let i = 0; i < 6; i += 1) await world.got(a, await world.send(first));
  assert.equal(a.peer, first);
  const b2 = await world.open(file);
  assert.equal(b2.peer, other);
  await world.got(b2, await world.send(other));
  await b2.kill();
  const waited = await world.send(other);
  const b3 = await world.open(file);
  assert.equal(b3.peer, other);
  await world.got(b3, waited);
});

check("another principal that opens the same session gets an address of its own", async (world) => {
  const file = world.session();
  const first = await world.open(file);
  await first.quit();
  const waited = await world.send(first.peer);
  const thief = await world.open(file, { token: world.secrets.other });
  assert.notEqual(thief.peer, first.peer);
  const second = await world.open(file);
  assert.equal(second.peer, first.peer);
  await world.got(second, waited);
});

check("a file with a cut last line", async (world) => {
  const file = world.session();
  const first = await world.open(file);
  await world.got(first, await world.send(first.peer));
  await first.kill();
  fs.appendFileSync(file, '{"type":"custom","customType":"postbox-subscription","data":{"op":"add","au');
  const waited = await world.send(first.peer);
  const second = await world.open(file);
  assert.equal(second.peer, first.peer);
  await world.got(second, waited);
});
