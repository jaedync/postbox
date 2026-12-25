import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import test from "node:test";
import zlib from "node:zlib";

import registerPostboxExtension from "../src/index.mjs";
import { PostboxClient } from "../src/client.mjs";
import { fakeClient, waitUntil } from "./helpers/fake_hub.mjs";

test("PostboxClient sends Accept-Encoding: gzip and decodes gzipped JSON on httpJson, waitForReply, and fetchHeadSeq", async (t) => {
  const seenAcceptEncoding = [];
  const bigThreads = Array.from({ length: 150 }, (_, i) => ({
    id: `thr-${String(i).padStart(4, "0")}`,
    title: `Thread ${i}: review deployment notes and verification metrics`,
    phase: "Working",
    updated_at: 1700000000 + i,
  }));
  const rawPayload = Buffer.from(JSON.stringify(bigThreads), "utf8");
  const gzPayload = zlib.gzipSync(rawPayload);
  assert.ok(gzPayload.length * 10 < rawPayload.length, "fixture should compress >10x");

  const server = http.createServer((req, res) => {
    seenAcceptEncoding.push({ url: req.url, ae: req.headers["accept-encoding"] ?? null });
    if (req.url === "/api/threads") {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
      res.end(gzPayload);
      return;
    }
    if (req.url === "/api/plain") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/api/corrupt-gzip") {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
      res.end(Buffer.from("not-valid-gzip-bytes"));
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
    if (req.url?.startsWith("/api/wait?") && req.url.includes("since=9007199254740991")) {
      const body = zlib.gzipSync(Buffer.from(JSON.stringify({ cursor_reset: true, last_seq: 42 })));
      res.writeHead(408, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
      res.end(body);
      return;
    }
    if (req.url?.startsWith("/api/wait?")) {
      const body = zlib.gzipSync(Buffer.from(JSON.stringify({ matched: true, event: { seq: 7, kind: "thread_reply" } })));
      res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const client = new PostboxClient({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    token: "pbx_test_gzip",
    socketPath: "/nonexistent",
  });

  const threads = await client.httpJson("GET", "/api/threads");
  assert.equal(threads.length, 150);
  assert.equal(threads[0].id, "thr-0000");

  const plain = await client.httpJson("GET", "/api/plain");
  assert.deepEqual(plain, { ok: true });

  await assert.rejects(() => client.httpJson("GET", "/api/corrupt-gzip"));

  // H2 regression: empty bodies with Content-Encoding: gzip must return null cleanly without Z_BUF_ERROR.
  assert.equal(await client.httpJson("GET", "/api/empty204"), null);
  assert.equal(await client.httpJson("GET", "/api/empty200"), null);
  assert.equal(await client.httpJson("HEAD", "/api/head"), null);

  const waited = await client.waitForReply({ threadId: "thr-0000", timeoutMs: 1000 });
  assert.equal(waited.matched, true);
  assert.equal(waited.event.seq, 7);

  const head = await client.createWatcher().fetchHeadSeq();
  assert.equal(head, 42);

  assert.ok(seenAcceptEncoding.length >= 5);
  for (const entry of seenAcceptEncoding) {
    assert.match(String(entry.ae), /\bgzip\b/i, `missing Accept-Encoding: gzip on ${entry.url}`);
  }
});

test("POSTBOX_NAME skips rex tab-label subprocess calls on session_start and periodic heartbeats", async (t) => {
  const prevPostboxName = process.env.POSTBOX_NAME;
  process.env.POSTBOX_NAME = "pinned-worker";
  t.after(() => {
    if (prevPostboxName === undefined) delete process.env.POSTBOX_NAME;
    else process.env.POSTBOX_NAME = prevPostboxName;
  });

  let readCalls = 0;
  const hooks = {};
  const registers = [];
  const heartbeats = [];
  const client = fakeClient({}, "pi-dev-aaaa@host");
  client.displayName = null;
  client.usesHttpTransport = () => true;
  client.register = async (body) => {
    registers.push(body);
    return { event_seq: 0 };
  };
  client.heartbeatPeer = async (body) => {
    heartbeats.push(body);
  };
  client.disconnect = async () => {};
  const watcher = new EventEmitter();
  watcher.start = watcher.stop = () => {};
  watcher.subscribe = () => ({ id: "watch", unsubscribe() {} });
  client.createWatcher = () => watcher;

  registerPostboxExtension(
    { registerTool() {}, registerCommand() {}, sendMessage() {}, on(name, hook) { hooks[name] = hook; } },
    {
      client,
      onError: assert.fail,
      heartbeatIntervalMs: 15,
      readTabLabel: () => {
        readCalls += 1;
        return new Promise(() => {});
      },
    },
  );
  const ctx = { mode: "interactive", cwd: "/work/postbox", sessionManager: { getSessionName: () => undefined } };
  try {
    await hooks.session_start({}, ctx);
    assert.equal(registers[0]?.displayName, "pinned-worker");
    await waitUntil(() => heartbeats.length >= 3, 2000);
    assert.equal(readCalls, 0, "readTabLabel must never run when POSTBOX_NAME is explicitly set");
  } finally {
    await hooks.session_shutdown({}, ctx);
  }
});

test("Pi sessionName also skips rex tab-label reads, while invalid POSTBOX_NAME still falls back to rex", async (t) => {
  const prevPostboxName = process.env.POSTBOX_NAME;
  process.env.POSTBOX_NAME = "   .   ";
  t.after(() => {
    if (prevPostboxName === undefined) delete process.env.POSTBOX_NAME;
    else process.env.POSTBOX_NAME = prevPostboxName;
  });

  const makeHarness = (sessionName, readTabLabel) => {
    const hooks = {};
    const registers = [];
    const heartbeats = [];
    const client = fakeClient({}, "pi-dev-bbbb@host");
    client.displayName = null;
    client.usesHttpTransport = () => true;
    client.register = async (body) => {
      registers.push(body);
      return { event_seq: 0 };
    };
    client.heartbeatPeer = async (body) => {
      heartbeats.push(body);
    };
    client.disconnect = async () => {};
    const watcher = new EventEmitter();
    watcher.start = watcher.stop = () => {};
    watcher.subscribe = () => ({ id: "watch", unsubscribe() {} });
    client.createWatcher = () => watcher;
    registerPostboxExtension(
      { registerTool() {}, registerCommand() {}, sendMessage() {}, on(name, hook) { hooks[name] = hook; } },
      { client, onError: assert.fail, heartbeatIntervalMs: 15, readTabLabel },
    );
    const ctx = { mode: "interactive", cwd: "/work/postbox", sessionManager: { getSessionName: () => sessionName } };
    return { hooks, ctx, registers, heartbeats };
  };

  let namedCalls = 0;
  const named = makeHarness("Explicit Session", async () => {
    namedCalls += 1;
    return "ignored-tab";
  });
  let fallbackCalls = 0;
  const fallback = makeHarness(undefined, async () => {
    fallbackCalls += 1;
    return "rex-fallback";
  });

  try {
    await named.hooks.session_start({}, named.ctx);
    await waitUntil(() => named.heartbeats.length >= 2, 2000);
    assert.equal(named.registers[0]?.displayName, "explicit-session");
    assert.equal(namedCalls, 0, "valid sessionName must skip readTabLabel");

    await fallback.hooks.session_start({}, fallback.ctx);
    assert.equal(fallback.registers[0]?.displayName, "rex-fallback");
    assert.ok(fallbackCalls >= 1, "invalid POSTBOX_NAME without sessionName must still query readTabLabel");
  } finally {
    await named.hooks.session_shutdown({}, named.ctx);
    await fallback.hooks.session_shutdown({}, fallback.ctx);
  }
});
