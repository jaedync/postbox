// Event orders of crash, restart, second process, fork and reboot, against the real extension.
// Only Pi, the hub and the process table are fixtures. The session file is a real file.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import registerPostboxExtension, { matchesSubscriptionTarget } from "../src/index.mjs";

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Pi's session manager: append-only file, a parent for each entry, one leaf in each process. */
class SessionFile {
  constructor(world, file) {
    this.world = world;
    this.file = file;
    const lines = fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    this.id = lines[0].id;
    this.entries = lines.slice(1);
    this.leaf = this.entries.at(-1)?.id ?? null;
  }
  append(entry) {
    const full = { ...entry, id: `e${++this.world.ids}`, parentId: this.leaf };
    fs.appendFileSync(this.file, JSON.stringify(full) + "\n");
    this.entries.push(full);
    this.leaf = full.id;
  }
  getSessionId() { return this.id; }
  getSessionFile() { return this.file; }
  getSessionName() { return "Session"; }
  getEntries() { return [...this.entries]; }
  getBranch() {
    const byId = new Map(this.entries.map((e) => [e.id, e]));
    const branch = [];
    for (let e = byId.get(this.leaf); e; e = byId.get(e.parentId)) branch.unshift(e);
    return branch;
  }
}

class World {
  constructor(dir) {
    this.dir = dir;
    this.ids = 0;
    this.now = 1000;
    this.journal = [];
    this.peers = new Map();
    this.sent = new Map();
    this.done = new Map();
    this.live = new Map();
    this.held = new Set();
    this.forkHeld = new Set();
    this.reboot();
    this.main = path.join(dir, "main.jsonl");
    fs.writeFileSync(this.main, JSON.stringify({ type: "session", id: "main" }) + "\n" +
      JSON.stringify({ type: "message", id: "root", parentId: null }) + "\n");
  }
  reboot() {
    this.boot = `boot-${++this.ids}`;
    this.nextPid = 100;
    this.table = new Map();
  }
  spawn() {
    // A reboot starts again at the same pid. The start time also repeats: only the boot differs.
    const pid = this.nextPid++;
    this.table.set(pid, { phase: "Running", start: String(pid) });
    return { machine: "desk", boot: this.boot, space: "init", pid, start: String(pid) };
  }
  /** Every dead pid now belongs to a foreign process. */
  reusePids() {
    for (let pid = 100; pid < this.nextPid; pid++) {
      if (!this.table.has(pid)) this.table.set(pid, { phase: "Running", start: `reused-${pid}` });
    }
  }
  send(to) {
    const text = `m${++this.ids}`;
    const event = { kind: "peer_message", seq: this.journal.length + 1, from: "worker@desk", to, text };
    this.journal.push(event);
    this.sent.set(to, [...(this.sent.get(to) ?? []), text]);
    for (const p of this.live.values()) p.client.receive(event);
  }
}

class Process {
  constructor(world, slot, file, { hubUp = true, explicit = null, holder = world.spawn(), manager } = {}) {
    Object.assign(this, { world, slot, holder, hubUp, busy: false });
    this.manager = manager ?? new SessionFile(world, file);
    const hooks = this.hooks = {};
    const subs = new Map();
    const client = this.client = Object.assign(new EventEmitter(), {
      harness: "pi", hasExplicitPeer: explicit !== null, peer: explicit ?? `pi-repo-${++world.ids}@desk`,
      setPeer(peer) { this.peer = this.principal = peer; return true; },
      usesHttpPresence: () => true,
      register: async ({ id }) => {
        world.peers.set(id, { address: id, status: "online", last_seen_at: world.now });
        return { event_seq: world.journal.length };
      },
      whoami: async () => ({ principal_id: client.peer }),
      listPeers: async () => [...world.peers.values()],
      disconnect: async ({ peer }) => {
        if (!this.hubUp) throw new Error("hub is down");
        world.peers.set(peer, { address: peer, status: "offline", last_seen_at: world.now });
        return { at: world.now };
      },
      close() {},
      receive: (event) => {
        for (const sub of [...subs.values()]) {
          if (event.seq > sub.since && matchesSubscriptionTarget(sub.target, event)) client.watcher.emit("reply", event, sub);
        }
      },
      createWatcher: () => {
        client.watcher = Object.assign(new EventEmitter(), {
          start() {}, stop: () => subs.clear(), setSelfPrincipal() {},
          safeCursor: () => String(world.journal.length),
          subscribe: ({ target, since }) => {
            assert.ok(Number.isSafeInteger(since), "the inbox needs a journal position");
            const sub = { id: `s${++world.ids}`, target, since: world.journal.length, unsubscribe: () => subs.delete(sub.id) };
            subs.set(sub.id, sub);
            const missed = world.journal.filter((e) => e.seq > since && matchesSubscriptionTarget(target, e));
            queueMicrotask(() => { for (const e of missed) if (subs.has(sub.id)) client.watcher.emit("reply", e, sub); });
            return sub;
          },
        });
        return client.watcher;
      },
    });
    client.principal = client.peer;
    this.ctx = { mode: "rpc", cwd: "/work/repo", sessionManager: this.manager };
    registerPostboxExtension({
      registerTool() {}, registerCommand() {},
      on: (name, hook) => { hooks[name] = hook; },
      appendEntry: (customType, data) => this.manager.append({ type: "custom", customType, data }),
      sendMessage: (message) => {
        if (this.busy) return;
        hooks.context_with_system({ messages: [{ role: "custom", ...message }] });
        hooks.turn_end({ outcome: "completed" });
        for (const e of message.details.events) this.complete(e);
      },
    }, {
      client, heartbeatIntervalMs: 2 ** 30, readTabLabel: async () => null, now: () => world.now * 1000,
      onError: (err) => { throw err; },
      processes: { self: () => holder, probe: (pid) => world.table.get(pid) ?? { phase: "Gone" } },
    });
  }
  complete(event) {
    this.world.done.set(event.to, [...(this.world.done.get(event.to) ?? []), event.text]);
  }
  async start() {
    if (this.slot !== "F") this.world.released = this.world.unfinished = false;
    this.world.live.set(this.slot, this);
    await this.hooks.session_start({ reason: "startup" }, this.ctx);
    await flush();
  }
  kill() {
    this.world.unfinished ||= this.busy;
    this.world.live.delete(this.slot);
    this.world.table.delete(this.holder.pid);
    this.client.watcher?.stop();
    // Release the timers of the dead runtime. The file must not change.
    const file = this.manager.file;
    this.manager = { file, append() {} };
    this.hubUp = false;
    return this.hooks.session_shutdown({ reason: "quit" }, this.ctx);
  }
  async quit() {
    this.world.released = true;
    await this.hooks.session_shutdown({ reason: "quit" }, this.ctx);
    this.world.live.delete(this.slot);
    this.world.table.delete(this.holder.pid);
  }
}

const isMain = (p) => p.slot !== "F";
function claim(world, p, rivals) {
  const peer = p.client.peer;
  assert.ok(!rivals.includes(peer), `${p.slot} took the address of a live process`);
  if (!isMain(p)) {
    assert.ok(!world.held.has(peer), "a fork took the address of its parent");
    world.forkHeld.add(peer);
    return;
  }
  assert.ok(!world.forkHeld.has(peer), "the session took the address of its fork");
  if (world.held.size && !rivals.length) {
    assert.ok(world.held.has(peer), "no live process, but the session lost its address");
  }
  world.held.add(peer);
}
async function open(world, slot, file = world.main, options) {
  const rivals = [...world.live.values()].filter(isMain).map((p) => p.client.peer);
  const p = new Process(world, slot, file, options);
  await p.start();
  claim(world, p, isMain(p) ? rivals : []);
}
const on = (slot, run) => [(w) => w.live.has(slot), (w) => run(w, w.live.get(slot))];

const OPS = {
  openA: [(w) => !w.live.has("A"), (w) => open(w, "A")],
  // A second process also restores an unfinished message of the first one. So A is not busy here.
  openB: [(w) => !w.live.has("B") && !w.live.get("A")?.busy, (w) => open(w, "B")],
  // Both processes read the file before either one writes to it. After a clean stop the release
  // entry decides, and that path does not check for a simultaneous start. As in openB, both would
  // restore an unfinished message.
  openBoth: [(w) => !w.live.has("A") && !w.live.has("B") && !w.released && !w.unfinished, async (w) => {
    const a = new Process(w, "A", w.main);
    const b = new Process(w, "B", w.main);
    await Promise.all([a.start(), b.start()]);
    claim(w, a, []);
    claim(w, b, [a.client.peer]);
  }],
  killA: on("A", (_, p) => p.kill()),
  killB: on("B", (_, p) => p.kill()),
  quitA: on("A", (_, p) => p.quit()),
  quitB: on("B", (_, p) => p.quit()),
  reloadNoHub: on("A", async (w, p) => {
    p.hubUp = false;
    await p.hooks.session_shutdown({ reason: "reload" }, p.ctx);
    const next = new Process(w, "A", w.main, { holder: p.holder, manager: p.manager });
    await next.start();
    assert.equal(next.client.peer, p.client.peer, "a reload without the hub lost the address");
  }),
  // The model does not finish its turn, so a crash now must bring the message back.
  busyA: [(w) => w.live.has("A") && !w.live.has("B") && !w.live.get("A").moved, (w) => { w.live.get("A").busy = true; }],
  // The ledger is on the branch, so an unfinished message does not follow the user to another branch.
  tree: [(w) => w.live.has("A") && !w.live.get("A").busy, (w) => {
    w.live.get("A").moved = true;
    w.live.get("A").manager.leaf = "root";
  }],
  send: [(w) => w.held.size > 0, (w) => { for (const peer of w.held) w.send(peer); }],
  fork: [(w) => w.held.size > 0, async (w) => {
    await w.live.get("F")?.kill();
    const [, ...rest] = fs.readFileSync(w.main, "utf8").split("\n");
    const file = path.join(w.dir, `fork-${++w.ids}.jsonl`);
    fs.writeFileSync(file, [JSON.stringify({ type: "session", id: "fork" }), ...rest].join("\n"));
    await open(w, "F", file);
  }],
  reusePids: [(w) => w.table.size < w.nextPid - 100, (w) => w.reusePids()],
  reboot: [(w) => w.held.size > 0, async (w) => {
    for (const p of [...w.live.values()]) await p.kill();
    w.reboot();
  }],
};

/** A message has one completed turn at most. The live holder of an address has completed all of them. */
function check(world) {
  for (const [peer, texts] of world.done) assert.equal(new Set(texts).size, texts.length, `${peer} got a message twice`);
  for (const p of world.live.values()) {
    if (p.busy) continue;
    const peer = p.client.peer;
    assert.deepEqual(world.done.get(peer) ?? [], world.sent.get(peer) ?? [], `${peer} lost a message`);
  }
}

async function walk(root, names) {
  const dir = fs.mkdtempSync(path.join(root, "w-"));
  const world = new World(dir);
  try {
    for (const name of names) {
      const [enabled, run] = OPS[name];
      if (!enabled(world)) return { applied: false };
      world.now += 10;
      await run(world);
      await flush();
      check(world);
    }
    return { applied: true, next: Object.keys(OPS).filter((name) => OPS[name][0](world)), world };
  } catch (err) {
    throw new Error(`${names.join(" > ")}: ${err.message}`, { cause: err });
  } finally {
    for (const p of [...world.live.values()]) await p.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-keep-address-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("a crashed session takes its address again and gets the messages it missed, once", async (t) => {
  const root = scratch(t);
  await walk(root, ["openA", "send", "killA", "send", "openA", "send"]);
  await walk(root, ["openA", "send", "reboot", "send", "openA"]);
  await walk(root, ["openA", "busyA", "send", "killA", "send", "openA", "killA", "openA"]);
  await walk(root, ["openA", "send", "tree", "killA", "send", "openA"]);
  await walk(root, ["openA", "killA", "reusePids", "send", "openA"]);
});

test("a second process, a simultaneous restart and a fork get another address", async (t) => {
  const root = scratch(t);
  await walk(root, ["openA", "openB", "killA", "killB", "openBoth", "send"]);
  await walk(root, ["openA", "killA", "openBoth", "send", "killA", "openA"]);
  await walk(root, ["openA", "killA", "fork", "openA", "send"]);
});

test("the session keeps the address of the active branch, not that of a second process", async (t) => {
  const world = new World(scratch(t));
  await open(world, "A");
  const first = world.live.get("A").client.peer;
  await open(world, "B");
  world.send(first);
  await world.live.get("B").kill();
  await world.live.get("A").kill();
  await open(world, "A");
  assert.equal(world.live.get("A").client.peer, first);
  await world.live.get("A").kill();
});

test("every order of up to 4 events keeps one live holder for each address and loses no message", async (t) => {
  const root = scratch(t);
  let orders = 0;
  let level = [["openA"], ["openBoth"]];
  for (let depth = 1; depth <= 4; depth++) {
    const deeper = [];
    for (const names of level) {
      const { next } = await walk(root, names);
      orders++;
      if (depth < 4) for (const name of next) deeper.push([...names, name]);
    }
    level = deeper;
  }
  t.diagnostic(`${orders} orders`);
  assert.ok(orders > 1000);
});

test("long random orders keep the same properties", async (t) => {
  const root = scratch(t);
  let seed = 0x5eed;
  const random = (n) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % n;
  };
  const names = Object.keys(OPS);
  for (let i = 0; i < 300; i++) {
    const dir = fs.mkdtempSync(path.join(root, "r-"));
    const world = new World(dir);
    const taken = [];
    try {
      while (taken.length < 25) {
        const name = names[random(names.length)];
        if (!OPS[name][0](world)) continue;
        taken.push(name);
        world.now += 10;
        await OPS[name][1](world);
        await flush();
        check(world);
      }
    } catch (err) {
      throw new Error(`${taken.join(" > ")}: ${err.message}`, { cause: err });
    } finally {
      for (const p of [...world.live.values()]) await p.kill();
    }
  }
});

test("another machine, an unreadable process table and an explicit name do not take the address", async (t) => {
  const root = scratch(t);
  const world = new World(root);
  await open(world, "A");
  const first = world.live.get("A").client.peer;
  await world.live.get("A").kill();

  const start = async (options, change) => {
    const p = new Process(world, "A", world.main, options);
    change?.(p.holder);
    await p.start();
    await p.kill();
    return p.client.peer;
  };
  assert.notEqual(await start({}, (h) => { h.machine = "other"; }), first);
  assert.equal(await start({ explicit: "named@desk" }), "named@desk");

  const unreadable = new World(fs.mkdtempSync(path.join(root, "u-")));
  await open(unreadable, "A");
  const lost = unreadable.live.get("A");
  await lost.kill();
  unreadable.table.set(lost.holder.pid, { phase: "Unknown" });
  const next = new Process(unreadable, "A", unreadable.main);
  await next.start();
  assert.notEqual(next.client.peer, lost.client.peer);
  await next.kill();
});

test("a copy of the session file does not take the address", async (t) => {
  const world = new World(scratch(t));
  await open(world, "A");
  const first = world.live.get("A").client.peer;
  await world.live.get("A").kill();
  const copy = path.join(world.dir, "copy.jsonl");
  fs.copyFileSync(world.main, copy);
  const p = new Process(world, "B", copy);
  await p.start();
  assert.notEqual(p.client.peer, first);
  await p.kill();
});
