import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import registerPostboxExtension, {
  PostboxClient,
  transitionReplySubscription,
  validateToolParams,
} from "../src/index.mjs";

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
    if (!socketPath || fs.existsSync(socketPath)) {
      try {
        const res = await fetch(`${baseUrl}/healthz`);
        if (res.ok) return;
        lastErr = new Error(`HTTP ${res.status}`);
      } catch (err) {
        lastErr = err;
      }
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`postbox daemon did not become ready within ${timeoutMs} ms (${lastErr?.message ?? "no response"})`);
}

async function spawnPostboxDaemon(t, binPath, tempDir, extraArgs, { socketPath = null } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const child = spawn(
      binPath,
      ["--data-dir", tempDir, "serve", ...extraArgs, "--addr", `127.0.0.1:${port}`],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    const closed = new Promise((resolve) => child.once("close", resolve));
    try {
      await waitForDaemonReady(baseUrl, socketPath, child);
      t.after(async () => {
        if (!child.killed && child.exitCode === null) {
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
      return { child, baseUrl, port, getStderr: () => stderr };
    } catch (err) {
      if (!child.killed && child.exitCode === null) {
        child.kill("SIGKILL");
      }
      await Promise.race([closed, new Promise((r) => setTimeout(r, 500)).then(() => {})]);
      lastErr = new Error(`${err.message}\nstderr: ${stderr}`);
      if (stderr.includes("AddrInUse") || stderr.includes("Address already in use")) {
        continue;
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
      throw lastErr;
    }
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
  throw lastErr ?? new Error("failed to start postbox daemon");
}

async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`condition not met within ${timeoutMs} ms`);
}

test("validateToolParams enforces postbox_subscribe_reply and postbox_ask_human subscribe defaults", () => {
  assert.throws(() => validateToolParams("postbox_subscribe_reply", {}), /thread_id|artifact_id|ask_id|peer/i);
  assert.throws(
    () => validateToolParams("postbox_subscribe_reply", { thread_id: "t-1", artifact_id: "a-1" }),
    /at most one/i,
  );
  assert.throws(
    () => validateToolParams("postbox_subscribe_reply", { ask_id: "ask-1", since: -1 }),
    /since/i,
  );

  const subOk = validateToolParams("postbox_subscribe_reply", { artifact_id: "art-1", since: 4 });
  assert.equal(subOk.artifact_id, "art-1");
  assert.equal(subOk.since, 4);
  assert.equal(subOk.once, true);

  const askDefault = validateToolParams("postbox_ask_human", { thread_id: "thr-1" });
  assert.equal(askDefault.subscribe, true);

  const askOptOut = validateToolParams("postbox_ask_human", { thread_id: "thr-1", subscribe: false });
  assert.equal(askOptOut.subscribe, false);
});

test("live Pi extension reactive follow-up subscriptions for human form answer, thread reply, and agent ask reply", async (t) => {
  const binPath = findOrBuildPostboxBinary();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-pi-subs-"));
  const socketPath = path.join(tempDir, "local.sock");
  const dbPath = path.join(tempDir, "postbox.db");

  const { baseUrl } = await spawnPostboxDaemon(t, binPath, tempDir, ["--local"], { socketPath });

  const tokenAgent = seedToken(dbPath, "agent", "pi-worker", "worker");
  const tokenPeer = seedToken(dbPath, "agent", "peer-helper", "helper");
  const tokenHuman = seedToken(dbPath, "human", "owner", "human");

  const agentClient = new PostboxClient({ socketPath, baseUrl, token: tokenAgent, principal: "pi-worker" });
  const peerClient = new PostboxClient({ socketPath, baseUrl, token: tokenPeer, principal: "peer-helper" });
  const humanClient = new PostboxClient({ socketPath, baseUrl, token: tokenHuman, principal: "owner" });

  // A peer can send as soon as registration finishes, before the watcher opens.
  const whoami = agentClient.whoami.bind(agentClient);
  agentClient.whoami = async () => {
    await peerClient.send({ to: "pi-worker", text: "before local SSE" });
    return whoami();
  };

  // Capture the custom messages Pi will deliver to the next turn.
  const tools = new Map();
  const hooks = new Map();
  const followUps = [];
  const replies = [];
  const fakePi = {
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    on(event, handler) {
      hooks.set(event, handler);
    },
    sendMessage(message, opts) {
      followUps.push({ ...message, opts });
    },
  };

  const ext = registerPostboxExtension(fakePi, {
    client: agentClient,
    onReply: (ev, sub) => replies.push({ ev, sub }),
  });

  await hooks.get("session_start")({}, { mode: "tui", cwd: tempDir });
  const watcher = ext.getWatcher();
  await waitUntil(() => watcher && watcher.state.kind === "Live");

  t.after(() => {
    hooks.get("session_shutdown")();
    peerClient.close();
    humanClient.close();
  });

  await peerClient.send({ to: "pi-worker", text: "after local SSE" });
  await waitUntil(() => replies.some(({ ev }) => ev.text === "after local SSE"));
  assert.deepEqual(replies.map(({ ev }) => ev.text), ["before local SSE", "after local SSE"]);

  // 1. Direct PostboxClient.waitForReply zero-race replay + timeout.
  const form1 = await agentClient.publishArtifact({
    title: "Pre-answered form",
    kind: "form",
    private: false,
    payload: {
      description: "Quick confirm",
      fields: [{ id: "ok", label: "Proceed?", type: "confirm", required: true }],
    },
  });
  const form1Id = form1.artifact.id;
  const form1Seq = form1.event_seq;
  assert.equal(typeof form1Seq, "number");

  await humanClient.httpJson("POST", `/api/artifacts/${encodeURIComponent(form1Id)}/answers`, {
    expected_rev: 0,
    artifact_rev: form1.revision.rev,
    answers: { ok: true },
  });

  const replayed = await agentClient.waitForReply({
    artifactId: form1Id,
    since: form1Seq,
    timeoutMs: 2000,
  });
  assert.equal(replayed.matched, true);
  assert.equal(replayed.event.kind, "form_answered");
  assert.equal(replayed.event.via, "human");
  assert.equal(replayed.event.answers.ok, true);

  const timedOut = await agentClient.waitForReply({
    artifactId: form1Id,
    since: replayed.event.seq,
    timeoutMs: 50,
  });
  assert.equal(timedOut.matched, false);
  assert.equal(timedOut.timeout, true);

  // 2. Human form answer via postbox_ask_human (subscribe: true by default) triggers reactive followUp.
  const thread = await agentClient.createThread({
    slug: "human-form-sub",
    title: "Deploy decision",
    target: "any",
  });
  await agentClient.sendCommand(thread.id, { action: "claim" });

  const form2 = await agentClient.publishArtifact({
    title: "Deploy form",
    kind: "form",
    threadId: thread.id,
    private: false,
    payload: {
      description: "Deploy target",
      fields: [{ id: "env", label: "Environment", type: "text", required: true }],
    },
  });
  const form2Id = form2.artifact.id;

  const askHumanRes = await tools.get("postbox_ask_human").execute("call-ask-human", {
    thread_id: thread.id,
    artifact_id: form2Id,
    prompt: "Please choose the deploy environment.",
  });
  assert.equal(askHumanRes.isError, undefined, JSON.stringify(askHumanRes));
  assert.ok(askHumanRes.details.subscription, "postbox_ask_human must subscribe by default");

  await humanClient.httpJson("POST", `/api/artifacts/${encodeURIComponent(form2Id)}/answers`, {
    expected_rev: 0,
    artifact_rev: form2.revision.rev,
    answers: { env: "production" },
  });

  await waitUntil(() => followUps.some((f) => f.content.includes("production")));
  const formFollowUp = followUps.find((f) => f.content.includes("production"));
  assert.deepEqual(formFollowUp.opts, { triggerTurn: true, deliverAs: "steer" });
  assert.match(formFollowUp.content, /human/i);
  assert.ok(replies.some((r) => r.ev.kind === "form_answered" && r.ev.artifact_id === form2Id));

  // 3. Agent ask reply via postbox_subscribe_reply triggers reactive followUp.
  const askPromise = agentClient.ask({
    from: "pi-worker",
    to: "peer-helper",
    text: "Did benchmarks pass?",
    timeoutMs: 5000,
  });

  let askMsg = null;
  for (let i = 0; i < 50; i += 1) {
    const inbox = await peerClient.pollInbox("peer-helper");
    askMsg = inbox.find((m) => m.ask_id);
    if (askMsg) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(askMsg, "peer-helper must receive ask_id");

  const subAskRes = await tools.get("postbox_subscribe_reply").execute("call-sub-ask", {
    ask_id: askMsg.ask_id,
  });
  assert.equal(subAskRes.isError, undefined, JSON.stringify(subAskRes));

  await peerClient.reply({
    askId: askMsg.ask_id,
    from: "peer-helper",
    text: "benchmarks green at 1.2ms",
  });

  const askResult = await askPromise;
  assert.equal(askResult.reply, "benchmarks green at 1.2ms");

  await waitUntil(() => followUps.some((f) => f.content.includes("benchmarks green at 1.2ms")));
  const askFollowUp = followUps.find((f) => f.content.includes("benchmarks green at 1.2ms"));
  assert.deepEqual(askFollowUp.opts, { triggerTurn: true, deliverAs: "steer" });
  assert.ok(replies.some((r) => r.ev.kind === "ask_replied" && r.ev.ask_id === askMsg.ask_id));

  // 4. Thread reply via postbox_ask_human (without artifact_id) triggers reactive followUp,
  //    and subscribe: false opts out cleanly.
  const thr2 = await agentClient.createThread({
    slug: "thread-reply-sub",
    title: "Quick question",
    target: "any",
  });
  await agentClient.sendCommand(thr2.id, { action: "claim" });
  const askThr = await tools.get("postbox_ask_human").execute("call-ask-thr", {
    thread_id: thr2.id,
    prompt: "Can we merge?",
  });
  assert.equal(askThr.isError, undefined);
  assert.ok(askThr.details.subscription);

  // A separate, explicit thread watch still gets peer comments. A comment cannot
  // consume the one-shot human wait, even when both watches see the same frame.
  const general = await tools.get("postbox_subscribe_reply").execute("watch-comments", { thread_id: thr2.id });
  const comment = await peerClient.postMessage(thr2.id, { kind: "reply", body: "Still checking" });
  // Tool details hold plain data (Pi clones them). The watcher reports each delivery.
  const delivered = (id) => replies.find((r) => r.sub?.id === id && r.sub.state?.phase === "Delivered");
  await waitUntil(() => delivered(general.details.subscription.id));
  const ownerReply = await humanClient.postMessage(thr2.id, { kind: "reply", body: "yes merge it" });
  await waitUntil(() => delivered(askThr.details.subscription.id) && Number(watcher.cursor) >= ownerReply.event_seq);
  const humanSeq = delivered(askThr.details.subscription.id).sub.state.seq;
  t.diagnostic(`Thread-only human wait: peer=${comment.event_seq}, human=${ownerReply.event_seq}, matched=${humanSeq}`);
  assert.equal(delivered(general.details.subscription.id).sub.state.seq, comment.event_seq);
  assert.equal(humanSeq, ownerReply.event_seq);
  assert.equal(followUps.filter((f) => f.content.includes("Still checking")).length, 1);
  assert.equal(followUps.filter((f) => f.content.includes("yes merge it")).length, 1);

  const thr3 = await agentClient.createThread({
    slug: "no-sub-thread",
    title: "Opt-out test",
    target: "any",
  });
  await agentClient.sendCommand(thr3.id, { action: "claim" });
  const askNoSub = await tools.get("postbox_ask_human").execute("call-no-sub", {
    thread_id: thr3.id,
    subscribe: false,
  });
  assert.equal(askNoSub.isError, undefined);
  assert.equal(askNoSub.details.subscription, null);

  // Replay through a state change and a self post from the actual daemon.
  const history = await agentClient.createThread({ slug: "burst", title: "Busy thread" });
  await agentClient.sendCommand(history.id, { action: "claim" });
  await agentClient.postMessage(history.id, { kind: "message", body: "Self post" });
  const burst = await Promise.all(Array.from({ length: 25 }, (_, i) =>
    humanClient.postMessage(history.id, { kind: "reply", body: "Reply " + i }),
  ));
  const expected = burst.map((m) => m.event_seq).sort((a, b) => a - b);
  await waitUntil(() => Number(watcher.state.cursor) >= expected.at(-1));
  const delayed = ext.subscribeReply({ target: { thread_id: history.id }, since: history.event_seq, once: false });
  const live = await humanClient.postMessage(history.id, { kind: "reply", body: "Live reply" });
  await waitUntil(() => delayed.state.lastSeq === live.event_seq);
  const actual = replies.filter(({ sub }) => sub?.id === delayed.id).map(({ ev }) => ev.seq);
  assert.deepEqual(actual, [...expected, live.event_seq]);
  assert.equal(delayed.unsubscribe(), true);
});

test("central hub HTTP-only mode: zero Unix socket, heartbeats, cycle detection, and reactive ask_failed follow-up", async (t) => {
  const binPath = findOrBuildPostboxBinary();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-pi-hub-"));
  const dbPath = path.join(tempDir, "postbox.db");
  const missingSocket = path.join(tempDir, "no-local.sock");
  // Bootstrap DB schema via token bootstrap before starting hub mode.
  const boot = spawnSync(
    binPath,
    ["--data-dir", tempDir, "token", "bootstrap", "--principal", "owner", "--label", "hub"],
    { encoding: "utf8" },
  );
  assert.equal(boot.status, 0, `bootstrap failed: ${boot.stderr}`);

  const { baseUrl } = await spawnPostboxDaemon(t, binPath, tempDir, ["--mode", "hub"]);
  assert.equal(fs.existsSync(path.join(tempDir, "local.sock")), false, "hub mode must not create local.sock");

  const tokenAlpha = seedToken(dbPath, "agent", "pi-alpha", "alpha");
  const tokenBeta = seedToken(dbPath, "agent", "pi-beta", "beta");

  const alphaClient = new PostboxClient({
    socketPath: missingSocket,
    baseUrl,
    token: tokenAlpha,
    principal: "pi-alpha",
  });
  const betaClient = new PostboxClient({
    socketPath: missingSocket,
    baseUrl,
    token: tokenBeta,
    principal: "pi-beta",
    transport: "http",
  });

  assert.equal(alphaClient.usesHttpTransport(), true, "missing socket must select HTTP hub transport");
  assert.equal(betaClient.usesHttpTransport(), true, "transport: http must select HTTP hub transport");

  const alphaTools = new Map();
  const alphaHooks = new Map();
  const alphaFollowUps = [];
  const alphaEntries = [];
  const alphaPi = {
    appendEntry(customType, data) { alphaEntries.push({ type: "custom", customType, data }); },
    registerTool(tool) {
      alphaTools.set(tool.name, tool);
    },
    registerCommand() {},
    on(event, handler) {
      alphaHooks.set(event, handler);
    },
    sendMessage(message, opts) {
      alphaFollowUps.push({ ...message, opts });
    },
  };

  const betaHooks = new Map();
  const betaFollowUps = [];
  const betaEntries = [];
  const betaPi = {
    appendEntry(customType, data) { betaEntries.push({ type: "custom", customType, data }); },
    registerTool() {},
    registerCommand() {},
    on(event, handler) {
      betaHooks.set(event, handler);
    },
    sendMessage(message, opts) {
      betaFollowUps.push({ ...message, opts });
    },
  };

  let alphaNow = Date.now();
  const alphaExt = registerPostboxExtension(alphaPi, {
    client: alphaClient,
    now: () => alphaNow,
    heartbeatIntervalMs: 100,
  });
  const betaErrors = [];
  let betaNow = Date.now();
  const betaExt = registerPostboxExtension(betaPi, {
    client: betaClient,
    now: () => betaNow,
    heartbeatIntervalMs: 100,
    onError: (err) => betaErrors.push(err),
  });

  await alphaHooks.get("session_start")({}, {
    mode: "tui", cwd: tempDir, sessionManager: { getSessionId: () => "alpha", getBranch: () => alphaEntries },
  });
  const whoami = betaClient.whoami.bind(betaClient);
  betaClient.whoami = async () => {
    betaClient.whoami = whoami;
    await alphaClient.send({ to: "pi-beta", text: "before hub SSE" });
    throw new Error("temporary identity failure");
  };
  await betaHooks.get("session_start")({}, {
    mode: "tui", cwd: tempDir, sessionManager: { getSessionId: () => "beta", getBranch: () => betaEntries },
  });
  await waitUntil(() => alphaExt.getWatcher()?.state.kind === "Live");
  await waitUntil(() => betaExt.getWatcher()?.state.kind === "Live");

  t.after(async () => {
    await alphaHooks.get("session_shutdown")();
    await betaHooks.get("session_shutdown")();
  });

  // Recover identity without any tool call from Pi.
  await waitUntil(() => betaClient.canonicalPrincipal !== null);
  assert.match(betaErrors[0]?.message, /temporary identity failure/);

  // 1. Peers, send, pollInbox, heartbeat, and ask/reply all work end-to-end over HTTP only.
  const peers = await alphaClient.listPeers();
  assert.ok(peers.some((p) => p.name === "pi-alpha" && p.status === "online"));
  assert.ok(peers.some((p) => p.name === "pi-beta" && p.status === "online"));

  const hb = await alphaClient.heartbeat({ forum_listening: true });
  assert.equal(hb.status, "online");

  await alphaClient.send({ to: "pi-beta", text: "hello over central hub" });
  // Auto-subscribed peer watcher on pi-beta wakes immediately with zero manual subscription!
  await waitUntil(() => betaFollowUps.some((f) => f.content.includes("hello over central hub")));
  const betaPeerWake = betaFollowUps.find((f) => f.content.includes("hello over central hub"));
  assert.deepEqual(betaPeerWake.opts, { triggerTurn: true, deliverAs: "steer" });
  assert.match(betaPeerWake.content, /^\[Untrusted Postbox peer data\] Message from .*hello over central hub/);

  const betaInbox = await betaClient.pollInbox("pi-beta");
  assert.deepEqual(betaInbox.map((m) => m.text), ["before hub SSE", "hello over central hub"]);
  assert.equal(betaFollowUps.length, 2);
  assert.match(betaFollowUps[0].content, /before hub SSE/);

  await t.test("the hub sends two addressed human replies as one Pi follow-up and no direct message", async (t) => {
    const listener = peers.find(p => p.address === betaClient.peer);
    assert.equal(listener?.forum_listening, true);
    const human = new PostboxClient({
      baseUrl, principal: "owner", transport: "http", token: seedToken(dbPath, "human", "owner", "forum"),
    });
    t.after(() => human.close());
    const thread = await alphaClient.createThread({ slug: "forum-window", title: "Forum replies" });
    const watch = betaExt.subscribeReply({ target: { thread_id: thread.id }, since: thread.event_seq });
    const start = betaFollowUps.length;
    const send = body => human.postMessage(thread.id, { kind: "reply", body, notify_peer: listener.address });
    const a = await send("first note");
    const b = await send("second note");
    const replay = await betaClient.waitForReply({ peer: listener.address, since: thread.event_seq, timeoutMs: 1000 });
    assert.equal(replay.event.kind, "thread_reply");
    assert.equal(replay.event.notify_peer, listener.address);
    assert.equal(replay.event.seq, a.event_seq);
    await waitUntil(() => watch.state.phase === "Delivered" && betaExt.getWatcher().listSubscriptions()
      .some(s => s.target.peer === listener.address && s.state.lastSeq === b.event_seq));
    assert.equal(watch.state.seq, a.event_seq);
    assert.equal(betaFollowUps.length, start);
    betaNow += 5_000;
    betaHooks.get("agent_settled")();
    await waitUntil(() => betaFollowUps.length > start);
    assert.equal(betaFollowUps.length, start + 1);
    if (a.delivery_id !== undefined) {
      assert.equal(replay.event.delivery_id, a.delivery_id);
      assert.notEqual(a.delivery_id, b.delivery_id);
      assert.deepEqual(betaEntries.find(e => e.data.op === "pickup")?.data.accepted, [a.delivery_id, b.delivery_id]);
    }
    assert.deepEqual(betaFollowUps[start].details.seqs, [a.event_seq, b.event_seq]);
    assert.match(betaFollowUps[start].content, /first note"\n.*second note/);
    betaHooks.get("context_with_system")({ messages: [{ role: "custom", ...betaFollowUps[start] }] });
    betaHooks.get("turn_end")({ outcome: "completed" });
    assert.deepEqual(await betaClient.pollInbox("pi-beta"), []);
    assert.equal(alphaFollowUps.length, 0);

    if (a.delivery_id === undefined) return; // Legacy hub.
    await t.test("reroute before pickup wakes only the new inbox and leaves comment watches armed", async () => {
      const original = await human.postMessage(thread.id, { kind: "reply", body: "move me", notify_peer: alphaClient.peer });
      const watches = ["thread", "human_thread"].map(kind => betaExt.subscribeReply({
        target: { kind, thread_id: thread.id }, since: original.event_seq,
      }));
      const path = `/api/threads/${thread.id}/notifications`;
      const [moved] = await human.httpJson("POST", `${path}/reroute`, {
        delivery_ids: [original.delivery_id], notify_peer: betaClient.peer,
      });
      assert.notEqual(moved.delivery_id, original.delivery_id);
      const pending = (entries, id) => entries.find(e => e.data.event?.delivery_id === id)?.data.event;
      await waitUntil(() => pending(alphaEntries, original.delivery_id) && pending(betaEntries, moved.delivery_id));
      const reissue = pending(betaEntries, moved.delivery_id);
      assert.equal(reissue.rerouted, true);
      assert.equal(reissue.message_id, original.id);
      assert.equal(reissue.body, original.body);
      alphaNow += 5_000;
      betaNow += 5_000;
      alphaHooks.get("agent_settled")();
      betaHooks.get("agent_settled")();
      await waitUntil(() => alphaEntries.some(e => e.data.op === "pickup") && betaFollowUps.length > start + 1);
      assert.deepEqual(alphaEntries.find(e => e.data.op === "pickup").data.accepted, []);
      assert.equal(alphaFollowUps.length, 0);
      assert.deepEqual(betaFollowUps.slice(start + 1).map(m => m.details.seqs), [[reissue.seq]]);
      assert.ok(watches.every(w => w.state.phase === "Active"));
      for (const w of watches) w.unsubscribe();
      const records = await human.httpJson("GET", path);
      assert.equal(records.find(r => r.delivery_id === moved.delivery_id)?.status, "picked_up");
    });
  });

  await t.test("only a targeted wake reaches Pi, once on the stream and once in a separate replay", async (t) => {
    const start = betaFollowUps.length;
    const handoffs = [];
    for (const mode of ["digest", "silent", "wake"]) {
      const thread = await alphaClient.createThread({
        slug: `route-${mode}`, title: `Handoff ${mode}`,
        subscribers: [[alphaClient.peer, "wake"], [betaClient.peer, mode]],
      });
      const claimed = await alphaClient.sendCommand(thread.id, { action: "claim" });
      const route = (next_target) => alphaTools.get("postbox_handoff").execute("handoff", { thread_id: thread.id, next_target });
      const missing = await route("missing");
      assert.equal(missing.isError, true, "an unknown peer must not cost the sender the lease");
      const result = await route("pi-beta");
      assert.equal(result.isError, undefined, result.content[0].text);
      const sent = result.details;
      assert.deepEqual(sent.next.state.target, { agent: betaClient.canonicalPrincipal });
      assert.deepEqual(sent.deliveries, mode === "silent" ? [] : [{ agent: betaClient.canonicalPrincipal, kind: mode }]);
      await betaClient.sendCommand(thread.id, { action: "claim" });
      handoffs.push({ thread, claimed, sent });
    }
    const { thread, claimed, sent } = handoffs.at(-1);
    const journal = await betaClient.waitForReply({ peer: betaClient.peer, since: claimed.event_seq, timeoutMs: 1000 });
    assert.equal(journal.event.kind, "thread_state_changed");
    assert.equal(journal.event.seq, sent.event_seq);

    // The second stream starts *after* the handoff. Only /api/wait can recover it.
    const replay = betaClient.createWatcher({ initialCursor: String(sent.event_seq) });
    t.after(() => replay.stop());
    const inbox = betaExt.getWatcher().listSubscriptions().find((s) => s.target.peer === betaClient.peer);
    const history = [];
    replay.on("reply", (ev) => history.push(ev));
    replay.subscribe({ target: inbox.target, since: claimed.event_seq, once: false });
    replay.start();
    await alphaClient.send({ to: betaClient.peer, text: "after handoff" });
    await waitUntil(() => history.some((ev) => ev.text === "after handoff") &&
      betaFollowUps.some((f) => f.content.includes("after handoff")) && Number(alphaExt.getWatcher().cursor) >= sent.event_seq);
    const turns = betaFollowUps.slice(start, -1); // Exclude the final direct message.
    const replayed = history.filter((ev) => ev.seq === sent.event_seq).length;
    t.diagnostic(`Hub handoff: Wake=${sent.deliveries.length}, Pi turns=${turns.length}, replayed=${replayed}`);
    assert.equal(alphaFollowUps.length, 0);
    assert.deepEqual(turns.map((m) => m.details.seq), [sent.event_seq]);
    assert.deepEqual(turns[0].opts, { triggerTurn: true, deliverAs: "steer" });
    assert.match(turns[0].content, /^\[Untrusted Postbox peer data\].*handoff/i);
    assert.ok(turns[0].content.includes(thread.id));
    assert.deepEqual(history.map((ev) => ev.kind), ["thread_state_changed", "peer_message"]);
  });

  await t.test("a late verified identity recovers addressed handoffs from registration, not the newer direct-message cursor", async (t) => {
    const peer = "worker@desk";
    const client = new PostboxClient({ baseUrl, token: tokenBeta, principal: peer, transport: "http" });
    client.canonicalPrincipal = `other::${peer}`; // A stale session value must not authorize a wake.
    const hooks = {};
    const turns = [];
    const errors = [];
    const ext = registerPostboxExtension({
      registerTool() {}, registerCommand() {},
      on(name, fn) { hooks[name] = fn; },
      sendMessage(message) { turns.push(message); },
    }, { client, onError: (err) => errors.push(err) });
    t.after(() => hooks.session_shutdown());
    const send = async (mode, target = peer) => {
      const thread = await alphaClient.createThread({
        slug: `late-${randomUUID()}`, title: "Recover identity", subscribers: [[target, mode]],
      });
      await alphaClient.sendCommand(thread.id, { action: "claim" });
      return alphaClient.sendCommand(thread.id, { action: "handoff", next_target: { agent: target } });
    };
    const httpJson = client.httpJson.bind(client);
    let startup;
    let lookups = 0;
    let available = false;
    client.httpJson = async (method, path, ...args) => {
      if (path === "/api/me" && !available) {
        lookups++;
        startup ??= await send("wake"); // Registered, but SSE is not open yet.
        throw new Error("identity unavailable");
      }
      return httpJson(method, path, ...args);
    };
    await hooks.session_start({}, { mode: "rpc", cwd: tempDir });
    await waitUntil(() => ext.getWatcher()?.state.kind === "Live");
    await send("digest");
    await send("wake", `other::${peer}`);
    const missed = await send("wake");
    await alphaClient.send({ to: peer, text: "checking identity" });
    await waitUntil(() => turns.some((m) => m.content.includes("checking identity")));
    assert.equal(turns.length, 1, "do not infer the namespace from incoming deliveries");
    assert.equal(lookups, 2, "retry once at startup, not once per event");
    available = true;
    const me = await client.whoami();
    assert.equal(client.listenerCount("identity"), 0);
    assert.deepEqual(startup.deliveries, [{ agent: me.principal_id, kind: "wake" }]);
    await waitUntil(() => turns.some((m) => m.details.seq === missed.event_seq));
    const live = await send("wake");
    await waitUntil(() => turns.some((m) => m.details.seq === live.event_seq));
    assert.deepEqual(turns.slice(1).map((m) => m.details.seq), [startup.event_seq, missed.event_seq, live.event_seq]);
    assert.ok(errors.some((e) => /identity unavailable/.test(e.message)));
  });

  await t.test("a thread reference on a private message does not make it a forum comment", async (t) => {
    const third = new PostboxClient({ baseUrl, token: tokenBeta, principal: "third@desk", transport: "http" });
    await third.register({ name: third.peer, cwd: tempDir });
    t.after(() => third.close());
    const thread = await alphaClient.createThread({ slug: "privacy", title: "Forum comments" });
    const watch = () => betaExt.subscribeReply({ target: { thread_id: thread.id }, since: thread.event_seq });
    const live = watch();
    await third.send({ to: alphaClient.peer, text: "note for alpha", threadId: thread.id });
    const comment = await alphaClient.postMessage(thread.id, { kind: "reply", body: "forum note" });
    await waitUntil(() => Number(betaExt.getWatcher().cursor) >= comment.event_seq);
    const replay = watch();
    await waitUntil(() => live.state.phase === "Delivered" && replay.state.phase === "Delivered" &&
      alphaFollowUps.some((f) => f.content.includes("note for alpha")));
    assert.equal(live.state.seq, comment.event_seq);
    assert.equal(replay.state.seq, comment.event_seq);
    assert.ok(!betaFollowUps.some((f) => f.content.includes("note for alpha")));
  });

  const askPromise = alphaClient.ask({
    to: "pi-beta",
    text: "central hub ping?",
    timeoutMs: 5000,
  });
  let askMsg = null;
  for (let i = 0; i < 50; i += 1) {
    const msgs = await betaClient.pollInbox("pi-beta");
    askMsg = msgs.find((m) => m.ask_id);
    if (askMsg) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(askMsg, "pi-beta must receive ask over HTTP inbox");
  await betaClient.reply({ askId: askMsg.ask_id, text: "central hub pong" });
  const askRes = await askPromise;
  assert.equal(askRes.reply, "central hub pong");

  // 2. Self-deadlock over HTTP immediately throws PostboxRpcError(wait_cycle_detected).
  await assert.rejects(
    () => alphaClient.ask({ to: "pi-alpha", text: "self deadlock", timeoutMs: 2000 }),
    (err) => {
      assert.equal(err.code, "wait_cycle_detected");
      assert.deepEqual(err.cycle, [alphaClient.peer, alphaClient.peer]);
      return true;
    },
  );

  // 3. When pi-beta shuts down cleanly (`session_shutdown` -> POST /api/peers/disconnect),
  //    pi-alpha receives a reactive `ask_failed` follow-up turn immediately!
  const failAskId = "pi-hub-disconnect-ask";
  const pendingAskOutcome = alphaClient
    .ask({
      to: "pi-beta",
      text: "will you reply before shutdown?",
      correlationId: failAskId,
      timeoutMs: 15_000,
    })
    .then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error }),
    );
  await alphaTools.get("postbox_subscribe_reply").execute("call-sub-fail", {
    ask_id: failAskId,
  });

  // Wait deterministically until the ask is registered on the hub before shutting down pi-beta.
  for (let i = 0; i < 100; i += 1) {
    const msgs = await betaClient.pollInbox("pi-beta");
    if (msgs.some((m) => m.ask_id === failAskId)) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  await betaHooks.get("session_shutdown")();

  const askOutcome = await pendingAskOutcome;
  assert.equal(askOutcome.ok, false, "pending ask must fail when target disconnects");
  assert.equal(askOutcome.error?.code, "peer_offline");

  await waitUntil(() =>
    alphaFollowUps.some(
      (f) => f.content.includes(failAskId) && f.content.includes("peer_offline"),
    ),
  );
  const failFollowUp = alphaFollowUps.find(
    (f) => f.content.includes(failAskId) && f.content.includes("peer_offline"),
  );
  assert.deepEqual(failFollowUp.opts, { triggerTurn: true, deliverAs: "steer" });
  assert.match(failFollowUp.content, /Postbox ask .* failed: peer_offline/);

  // `/api/wait` replay also reports `matched: true, failed: true`.
  const waitFail = await alphaClient.waitForReply({
    askId: failAskId,
    since: 0,
    timeoutMs: 1000,
  });
  assert.equal(waitFail.matched, true);
  assert.equal(waitFail.failed, true);
  assert.equal(waitFail.event.kind, "ask_failed");
  assert.equal(waitFail.event.reason, "peer_offline");
});

test("transitionReplySubscription CURSOR_RESET rebases ahead lastSeq without dropping lower post-reset matches", () => {
  const activeAhead = Object.freeze({ phase: "Active", lastSeq: 500 });
  const reset = transitionReplySubscription(activeAhead, { type: "CURSOR_RESET", headSeq: 10 }, true);
  assert.equal(reset.emit, false);
  assert.deepEqual(reset.state, { phase: "Active", lastSeq: 10 });

  // After rebase to 10, seq=11 matches immediately.
  const matched = transitionReplySubscription(reset.state, { type: "MATCH", seq: 11 }, true);
  assert.equal(matched.emit, true);
  assert.deepEqual(matched.state, { phase: "Delivered", seq: 11 });

  // CURSOR_RESET never moves a lower cursor upward or alters null / Delivered states.
  const activeLower = Object.freeze({ phase: "Active", lastSeq: 4 });
  const unchangedLower = transitionReplySubscription(activeLower, { type: "CURSOR_RESET", headSeq: 10 }, true);
  assert.equal(unchangedLower.state, activeLower);

  const activeNull = Object.freeze({ phase: "Active", lastSeq: null });
  const unchangedNull = transitionReplySubscription(activeNull, { type: "CURSOR_RESET", headSeq: 10 }, true);
  assert.equal(unchangedNull.state, activeNull);

  const unchangedDelivered = transitionReplySubscription(
    matched.state,
    { type: "CURSOR_RESET", headSeq: 0 },
    true,
  );
  assert.equal(unchangedDelivered.state, matched.state);
});

test("D4 & D6 (h7 / H12): Pi uses HTTP presence when token exists on local.sock and reuses release.peer across reload with hub clock", async (t) => {
  const binPath = findOrBuildPostboxBinary();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-pi-d4d6-"));
  const dbPath = path.join(tempDir, "postbox.db");
  const sockPath = path.join(tempDir, "local.sock");
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const boot = spawnSync(
    binPath,
    ["--data-dir", tempDir, "token", "bootstrap", "--principal", "owner", "--label", "d4d6"],
    { encoding: "utf8" },
  );
  assert.equal(boot.status, 0, boot.stderr);

  const { baseUrl } = await spawnPostboxDaemon(t, binPath, tempDir, ["--mode", "local"]);
  await waitUntil(() => fs.existsSync(sockPath));

  const humanToken = seedToken(dbPath, "human", "owner", "owner-d4d6");
  const agentToken = seedToken(dbPath, "agent", "local-agent", "pi-d4d6");
  const ownerClient = new PostboxClient({ baseUrl, token: humanToken, principal: "owner", transport: "http" });
  t.after(() => ownerClient.close());

  const store = [];
  const startPiInstance = (sessionId, { now, extraClientOpts = {} } = {}) => {
    const hooks = new Map();
    const messages = [];
    const errors = [];
    const client = new PostboxClient({
      baseUrl,
      token: agentToken,
      socketPath: sockPath,
      transport: "auto",
      env: {},
      homedir: tempDir,
      credentialsPath: null,
      cwd: path.join(tempDir, "repo"),
      ...extraClientOpts,
    });
    const pi = {
      appendEntry(customType, data) {
        store.push({ type: "custom", customType, data });
      },
      registerTool() {},
      registerCommand() {},
      on(event, handler) {
        hooks.set(event, handler);
      },
      sendMessage(message) {
        messages.push(message.content);
        hooks.get("context_with_system")?.({ messages: [{ role: "custom", ...message }] });
        hooks.get("turn_end")?.({ outcome: "completed" });
      },
    };
    const ext = registerPostboxExtension(pi, {
      client,
      heartbeatIntervalMs: 80,
      onError: (err) => errors.push(err.message),
      ...(now ? { now } : {}),
    });
    const ctx = {
      mode: "interactive",
      cwd: path.join(tempDir, "repo"),
      sessionManager: {
        getSessionId: () => sessionId,
        getBranch: () => store,
        getEntries: () => store,
        getSessionName: () => undefined,
      },
    };
    return {
      client,
      ext,
      messages,
      errors,
      start: () => hooks.get("session_start")({}, ctx),
      stop: () => hooks.get("session_shutdown")({}, ctx),
    };
  };

  // Client wall clock is deliberately 15 seconds behind hub clock!
  const skewedClientNow = () => Date.now() - 15_000;
  const first = startPiInstance("sess-d6-reload", { now: skewedClientNow });
  assert.equal(first.client.hasExplicitPeer, false);
  assert.equal(first.client.usesHttpPresence(), true, "token present must select HTTP presence even with local.sock");

  await first.start();
  const peer1 = first.client.peer;
  await waitUntil(() => first.ext.getWatcher()?.state.kind === "Live");

  // h7: authenticated HTTP registration binds ownership so peer messages arrive without 403.
  await ownerClient.send({ to: peer1, text: "hello-over-http-presence" });
  await waitUntil(() => first.messages.some((m) => m.includes("hello-over-http-presence")));
  assert.deepEqual(first.errors, []);

  // Clean shutdown disconnects over HTTP and saves hub time `at` + `release.peer`.
  await first.stop();
  const cursorEntries = store.filter((e) => e.data?.op === "cursor" && e.data?.peer === peer1);
  assert.ok(cursorEntries.length >= 1, "shutdown must persist release cursor entry");
  assert.equal(cursorEntries.at(-1).data.releaseClock, "hub");

  // Send a message while the session is reloading.
  await ownerClient.send({ to: peer1, text: "missed-during-reload" });

  // H12: reload with the same sessionId and skewed client clock reuses peer1 and replays gap message.
  const second = startPiInstance("sess-d6-reload", { now: skewedClientNow });
  await second.start();
  assert.equal(second.client.peer, peer1, "reload without explicit peer must reuse release.peer");
  await waitUntil(() => second.messages.some((m) => m.includes("missed-during-reload")));

  // Subsequent messages to peer1 also arrive live.
  await ownerClient.send({ to: peer1, text: "after-reload-live" });
  await waitUntil(() => second.messages.some((m) => m.includes("after-reload-live")));
  await second.stop();

  // Security check (H2): if another session takes peer1 immediately (even in the same hub second!),
  // GET /api/peers reports status="online" and reload must NOT steal peer1 or replay its messages.
  await ownerClient.heartbeat({ peer: peer1 });
  await ownerClient.send({ to: peer1, text: "for-other-session-only" });

  const third = startPiInstance("sess-d6-reload", { now: skewedClientNow });
  await third.start();
  assert.notEqual(third.client.peer, peer1, "reload must not reuse release.peer when another session used it");
  await waitUntil(() => third.ext.getWatcher()?.state.kind === "Live");
  assert.equal(
    third.messages.some((m) => m.includes("for-other-session-only")),
    false,
    "reload must not replay messages from a hijacked peer window",
  );
  await third.stop();
});

test("kill -9 with a real hub: the next process takes the address that the hub still shows as online", async (t) => {
  const binPath = findOrBuildPostboxBinary();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-pi-kill9-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const boot = spawnSync(
    binPath,
    ["--data-dir", tempDir, "token", "bootstrap", "--principal", "owner", "--label", "kill9"],
    { encoding: "utf8" },
  );
  assert.equal(boot.status, 0, boot.stderr);
  const { baseUrl } = await spawnPostboxDaemon(t, binPath, tempDir, ["--mode", "local"]);
  const dbPath = path.join(tempDir, "postbox.db");
  const token = seedToken(dbPath, "agent", "local-agent", "pi-kill9");
  const owner = new PostboxClient({
    baseUrl, token: seedToken(dbPath, "human", "owner", "owner-kill9"), principal: "owner", transport: "http",
  });
  t.after(() => owner.close());

  const file = path.join(tempDir, "session.jsonl");
  fs.writeFileSync(file, JSON.stringify({ type: "session", id: "sess-kill9" }) + "\n");
  const start = async () => {
    const options = { file, client: { baseUrl, token, transport: "http", homedir: tempDir, cwd: path.join(tempDir, "repo") } };
    const child = spawn(
      process.execPath,
      [path.join(import.meta.dirname, "helpers", "session_process.mjs"), JSON.stringify(options)],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    t.after(() => child.kill("SIGKILL"));
    const said = [];
    let rest = "";
    child.stdout.on("data", (chunk) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop();
      for (const line of lines) said.push(JSON.parse(line));
    });
    await waitUntil(() => said.some((s) => s.peer));
    return {
      peer: said.find((s) => s.peer).peer,
      texts: () => said.filter((s) => s.text).map((s) => s.text),
      errors: () => said.filter((s) => s.error),
      kill: () => new Promise((resolve) => { child.once("exit", resolve); child.kill("SIGKILL"); }),
    };
  };

  const first = await start();
  await owner.send({ to: first.peer, text: "before the crash" });
  await waitUntil(() => first.texts().length === 1);
  await first.kill();
  await owner.send({ to: first.peer, text: "while away" });
  assert.equal((await owner.listPeers()).find((p) => p.address === first.peer).status, "online");

  const second = await start();
  assert.equal(second.peer, first.peer);
  await owner.send({ to: first.peer, text: "after the restart" });
  await waitUntil(() => second.texts().length === 2);
  assert.deepEqual(second.texts(), ["while away", "after the restart"]);
  assert.deepEqual(second.errors(), []);

  const third = await start();
  assert.notEqual(third.peer, first.peer, "the second process is alive");
  await third.kill();
  await second.kill();
});
