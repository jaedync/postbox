// Diagnostic probe, not a regression test that requires the findings to persist.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { checkHealthz, ensurePostboxConnection } from "../../plugins/antigravity/mcp/daemon.mjs";
import { identity, init, observe } from "./observe.mjs";

const { createMcpRequestHandler } = await observe();
const guard = setTimeout(() => { throw new Error("live probe stalled"); }, 15_000);

async function probe(run) {
  const root = mkdtempSync(join(tmpdir(), "mcp-live-"));
  const hub = createServer();
  try {
    hub.listen(0, "127.0.0.1");
    await once(hub, "listening");
    const localAddr = "127.0.0.1:" + hub.address().port;
    const binPath = join(root, "fixture");
    // The executable records a serve request in the daemon log and exits.
    const tmpPath = binPath + ".tmp";
    writeFileSync(tmpPath, '#!/bin/sh\nprintf "%s %s\\n" "$3" "$4"\n', { mode: 0o700, flag: "wx" });
    renameSync(tmpPath, binPath);
    await run(hub, { ...identity, localAddr, dataDir: root, homedir: root, binPath,
      token: crypto.randomUUID(), startTimeoutMs: 250 });
  } finally {
    hub.closeAllConnections();
    if (hub.listening) await new Promise(resolve => hub.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
}

// server.mjs:1994-2005,2084-2109,2366-2390. Hold the real local resolver.
async function lateResolution(hub, options) {
  const handle = createMcpRequestHandler(options);
  const health = once(hub, "request");
  await handle(init);
  const [req, res] = await health;
  assert.equal(req.url, "/healthz");
  const { inflightConn } = handle.inspect();
  await handle.shutdown();
  const before = Boolean(handle.inspect().session.conn);
  res.end("{}");
  await inflightConn.promise;
  await turn();
  const { session, lastConn } = handle.inspect();
  assert.deepEqual([before, !!session.conn, !!lastConn, session.registration.phase], [false, false, false, "Closed"]);
  console.log("F1", { before, after: Boolean(session.conn), saved: Boolean(lastConn),
    phase: session.registration.phase, task: Boolean(session.registerTask) });
}

// server.mjs:2090-2106 and daemon.mjs:1529-1604. Stop between two real probes.
async function stopAfterPreflight(hub, options, reset) {
  const paths = [];
  const rejected = Promise.withResolvers();
  let health = 0;
  hub.on("request", (req, res) => {
    paths.push(req.url);
    if (reset === "initialize" && req.url === "/api/peers/register") {
      // The shortest TLC schedule retries a 401 through initialize instead
      // of a timer. Wait for the actual owner to finish before that input.
      rejected.resolve(handle.inspect().session.registerTask.promise);
      res.statusCode = 401;
    } else if (req.url === "/api/peers/" + reset) return req.socket.destroy();
    if (req.url === "/healthz" && ++health === 2) {
      res.setHeader("Connection", "close");
      hub.close();
    }
    res.end("{}");
  });
  let calls = 0;
  const done = Promise.withResolvers();
  const handle = createMcpRequestHandler({ ...options, heartbeatIntervalMs: 20, reconnectBaseMs: 10,
    ensureConnection(policy) {
      const connection = ensurePostboxConnection({ ...options, ...policy });
      if (++calls === 2) connection.then(done.resolve, done.resolve);
      return connection;
    },
  });
  await handle(init);
  if (reset === "initialize") {
    await rejected.promise;
    assert.equal(handle.getSession().registration, "Failed");
    await handle({ ...init, id: 2 });
  }
  await done.promise;
  await turn();
  const outcome = handle.getSession().registration;
  await handle.shutdown();
  let command;
  try { command = readFileSync(join(options.dataDir, "postbox.log"), "utf8").trim(); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  assert.equal(command, undefined);
  assert.equal(outcome, "Backoff");
  console.log("F2", { reset, paths, calls, command, toolCalls: 0, outcome });
}

try {
  await probe(lateResolution);
  for (const reset of ["initialize", "register", "heartbeat"]) {
    await probe((hub, options) => stopAfterPreflight(hub, options, reset));
  }
  await probe(async (hub, { localAddr }) => {
    const request = once(hub, "request");
    const pending = checkHealthz("http://" + localAddr, 100);
    const [req] = await request;
    assert.equal(req.url, "/healthz");
    assert.deepEqual(await pending, { ok: false, status: 0, body: null });
    console.log("Native HTTP timeout: ok");
  });
} finally { clearTimeout(guard); }
