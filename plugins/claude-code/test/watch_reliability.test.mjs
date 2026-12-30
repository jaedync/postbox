import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import * as mcpServer from "../mcp/server.mjs";

const { createMcpRequestHandler, parseWaitPage } = mcpServer;

function resolvePostboxBin() {
  if (process.env.POSTBOX_BIN && fs.existsSync(process.env.POSTBOX_BIN)) {
    return process.env.POSTBOX_BIN;
  }
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  const targetDirs = process.env.CARGO_TARGET_DIR
    ? [process.env.CARGO_TARGET_DIR]
    : [path.resolve(repoRoot, "../.shared-target"), path.join(repoRoot, "target")];
  const candidates = targetDirs.map((dir) => path.join(dir, "debug", "postbox"));
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (found) return found;
  throw new Error(
    `Compiled postbox binary not found. Set POSTBOX_BIN or build into ${candidates.join(" or ")}.`,
  );
}

async function listen(server, port = 0) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function stop(server) {
  if (!server.listening) return;
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function callTool(handler, name, args = {}) {
  const resp = await handler({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return resp?.result;
}

const toolData = (result) => JSON.parse(result.content[0].text);

/** Run postbox_watch against scripted `/api/wait` pages; the last page repeats. */
async function watchPages(t, pages, args) {
  const cursors = [];
  const server = http.createServer((req, res) => {
    const page = pages[Math.min(cursors.length, pages.length - 1)];
    cursors.push(new URL(req.url, "http://127.0.0.1").searchParams.get("since"));
    res.writeHead(page.status, { "Content-Type": page.html ? "text/html" : "application/json" });
    res.end(page.html ?? JSON.stringify(page.json));
  });
  const port = await listen(server);
  const stderr = t.mock.method(process.stderr, "write", () => true);
  const handler = createMcpRequestHandler({
    autoRegister: false,
    env: {},
    peer: "watcher@host",
    ensureConnection: () => ({ serverUrl: `http://127.0.0.1:${port}` }),
  });
  try {
    const result = await callTool(handler, "postbox_watch", args);
    return { result, cursors, stderr: stderr.mock.calls.map((c) => c.arguments[0]).join("") };
  } finally {
    stderr.mock.restore();
    await handler.shutdown();
    await stop(server);
  }
}

test("sliced waits continue past five minutes unless the caller sets a deadline", async t => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const slices = [];
  const server = http.createServer((req, res) => {
    req.resume();
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/artifacts") return sendJson(res, 201, { artifact: { id: "a" }, event_seq: 1 });
    const cursor = Number(url.searchParams.get("since"));
    const slice = Number(url.searchParams.get("timeout_ms"));
    slices.push(slice);
    now += slice;
    if (cursor < 15) return sendJson(res, 408, { timeout: true, last_seq: cursor + 1 });
    sendJson(res, 200, { matched: true, event: { seq: 16, kind: "ask_failed", reason: "peer_offline" } });
  });
  const port = await listen(server);
  const handler = createMcpRequestHandler({ autoRegister: false, env: {},
    ensureConnection: () => ({ serverUrl: "http://127.0.0.1:" + port }) });
  t.after(async () => { await handler.shutdown(); await stop(server); });
  const watch = timeout_ms => callTool(handler, "postbox_watch", { since: 1, ask_id: "a", timeout_ms }).then(toolData);
  assert.equal((await watch()).event?.reason, "peer_offline");
  const asked = toolData(await callTool(handler, "postbox_ask_human", {
    title: "Choose", fields: [{ type: "confirm", id: "ok", label: "OK" }], wait: true,
  }));
  assert.equal(asked.result.matched, true);
  assert.equal((await watch(330_000)).last_seq, 15);
  assert.equal(slices.at(-1), 5_000);
  assert.ok(slices.every(ms => ms > 0 && ms <= 25_000));
});

test("long ask timeouts pass through, and unsafe integers fail validation", () => {
  const args = { to: "reader", text: "status", timeout_ms: 900_000 };
  assert.equal(mcpServer.validateToolArgs("postbox_ask", args).timeout_ms, args.timeout_ms);
  assert.throws(() => mcpServer.validateToolArgs("postbox_ask", { ...args, timeout_ms: 2 ** 53 }));
});

test("thread pages retain their filter and cover all rows exactly once", async t => {
  const rows = Array.from({ length: 431 }, (_, id) => ({ id }));
  const server = http.createServer((req, res) => {
    assert.equal(req.url, "/api/threads?phase=inbox");
    sendJson(res, 200, rows);
  });
  const port = await listen(server);
  const handler = createMcpRequestHandler({ autoRegister: false, env: {},
    ensureConnection: () => ({ serverUrl: "http://127.0.0.1:" + port }) });
  t.after(async () => { await handler.shutdown(); await stop(server); });
  for (const limit of [37, 200]) {
    const seen = [];
    while (seen.length < rows.length) {
      const page = toolData(await callTool(handler, "postbox_threads", { bucket: "inbox", limit, offset: seen.length }));
      assert.ok(page.threads.length > 0 && page.threads.length <= limit);
      seen.push(...page.threads);
      assert.equal(page.next_offset, seen.length < rows.length ? seen.length : null);
    }
    assert.deepEqual(seen, rows);
  }
});

test("a 403 retry uses the reset cursor and the original deadline", async t => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const seen = [];
  const server = http.createServer((req, res) => {
    req.resume();
    if (!req.url.startsWith("/api/wait?")) return sendJson(res, 200, {});
    const query = new URL(req.url, "http://localhost").searchParams;
    seen.push([query.get("since"), query.get("timeout_ms")]);
    if (seen.length === 1) {
      now += 25_000;
      return sendJson(res, 408, { timeout: true, cursor_reset: true, last_seq: 10 });
    }
    if (seen.length === 2) {
      now += 4_000;
      return sendJson(res, 403, {});
    }
    now += 1_080;
    return sendJson(res, 200, { matched: true, event: { seq: 11, kind: "thread_reply" } });
  });
  const port = await listen(server);
  const handler = createMcpRequestHandler({ env: {}, peer: "reader",
    ensureConnection: () => ({ serverUrl: "http://127.0.0.1:" + port }) });
  t.after(async () => { await handler.shutdown(); await stop(server); });
  const result = toolData(await callTool(handler, "postbox_watch", { thread_id: "t", since: 99, timeout_ms: 30_000 }));
  assert.deepEqual(seen, [["99", "25000"], ["10", "5000"], ["10", "1000"]]);
  assert.equal(result.timeout, true);
  assert.equal(result.last_seq, 10);
});

for (const end of ["cancel", "shutdown"]) {
  test(end + " stops an open wait before a late answer can trigger pickup", async t => {
    const waiting = Promise.withResolvers();
    let acks = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      if (req.url.startsWith("/api/wait?")) return waiting.resolve(res);
      if (req.url.endsWith("/delivery/ack")) acks++;
      sendJson(res, 200, { artifact: { id: "art" }, event_seq: 1 });
    });
    const port = await listen(server);
    const handler = createMcpRequestHandler({ autoRegister: false, env: {},
      ensureConnection: () => ({ serverUrl: "http://127.0.0.1:" + port }) });
    t.after(async () => { await handler.shutdown(); await stop(server); });
    const pending = end === "cancel"
      ? callTool(handler, "postbox_watch", { since: 1, artifact_id: "art" })
      : callTool(handler, "postbox_ask_human", { title: "Ready?", wait: true, fields: [{ type: "confirm", id: "ok", label: "OK" }] });
    const response = await waiting.promise;
    if (end === "shutdown") await handler.shutdown();
    else await handler({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
    sendJson(response, 200, { matched: true, event: { kind: "form_answered", seq: 2, server_rev: 1, artifact_id: "art", thread_id: "t" } });
    const result = await pending;
    assert.equal(acks, 0);
    assert.equal(result, undefined);
  });
}

test("stdio EOF aborts an endless watch without waiting for the next page", { timeout: 10_000 }, async t => {
  const waiting = Promise.withResolvers();
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url.startsWith("/api/wait?")) return waiting.resolve();
    sendJson(res, 200, {});
  });
  const port = await listen(server);
  const child = spawn(process.execPath, [path.resolve(import.meta.dirname, "../mcp/server.mjs")], {
    env: { POSTBOX_SERVER: "http://127.0.0.1:" + port, POSTBOX_TOKEN: crypto.randomUUID() },
    stdio: ["pipe", "ignore", "ignore"],
  });
  t.after(async () => { if (child.exitCode === null) child.kill(); await stop(server); });
  const exited = once(child, "exit");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "postbox_watch", arguments: { since: 0, thread_id: "t" } } }) + "\n");
  await waiting.promise;
  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
});

test("a final 408 carries the reset cursor even when its delivery takes extra time", async t => {
  const server = http.createServer((req, res) => {
    // Model a hub that waits for the entire slice, then sends its reset page.
    const ms = Number(new URL(req.url, "http://localhost").searchParams.get("timeout_ms"));
    setTimeout(() => sendJson(res, 408, { timeout: true, cursor_reset: true, last_seq: 10 }), ms + 5);
  });
  const port = await listen(server);
  const handler = createMcpRequestHandler({ autoRegister: false, env: {},
    ensureConnection: () => ({ serverUrl: "http://127.0.0.1:" + port }) });
  t.after(async () => { await handler.shutdown(); await stop(server); });
  const reply = toolData(await callTool(handler, "postbox_watch", { thread_id: "t", since: 99, timeout_ms: 100 }));
  assert.equal(reply.last_seq, 10);
});

test("watch expiry releases its caller without cancelling shared registration", { timeout: 5000 }, async t => {
  let registrations = 0;
  const retry = Promise.withResolvers();
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url === "/api/peers/register" && ++registrations === 2) return retry.resolve(res);
    if (req.url.startsWith("/api/wait?")) return sendJson(res, 403, {});
    sendJson(res, 200, {});
  });
  const port = await listen(server);
  const handler = createMcpRequestHandler({ env: {}, peer: "reader",
    ensureConnection: () => ({ serverUrl: "http://127.0.0.1:" + port }) });
  t.after(async () => { await stop(server); await handler.shutdown(); });
  const pending = callTool(handler, "postbox_watch", { since: 10, ask_id: "a", timeout_ms: 100 });
  const registration = await retry.promise;
  const result = toolData(await pending);
  assert.equal(result.timeout, true);
  assert.equal(result.last_seq, 10);
  assert.equal(registration.destroyed, false);
  sendJson(registration, 200, {});
  await handler.shutdown();
});

test("a cancelled queued watch completes even before Node assigns a socket", { timeout: 5000 }, async t => {
  const queued = Promise.withResolvers();
  t.mock.method(http.Agent.prototype, "addRequest", req => queued.resolve(req));
  const handler = createMcpRequestHandler({ autoRegister: false, env: {},
    ensureConnection: () => ({ serverUrl: "http://localhost" }) });
  const pending = callTool(handler, "postbox_watch", { thread_id: "t", since: 2 });
  const req = await queued.promise;
  await handler({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  assert.equal(await pending, undefined);
  assert.equal(req.destroyed, true);
  await handler.shutdown();
});

const HTML = "<html><body>gateway</body></html>";

test("an immediate HTML 408 backs off instead of starting a hot request loop", async (t) => {
  const { result, cursors, stderr } = await watchPages(t, [{ status: 408, html: HTML }], {
    artifact_id: "art-1",
    since: 5,
    timeout_ms: 600,
  });
  assert.ok(cursors.length <= 3, `expected at most 3 requests in 600 ms, saw ${cursors.length}`);
  assert.equal(result.isError, undefined);
  assert.deepEqual(
    toolData(result),
    {
      summary: "No matching Postbox event arrived before timeout (last_seq: 5). Start the next watch with since: 5, so that it also brings the events of the time between.",
      matched: false,
      timeout: true,
      last_seq: 5,
    },
  );
  assert.match(stderr, /retrying in 500ms \(attempt #1\)/);
});

test("malformed 408 and 200 pages keep the last confirmed cursor until a valid match", async (t) => {
  const event = { seq: 13, kind: "form_answered", artifact_id: "art-1", via: "human", answers: { ok: true } };
  const { result, cursors } = await watchPages(
    t,
    [
      { status: 408, json: { matched: false, timeout: true, last_seq: 12 } },
      { status: 408, json: { timeout: true, last_seq: "99", cursor_reset: true } },
      { status: 200, json: { matched: true, event: { kind: "form_answered" } } },
      { status: 200, json: { matched: true, event } },
    ],
    { artifact_id: "art-1", since: 5, timeout_ms: 5_000 },
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(toolData(result).event, event);
  assert.deepEqual(cursors, ["5", "12", "12", "12"]);
});

test("thread and artifact reply watches ask for replies only; peer and ask watches do not", async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    req.resume();
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/api/wait") {
      seen.push(url.searchParams.get("replies_only"));
      sendJson(res, 200, { matched: true, event: { seq: 9, kind: "thread_reply", thread_id: "thr-1", body: "ok" } });
    } else if (url.pathname === "/api/artifacts") {
      sendJson(res, 201, { artifact: { id: "art-1", thread_id: "thr-1" }, event_seq: 4 });
    } else {
      sendJson(res, 200, { event_seq: 5 });
    }
  });
  const port = await listen(server);
  const handler = createMcpRequestHandler({
    autoRegister: false,
    env: {},
    ensureConnection: () => ({ serverUrl: `http://127.0.0.1:${port}` }),
  });
  t.after(async () => {
    await handler.shutdown();
    await stop(server);
  });
  for (const target of [{ thread_id: "thr-1" }, { artifact_id: "art-1" }, { peer: "p@host" }, { ask_id: "ask-1" }]) {
    const result = await callTool(handler, "postbox_watch", { ...target, since: 1, timeout_ms: 1_000 });
    assert.equal(result.isError, undefined, JSON.stringify(result));
  }
  const asked = await callTool(handler, "postbox_ask_human", {
    title: "Go?",
    fields: [{ type: "confirm", id: "go", label: "Go?" }],
    wait: true,
    timeout_ms: 1_000,
  });
  assert.equal(asked.isError, undefined, JSON.stringify(asked));
  // A peer watch must still receive wake deliveries, which are state changes.
  assert.deepEqual(seen, ["true", "true", null, null, "true"]);
});

test("a read receipt and a state change do not end a thread reply watch on a real hub", async (t) => {
  const bin = resolvePostboxBin();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-reply-watch-"));
  const dataDir = path.join(root, "data");
  const probe = http.createServer();
  const port = await listen(probe);
  await stop(probe);
  const serverUrl = `http://127.0.0.1:${port}`;
  const boot = spawnSync(bin, ["--data-dir", dataDir, "token", "bootstrap", "--principal", "owner", "--label", "t"], {
    encoding: "utf8",
  });
  assert.equal(boot.status, 0, boot.stderr);
  const ownerToken = JSON.parse(boot.stdout).token;
  const hub = spawn(bin, ["serve", "--mode", "hub", "--addr", `127.0.0.1:${port}`, "--data-dir", dataDir], {
    stdio: "ignore",
  });
  let handler = null;
  t.after(async () => {
    await handler?.shutdown();
    const exited = once(hub, "exit");
    if (hub.kill("SIGTERM")) await exited;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const api = async (token, method, route, body) => {
    const res = await fetch(`${serverUrl}${route}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.ok(res.ok, `${method} ${route}: HTTP ${res.status} ${await res.clone().text()}`);
    return res.json();
  };
  const deadline = Date.now() + 10_000;
  for (;;) {
    let state;
    try {
      const res = await fetch(`${serverUrl}/healthz`);
      if (res.ok) break;
      state = `HTTP ${res.status}`;
    } catch (err) {
      state = err.cause?.code ?? err.message;
    }
    assert.ok(Date.now() < deadline, `test hub did not become healthy: ${state}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const { token } = await api(ownerToken, "POST", "/api/tokens", {
    scope: "agent",
    principal_id: "agent-server",
    label: "watcher",
  });
  handler = createMcpRequestHandler({
    env: {},
    peer: "watcher@host",
    homedir: root,
    ensureConnection: () => ({ serverUrl, token }),
  });

  const posted = toolData(await callTool(handler, "postbox_post", { title: "Plan", body: "Please review." }));
  const tid = posted.thread.id;
  const { last_seq: since } = await api(ownerToken, "GET", `/api/events/replay?thread_id=${tid}&since=0`);
  await api(ownerToken, "POST", `/api/threads/${tid}/read`, {});
  const claimed = await callTool(handler, "postbox_claim", { thread_id: tid });
  assert.equal(claimed.isError, undefined, JSON.stringify(claimed));
  await api(ownerToken, "POST", `/api/threads/${tid}/messages`, { kind: "message", body: "Ship it." });

  const kinds = (await api(ownerToken, "GET", `/api/events/replay?thread_id=${tid}&since=${since}`)).events.map((e) => e.kind);
  assert.equal(kinds[0], "thread_read");
  assert.ok(kinds.indexOf("thread_state_changed") < kinds.indexOf("thread_reply"), kinds.join());

  const watched = toolData(await callTool(handler, "postbox_watch", { thread_id: tid, since, timeout_ms: 5_000 }));
  assert.equal(watched.event.kind, "thread_reply");
  assert.equal(watched.event.body, "Ship it.");
});

const REGISTER = "/api/peers/register";
const HEARTBEAT = "/api/peers/heartbeat";

/** A hub that emits each route after its reply; `replies[route](n)` overrides the n-th reply. */
function fakeHub(replies = {}) {
  const hub = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hub.seen.push(req.url);
      const [status, body] = replies[req.url]?.(hub.count(req.url)) ?? [200, { address: "idle@host", handle: "idle" }];
      sendJson(res, status, body);
      hub.emit(req.url);
    });
  });
  hub.seen = [];
  hub.count = (route) => hub.seen.filter((seen) => seen === route).length;
  return hub;
}

async function waitFor(emitter, event) {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(new Error(`no ${event} within 5 s`)), 5_000);
  try {
    return await once(emitter, event, { signal: late.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Create an MCP session and observe its reconnect timers and its warnings. */
function idleSession(t, options) {
  const signals = new EventEmitter();
  const timers = [];
  const warnings = [];
  const realSetTimeout = globalThis.setTimeout;
  const maxDelay = options.reconnectMaxMs ?? 20;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    const timer = realSetTimeout(fn, ms, ...args);
    if (ms <= maxDelay || ms === options.reconnectBaseMs) {
      timers.push({ ms, timer });
      signals.emit("reconnect timer");
    }
    return timer;
  });
  const cleared = t.mock.method(globalThis, "clearTimeout");
  t.mock.method(process.stderr, "write", (line) => {
    warnings.push(line);
    signals.emit("warning");
    return true;
  });
  const handler = createMcpRequestHandler({
    env: {},
    parentCmdlines: [],
    peer: "idle@host",
    heartbeatIntervalMs: 10,
    reconnectBaseMs: 5,
    reconnectMaxMs: 20,
    ...options,
  });
  t.after(() => handler.shutdown());
  const wasCleared = ({ timer }) => cleared.mock.calls.some((call) => call.arguments[0] === timer);
  const initialize = () => handler({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  return { handler, initialize, signals, timers, warnings, wasCleared };
}

async function startHub(t, port = 0, replies = {}) {
  const hub = fakeHub(replies);
  t.after(() => stop(hub));
  return { hub, port: await listen(hub, port) };
}

async function unusedPort() {
  const probe = http.createServer();
  const port = await listen(probe);
  await stop(probe);
  return port;
}

test("an idle session registers again after a hub restart without a tool call", async (t) => {
  const { hub, port } = await startHub(t);
  const { handler, initialize } = idleSession(t, {
    ensureConnection: () => ({ serverUrl: `http://127.0.0.1:${port}` }),
  });
  await initialize();
  await waitFor(hub, HEARTBEAT);
  await stop(hub);
  const deadline = Date.now() + 5_000;
  while (handler.getSession().registered) {
    assert.ok(Date.now() < deadline, "a heartbeat must notice the outage");
    await new Promise((resolve) => setImmediate(resolve));
  }

  const { hub: restarted } = await startHub(t, port);
  await waitFor(restarted, HEARTBEAT);
  assert.equal(restarted.seen[0], REGISTER);
  assert.equal(restarted.count(REGISTER), 1);
  assert.equal(handler.getSession().registered, true);
});

test("a failed first registration retries through a refused connection and a 503", async (t) => {
  const port = await unusedPort();
  const { initialize, signals, timers, warnings } = idleSession(t, {
    ensureConnection: () => ({ serverUrl: `http://127.0.0.1:${port}` }),
  });
  await initialize();
  await waitFor(signals, "reconnect timer");
  const { hub } = await startHub(t, port, {
    [REGISTER]: (n) => (n === 1 ? [503, { error: "starting" }] : undefined),
  });
  await waitFor(hub, HEARTBEAT);
  assert.equal(hub.count(REGISTER), 2);
  assert.deepEqual(timers.slice(0, 2).map(({ ms }) => ms), [5, 10]);
  assert.ok(timers.every(({ timer }) => !timer.hasRef()), "a reconnect timer must not keep the process alive");
  assert.equal(warnings.length, 1, "one outage gives one warning");
});

test("permanent errors are reported once and not retried", async (t) => {
  const { hub, port } = await startHub(t, 0, { [REGISTER]: () => [403, { error: "read-only token" }] });
  const causes = {
    "HTTP 403": () => ({ serverUrl: `http://127.0.0.1:${port}` }),
    ERR_INVALID_URL: () => {
      throw Object.assign(new TypeError("Invalid URL"), { code: "ERR_INVALID_URL" });
    },
  };
  for (const [reason, ensureConnection] of Object.entries(causes)) {
    await t.test(reason, async (t) => {
      const { handler, initialize, signals, timers, warnings } = idleSession(t, { ensureConnection });
      await initialize();
      if (warnings.length === 0) await waitFor(signals, "warning");
      assert.equal(handler.getSession().registration, "Failed");
      await callTool(handler, "postbox_threads");
      assert.equal(handler.getSession().registration, "Failed");
      assert.equal(timers.length, 0);
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0].endsWith(`: ${reason}\n`), warnings[0]);
    });
  }
  assert.equal(hub.count(REGISTER), 2, "only initialize and the tool call may register");
});

test("a tool call during backoff replaces the timer and registers once", async (t) => {
  const port = await unusedPort();
  const { handler, initialize, signals, timers, wasCleared } = idleSession(t, {
    reconnectBaseMs: 60_000,
    reconnectMaxMs: 60_000,
    ensureConnection: () => ({ serverUrl: `http://127.0.0.1:${port}` }),
  });
  await initialize();
  await waitFor(signals, "reconnect timer");
  const [pending] = timers.filter(({ ms }) => ms === 60_000);
  const { hub } = await startHub(t, port);
  await Promise.all([callTool(handler, "postbox_threads"), callTool(handler, "postbox_threads")]);
  assert.equal(handler.getSession().registration, "Online");
  assert.equal(hub.count(REGISTER), 1);
  assert.ok(wasCleared(pending), "the reconnect timer must be cancelled");
});

test("shutdown cancels a pending reconnect", async (t) => {
  const port = await unusedPort();
  const { handler, initialize, signals, timers, wasCleared } = idleSession(t, {
    reconnectBaseMs: 60_000,
    reconnectMaxMs: 60_000,
    ensureConnection: () => ({ serverUrl: `http://127.0.0.1:${port}` }),
  });
  await initialize();
  await waitFor(signals, "reconnect timer");
  const [pending] = timers.filter(({ ms }) => ms === 60_000);
  await handler.shutdown();
  assert.ok(wasCleared(pending));
  assert.equal(handler.getSession().registration, "Closed");
});

test("an idle session does not start a stopped local daemon", async (t) => {
  const { hub, port } = await startHub(t);
  let resolved = 0;
  const { initialize, signals, timers } = idleSession(t, {
    ensureConnection: () => {
      resolved += 1;
      return { mode: "local", serverUrl: `http://127.0.0.1:${port}` };
    },
  });
  await initialize();
  await waitFor(hub, HEARTBEAT);
  await stop(hub);
  while (timers.length < 3) await waitFor(signals, "reconnect timer");
  assert.equal(resolved, 1, "only a tool call may resolve, and so start, a local daemon");

  const { hub: restarted } = await startHub(t, port);
  await waitFor(restarted, HEARTBEAT);
  assert.equal(resolved, 2);
});

test("registration transitions stay in a closed set and backoff is capped", () => {
  const { REGISTRATION_PHASES, createRegistrationState, transitionRegistrationState } = mcpServer;
  const delays = { baseDelayMs: 5, maxDelayMs: 20 };
  const events = [
    { type: "ATTEMPT" },
    { type: "REGISTERED" },
    { type: "FORGOTTEN" },
    { type: "ATTEMPT_FAILED", transient: true, ...delays },
    { type: "ATTEMPT_FAILED", transient: false, ...delays },
    { type: "CONNECTION_LOST", transient: true, ...delays },
    { type: "CONNECTION_LOST", transient: false, ...delays },
    { type: "SHUTDOWN" },
    { type: "UNKNOWN" },
  ];
  const reached = new Map();
  const queue = [createRegistrationState()];
  while (queue.length > 0) {
    const state = queue.pop();
    // Generation numbers are unbounded. Only equality with the active attempt matters.
    const key = JSON.stringify({ ...state, registrationGen: 0 });
    if (reached.has(key) || state.failures > 8) continue;
    reached.set(key, state);
    assert.ok(REGISTRATION_PHASES.includes(state.phase), key);
    assert.ok(Object.isFrozen(state));
    assert.ok(Number.isSafeInteger(state.registrationGen));
    assert.equal(Number.isFinite(state.delayMs), state.phase === "Backoff", key);
    assert.ok((state.delayMs ?? 0) <= 20, key);
    for (const event of events) {
      const { registrationGen } = state;
      const next = transitionRegistrationState(state, { ...event, registrationGen });
      const starts = event.type === "ATTEMPT" && ["Idle", "Failed", "Backoff"].includes(state.phase);
      assert.equal(next.registrationGen, registrationGen + Number(starts), key);
      if (["REGISTERED", "ATTEMPT_FAILED", "FORGOTTEN", "CONNECTION_LOST"].includes(event.type)) {
        const stale = { ...event, registrationGen: registrationGen - 1 };
        assert.equal(transitionRegistrationState(state, stale), state, event.type);
        const source = ["REGISTERED", "ATTEMPT_FAILED"].includes(event.type) ? "Registering" : "Online";
        assert.equal(next !== state, state.phase === source, event.type + " from " + key);
      }
      if (state.phase === "Closed") assert.equal(next, state, "Closed is terminal");
      if (next.phase === "Online" && state.phase !== "Online") {
        assert.deepEqual([state.phase, event.type], ["Registering", "REGISTERED"]);
      }
      if (next.phase === "Registering" && next !== state) assert.equal(event.type, "ATTEMPT");
      queue.push(next);
    }
  }
  assert.deepEqual(new Set([...reached.values()].map((s) => s.phase)), new Set(REGISTRATION_PHASES));
});

test("a wait page needs a match with an event number above zero, or a timeout with a cursor", () => {
  assert.deepEqual(parseWaitPage(200, { matched: true, event: { seq: 1 } }), { type: "MATCH", event: { seq: 1 } });
  assert.deepEqual(parseWaitPage(408, { timeout: true, last_seq: 0 }), { type: "SLICE_TIMEOUT", lastSeq: 0, cursorReset: false });
  for (const [status, page] of [
    [200, { matched: true, event: { seq: 0 } }],
    [200, { matched: false, event: { seq: 4 } }],
    [200, { event: { seq: 4 } }],
    [200, null],
    [408, { last_seq: 4 }],
    [408, { timeout: true, last_seq: -1 }],
  ]) assert.throws(() => parseWaitPage(status, page), { code: "ERR_INVALID_WAIT_PAGE" }, JSON.stringify(page));
});

test("Q6: MCP postbox_watch without since anchors head cursor and retains it across broken slices and 403 re-register", async (t) => {
  const seen = [];
  let waitAttempt = 0;
  let registered = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/api/peers/register") {
      registered += 1;
      sendJson(res, 200, { address: "watcher@host", handle: "watcher" });
      return;
    }
    if (url.pathname === "/api/peers/disconnect") {
      sendJson(res, 200, { status: "offline", peer: "watcher@host", failed_asks: 0, at: 1 });
      return;
    }
    seen.push(`${url.pathname}?${url.searchParams.toString()}`);
    if (url.pathname === "/api/events/replay") {
      sendJson(res, 200, { events: [], last_seq: 10, has_more: false, cursor_reset: true });
      return;
    }
    if (url.pathname === "/api/wait") {
      waitAttempt += 1;
      if (waitAttempt === 1) {
        // First slice breaks with 503.
        sendJson(res, 503, { error: "busy" });
        return;
      }
      if (waitAttempt === 2) {
        // Second slice returns 403 (simulating hub restart forgetting peer) so tools/call re-registers and retries.
        sendJson(res, 403, { error: "peer not registered" });
        return;
      }
      sendJson(res, 200, {
        matched: true,
        event: { seq: 11, kind: "peer_message", from: "other@host", to: "watcher@host", text: "kept-cursor" },
      });
      return;
    }
    res.writeHead(404).end();
  });
  const port = await listen(server);
  const stderr = t.mock.method(process.stderr, "write", () => true);
  const handler = createMcpRequestHandler({
    env: {},
    peer: "watcher@host",
    ensureConnection: () => ({ serverUrl: `http://127.0.0.1:${port}`, token: "tok" }),
  });
  t.after(async () => {
    stderr.mock.restore();
    await handler.shutdown();
    await stop(server);
  });

  const result = await callTool(handler, "postbox_watch", { peer: "watcher@host", timeout_ms: 5_000 });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.equal(toolData(result).event.seq, 11);
  assert.equal(registered, 2, "expected initial register plus re-register after 403");

  const replayReqs = seen.filter((u) => u.startsWith("/api/events/replay?"));
  const waitReqs = seen.filter((u) => u.startsWith("/api/wait?"));
  assert.equal(replayReqs.length, 1, `head probe should run once before anchoring: ${JSON.stringify(seen)}`);
  assert.equal(waitReqs.length, 3, `expected 3 wait attempts: ${JSON.stringify(waitReqs)}`);
  for (const w of waitReqs) {
    assert.ok(w.includes("since=10"), `every wait and retry must retain anchored since=10, got: ${w}`);
  }
});
