// A real hub and windows of Pi sessions in real processes, for the tests of session addresses.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

import { PostboxClient } from "../../src/index.mjs";

const HELPERS = import.meta.dirname;
const BIN = process.env.POSTBOX_BIN ??
  path.join(process.env.CARGO_TARGET_DIR ?? path.join(HELPERS, "../../../target"), "debug", "postbox");
/** The real Pi program, when this machine has it. */
export const PI = process.env.PATH.split(":").map((dir) => path.join(dir, "pi")).find((file) => fs.existsSync(file));

export async function until(check, what, limit = 60_000) {
  const end = Date.now() + limit;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Not in ${limit} ms: ${typeof what === "function" ? what() : what}`);
    await delay(20);
  }
}

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const exited = (child) => child.exitCode !== null || child.signalCode !== null;
const end = (child, signal) => new Promise((resolve) => {
  if (exited(child)) return resolve();
  child.once("exit", resolve);
  child.kill(signal);
});

/** A model that always says "ok", so that the real Pi can finish the turn of a message. */
async function startModel(t) {
  const server = http.createServer((req, res) => {
    req.resume().on("end", () => {
      const chunk = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
        id: "x", object: "chat.completion.chunk", created: 1, model: "stub", choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      chunk({ role: "assistant", content: "ok" });
      chunk({}, "stop");
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/v1`;
}

export async function startWorld(t, { realPi = false, bin = BIN } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-addr-"));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const children = new Set();
  t.after(async () => {
    await Promise.all(world.windows.map((window) => window.kill()));
    await Promise.all([...children].map((child) => end(child, "SIGKILL")));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const secrets = { owner: `pbx_${randomBytes(16).toString("hex")}`, agent: `pbx_${randomBytes(16).toString("hex")}`, other: `pbx_${randomBytes(16).toString("hex")}` };
  let hub = null;
  let base = 0;

  const world = {
    dir, baseUrl, secrets, sent: [], windows: [],
    async startHub(program = bin) {
      const data = path.join(dir, `data${base}`);
      if (!fs.existsSync(data)) {
        const boot = spawnSync(bin, ["--data-dir", data, "token", "bootstrap", "--principal", "boot"], { encoding: "utf8" });
        assert.equal(boot.status, 0, boot.stderr);
        const db = new DatabaseSync(path.join(data, "postbox.db"));
        const add = db.prepare("INSERT INTO tokens(id, hash, via, scope, principal_id, label, created_at) VALUES(?, ?, ?, ?, ?, ?, 1)");
        for (const [name, secret] of Object.entries(secrets)) {
          const via = name === "owner" ? "human" : "agent";
          add.run(randomUUID(), createHash("sha256").update(secret).digest("hex"), via, via, name, name);
        }
        db.close();
      }
      hub = spawn(program, ["--data-dir", data, "serve", "--mode", "hub", "--addr", `127.0.0.1:${port}`], { stdio: "ignore" });
      children.add(hub);
      await until(async () => {
        assert.ok(!exited(hub), "the hub stopped at its start");
        try {
          return (await fetch(`${baseUrl}/healthz`)).ok;
        } catch (err) {
          if (err instanceof TypeError) return false; // It does not listen yet.
          throw err;
        }
      }, "hub start");
    },
    stopHub: (signal = "SIGKILL") => end(hub, signal),
    newDatabase() { base += 1; },
    /** A session file as Pi writes it, after one prompt. */
    session(name = randomUUID()) {
      const file = path.join(dir, `${name}.jsonl`);
      const at = new Date().toISOString();
      const say = (role, extra) => ({ role, content: [{ type: "text", text: "hello" }], timestamp: 1, ...extra });
      const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      fs.writeFileSync(file, [
        { type: "session", version: 3, id: randomUUID(), timestamp: at, cwd: repo },
        { type: "message", id: "aaaaaaa1", parentId: null, timestamp: at, message: say("user") },
        { type: "message", id: "aaaaaaa2", parentId: "aaaaaaa1", timestamp: at, message: say("assistant", { api: "openai-completions", provider: "stub", model: "stub", usage, stopReason: "stop" }) },
      ].map((line) => JSON.stringify(line) + "\n").join(""));
      return file;
    },
    copy(file) {
      const copy = path.join(dir, `${randomUUID()}.jsonl`);
      fs.copyFileSync(file, copy);
      return copy;
    },
    /** Another session ID with the same entries, as /fork makes it. */
    fork(file) {
      const copy = world.copy(file);
      const [head, ...rest] = fs.readFileSync(copy, "utf8").split("\n");
      fs.writeFileSync(copy, [JSON.stringify({ ...JSON.parse(head), id: randomUUID(), parentSession: file }), ...rest].join("\n"));
      return copy;
    },
    /** Start a window. It has its address when the promise resolves, or with `wait: false` later. */
    async open(file, { token = secrets.agent, wait = true, source = HELPERS, name } = {}) {
      const log = path.join(dir, `${randomUUID()}.log`);
      fs.writeFileSync(log, "");
      const child = realPi
        ? spawn(PI, [
          "--mode", "rpc", "--session", file, "--provider", "stub", "--model", "stub", "--offline", "-ne", "-ns", "-np", "-nc", "-nbt",
          "--no-mcp", "--no-themes", "-e", path.join(source, "pi_probe.mjs"),
        ], {
          cwd: repo, stdio: ["pipe", "ignore", "ignore"],
          env: {
            PATH: process.env.PATH, HOME: dir, TMPDIR: dir, PI_CODING_AGENT_DIR: path.join(dir, "agent"),
            POSTBOX_URL: baseUrl, POSTBOX_TOKEN: token, POSTBOX_TRANSPORT: "http", POSTBOX_TEST_LOG: log,
            ...(name && { POSTBOX_PEER: name }),
          },
        })
        : spawn(process.execPath, [
          path.join(source, "session_process.mjs"),
          JSON.stringify({ file, log, client: { baseUrl, token, transport: "http", homedir: dir, cwd: repo, ...(name && { peer: name }) } }),
        ], { cwd: repo, stdio: ["ignore", "ignore", "inherit"] });
      children.add(child);
      const said = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const stop = async (signal) => {
        const pid = said().find((s) => s.pid)?.pid;
        if (pid && !exited(child)) process.kill(pid, signal);
        else child.kill(signal);
        if (!exited(child)) await once(child, "exit");
      };
      const window = {
        file, child,
        get peer() { return said().findLast((s) => s.peer)?.peer; },
        get peers() { return said().filter((s) => s.peer).map((s) => s.peer); },
        get texts() { return said().filter((s) => s.text).map((s) => s.text); },
        get errors() { return said().filter((s) => s.error).map((s) => s.error); },
        get live() { return !exited(child); },
        kill: () => stop("SIGKILL"),
        quit: () => stop("SIGTERM"),
      };
      world.windows.push(window);
      if (wait) await until(async () => window.peer && await world.online(window.peer), () => `address: ${JSON.stringify(said())}`);
      return window;
    },
    async online(address) {
      const peers = await world.owner.listPeers();
      return peers.some((p) => p.address === address && p.status === "online");
    },
    /** Send a message with a text that is in no other message. */
    async send(to, text = `m${world.sent.length}`) {
      await world.owner.send({ to, text });
      world.sent.push({ to, text });
      return text;
    },
    got: (window, ...texts) => until(() => texts.every((text) => window.texts.includes(text)),
      () => `${texts} in ${JSON.stringify(window.texts)} ${JSON.stringify(window.errors)}`),
    /** Each message went once to one window, and that window had the address. */
    check() {
      for (const { to, text } of world.sent) {
        const windows = world.windows.filter((w) => w.texts.includes(text));
        assert.equal(windows.length, 1, `${text} to ${to} arrived in ${windows.length} windows`);
        assert.equal(windows[0].texts.filter((other) => other === text).length, 1, `${text} arrived twice`);
        assert.ok(windows[0].peers.includes(to), `${text} to ${to} arrived at ${windows[0].peers}`);
      }
      const live = world.windows.filter((w) => w.live).map((w) => w.peer);
      assert.equal(new Set(live).size, live.length, `one owner for each address: ${live}`);
    },
  };
  world.owner = new PostboxClient({ baseUrl, token: secrets.owner, principal: "owner", transport: "http", env: {}, credentialsPath: null });
  t.after(() => world.owner.close());
  if (realPi) {
    fs.mkdirSync(path.join(dir, "agent"));
    fs.writeFileSync(path.join(dir, "agent", "models.json"), JSON.stringify({
      providers: { stub: { baseUrl: await startModel(t), api: "openai-completions", apiKey: "stub", models: [{ id: "stub" }] } },
    }));
  }
  await world.startHub();
  return world;
}
