import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import {
  createDaemonState,
  deriveSessionDisplayName,
  detectHarness,
  detectModel,
  ensurePostboxConnection,
  httpJsonRequest,
  serversMatch,
  stopManagedDaemon,
  transitionDaemonState,
  validateLocalAddr,
} from "../mcp/daemon.mjs";
import { resolveConfiguredTarget } from "../hooks/session-hook.mjs";
import {
  backoffDelayMs,
  createMcpRequestHandler,
  detectAcpParentDeduplication,
  formatEventSummary,
  isTransientWaitError,
  TOOL_DEFINITIONS,
  transitionWatchState,
  validateToolArgs,
} from "../mcp/server.mjs";
import { draftPaths, publishPaths } from "../mcp/publish_files.mjs";

const SERVER_SCRIPT = path.resolve(import.meta.dirname, "../mcp/server.mjs");

// An agent session can start this suite. Its identity must not select the ACP deduplication path.
for (const name of ["POSTBOX_NAME", "POSTBOX_PARENT_PEER", "POSTBOX_PARENT_HARNESS"]) {
  delete process.env[name];
}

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

async function getFreePort() {
  const tryBind = (port) =>
    new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.on("error", (err) => {
        if (port !== 0 && err?.code === "EADDRINUSE") {
          resolve(null);
        } else {
          reject(err);
        }
      });
      srv.listen(port, "127.0.0.1", () => {
        const addr = srv.address();
        const bound = typeof addr === "object" && addr ? addr.port : 0;
        srv.close(() => resolve(bound));
      });
    });
  // Prefer ports outside Linux's default ephemeral range (32768-60999) so host outbound TCP
  // connections cannot race and steal the port between probe and daemon bind.
  for (let i = 0; i < 16; i += 1) {
    const candidate = 20_000 + Math.floor(Math.random() * 11_000);
    const bound = await tryBind(candidate);
    if (bound !== null) return bound;
  }
  return tryBind(0);
}

class StdioMcpClient {
  #proc;
  #pending = new Map();
  #nextId = 1;
  #buffer = "";
  #stderr = "";

  constructor(env) {
    this.#proc = spawn(process.execPath, [SERVER_SCRIPT], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#proc.stdout.setEncoding("utf8");
    this.#proc.stderr.setEncoding("utf8");
    this.#proc.stderr.on("data", (chunk) => {
      this.#stderr += chunk;
    });
    this.#proc.stdout.on("data", (chunk) => {
      this.#buffer += chunk;
      let nl = this.#buffer.indexOf("\n");
      while (nl !== -1) {
        const line = this.#buffer.slice(0, nl).trim();
        this.#buffer = this.#buffer.slice(nl + 1);
        if (line.length > 0) {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && this.#pending.has(msg.id)) {
            const { resolve, timer } = this.#pending.get(msg.id);
            clearTimeout(timer);
            this.#pending.delete(msg.id);
            resolve(msg);
          }
        }
        nl = this.#buffer.indexOf("\n");
      }
    });
    this.#proc.on("exit", (code, signal) => {
      for (const [id, entry] of this.#pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(
          new Error(
            `MCP server exited (code=${code}, signal=${signal}) while awaiting id=${id}\nstderr:\n${this.#stderr}`,
          ),
        );
      }
      this.#pending.clear();
    });
  }

  get stderr() {
    return this.#stderr;
  }

  request(method, params = {}, timeoutMs = 15_000) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`MCP request ${method} (id=${id}) timed out\nstderr:\n${this.#stderr}`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
      this.#proc.stdin.write(`${payload}\n`, "utf8");
    });
  }

  sendRaw(line, idForResponse = null, timeoutMs = 5_000) {
    return new Promise((resolve, reject) => {
      const key = idForResponse;
      if (key !== undefined) {
        const timer = setTimeout(() => {
          this.#pending.delete(key);
          reject(new Error(`MCP raw request timed out\nstderr:\n${this.#stderr}`));
        }, timeoutMs);
        this.#pending.set(key, { resolve, reject, timer });
      }
      this.#proc.stdin.write(`${line}\n`, "utf8");
      if (key === undefined) {
        resolve(null);
      }
    });
  }

  notify(method, params = {}) {
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params });
    this.#proc.stdin.write(`${payload}\n`, "utf8");
  }

  async close() {
    if (this.#proc.exitCode !== null) return;
    this.#proc.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#proc.kill("SIGKILL");
        resolve();
      }, 3000);
      this.#proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

test("daemon state machine enforces closed lifecycle transitions", () => {
  let state = createDaemonState();
  assert.equal(state.kind, "Idle");

  state = transitionDaemonState(state, { type: "RESOLVE" });
  assert.equal(state.kind, "Resolving");

  const remote = transitionDaemonState(state, {
    type: "REMOTE_CONNECTED",
    serverUrl: "https://hub.example.test",
    hasToken: true,
  });
  assert.equal(remote.kind, "RemoteReady");
  assert.equal(remote.serverUrl, "https://hub.example.test");

  let local = transitionDaemonState(state, {
    type: "START_BOOTSTRAP",
    dataDir: "/tmp/postbox",
    serverUrl: "http://127.0.0.1:7740",
  });
  assert.equal(local.kind, "Bootstrapping");

  local = transitionDaemonState(local, {
    type: "SPAWN_LOCAL",
    dataDir: "/tmp/postbox",
    serverUrl: "http://127.0.0.1:7740",
    pid: 4242,
  });
  assert.equal(local.kind, "Starting");
  assert.equal(local.pid, 4242);

  local = transitionDaemonState(local, {
    type: "LOCAL_HEALTHY",
    dataDir: "/tmp/postbox",
    serverUrl: "http://127.0.0.1:7740",
    pid: 4242,
    spawned: true,
  });
  assert.equal(local.kind, "LocalReady");
  assert.equal(local.spawned, true);

  // Invalid transition from Idle directly to LocalReady is ignored safely.
  const unchanged = transitionDaemonState(createDaemonState(), {
    type: "LOCAL_HEALTHY",
    dataDir: "/tmp/postbox",
    serverUrl: "http://127.0.0.1:7740",
    pid: 1,
    spawned: true,
  });
  assert.equal(unchanged.kind, "Idle");
});

test("MCP stdio JSON-RPC handles initialize, tools/list, invalid tool, and parse errors", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-proto-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const env = {
    PATH: process.env.PATH,
    HOME: root,
    XDG_DATA_HOME: path.join(root, "xdg"),
    POSTBOX_SERVER: "http://127.0.0.1:1",
  };
  const mcp = new StdioMcpClient(env);
  t.after(() => mcp.close());

  const init = await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "test-harness", version: "1.0.0" },
  });
  assert.equal(init.jsonrpc, "2.0");
  assert.equal(init.result.serverInfo.name, "postbox");
  assert.equal(init.result.serverInfo.version, "0.5.0");
  assert.ok(init.result.capabilities.tools);

  mcp.notify("notifications/initialized");

  const list = await mcp.request("tools/list");
  const names = list.result.tools.map((tool) => tool.name);
  assert.equal(names.length, 19);
  for (const expected of [
    "postbox_status",
    "postbox_open_ui",
    "postbox_threads",
    "postbox_publish",
    "postbox_ask_human",
    "postbox_watch",
    "postbox_send",
    "postbox_ask",
    "postbox_reply",
    "postbox_peers",
    "postbox_post",
    "postbox_claim",
    "postbox_handoff",
    "postbox_snooze",
    "postbox_settle",
    "postbox_search",
    "postbox_whoami",
    "postbox_react",
    "postbox_mark_read",
  ]) {
    assert.ok(names.includes(expected), `missing tool ${expected}`);
  }

  const invalidTool = await mcp.request("tools/call", {
    name: "postbox_does_not_exist",
    arguments: {},
  });
  assert.ok(invalidTool.error, "unknown tool must return JSON-RPC error");
  assert.equal(invalidTool.error.code, -32602);

  const singular = await mcp.request("tools/call", { name: "postbox_thread", arguments: {} });
  assert.equal(singular.error.code, -32602);
  assert.match(singular.error.message, /postbox_threads.*postbox_post/);

  const badValidation = await mcp.request("tools/call", {
    name: "postbox_watch",
    arguments: { thread_id: "t-1", artifact_id: "a-1" },
  });
  assert.equal(badValidation.result.isError, true);
  assert.match(badValidation.result.content[0].text, /at most one/i);

  const parseErr = await mcp.sendRaw("{bad json", null);
  assert.equal(parseErr.error.code, -32700);
});

test("postbox_publish advertises an opt-in boolean summary and rejects non-booleans", () => {
  const tool = TOOL_DEFINITIONS.find((item) => item.name === "postbox_publish");
  const option = tool.inputSchema.properties.summary;
  assert.equal(option?.type, "boolean");
  assert.match(option.description, /event_seq/);
  const args = { title: "Report", body: "Report body" };
  assert.equal(validateToolArgs("postbox_publish", args).summary, false);
  assert.equal(validateToolArgs("postbox_publish", { ...args, summary: false }).summary, false);
  assert.throws(() => validateToolArgs("postbox_publish", { ...args, summary: "yes" }), /summary.*boolean/);
});

test("postbox_publish sends 150 KB of HTML but can return just a receipt over MCP stdio", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-receipt-"));
  const localAddr = `127.0.0.1:${await getFreePort()}`;
  const mcp = new StdioMcpClient({
    PATH: process.env.PATH,
    HOME: path.join(root, "home"),
    XDG_DATA_HOME: root,
    POSTBOX_BIN: resolvePostboxBin(),
    POSTBOX_LOCAL_ADDR: localAddr,
  });
  t.after(async () => {
    await mcp.close();
    await stopManagedDaemon(path.join(root, "postbox"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
  mcp.notify("notifications/initialized");
  const call = async (name, args) => {
    const { result } = await mcp.request("tools/call", { name, arguments: args });
    assert.equal(result.isError, undefined);
    return result.content[0].text;
  };
  const { thread } = JSON.parse(await call("postbox_post", { title: "Review" }));
  const body = "<p>test row</p>".repeat(10_000);
  assert.equal(Buffer.byteLength(body), 150_000);
  const args = { title: "Report", kind: "html", body, thread_id: thread.id };
  const full = JSON.parse(await call("postbox_publish", args));
  assert.ok(full.revision.body_text === body, "default response must keep the original body");
  assert.ok(full.revision.rendered_html.includes("test row"));
  assert.equal(full.revision.rev, 1);

  const text = await call("postbox_publish", { ...args, artifact_id: full.artifact.id, summary: true });
  const bytes = Buffer.byteLength(text);
  assert.ok(bytes < 1024, `summary was ${bytes} bytes`);
  const { event_seq, ...receipt } = JSON.parse(text);
  assert.ok(Number.isSafeInteger(event_seq) && event_seq >= full.event_seq);
  assert.deepEqual(receipt, {
    artifact: {
      id: full.artifact.id, kind: "html", title: "Report", private: true,
      current_rev: 2, server_rev: 0, thread_id: thread.id,
    },
    warning_count: 0,
    web_ui_url: `http://${localAddr}/a/${full.artifact.id}`,
  });
  const { threads } = JSON.parse(await call("postbox_threads", { phase: "waiting_agent" }));
  assert.ok(threads.some((item) => item.id === thread.id && item.artifact_id === full.artifact.id));

  const site = path.join(root, "site");
  fs.mkdirSync(site);
  fs.writeFileSync(path.join(site, "p.html"), "<title>From disk</title><script src=a.js></script><img src=no.png>");
  fs.writeFileSync(path.join(site, "a.js"), "1");
  const disk = JSON.parse(await call("postbox_publish", { path: path.join(site, "p.html"), artifact_id: full.artifact.id }));
  assert.deepEqual([disk.artifact.title, disk.artifact.kind, disk.artifact.current_rev], ["From disk", "html", 3]);
  assert.equal(disk.web_ui_url, receipt.web_ui_url);
  assert.equal(disk.warnings[0], "p.html:1: no.png does not exist");
});

test("postbox_publish keeps summary local, omits warning snippets, and flags incomplete receipts", async (t) => {
  const marker = "long form description";
  let request;
  let status = 201;
  let response = {
    artifact: {
      id: "a1", title: "Question", kind: "form", private: true, thread_id: null,
      current_rev: 1, server_rev: 0, extra: marker,
    },
    revision: { payload: { description: marker } },
    warnings: [{ snippet: marker }],
    event_seq: 0,
  };
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    request = JSON.parse(body);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(response));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const handler = createMcpRequestHandler({
    autoRegister: false,
    env: {},
    ensureConnection: () => ({ serverUrl: `http://127.0.0.1:${server.address().port}` }),
  });
  t.after(() => handler.shutdown());
  const call = (id) => handler({
    jsonrpc: "2.0", id, method: "tools/call",
    params: {
      name: "postbox_publish",
      arguments: { title: "Question", kind: "form", payload: { description: marker }, summary: true },
    },
  });
  const { result } = await call(1);
  assert.equal(result.isError, undefined);
  assert.equal(request.payload.description, marker);
  assert.ok(!Object.hasOwn(request, "summary"));
  const text = result.content[0].text;
  assert.ok(!text.includes(marker));
  assert.equal(JSON.parse(text).warning_count, 1);
  assert.equal(JSON.parse(text).event_seq, 0);
  response = { revision: { body_text: marker } };
  const invalid = await call(2);
  assert.equal(invalid.result.isError, true);
  assert.match(invalid.result.content[0].text, /check the inbox/i);
  assert.ok(!invalid.result.content[0].text.includes(marker));

  status = 400;
  response = { error: "form requires fields" };
  const rejected = await call(3);
  assert.equal(rejected.result.isError, true);
  assert.equal(JSON.parse(rejected.result.content[0].text).error, response.error);
});

test("formatEventSummary identifies the thread and phase for clock transitions", () => {
  assert.equal(formatEventSummary({
    kind: "thread_state_changed", seq: 8, actor: "clock", thread_id: "t1", phase: "waiting_agent",
  }), "Thread t1 moved to waiting_agent [#8]");
});

test("end-to-end auto-local daemon boot, bootstrap, publish, threads, form watch, IPC, and teardown", async (t) => {
  const binPath = resolvePostboxBin();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-e2e-"));
  const xdgDir = path.join(root, "xdg");
  const dataDir = path.join(xdgDir, "postbox");
  const port = await getFreePort();
  const localAddr = `127.0.0.1:${port}`;
  const expectedUrl = `http://${localAddr}`;

  const env = {
    PATH: process.env.PATH,
    HOME: path.join(root, "home"),
    XDG_DATA_HOME: xdgDir,
    POSTBOX_BIN: binPath,
    POSTBOX_LOCAL_ADDR: localAddr,
  };

  const mcp = new StdioMcpClient(env);
  t.after(async () => {
    await mcp.close();
    await stopManagedDaemon(dataDir);
    fs.rmSync(root, { recursive: true, force: true });
  });

  await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
  mcp.notify("notifications/initialized");

  // 1. postbox_status triggers zero-setup local bootstrap + daemon spawn!
  const statusResp = await mcp.request("tools/call", {
    name: "postbox_status",
    arguments: {},
  });
  assert.equal(statusResp.result.isError, undefined, JSON.stringify(statusResp.result));
  const statusData = JSON.parse(statusResp.result.content[0].text);
  assert.equal(statusData.mode, "local");
  assert.equal(statusData.server_url, expectedUrl);
  assert.equal(statusData.web_ui_url, expectedUrl);
  assert.equal(statusData.health.status, "ok");
  assert.equal(typeof statusData.peer_count, "number");

  // Verify credentials.json was written with 0600 permissions and PID file exists.
  const credsPath = path.join(dataDir, "credentials.json");
  assert.ok(fs.existsSync(credsPath), "credentials.json must be bootstrapped");
  if (process.platform !== "win32") {
    const mode = fs.statSync(credsPath).mode & 0o777;
    assert.equal(mode, 0o600, `expected 0600 credentials.json, got ${mode.toString(8)}`);
  }
  const savedCreds = JSON.parse(fs.readFileSync(credsPath, "utf8"));
  assert.ok(typeof savedCreds.token === "string" && savedCreds.token.length > 0);
  assert.equal(savedCreds.scope, "agent", "auto-bootstrapped local MCP credential must be agent-scoped");
  assert.ok(fs.existsSync(path.join(dataDir, "postbox.pid")), "PID file must exist");
  // Secret token must NEVER appear in stderr logs.
  assert.ok(!mcp.stderr.includes(savedCreds.token), "token must never appear in stderr");

  // 2. postbox_open_ui returns exact URL without respawning daemon.
  const uiResp = await mcp.request("tools/call", {
    name: "postbox_open_ui",
    arguments: {},
  });
  assert.equal(uiResp.result.isError, undefined);
  const uiData = JSON.parse(uiResp.result.content[0].text);
  assert.equal(uiData.url, expectedUrl);
  assert.equal(uiData.mode, "local");

  // 3. postbox_publish creates a Markdown artifact cleanly.
  const pubResp = await mcp.request("tools/call", {
    name: "postbox_publish",
    arguments: {
      title: "Plugin E2E Report",
      kind: "markdown",
      body: "# E2E Report\nAll checks passed.",
    },
  });
  assert.equal(pubResp.result.isError, undefined, JSON.stringify(pubResp.result));
  const pubData = JSON.parse(pubResp.result.content[0].text);
  assert.ok(pubData.artifact.id);
  assert.equal(pubData.revision.rev, 1);
  assert.ok(pubData.web_ui_url.startsWith(expectedUrl));

  // 4. postbox_ask_human publishes a form + postbox_watch receives real human answer via /api/wait.
  const askHumanResp = await mcp.request("tools/call", {
    name: "postbox_ask_human",
    arguments: {
      title: "Release decision",
      description: "Approve v0.3 release?",
      fields: [{ type: "confirm", id: "ship", label: "Ship release", required: true }],
      wait: false,
    },
  });
  assert.equal(askHumanResp.result.isError, undefined, JSON.stringify(askHumanResp.result));
  const askHumanData = JSON.parse(askHumanResp.result.content[0].text);
  assert.ok(askHumanData.artifact_id);
  assert.ok(askHumanData.thread_id);
  assert.match(
    askHumanData.watch_command,
    new RegExp(
      `^postbox watch --artifact ${askHumanData.artifact_id} --since ${askHumanData.event_seq} --as-peer [^\\s]+ --once$`,
    ),
  );
  assert.match(askHumanData.delivery_note, /Start watch_command in a background task immediately/);
  const watchPromise = mcp.request("tools/call", {
    name: "postbox_watch",
    arguments: {
      artifact_id: askHumanData.artifact_id,
      since: askHumanData.event_seq ?? 0,
      timeout_ms: 5000,
    },
  });

  // Bootstrapped agent token cannot forge a human form answer.
  const deniedAnswer = await fetch(`${expectedUrl}/api/artifacts/${askHumanData.artifact_id}/answers`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${savedCreds.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      expected_rev: 0,
      answers: { ship: true },
    }),
  });
  assert.equal(deniedAnswer.status, 403, await deniedAnswer.clone().text());

  // Submit form answer as human using local browser passwordless LAN session.
  const lanSessionRes = await fetch(`${expectedUrl}/api/auth/lan-session`, {
    method: "POST",
    headers: { Origin: expectedUrl },
  });
  assert.equal(lanSessionRes.status, 200, await lanSessionRes.clone().text());
  const lanCookie = lanSessionRes.headers.get("set-cookie")?.split(";")[0];
  assert.ok(lanCookie, "local browser LAN session must issue a human session cookie");

  const answerRes = await fetch(`${expectedUrl}/api/artifacts/${askHumanData.artifact_id}/answers`, {
    method: "POST",
    headers: {
      Cookie: lanCookie,
      Origin: expectedUrl,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      expected_rev: 0,
      answers: { ship: true },
    }),
  });
  assert.equal(answerRes.status, 200, await answerRes.clone().text());

  const watchResp = await watchPromise;
  assert.equal(watchResp.result.isError, undefined, JSON.stringify(watchResp.result));
  const watchData = JSON.parse(watchResp.result.content[0].text);
  assert.equal(watchData.matched, true);
  assert.equal(watchData.event.kind, "form_answered");
  assert.equal(watchData.event.via, "human");
  assert.equal(watchData.event.answers.ship, true);
  assert.match(watchData.summary, /Owner \(via: human\)/);
  assert.match(watchData.summary, /- ship: true/);

  // 5. postbox_threads returns the thread created above.
  const threadsResp = await mcp.request("tools/call", {
    name: "postbox_threads",
    arguments: { bucket: "all" },
  });
  assert.equal(threadsResp.result.isError, undefined);
  const threadsData = JSON.parse(threadsResp.result.content[0].text);
  assert.ok(threadsData.threads.some((th) => th.id === askHumanData.thread_id));

  // 6. Peer IPC: postbox_send + postbox_ask + postbox_reply + cycle detection surfacing.
  // Register two peers via HTTP.
  for (const peerName of ["alpha@local", "beta@local"]) {
    const reg = await fetch(`${expectedUrl}/api/peers/register`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${savedCreds.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ peer: peerName, cwd: root }),
    });
    assert.equal(reg.status, 200);
  }

  const sendResp = await mcp.request("tools/call", {
    name: "postbox_send",
    arguments: { from: "alpha@local", to: "beta@local", text: "hello beta" },
  });
  assert.equal(sendResp.result.isError, undefined, JSON.stringify(sendResp.result));

  // Self-ask or 2-peer wait cycle triggers deadlock cycle error surfacing.
  const pendingAsk = mcp.request("tools/call", {
    name: "postbox_ask",
    arguments: {
      from: "alpha@local",
      to: "beta@local",
      text: "need status",
      timeout_ms: 4000,
      wait: true,
    },
  });
  // Wait deterministically for alpha -> beta ask to be registered on the hub, then beta asks alpha to trigger cycle!
  let askMsg = null;
  const askDeadline = Date.now() + 3_000;
  while (Date.now() < askDeadline) {
    const res = await fetch(`${expectedUrl}/api/peers/inbox/${encodeURIComponent("beta@local")}`, {
      headers: { Authorization: `Bearer ${savedCreds.token}` },
    });
    if (res.ok) {
      const inbox = await res.json();
      if (Array.isArray(inbox)) {
        askMsg = inbox.find((m) => m.kind === "ask") ?? null;
        if (askMsg) break;
      }
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(askMsg, "beta must have pending ask");
  const cycleResp = await mcp.request("tools/call", {
    name: "postbox_ask",
    arguments: {
      from: "beta@local",
      to: "alpha@local",
      text: "loop back",
      timeout_ms: 2000,
      wait: true,
    },
  });
  assert.equal(cycleResp.result.isError, true, "deadlock cycle must return tool error");
  assert.match(cycleResp.result.content[0].text, /cycle/i);

  // Now reply via postbox_reply using the ask drained above so pendingAsk completes cleanly.

  const replyResp = await mcp.request("tools/call", {
    name: "postbox_reply",
    arguments: {
      ask_id: askMsg.correlation_id,
      from: "beta@local",
      text: "all green",
    },
  });
  assert.equal(replyResp.result.isError, undefined, JSON.stringify(replyResp.result));

  const askDone = await pendingAsk;
  assert.equal(askDone.result.isError, undefined, JSON.stringify(askDone.result));
  const askDoneData = JSON.parse(askDone.result.content[0].text);
  assert.equal(askDoneData.reply, "all green");

  // 7. Forum & identity MCP tools: whoami, post, react, mark_read, search, peers, settle.
  const whoamiResp = await mcp.request("tools/call", { name: "postbox_whoami", arguments: {} });
  assert.equal(whoamiResp.result.isError, undefined, JSON.stringify(whoamiResp.result));
  const whoami = JSON.parse(whoamiResp.result.content[0].text);
  assert.ok(whoami.handle && whoami.handle.length > 0);

  const postResp = await mcp.request("tools/call", {
    name: "postbox_post",
    arguments: { title: "Forum MCP Thread", body: "Checking forum reactions and read receipts." },
  });
  assert.equal(postResp.result.isError, undefined, JSON.stringify(postResp.result));
  const posted = JSON.parse(postResp.result.content[0].text);
  assert.ok(posted.thread?.id && posted.message?.id);

  const reactResp = await mcp.request("tools/call", {
    name: "postbox_react",
    arguments: { thread_id: posted.thread.id, message_id: posted.message.id, emoji: "👍" },
  });
  assert.equal(reactResp.result.isError, undefined, JSON.stringify(reactResp.result));
  const reactData = JSON.parse(reactResp.result.content[0].text);
  assert.equal(reactData.toggled, true);
  assert.equal(reactData.reactions[0].emoji, "👍");

  const readResp = await mcp.request("tools/call", {
    name: "postbox_mark_read",
    arguments: { thread_id: posted.thread.id, last_read_message_id: posted.message.id },
  });
  assert.equal(readResp.result.isError, undefined, JSON.stringify(readResp.result));

  const searchResp = await mcp.request("tools/call", {
    name: "postbox_search",
    arguments: { query: "reactions" },
  });
  assert.equal(searchResp.result.isError, undefined, JSON.stringify(searchResp.result));
  const searchData = JSON.parse(searchResp.result.content[0].text);
  assert.ok(searchData.hits.some((h) => h.thread_id === posted.thread.id));

  const peersResp = await mcp.request("tools/call", { name: "postbox_peers", arguments: {} });
  assert.equal(peersResp.result.isError, undefined, JSON.stringify(peersResp.result));

  const claimResp = await mcp.request("tools/call", {
    name: "postbox_claim",
    arguments: { thread_id: posted.thread.id },
  });
  assert.equal(claimResp.result.isError, undefined, JSON.stringify(claimResp.result));

  const settleResp = await mcp.request("tools/call", {
    name: "postbox_settle",
    arguments: { thread_id: posted.thread.id },
  });
  assert.equal(settleResp.result.isError, undefined, JSON.stringify(settleResp.result));

  // Clean teardown stops managed daemon and removes PID file.
  const stopped = await stopManagedDaemon(dataDir);
  assert.equal(stopped, true);
  assert.equal(fs.existsSync(path.join(dataDir, "postbox.pid")), false);
});

test("Antigravity plugin bundles exact synced MCP server, daemon, skill, and brand logo", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  const pairs = [
    ["plugins/claude-code/mcp/server.mjs", "plugins/antigravity/mcp/server.mjs"],
    ["plugins/claude-code/mcp/daemon.mjs", "plugins/antigravity/mcp/daemon.mjs"],
    ["pi/src/channels.mjs", "plugins/antigravity/mcp/channels.mjs"],
    ["skill/postbox/SKILL.md", "plugins/antigravity/skills/postbox/SKILL.md"],
    ["web/icon.svg", "plugins/antigravity/assets/logo.svg"],
  ];
  for (const [src, dst] of pairs) {
    assert.equal(
      fs.readFileSync(path.join(repoRoot, dst), "utf8"),
      fs.readFileSync(path.join(repoRoot, src), "utf8"),
      `${dst} must stay byte-identical to ${src}`,
    );
  }
});

test("remote hub mode: POSTBOX_SERVER never spawns a local daemon", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-remote-"));
  const xdgDir = path.join(root, "xdg");
  const dataDir = path.join(xdgDir, "postbox");

  const requests = [];
  const remoteHub = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization ?? null });
    if (req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", service: "postbox" }));
      return;
    }
    if (req.url === "/api/peers") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ address: "hub-agent@remote", status: "online" }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => remoteHub.listen(0, "127.0.0.1", resolve));
  const addr = remoteHub.address();
  const remoteUrl = `http://127.0.0.1:${addr.port}`;

  const env = {
    PATH: process.env.PATH,
    HOME: path.join(root, "home"),
    XDG_DATA_HOME: xdgDir,
    POSTBOX_SERVER: remoteUrl,
    POSTBOX_TOKEN: "pbx_remote_hub_token_test",
    // Point POSTBOX_BIN at a non-existent path to prove it is never invoked!
    POSTBOX_BIN: path.join(root, "nonexistent-postbox-binary"),
  };

  const mcp = new StdioMcpClient(env);
  t.after(async () => {
    await mcp.close();
    remoteHub.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Also test ensurePostboxConnection directly.
  const directConn = await ensurePostboxConnection({ env, homedir: env.HOME });
  assert.equal(directConn.mode, "remote");
  assert.equal(directConn.spawned, false);
  assert.equal(directConn.pid, null);
  assert.equal(directConn.serverUrl, remoteUrl);

  await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
  mcp.notify("notifications/initialized");

  const statusResp = await mcp.request("tools/call", {
    name: "postbox_status",
    arguments: {},
  });
  assert.equal(statusResp.result.isError, undefined, JSON.stringify(statusResp.result));
  const data = JSON.parse(statusResp.result.content[0].text);
  assert.equal(data.mode, "remote");
  assert.equal(data.server_url, remoteUrl);
  assert.equal(data.peer_count, 1);

  // Zero local files spawned.
  assert.equal(fs.existsSync(path.join(dataDir, "postbox.pid")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "postbox.db")), false);
  assert.ok(requests.some((r) => r.url === "/healthz"));
  assert.ok(requests.some((r) => r.url === "/api/peers" && r.auth === "Bearer pbx_remote_hub_token_test"));
});

test("remote credentials.json never spawns a local daemon even when POSTBOX_SERVER is unset", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-remotecreds-"));
  const xdgDir = path.join(root, "xdg");
  const dataDir = path.join(xdgDir, "postbox");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const credsPath = path.join(dataDir, "credentials.json");
  fs.writeFileSync(
    credsPath,
    JSON.stringify({ server: "https://hub.example.test/", token: "pbx_saved_remote_token" }),
    { mode: 0o600 },
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const conn = await ensurePostboxConnection({
    env: {
      PATH: process.env.PATH,
      HOME: path.join(root, "home"),
      XDG_DATA_HOME: xdgDir,
      POSTBOX_BIN: path.join(root, "missing-binary"),
    },
    homedir: path.join(root, "home"),
  });
  assert.equal(conn.mode, "remote");
  assert.equal(conn.serverUrl, "https://hub.example.test");
  assert.equal(conn.token, "pbx_saved_remote_token");
  assert.equal(conn.spawned, false);
  assert.equal(fs.existsSync(path.join(dataDir, "postbox.pid")), false);
});

test("postbox_publish surfaces 422 PublishScanner secret refusals and session-hook stays non-blocking", async (t) => {
  const binPath = resolvePostboxBin();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-scan-"));
  const xdgDir = path.join(root, "xdg");
  const dataDir = path.join(xdgDir, "postbox");
  const port = await getFreePort();
  const localAddr = `127.0.0.1:${port}`;
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(root, "home"),
    XDG_DATA_HOME: xdgDir,
    POSTBOX_BIN: binPath,
    POSTBOX_LOCAL_ADDR: localAddr,
  };

  const mcp = new StdioMcpClient(env);
  t.after(async () => {
    await mcp.close();
    await stopManagedDaemon(dataDir);
    fs.rmSync(root, { recursive: true, force: true });
  });

  await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
  mcp.notify("notifications/initialized");

  // Trigger secret refusal through real PublishScanner.
  const syntheticToken = `${"pbx"}_${"1a2b3c4d".repeat(4)}`;
  const refused = await mcp.request("tools/call", {
    name: "postbox_publish",
    arguments: {
      title: "Accidental secret",
      kind: "markdown",
      body: `token=${syntheticToken}`,
    },
  });
  assert.equal(refused.result.isError, true);
  const errObj = JSON.parse(refused.result.content[0].text);
  assert.equal(errObj.status, 422);
  assert.equal(errObj.code, "secret_detected");

  // Verify non-blocking session-hook exits 0 and prints valid JSON on session-start.
  const hookScript = path.resolve(import.meta.dirname, "../hooks/session-hook.mjs");
  const hookOut = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookScript, "session-start"], {
      env: { ...env, POSTBOX_SERVER: `http://${localAddr}` },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (c) => {
      stdout += c.toString();
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout }));
  });
  assert.equal(hookOut.code, 0);
  const parsedHook = JSON.parse(hookOut.stdout);
  assert.equal(parsedHook.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(parsedHook.hookSpecificOutput.additionalContext, /Postbox online/);
});

test("two concurrent MCP sessions sharing one agent token get distinct handles, live presence, isolated leases, and peer messaging", async (t) => {
  const binPath = resolvePostboxBin();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-multi-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = await getFreePort();
  const addr = `127.0.0.1:${port}`;
  const serverUrl = `http://${addr}`;

  // Bootstrap owner token, start hub, then mint one shared agent token for two concurrent sessions.
  const boot = spawnSync(
    binPath,
    ["--data-dir", dataDir, "token", "bootstrap", "--principal", "owner", "--label", "multi-test"],
    { encoding: "utf8" },
  );
  assert.equal(boot.status, 0, boot.stderr);
  const ownerToken = JSON.parse(boot.stdout).token;

  const daemon = spawn(binPath, ["serve", "--mode", "hub", "--addr", addr, "--data-dir", dataDir], {
    stdio: "ignore",
  });
  const deadline = Date.now() + 10_000;
  let healthy = false;
  let lastHealthErr = null;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${serverUrl}/healthz`);
      if (r.ok) {
        healthy = true;
        break;
      }
      lastHealthErr = new Error(`HTTP ${r.status}`);
    } catch (err) {
      lastHealthErr = err;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(healthy, true, `test hub did not become healthy (${lastHealthErr?.message ?? "timeout"})`);

  const tokRes = await fetch(`${serverUrl}/api/tokens`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ownerToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ scope: "agent", principal_id: "agent-server", label: "shared-machine" }),
  });
  assert.equal(tokRes.status, 201, "failed to create shared agent token");
  const agentToken = (await tokRes.json()).token;

  const baseEnv = {
    PATH: process.env.PATH,
    HOME: path.join(root, "home"),
    POSTBOX_SERVER: serverUrl,
    POSTBOX_TOKEN: agentToken,
  };
  const mcpA = new StdioMcpClient({ ...baseEnv, HERDR_PANE_ID: "w1:p1" });
  const mcpB = new StdioMcpClient({ ...baseEnv, HERDR_PANE_ID: "w1:p2" });

  t.after(async () => {
    await mcpA.close();
    await mcpB.close();
    daemon.kill("SIGTERM");
    fs.rmSync(root, { recursive: true, force: true });
  });

  await mcpA.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "antigravity", version: "1.0.0" },
  });
  await mcpB.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "antigravity", version: "1.0.0" },
  });

  const statusA = JSON.parse((await mcpA.request("tools/call", { name: "postbox_status", arguments: {} })).result.content[0].text);
  const statusB = JSON.parse((await mcpB.request("tools/call", { name: "postbox_status", arguments: {} })).result.content[0].text);

  assert.ok(statusA.peer && statusB.peer, "both sessions must derive peer addresses");
  assert.notEqual(statusA.peer, statusB.peer);
  assert.ok(statusA.handle && statusB.handle, "both sessions must receive server-assigned handles");
  assert.notEqual(statusA.handle, statusB.handle);
  assert.ok(statusB.peer_count >= 2, `expected both peers online, got ${statusB.peer_count}`);

  // Session A creates and claims a thread; Session B cannot settle Session A's lease.
  const posted = JSON.parse(
    (
      await mcpA.request("tools/call", {
        name: "postbox_post",
        arguments: { title: "Crucible soak run", body: "Starting soak check." },
      })
    ).result.content[0].text,
  );
  const tid = posted.thread.id;
  const claimA = await mcpA.request("tools/call", { name: "postbox_claim", arguments: { thread_id: tid } });
  assert.equal(claimA.result.isError, undefined, JSON.stringify(claimA.result));

  const settleB = await mcpB.request("tools/call", { name: "postbox_settle", arguments: { thread_id: tid } });
  assert.equal(settleB.result.isError, true, "session B must not settle session A's lease");

  // Session A hands off to any, then Session B claims and settles cleanly.
  const handoffA = await mcpA.request("tools/call", {
    name: "postbox_handoff",
    arguments: { thread_id: tid, to: "any", note: "Ready for phase sampling check" },
  });
  assert.equal(handoffA.result.isError, undefined, JSON.stringify(handoffA.result));

  const claimB = await mcpB.request("tools/call", { name: "postbox_claim", arguments: { thread_id: tid } });
  assert.equal(claimB.result.isError, undefined, JSON.stringify(claimB.result));
  const settleB2 = await mcpB.request("tools/call", { name: "postbox_settle", arguments: { thread_id: tid } });
  assert.equal(settleB2.result.isError, undefined, JSON.stringify(settleB2.result));

  // Direct peer messaging A -> B and reactive peer watch on B.
  const sent = await mcpA.request("tools/call", {
    name: "postbox_send",
    arguments: { to: statusB.peer, text: "Benchmarks passed on gpu-worker" },
  });
  assert.equal(sent.result.isError, undefined, JSON.stringify(sent.result));

  const watchedB = JSON.parse(
    (
      await mcpB.request("tools/call", {
        name: "postbox_watch",
        arguments: { peer: statusB.peer, since: 0, timeout_ms: 2000 },
      })
    ).result.content[0].text,
  );
  assert.equal(watchedB.matched, true);
  assert.equal(watchedB.event.from, statusA.peer);
  assert.equal(watchedB.event.text, "Benchmarks passed on gpu-worker");
  assert.match(watchedB.summary, /^Message from .*: Benchmarks passed on gpu-worker/);
});

test("formatEventSummary formats events cleanly and MCP watch/ask_human automatically ack delivery", async (t) => {
  const partial = formatEventSummary({ kind:'form_answered', via:'human', answers:{}, feedback:'Neither option.' });
  assert.ok(partial.includes('Neither option.'));
  assert.ok(!partial.includes('(empty)'));
  const peerSummary = formatEventSummary({
    seq: 8,
    kind: "peer_message",
    from: "agent-server::pi-worker@host",
    text: "Please check build #4",
    thread_id: "thr-4",
    ask_id: "ask-4",
  });
  assert.match(peerSummary, /^Message from pi-worker@host: Please check build #4/);
  assert.match(peerSummary, /thread: thr-4/);
  assert.match(peerSummary, /postbox_reply\(ask_id: "ask-4"\)/);
  assert.equal(peerSummary.includes("agent-server::"), false);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-ack-"));
  const ackRequests = [];
  let separateReply = false;
  const mockHub = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      if (req.url === "/api/peers/register" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ address: body?.peer ?? "mcp@local", handle: "sage-lark" }));
        return;
      }
      if (req.url === "/api/peers/disconnect" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/api/threads" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "thr-ack-1", slug: body?.slug ?? "form" }));
        return;
      }
      if (req.url === "/api/artifacts" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            artifact: {
              id: "art-ack-1",
              ...(body?.create_thread ? { thread_id: "thr-ack-1" } : {}),
            },
            event_seq: 42,
          }),
        );
        return;
      }
      if (req.url === "/api/threads/thr-ack-1/command" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, event_seq: 43 }));
        return;
      }
      if (req.url?.startsWith("/api/wait?") && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            matched: true,
            event: separateReply ? { seq: 45, kind: 'thread_reply', thread_id: 'thr-ack-1', via: 'human', body:'Thanks' } : {
              seq: 44,
              kind: "form_answered",
              artifact_id: "art-ack-1",
              thread_id: "thr-ack-1",
              via: "human",
              server_rev: 3,
              artifact_rev: 2,
              unanswered: ['target'],
              gate_decision: 'answered',
              feedback: 'Try a different target.\nNot this one.',
              answers: { approve: true, notes: "" },
            },
          }),
        );
        return;
      }
      if (req.url === "/api/threads/thr-ack-1/delivery/ack" && req.method === "POST") {
        ackRequests.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, stage: body?.stage }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });

  await new Promise((resolve) => mockHub.listen(0, "127.0.0.1", resolve));
  const serverUrl = `http://127.0.0.1:${mockHub.address().port}`;
  const mcp = new StdioMcpClient({
    PATH: process.env.PATH,
    HOME: path.join(root, "home"),
    XDG_DATA_HOME: path.join(root, "xdg"),
    POSTBOX_SERVER: serverUrl,
    POSTBOX_TOKEN: "pbx_mock_ack_token",
  });
  t.after(async () => {
    await mcp.close();
    mockHub.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} });

  // 1. postbox_ask_human(wait: false) returns exact watch_command and delivery_note.
  const noWaitResp = await mcp.request("tools/call", {
    name: "postbox_ask_human",
    arguments: {
      title: "Approve rollout",
      fields: [{ type: "confirm", id: "approve", label: "Approve?", required: true }],
      wait: false,
    },
  });
  assert.equal(noWaitResp.result.isError, undefined, JSON.stringify(noWaitResp.result));
  const noWaitData = JSON.parse(noWaitResp.result.content[0].text);
  assert.match(
    noWaitData.watch_command,
    /^postbox watch --artifact art-ack-1 --since 42 --as-peer [^\s]+ --once$/,
  );
  assert.equal(
    noWaitData.delivery_note,
    "Start watch_command in a background task immediately so you wake up reactively when the human submits this form.",
  );

  // 2. postbox_watch fires POST /api/threads/thr-ack-1/delivery/ack (stage: picked_up) and formats summary cleanly.
  const watchResp = await mcp.request("tools/call", {
    name: "postbox_watch",
    arguments: { artifact_id: "art-ack-1", since: 43, timeout_ms: 2000 },
  });
  assert.equal(watchResp.result.isError, undefined, JSON.stringify(watchResp.result));
  const watchData = JSON.parse(watchResp.result.content[0].text);
  assert.match(watchData.summary, /Owner \(via: human\)/);
  assert.match(watchData.summary, /- approve: true/);
  assert.equal(watchData.summary.includes("notes"), false);
  assert.equal(ackRequests.length, 1);
  assert.match(watchData.summary, /gate: answered/);
  assert.ok(watchData.summary.includes('Unanswered: ["target"]'));
  assert.ok(watchData.summary.includes('Feedback: ' + JSON.stringify(watchData.event.feedback)));
  assert.deepEqual(ackRequests[0], { stage: "picked_up", artifact_id: "art-ack-1", server_rev: 3 });

  // 3. postbox_ask_human(wait: true) also fires picked_up delivery ack and returns clean summary.
  const waitResp = await mcp.request("tools/call", {
    name: "postbox_ask_human",
    arguments: {
      title: "Approve rollout sync",
      fields: [{ type: "confirm", id: "approve", label: "Approve?", required: true }],
      wait: true,
      timeout_ms: 2000,
    },
  });
  assert.equal(waitResp.result.isError, undefined, JSON.stringify(waitResp.result));
  const waitData = JSON.parse(waitResp.result.content[0].text);
  assert.match(waitData.summary, /Owner \(via: human\)/);
  assert.match(waitData.summary, /- approve: true/);
  assert.equal(ackRequests.length, 2);
  assert.deepEqual(ackRequests[1], { stage: "picked_up", artifact_id: "art-ack-1", server_rev: 3 });
  separateReply = true;
  const reply = await mcp.request('tools/call', {
    name:'postbox_watch', arguments:{thread_id:'thr-ack-1',since:44,timeout_ms:2000},
  });
  assert.equal(JSON.parse(reply.result.content[0].text).event.kind, 'thread_reply');
  assert.equal(ackRequests.length, 2, 'A separate reply must not mark an answer as picked up');
});

test("MCP deriveSessionDisplayName enforces priority order, home-dir skip, reserved names, and client fallback", () => {
  const home = "/home/developer";

  assert.equal(
    deriveSessionDisplayName({
      env: {
        POSTBOX_NAME: "Custom Agent!",
        AGY_CONVERSATION_TITLE: "Ignored Title",
      },
      cwd: "/work/postbox",
      clientName: "antigravity",
      homedir: home,
    }),
    "custom-agent",
  );

  assert.equal(
    deriveSessionDisplayName({
      env: {
        AGY_CONVERSATION_TITLE: "Postbox v0.5 Harnesses",
        HERDR_TAB_NAME: "herdr-tab",
      },
      cwd: "/work/postbox",
      clientName: "antigravity",
      homedir: home,
    }),
    "postbox-v0.5-harnesses",
  );

  assert.equal(
    deriveSessionDisplayName({
      env: {
        CLAUDE_SESSION_NAME: "Refactor Auth",
        HERDR_TAB_NAME: "herdr-tab",
      },
      cwd: "/work/postbox",
      clientName: "claude-code",
      homedir: home,
    }),
    "refactor-auth",
  );

  assert.equal(
    deriveSessionDisplayName({
      env: { HERDR_TAB_NAME: "gpu-bench" },
      cwd: "/work/postbox",
      clientName: "antigravity",
      homedir: home,
    }),
    "gpu-bench",
  );

  assert.equal(
    deriveSessionDisplayName({
      env: {},
      cwd: "/work/v05-harnesses",
      clientName: "antigravity",
      homedir: home,
    }),
    "v05-harnesses",
  );

  // Home directory skip falls back to short client name.
  assert.equal(
    deriveSessionDisplayName({
      env: {},
      cwd: home,
      clientName: "antigravity",
      homedir: home,
    }),
    "agy",
  );
  assert.equal(
    deriveSessionDisplayName({
      env: {},
      cwd: home,
      clientName: "claude-code",
      homedir: home,
    }),
    "claude-code",
  );

  // Reserved names are filtered out and fall through cleanly.
  assert.equal(
    deriveSessionDisplayName({
      env: { POSTBOX_NAME: "owner", AGY_SESSION_NAME: "human" },
      cwd: home,
      clientName: "antigravity",
      homedir: home,
    }),
    "agy",
  );
});

test("MCP server sends display_name on register/heartbeat and X-Postbox-Name on all HTTP requests", async (t) => {
  const requests = [];
  const mockHub = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({
        method: req.method,
        url: req.url,
        nameHeader: req.headers["x-postbox-name"] ?? null,
        body,
      });
      if (req.url === "/healthz") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.url === "/api/peers/register" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ address: body?.peer ?? "agy@local", handle: body?.display_name ?? "agy" }));
        return;
      }
      if (req.url === "/api/peers/heartbeat" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.url === "/api/peers/disconnect" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.url === "/api/peers" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      if (req.url === "/api/me" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ principal_id: "agy@local", handle: req.headers["x-postbox-name"] ?? "agy" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => mockHub.listen(0, "127.0.0.1", resolve));
  t.after(() => mockHub.close());

  const serverUrl = `http://127.0.0.1:${mockHub.address().port}`;
  const dynEnv = { AGY_CONVERSATION_TITLE: "Crucible Benchmark" };
  const handle = createMcpRequestHandler({
    env: dynEnv,
    cwd: "/home/developer",
    homedir: "/home/developer",
    heartbeatIntervalMs: 40,
    ensureConnection: async () => ({
      mode: "remote",
      serverUrl,
      token: "pbx_mock_name_token",
      spawned: false,
    }),
  });
  t.after(() => handle.shutdown());

  await handle({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "antigravity", version: "1.0.0" },
    },
  });

  const statusResp = await handle({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "postbox_status", arguments: {} },
  });
  assert.equal(statusResp.result.isError, undefined);

  const regReq = requests.find((r) => r.url === "/api/peers/register");
  assert.ok(regReq, "expected register request");
  assert.equal(regReq.body.display_name, "crucible-benchmark");
  assert.equal(regReq.nameHeader, "crucible-benchmark");

  const peersReq = requests.find((r) => r.url === "/api/peers");
  assert.ok(peersReq, "expected /api/peers request");
  assert.equal(peersReq.nameHeader, "crucible-benchmark");

  // Update title env -> next heartbeat sends updated display_name and X-Postbox-Name.
  dynEnv.AGY_CONVERSATION_TITLE = "Crucible Release";
  const hbDeadline = Date.now() + 2_000;
  while (
    !requests.some((r) => r.url === "/api/peers/heartbeat" && r.body?.display_name === "crucible-release") &&
    Date.now() < hbDeadline
  ) {
    await new Promise((r) => setTimeout(r, 5));
  }

  const hbReq = requests.find(
    (r) => r.url === "/api/peers/heartbeat" && r.body?.display_name === "crucible-release",
  );
  assert.ok(hbReq, `expected heartbeat with updated display_name, got: ${JSON.stringify(requests)}`);
  assert.equal(hbReq.nameHeader, "crucible-release");
});

test("postbox_ask_human uses atomic create_thread (zero orphan threads on failure) and roots/list resolves plugin cwd", async (t) => {
  const requests = [];
  const mockHub = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({
        method: req.method,
        url: req.url,
        nameHeader: req.headers["x-postbox-name"] ?? null,
        body,
      });
      if (req.url === "/api/peers/register" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ address: body?.peer ?? "agy-1234@local", handle: body?.display_name ?? "agy" }));
        return;
      }
      if (req.url === "/api/peers/heartbeat" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, handle: body?.display_name ?? "agy" }));
        return;
      }
      if (req.url === "/api/peers/disconnect" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/api/artifacts" && req.method === "POST") {
        res.writeHead(422, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "publish refused by security scanner", code: "private_infra_detected" }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });

  await new Promise((resolve) => mockHub.listen(0, "127.0.0.1", resolve));
  const serverUrl = `http://127.0.0.1:${mockHub.address().port}`;
  t.after(() => mockHub.close());

  let currentRoot = { uri: "file:///home/developer/dev/crucible", name: "crucible" };
  const handle = createMcpRequestHandler({
    env: { POSTBOX_CLIENT_NAME: "antigravity" },
    cwd: "/home/developer/.gemini/config/plugins/postbox",
    homedir: "/home/developer",
    heartbeatIntervalMs: 60_000,
    requestClient: async (method) => {
      assert.equal(method, "roots/list");
      return {
        roots: [currentRoot],
      };
    },
    ensureConnection: async () => ({
      mode: "remote",
      serverUrl,
      token: "pbx_mock_atomic_token",
      spawned: false,
    }),
  });
  t.after(() => handle.shutdown());

  await handle({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: { roots: { listChanged: true } },
      clientInfo: { name: "antigravity", version: "1.0.0" },
    },
  });

  // Plugin install directory must NOT leak `postbox` into peer address.
  const initialPeer = handle.getSession().peer;
  assert.ok(initialPeer && !initialPeer.includes("postbox"), `unexpected plugin peer: ${initialPeer}`);

  // Trigger roots/list via notifications/initialized and verify workspace discovery reports crucible.
  await handle({ jsonrpc: "2.0", method: "notifications/initialized" });
  const rootDeadline = Date.now() + 2_000;
  while (
    !requests.some(
      (r) =>
        (r.url === "/api/peers/register" || r.url === "/api/peers/heartbeat") &&
        r.body?.display_name === "crucible",
    ) &&
    Date.now() < rootDeadline
  ) {
    await new Promise((r) => setTimeout(r, 5));
  }

  const rootReport = requests.find(
    (r) =>
      (r.url === "/api/peers/register" || r.url === "/api/peers/heartbeat") &&
      r.body?.display_name === "crucible",
  );
  assert.ok(rootReport, `expected roots/list register or heartbeat for crucible, got: ${JSON.stringify(requests)}`);
  assert.equal(rootReport.body.cwd, "/home/developer/dev/crucible");

  // Changing workspace root triggers heartbeat with updated display_name and cwd.
  currentRoot = { uri: "file:///home/developer/dev/kiln", name: "kiln" };
  await handle({ jsonrpc: "2.0", method: "notifications/roots/list_changed" });
  const kilnDeadline = Date.now() + 2_000;
  while (
    !requests.some((r) => r.url === "/api/peers/heartbeat" && r.body?.display_name === "kiln") &&
    Date.now() < kilnDeadline
  ) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const changedHb = requests.find(
    (r) => r.url === "/api/peers/heartbeat" && r.body?.display_name === "kiln",
  );
  assert.ok(changedHb, `expected heartbeat after roots/list_changed for kiln, got: ${JSON.stringify(requests)}`);
  assert.equal(changedHb.body.cwd, "/home/developer/dev/kiln");

  // Failed postbox_ask_human must NOT call POST /api/threads at all (zero orphan threads).
  const errResp = await handle({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "postbox_ask_human",
      arguments: {
        title: "Soak approval",
        fields: [{ type: "confirm", id: "ok", label: "Run soak?" }],
      },
    },
  });
  assert.equal(errResp.result.isError, true);
  assert.equal(
    requests.filter((r) => r.url === "/api/threads").length,
    0,
    "postbox_ask_human must not call POST /api/threads separately before POST /api/artifacts",
  );
  const artReq = requests.find((r) => r.url === "/api/artifacts");
  assert.equal(artReq?.body?.create_thread, true);
  assert.equal(artReq?.nameHeader, "kiln");
});

test("detectHarness, detectModel, and detectAcpParentDeduplication cover all harnesses, config fallbacks, and ACP dedup rules", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-detect-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Harness detection priority: POSTBOX_HARNESS -> clientInfo.name -> env markers -> "mcp".
  assert.equal(detectHarness({ env: { POSTBOX_HARNESS: "Codex" }, clientName: "claude-code" }), "codex");
  assert.equal(detectHarness({ env: {}, clientName: "antigravity" }), "antigravity");
  assert.equal(detectHarness({ env: {}, clientName: "agy-cli" }), "antigravity");
  assert.equal(detectHarness({ env: {}, clientName: "claude-code" }), "claude-code");
  assert.equal(detectHarness({ env: {}, clientName: "codex-cli" }), "codex");
  assert.equal(detectHarness({ env: { CLAUDE_CODE: "1" } }), "claude-code");
  assert.equal(detectHarness({ env: { CODEX_HOME: "/tmp/codex" } }), "codex");
  assert.equal(detectHarness({ env: { ANTIGRAVITY: "1" } }), "antigravity");
  assert.equal(detectHarness({ env: {} }), "mcp");

  // Model detection priority + safe config file fallback (never reading secrets).
  fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".claude", "settings.json"),
    JSON.stringify({ model: "claude-opus-4-6" }),
    "utf8",
  );
  fs.mkdirSync(path.join(root, ".codex"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".codex", "config.toml"),
    'model = "gpt-5.4"\n[mcp_servers.postbox]\nmodel = "ignored-in-table"\n',
    "utf8",
  );

  assert.equal(
    detectModel({ env: { POSTBOX_MODEL: "custom/m1", ANTHROPIC_MODEL: "claude-sonnet-4-6" }, homedir: root }),
    "custom/m1",
  );
  assert.equal(
    detectModel({ env: { GEMINI_MODEL: "gemini-2.5-pro" }, homedir: root, harness: "antigravity" }),
    "gemini-2.5-pro",
  );
  assert.equal(
    detectModel({ env: {}, homedir: root, harness: "claude-code" }),
    "claude-opus-4-6",
  );
  assert.equal(
    detectModel({ env: {}, homedir: root, harness: "codex" }),
    "gpt-5.4",
  );
  assert.equal(
    detectModel({
      env: {},
      homedir: root,
      harness: "antigravity",
      clientInfo: { name: "antigravity", model: "gemini-2.5-flash" },
    }),
    "gemini-2.5-flash",
  );

  // ACP deduplication pure unit checks.
  assert.deepEqual(
    detectAcpParentDeduplication({
      env: { POSTBOX_PARENT_PEER: "pi-main@host", POSTBOX_PARENT_HARNESS: "pi" },
      parentCmdlines: [],
    }),
    { deduplicated: true, parentPeer: "pi-main@host", parentHarness: "pi" },
  );
  assert.deepEqual(
    detectAcpParentDeduplication({
      env: { POSTBOX_DEDUP_ACP: "1" },
      parentCmdlines: [],
    }),
    { deduplicated: true, parentPeer: null, parentHarness: null },
  );
  assert.deepEqual(
    detectAcpParentDeduplication({
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      parentCmdlines: ["/usr/local/bin/agy acp --stdio", "node pi"],
    }),
    { deduplicated: true, parentPeer: null, parentHarness: "pi" },
  );
  assert.deepEqual(
    detectAcpParentDeduplication({
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      parentCmdlines: ["/usr/local/bin/agy chat"],
    }),
    { deduplicated: false, parentPeer: null, parentHarness: null },
  );
  assert.deepEqual(
    detectAcpParentDeduplication({ env: {}, parentCmdlines: [] }),
    { deduplicated: false, parentPeer: null, parentHarness: null },
  );
});

test("MCP server broadcasts harness and model for codex, claude-code, and antigravity", async (t) => {
  const requests = [];
  const mockHub = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({
        method: req.method,
        url: req.url,
        modelHeader: req.headers["x-postbox-model"] ?? null,
        harnessHeader: req.headers["x-postbox-harness"] ?? null,
        body,
      });
      if (req.url === "/api/peers/register" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            address: body?.peer ?? "peer@local",
            handle: "peer-handle",
            model: body?.model,
            harness: body?.harness,
          }),
        );
        return;
      }
      if (req.url === "/api/peers/heartbeat" || req.url === "/api/peers/disconnect") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
    });
  });

  await new Promise((resolve) => mockHub.listen(0, "127.0.0.1", resolve));
  t.after(() => mockHub.close());
  const serverUrl = `http://127.0.0.1:${mockHub.address().port}`;

  const cases = [
    { clientName: "codex-cli", env: { CODEX_MODEL: "gpt-5.4" }, expectedHarness: "codex", expectedModel: "gpt-5.4" },
    { clientName: "claude-code", env: { ANTHROPIC_MODEL: "claude-opus-4-6" }, expectedHarness: "claude-code", expectedModel: "claude-opus-4-6" },
    { clientName: "antigravity", env: { GEMINI_MODEL: "gemini-2.5-pro" }, expectedHarness: "antigravity", expectedModel: "gemini-2.5-pro" },
  ];

  for (const tc of cases) {
    const startIdx = requests.length;
    const handle = createMcpRequestHandler({
      env: tc.env,
      cwd: "/work/repo",
      homedir: "/home/developer",
      heartbeatIntervalMs: 60_000,
      ensureConnection: async () => ({
        mode: "remote",
        serverUrl,
        token: "pbx_mock_harness_token",
        spawned: false,
      }),
    });
    await handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: tc.clientName, version: "1.0.0" },
      },
    });
    await handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "postbox_status", arguments: {} },
    });
    const regReq = requests.slice(startIdx).find((r) => r.url === "/api/peers/register");
    assert.ok(regReq, `expected register for ${tc.clientName}`);
    assert.equal(regReq.body.harness, tc.expectedHarness);
    assert.equal(regReq.body.model, tc.expectedModel);
    assert.equal(regReq.harnessHeader, tc.expectedHarness);
    assert.equal(regReq.modelHeader, tc.expectedModel);
    await handle.shutdown();
  }
});

test("ACP deduplication suppresses duplicate peer registration and attributes outbound headers to POSTBOX_PARENT_PEER", async (t) => {
  const binPath = resolvePostboxBin();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-acp-dedup-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = await getFreePort();
  const addr = `127.0.0.1:${port}`;
  const serverUrl = `http://${addr}`;

  const boot = spawnSync(
    binPath,
    ["--data-dir", dataDir, "token", "bootstrap", "--principal", "owner", "--label", "dedup-test"],
    { encoding: "utf8" },
  );
  assert.equal(boot.status, 0, boot.stderr);
  const ownerToken = JSON.parse(boot.stdout).token;

  const daemon = spawn(binPath, ["serve", "--mode", "hub", "--addr", addr, "--data-dir", dataDir], {
    stdio: "ignore",
  });
  t.after(() => {
    daemon.kill("SIGTERM");
    fs.rmSync(root, { recursive: true, force: true });
  });

  const deadline = Date.now() + 10_000;
  let healthy = false;
  let lastHealthErr = null;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${serverUrl}/healthz`);
      if (r.ok) {
        healthy = true;
        break;
      }
      lastHealthErr = new Error(`HTTP ${r.status}`);
    } catch (err) {
      lastHealthErr = err;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(healthy, true, `test hub did not become healthy (${lastHealthErr?.message ?? "timeout"})`);

  // Register the parent Pi peer first.
  const parentPeer = "pi-parent@local";
  const regParent = await fetch(`${serverUrl}/api/peers/register`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ownerToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      peer: parentPeer,
      cwd: root,
      harness: "pi",
      model: "anthropic/claude-opus-4-6",
    }),
  });
  assert.equal(regParent.status, 200);

  // Launch child MCP server with POSTBOX_PARENT_PEER set (simulating `agy acp` under Pi).
  const childMcp = new StdioMcpClient({
    PATH: process.env.PATH,
    HOME: path.join(root, "home"),
    XDG_DATA_HOME: path.join(root, "xdg"),
    POSTBOX_SERVER: serverUrl,
    POSTBOX_TOKEN: ownerToken,
    POSTBOX_PARENT_PEER: parentPeer,
    POSTBOX_PARENT_HARNESS: "pi",
  });
  t.after(() => childMcp.close());

  await childMcp.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "antigravity", version: "1.0.0" },
  });
  childMcp.notify("notifications/initialized");

  const statusResp = await childMcp.request("tools/call", {
    name: "postbox_status",
    arguments: {},
  });
  assert.equal(statusResp.result.isError, undefined, JSON.stringify(statusResp.result));
  const statusData = JSON.parse(statusResp.result.content[0].text);
  assert.equal(statusData.deduplicated, true);
  assert.equal(statusData.parent_peer, parentPeer);
  assert.equal(statusData.peer, parentPeer);
  assert.equal(statusData.peer_count, 1, "zero duplicate second peer must be registered");

  const peersBeforeClose = await (
    await fetch(`${serverUrl}/api/peers`, { headers: { Authorization: `Bearer ${ownerToken}` } })
  ).json();
  assert.equal(peersBeforeClose.length, 1);
  assert.equal(peersBeforeClose[0].address, parentPeer);
  assert.equal(peersBeforeClose[0].status, "online");

  // Closing the deduplicated child must NOT disconnect the parent Pi peer!
  await childMcp.close();
  const peersAfterClose = await (
    await fetch(`${serverUrl}/api/peers`, { headers: { Authorization: `Bearer ${ownerToken}` } })
  ).json();
  assert.equal(peersAfterClose.length, 1);
  assert.equal(peersAfterClose[0].address, parentPeer);
  assert.equal(peersAfterClose[0].status, "online");
});

test("postbox_publish and postbox_ask_human default to private: true and support rich form media", () => {
  const pubArgs = validateToolArgs("postbox_publish", {
    title: "Internal note",
    body: "Host 100.64.1.5",
  });
  assert.equal(pubArgs.private, true);

  const pubExplicitFalse = validateToolArgs("postbox_publish", {
    title: "Public note",
    body: "Clean public text",
    private: false,
  });
  assert.equal(pubExplicitFalse.private, false);

  const askArgs = validateToolArgs("postbox_ask_human", {
    title: "Choose architecture",
    description: "## Summary\n1. Pick one",
    media: [{ kind: "diagram", format: "mermaid", source: "flowchart LR\nA --> B" }],
    fields: [
      {
        type: "choice",
        id: "arch",
        label: "Architecture",
        description: "See diagram above",
        options: ["A", "B"],
        required: true,
      },
    ],
  });
  assert.equal(askArgs.private, true);
  assert.equal(askArgs.formPayload.media.length, 1);
  assert.equal(askArgs.formPayload.media[0].kind, "diagram");
  assert.equal(askArgs.formPayload.fields[0].description, "See diagram above");

  assert.throws(
    () => validateToolArgs("postbox_ask_human", { title: "Bad media", media: "not-an-array" }),
    /media.*array/i,
  );
});

test("MCP postbox_watch reports replay gaps from 408 and 200 on stderr without changing the result", async (t) => {
  const event = { seq: 14, kind: "thread_state_changed", thread_id: "t1", phase: "inbox" };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname !== "/api/wait") {
      res.end(JSON.stringify({ ok: true }));
    } else if (url.searchParams.get("since") === "1") {
      res.statusCode = 408;
      res.end(JSON.stringify({ matched: false, timeout: true, last_seq: 10, missed: 7 }));
    } else {
      res.end(JSON.stringify({ matched: true, event, missed: 3 }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-watch-gap-"));
  const mcp = new StdioMcpClient({
    PATH: process.env.PATH,
    HOME: root,
    POSTBOX_SERVER: `http://127.0.0.1:${server.address().port}`,
  });
  t.after(async () => {
    await mcp.close();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { result } = await mcp.request("tools/call", {
    name: "postbox_watch",
    arguments: { thread_id: "t1", since: 1, timeout_ms: 5000 },
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(result.content[0].text), {
    summary: "Thread t1 moved to inbox [#14]", matched: true, event, missed: 3,
  });
  await mcp.close();
  assert.match(mcp.stderr, /missed 7/);
  assert.match(mcp.stderr, /missed 3/);
});

test("MCP postbox_watch rebases cursor on 408 cursor_reset=true and preserves monotonic cursor otherwise", async (t) => {
  const seenSince = [];
  let waitCall = 0;

  const mockServer = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && parsedUrl.pathname === "/api/peers/register") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, handle: "watch-tester" }));
      return;
    }
    if (req.method === "POST" && parsedUrl.pathname === "/api/peers/heartbeat") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && parsedUrl.pathname === "/api/wait") {
      seenSince.push(parsedUrl.searchParams.get("since"));
      waitCall += 1;
      if (waitCall === 1) {
        // Without cursor_reset=true, lower last_seq must NOT move cursor backward.
        res.writeHead(408, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ matched: false, timeout: true, last_seq: 10 }));
        return;
      }
      if (waitCall === 2) {
        // With cursor_reset=true, cursor must rebase to last_seq=10.
        res.writeHead(408, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ matched: false, timeout: true, last_seq: 10, cursor_reset: true }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          matched: true,
          event: {
            seq: 11,
            at: 100,
            kind: "form_answered",
            artifact_id: "art-mcp-reset",
            via: "human",
            principal_id: "owner",
            server_rev: 1,
            answers: { ok: true },
          },
        }),
      );
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const { port } = mockServer.address();
  t.after(() => mockServer.close());

  const mcp = new StdioMcpClient({
    PATH: process.env.PATH,
    POSTBOX_SERVER: `http://127.0.0.1:${port}`,
    POSTBOX_TOKEN: "pbx_test_reset_tok",
  });
  t.after(() => mcp.close());

  await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "claude-code", version: "1.0.0" },
  });
  mcp.notify("notifications/initialized");

  const watchResp = await mcp.request("tools/call", {
    name: "postbox_watch",
    arguments: { artifact_id: "art-mcp-reset", since: 999, timeout_ms: 5000 },
  });
  assert.equal(watchResp.result.isError, undefined, JSON.stringify(watchResp.result));
  const data = JSON.parse(watchResp.result.content[0].text);
  assert.equal(data.matched, true);
  assert.equal(data.event.seq, 11);
  assert.deepEqual(
    seenSince,
    ["999", "999", "10"],
    "cursor must stay 999 without cursor_reset and rebase to 10 on cursor_reset=true",
  );
});

test("MCP postbox_watch retries transient socket drops and 502/503 while failing fast on 401", async (t) => {
  const seenSince = [];
  let waitCall = 0;

  const mockServer = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && parsedUrl.pathname === "/api/peers/register") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, handle: "retry-tester" }));
      return;
    }
    if (req.method === "POST" && parsedUrl.pathname === "/api/peers/heartbeat") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && parsedUrl.pathname === "/api/wait") {
      const artifactId = parsedUrl.searchParams.get("artifact_id");
      if (artifactId === "art-mcp-401") {
        waitCall += 1;
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      seenSince.push(parsedUrl.searchParams.get("since"));
      if (seenSince.length === 1) {
        req.socket.destroy();
        return;
      }
      if (seenSince.length === 2) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "bad gateway" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          matched: true,
          event: {
            seq: 21,
            at: 200,
            kind: "form_answered",
            artifact_id: "art-mcp-retry",
            via: "human",
            principal_id: "owner",
            server_rev: 1,
            answers: { approved: true },
          },
        }),
      );
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const { port } = mockServer.address();
  t.after(() => mockServer.close());

  const mcp = new StdioMcpClient({
    PATH: process.env.PATH,
    POSTBOX_SERVER: `http://127.0.0.1:${port}`,
    POSTBOX_TOKEN: "pbx_test_retry_tok",
  });
  t.after(() => mcp.close());

  await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "claude-code", version: "1.0.0" },
  });
  mcp.notify("notifications/initialized");

  const watchResp = await mcp.request("tools/call", {
    name: "postbox_watch",
    arguments: { artifact_id: "art-mcp-retry", since: 20, timeout_ms: 5000 },
  });
  assert.equal(watchResp.result.isError, undefined, JSON.stringify(watchResp.result));
  const data = JSON.parse(watchResp.result.content[0].text);
  assert.equal(data.matched, true);
  assert.equal(data.event.seq, 21);
  assert.deepEqual(
    seenSince,
    ["20", "20", "20"],
    "MCP postbox_watch must preserve since cursor across transient retries",
  );

  // Permanent 401 must fail fast with zero retries.
  const permResp = await mcp.request("tools/call", {
    name: "postbox_watch",
    arguments: { artifact_id: "art-mcp-401", since: 20, timeout_ms: 5000 },
  });
  assert.equal(permResp.result.isError, true);
  assert.equal(waitCall, 1, "MCP postbox_watch must not retry HTTP 401");
});

test("MCP watch state machine models backoff, clamping, error classification, and reset on 408", () => {
  assert.equal(backoffDelayMs(1, 500, 30_000), 500);
  assert.equal(backoffDelayMs(2, 500, 30_000), 1_000);
  assert.equal(backoffDelayMs(3, 500, 30_000), 2_000);
  assert.equal(backoffDelayMs(10, 500, 30_000), 30_000);

  for (const status of [429, 500, 502, 503, 504]) {
    assert.equal(isTransientWaitError({ status }), true, `HTTP ${status} must be transient`);
  }
  for (const status of [400, 401, 403, 404]) {
    assert.equal(isTransientWaitError({ status }), false, `HTTP ${status} must be permanent`);
  }
  assert.equal(isTransientWaitError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })), true);
  assert.equal(isTransientWaitError(new Error("HTTP GET /api/wait?timeout_ms=5000 timed out after 10000 ms")), true);
  assert.equal(isTransientWaitError(Object.assign(new Error("http2 stream reset"), { code: "ERR_HTTP2_STREAM_ERROR" })), true);
  assert.equal(isTransientWaitError(Object.assign(new TypeError("Invalid URL"), { code: "ERR_INVALID_URL" })), false);
  for (const code of [
    "CERT_HAS_EXPIRED",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "UNABLE_TO_GET_ISSUER_CERT",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "ERR_SSL_WRONG_VERSION_NUMBER",
    "EPROTO",
    "ABORT_ERR",
  ]) {
    assert.equal(
      isTransientWaitError(Object.assign(new Error(`permanent ${code}`), { code })),
      false,
      `${code} must fail fast without retrying`,
    );
  }
  const abortErr = new Error("aborted");
  abortErr.name = "AbortError";
  assert.equal(isTransientWaitError(abortErr), false, "AbortError must fail fast");

  let s = Object.freeze({ phase: "Waiting", cursor: 7, consecutiveErrors: 0 });
  s = transitionWatchState(s, { type: "TRANSIENT_ERROR", remainingMs: 5_000 });
  assert.deepEqual(s, { phase: "Backoff", cursor: 7, consecutiveErrors: 1, delayMs: 500 });
  s = transitionWatchState(s, { type: "BACKOFF_ELAPSED", expired: false });
  assert.deepEqual(s, { phase: "Waiting", cursor: 7, consecutiveErrors: 1 });
  s = transitionWatchState(s, { type: "TRANSIENT_ERROR", remainingMs: 750 });
  assert.deepEqual(s, { phase: "Backoff", cursor: 7, consecutiveErrors: 2, delayMs: 750 });
  s = transitionWatchState(s, { type: "BACKOFF_ELAPSED", expired: false });
  s = transitionWatchState(s, { type: "SLICE_TIMEOUT", lastSeq: 9, cursorReset: false, expired: false });
  assert.deepEqual(s, { phase: "Waiting", cursor: 9, consecutiveErrors: 0 });
  const expired = transitionWatchState(s, { type: "TRANSIENT_ERROR", remainingMs: 0 });
  assert.deepEqual(expired, { phase: "TimedOut", lastSeq: 9 });
});

test("MCP postbox_watch fails fast on TLS/protocol mismatch against plaintext TCP listener without retrying", async (t) => {
  let connections = 0;
  const plainTcp = net.createServer((socket) => {
    connections += 1;
    socket.once("data", () => {
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
    });
  });

  await new Promise((resolve) => plainTcp.listen(0, "127.0.0.1", resolve));
  const { port } = plainTcp.address();
  t.after(() => plainTcp.close());

  const mcp = new StdioMcpClient({
    PATH: process.env.PATH,
    POSTBOX_SERVER: `https://127.0.0.1:${port}`,
    POSTBOX_TOKEN: "pbx_test_tls_failfast",
    POSTBOX_DEDUP_ACP: "1",
  });
  t.after(() => mcp.close());

  await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "claude-code", version: "1.0.0" },
  });
  mcp.notify("notifications/initialized");

  const resp = await mcp.request("tools/call", {
    name: "postbox_watch",
    arguments: { artifact_id: "art-tls-mismatch", since: 1, timeout_ms: 5000 },
  });

  assert.equal(
    resp.result.isError,
    true,
    `TLS/protocol mismatch must return isError=true instead of timing out: ${JSON.stringify(resp.result)}`,
  );
  assert.equal(
    connections,
    1,
    `TLS/protocol mismatch must fail fast with 1 attempt (zero retries), saw ${connections}`,
  );
});

test("postbox_publish creates an inbox thread by default and supports create_thread: false opt-out", async (t) => {
  const tool = TOOL_DEFINITIONS.find((item) => item.name === "postbox_publish");
  assert.equal(tool.inputSchema.properties.create_thread?.type, "boolean");
  assert.equal(validateToolArgs("postbox_publish", { title: "R", body: "hi" }).create_thread, true);
  assert.equal(
    validateToolArgs("postbox_publish", { title: "R", body: "hi", create_thread: false }).create_thread,
    false,
  );
  assert.throws(
    () => validateToolArgs("postbox_publish", { title: "R", body: "hi", create_thread: "no" }),
    /create_thread.*boolean/,
  );

  const requests = [];
  const placed = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (req.url.endsWith("/channel")) {
      placed.push([req.url, Object.keys(body)]);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ thread_id: "thr-1", channel: "atlas" }));
      return;
    }
    requests.push(body);
    res.writeHead(201, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        artifact: {
          id: `art-${requests.length}`,
          title: body.title,
          kind: body.kind,
          private: body.private,
          current_rev: 1,
          server_rev: 0,
          thread_id: body.thread_id ?? (body.create_thread ? `thr-${requests.length}` : null),
        },
        revision: { rev: 1, body_text: body.body ?? "" },
        warnings: [],
        event_seq: requests.length,
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const handler = createMcpRequestHandler({
    autoRegister: false,
    env: {},
    ensureConnection: () => ({ serverUrl: `http://127.0.0.1:${server.address().port}` }),
  });
  t.after(() => handler.shutdown());

  // 1. Default standalone report creates an inbox thread.
  const r1 = await handler({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "postbox_publish", arguments: { title: "Audit", body: "# Audit" } },
  });
  assert.equal(r1.result.isError, undefined);
  assert.equal(requests[0].create_thread, true);
  assert.equal(requests[0].initial_phase, "inbox");

  // 2. Explicit create_thread: false omits thread creation.
  const r2 = await handler({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "postbox_publish",
      arguments: { title: "Unthreaded", body: "# Solo", create_thread: false },
    },
  });
  assert.equal(r2.result.isError, undefined);
  assert.equal(requests[1].create_thread, undefined);
  assert.equal(requests[1].initial_phase, undefined);

  // 3. Explicit thread_id or artifact_id does not send create_thread.
  const r3 = await handler({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "postbox_publish",
      arguments: { title: "Attached", body: "# Attached", thread_id: "thr-existing" },
    },
  });
  assert.equal(r3.result.isError, undefined);
  assert.equal(requests[2].create_thread, undefined);
  assert.equal(requests[2].thread_id, "thr-existing");

  // 4. Republish with artifact_id suppresses create_thread even if explicitly passed.
  const r4 = await handler({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "postbox_publish",
      arguments: { title: "Revision 2", body: "# Rev 2", artifact_id: "art-1", create_thread: true },
    },
  });
  assert.equal(r4.result.isError, undefined);
  assert.equal(requests[3].artifact_id, "art-1");
  assert.equal(requests[3].create_thread, undefined);
  assert.equal(requests[3].initial_phase, undefined);
  assert.deepEqual(placed, [["/api/threads/thr-1/channel", ["channel"]]], "only a new thread gets the channel of the project");
  assert.equal(JSON.parse(r1.result.content[0].text).channel, "atlas");
});

test("formatEventSummary names a peer by handle and quotes its live label", () => {
  const base = { seq: 9, kind: "peer_message", from: "pi-dev-de74@op", from_handle: "dev-33", to: "x@op", text: "hi" };
  assert.match(formatEventSummary({ ...base, from_label: "postbox-dev" }), /^Message from dev-33 \(label "postbox-dev"\): hi/);
  assert.match(formatEventSummary({ ...base, from_label: "owner" }), /^Message from dev-33: hi/);
  assert.match(formatEventSummary({ ...base, from_label: "two words" }), /^Message from dev-33: hi/);
  assert.match(formatEventSummary(base), /^Message from dev-33: hi/);
  const reply = { seq: 10, kind: "ask_replied", ask_id: "a1", from: "q@op", from_handle: "dev-5", from_label: "quant-scout", reply: "ok" };
  assert.match(formatEventSummary(reply), /^Ask a1 replied by dev-5 \(label "quant-scout"\)/);
});

test("T7: httpJsonRequest reuses keep-alive sockets, never retries 502/503 POST, and caches ensureConn/detectModel", async (t) => {
  let tcpConnections = 0;
  let post502Attempts = 0;
  let authRejectOnce = false;
  let ensureCalls = 0;

  const server = http.createServer((req, res) => {
    if (req.url === "/api/send-502") {
      post502Attempts += 1;
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "upstream bad gateway" }));
      return;
    }
    if (req.url === "/api/threads") {
      if (authRejectOnce) {
        authRejectOnce = false;
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "token rotated" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([]));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  server.on("connection", () => {
    tcpConnections += 1;
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  // 1. Three sequential requests reuse a single keep-alive socket.
  for (let i = 0; i < 3; i += 1) {
    const resp = await httpJsonRequest({ baseUrl, method: "GET", routePath: "/healthz" });
    assert.equal(resp.status, 200);
  }
  assert.equal(tcpConnections, 1, `expected 1 keep-alive TCP connection, saw ${tcpConnections}`);

  // 2. Non-idempotent POST returning 502 must NEVER be retried.
  await assert.rejects(
    () =>
      httpJsonRequest({
        baseUrl,
        method: "POST",
        routePath: "/api/send-502",
        body: { from: "a", to: "b", text: "once" },
      }),
    (err) => err?.status === 502,
  );
  assert.equal(post502Attempts, 1, "POST 502 must not retry");

  // 3. ensureConn caches connection across tool calls and invalidates on 401.
  const handler = createMcpRequestHandler({
    autoRegister: false,
    ensureConnection: () => {
      ensureCalls += 1;
      return { serverUrl: baseUrl, token: `tok-${ensureCalls}` };
    },
  });
  const t1 = await handler({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "postbox_threads", arguments: {} } });
  assert.equal(t1.result.isError, undefined);
  const t2 = await handler({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "postbox_threads", arguments: {} } });
  assert.equal(t2.result.isError, undefined);
  assert.equal(ensureCalls, 1, "ensureConnection must be cached across successful tool calls");

  authRejectOnce = true;
  const t3 = await handler({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "postbox_threads", arguments: {} } });
  assert.equal(t3.result.isError, true);
  const t4 = await handler({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "postbox_threads", arguments: {} } });
  assert.equal(t4.result.isError, undefined);
  assert.equal(ensureCalls, 2, "401 error must invalidate cached ensureConn");

  // 4. detectModel caches by mtime/size and refreshes when settings.json changes.
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-t7-model-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const claudeDir = path.join(tmpHome, ".claude");
  fs.mkdirSync(claudeDir, { recursive: true });
  const settingsPath = path.join(claudeDir, "settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify({ model: "claude-sonnet-4-6" }), "utf8");
  assert.equal(detectModel({ env: {}, homedir: tmpHome, harness: "claude-code" }), "claude-sonnet-4-6");
  assert.equal(detectModel({ env: {}, homedir: tmpHome, harness: "claude-code" }), "claude-sonnet-4-6");
  fs.writeFileSync(settingsPath, JSON.stringify({ model: "claude-opus-4-7-updated" }), "utf8");
  assert.equal(detectModel({ env: {}, homedir: tmpHome, harness: "claude-code" }), "claude-opus-4-7-updated");
});

test("H2 regression: startHeartbeat reads latest session.conn after 401 token rotation instead of thrashing stale conn", async (t) => {
  let validToken = "tok-1";
  const heartbeatTokens = [];
  let ensureCount = 0;

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || "";
    const tok = auth.replace(/^Bearer\s+/i, "");
    if (tok !== validToken) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "token rotated" }));
      return;
    }
    if (req.url === "/api/peers/register") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ address: "hb-rot@host", handle: "hb-rot" }));
      return;
    }
    if (req.url === "/api/peers/heartbeat") {
      heartbeatTokens.push(tok);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "online", handle: "hb-rot" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify([]));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());

  const handler = createMcpRequestHandler({
    autoRegister: true,
    peer: "hb-rot@host",
    heartbeatIntervalMs: 40,
    ensureConnection: () => {
      ensureCount += 1;
      return { serverUrl: baseUrl, token: `tok-${ensureCount}` };
    },
  });
  t.after(() => handler.shutdown());

  // 1. Register with tok-1 and start heartbeat timer.
  const r1 = await handler({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "postbox_threads", arguments: {} } });
  assert.equal(r1.result.isError, undefined);
  assert.equal(ensureCount, 1);

  // 2. Rotate server token to tok-2; first call fails with 401 and clears session.conn; second acquires tok-2.
  validToken = "tok-2";
  const r2 = await handler({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "postbox_threads", arguments: {} } });
  assert.equal(r2.result.isError, true);
  const r3 = await handler({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "postbox_threads", arguments: {} } });
  assert.equal(r3.result.isError, undefined);
  assert.equal(ensureCount, 2);

  // 3. Wait for a heartbeat tick and verify it uses tok-2 without clearing session.conn.
  const deadline = Date.now() + 1_000;
  while (heartbeatTokens.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(heartbeatTokens.length >= 1, "expected at least one heartbeat after rotation");
  assert.equal(heartbeatTokens.at(-1), "tok-2", "heartbeat must use refreshed session.conn token");
  const r4 = await handler({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "postbox_threads", arguments: {} } });
  assert.equal(r4.result.isError, undefined);
  assert.equal(ensureCount, 2, "heartbeat must not thrash or clear refreshed session.conn");
});

test("W8: MCP daemon httpJsonRequest sends Accept-Encoding: gzip, decodes gzipped JSON, and rejects corrupt gzip", async (t) => {
  const zlib = await import("node:zlib");
  const seenAcceptEncoding = [];
  const rawPayload = Buffer.from(
    JSON.stringify(Array.from({ length: 120 }, (_, i) => ({ id: `t-${i}`, title: `Item ${i} with repeated summary text` }))),
    "utf8",
  );
  const gzPayload = zlib.gzipSync(rawPayload);

  const server = http.createServer((req, res) => {
    seenAcceptEncoding.push(req.headers["accept-encoding"] ?? null);
    if (req.url === "/api/gzip") {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
      res.end(gzPayload);
      return;
    }
    if (req.url === "/api/corrupt") {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
      res.end(Buffer.from("corrupt-gzip-payload"));
      return;
    }
    if (req.url === "/api/empty204") {
      res.writeHead(204, { "Content-Encoding": "gzip" });
      res.end();
      return;
    }
    if (req.url === "/api/empty200") {
      res.writeHead(200, { "Content-Encoding": "gzip", "Content-Length": "0" });
      res.end();
      return;
    }
    if (req.url === "/api/head" && req.method === "HEAD") {
      res.writeHead(200, { "Content-Encoding": "gzip", "Content-Length": String(gzPayload.length) });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());

  const gzRes = await httpJsonRequest({ baseUrl, method: "GET", routePath: "/api/gzip" });
  assert.equal(gzRes.data.length, 120);
  assert.equal(gzRes.data[0].id, "t-0");

  const plainRes = await httpJsonRequest({ baseUrl, method: "GET", routePath: "/api/plain" });
  assert.deepEqual(plainRes.data, { ok: true });

  await assert.rejects(() => httpJsonRequest({ baseUrl, method: "GET", routePath: "/api/corrupt" }));

  // H2 regression: empty 204/200/HEAD responses with Content-Encoding: gzip must resolve cleanly.
  assert.equal((await httpJsonRequest({ baseUrl, method: "GET", routePath: "/api/empty204" })).data, null);
  assert.equal((await httpJsonRequest({ baseUrl, method: "GET", routePath: "/api/empty200" })).data, null);
  assert.equal((await httpJsonRequest({ baseUrl, method: "HEAD", routePath: "/api/head" })).data, null);

  assert.equal(seenAcceptEncoding.length, 6);
  for (const ae of seenAcceptEncoding) {
    assert.match(String(ae), /\bgzip\b/i, "MCP daemon must advertise Accept-Encoding: gzip");
  }
});

test("W8: MCP ensureConn resets session.registered when cached conn fails with ECONNREFUSED after daemon restart", async (t) => {
  let server1Registrations = 0;
  let server2Registrations = 0;
  let ensureCount = 0;

  const makeMock = (onRegister) =>
    http.createServer((req, res) => {
      if (req.url === "/api/peers/register") {
        onRegister();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ address: "reconn@host", handle: "reconn" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([]));
    });

  const server1 = makeMock(() => { server1Registrations += 1; });
  await new Promise((resolve) => server1.listen(0, "127.0.0.1", resolve));
  const url1 = `http://127.0.0.1:${server1.address().port}`;

  const server2 = makeMock(() => { server2Registrations += 1; });
  await new Promise((resolve) => server2.listen(0, "127.0.0.1", resolve));
  const url2 = `http://127.0.0.1:${server2.address().port}`;
  t.after(() => {
    server1.close();
    server2.close();
  });

  const handler = createMcpRequestHandler({
    autoRegister: true,
    peer: "reconn@host",
    ensureConnection: () => {
      ensureCount += 1;
      return { serverUrl: ensureCount === 1 ? url1 : url2, token: `tok-${ensureCount}` };
    },
  });
  t.after(() => handler.shutdown());

  // 1. Register on daemon 1 and cache conn.
  const r1 = await handler({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "postbox_threads", arguments: {} } });
  assert.equal(r1.result.isError, undefined);
  assert.equal(ensureCount, 1);
  assert.equal(server1Registrations, 1);

  // 2. Shut down daemon 1 -> next call hits ECONNREFUSED and must clear BOTH session.conn and session.registered.
  await new Promise((resolve) => server1.close(resolve));
  const r2 = await handler({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "postbox_threads", arguments: {} } });
  assert.equal(r2.result.isError, true);

  // 3. Next call resolves daemon 2 via ensureConn and MUST re-register on daemon 2!
  const r3 = await handler({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "postbox_threads", arguments: {} } });
  assert.equal(r3.result.isError, undefined, JSON.stringify(r3.result));
  assert.equal(ensureCount, 2);
  assert.equal(server2Registrations, 1, "reconnecting to restarted daemon must re-register peer");
});

test("W8 H3 regression: stale in-flight tools/call 401 from old conn must not wipe a freshly reconnected session", async (t) => {
  let releaseStaleT1 = null;
  let srv1ThreadsCalls = 0;
  let srv2Regs = 0;
  let ensureCount = 0;

  const srv1 = http.createServer((req, res) => {
    if (req.url === "/api/peers/register") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ address: "stale-t1@host", handle: "stale-t1" }));
      return;
    }
    srv1ThreadsCalls += 1;
    if (srv1ThreadsCalls === 1) {
      // Hold T1 open until after T3 has reconnected on srv2.
      releaseStaleT1 = () => {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "stale token" }));
      };
      return;
    }
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "token rotated" }));
  });
  await new Promise((resolve) => srv1.listen(0, "127.0.0.1", resolve));
  const url1 = `http://127.0.0.1:${srv1.address().port}`;

  const srv2 = http.createServer((req, res) => {
    if (req.url === "/api/peers/register") {
      srv2Regs += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ address: "stale-t1@host", handle: "stale-t1" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify([]));
  });
  await new Promise((resolve) => srv2.listen(0, "127.0.0.1", resolve));
  const url2 = `http://127.0.0.1:${srv2.address().port}`;
  t.after(() => {
    srv1.close();
    srv2.close();
  });

  const handler = createMcpRequestHandler({
    autoRegister: true,
    peer: "stale-t1@host",
    ensureConnection: () => {
      ensureCount += 1;
      return { serverUrl: ensureCount === 1 ? url1 : url2, token: `tok-${ensureCount}` };
    },
  });
  t.after(() => handler.shutdown());

  // 1. Start T1 on conn1 and wait until it is held at srv1.
  const t1Promise = handler({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "postbox_threads", arguments: {} } });
  const holdDeadline = Date.now() + 2_000;
  while (!releaseStaleT1 && Date.now() < holdDeadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(releaseStaleT1, "T1 must be in flight on srv1");

  // 2. T2 fails with 401 on conn1 -> clears conn1.
  const t2 = await handler({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "postbox_threads", arguments: {} } });
  assert.equal(t2.result.isError, true);

  // 3. T3 reconnects to conn2 and registers cleanly.
  const t3 = await handler({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "postbox_threads", arguments: {} } });
  assert.equal(t3.result.isError, undefined, JSON.stringify(t3.result));
  assert.equal(ensureCount, 2);
  assert.equal(srv2Regs, 1);

  // 4. Stale T1 now resolves with 401 from old conn1 -> must NOT invalidate healthy conn2!
  releaseStaleT1();
  const t1 = await t1Promise;
  assert.equal(t1.result.isError, true);
  assert.equal(handler.getSession().registered, true, "stale T1 error must not clear newly registered conn2");

  // 5. T4 reuses cached conn2 without calling ensureConnection or re-registering.
  const t4 = await handler({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "postbox_threads", arguments: {} } });
  assert.equal(t4.result.isError, undefined);
  assert.equal(ensureCount, 2, "T4 must reuse cached conn2");
  assert.equal(srv2Regs, 1, "T4 must not re-register on conn2");
});

test("H5: auto-hosted local MCP bootstraps agent-scoped token, gets 403 on human answers, and keeps local human access", async (t) => {
  const binPath = resolvePostboxBin();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-h5-"));
  const xdgDir = path.join(root, "xdg");
  const dataDir = path.join(xdgDir, "postbox");
  const port = await getFreePort();
  const localAddr = `127.0.0.1:${port}`;
  const expectedUrl = `http://${localAddr}`;

  const env = {
    PATH: process.env.PATH,
    HOME: path.join(root, "home"),
    XDG_DATA_HOME: xdgDir,
    POSTBOX_BIN: binPath,
    POSTBOX_LOCAL_ADDR: localAddr,
  };

  const mcp = new StdioMcpClient(env);
  t.after(async () => {
    await mcp.close();
    await stopManagedDaemon(dataDir);
    fs.rmSync(root, { recursive: true, force: true });
  });

  await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
  mcp.notify("notifications/initialized");

  // 1. Trigger local auto-bootstrap and daemon startup.
  const statusResp = await mcp.request("tools/call", { name: "postbox_status", arguments: {} });
  assert.equal(statusResp.result.isError, undefined, JSON.stringify(statusResp.result));

  const credsPath = path.join(dataDir, "credentials.json");
  const savedCreds = JSON.parse(fs.readFileSync(credsPath, "utf8"));
  assert.equal(
    savedCreds.scope,
    "agent",
    `auto-bootstrapped local MCP credential must be agent-scoped, got ${savedCreds.scope}`,
  );

  // 2. Agent can publish artifacts, post messages, and create a human approval form.
  const pubResp = await mcp.request("tools/call", {
    name: "postbox_publish",
    arguments: { title: "Agent Report", kind: "markdown", body: "# Report\nReady." },
  });
  assert.equal(pubResp.result.isError, undefined, JSON.stringify(pubResp.result));

  const postResp = await mcp.request("tools/call", {
    name: "postbox_post",
    arguments: { title: "Agent Note", body: "Posted with agent token." },
  });
  assert.equal(postResp.result.isError, undefined, JSON.stringify(postResp.result));

  const askResp = await mcp.request("tools/call", {
    name: "postbox_ask_human",
    arguments: {
      title: "Approve action",
      description: "Verify via: human boundary on local auto-hosted hub.",
      fields: [{ type: "confirm", id: "approve", label: "Approve", required: true }],
      wait: false,
    },
  });
  assert.equal(askResp.result.isError, undefined, JSON.stringify(askResp.result));
  const askData = JSON.parse(askResp.result.content[0].text);

  // 3. Attempting to answer the form with the MCP credentials.json token MUST fail with HTTP 403.
  const forgedAnswer = await fetch(`${expectedUrl}/api/artifacts/${askData.artifact_id}/answers`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${savedCreds.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ expected_rev: 0, answers: { approve: true } }),
  });
  assert.equal(
    forgedAnswer.status,
    403,
    `agent-scoped MCP token must receive HTTP 403 on human answers, got ${forgedAnswer.status}: ${await forgedAnswer.text()}`,
  );

  // 4. Local browser passwordless LAN session still works for the human owner, and postbox_watch receives it.
  const watchPromise = mcp.request("tools/call", {
    name: "postbox_watch",
    arguments: {
      artifact_id: askData.artifact_id,
      since: askData.event_seq ?? 0,
      timeout_ms: 5000,
    },
  });

  const lanRes = await fetch(`${expectedUrl}/api/auth/lan-session`, {
    method: "POST",
    headers: { Origin: expectedUrl },
  });
  assert.equal(lanRes.status, 200, await lanRes.clone().text());
  const setCookie = lanRes.headers.get("set-cookie");
  assert.ok(setCookie && setCookie.includes("postbox_session="), `expected session cookie, got ${setCookie}`);
  const cookieHeader = setCookie.split(";")[0];

  const humanAnswer = await fetch(`${expectedUrl}/api/artifacts/${askData.artifact_id}/answers`, {
    method: "POST",
    headers: {
      Cookie: cookieHeader,
      Origin: expectedUrl,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ expected_rev: 0, answers: { approve: true } }),
  });
  assert.equal(humanAnswer.status, 200, await humanAnswer.clone().text());

  const watchResp = await watchPromise;
  assert.equal(watchResp.result.isError, undefined, JSON.stringify(watchResp.result));
  const watchData = JSON.parse(watchResp.result.content[0].text);
  assert.equal(watchData.matched, true);
  assert.equal(watchData.event.via, "human");
  assert.equal(watchData.event.answers.approve, true);

  // 5. Separate operator `postbox token bootstrap` (default human scope, no --force) still succeeds.
  const ownerBoot = spawnSync(
    binPath,
    ["--data-dir", dataDir, "token", "bootstrap", "--label", "operator-cli"],
    { encoding: "utf8" },
  );
  assert.equal(ownerBoot.status, 0, ownerBoot.stderr);
  const ownerBootJson = JSON.parse(ownerBoot.stdout);
  assert.equal(ownerBootJson.scope, "human");
  assert.equal(ownerBootJson.principal_id, "owner");
});

test("L3: MCP publish_files rejects symlink swap between walk/hash and chunk upload", async (t) => {
  if (process.platform === "win32") return t.skip("Unix symlink TOCTOU test");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-l3-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const siteDir = path.join(root, "site");
  const outsideDir = path.join(root, "outside");
  fs.mkdirSync(siteDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const targetFile = path.join(siteDir, "report.bin");
  const secretFile = path.join(outsideDir, "secret.txt");
  fs.writeFileSync(targetFile, "mcp-safe-payload");
  fs.writeFileSync(secretFile, "MCP_TOP_SECRET_OUTSIDE");

  const putBodies = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, "http://hub");
    if (url.pathname === "/api/blobs/check") {
      fs.unlinkSync(targetFile);
      fs.symlinkSync(secretFile, targetFile);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ missing: JSON.parse(body).sha256 }));
      return;
    }
    if (req.method === "PUT") {
      putBodies.push(body.toString("utf8"));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ offset: body.length, complete: true }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  await assert.rejects(
    publishPaths({
      paths: ["site"],
      cwd: root,
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      headers: {},
      check: false,
    }),
    (err) => err?.name === "PublishError" && /cannot read|ELOOP|symbolic link/i.test(err.message),
  );
  assert.equal(putBodies.length, 0, "symlink target bytes must never reach the hub");
});

test("PB-H4 / PB-M1 / PB-M6: MCP publish_files blocks .env/.git symlink & ref bypasses, intermediate-dir TOCTOU, and oversized growth", async (t) => {
  if (process.platform === "win32") return t.skip("Unix symlink test");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-pb3-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const siteDir = path.join(root, "site");
  const subDir = path.join(siteDir, "sub");
  const gitDir = path.join(siteDir, ".git");
  const outsideDir = path.join(root, "outside");
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(gitDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  fs.writeFileSync(path.join(siteDir, ".env"), "SECRET=mcp-env\n");
  fs.writeFileSync(path.join(gitDir, "config"), "[core]\n");
  fs.writeFileSync(path.join(subDir, "data.txt"), "safe-mcp-data");
  fs.writeFileSync(
    path.join(siteDir, "page.html"),
    '<title>MCP</title><a href=".env">e</a><img src=".git/config"><a href="alias.bin">a</a><img src="sub/data.txt">',
  );
  fs.symlinkSync(path.join(siteDir, ".env"), path.join(siteDir, "alias.bin"));
  fs.symlinkSync(path.join(gitDir, "config"), path.join(subDir, "gitlink"));

  // PB-H4: folder walk, page references, and explicit path reject .env and .git targets.
  const folderDraft = await draftPaths(["site"], { cwd: root });
  assert.deepEqual([...folderDraft.files.keys()].sort(), ["page.html", "sub/data.txt"]);

  const pageDraft = await draftPaths(["site/page.html"], { cwd: root });
  assert.deepEqual([...pageDraft.files.keys()], ["sub/data.txt"]);

  await assert.rejects(draftPaths(["site/.env"], { cwd: root }), (err) => err?.name === "PublishError");
  await assert.rejects(draftPaths(["site/alias.bin"], { cwd: root }), (err) => err?.name === "PublishError");
  await assert.rejects(draftPaths(["site/.git/config"], { cwd: root }), (err) => err?.name === "PublishError");

  // R1-H1: symlinked reference root pointing into .git must also fail closed.
  const pubDir = path.join(root, "public");
  fs.mkdirSync(pubDir, { recursive: true });
  fs.writeFileSync(path.join(pubDir, "r.html"), '<title>R</title><img src="config">');
  fs.symlinkSync(path.join(pubDir, "r.html"), path.join(gitDir, "r.html"));
  fs.symlinkSync(gitDir, path.join(root, "docs"));
  await assert.rejects(
    draftPaths(["docs/r.html"], { cwd: root }),
    (err) => err?.name === "PublishError" && /excluded path/i.test(err.message),
  );

  // PB-M1: intermediate directory symlink swap between hash and PUT upload fails closed.
  fs.linkSync(path.join(subDir, "data.txt"), path.join(outsideDir, "data.txt"));
  const putBodies = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, "http://hub");
    if (url.pathname === "/api/blobs/check") {
      fs.rmSync(subDir, { recursive: true, force: true });
      fs.symlinkSync(outsideDir, subDir);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ missing: JSON.parse(body).sha256 }));
      return;
    }
    if (req.method === "PUT") putBodies.push(body.toString("utf8"));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ offset: body.length, complete: true }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  await assert.rejects(
    publishPaths({
      paths: ["site"],
      cwd: root,
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      headers: {},
      check: false,
    }),
    (err) => err?.name === "PublishError" && /cannot read|ELOOP|symbolic link|outside/i.test(err.message),
  );
  assert.equal(putBodies.length, 0);

  // PB-M6: growing HTML past INLINE_BODY_BYTES between stat and read does not inline an oversized body.
  const growDir = path.join(root, "grow");
  fs.mkdirSync(growDir, { recursive: true });
  const growPage = path.join(growDir, "index.html");
  const growImg = path.join(growDir, "pic.png");
  fs.writeFileSync(growPage, '<title>Grow</title><img src="pic.png">');
  fs.writeFileSync(growImg, "png");

  const origRealpath = fs.promises.realpath;
  let grew = false;
  fs.promises.realpath = async function wrappedRealpath(target, ...rest) {
    if (!grew && path.resolve(String(target)) === growImg) {
      grew = true;
      fs.appendFileSync(growPage, "z".repeat(1024 * 1024 + 256));
    }
    return origRealpath.call(this, target, ...rest);
  };
  t.after(() => {
    fs.promises.realpath = origRealpath;
  });

  const grownDraft = await draftPaths(["grow/index.html"], { cwd: root });
  assert.equal(grew, true);
  assert.equal(grownDraft.body, undefined);
  assert.equal(grownDraft.entry, "index.html");
});

test("Q1: MCP daemon and Claude Code session hook keep saved token bound to its saved server", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-q1-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const xdgDir = path.join(root, "xdg");
  const dataDir = path.join(xdgDir, "postbox");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(dataDir, "credentials.json"),
    JSON.stringify({ server: "https://hub-a.example/", token: "TOKEN-OF-HUB-A", scope: "agent" }),
    { mode: 0o600 },
  );

  assert.equal(serversMatch("https://hub-a.example", "https://HUB-A.EXAMPLE:443/"), true);
  assert.equal(serversMatch("https://hub-a.example", "http://hub-a.example"), false);
  assert.equal(serversMatch("http://127.0.0.1:7740", "http://127.0.0.1:18090"), false);

  // Explicit POSTBOX_SERVER for hub B must NOT inherit hub A's saved token.
  const connOther = await ensurePostboxConnection({
    env: { XDG_DATA_HOME: xdgDir, POSTBOX_SERVER: "https://hub-b.example" },
    homedir: root,
    onWarning: () => {},
  });
  assert.equal(connOther.serverUrl, "https://hub-b.example");
  assert.equal(connOther.token, null);

  // Normalized matching POSTBOX_SERVER for hub A inherits hub A's saved token.
  const connSame = await ensurePostboxConnection({
    env: { XDG_DATA_HOME: xdgDir, POSTBOX_SERVER: "https://HUB-A.EXAMPLE:443/" },
    homedir: root,
    onWarning: () => {},
  });
  assert.equal(connSame.serverUrl, "https://HUB-A.EXAMPLE:443");
  assert.equal(connSame.token, "TOKEN-OF-HUB-A");

  // Explicit POSTBOX_TOKEN always applies to hub B.
  const connExplicit = await ensurePostboxConnection({
    env: { XDG_DATA_HOME: xdgDir, POSTBOX_SERVER: "https://hub-b.example", POSTBOX_TOKEN: "TOKEN-OF-HUB-B" },
    homedir: root,
    onWarning: () => {},
  });
  assert.equal(connExplicit.token, "TOKEN-OF-HUB-B");

  // Session hook follows the exact same server-binding rule.
  const hookOther = resolveConfiguredTarget(
    { XDG_DATA_HOME: xdgDir, POSTBOX_SERVER: "https://hub-b.example" },
    { homedir: root },
  );
  assert.equal(hookOther.serverUrl, "https://hub-b.example");
  assert.equal(hookOther.token, null);

  const hookSame = resolveConfiguredTarget(
    { XDG_DATA_HOME: xdgDir, POSTBOX_SERVER: "https://HUB-A.EXAMPLE:443/" },
    { homedir: root },
  );
  assert.equal(hookSame.token, "TOKEN-OF-HUB-A");

  const hookSaved = resolveConfiguredTarget({ XDG_DATA_HOME: xdgDir }, { homedir: root });
  assert.equal(hookSaved.serverUrl, "https://hub-a.example");
  assert.equal(hookSaved.token, "TOKEN-OF-HUB-A");

  await t.test("L1: malformed credentials.json missing server never attaches token in session-hook", () => {
    const malformedXdg = path.join(root, "xdg-malformed");
    const malformedDir = path.join(malformedXdg, "postbox");
    fs.mkdirSync(malformedDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(malformedDir, "credentials.json"),
      JSON.stringify({ token: "ORPHAN-HOOK-TOKEN", scope: "agent" }),
      { mode: 0o600 },
    );
    const hookMalformed = resolveConfiguredTarget({ XDG_DATA_HOME: malformedXdg }, { homedir: root });
    assert.equal(hookMalformed.serverUrl, "http://127.0.0.1:7740");
    assert.equal(hookMalformed.token, null);
  });

  const hubB = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => hubB.listen(0, "127.0.0.1", resolve));
  const portB = hubB.address().port;
  t.after(() => hubB.close());

  const fakeBin = path.join(root, "never-run-q1.sh");
  fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 99\n", { mode: 0o755 });

  await t.test("H1 Probe 1A: POSTBOX_LOCAL_ADDR mismatch does not attach Hub A token or overwrite credentials.json", async () => {
    const localXdg = path.join(root, "xdg-local-a");
    const localDir = path.join(localXdg, "postbox");
    fs.mkdirSync(localDir, { recursive: true, mode: 0o700 });
    const localCredsFile = path.join(localDir, "credentials.json");
    const localCredsRaw = JSON.stringify({
      server: "http://127.0.0.1:7740",
      token: "TOKEN-OF-LOCAL-A",
      scope: "agent",
    });
    fs.writeFileSync(localCredsFile, localCredsRaw, { mode: 0o600 });

    const connLocalMismatch = await ensurePostboxConnection({
      env: { XDG_DATA_HOME: localXdg, POSTBOX_LOCAL_ADDR: `127.0.0.1:${portB}` },
      homedir: root,
      binPath: fakeBin,
      onWarning: () => {},
    });
    assert.equal(connLocalMismatch.mode, "local");
    assert.equal(connLocalMismatch.serverUrl, `http://127.0.0.1:${portB}`);
    assert.equal(connLocalMismatch.token, null, "Hub A token must not attach to Hub B on POSTBOX_LOCAL_ADDR");
    assert.equal(fs.readFileSync(localCredsFile, "utf8"), localCredsRaw, "credentials.json must not be overwritten");
  });

  await t.test("H1 Probe 1B: options.dataDir remote credentials connect remotely instead of local fallback", async () => {
    const explicitRemoteDir = path.join(root, "explicit-remote-dir");
    fs.mkdirSync(explicitRemoteDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(explicitRemoteDir, "credentials.json"),
      JSON.stringify({ server: "https://hub-a.example", token: "TOKEN-DATA-DIR-REMOTE", scope: "agent" }),
      { mode: 0o600 },
    );
    const connDataDirRemote = await ensurePostboxConnection({
      dataDir: explicitRemoteDir,
      env: { XDG_DATA_HOME: path.join(root, "empty-xdg") },
      homedir: path.join(root, "empty-home"),
      binPath: fakeBin,
      onWarning: () => {},
    });
    assert.equal(connDataDirRemote.mode, "remote");
    assert.equal(connDataDirRemote.serverUrl, "https://hub-a.example");
    assert.equal(connDataDirRemote.token, "TOKEN-DATA-DIR-REMOTE");
    assert.equal(connDataDirRemote.spawned, false);
  });

  await t.test("M1: saved http://localhost loopback credentials keep their token and cross-port still rejects", async () => {
    const localhostHome = path.join(root, "localhost-home");
    const localhostConfigDir = path.join(localhostHome, ".config", "postbox");
    fs.mkdirSync(localhostConfigDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(localhostConfigDir, "credentials.json"),
      JSON.stringify({ server: `http://localhost:${portB}`, token: "TOKEN-LOCALHOST-B", scope: "agent" }),
      { mode: 0o600 },
    );
    const connLocalhost = await ensurePostboxConnection({
      env: { XDG_DATA_HOME: path.join(localhostHome, ".local", "share") },
      homedir: localhostHome,
      binPath: fakeBin,
      onWarning: () => {},
    });
    assert.equal(connLocalhost.mode, "local");
    assert.equal(connLocalhost.serverUrl, `http://127.0.0.1:${portB}`);
    assert.equal(connLocalhost.token, "TOKEN-LOCALHOST-B");
    assert.equal(connLocalhost.spawned, false);

    // Explicit localhost:<portB> matches saved http://localhost:<portB>, while explicit 127.0.0.1:<portB> stays strict.
    const connExplicitLocalhost = await ensurePostboxConnection({
      env: {
        XDG_DATA_HOME: path.join(localhostHome, ".local", "share"),
        POSTBOX_LOCAL_ADDR: `localhost:${portB}`,
      },
      homedir: localhostHome,
      binPath: fakeBin,
      onWarning: () => {},
    });
    assert.equal(connExplicitLocalhost.token, "TOKEN-LOCALHOST-B");

    const connExplicitIp = await ensurePostboxConnection({
      env: {
        XDG_DATA_HOME: path.join(localhostHome, ".local", "share"),
        POSTBOX_LOCAL_ADDR: `127.0.0.1:${portB}`,
      },
      homedir: localhostHome,
      binPath: fakeBin,
      onWarning: () => {},
    });
    assert.equal(connExplicitIp.token, null);
  });

  await t.test("M1: validateLocalAddr distinguishes explicit :80 from omitted port", () => {
    assert.equal(validateLocalAddr("127.0.0.1:80"), "127.0.0.1:80");
    assert.equal(validateLocalAddr("localhost:80"), "127.0.0.1:80");
    assert.equal(validateLocalAddr("127.0.0.1"), "127.0.0.1:7740");
    assert.equal(validateLocalAddr("localhost"), "127.0.0.1:7740");
    assert.throws(() => validateLocalAddr("127.0.0.1:0"));
    assert.throws(() => validateLocalAddr("127.0.0.1:"));
  });
});

test("D2 / H13: MCP daemon honors saved loopback address and handles concurrent local starts without dead PIDs", async (t) => {
  const binPath = resolvePostboxBin();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-d2-"));
  // One hook: hooks run in the order they were added, and the daemon is found through its PID file in root.
  t.after(async () => {
    await stopManagedDaemon(path.join(root, "xdg2", "postbox"));
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. Saved loopback address in credentials.json is reused instead of spawning on port 7740.
  const xdg1 = path.join(root, "xdg1");
  const dataDir1 = path.join(xdg1, "postbox");
  fs.mkdirSync(dataDir1, { recursive: true, mode: 0o700 });
  const port1 = await getFreePort();
  const hub1 = spawn(binPath, ["serve", "--local", "--addr", `127.0.0.1:${port1}`, "--data-dir", dataDir1], {
    stdio: "ignore",
  });
  t.after(() => {
    if (hub1.exitCode === null) {
      hub1.kill("SIGTERM");
    }
  });
  const deadline = Date.now() + 10_000;
  let healthy = false;
  let lastHealthErr = null;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port1}/healthz`);
      if (r.ok) {
        healthy = true;
        break;
      }
      lastHealthErr = `HTTP ${r.status}`;
    } catch (err) {
      lastHealthErr = err?.cause?.code ?? err?.message ?? String(err);
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(healthy, true, `hub1 did not become healthy (${lastHealthErr})`);
  const boot = spawnSync(binPath, ["--data-dir", dataDir1, "token", "bootstrap"], { encoding: "utf8" });
  assert.equal(boot.status, 0, boot.stderr);
  const tok1 = JSON.parse(boot.stdout).token;
  fs.writeFileSync(
    path.join(dataDir1, "credentials.json"),
    JSON.stringify({ server: `http://127.0.0.1:${port1}`, token: tok1, scope: "human" }),
    { mode: 0o600 },
  );

  const fakeBin = path.join(root, "should-not-spawn.sh");
  fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  const reused = await ensurePostboxConnection({
    env: { PATH: process.env.PATH, XDG_DATA_HOME: xdg1 },
    homedir: root,
    binPath: fakeBin,
    onWarning: () => {},
  });
  assert.equal(reused.mode, "local");
  assert.equal(reused.serverUrl, `http://127.0.0.1:${port1}`);
  assert.equal(reused.spawned, false);
  assert.equal(reused.token, tok1);
  hub1.kill("SIGTERM");

  // 2. Concurrent ensurePostboxConnection calls on one cold dataDir both succeed and write a live PID.
  const xdg2 = path.join(root, "xdg2");
  const dataDir2 = path.join(xdg2, "postbox");
  fs.mkdirSync(dataDir2, { recursive: true, mode: 0o700 });
  const port2 = await getFreePort();
  const boot2 = spawnSync(
    binPath,
    ["--data-dir", dataDir2, "token", "bootstrap", "--scope", "agent", "--principal", "local-agent"],
    { encoding: "utf8" },
  );
  assert.equal(boot2.status, 0, boot2.stderr);
  const tok2 = JSON.parse(boot2.stdout).token;
  fs.writeFileSync(
    path.join(dataDir2, "credentials.json"),
    JSON.stringify({ server: `http://127.0.0.1:${port2}`, token: tok2, scope: "agent" }),
    { mode: 0o600 },
  );

  const [cA, cB, cC] = await Promise.all([
    ensurePostboxConnection({
      env: { PATH: process.env.PATH, XDG_DATA_HOME: xdg2 },
      homedir: root,
      binPath,
      onWarning: () => {},
    }),
    ensurePostboxConnection({
      env: { PATH: process.env.PATH, XDG_DATA_HOME: xdg2 },
      homedir: root,
      binPath,
      onWarning: () => {},
    }),
    ensurePostboxConnection({
      env: { PATH: process.env.PATH, XDG_DATA_HOME: xdg2 },
      homedir: root,
      binPath,
      onWarning: () => {},
    }),
  ]);
  for (const c of [cA, cB, cC]) {
    assert.equal(c.serverUrl, `http://127.0.0.1:${port2}`);
  }
  assert.equal([cA, cB, cC].filter((c) => c.spawned).length, 1, "exactly one starter owns the spawned daemon");
  const pidObj = JSON.parse(fs.readFileSync(path.join(dataDir2, "postbox.pid"), "utf8"));
  assert.ok(Number.isInteger(pidObj.pid) && pidObj.pid > 0);
  // Process named in postbox.pid must be alive.
  process.kill(pidObj.pid, 0);
});

test("Q3 & Q4 / H11: MCP ask_human opens gate on owned lease, rejects non-owners, and postbox_claim renews active lease without lease_secs", async (t) => {
  // Schema check: unimplemented lease_secs parameter is removed.
  const claimDef = TOOL_DEFINITIONS.find((d) => d.name === "postbox_claim");
  assert.ok(claimDef);
  assert.equal("lease_secs" in claimDef.inputSchema.properties, false);
  assert.deepEqual(validateToolArgs("postbox_claim", { thread_id: "thr-1" }), { thread_id: "thr-1" });

  const binPath = resolvePostboxBin();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-q3q4-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = await getFreePort();
  const hub = spawn(binPath, ["serve", "--mode", "hub", "--addr", `127.0.0.1:${port}`, "--data-dir", dataDir], {
    stdio: "ignore",
  });
  t.after(() => {
    if (hub.exitCode === null) hub.kill("SIGTERM");
    fs.rmSync(root, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${baseUrl}/healthz`)).ok) {
        ready = true;
        break;
      }
    } catch (err) {
      if (err?.code === "ERR_INVALID_URL") throw err;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(ready, true, "hub did not start");

  const boot = spawnSync(binPath, ["--data-dir", dataDir, "token", "bootstrap"], { encoding: "utf8" });
  assert.equal(boot.status, 0, boot.stderr);
  const humanTok = JSON.parse(boot.stdout).token;

  const api = async (tok, method, route, body) => {
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json() };
  };

  const agentA = (await api(humanTok, "POST", "/api/tokens", { scope: "agent", label: "a", principal_id: "worker-a" })).data.token;
  const agentB = (await api(humanTok, "POST", "/api/tokens", { scope: "agent", label: "b", principal_id: "worker-b" })).data.token;

  const mcpA = new StdioMcpClient({
    PATH: process.env.PATH,
    HOME: root,
    POSTBOX_SERVER: baseUrl,
    POSTBOX_TOKEN: agentA,
    POSTBOX_PEER: "worker-a@m1",
  });
  const mcpB = new StdioMcpClient({
    PATH: process.env.PATH,
    HOME: root,
    POSTBOX_SERVER: baseUrl,
    POSTBOX_TOKEN: agentB,
    POSTBOX_PEER: "worker-b@m1",
  });
  t.after(async () => {
    await mcpA.close();
    await mcpB.close();
  });

  for (const client of [mcpA, mcpB]) {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "claude-code", version: "1.0.0" },
    });
  }

  // Q4: claim -> claim again renews for owner; non-owner claim still fails with error.
  const t1 = (await api(humanTok, "POST", "/api/threads", { slug: "lease-test", title: "Lease test" })).data;
  const claim1 = await mcpA.request("tools/call", { name: "postbox_claim", arguments: { thread_id: t1.id } });
  assert.equal(claim1.result.isError, undefined, JSON.stringify(claim1.result));
  const claimRenew = await mcpA.request("tools/call", { name: "postbox_claim", arguments: { thread_id: t1.id } });
  assert.equal(claimRenew.result.isError, undefined, JSON.stringify(claimRenew.result));
  const renewData = JSON.parse(claimRenew.result.content[0].text);
  assert.equal(renewData.next.state.phase, "working");

  const claimNonOwner = await mcpB.request("tools/call", { name: "postbox_claim", arguments: { thread_id: t1.id } });
  assert.equal(claimNonOwner.result.isError, true, "non-owner claim/renew must fail with 409");

  // Q3 / H11: non-owner ask_human returns error; owner ask_human opens approval gate cleanly!
  const askNonOwner = await mcpB.request("tools/call", {
    name: "postbox_ask_human",
    arguments: {
      thread_id: t1.id,
      title: "Hijack?",
      fields: [{ type: "confirm", id: "go", label: "Hijack?", required: true }],
      wait: false,
    },
  });
  assert.equal(askNonOwner.result.isError, true, "non-owner ask_human must return an error");

  const askOwner = await mcpA.request("tools/call", {
    name: "postbox_ask_human",
    arguments: {
      thread_id: t1.id,
      title: "Deploy?",
      fields: [{ type: "confirm", id: "go", label: "Deploy?", required: true }],
      wait: false,
    },
  });
  assert.equal(askOwner.result.isError, undefined, JSON.stringify(askOwner.result));
  const askData = JSON.parse(askOwner.result.content[0].text);
  assert.equal(askData.thread_gate, "pending_human_approval");

  const threads = (await api(humanTok, "GET", "/api/threads")).data;
  const row = threads.find((x) => x.id === t1.id);
  assert.equal(row.record.state.phase, "inbox");
  assert.equal(row.record.approval.pending, true);
});
