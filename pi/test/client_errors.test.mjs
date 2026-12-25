// Failures that the client must report, not hide.
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { PostboxClient, normalizeSubscriptionTarget } from "../src/client.mjs";
import registerPostboxExtension from "../src/index.mjs";

test("waitForReply fails when the connection ends inside the answer", { timeout: 10_000 }, async (t) => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json", "content-length": "500" });
    response.write('{"matched":', () => response.socket.destroy());
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const client = new PostboxClient({ baseUrl: `http://127.0.0.1:${server.address().port}`, token: "test", socketPath: "/nonexistent" });
  await assert.rejects(client.waitForReply({ threadId: "t1", timeoutMs: 1000 }), { code: "ECONNRESET" });
  // The start of a session waits for this one.
  assert.equal(await client.createWatcher().fetchHeadSeq(), null);
});

test("a target that names a kind without its id is an error, not a watch on everything", () => {
  for (const kind of ["thread", "artifact", "ask", "peer", "human_thread", "another"]) {
    assert.throws(() => normalizeSubscriptionTarget({ kind }), /subscription target/, kind);
    assert.throws(() => normalizeSubscriptionTarget({ kind, thread_id: " ", peer: 7 }), /subscription target/, kind);
  }
  assert.deepEqual(normalizeSubscriptionTarget({ kind: "thread", threadId: "t1" }), { kind: "thread", thread_id: "t1" });
  for (const all of [null, undefined, {}, { kind: "all" }]) assert.deepEqual(normalizeSubscriptionTarget(all), { kind: "all" });
});

test("an ask on the local socket refuses the options that the socket does not have", async () => {
  const client = new PostboxClient({ principal: "worker", socketPath: "/nonexistent" });
  client.usesHttpTransport = () => false;
  client.rpc = async (request) => request;
  for (const option of [{ wait: false }, { correlationId: "c1" }]) {
    await assert.rejects(client.ask({ to: "other", text: "ready?", ...option }), /local socket/);
  }
  assert.equal((await client.ask({ to: "other", text: "ready?" })).op, "ask");
});

test("heartbeats that keep failing give one warning, and one more after the next outage", async (t) => {
  const client = new PostboxClient({ principal: "worker", baseUrl: "http://127.0.0.1:9", token: "test", socketPath: "/nonexistent" });
  let works = false;
  let beats = 0;
  client.usesHttpTransport = () => true;
  client.register = async () => ({ event_seq: 0 });
  client.whoami = async () => ({ principal_id: "worker" });
  client.heartbeatPeer = async () => {
    beats += 1;
    if (!works) throw Object.assign(new Error("HTTP 500: the hub failed"), { status: 500 });
  };
  client.createWatcher = () => ({ on() {}, start() {}, stop() {}, state: { kind: "Live" } });
  const hooks = new Map();
  const pi = { registerTool() {}, registerCommand() {}, sendMessage() {}, on: (event, handler) => hooks.set(event, handler) };
  const warnings = [];
  registerPostboxExtension(pi, { client, heartbeatIntervalMs: 10, readTabLabel: async () => null });
  const ctx = { mode: "tui", hasUI: true, cwd: "/", ui: { notify: (text) => { if (/heartbeat/.test(text)) warnings.push(text); }, setStatus() {} } };
  await hooks.get("session_start")({}, ctx);
  t.after(() => hooks.get("session_shutdown")?.({}, ctx));
  const until = async (count) => {
    while (beats < count) await sleep(5);
    await new Promise((r) => setImmediate(r));
  };
  await until(8);
  assert.deepEqual(warnings, ["Postbox: 3 heartbeats in a row failed: HTTP 500: the hub failed"]);
  works = true;
  await until(beats + 2);
  works = false;
  await until(beats + 6);
  assert.equal(warnings.length, 2);
});
