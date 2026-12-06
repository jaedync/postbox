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
  validateToolParams,
} from "../src/index.mjs";

function findOrBuildPostboxBinary() {
  const targetDir =
    process.env.CARGO_TARGET_DIR ||
    path.resolve(import.meta.dirname, "../../../.shared-target");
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

async function waitForDaemonReady(baseUrl, socketPath, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(socketPath)) {
      try {
        const res = await fetch(`${baseUrl}/healthz`);
        if (res.ok) return;
      } catch {
        // Retry until ready.
      }
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`postbox daemon did not become ready within ${timeoutMs} ms`);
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
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  const child = spawn(binPath, ["--data-dir", tempDir, "serve", "--local", "--addr", `127.0.0.1:${port}`], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  t.after(async () => {
    if (!child.killed) {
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

  try {
    await waitForDaemonReady(baseUrl, socketPath);
  } catch (err) {
    throw new Error(`${err.message}\nstderr: ${stderr}`);
  }

  const tokenAgent = seedToken(dbPath, "agent", "pi-worker", "worker");
  const tokenPeer = seedToken(dbPath, "agent", "peer-helper", "helper");
  const tokenHuman = seedToken(dbPath, "human", "owner", "human");

  const agentClient = new PostboxClient({ socketPath, baseUrl, token: tokenAgent, principal: "pi-worker" });
  const peerClient = new PostboxClient({ socketPath, baseUrl, token: tokenPeer, principal: "peer-helper" });
  const humanClient = new PostboxClient({ socketPath, baseUrl, token: tokenHuman, principal: "owner" });

  // Register Pi extension with a spy sendUserMessage(summary, opts).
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
    sendUserMessage(content, opts) {
      followUps.push({ content, opts });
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
  assert.deepEqual(formFollowUp.opts, { deliverAs: "followUp" });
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
  assert.deepEqual(askFollowUp.opts, { deliverAs: "followUp" });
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

  await humanClient.postMessage(thr2.id, { kind: "reply", body: "yes merge it" });
  await waitUntil(() => followUps.some((f) => f.content.includes("yes merge it")));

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
});
