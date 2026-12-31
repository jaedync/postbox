// A real hub on a loopback port with an empty database, and Pi sessions on it through the real extension.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import registerPostboxExtension, { PostboxClient } from "../../src/index.mjs";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const BIN = process.env.POSTBOX_BIN ?? path.join(process.env.CARGO_TARGET_DIR ?? path.join(ROOT, "target"), "debug/postbox");

export async function until(what, check, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const value = await check();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 15));
  }
  throw new Error(`not within ${ms} ms: ${what}`);
}

async function freePort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  return port;
}

export async function startHub(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-live-"));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let child = null;
  const start = async () => {
    child = spawn(BIN, ["--data-dir", dir, "serve", "--mode", "hub", "--addr", `127.0.0.1:${port}`], { stdio: "ignore" });
    await until("the hub is ready", async () => {
      if (child.exitCode !== null) throw new Error(`the hub ended with code ${child.exitCode}`);
      try {
        return (await fetch(`${baseUrl}/healthz`)).ok;
      } catch (err) {
        if (err.cause?.code !== "ECONNREFUSED") throw err;
        return false; // It does not listen yet.
      }
    }, 30_000);
  };
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGKILL");
    await once(child, "exit");
  };
  const clients = [];
  const sessions = [];
  t.after(async () => {
    for (const session of sessions) await session.stop();
    for (const client of clients) client.close();
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await start();

  const token = (via, principal) => {
    const raw = `pbx_${randomUUID().replaceAll("-", "")}`;
    const db = new DatabaseSync(path.join(dir, "postbox.db"));
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("INSERT INTO tokens(id, hash, via, scope, principal_id, label, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), createHash("sha256").update(raw).digest("hex"), via, via, principal, principal, Math.floor(Date.now() / 1000));
    db.close();
    return raw;
  };
  const connect = (via, principal, peer) => {
    const client = new PostboxClient({ socketPath: path.join(dir, "none.sock"), baseUrl, token: token(via, principal), principal, transport: "http", ...(peer ? { peer } : {}) });
    clients.push(client);
    return client;
  };
  return {
    baseUrl,
    owner: connect("human", "owner"),
    restart: async () => { await stop(); await start(); },

    /** An agent that is no Pi session: a script, or another harness. */
    async peer(address, label) {
      const [name, machine] = address.split("@");
      const client = connect("agent", address.replace("@", "-at-"), address);
      await client.register({ name, machine, cwd: "/work", ...(label ? { displayName: label } : {}) });
      return Object.assign(client, { inbox: async () => (await client.pollInbox(address)).map(({ text }) => text) });
    },

    /** A Pi session. `got` are the messages that reached its agent, `call` is a tool call of its agent. */
    async session(address, { mode = "tui", entries = [], foreign = [], principal = address.replace("@", "-at-") } = {}) {
      const client = connect("agent", principal, address);
      const tools = new Map(foreign.map((name) => [name, { name }])); // Tools of other extensions.
      const hooks = new Map();
      const got = [];
      const pi = {
        registerTool: (tool) => { if (!tools.has(tool.name)) tools.set(tool.name, tool); },
        getAllTools: () => [...tools.values()].map(({ name }) => ({ name })),
        registerCommand() {},
        on: (event, hook) => hooks.set(event, [...(hooks.get(event) ?? []), hook]),
        appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
        sendMessage(message, { triggerTurn } = {}) {
          got.push({ role: "custom", ...message });
          if (triggerTurn) setImmediate(run);
        },
      };
      const fire = async (event, data) => {
        let result;
        for (const hook of hooks.get(event) ?? []) result = (await hook(data, ctx)) ?? result;
        return result;
      };
      // Pi's run for a message: the agent reads it and ends its turn, until no message is left.
      const run = async () => {
        await fire("before_agent_start", {});
        await fire("agent_start", {});
        do await fire("context_with_system", { messages: got });
        while ((await fire("turn_end", { outcome: "completed" }))?.continue);
        await fire("agent_before_settle", { outcome: "completed" });
        await fire("agent_settled", {});
      };
      const extension = registerPostboxExtension(pi, { client, onError: () => {} });
      const ctx = { mode, cwd: dir, isIdle: () => true, sessionManager: { getSessionId: () => address, getEntries: () => entries, getBranch: () => entries } };
      await fire("session_start", { reason: "startup" });
      await fire("before_agent_start", {});
      if (mode === "tui") await until("the session listens", () => extension.getWatcher()?.state.kind === "Live");
      const call = async (name, params) => {
        const result = await tools.get(name).execute("call", params, undefined, undefined, { cwd: dir });
        return { error: result.isError === true, text: result.content[0].text, details: result.details };
      };
      let live = true;
      const session = {
        client, tools, call, entries,
        watches: () => extension.getWatcher().listSubscriptions().filter(({ target }) => target.kind !== "peer").map(({ target }) => target),
        subscribeReply: extension.subscribeReply,
        message: (to, text = "Hello.") => call("message", { to, text }),
        texts: () => got.map(({ content }) => content),
        /** The process is gone, and the hub does not know it yet. */
        crash() { extension.getWatcher().stop(); },
        async stop() {
          if (live) await fire("session_shutdown", {});
          live = false;
        },
      };
      sessions.push(session);
      return session;
    },
  };
}
