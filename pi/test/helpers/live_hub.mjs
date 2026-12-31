// A real hub on a loopback port with an empty database, and Pi sessions on it through the real extension.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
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
  const world = {
    dir, baseUrl,
    owner: connect("human", "owner"),
    restart: async () => { await stop(); await start(); },

    /** An agent that is no Pi session: a script, or another harness. */
    async peer(address, label, principal = address.replace("@", "-at-")) {
      const [name, machine] = address.split("@");
      const client = connect("agent", principal, address);
      await client.register({ name, machine, cwd: "/work", ...(label ? { displayName: label } : {}) });
      return Object.assign(client, { inbox: async () => (await client.pollInbox(address)).map(({ text }) => text) });
    },

    /** The way of one window to the hub, which can break. */
    async wire() {
      const sockets = new Set();
      const server = net.createServer((near) => {
        const far = net.connect(port, "127.0.0.1");
        for (const [socket, other] of [[near, far], [far, near]]) {
          sockets.add(socket);
          socket.on("error", () => other.destroy()).on("close", () => { sockets.delete(socket); other.destroy(); }).pipe(other);
        }
      }).listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port: way } = server.address();
      const cut = () => { server.close(); for (const socket of sockets) socket.destroy(); };
      t.after(cut);
      return { url: `http://127.0.0.1:${way}`, cut, mend: () => once(server.listen(way, "127.0.0.1"), "listening") };
    },

    /**
     * A proxy before the hub. `fault(method, path)` chooses what a request gets: nothing for the answer of the hub, a
     * status in place of it, `{ late: status }` when the hub does the work before that, or "lost" when no answer arrives.
     * `drop()` ends the connections that are open.
     */
    async proxy() {
      const way = { fault: () => null };
      const server = http.createServer((req, res) => {
        const fault = way.fault(req.method, req.url);
        if (typeof fault === "number") return void req.resume().on("end", () => res.writeHead(fault).end());
        const up = http.request({ host: "127.0.0.1", port, method: req.method, path: req.url, headers: req.headers }, (answer) => {
          if (fault) {
            if (fault.late) res.writeHead(fault.late).end();
            else res.destroy();
            return void answer.destroy();
          }
          res.writeHead(answer.statusCode, answer.headers);
          res.flushHeaders();
          answer.on("error", () => res.destroy()).on("close", () => res.end()).pipe(res);
        });
        up.on("error", () => res.destroy());
        res.on("close", () => up.destroy());
        req.pipe(up);
      }).listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => { server.close(); server.closeAllConnections(); });
      return Object.assign(way, { url: `http://127.0.0.1:${server.address().port}`, drop: () => server.closeAllConnections() });
    },

    /** A window of the session in `file`. The hub gives it an address. */
    window: (file, options = {}) => world.session(null, { principal: "team", file, ...options }),

    /**
     * A Pi session. `got` are the messages that reached its agent, `call` is a tool call of its agent. A `deaf` one saves
     * what comes, but its agent does not get it.
     */
    async session(address, { mode = "tui", entries = [], foreign = [], principal = address.replace("@", "-at-"), file = null, peer = undefined, url = baseUrl, deaf = false, wait = true, refuse = () => false } = {}) {
      const client = file ? new PostboxClient({ baseUrl: url, token: token("agent", principal), transport: "http", homedir: dir, cwd: dir, env: {}, credentialsPath: null, ...(peer && { peer }) })
        : connect("agent", principal, address);
      if (file) {
        clients.push(client);
        entries = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
      }
      let beating = null;
      client.heartbeatPeer = (body) => (beating = client.heartbeat(body).finally(() => { beating = null; }));
      const tools = new Map(foreign.map((name) => [name, { name }])); // Tools of other extensions.
      const hooks = new Map();
      const got = [];
      const errors = [];
      let isRefused = refuse;
      const pi = {
        registerTool: (tool) => { if (!tools.has(tool.name)) tools.set(tool.name, tool); },
        getAllTools: () => [...tools.values()].map(({ name }) => ({ name })),
        registerCommand() {},
        on: (event, hook) => hooks.set(event, [...(hooks.get(event) ?? []), hook]),
        appendEntry(customType, data) {
          if (isRefused(data)) throw new Error("the disk is full");
          const entry = { type: "custom", customType, data, id: randomUUID() };
          entries.push(entry);
          if (file) fs.appendFileSync(file, JSON.stringify(entry) + "\n");
        },
        sendMessage(message, { triggerTurn } = {}) {
          if (deaf) throw new Error("the agent is busy");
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
      const extension = registerPostboxExtension(pi, { client, onError: (err) => errors.push(err.message), window: randomUUID(), heartbeatIntervalMs: 500, readTabLabel: async () => null });
      const ctx = { mode, cwd: dir, isIdle: () => true, sessionManager: { getSessionId: () => address ?? "session", getEntries: () => entries, getBranch: () => entries, ...(file && { getSessionFile: () => file }) } };
      await fire("session_start", { reason: "startup" });
      await fire("before_agent_start", {});
      if (mode === "tui" && wait) await until("the session listens", () => extension.getWatcher()?.state.kind === "Live");
      const call = async (name, params) => {
        const result = await tools.get(name).execute("call", params, undefined, undefined, { cwd: dir });
        return { error: result.isError === true, text: result.content[0].text, details: result.details };
      };
      let live = true;
      const session = {
        client, tools, call, entries, errors,
        /** From now on, the agent of a `deaf` session gets what comes. */
        wake: () => { deaf = false; },
        /** The session file takes no record for which `refuse` is true. */
        refuseRecords: (next) => { isRefused = next; },
        watches: () => (extension.getWatcher()?.listSubscriptions() ?? []).filter(({ target }) => target.kind !== "peer").map(({ target }) => target),
        subscribeReply: extension.subscribeReply,
        listens: () => extension.getWatcher()?.state.kind === "Live",
        message: (to, text = "Hello.") => call("message", { to, text }),
        texts: () => got.map(({ content }) => content),
        /** The process is gone, and the hub does not know it yet. */
        crash() {
          client.heartbeatPeer = async () => {};
          client.register = async () => { throw new Error("the process is gone"); };
          // A heartbeat on its way must not come after the end of the stream. It can fail.
          const end = () => extension.getWatcher()?.stop();
          if (beating) beating.then(end, end);
          else end();
        },
        async stop() {
          if (live) await fire("session_shutdown", {});
          live = false;
        },
      };
      sessions.push(session);
      return session;
    },
  };
  return world;
}
