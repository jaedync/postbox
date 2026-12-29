import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import register, { deriveSessionDisplayName } from "../src/index.mjs";
import { fakeClient, waitUntil } from "./helpers/fake_hub.mjs";

// The host's label overrides the tab and folder names under test.
test.beforeEach((t) => {
  for (const key of ["POSTBOX_NAME", "HERDR_TAB_NAME", "HERDR_SESSION_NAME"]) {
    const saved = process.env[key];
    if (saved === undefined) continue;
    delete process.env[key];
    t.after(() => { process.env[key] = saved; });
  }
});

function start({ readTabLabel, sessionName = undefined }) {
  const hooks = {};
  const registers = [];
  const heartbeats = [];
  const client = fakeClient({}, "pi-dev-de74@host");
  client.displayName = null;
  client.usesHttpTransport = () => true;
  client.register = async (body) => {
    registers.push(body);
    return { event_seq: 0 };
  };
  client.heartbeatPeer = async (body) => {
    heartbeats.push(body);
  };
  client.disconnect = async () => {};
  const watcher = new EventEmitter();
  watcher.start = watcher.stop = () => {};
  watcher.subscribe = () => ({ id: "watch", unsubscribe() {} });
  client.createWatcher = () => watcher;
  register(
    { registerTool() {}, registerCommand() {}, sendMessage() {}, on(name, hook) { hooks[name] = hook; } },
    { client, onError: assert.fail, heartbeatIntervalMs: 20, readTabLabel },
  );
  const ctx = { mode: "interactive", cwd: "/work/folder-name", sessionManager: { getSessionName: () => sessionName } };
  return { hooks, ctx, registers, heartbeats };
}

test("the first register carries the tab name, and a rename reaches the next heartbeat", async () => {
  let label = "Quant Scout";
  const s = start({ readTabLabel: async () => label });
  try {
    await s.hooks.session_start({}, s.ctx);
    assert.equal(s.registers[0]?.displayName, "quant-scout");
    label = "temp-owner-opus";
    await waitUntil(() => s.heartbeats.some((hb) => hb.displayName === "temp-owner-opus"), 2000);
  } finally {
    await s.hooks.session_shutdown({}, s.ctx);
  }
});

test("a Pi session name wins over the tab name; a failed read keeps the last name", async () => {
  const answers = ["first-tab", undefined, undefined];
  const named = start({ readTabLabel: async () => "tab-name", sessionName: "My Session" });
  const flaky = start({ readTabLabel: async () => (answers.length ? answers.shift() : undefined) });
  try {
    await named.hooks.session_start({}, named.ctx);
    assert.equal(named.registers[0]?.displayName, "my-session");
    await flaky.hooks.session_start({}, flaky.ctx);
    assert.equal(flaky.registers[0]?.displayName, "first-tab");
    await waitUntil(() => flaky.heartbeats.length >= 2, 2000);
    assert.ok(flaky.heartbeats.every((hb) => hb.displayName === "first-tab"), JSON.stringify(flaky.heartbeats));
  } finally {
    await named.hooks.session_shutdown({}, named.ctx);
    await flaky.hooks.session_shutdown({}, flaky.ctx);
  }
});

test("a slow tab read does not hold the first register for long", { timeout: 5_000 }, async () => {
  const s = start({ readTabLabel: () => new Promise(() => {}) });
  // The timer of the wait does not keep Node alive. In Pi the terminal does; here this one does.
  const alive = setInterval(() => {}, 1000);
  try {
    await s.hooks.session_start({}, s.ctx);
    assert.equal(s.registers[0]?.displayName, "folder-name");
  } finally {
    clearInterval(alive);
    await s.hooks.session_shutdown({}, s.ctx);
  }
});

test("deriveSessionDisplayName puts the Rex tab after the session name and before Herdr", () => {
  const home = "/home/developer";
  const env = { HERDR_TAB_NAME: "herdr-tab" };
  assert.equal(deriveSessionDisplayName({ sessionName: "pi", rexLabel: "rex-tab", cwd: "/w/x", homedir: home, env }), "pi");
  assert.equal(deriveSessionDisplayName({ rexLabel: "Rex Tab", cwd: "/w/x", homedir: home, env }), "rex-tab");
  assert.equal(deriveSessionDisplayName({ rexLabel: null, cwd: "/w/x", homedir: home, env }), "herdr-tab");
  // A reserved word is a label: the hub keeps it out of handles.
  assert.equal(deriveSessionDisplayName({ rexLabel: "owner", cwd: "/w/x", homedir: home, env: {} }), "owner");
});
