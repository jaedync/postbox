import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { PostboxClient, PostboxWatcher } from "../src/client.mjs";
import { openInboxOverlay } from "../src/inbox_tui.mjs";

function findOrBuildPostboxBinary() {
  if (process.env.POSTBOX_BIN && fs.existsSync(process.env.POSTBOX_BIN)) {
    return process.env.POSTBOX_BIN;
  }
  const targetDir =
    process.env.CARGO_TARGET_DIR ||
    path.resolve(import.meta.dirname, "../../target");
  const binPath = path.join(targetDir, "debug", "postbox");
  if (fs.existsSync(binPath)) {
    return binPath;
  }
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const res = spawnSync("cargo", ["build", "--offline", "-p", "postbox-cli"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PATH: `${process.env.HOME}/.cargo/bin:${process.env.PATH ?? ""}`,
      CARGO_TARGET_DIR: targetDir,
    },
    stdio: "pipe",
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`cargo build failed (${res.status}): ${res.stderr}`);
  }
  return binPath;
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

function seedToken(dbPath, via, principalId, label) {
  const raw = `pbx_${randomUUID().replace(/-/g, "")}`;
  const hash = createHash("sha256").update(raw).digest("hex");
  const db = new DatabaseSync(dbPath);
  try {
    const cols = db
      .prepare("PRAGMA table_info(tokens)")
      .all()
      .map((row) => row.name);
    const now = Math.floor(Date.now() / 1000);
    if (cols.includes("scope")) {
      const stmt = db.prepare(
        "INSERT INTO tokens(id, hash, via, scope, principal_id, label, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
      );
      stmt.run(randomUUID(), hash, via, via, principalId, label, now);
    } else {
      const stmt = db.prepare(
        "INSERT INTO tokens(id, hash, via, principal_id, label, created_at) VALUES(?, ?, ?, ?, ?, ?)",
      );
      stmt.run(randomUUID(), hash, via, principalId, label, now);
    }
  } finally {
    db.close();
  }
  return raw;
}

async function waitForDaemonReady(baseUrl, socketPath, child = null, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`postbox daemon exited early with code ${child.exitCode}`);
    }
    if (fs.existsSync(socketPath)) {
      try {
        const res = await fetch(`${baseUrl}/healthz`);
        if (res.ok) return;
        lastErr = new Error(`HTTP ${res.status}`);
      } catch (err) {
        lastErr = err;
      }
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`postbox daemon did not become ready within ${timeoutMs} ms (${lastErr?.message ?? "no response"})`);
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

test("live postbox daemon: Unix RPC <10 ms, durable HTTP workflow, SSE delivery, and zero self-wake", async (t) => {
  const binPath = findOrBuildPostboxBinary();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-pi-live-"));
  const socketPath = path.join(tempDir, "local.sock");
  const dbPath = path.join(tempDir, "postbox.db");

  let child = null;
  let baseUrl = null;
  let stderr = "";
  let startErr = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const port = await getFreePort();
    const candidateUrl = `http://127.0.0.1:${port}`;
    const proc = spawn(binPath, ["--data-dir", tempDir, "serve", "--local", "--addr", `127.0.0.1:${port}`], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let procStderr = "";
    proc.stderr.on("data", (chunk) => {
      procStderr += chunk.toString();
    });
    try {
      await waitForDaemonReady(candidateUrl, socketPath, proc);
      child = proc;
      baseUrl = candidateUrl;
      stderr = procStderr;
      startErr = null;
      break;
    } catch (err) {
      startErr = new Error(`${err.message}\nstderr: ${procStderr}`);
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
      }
      if (!/exited early|AddrInUse|Address already in use/i.test(startErr.message)) {
        break;
      }
    }
  }

  t.after(async () => {
    if (child && !child.killed) {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 3000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  if (startErr || !baseUrl) {
    throw startErr ?? new Error(`postbox daemon failed to start\nstderr: ${stderr}`);
  }

  const tokenA = seedToken(dbPath, "agent", "agent-a", "worker-a");
  const tokenB = seedToken(dbPath, "agent", "agent-b", "worker-b");
  const tokenHuman = seedToken(dbPath, "human", "owner", "human-test");

  const clientA = new PostboxClient({ socketPath, baseUrl, token: tokenA, principal: "agent-a", transport: "unix" });
  const clientB = new PostboxClient({ socketPath, baseUrl, token: tokenB, principal: "agent-b", transport: "unix" });
  const clientHuman = new PostboxClient({ socketPath, baseUrl, token: tokenHuman, principal: "owner" });

  // 1. Register both peers and verify listPeers over Unix socket.
  await clientA.register({ id: "id-a", name: "agent-a", machine: "local", cwd: tempDir });
  await clientB.register({ id: "id-b", name: "agent-b", machine: "local", cwd: tempDir });
  const peers = await clientA.listPeers();
  assert.deepEqual(
    peers.map((p) => p.name),
    ["agent-a", "agent-b"],
  );

  // 2. Measure Unix socket ping latency (30 samples) and ask/reply round-trip (10 samples).
  await clientA.ping(); // Warm up.
  const pingSamples = [];
  for (let i = 0; i < 30; i += 1) {
    const t0 = performance.now();
    const pong = await clientA.ping();
    const dt = performance.now() - t0;
    assert.equal(pong.reply, "pong");
    pingSamples.push(dt);
  }
  const pingMedian = percentile(pingSamples, 50);
  const pingP95 = percentile(pingSamples, 95);

  async function askReply(i) {
    const askPromise = clientA.ask({
      from: "agent-a",
      to: "agent-b",
      text: `ping-${i}`,
      timeoutMs: 2000,
    });

    // Responder polls immediately and replies.
    let askMsg = null;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const inbox = await clientB.pollInbox("agent-b");
      askMsg = inbox.find((m) => m.ask_id);
      if (askMsg) break;
      await new Promise((r) => setTimeout(r, 1));
    }
    assert.ok(askMsg, "responder must receive ask message");
    await clientB.reply({ askId: askMsg.ask_id, from: "agent-b", text: `ack-${i}` });
    const askResp = await askPromise;
    assert.equal(askResp.reply, `ack-${i}`);
  }

  await askReply("warmup"); // Initialize the SQLite WAL before timing requests.
  const askReplySamples = [];
  for (let i = 0; i < 10; i += 1) {
    const t0 = performance.now();
    await askReply(i);
    askReplySamples.push(performance.now() - t0);
  }
  const askMedian = percentile(askReplySamples, 50);
  const askP95 = percentile(askReplySamples, 95);

  t.diagnostic(
    `Unix socket latency: ping median=${pingMedian.toFixed(2)}ms p95=${pingP95.toFixed(2)}ms | ask/reply median=${askMedian.toFixed(2)}ms p95=${askP95.toFixed(2)}ms`,
  );
  assert.ok(pingMedian < 10, `ping median ${pingMedian.toFixed(2)}ms exceeded 10ms`);
  assert.ok(pingP95 < 10, `ping p95 ${pingP95.toFixed(2)}ms exceeded 10ms`);
  assert.ok(askMedian < 10, `ask/reply median ${askMedian.toFixed(2)}ms exceeded 10ms`);
  assert.ok(askP95 < 10, `ask/reply p95 ${askP95.toFixed(2)}ms exceeded 10ms`);

  // 3. Live SSE watchers on both clients.
  const watcherA = clientA.createWatcher({ selfPrincipal: "agent-a" });
  const watcherB = clientB.createWatcher({ selfPrincipal: "agent-b" });
  const wakesA = [];
  const wakesB = [];
  const eventsB = [];
  watcherA.on("wake", (ev) => wakesA.push(ev));
  watcherB.on("wake", (ev) => wakesB.push(ev));
  watcherB.on("event", (ev) => eventsB.push(ev));

  const waitLive = (watcher) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("watcher did not connect")), 3000);
      watcher.on("state", (st) => {
        if (st.kind === "Live") {
          clearTimeout(timer);
          resolve();
        }
      });
      watcher.start();
    });

  await Promise.all([waitLive(watcherA), waitLive(watcherB)]);

  t.after(() => {
    watcherA.stop();
    watcherB.stop();
    clientA.close();
    clientB.close();
    clientHuman.close();
  });

  // 4. Durable HTTP thread lifecycle: post -> claim -> handoff -> claim -> settle.
  const created = await clientA.createThread({
    slug: "live-integration",
    title: "Live daemon check",
    subscribers: [
      ["agent-a", "wake"],
      ["agent-b", "wake"],
    ],
    target: "any",
  });
  assert.ok(created.id);

  const msg = await clientA.postMessage(created.id, {
    kind: "message",
    body: "Initial durable payload for full-text search",
  });
  assert.equal(msg.thread_id, created.id);

  // Claim as agent-a, then hand off to agent-b (wakes agent-b, zero self-wake for agent-a).
  const claimA = await clientA.sendCommand(created.id, { action: "claim" });
  assert.equal(claimA.next.state.phase, "working");
  assert.equal(claimA.next.state.owner, "agent-a");

  const handoff = await clientA.sendCommand(created.id, {
    action: "handoff",
    next_target: { agent: "agent-b" },
  });
  assert.equal(handoff.next.state.phase, "waiting_agent");
  assert.deepEqual(handoff.deliveries, [{ agent: "agent-b", kind: "wake" }]);

  // Wait briefly for SSE delivery to arrive on watcherB.
  const sseDeadline = Date.now() + 2000;
  while (wakesB.length === 0 && Date.now() < sseDeadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(wakesB.length >= 1, "agent-b must receive live SSE wake event");
  assert.equal(wakesB[0].thread_id, created.id);
  assert.equal(wakesA.length, 0, "agent-a must receive zero self-wakes");

  // agent-b claims and settles.
  const claimB = await clientB.sendCommand(created.id, { action: "claim" });
  assert.equal(claimB.next.state.phase, "working");
  assert.equal(claimB.next.state.owner, "agent-b");

  const settled = await clientB.sendCommand(created.id, { action: "settle" });
  assert.equal(settled.next.state.phase, "settled");

  // FTS5 search finds our durable message.
  const hits = await clientA.search("durable payload");
  assert.ok(hits.some((h) => h.thread_id === created.id));

  // Verify human approval gate boundary via client.
  const approvalThread = await clientA.createThread({
    slug: "approval-gate",
    title: "Release approval",
    target: "any",
  });
  await clientA.sendCommand(approvalThread.id, { action: "claim" });
  await clientA.sendCommand(approvalThread.id, { action: "ask_human" });
  await assert.rejects(
    () => clientA.sendCommand(approvalThread.id, { action: "approve" }),
    /403/,
  );
  const approved = await clientHuman.sendCommand(approvalThread.id, { action: "approve" });
  assert.equal(approved.next.state.phase, "settled");
  assert.equal(approved.next.approval.approved_by, "human");

  // 5. HTTP /api/rpc fallback when local socket does not exist.
  const httpFallbackClient = new PostboxClient({
    socketPath: path.join(tempDir, "missing.sock"),
    baseUrl,
    token: tokenA,
    principal: "agent-a",
  });
  const httpPong = await httpFallbackClient.ping();
  assert.equal(httpPong.reply, "pong");
  httpFallbackClient.close();

  // 6. Close the loop: open /inbox overlay against live daemon, claim & reply & settle, close.
  const overlayThread = await clientA.createThread({
    slug: "overlay-e2e",
    title: "Overlay interactive check",
    target: "any",
  });
  await openInboxOverlay(
    {
      custom(factory) {
        return new Promise((resolve) => {
          const tui = { terminal: { rows: 18 }, requestRender() {} };
          const comp = factory(tui, {}, {}, () => resolve());
          const frame = comp.render(80);
          assert.ok(frame.some((line) => line.includes("overlay-e2e")));
          comp.handleInput("c");
          setTimeout(() => {
            comp.handleInput("q");
          }, 80);
        });
      },
    },
    clientA,
  );
  const workingThreads = await clientA.listThreads({ phase: "working" });
  assert.ok(workingThreads.some((th) => th.id === overlayThread.id));

  // 7. M4 live check: publishArtifact routes through /api/artifacts and triggers PublishScanner.
  const published = await clientA.publishArtifact({
    title: "Live clean report",
    kind: "markdown",
    body: "# Status\nAll checks green.",
    threadId: overlayThread.id,
  });
  assert.ok(published.artifact.id);
  assert.equal(published.revision.rev, 1);

  const syntheticToken = `${"pbx"}_${"a1b2c3d4".repeat(4)}`;
  await assert.rejects(
    () =>
      clientA.publishArtifact({
        title: "Secret leak attempt",
        kind: "markdown",
        body: `leaked ${syntheticToken}`,
      }),
    /422/,
  );
});

test("PostboxWatcher resumes SSE with Last-Event-ID header after disconnect", async (t) => {
  const receivedHeaders = [];
  const receivedAuth = [];
  let connCount = 0;

  const server = http.createServer((req, res) => {
    if (req.url !== "/api/events") {
      res.writeHead(404);
      res.end();
      return;
    }
    connCount += 1;
    receivedHeaders.push(req.headers["last-event-id"] ?? null);
    receivedAuth.push(req.headers.authorization ?? null);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    if (connCount === 1) {
      res.write('id: ev-77\nevent: thread_updated\ndata: {"kind":"thread_updated","actor":"agent-b","deliveries":[{"agent":"agent-a","kind":"wake"}]}\n\n');
      setTimeout(() => res.end(), 20);
    } else {
      res.write('id: ev-78\nevent: thread_updated\ndata: {"kind":"thread_updated","actor":"agent-b","deliveries":[{"agent":"agent-a","kind":"wake"}]}\n\n');
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const watcher = new PostboxWatcher({
    baseUrl,
    token: "tok-sse-test",
    selfPrincipal: "agent-a",
    backoff: { baseDelayMs: 30, maxDelayMs: 100 },
  });

  t.after(() => {
    watcher.stop();
    server.close();
  });

  const wakes = [];
  watcher.on("wake", (ev, cursor) => wakes.push({ ev, cursor }));
  watcher.start();

  const deadline = Date.now() + 2000;
  while (wakes.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }

  assert.equal(wakes.length, 2);
  assert.equal(wakes[0].cursor, "ev-77");
  assert.equal(wakes[1].cursor, "ev-78");
  assert.equal(receivedHeaders[0], null);
  assert.equal(receivedHeaders[1], "ev-77");
  assert.deepEqual(receivedAuth, ["Bearer tok-sse-test", "Bearer tok-sse-test"]);
  assert.equal(watcher.state.kind, "Live");
  assert.equal(watcher.state.cursor, "ev-78");
});

test("PostboxWatcher rebases active subscriptions on SSE cursor_reset resync and 408 replay without spurious wake", async (t) => {
  let sseRes = null;
  const waitQueries = [];

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url, "http://127.0.0.1");
    if (parsedUrl.pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      sseRes = res;
      res.write(
        'id: 0\nevent: resync\ndata: {"kind":"resync","reason":"cursor_reset","head_seq":0,"missed":0}\n\n',
      );
      return;
    }
    if (parsedUrl.pathname === "/api/wait") {
      waitQueries.push(parsedUrl.searchParams.toString());
      res.writeHead(408, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          matched: false,
          timeout: true,
          last_seq: 0,
          cursor_reset: true,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const watcher = new PostboxWatcher({
    baseUrl,
    token: "tok-reset-test",
    selfPrincipal: "agent-a",
    initialCursor: "500",
    backoff: { baseDelayMs: 30, maxDelayMs: 100 },
  });

  t.after(() => {
    watcher.stop();
    if (sseRes) sseRes.end();
    server.close();
  });

  const wakes = [];
  const replies = [];
  watcher.on("wake", (ev, cursor) => wakes.push({ ev, cursor }));
  watcher.on("reply", (ev, sub) => replies.push({ ev, sub }));

  // Subscription 1 registered BEFORE SSE connects with stale since=500 -> healed by SSE resync.
  const subSse = watcher.subscribe({
    target: { artifact_id: "art-sse-heal" },
    since: 500,
    once: true,
  });

  watcher.start();
  const deadline1 = Date.now() + 2000;
  while (watcher.state.cursor !== "0" && Date.now() < deadline1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(watcher.state.cursor, "0", "transport cursor must rebase to 0 on cursor_reset");
  assert.equal(wakes.length, 0, "resync control frame must not emit a spurious wake");
  assert.equal(subSse.state.lastSeq, 0, "active subscription must rebase lastSeq to 0 on resync");

  // Subscription 2 registered AFTER SSE is live with stale since=500 -> healed by 408 cursor_reset replay.
  const subReplay = watcher.subscribe({
    target: { artifact_id: "art-replay-heal" },
    since: 500,
    once: true,
  });
  const deadline2 = Date.now() + 2000;
  while (subReplay.state.lastSeq !== 0 && Date.now() < deadline2) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(subReplay.state.lastSeq, 0, "408 cursor_reset must rebase subscription lastSeq to 0");

  // Now emit healed seq=1 and seq=2 events over SSE: both subscriptions must deliver!
  sseRes.write(
    'id: 1\nevent: form_answered\ndata: {"seq":1,"at":100,"kind":"form_answered","artifact_id":"art-sse-heal","via":"human","principal_id":"owner","server_rev":1,"answers":{"ok":true}}\n\n',
  );
  sseRes.write(
    'id: 2\nevent: form_answered\ndata: {"seq":2,"at":101,"kind":"form_answered","artifact_id":"art-replay-heal","via":"human","principal_id":"owner","server_rev":1,"answers":{"ok":true}}\n\n',
  );

  const deadline3 = Date.now() + 2000;
  while (replies.length < 2 && Date.now() < deadline3) {
    await new Promise((r) => setTimeout(r, 10));
  }

  assert.equal(replies.length, 2, "both healed subscriptions must receive low-seq post-reset events");
  // Independent replay requests may complete in either order.
  const byId = new Map(replies.map(({ ev, sub }) => [sub.id, ev]));
  assert.equal(byId.get(subSse.id).seq, 1);
  assert.equal(byId.get(subSse.id).artifact_id, "art-sse-heal");
  assert.equal(byId.get(subReplay.id).seq, 2);
  assert.equal(byId.get(subReplay.id).artifact_id, "art-replay-heal");
  assert.deepEqual(wakes.map(({ ev }) => ev.seq), [1, 2]);
  assert.equal(wakes.length, 2, "only the 2 real form_answered events should emit wake (never resync)");
  assert.equal(watcher.state.cursor, "2");
  assert.ok(waitQueries.some((q) => q.includes("artifact_id=art-replay-heal")));
});
