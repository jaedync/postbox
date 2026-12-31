import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import registerPostboxExtension, { PostboxWatcher } from "../src/index.mjs";

const ENTRY_TYPE = "postbox-subscription";

/** Minimal fake Postbox hub: journal, /api/wait replay, and SSE with Last-Event-ID replay. */
async function startFakeHub() {
  const journal = [];
  const streams = new Set();
  const hub = { journal, streams, silent: false, sseConnects: [], replayed: new Set(), inFlightWaits: 0 };
  const matches = (q, ev) => {
    if (q.get("artifact_id")) return ev.artifact_id === q.get("artifact_id");
    if (q.get("thread_id")) return ev.thread_id === q.get("thread_id");
    if (q.get("ask_id")) return ev.ask_id === q.get("ask_id");
    if (q.get("peer")) return ev.kind === "peer_message" && ev.to === q.get("peer");
    return true;
  };
  const write = (res, ev) => res.write("id: " + ev.seq + "\ndata: " + JSON.stringify(ev) + "\n\n");
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/api/wait") {
      hub.inFlightWaits += 1;
      let done = false;
      const finishWait = () => {
        if (!done) {
          done = true;
          hub.inFlightWaits -= 1;
        }
      };
      res.once("finish", finishWait);
      res.once("close", finishWait);
      const since = Number(url.searchParams.get("since") ?? "-1");
      const head = journal.length ? journal[journal.length - 1].seq : 0;
      if (since > head) {
        // Same answer as the real server for a cursor past the journal head.
        res.writeHead(408, { "content-type": "application/json" });
        res.end(JSON.stringify({ matched: false, timeout: true, cursor_reset: true, last_seq: head }));
        return;
      }
      const ev = journal.find((e) => e.seq > since && matches(url.searchParams, e));
      res.writeHead(ev ? 200 : 408, { "content-type": "application/json" });
      res.end(JSON.stringify(ev ? { matched: true, event: ev } : { matched: false, timeout: true, last_seq: head }));
      hub.replayed.add(url.searchParams.get("artifact_id"));
      return;
    }
    if (url.pathname === "/api/events") {
      const last = req.headers["last-event-id"];
      hub.sseConnects.push(last ?? null);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": hello\n\n");
      if (last) for (const ev of journal) if (ev.seq > Number(last)) write(res, ev);
      const entry = { res };
      streams.add(entry);
      req.on("close", () => streams.delete(entry));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  hub.baseUrl = "http://127.0.0.1:" + server.address().port;
  hub.emit = (ev) => {
    const full = { seq: journal.length + 100 + 1, ...ev };
    journal.push(full);
    if (!hub.silent) for (const s of streams) write(s.res, full);
    return full;
  };
  hub.close = () =>
    new Promise((r) => {
      for (const s of streams) s.res.destroy();
      server.closeAllConnections?.();
      server.close(r);
    });
  hub.flushWatcher = async (watcher) => {
    await waitUntil(() => hub.streams.size >= 1 && watcher?.state?.kind === "Live" && hub.inFlightWaits === 0);
    const sentinel = hub.emit({ kind: "thread_reply", thread_id: "__sentinel__", actor: "sentinel", body: "flush" });
    await waitUntil(() => Number(watcher.cursor) >= sentinel.seq && hub.inFlightWaits === 0);
    await new Promise((r) => setImmediate(r));
  };
  return hub;
}

function fakeClient(hub, principal, watcherOpts = {}) {
  const acks = [];
  return {
    acks,
    principal,
    peer: principal,
    harness: "pi",
    canonicalPrincipal: null,
    register: async () => ({}),
    whoami: async () => ({}),
    // Nobody else holds the peer name in these tests (see wake_race.test.mjs for reuse).
    listPeers: async () => [],
    usesHttpTransport: () => false,
    close() {},
    // No form: these watches have no revision (see page_watch.test.mjs).
    getArtifact: async (id) => ({ artifact: { id, kind: "html", current_rev: 1 } }),
    listThreadArtifacts: async () => [],
    ackDelivery: async (threadId, stage, artifactId) => {
      acks.push({ threadId, stage, artifactId });
    },
    createWatcher: (opts) =>
      new PostboxWatcher({
        baseUrl: hub.baseUrl,
        selfPrincipal: opts.selfPrincipal,
        initialCursor: opts.initialCursor ?? null,
        backoff: { baseDelayMs: 10, maxDelayMs: 20 },
        ...watcherOpts,
      }),
  };
}

/** One Pi runtime instance bound to a durable session store (the session file). */
function startInstance(hub, store, { principal = "dev-2", sessionId = "sess-A", watcherOpts, sendMessage } = {}) {
  const handlers = {};
  const messages = [];
  const pi = {
    registerTool() {},
    registerCommand() {},
    on(name, fn) {
      handlers[name] = fn;
    },
    sendMessage: sendMessage ?? ((message) => {
      messages.push(message.content);
      handlers.context_with_system({ messages: [{ role: "custom", ...message }] });
      handlers.turn_end({ outcome: "completed" });
    }),
    appendEntry(customType, data) {
      store.push({ type: "custom", customType, data, sessionId });
    },
  };
  const client = fakeClient(hub, principal, watcherOpts);
  const ext = registerPostboxExtension(pi, { client, onError: () => {} });
  const ctx = {
    mode: "interactive",
    cwd: "/work",
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => store.filter((e) => e.sessionId === sessionId || e.copiedTo === sessionId),
      getBranch: () => store.filter((e) => e.sessionId === sessionId || e.copiedTo === sessionId),
      getSessionName: () => undefined,
    },
  };
  return {
    ext,
    client,
    messages,
    start: (reason = "startup") => handlers.session_start({ type: "session_start", reason }, ctx),
    stop: (reason = "quit") => handlers.session_shutdown({ type: "session_shutdown", reason }, ctx),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await sleep(10);
  }
  throw new Error("condition not met in " + ms + " ms");
}

const answer = (extra = {}) => ({
  kind: "form_answered",
  artifact_id: "art-1",
  thread_id: "thr-1",
  via: "human",
  actor: "owner",
  answers: { ok: "yes" },
  ...extra,
});

test("reload: a human answer that lands while the runtime reloads wakes the new runtime", async () => {
  const hub = await startFakeHub();
  const store = [];
  const a = startInstance(hub, store);
  await a.start("startup");
  a.ext.subscribeReply({ target: { kind: "artifact", artifact_id: "art-1" }, since: 100, once: true });
  await a.stop("reload");
  const ev = hub.emit(answer());
  const b = startInstance(hub, store);
  await b.start("reload");
  await waitUntil(() => b.messages.length === 1);
  assert.match(b.messages[0], /form answered/);
  assert.match(b.messages[0], new RegExp("#" + ev.seq));
  await waitUntil(() => b.client.acks.length === 1);
  assert.deepEqual(b.client.acks[0], { threadId: "thr-1", stage: "picked_up", artifactId: "art-1" });
  await b.stop();
  await hub.close();
});

test("resume after restart with a new principal (dev-2 -> dev-11) still delivers the subscribed answer", async () => {
  const hub = await startFakeHub();
  const store = [];
  const a = startInstance(hub, store, { principal: "dev-2" });
  await a.start("startup");
  a.ext.subscribeReply({ target: { kind: "artifact", artifact_id: "art-1" }, since: 100, once: true });
  await a.stop("quit");
  hub.emit(answer());
  const b = startInstance(hub, store, { principal: "dev-11" });
  await b.start("resume");
  await waitUntil(() => b.messages.length === 1);
  await b.stop();
  await hub.close();
});

test("no duplicate: SSE plus replay plus a second restart deliver the answer exactly once", async () => {
  const hub = await startFakeHub();
  const store = [];
  const a = startInstance(hub, store);
  await a.start("startup");
  a.ext.subscribeReply({ target: { kind: "artifact", artifact_id: "art-1" }, since: 100, once: true });
  a.ext.subscribeReply({ target: { kind: "thread", thread_id: "thr-1" }, since: 100, once: true });
  await waitUntil(() => hub.streams.size === 1);
  hub.emit(answer());
  await waitUntil(() => a.messages.length >= 1);
  await hub.flushWatcher(a.ext.getWatcher());
  assert.equal(a.messages.length, 1, "overlapping subscriptions must not wake twice for one event");
  await a.stop("reload");
  const b = startInstance(hub, store);
  await b.start("reload");
  await hub.flushWatcher(b.ext.getWatcher());
  assert.equal(b.messages.length, 0, "a delivered answer must not wake again after restart");
  await b.stop();
  await hub.close();
});

test("isolation: a forked or new session does not inherit or steal the subscription", async () => {
  const hub = await startFakeHub();
  const store = [];
  const a = startInstance(hub, store, { sessionId: "sess-A" });
  await a.start("startup");
  a.ext.subscribeReply({ target: { kind: "artifact", artifact_id: "art-1" }, since: 100, once: true });
  await a.stop("fork");
  for (const e of store) e.copiedTo = "sess-F";
  hub.emit(answer());
  const f = startInstance(hub, store, { sessionId: "sess-F" });
  await f.start("fork");
  const n = startInstance(hub, store, { sessionId: "sess-N" });
  await n.start("new");
  await hub.flushWatcher(f.ext.getWatcher());
  await hub.flushWatcher(n.ext.getWatcher());
  assert.equal(f.messages.length, 0);
  assert.equal(n.messages.length, 0);
  assert.equal(f.client.acks.length + n.client.acks.length, 0, "no false pickup");
  await f.stop();
  await n.stop();
  const back = startInstance(hub, store, { sessionId: "sess-A" });
  await back.start("resume");
  await waitUntil(() => back.messages.length === 1);
  await back.stop();
  await hub.close();
});

test("self-authored events never wake, even on replay", async () => {
  const hub = await startFakeHub();
  const store = [];
  hub.emit(answer({ actor: "dev-2", via: "agent" }));
  const a = startInstance(hub, store, { principal: "dev-2" });
  await a.start("startup");
  a.ext.subscribeReply({ target: { kind: "artifact", artifact_id: "art-1" }, since: 100, once: true });
  await waitUntil(() => hub.replayed.has("art-1"));
  await hub.flushWatcher(a.ext.getWatcher());
  assert.equal(a.messages.length, 0);
  const ev = hub.emit(answer());
  await waitUntil(() => a.messages.length === 1);
  assert.match(a.messages[0], new RegExp("#" + ev.seq));
  await a.stop();
  await hub.close();
});

test("direct peer messages sent while the session was away wake it by default, in order, once", async () => {
  const hub = await startFakeHub();
  const store = [];
  const a = startInstance(hub, store, { principal: "dev-2" });
  await a.start("startup");
  await waitUntil(() => hub.streams.size === 1);
  hub.emit({ kind: "peer_message", to: "dev-2", from: "peer-x", text: "first" });
  await waitUntil(() => a.messages.length === 1);
  await a.stop("quit");
  hub.emit({ kind: "peer_message", to: "dev-2", from: "peer-x", text: "second" });
  hub.emit({ kind: "peer_message", to: "dev-2", from: "dev-2", text: "self loop" });
  hub.emit({ kind: "peer_message", to: "dev-2", from: "peer-y", text: "third" });
  const b = startInstance(hub, store, { principal: "dev-2" });
  await b.start("resume");
  await waitUntil(() => b.messages.length === 2);
  await hub.flushWatcher(b.ext.getWatcher());
  assert.equal(b.messages.length, 2);
  assert.match(b.messages[0], /second/);
  assert.match(b.messages[1], /third/);
  await b.stop();
  await hub.close();
});

test("restart replays a subscription without since from the saved cursor, and starts the stream at the head", async () => {
  const hub = await startFakeHub();
  const store = [];
  const a = startInstance(hub, store);
  await a.start("startup");
  a.ext.subscribeReply({ target: { kind: "thread", thread_id: "thr-9" }, once: true });
  await waitUntil(() => hub.streams.size === 1);
  hub.emit({ kind: "thread_reply", thread_id: "other", actor: "someone", body: "x" });
  // The stop saves the position that each watch reached, so every replay must be done.
  await waitUntil(() => a.ext.getWatcher()?.safeCursor() === "101");
  await a.stop("reload");
  assert.ok(store.some((e) => e.data?.op === "cursor"), "shutdown must persist the stream cursor");
  store.find((e) => e.data?.target?.thread_id === "thr-9").data.since = null; // The hub was down then.
  hub.emit({ kind: "thread_reply", thread_id: "thr-9", actor: "owner", via: "human", body: "done" });
  const b = startInstance(hub, store);
  await b.start("reload");
  await waitUntil(() => b.messages.length === 1);
  assert.match(b.messages[0], /done/);
  assert.equal(hub.sseConnects.at(-1), "102");
  await b.stop();
  await hub.close();
});

test("idle: a silent half-open SSE stream is detected and the missed answer is replayed", async () => {
  const hub = await startFakeHub();
  const store = [];
  const a = startInstance(hub, store, { watcherOpts: { idleTimeoutMs: 150 } });
  await a.start("startup");
  a.ext.subscribeReply({ target: { kind: "artifact", artifact_id: "art-1" } });
  await waitUntil(() => hub.streams.size === 1);
  // A real hub stream carries other traffic, so the watcher holds a cursor.
  hub.emit({ kind: "thread_reply", thread_id: "other", actor: "someone", body: "x" });
  // The initial wait must finish before the outage, or it can recover the answer without SSE.
  await waitUntil(() => a.ext.getWatcher()?.cursor === "101" && hub.replayed.has("art-1"));
  hub.silent = true;
  hub.emit(answer());
  await waitUntil(() => hub.sseConnects.length >= 2, 3000);
  hub.silent = false;
  await waitUntil(() => a.messages.length === 1, 3000);
  assert.ok(hub.sseConnects.length >= 2, "watcher must reconnect after idle timeout");
  await a.stop();
  await hub.close();
});

test("idle without a stream cursor: reconnect re-runs the since-bound replay", async () => {
  const hub = await startFakeHub();
  const store = [];
  const a = startInstance(hub, store, { watcherOpts: { idleTimeoutMs: 150 } });
  await a.start("startup");
  a.ext.subscribeReply({ target: { kind: "artifact", artifact_id: "art-1" }, since: 100, once: true });
  await waitUntil(() => hub.streams.size === 1);
  hub.silent = true;
  hub.emit(answer());
  await waitUntil(() => hub.sseConnects.length >= 2, 3000);
  hub.silent = false;
  await waitUntil(() => a.messages.length === 1, 3000);
  await hub.flushWatcher(a.ext.getWatcher());
  assert.equal(a.messages.length, 1);
  await a.stop();
  await hub.close();
});

test("no false pickup: no ack when the follow-up could not be delivered", async () => {
  const hub = await startFakeHub();
  const store = [];
  let deliveryAttempts = 0;
  const a = startInstance(hub, store, {
    sendMessage: () => {
      deliveryAttempts += 1;
      throw new Error("session busy");
    },
  });
  await a.start("startup");
  a.ext.subscribeReply({ target: { kind: "artifact", artifact_id: "art-1" }, since: 100, once: true });
  hub.emit(answer());
  await waitUntil(() => deliveryAttempts >= 1);
  await hub.flushWatcher(a.ext.getWatcher());
  assert.equal(a.client.acks.length, 0);
  await a.stop("reload");
  const b = startInstance(hub, store);
  await b.start("reload");
  await waitUntil(() => b.messages.length === 1);
  await b.stop();
  await hub.close();
});

test("property: ledger fold ignores other sessions and honors add/delivered/cancel in any order", async () => {
  const { restoreSubscriptionLedger } = await import("../src/index.mjs");
  let rnd = 12345;
  const next = () => ((rnd = (rnd * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let run = 0; run < 300; run += 1) {
    const mine = [];
    const all = [];
    const model = new Map();
    const keys = ["k1", "k2", "k3"];
    for (let i = 0; i < 20; i += 1) {
      const sid = next() < 0.3 ? "other" : "me";
      const key = keys[Math.floor(next() * keys.length)];
      const r = next();
      const op = r < 0.4 ? "add" : r < 0.75 ? "delivered" : "cancel";
      const once = next() < 0.5;
      const data = { op, sessionId: sid, key, target: { kind: "artifact", artifact_id: "a-" + key }, since: 5, once, seq: 10 + i };
      const entry = { type: "custom", customType: "postbox-subscription", data };
      all.push(entry);
      if (sid !== "me") continue;
      mine.push(entry);
      if (op === "add") model.set(key, { once, lastSeq: 5 });
      else if (op === "delivered" && model.has(key)) {
        const m = model.get(key);
        if (m.once) model.delete(key);
        else m.lastSeq = Math.max(m.lastSeq, 10 + i);
      } else if (op === "cancel") model.delete(key);
    }
    const got = restoreSubscriptionLedger(all, "me");
    const onlyMine = restoreSubscriptionLedger(mine, "me");
    assert.deepEqual([...got.active.keys()].sort(), [...onlyMine.active.keys()].sort());
    assert.deepEqual([...got.active.keys()].sort(), [...model.keys()].sort());
    for (const [k, m] of model) assert.equal(got.active.get(k).lastSeq, m.lastSeq);
    assert.equal(restoreSubscriptionLedger(all, "nobody").active.size, 0);
  }
});
