import test from "node:test";
import assert from "node:assert/strict";

import registerPostboxExtension, { PostboxWatcher } from "../src/index.mjs";
import { fakeClient, sleep, startFakeHub, startInstance, waitUntil } from "./helpers/fake_hub.mjs";

const peerMsg = (text, extra = {}) => ({ kind: "peer_message", to: "dev-2", from: "peer-x", text, ...extra });
const handoff = {
  kind: "thread_state_changed", thread_id: "task", phase: "waiting_agent", actor: "peer-x",
  deliveries: [{ agent: "dev-2", kind: "wake" }],
};

test("identity recovery continues after two failures without sending HTTP heartbeats on Unix", async (t) => {
  const hub = await startFakeHub();
  const client = fakeClient(hub, "dev-2");
  const hooks = {};
  let lookups = 0;
  let heartbeats = 0;
  client.heartbeat = async () => { heartbeats++; };
  client.whoami = async () => {
    if (++lookups <= 2) throw new Error("lookup failed");
    return { principal_id: "team::dev-2", peer: "dev-2" };
  };
  const errors = [];
  const ext = registerPostboxExtension({
    registerTool() {}, registerCommand() {}, on(name, fn) { hooks[name] = fn; },
  }, { client, heartbeatIntervalMs: 25, onError: (err) => errors.push(err.message) });
  t.after(async () => {
    await hooks.session_shutdown();
    await hub.close();
  });
  await hooks.session_start({}, { mode: "rpc" });
  await waitUntil(() => ext.getWatcher().listSubscriptions().some((s) => s.target.wake_agent === "team::dev-2"));
  assert.deepEqual(errors, ["lookup failed", "lookup failed"]);
  assert.equal(heartbeats, 0);
});

const flushWatcher = async (hub, watcher) => {
  await waitUntil(() => hub.streams.size >= 1 && watcher?.state?.kind === "Live");
  const sentinel = hub.emit({ kind: "thread_reply", thread_id: "__sentinel__", actor: "sentinel", body: "flush" });
  await waitUntil(() => Number(watcher.cursor) >= sentinel.seq);
  await new Promise((r) => setImmediate(r));
};

test("race: live events during a slow replay are not dropped and arrive in seq order", async () => {
  const hub = await startFakeHub();
  for (const t of ["m1", "m2", "m3"]) hub.emit(peerMsg(t));
  hub.waitDelayMs = 60;
  const watcher = new PostboxWatcher({ baseUrl: hub.baseUrl, selfPrincipal: "dev-2", backoff: { baseDelayMs: 10, maxDelayMs: 20 } });
  const got = [];
  watcher.on("reply", (ev) => got.push(ev.seq));
  watcher.start();
  await waitUntil(() => hub.streams.size === 1);
  watcher.subscribe({ target: { kind: "peer", peer: "dev-2" }, since: 100, once: false });
  await waitUntil(() => hub.waitCalls.length >= 1);
  hub.emit(peerMsg("live-1"));
  hub.emit(peerMsg("live-2"));
  await waitUntil(() => got.length >= 5, 3000);
  await flushWatcher(hub, watcher);
  watcher.stop();
  assert.deepEqual(got, [101, 102, 103, 104, 105]);
  await hub.close();
});

test("race property: random live/replay interleavings deliver every event once, in order", async () => {
  let rnd = 7;
  const next = () => ((rnd = (rnd * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let run = 0; run < 8; run += 1) {
    const hub = await startFakeHub();
    const backlog = 1 + Math.floor(next() * 4);
    for (let i = 0; i < backlog; i += 1) hub.emit(peerMsg("b" + i));
    hub.waitDelayMs = 5 + Math.floor(next() * 30);
    const watcher = new PostboxWatcher({ baseUrl: hub.baseUrl, selfPrincipal: "dev-2", backoff: { baseDelayMs: 10, maxDelayMs: 20 } });
    const got = [];
    watcher.on("reply", (ev) => got.push(ev.seq));
    watcher.start();
    await waitUntil(() => hub.streams.size === 1);
    watcher.subscribe({ target: { kind: "peer", peer: "dev-2" }, since: 100, once: false });
    const live = 1 + Math.floor(next() * 4);
    for (let i = 0; i < live; i += 1) {
      await sleep(Math.floor(next() * 40));
      hub.emit(peerMsg("l" + i, next() < 0.25 ? { from: "dev-2" } : {}));
    }
    const expected = hub.journal.filter((e) => e.from !== "dev-2").map((e) => e.seq);
    await waitUntil(() => got.length >= expected.length, 3000);
    await flushWatcher(hub, watcher);
    watcher.stop();
    assert.deepEqual(got, expected, "run " + run);
    await hub.close();
  }
});

test("reused peer name: a resumed session does not read messages sent while another session held its name", async () => {
  const hub = await startFakeHub();
  const store = [];
  let clock = 1_000;
  const now = () => clock * 1000;
  const a = startInstance(hub, store, { sessionId: "sess-A", now });
  await a.start("startup");
  await waitUntil(() => hub.streams.size === 1);
  hub.emit(peerMsg("for A"));
  await waitUntil(() => a.messages.length === 1);
  await a.stop("quit");
  clock = 1_100;
  // Another session registers the same derived peer name and gets a message.
  hub.peers = [{ id: "other", name: "dev-2", machine: "m", status: "online", cwd: "/work", last_seen_at: 1_090 }];
  hub.emit(peerMsg("for B, secret"));
  hub.emit(handoff);
  const a2 = startInstance(hub, store, { sessionId: "sess-A", now });
  await a2.start("resume");
  await flushWatcher(hub, a2.ext.getWatcher());
  assert.equal(a2.messages.length, 0, "must not replay the other session's message");
  hub.emit(peerMsg("for A again"));
  await waitUntil(() => a2.messages.length === 1);
  assert.match(a2.messages[0], /for A again/);
  await a2.stop();
  await hub.close();
});

test("reused peer name: replay still works when nobody else held the name", async () => {
  const hub = await startFakeHub();
  const store = [];
  let clock = 1_000;
  const now = () => clock * 1000;
  const a = startInstance(hub, store, { sessionId: "sess-A", now });
  await a.start("startup");
  await waitUntil(() => hub.streams.size === 1);
  hub.emit(peerMsg("first"));
  await waitUntil(() => a.messages.length === 1);
  await a.stop("quit");
  clock = 1_100;
  hub.peers = [{ id: "old-a", name: "dev-2", machine: "m", status: "offline", cwd: "/work", last_seen_at: 999 }];
  hub.emit(peerMsg("missed while away"));
  hub.emit(handoff);
  const a2 = startInstance(hub, store, { sessionId: "sess-A", now });
  await a2.start("resume");
  await waitUntil(() => a2.messages.length === 2);
  assert.match(a2.messages[0], /missed while away/);
  assert.match(a2.messages[1], /handoff.*task/i);
  await a2.stop();
  await hub.close();
});

test("reused peer name: fail closed when the peer list cannot be read, and never replay old names", async () => {
  const hub = await startFakeHub();
  const store = [];
  let clock = 1_000;
  const now = () => clock * 1000;
  const a = startInstance(hub, store, { sessionId: "sess-A", principal: "old-name", now });
  await a.start("startup");
  await waitUntil(() => hub.streams.size === 1);
  hub.emit({ kind: "peer_message", to: "old-name", from: "x", text: "hello old" });
  await waitUntil(() => a.messages.length === 1);
  await a.stop("quit");
  clock = 1_100;
  hub.peersError = true;
  hub.emit({ kind: "peer_message", to: "old-name", from: "x", text: "for the new owner of old-name" });
  hub.emit({ kind: "peer_message", to: "dev-2", from: "x", text: "sent while away" });
  const a2 = startInstance(hub, store, { sessionId: "sess-A", principal: "dev-2", now });
  await a2.start("resume");
  await flushWatcher(hub, a2.ext.getWatcher());
  assert.equal(a2.messages.length, 0);
  await a2.stop();
  await hub.close();
});

test("reused peer name: a new session that takes over the name gets no earlier messages", async () => {
  const hub = await startFakeHub();
  const store = [];
  const a = startInstance(hub, store, { sessionId: "sess-A" });
  await a.start("startup");
  await waitUntil(() => hub.streams.size === 1);
  hub.emit(peerMsg("old for A"));
  await waitUntil(() => a.messages.length === 1);
  await a.stop("quit");
  hub.emit(peerMsg("sent in the gap"));
  const b = startInstance(hub, store, { sessionId: "sess-B" });
  await b.start("new");
  await flushWatcher(hub, b.ext.getWatcher());
  assert.equal(b.messages.length, 0);
  await b.stop();
  await hub.close();
});

test("decidePeerReplay is fail-closed", async () => {
  const { decidePeerReplay } = await import("../src/index.mjs");
  const release = { at: 1000, peer: "dev-2" };
  assert.equal(decidePeerReplay({ release, currentPeer: "dev-2", peers: [] }), "replay");
  assert.equal(decidePeerReplay({ release, currentPeer: "dev-2", peers: [{ name: "dev-2", last_seen_at: 1001 }] }), "replay");
  assert.equal(decidePeerReplay({ release, currentPeer: "dev-2", peers: [{ name: "dev-2", last_seen_at: 1003 }] }), "deny");
  assert.equal(decidePeerReplay({ release, currentPeer: "dev-2", peers: [{ name: "dev-2@m", last_seen_at: 1_003_000 }] }), "deny");
  assert.equal(decidePeerReplay({ release, currentPeer: "dev-2", peers: [{ name: "dev-2" }] }), "deny");
  assert.equal(decidePeerReplay({ release, currentPeer: "dev-2", peers: null }), "deny");
  assert.equal(decidePeerReplay({ release: null, currentPeer: "dev-2", peers: [] }), "deny");
  assert.equal(decidePeerReplay({ release, currentPeer: "dev-3", peers: [] }), "deny");
  assert.equal(decidePeerReplay({ release, currentPeer: "dev-2", peers: [{ name: "other", last_seen_at: 9999 }] }), "replay");

  // Hub-clock releases compare hub times with zero slack and match full peer addresses.
  const hubRelease = { at: 2000, peer: "pi-proj-a1b2@host", clock: "hub" };
  assert.equal(
    decidePeerReplay({
      release: hubRelease,
      currentPeer: "pi-proj-a1b2@host",
      peers: [{ address: "pi-proj-a1b2@host", name: "pi-proj-a1b2", status: "offline", last_seen_at: 2000 }],
    }),
    "replay",
  );
  // H2: same-second active peer registration (status != "offline") must deny replay even when last_seen_at === release.at.
  for (const activeStatus of ["online", "stale", "idle"]) {
    assert.equal(
      decidePeerReplay({
        release: hubRelease,
        currentPeer: "pi-proj-a1b2@host",
        peers: [{ address: "pi-proj-a1b2@host", name: "pi-proj-a1b2", status: activeStatus, last_seen_at: 2000 }],
      }),
      "deny",
      `expected status=${activeStatus} at same second to deny replay`,
    );
  }
  assert.equal(
    decidePeerReplay({
      release: hubRelease,
      currentPeer: "pi-proj-a1b2@host",
      peers: [{ address: "pi-proj-a1b2@host", name: "pi-proj-a1b2", status: "offline", last_seen_at: 2001 }],
    }),
    "deny",
  );
  // Different machine with the same short name must not block an exact address match.
  assert.equal(
    decidePeerReplay({
      release: hubRelease,
      currentPeer: "pi-proj-a1b2@host",
      peers: [{ address: "pi-proj-a1b2@other-host", name: "pi-proj-a1b2", last_seen_at: 2500 }],
    }),
    "replay",
  );
});

test("D6: PostboxWatcher.safeCursor preserves replay lastSeq while inbox replay is not Live", async () => {
  const http = await import("node:http");
  let failReplay = true;
  const streams = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/api/events/replay") {
      if (failReplay) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "busy" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ events: [], last_seq: 10, has_more: false }));
      return;
    }
    if (url.pathname === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": hello\n\n");
      streams.add(res);
      req.on("close", () => streams.delete(res));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const watcher = new PostboxWatcher({
    baseUrl,
    selfPrincipal: "dev-2@host",
    backoff: { baseDelayMs: 25, maxDelayMs: 50 },
  });
  try {
    watcher.start();
    await waitUntil(() => streams.size === 1 && watcher.state.kind === "Live");
    const sub = watcher.subscribe({ target: { kind: "peer", peer: "dev-2@host" }, since: 10, once: false });

    // Emit live SSE frame seq=11 while replay is still failing with 503.
    for (const s of streams) {
      s.write(
        `id: 11\ndata: ${JSON.stringify({ seq: 11, kind: "peer_message", to: "dev-2@host", from: "other@host", text: "buffered" })}\n\n`,
      );
    }
    await waitUntil(() => watcher.cursor === "11");
    // Stream cursor moved to 11, but safeCursor must stay at replay lastSeq (10) while not Live!
    assert.equal(watcher.cursor, "11");
    assert.equal(watcher.safeCursor(sub.id), "10");
    assert.equal(watcher.safeCursor(), "10");

    // Once replay drains and enters Live, safeCursor matches stream cursor (11).
    failReplay = false;
    await waitUntil(() => watcher.safeCursor(sub.id) === "11");
  } finally {
    watcher.stop();
    for (const s of streams) s.destroy();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});
