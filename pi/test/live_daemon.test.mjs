import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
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

async function waitForDaemonReady(baseUrl, socketPath, child, t) {
  // A cold daemon can spend several seconds on the initial SQLite migrations.
  const timeout = 30_000;
  const signal = AbortSignal.timeout(timeout);
  await t.waitFor(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    assert.ok(fs.existsSync(socketPath), "waiting for local.sock");
    const res = await fetch(`${baseUrl}/healthz`, { signal });
    await res.body?.cancel();
    assert.ok(res.ok, `HTTP ${res.status}`);
  }, { timeout });
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(`postbox daemon exited early: ${child.signalCode ?? child.exitCode}`);
  }
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function stopDaemon({ proc, closed }, signal) {
  if (proc.exitCode === null && proc.signalCode === null) proc.kill(signal);
  const timer = signal === "SIGTERM" ? setTimeout(() => proc.kill("SIGKILL"), 3000) : null;
  try {
    await closed;
  } finally {
    clearTimeout(timer);
  }
}

async function startDaemon(t, binPath, tempDir, launch = spawn, ready = waitForDaemonReady) {
  let active;
  t.after(async () => {
    if (active) await stopDaemon(active, "SIGTERM");
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // SIGKILL can leave a socket and database behind. Only this attempt can create this socket.
    const dir = fs.mkdtempSync(path.join(tempDir, "run-"));
    const socketPath = path.join(dir, "local.sock");
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc = launch(binPath, ["--data-dir", dir, "serve", "--local", "--addr", `127.0.0.1:${port}`], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    const closed = new Promise((resolve) => proc.once("close", resolve));
    try {
      await once(proc, "spawn");
      await ready(baseUrl, socketPath, proc, t);
      active = { proc, closed };
      return { socketPath, dbPath: path.join(dir, "postbox.db"), baseUrl };
    } catch (err) {
      await stopDaemon({ proc, closed }, "SIGKILL");
      const message = `${err.message}\nstderr: ${stderr}`;
      if (attempt === maxAttempts || !/exited early|AddrInUse|Address already in use/i.test(message)) {
        throw new Error(message, { cause: err });
      }
    }
  }
}

async function askReply(clientA, clientB, i) {
  const timeoutMs = 2000;
  async function respond() {
    const deadline = performance.now() + timeoutMs;
    // Each Unix RPC yields to I/O. A timer here would add scheduler delay to the sample.
    do {
      const inbox = await clientB.pollInbox("agent-b");
      const msg = inbox.find((m) => m.ask_id);
      if (msg) return clientB.reply({ askId: msg.ask_id, from: "agent-b", text: `ack-${i}` });
    } while (performance.now() < deadline);
    assert.fail("responder did not receive the ask");
  }

  const [response] = await Promise.all([
    clientA.ask({ from: "agent-a", to: "agent-b", text: `ping-${i}`, timeoutMs }),
    respond(),
  ]);
  assert.equal(response.reply, `ack-${i}`);
}

async function measureAskReply(clientA, clientB) {
  await askReply(clientA, clientB, "warmup"); // Initialize the SQLite WAL before timing requests.
  const samples = [];
  // With 40 samples, nearest-rank p95 omits the two slowest requests.
  for (let i = 0; i < 40; i++) {
    const t0 = performance.now();
    await askReply(clientA, clientB, i);
    samples.push(performance.now() - t0);
  }
  return samples;
}

async function claimInOverlay(client) {
  const state = await openInboxOverlay({
    custom(factory) {
      return new Promise((resolve, reject) => {
        const tui = {
          terminal: { rows: 18 },
          requestRender() {
            const frame = comp.render(80);
            if (frame.some((line) => /Thread claimed\.|Error:/.test(line))) comp.handleInput("q");
          },
        };
        const comp = factory(tui, {}, {}, () => {
          clearTimeout(timer);
          resolve();
        });
        assert.ok(comp.render(80).some((line) => line.includes("overlay-e2e")));
        const timer = setTimeout(() => {
          comp.dispose();
          reject(new Error("The overlay did not finish the claim"));
        }, 3000);
        comp.handleInput("c");
      });
    },
  }, client);
  assert.equal(state.statusMessage, "Thread claimed.");
  return state;
}

test("daemon retry waits for the killed child and starts with a clean socket path", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-pi-retry-"));
  const steps = [];
  function launch(_bin, args) {
    const socket = path.join(args[1], "local.sock");
    steps.push(fs.existsSync(socket) ? "stale" : "clean");
    const proc = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(), exitCode: null, signalCode: null,
      kill(signal) {
        setImmediate(() => {
          steps.push(signal);
          proc.signalCode = signal;
          proc.emit("exit", null, signal);
          proc.emit("close", null, signal);
        });
      },
    });
    process.nextTick(() => proc.emit("spawn"));
    return proc;
  }
  await startDaemon(t, "postbox", dir, launch, async (_url, socket) => {
    if (steps.length === 1) {
      fs.writeFileSync(socket, "");
      throw new Error("AddrInUse");
    }
  });
  assert.deepEqual(steps, ["clean", "SIGKILL", "clean"]);
});

test("overlay waits for completion of a slow claim before quitting", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers();
  const committed = Promise.withResolvers();
  const overlay = claimInOverlay({
    async listThreads() {
      return [{ id: "topic", slug: "overlay-e2e", title: "Claim", record: { state: { phase: "waiting_agent" } } }];
    },
    sendCommand() {
      started.resolve();
      return committed.promise;
    },
  });
  await started.promise;
  t.mock.timers.tick(1000);
  committed.resolve();
  assert.equal((await overlay).statusMessage, "Thread claimed.");
});

function simulatedPeers() {
  let pending;
  let polls = 0;
  return {
    ask() {
      pending = Promise.withResolvers();
      return pending.promise;
    },
    async pollInbox() { return ++polls === 2 ? [] : [{ ask_id: "message" }]; },
    async reply({ text }) { pending.resolve({ reply: text }); },
  };
}

test("ask/reply p95 excludes an isolated outlier but detects a slow tail", async () => {
  const peers = simulatedPeers();
  const samples = await measureAskReply(peers, peers);
  const values = samples.map((_, i) => i === 0 ? 100 : 1);
  assert.equal(percentile(values, 95), 1);
  values.fill(100, 0, Math.ceil(values.length / 10));
  assert.equal(percentile(values, 95), 100);
});

test("ask/reply responder polls again without a timer when the inbox is empty", async (t) => {
  const timers = t.mock.method(globalThis, "setTimeout");
  const peers = simulatedPeers();
  await measureAskReply(peers, peers);
  assert.equal(timers.mock.callCount(), 0);
});

async function registerPeers(t, tempDir) {
  const binPath = findOrBuildPostboxBinary();
  const { baseUrl, socketPath, dbPath } = await startDaemon(t, binPath, tempDir);
  const tokenA = seedToken(dbPath, "agent", "agent-a", "worker-a");
  const tokenB = seedToken(dbPath, "agent", "agent-b", "worker-b");
  const clientA = new PostboxClient({ socketPath, baseUrl, token: tokenA, principal: "agent-a", transport: "unix" });
  const clientB = new PostboxClient({ socketPath, baseUrl, token: tokenB, principal: "agent-b", transport: "unix" });
  t.after(() => {
    clientA.close();
    clientB.close();
  });
  await clientA.register({ id: "id-a", name: "agent-a", machine: "local", cwd: tempDir });
  await clientB.register({ id: "id-b", name: "agent-b", machine: "local", cwd: tempDir });
  const peers = await clientA.listPeers();
  assert.deepEqual(
    peers.map((p) => p.name),
    ["agent-a", "agent-b"],
  );

  return { clientA, clientB, baseUrl, socketPath, dbPath, tokenA, binPath };
}

function rpcTestDirectory(t) {
  // Isolate RPC latency from other jobs' disk flushes. The durable workflow uses the normal temp directory.
  if (process.platform === "linux") {
    try {
      const dir = fs.mkdtempSync("/dev/shm/postbox-pi-rpc-");
      t.diagnostic("RPC timing uses SQLite WAL on /dev/shm.");
      return dir;
    } catch (err) {
      if (!["ENOENT", "EACCES", "EROFS"].includes(err.code)) throw err;
      t.diagnostic(`/dev/shm: ${err.code}. RPC timing uses the system temp directory.`);
    }
  }
  return fs.mkdtempSync(path.join(os.tmpdir(), "postbox-pi-rpc-"));
}

test("live postbox daemon: Unix RPC median and p95", async (t) => {
  const { clientA, clientB, binPath } = await registerPeers(t, rpcTestDirectory(t));
  // CI and verify-all run the unoptimized Cargo binary. Use the tighter limits for other paths.
  const debug = path.basename(path.dirname(binPath)) === "debug";
  const askLimit = debug ? { median: 20, p95: 50 } : { median: 10, p95: 20 };
  await clientA.ping(); // Warm up.
  const pingSamples = [];
  // Give p95 five samples above the cutoff instead of just one on a busy runner.
  for (let i = 0; i < 100; i++) {
    const t0 = performance.now();
    const pong = await clientA.ping();
    const dt = performance.now() - t0;
    assert.equal(pong.reply, "pong");
    pingSamples.push(dt);
  }
  const pingMedian = percentile(pingSamples, 50);
  const pingP95 = percentile(pingSamples, 95);

  const askReplySamples = await measureAskReply(clientA, clientB);
  const askMedian = percentile(askReplySamples, 50);
  const askP95 = percentile(askReplySamples, 95);

  t.diagnostic(
    `Unix socket latency: ping (n=${pingSamples.length}) median=${pingMedian.toFixed(3)}ms p95=${pingP95.toFixed(3)}ms` +
    ` | ask/reply (n=${askReplySamples.length}) median=${askMedian.toFixed(3)}ms p95=${askP95.toFixed(3)}ms` +
    ` (limits: ${askLimit.median}/${askLimit.p95}ms)`,
  );
  assert.ok(pingMedian < 10, `ping median ${pingMedian.toFixed(3)}ms must be below 10ms`);
  assert.ok(pingP95 < 10, `ping p95 ${pingP95.toFixed(3)}ms must be below 10ms`);
  assert.ok(askMedian < askLimit.median, `ask/reply median ${askMedian.toFixed(3)}ms must be below ${askLimit.median}ms`);
  assert.ok(askP95 < askLimit.p95, `ask/reply p95 ${askP95.toFixed(3)}ms must be below ${askLimit.p95}ms`);
});

test("live postbox daemon: durable HTTP workflow, SSE delivery, and zero self-wake", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-pi-live-"));
  const { clientA, clientB, baseUrl, socketPath, dbPath, tokenA } = await registerPeers(t, tempDir);
  const tokenHuman = seedToken(dbPath, "human", "owner", "human-test");
  const clientHuman = new PostboxClient({ socketPath, baseUrl, token: tokenHuman, principal: "owner" });
  t.after(() => clientHuman.close());
  await askReply(clientA, clientB, "durable");

  const watcherA = clientA.createWatcher({ selfPrincipal: "agent-a" });
  const watcherB = clientB.createWatcher({ selfPrincipal: "agent-b" });
  const wakesA = [];
  const wakesB = [];
  watcherA.on("wake", (ev) => wakesA.push(ev));
  watcherB.on("wake", (ev) => wakesB.push(ev));
  t.after(() => {
    watcherA.stop();
    watcherB.stop();
  });
  watcherA.start();
  watcherB.start();
  await t.waitFor(() => {
    assert.equal(watcherA.state.kind, "Live");
    assert.equal(watcherB.state.kind, "Live");
  }, { timeout: 3000 });

  // Durable HTTP thread lifecycle: post -> claim -> handoff -> claim -> settle.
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

  await t.waitFor(() => assert.ok(wakesB.length >= 1, "agent-b must receive a live SSE wake"), { timeout: 2000 });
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

  // HTTP /api/rpc fallback when local socket does not exist.
  const httpFallbackClient = new PostboxClient({
    socketPath: path.join(tempDir, "missing.sock"),
    baseUrl,
    token: tokenA,
    principal: "agent-a",
  });
  const httpPong = await httpFallbackClient.ping();
  assert.equal(httpPong.reply, "pong");
  httpFallbackClient.close();

  // Open the overlay, claim a thread and verify the change on the daemon.
  const overlayThread = await clientA.createThread({
    slug: "overlay-e2e",
    title: "Overlay interactive check",
    target: "any",
  });
  await claimInOverlay(clientA);
  const workingThreads = await clientA.listThreads({ phase: "working" });
  assert.ok(workingThreads.some((th) => th.id === overlayThread.id));

  // M4 live check: publishArtifact routes through /api/artifacts and triggers PublishScanner.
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
      res.end();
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

  await t.waitFor(() => assert.equal(wakes.length, 2), { timeout: 2000 });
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
  await t.waitFor(() => assert.equal(watcher.state.cursor, "0", "transport cursor must rebase"), { timeout: 2000 });
  assert.equal(wakes.length, 0, "resync control frame must not emit a spurious wake");
  assert.equal(subSse.state.lastSeq, 0, "active subscription must rebase lastSeq to 0 on resync");

  // Subscription 2 registered AFTER SSE is live with stale since=500 -> healed by 408 cursor_reset replay.
  const subReplay = watcher.subscribe({
    target: { artifact_id: "art-replay-heal" },
    since: 500,
    once: true,
  });
  await t.waitFor(() => assert.equal(subReplay.state.lastSeq, 0, "408 reset must rebase lastSeq"), { timeout: 2000 });

  // Now emit healed seq=1 and seq=2 events over SSE: both subscriptions must deliver!
  sseRes.write(
    'id: 1\nevent: form_answered\ndata: {"seq":1,"at":100,"kind":"form_answered","artifact_id":"art-sse-heal","via":"human","principal_id":"owner","server_rev":1,"answers":{"ok":true}}\n\n',
  );
  sseRes.write(
    'id: 2\nevent: form_answered\ndata: {"seq":2,"at":101,"kind":"form_answered","artifact_id":"art-replay-heal","via":"human","principal_id":"owner","server_rev":1,"answers":{"ok":true}}\n\n',
  );

  await t.waitFor(() => assert.equal(replies.length, 2, "both subscriptions must receive replies"), { timeout: 2000 });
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
