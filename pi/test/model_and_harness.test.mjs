import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import registerPostboxExtension, {
  PostboxClient,
  extractModelName,
  sanitizeHarnessName,
  sanitizeModelName,
} from "../src/index.mjs";

function findPostboxBinary() {
  if (process.env.POSTBOX_BIN && fs.existsSync(process.env.POSTBOX_BIN)) {
    return process.env.POSTBOX_BIN;
  }
  const targetDir =
    process.env.CARGO_TARGET_DIR ||
    path.resolve(import.meta.dirname, "../../../.shared-target");
  const candidate = path.join(targetDir, "debug", "postbox");
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

test("extractModelName, sanitizeModelName, and sanitizeHarnessName normalize inputs cleanly", () => {
  assert.equal(
    extractModelName({ provider: "anthropic", id: "claude-opus-4-6" }),
    "anthropic/claude-opus-4-6",
  );
  assert.equal(
    extractModelName({ provider: "anthropic", id: "anthropic/claude-opus-4-6" }),
    "anthropic/claude-opus-4-6",
  );
  assert.equal(
    extractModelName({ model: { provider: "openai", id: "gpt-5.4" } }),
    "openai/gpt-5.4",
  );
  assert.equal(extractModelName({ id: "claude-sonnet-4-6" }), "claude-sonnet-4-6");
  assert.equal(extractModelName("  gemini-2.5-pro\r\n\x00 "), "gemini-2.5-pro");
  assert.equal(extractModelName({}), null);
  assert.equal(extractModelName(null), null);

  const longModel = sanitizeModelName("x".repeat(200));
  assert.equal(longModel.length, 128);

  assert.equal(sanitizeHarnessName("Pi"), "pi");
  assert.equal(sanitizeHarnessName("Claude Code"), "claude-code");
  assert.equal(sanitizeHarnessName("Antigravity"), "antigravity");
  assert.equal(sanitizeHarnessName("Codex"), "codex");
  assert.equal(sanitizeHarnessName("---"), null);
  assert.ok(sanitizeHarnessName("a".repeat(64)).length <= 32);
});

test("Pi extension broadcasts harness + model on register, updates live on model_select, and exports/restores POSTBOX_PARENT_PEER", async (t) => {
  const requests = [];
  const server = http.createServer((req, res) => {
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
            address: body?.peer ?? "pi-model@local",
            handle: "pi-model",
            model: body?.model,
            harness: body?.harness,
          }),
        );
        return;
      }
      if (req.url === "/api/peers/heartbeat" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: "online",
            peer: body?.peer,
            model: body?.model,
            harness: body?.harness,
            last_seen_at: 200,
          }),
        );
        return;
      }
      if (req.url === "/api/peers/disconnect" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "offline" }));
        return;
      }
      if (req.url === "/api/me" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ principal_id: "pi-model@local", handle: "pi-model" }));
        return;
      }
      if (req.url?.startsWith("/api/events")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const prevParentPeer = process.env.POSTBOX_PARENT_PEER;
  const prevParentHarness = process.env.POSTBOX_PARENT_HARNESS;
  process.env.POSTBOX_PARENT_PEER = "previous-parent@local";
  process.env.POSTBOX_PARENT_HARNESS = "previous-harness";
  t.after(() => {
    if (prevParentPeer === undefined) delete process.env.POSTBOX_PARENT_PEER;
    else process.env.POSTBOX_PARENT_PEER = prevParentPeer;
    if (prevParentHarness === undefined) delete process.env.POSTBOX_PARENT_HARNESS;
    else process.env.POSTBOX_PARENT_HARNESS = prevParentHarness;
  });

  const { port } = server.address();
  const client = new PostboxClient({
    baseUrl: `http://127.0.0.1:${port}`,
    token: "tok-pi-model",
    principal: "pi-model@local",
    transport: "http",
    env: {},
  });

  const hooks = new Map();
  const entries = [];
  const fakePi = {
    registerTool() {},
    registerCommand() {},
    sendMessage() {},
    appendEntry(customType, data) { entries.push({ type: "custom", customType, data }); },
    on(event, handler) {
      hooks.set(event, handler);
    },
  };

  registerPostboxExtension(fakePi, { client, heartbeatIntervalMs: 60_000 });
  assert.ok(hooks.has("model_select"), "extension must hook model_select");

  const ctx = {
    mode: "tui",
    cwd: "/work/postbox",
    model: { provider: "anthropic", id: "claude-opus-4-6" },
    sessionManager: { getSessionName: () => "model-check", getSessionId: () => "model", getBranch: () => entries },
  };

  await hooks.get("session_start")({}, ctx);
  assert.equal(process.env.POSTBOX_PARENT_PEER, "pi-model@local");
  assert.equal(process.env.POSTBOX_PARENT_HARNESS, "pi");

  const regReq = requests.find((r) => r.url === "/api/peers/register");
  assert.ok(regReq, "session_start must register peer");
  assert.equal(regReq.body.harness, "pi");
  assert.equal(regReq.body.forum_listening, true);
  assert.equal(regReq.body.forum_receipts, true);
  assert.equal(regReq.body.model, "anthropic/claude-opus-4-6");
  assert.equal(regReq.harnessHeader, "pi");
  assert.equal(regReq.modelHeader, "anthropic/claude-opus-4-6");

  // Trigger model_select mid-session and verify immediate heartbeat.
  await hooks.get("model_select")({ model: { provider: "openai", id: "gpt-5.4" } }, ctx);
  const hbDeadline = Date.now() + 2_000;
  while (
    !requests.some((r) => r.url === "/api/peers/heartbeat" && r.body?.model === "openai/gpt-5.4") &&
    Date.now() < hbDeadline
  ) {
    await new Promise((r) => setTimeout(r, 5));
  }

  const switchHb = requests.find(
    (r) => r.url === "/api/peers/heartbeat" && r.body?.model === "openai/gpt-5.4",
  );
  assert.ok(switchHb, `expected immediate heartbeat on model_select, got: ${JSON.stringify(requests)}`);
  assert.equal(switchHb.body.harness, "pi");
  assert.equal(switchHb.body.forum_listening, true);
  assert.equal(switchHb.body.forum_receipts, true);
  assert.equal(switchHb.modelHeader, "openai/gpt-5.4");
  assert.equal(client.model, "openai/gpt-5.4");

  await hooks.get("session_shutdown")();
  assert.equal(process.env.POSTBOX_PARENT_PEER, "previous-parent@local");
  assert.equal(process.env.POSTBOX_PARENT_HARNESS, "previous-harness");
});

test("live postbox hub reflects Pi model_select updates in /api/peers and /api/activity", async (t) => {
  const binPath = findPostboxBinary();
  if (!binPath) {
    t.skip("postbox binary not built yet");
    return;
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-pi-model-live-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const boot = spawnSync(
    binPath,
    ["--data-dir", dataDir, "token", "bootstrap", "--principal", "owner", "--label", "pi-model-live"],
    { encoding: "utf8" },
  );
  assert.equal(boot.status, 0, boot.stderr);
  const token = JSON.parse(boot.stdout).token;

  let daemon = null;
  let baseUrl = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 5 && !baseUrl; attempt += 1) {
    const port = await getFreePort();
    const addr = `127.0.0.1:${port}`;
    const candidateUrl = `http://${addr}`;
    const proc = spawn(binPath, ["serve", "--mode", "hub", "--addr", addr, "--data-dir", dataDir], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let procStderr = "";
    proc.stderr.on("data", (chunk) => {
      procStderr += chunk.toString();
    });
    const deadline = Date.now() + 10_000;
    let healthy = false;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) {
        lastErr = new Error(`daemon exited early with code ${proc.exitCode}: ${procStderr.trim()}`);
        break;
      }
      try {
        const r = await fetch(`${candidateUrl}/healthz`);
        if (r.ok) {
          healthy = true;
          break;
        }
        lastErr = new Error(`HTTP ${r.status}`);
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    if (healthy) {
      daemon = proc;
      baseUrl = candidateUrl;
      break;
    }
    if (proc.exitCode === null) {
      proc.kill("SIGKILL");
    }
  }
  t.after(() => {
    daemon?.kill("SIGTERM");
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.ok(baseUrl, `live hub did not become healthy (${lastErr?.message ?? "timeout"})`);

  const prevParentPeer = process.env.POSTBOX_PARENT_PEER;
  const prevParentHarness = process.env.POSTBOX_PARENT_HARNESS;
  delete process.env.POSTBOX_PARENT_PEER;
  delete process.env.POSTBOX_PARENT_HARNESS;
  t.after(() => {
    if (prevParentPeer === undefined) delete process.env.POSTBOX_PARENT_PEER;
    else process.env.POSTBOX_PARENT_PEER = prevParentPeer;
    if (prevParentHarness === undefined) delete process.env.POSTBOX_PARENT_HARNESS;
    else process.env.POSTBOX_PARENT_HARNESS = prevParentHarness;
  });

  const client = new PostboxClient({
    baseUrl,
    token,
    principal: "pi-live-session@local",
    transport: "http",
    env: {},
  });
  const hooks = new Map();
  registerPostboxExtension(
    {
      registerTool() {},
      registerCommand() {},
      on(ev, fn) {
        hooks.set(ev, fn);
      },
    },
    { client, heartbeatIntervalMs: 60_000 },
  );

  const ctx = {
    mode: "tui",
    cwd: root,
    model: { provider: "anthropic", id: "claude-sonnet-4-6" },
    sessionManager: { getSessionName: () => "live-pi" },
  };
  await hooks.get("session_start")({}, ctx);
  t.after(async () => {
    await hooks.get("session_shutdown")();
  });

  const peers1 = await (
    await fetch(`${baseUrl}/api/peers`, { headers: { Authorization: `Bearer ${token}` } })
  ).json();
  const me1 = peers1.find((p) => p.address === "pi-live-session@local");
  assert.ok(me1, `peer not found in /api/peers: ${JSON.stringify(peers1)}`);
  assert.equal(me1.harness, "pi");
  assert.equal(me1.model, "anthropic/claude-sonnet-4-6");

  // Switch model via model_select and verify live update on hub within 1 second.
  await hooks.get("model_select")({ model: { provider: "google", id: "gemini-2.5-pro" } }, ctx);
  const switchDeadline = Date.now() + 1_000;
  let updatedPeer = null;
  while (Date.now() < switchDeadline) {
    const peers2 = await (
      await fetch(`${baseUrl}/api/peers`, { headers: { Authorization: `Bearer ${token}` } })
    ).json();
    const p = peers2.find((item) => item.address === "pi-live-session@local");
    if (p?.model === "google/gemini-2.5-pro") {
      updatedPeer = p;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(updatedPeer, "model_select update did not propagate to /api/peers within 1s");
  assert.equal(updatedPeer.harness, "pi");

  const activity = await (
    await fetch(`${baseUrl}/api/activity`, { headers: { Authorization: `Bearer ${token}` } })
  ).json();
  const node = activity.graph.nodes.find((n) => n.id === "pi-live-session@local");
  assert.ok(node, "peer node missing in /api/activity");
  assert.equal(node.harness, "pi");
  assert.equal(node.model, "google/gemini-2.5-pro");
});
