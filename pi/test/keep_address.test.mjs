// Event orders of crash, restart, second process, fork, copied file, reboot, hub outage, replaced
// hub database and a second machine, against the real extension. Only Pi, the hub and the process table are fixtures. The session
// file is a real file.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import registerPostboxExtension, { matchesSubscriptionTarget } from "../src/index.mjs";

const flush = () => new Promise((resolve) => setImmediate(resolve));
const HUB_DOWN = "hub is down";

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
    this.write(JSON.stringify(full) + "\n");
    this.entries.push(full);
    this.leaf = full.id;
    if (entry.data.op === "hold") this.afterHold?.();
  }
  write(line) {
    if (this.late) this.late.push(line);
    else fs.appendFileSync(this.file, line);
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
    Object.assign(this, {
      dir, ids: 0, now: 1000, hubUp: true, journal: [], unfinished: false,
      // Peers that did not meet the hub since its database changed, or never. They can miss messages.
      unmet: new Set(), replaced: false, notices: 0,
      peers: new Map(), sent: new Map(), done: new Map(), live: new Map(), held: new Set(), forkHeld: new Set(),
      machines: new Map(),
    });
    this.reboot("desk");
    this.reboot("laptop");
    this.main = path.join(dir, "main.jsonl");
    this.copy = path.join(dir, "laptop.jsonl");
    fs.writeFileSync(this.main, JSON.stringify({ type: "session", id: "main" }) + "\n" +
      JSON.stringify({ type: "message", id: "root", parentId: null }) + "\n");
  }
  reboot(name) {
    this.machines.set(name, { boot: `boot-${++this.ids}`, nextPid: 100, table: new Map() });
  }
  spawn(machine) {
    // A reboot starts again at the same pid. The start time also repeats: only the boot differs.
    const m = this.machines.get(machine);
    const pid = m.nextPid++;
    m.table.set(pid, { phase: "Running", start: String(pid) });
    return { machine, boot: m.boot, space: "init", pid, start: String(pid) };
  }
  send(to) {
    const text = `m${++this.ids}`;
    const event = { kind: "peer_message", seq: this.journal.length + 1, from: "worker@desk", to, text };
    this.journal.push(event);
    if (!this.unmet.has(to)) this.sent.set(to, [...(this.sent.get(to) ?? []), text]);
    for (const p of this.live.values()) p.receive(event);
  }
  /** The hub lost its last events: all of them, or those since a backup. */
  replaceHub(keep) {
    this.replaced = true;
    this.journal.length = keep;
    for (const peer of this.held) {
      this.unmet.add(peer);
      this.sent.set(peer, [...(this.done.get(peer) ?? [])]);
    }
  }
  setHub(up) {
    this.hubUp = up;
    for (const p of this.live.values()) {
      p.connected = false;
      if (!up) continue;
      // The next heartbeat registers the session again.
      this.peers.set(p.client.peer, { address: p.client.peer, status: "online", last_seen_at: this.now });
      p.connect();
    }
  }
}

class Process {
  constructor(world, slot, { file = slot === "R" ? world.copy : world.main, explicit = null, holder, manager, appends = true, answer, rename } = {}) {
    Object.assign(this, { world, slot, busy: false, connected: false, subs: new Map() });
    this.holder = holder ?? world.spawn(slot === "R" ? "laptop" : "desk");
    this.manager = manager ?? new SessionFile(world, file);
    const hooks = this.hooks = {};
    const hub = (answer) => async (arg) => {
      if (!world.hubUp) throw new Error(HUB_DOWN);
      return answer(arg);
    };
    const seenNow = (address, status) => world.peers.set(address, { address, status, last_seen_at: world.now });
    const client = this.client = Object.assign(new EventEmitter(), {
      harness: "pi", hasExplicitPeer: explicit !== null, peer: explicit ?? `pi-repo-${++world.ids}@desk`,
      setPeer(peer) { this.peer = this.principal = peer; return true; },
      usesHttpPresence: () => true,
      register: hub(async ({ id }) => {
        seenNow(id, "online");
        const event_seq = world.journal.length;
        this.registering = true;
        await answer;
        if (rename) client.peer = rename;
        return { event_seq };
      }),
      whoami: hub(() => ({ principal_id: client.peer })),
      listPeers: hub(() => [...world.peers.values()]),
      disconnect: hub(({ peer }) => {
        seenNow(peer, "offline");
        return { at: world.now };
      }),
      close() {},
      createWatcher: ({ initialCursor, lastSeen }) => {
        this.cursor = initialCursor === null ? null : Number(initialCursor);
        this.lastSeen = lastSeen ?? 0;
        this.watcher = Object.assign(new EventEmitter(), {
          start: () => this.connect(),
          stop: () => { this.subs.clear(); this.connected = false; },
          setSelfPrincipal() {},
          // Before the first connect, the position is still the one of the subscription.
          safeCursor: (id) => {
            const at = this.lastSeen === null ? this.cursor : this.subs.get(id)?.at ?? null;
            return at === null ? null : String(at);
          },
          subscribe: ({ target, since }) => {
            const sub = { id: `s${++world.ids}`, target, at: since, unsubscribe: () => this.subs.delete(sub.id) };
            this.subs.set(sub.id, sub);
            return sub;
          },
        });
        return this.watcher;
      },
    });
    client.principal = client.peer;
    this.ctx = { mode: "rpc", cwd: "/work/repo", sessionManager: this.manager, ui: { notify: () => { world.notices++; } } };
    registerPostboxExtension({
      registerTool() {}, registerCommand() {},
      on: (name, hook) => { hooks[name] = hook; },
      ...(appends && { appendEntry: (customType, data) => this.manager.append({ type: "custom", customType, data }) }),
      sendMessage: (message) => {
        if (this.busy) return;
        hooks.context_with_system({ messages: [{ role: "custom", ...message }] });
        hooks.turn_end({ outcome: "completed" });
        for (const e of message.details.events) this.world.done.set(e.to, [...(this.world.done.get(e.to) ?? []), e.text]);
      },
    }, {
      client, heartbeatIntervalMs: 2 ** 30, readTabLabel: async () => null, now: () => world.now * 1000,
      onError: (err) => { if (err.message !== HUB_DOWN) throw err; },
      processes: {
        self: () => this.holder,
        probe: (pid) => world.machines.get(this.holder.machine).table.get(pid) ?? { phase: "Gone" },
      },
    });
  }
  /** The stream opens. A position from an older journal moves to the head, then each watch replays its gap. */
  connect() {
    if (!this.world.hubUp) return;
    this.connected = true;
    const head = this.world.journal.length;
    if (Math.max(this.cursor, this.lastSeen) > head) {
      for (const sub of this.subs.values()) if (sub.at > head) sub.at = head;
      this.watcher.emit("cursor_reset", head);
    } else if (this.lastSeen !== null) {
      assert.ok(this.cursor === null || this.cursor === head, "the stream sends old events of every thread");
    }
    this.lastSeen = null;
    this.cursor = head;
    this.watcher.emit("state", { kind: "Live", cursor: String(head) });
    this.world.unmet.delete(this.client.peer);
    for (const sub of this.subs.values()) sub.at ??= head;
    for (const event of [...this.world.journal]) this.receive(event);
  }
  receive(event) {
    if (!this.connected) return;
    this.cursor = event.seq;
    for (const sub of [...this.subs.values()]) {
      if (event.seq <= sub.at || !matchesSubscriptionTarget(sub.target, event)) continue;
      sub.at = event.seq;
      this.watcher.emit("reply", event, sub);
    }
  }
  async start() {
    if (this.slot === "A" || this.slot === "B") this.world.unfinished = false;
    this.world.live.set(this.slot, this);
    await this.hooks.session_start({ reason: "startup" }, this.ctx);
    await flush();
  }
  shutdown(reason = "quit") {
    return this.hooks.session_shutdown({ reason }, this.ctx);
  }
  exit() {
    this.world.unfinished ||= this.busy;
    this.world.live.delete(this.slot);
    this.world.machines.get(this.holder.machine).table.delete(this.holder.pid);
  }
  async kill() {
    this.exit();
    // Release the timers of the dead runtime. The file and the hub must not change.
    this.manager = { append() {} };
    this.client.disconnect = async () => { throw new Error(HUB_DOWN); };
    await this.shutdown();
  }
  async quit() {
    await this.shutdown();
    this.exit();
  }
}

const isMain = (p) => p.slot !== "F" && p.slot !== "C";
function claim(world, p, rivals) {
  const peer = p.client.peer;
  assert.ok(!rivals.includes(peer), `${p.slot} took the address of a live process`);
  if (!isMain(p)) {
    assert.ok(!world.held.has(peer), "a fork or a copy took the address of the session");
    world.forkHeld.add(peer);
    return;
  }
  assert.ok(!world.forkHeld.has(peer), "the session took the address of its fork or copy");
  // An address does not leave its machine. Each sync overwrites what the laptop wrote.
  if (p.slot !== "R" && world.held.size && !rivals.length) {
    assert.ok(world.held.has(peer), "no live process, but the session lost its address");
  }
  if (p.slot === "R") assert.ok(!world.held.has(peer), "the address left its machine");
  else if (!world.held.has(peer)) {
    world.held.add(peer);
    if (!p.connected) world.unmet.add(peer);
  }
}
async function open(world, slot, options) {
  const rivals = [...world.live.values()].filter(isMain).map((p) => p.client.peer);
  const p = new Process(world, slot, options);
  await p.start();
  claim(world, p, isMain(p) ? rivals : []);
  return p;
}
/** A stops while B starts: the last entries of A reach the file between the claim of B and its second read. */
async function openWhileStopping(world, a) {
  a.manager.late = [];
  await a.shutdown("reload");
  world.live.delete("A");
  const b = new Process(world, "B");
  b.manager.afterHold = () => {
    for (const line of a.manager.late ?? []) fs.appendFileSync(a.manager.file, line);
    a.manager.late = null;
  };
  await b.start();
  claim(world, b, []);
}
async function reload(world, a) {
  const next = await open(world, "A", { holder: a.holder, manager: a.manager });
  if (world.live.size === 1) assert.equal(next.client.peer, a.client.peer, "a reload lost the address");
}
/** B waits for the answer of the hub while `during` runs. */
async function openSlow(world, during) {
  let answer;
  const b = new Process(world, "B", { answer: new Promise((resolve) => { answer = resolve; }) });
  const started = b.hooks.session_start({ reason: "startup" }, b.ctx);
  await flush();
  assert.ok(b.registering);
  if (world.live.has("A")) await OPS.reloadA[1](world);
  await during(b);
  answer();
  await started;
  await flush();
  return b;
}
async function openCopy(world, slot, id) {
  await world.live.get(slot)?.kill();
  const [, ...rest] = fs.readFileSync(world.main, "utf8").split("\n");
  const file = path.join(world.dir, `${slot}-${++world.ids}.jsonl`);
  fs.writeFileSync(file, [JSON.stringify({ type: "session", id }), ...rest].join("\n"));
  await open(world, slot, { file });
}
const on = (slot, run) => [(w) => w.live.has(slot), (w) => run(w, w.live.get(slot))];
const settled = (w) => !w.live.get("A")?.busy && !w.unfinished;

const OPS = {
  openA: [(w) => !w.live.has("A"), (w) => open(w, "A")],
  // A second process also restores an unfinished message of the first one. So nothing is unfinished here.
  openB: [(w) => !w.live.has("B") && settled(w), (w) => open(w, "B")],
  // Both processes read the file before either one writes to it.
  openBoth: [(w) => !w.live.has("A") && !w.live.has("B") && settled(w), async (w) => {
    const rivals = [...w.live.values()].filter(isMain).map((p) => p.client.peer);
    const a = new Process(w, "A");
    const b = new Process(w, "B");
    await Promise.all([a.start(), b.start()]);
    claim(w, a, [...rivals, b.client.peer]);
    claim(w, b, [...rivals, a.client.peer]);
  }],
  killA: on("A", (_, p) => p.kill()),
  killB: on("B", (_, p) => p.kill()),
  quitA: on("A", (_, p) => p.quit()),
  quitB: on("B", (_, p) => p.quit()),
  reloadA: on("A", async (w, p) => {
    await p.shutdown("reload");
    w.live.delete("A");
    await reload(w, p);
  }),
  openWhileQuit: [(w) => w.live.has("A") && !w.live.has("B") && settled(w), async (w) => {
    const a = w.live.get("A");
    await openWhileStopping(w, a);
    a.exit();
  }],
  openWhileReload: [(w) => w.live.has("A") && !w.live.has("B") && settled(w), async (w) => {
    const a = w.live.get("A");
    await openWhileStopping(w, a);
    await reload(w, a);
  }],
  openWhileWaiting: [(w) => w.live.has("A") && w.hubUp && !w.live.has("B") && settled(w), async (w) => {
    const b = await openSlow(w, async (b) => { w.live.set("B", b); });
    claim(w, b, [w.live.get("A").client.peer]);
  }],
  // The user opens another session in this process before the hub answers. The process lives on.
  leaveWhileWaiting: [(w) => w.hubUp && !w.live.has("B") && settled(w), async (w) => {
    const b = await openSlow(w, (b) => b.shutdown("new"));
    claim(w, b, w.live.has("A") ? [w.live.get("A").client.peer] : []);
  }],
  // The model does not finish its turn, so a crash now must bring the message back.
  busyA: [(w) => w.live.has("A") && !w.live.has("B") && !w.live.get("A").moved, (w) => { w.live.get("A").busy = true; }],
  // The ledger is on the branch, so an unfinished message does not follow the user to another branch.
  // A ledger reset is on the branch too. Entries after a move to before it count as unfinished: left out here.
  tree: [(w) => w.live.has("A") && !w.live.get("A").busy && !(w.replaced && w.unmet.size), (w) => {
    w.live.get("A").moved = true;
    w.live.get("A").manager.leaf = "root";
  }],
  send: [(w) => w.held.size > 0 && w.hubUp, (w) => { for (const peer of w.held) w.send(peer); }],
  hub: [() => true, (w) => w.setHub(!w.hubUp)],
  // An event of another thread. It moves the head of the hub, and no session here gets it.
  noise: [(w) => w.hubUp, (w) => {
    w.journal.push({ kind: "thread_reply", seq: w.journal.length + 1, thread_id: "other", actor: "worker@desk" });
    for (const p of w.live.values()) p.receive(w.journal.at(-1));
  }],
  // The hub is back for the others before the live sessions connect again.
  sendFirst: [(w) => w.held.size > 0 && !w.hubUp, (w) => {
    for (const peer of w.held) w.send(peer);
    w.setHub(true);
  }],
  newHub: [(w) => w.held.size > 0 && settled(w), (w) => {
    w.replaceHub(0);
    if (w.hubUp) w.setHub(true);
  }],
  oldHub: [(w) => w.held.size > 0 && settled(w), (w) => {
    w.replaceHub(w.journal.length >> 1);
    if (w.hubUp) w.setHub(true);
  }],
  fork: [(w) => w.held.size > 0, (w) => openCopy(w, "F", "fork")],
  copy: [(w) => w.held.size > 0 && settled(w), (w) => openCopy(w, "C", "main")],
  // Every dead pid now belongs to a foreign process.
  reusePids: [(w) => w.held.size > 0, (w) => {
    const { table, nextPid } = w.machines.get("desk");
    for (let pid = 100; pid < nextPid; pid++) {
      if (!table.has(pid)) table.set(pid, { phase: "Running", start: `reused-${pid}` });
    }
  }],
  reboot: [(w) => w.held.size > 0, async (w) => {
    for (const p of [...w.live.values()]) if (p.holder.machine === "desk") await p.kill();
    w.reboot("desk");
  }],
  // The home folder reaches a second machine. The path of the file is the same there.
  sync: [(w) => w.held.size > 0 && !w.live.has("R") && settled(w), (w) => {
    fs.writeFileSync(w.copy, fs.readFileSync(w.main, "utf8").replaceAll(JSON.stringify(w.main), JSON.stringify(w.copy)));
  }],
  openR: [(w) => !w.live.has("R") && fs.existsSync(w.copy), (w) => open(w, "R")],
  quitR: on("R", (_, p) => p.quit()),
};

/** A message has one completed turn at most. The live holder of an address has completed all of them. */
function check(world) {
  for (const [peer, texts] of world.done) assert.equal(new Set(texts).size, texts.length, `${peer} got a message twice`);
  if (!world.replaced) assert.equal(world.notices, 0, "a notice without a cause");
  if (!world.hubUp) return;
  for (const p of world.live.values()) {
    if (p.busy) continue;
    const peer = p.client.peer;
    const done = new Set(world.done.get(peer));
    for (const text of world.sent.get(peer) ?? []) assert.ok(done.has(text), `${peer} lost a message`);
  }
}

/** Run events until `next` returns nothing. An error names the order that found it. */
async function walk(root, next) {
  const world = new World(fs.mkdtempSync(path.join(root, "w-")));
  const taken = [];
  try {
    for (let name = next(world); name; name = next(world)) {
      taken.push(name);
      assert.ok(OPS[name][0](world), "this event is not possible here");
      world.now += 10;
      await OPS[name][1](world);
      await flush();
      check(world);
    }
    return Object.keys(OPS).filter((name) => OPS[name][0](world));
  } catch (err) {
    throw new Error(`${taken.join(" > ")}: ${err.message}`, { cause: err });
  } finally {
    for (const p of [...world.live.values()]) await p.kill();
    fs.rmSync(world.dir, { recursive: true, force: true });
  }
}
const order = (root, names) => {
  const rest = names[Symbol.iterator]();
  return walk(root, () => rest.next().value);
};
function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-keep-address-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const ORDERS = {
  "a crashed session takes its address again and gets the messages it missed, once": [
    "openA send killA send openA send",
    "openA send reboot send openA",
    "openA busyA send killA send openA killA openA",
    "openA send tree killA send openA",
    "openA killA reusePids send openA",
  ],
  "a second process, a simultaneous start and a fork get another address": [
    "openA openB killA killB openBoth send",
    "openA killA openBoth send killA openA",
    "openA quitA openBoth send",
    "openA killA fork openA send",
    "openA quitA copy openA send",
    "openA quitA copy hub openA",
    "openA killA copy openA copy",
  ],
  "a second process that waits for the hub does not take the address from the first one": [
    "openA openWhileWaiting send",
    "openA leaveWhileWaiting reloadA send",
    "openA killA leaveWhileWaiting openA send",
    "openA quitA leaveWhileWaiting openA",
  ],
  "a replaced hub database delivers no message twice and the next messages once": [
    "openA send send killA newHub openA send",
    "openA send send send send quitA oldHub openA send",
    "openA send send quitA newHub hub openA hub send",
    "openA send send killA newHub send hub openA sendFirst send",
    "openA send send killA newHub openBoth send",
    "noise noise openA killA newHub openA killA send openA send",
    "openA send send hub quitA hub newHub openA send tree quitA openA send",
  ],
  "a stop does not end the hold of another process": [
    "openA openWhileQuit openA",
    "openA openWhileReload send",
    "openA hub openWhileQuit openA",
    "openA hub openWhileReload",
  ],
  "a synced copy does not take a live address": [
    "openA hub quitA sync openA openR",
    "openA quitA sync hub openA openR",
    "openA sync openR",
    "openA quitA sync openA openR",
  ],
  "a hub that is down at a start or a stop loses no address and no message": [
    "hub openA hub send killA send openA",
    "hub openA hub killA send openA",
    "openA send hub quitA hub send openA",
    "openA send quitA send hub openA hub",
    "openA send killA send hub openA hub send",
    "openA hub reloadA hub send",
    "hub openA hub quitA send hub openA hub",
  ],
};
for (const [name, orders] of Object.entries(ORDERS)) {
  for (const names of orders) test(`${name}: ${names}`, (t) => order(scratch(t), names.split(" ")));
}

test("the session keeps the address of the active branch, not that of a second process", async (t) => {
  const world = new World(scratch(t));
  const a = await open(world, "A");
  const b = await open(world, "B");
  world.send(a.client.peer);
  await b.kill();
  await a.kill();
  const next = await open(world, "A");
  assert.equal(next.client.peer, a.client.peer);
  await next.kill();
});

test("every order of up to 4 events keeps one live holder for each address and loses no message", async (t) => {
  const root = scratch(t);
  let orders = 0;
  let level = [["openA"], ["openBoth"], ["hub"]];
  for (let depth = 1; depth <= 4; depth++) {
    const deeper = [];
    for (const names of level) {
      const next = await order(root, names);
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
  for (let i = 0; i < 300; i++) {
    let left = 25;
    await walk(root, (world) => {
      const possible = Object.keys(OPS).filter((name) => OPS[name][0](world));
      return left-- > 0 ? possible[random(possible.length)] : undefined;
    });
  }
});

for (const outage of [false, true]) {
  test(`a session tells the user that the hub database is another one (${outage ? "down" : "up"} at the start)`, async (t) => {
    const world = new World(scratch(t));
    const a = await open(world, "A");
    const { peer } = a.client;
    for (let i = 0; i < 5; i++) world.send(peer);
    await flush();
    await a.kill();
    world.replaceHub(0);
    world.peers.clear();
    world.send(peer);
    if (outage) world.setHub(false);
    const next = await open(world, "A");
    assert.equal(next.client.peer, peer);
    if (outage) world.setHub(true);
    for (let i = 0; i < 3; i++) world.send(peer);
    await flush();
    check(world);
    assert.equal(world.notices, 1);
    assert.equal(world.done.get(peer).length, 8);
    await next.kill();
  });
}

test("an explicit name gets the notice too, and a name from the hub is the one to keep", async (t) => {
  const world = new World(scratch(t));
  await OPS.noise[1](world);
  const named = await open(world, "A", { explicit: "named@desk" });
  await named.quit();
  world.replaceHub(0);
  const again = new Process(world, "A", { explicit: "named@desk" });
  await again.start();
  assert.equal(world.notices, 1);
  await again.kill();
  const other = new World(scratch(t));
  const first = new Process(other, "A", { rename: "from-hub@desk" });
  await first.start();
  await first.kill();
  const next = new Process(other, "A");
  await next.start();
  assert.equal(next.client.peer, "from-hub@desk");
  await next.kill();
});

/** Crash, then start again after `change`. Returns the old and the new address. */
async function restart(t, change, options) {
  const world = new World(scratch(t));
  const a = await open(world, "A");
  await a.kill();
  const next = new Process(world, "A", options?.(world));
  await change(world, next, a);
  await next.start();
  await next.kill();
  return [a.client.peer, next.client.peer];
}

test("another machine, an unreadable process table and an explicit name do not take the address", async (t) => {
  const change = async (run, options) => {
    const [before, after] = await restart(t, run, options);
    assert.notEqual(after, before);
    return after;
  };
  await change((_, next) => { next.holder = { ...next.holder, machine: "laptop" }; });
  await change((world, _, a) => world.machines.get("desk").table.set(a.holder.pid, { phase: "Unknown" }));
  assert.equal(await change(() => {}, () => ({ explicit: "named@desk" })), "named@desk");
});

test("a clean stop of an older version keeps the address, unless the hub saw another use", async (t) => {
  for (const used of [false, true]) {
    const world = new World(scratch(t));
    const a = await open(world, "A");
    await a.quit();
    const lines = fs.readFileSync(world.main, "utf8").split("\n").filter((line) => !line.includes('"hold"'));
    fs.writeFileSync(world.main, lines.join("\n").replace(/,"holder":\{[^}]*\}/g, ""));
    if (used) world.peers.get(a.client.peer).status = "online";
    const next = new Process(world, "A");
    await next.start();
    assert.equal(next.client.peer === a.client.peer, !used);
    await next.kill();
  }
});

test("a use that only the hub saw gives a new address", async (t) => {
  const world = new World(scratch(t));
  const a = await open(world, "A");
  await a.quit();
  world.peers.get(a.client.peer).status = "online";
  const next = new Process(world, "A");
  await next.start();
  assert.notEqual(next.client.peer, a.client.peer);
  await next.kill();
});

test("a copy of the session file does not take the address", async (t) => {
  const [before, after] = await restart(t, () => {}, (world) => {
    const file = path.join(world.dir, "copy.jsonl");
    fs.copyFileSync(world.main, file);
    return { file };
  });
  assert.notEqual(after, before);
});

test("a claim that does not reach the file does not take the address", async (t) => {
  const cut = await restart(t, (world) => fs.appendFileSync(world.main, '{"type":"message","te'));
  assert.notEqual(cut[1], cut[0], "the claim is a part of a cut line");
  const none = await restart(t, () => {}, () => ({ appends: false }));
  assert.notEqual(none[1], none[0], "Pi cannot save entries");
});

test("a session file that cannot be read gives a new address without an error", async (t) => {
  const [before, after] = await restart(t, (world, next) => {
    fs.rmSync(world.main);
    fs.mkdirSync(world.main);
    next.manager.write = () => {};
  });
  assert.notEqual(after, before);
});

test("a reload keeps the address before Pi writes the session file", async (t) => {
  for (const hubUp of [true, false]) {
    const world = new World(scratch(t));
    const manager = new SessionFile(world, world.main);
    fs.rmSync(world.main);
    manager.write = () => {};
    const a = await open(world, "A", { manager });
    world.setHub(hubUp);
    await a.shutdown("reload");
    world.live.delete("A");
    const next = await open(world, "A", { manager, holder: a.holder });
    assert.equal(next.client.peer, a.client.peer);
    await next.kill();
  }
});
