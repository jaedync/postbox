import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { setup, resolver } from "./child.mjs";
import { session } from "./session.mjs";
import { startup } from "./startup.mjs";
import { drain, openHub } from "./wire.mjs";

const resolve = await resolver();
const read = file => readFileSync(new URL(file, import.meta.url));
const manifest = JSON.parse(read("fv.json"));
const { traces } = manifest;

function decode(_key, value) {
  if (!value || typeof value !== "object") return value;
  if ("#bigint" in value) return Number(value["#bigint"]);
  if (value.tag === "Some") return value.value;
  return value.tag ?? value;
}

const actions = {
  init: "Begin", start: "Initialize Retry", call: "Call", dialError: "DialError DialRefused", stopped: "Stopped",
  connected: "Ready SyncThrow", regReply: "Accepted Unavailable Unauthorized Forbidden Reset",
  registerReply: "Accepted Reset", preflightReply: "Healthy Probe401 Probe403 Probe503 Timeout", heartbeat: "Pulse",
  pulseReply: "BeatOK Beat401 Beat403 Beat503 BeatReset", peerForgotten: "Peer403", peerLost: "Peer401 PeerReset", shutdown: "Shutdown",
  resolve: "Resolve", health: "Existing Launch", listening: "Listening", inspect: "Inspect",
};

async function withFixture(scenario, run) {
  const root = mkdtempSync(join(tmpdir(), "mcp-replay-"));
  const hub = await openHub();
  try {
    const child = setup(scenario, hub.addr);
    const options = { env: {}, dataDir: join(root, "data"), homedir: root, localAddr: hub.addr,
      binPath: process.execPath };
    if (scenario === "RemoteSession") options.serverUrl = "http://" + hub.addr;
    const h = scenario.endsWith("Session") ? session(hub, resolve, options, child)
      : startup(scenario, hub, resolve, options, child);
    // Even a mismatched trace must settle the resolver before removing its
    // directory. Otherwise a failed health check can trigger late bootstrap.
    try { await run(h, hub); } finally {
      await h.finish();
      assert.ok(hub.traffic.every(r => r.finished), "pending request after teardown");
    }
  } finally {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function compare(actual, expected, label) {
  // The mutation runner accepts this assertion only, not an import, timeout,
  // fixture error or copy mismatch. Name the first diverging state field.
  for (const [key, value] of Object.entries(expected)) {
    assert.deepEqual(actual[key], value, "MISMATCH trace " + label + " field " + key);
  }
}

async function play(states, index, events) {
  const scenario = states[0].scenario;
  const { fixture, isSession } = states[0]["mbt::nondetPicks"];
  assert.equal(scenario, isSession ? "Session" : fixture);
  await withFixture(scenario, async h => {
    for (const [i, state] of states.entries()) {
      const { op, p, d } = state;
      const action = state["mbt::actionTaken"];
      assert.equal(state.scenario, scenario);
      assert.ok(actions[action]?.split(" ").includes(op), action + ": " + op);
      assert.equal(i === 0, op === "Begin");
      const { r, b, code, previous } = state["mbt::nondetPicks"];
      for (const pick of [r, b, code]) if (pick !== "None") assert.equal(pick, op);
      if (i) {
        events.add(op);
        await h.drive(op, previous === true);
      }
      // These flags record changes between states. Compare the actual phases,
      // requests, handles and generations on both sides instead.
      const { stale, badBeat, badDial, badHealth, ...peer } = p;
      assert.ok(!stale && !badBeat && !badDial && !badHealth);
      compare(h.snapshot(), { ...(scenario === "Session" ? peer : d), consistent: true },
        [index, i, scenario, op].join(":"));
    }
  });
}

export async function replay() {
  const lines = gunzipSync(read(traces.out)).toString().trim().split("\n");
  assert.equal(lines.length, traces.n + traces.witnesses.length);
  const events = new Set();
  let steps = 0;
  for (const [index, line] of lines.entries()) {
    const doc = JSON.parse(line, decode);
    const meta = doc["#meta"];
    assert.deepEqual(meta, { format: "ITF", source: manifest.spec, check: traces.check, seed: traces.seed,
      ...(index < traces.n ? { index } : { witness: traces.witnesses[index - traces.n] }) });
    assert.ok(doc.states.length > 1 && doc.states.length <= traces.steps + 1);
    await play(doc.states, index, events);
    steps += doc.states.length - 1;
  }
  assert.deepEqual(events, new Set(Object.values(actions).slice(1).join(" ").split(" ")));
  return { traces: lines.length, steps, events: events.size };
}

// Deterministic schedules supplement the random walks. These also let an old
// response finish after a witness reaches its last model state.
export async function races() {
  const run = (ops, expected) => withFixture("Session", async h => {
    for (const op of ops.split(" ")) await h.drive(op);
    compare(h.snapshot(), { ...expected, consistent: true }, ops);
  });
  await run("Initialize DialError", { phase: "Failed", timers: 0, conn: false });
  await run("Initialize DialRefused", { phase: "Backoff", timers: 1, conn: false });
  await run("Initialize DialError Initialize Ready Accepted", { phase: "Online", gen: 2 });
  await run("Initialize Ready Accepted Peer401", { phase: "Failed", conn: false, timers: 0 });
  await run("Initialize Ready Accepted PeerReset", { phase: "Backoff", conn: false, timers: 1 });
  await withFixture("RemoteSession", async (h, hub) => {
    for (const op of ["Initialize", "Reset", "Retry", "Accepted"]) await h.drive(op);
    compare(h.snapshot(), { phase: "Online", gen: 2, conn: true, consistent: true }, "remote reconnect");
    assert.ok(hub.traffic.every(r => r.kind === "register"));
  });
  const probe = "Initialize Ready Reset Retry ";
  await run("Initialize Shutdown Ready", { phase: "Closed", conn: false, last: false, late: false });
  await run(probe + "Healthy Stopped", { phase: "Backoff", timers: 1, idleSpawn: false });
  await run(probe + "Healthy Call Call Stopped", { dial: "Connecting", tools: 2, idleSpawn: false });
  await run(probe + "Healthy Call Call Stopped Ready Accepted", { phase: "Online", gen: 3, tools: 0 });
  await run(probe + "Healthy Call Shutdown Stopped", { phase: "Closed", dial: "Quiet", tools: 0 });
  for (const end of ["cancel", "eof"]) await withFixture("Session", async h => {
    for (const op of (probe + "Healthy").split(" ")) await h.drive(op);
    const pending = h.handle({ jsonrpc: "2.0", id: 99, method: "tools/call",
      params: { name: "postbox_watch", arguments: { thread_id: "t", since: 1 } } });
    if (end === "cancel") await h.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99 } });
    else h.handle.cancelWaits();
    await h.drive("Stopped");
    compare(h.snapshot(), { phase: "Backoff", dial: "Quiet", timers: 1 }, end + " during idle recheck");
    assert.equal(await pending, null);
  });
  for (const prior of [true, false]) await withFixture("Session", async h => {
    for (const op of (probe + "Call Ready Reset Retry").split(" ")) await h.drive(op);
    compare(h.snapshot(), { probe: 3, older: 2, phase: "Registering" }, "two in flight");
    if (prior) await h.drive("Probe503", true);
    for (const op of ["Healthy", "Ready", "Accepted"]) await h.drive(op);
    if (!prior) await h.drive("Probe503");
    compare(h.snapshot(), { phase: "Online", gen: 3, interval: 3, conn: true }, "overlapping probes");
  });
  for (const reply of ["Healthy", "Probe401", "Probe403", "Probe503", "Timeout"]) {
    await run(probe + "Call Ready " + reply, { task: 2, requests: 1, phase: "Registering" });
    await run(probe + "Call Ready Reset Call Ready Accepted " + reply,
      { phase: "Online", gen: 3, interval: 3, conn: true, timers: 0 });
    await run(probe + "Shutdown " + reply, { phase: "Closed", conn: false, dial: "Quiet", timers: 0 });
  }
  // An already admitted tool can outlive both probes and begin generation four.
  await run(probe + "Call Probe401 Retry Probe403 Ready Accepted", { phase: "Online", gen: 4, timers: 0 });
  await run("Initialize Ready Accepted Pulse Peer403 Accepted Beat401", { phase: "Online", gen: 2, conn: true });
  await run("Initialize Ready Accepted Pulse Beat403", { phase: "Registering", task: 2 });
  await run("Initialize Ready Accepted Pulse Beat503", { phase: "Online", interval: 1 });
  await run("Initialize Ready Accepted Pulse BeatReset", { phase: "Backoff", conn: false, timers: 1 });
  await run("Initialize Ready Unavailable Retry Unavailable Retry Unavailable", { delay: 25, timers: 1 });
  await run("Initialize Ready Unavailable Shutdown", { phase: "Closed", timers: 0 });
  await run("Initialize Ready Unavailable Call", { phase: "Registering", timers: 0, task: 2 });
  await run("Initialize SyncThrow", { phase: "Failed", task: 0, requests: 0 });
  await run("Initialize SyncThrow Call Accepted", { phase: "Online", gen: 2, tools: 0 });
  await withFixture("Session", async (h, hub) => {
    for (let i = 0; i < 8; i++) h.call();
    await drain();
    compare(h.snapshot(), { tools: 8, consistent: true }, "parallel dial");
    assert.equal(hub.pending("dial").length, 1);
    await h.drive("Ready");
    compare(h.snapshot(), { tools: 8, task: 1, requests: 1 }, "parallel register");
    const task = h.handle.inspect().session.registerTask;
    await h.drive("Call");
    assert.equal(h.handle.inspect().session.registerTask, task);
    await h.drive("Accepted");
    assert.equal(h.responses.length, 9);
    assert.ok(h.responses.every(reply => reply.result && !reply.result.isError));
    assert.equal(hub.traffic.filter(r => r.kind === "register").length, 1);
  });
}
