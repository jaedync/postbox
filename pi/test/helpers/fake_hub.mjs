import http from "node:http";

import registerPostboxExtension, { PostboxWatcher } from "../../src/index.mjs";

/**
 * Fake Postbox hub for isolated tests: journal, /api/wait (with optional delay and the real
 * 408 cursor_reset answer when since > head), SSE with Last-Event-ID replay, and /api/peers.
 */
export async function startFakeHub() {
  const journal = [];
  const streams = new Set();
  const hub = { journal, streams, silent: false, sseConnects: [], waitDelayMs: 0, waitCalls: [], holds: new Map() };
  const matches = (q, ev) => {
    if (q.get("artifact_id")) return ev.artifact_id === q.get("artifact_id");
    if (q.get("thread_id")) return ev.thread_id === q.get("thread_id");
    if (q.get("ask_id")) return ev.ask_id === q.get("ask_id");
    if (q.get("peer")) return (ev.kind === "peer_message" && ev.to === q.get("peer")) ||
      (ev.kind === "thread_reply" && ev.via === "human" && ev.notify_peer === q.get("peer")) ||
      (ev.kind === "thread_state_changed" && q.get("replies_only") === null);
    return true;
  };
  const head = () => (journal.length ? journal[journal.length - 1].seq : 0);
  const write = (res, ev) => res.write("id: " + ev.seq + "\ndata: " + JSON.stringify(ev) + "\n\n");
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/api/wait") {
      hub.waitCalls.push(url.searchParams.toString());
      if (hub.waitDelayMs > 0) await new Promise((r) => setTimeout(r, hub.waitDelayMs));
      const since = Number(url.searchParams.get("since") ?? "-1");
      if (since > head()) {
        res.writeHead(408, { "content-type": "application/json" });
        res.end(JSON.stringify({ matched: false, timeout: true, cursor_reset: true, last_seq: head() }));
        return;
      }
      const ev = journal.find((e) => e.seq > since && matches(url.searchParams, e));
      res.writeHead(ev ? 200 : 408, { "content-type": "application/json" });
      res.end(JSON.stringify(ev ? { matched: true, event: ev } : { matched: false, timeout: true, last_seq: head() }));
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
  /** Give a name to a session. It gets no message from before that, unless it was the last one with the name. */
  hub.register = async ({ name, session: claim }) => {
    if (!claim) return {};
    const { session } = claim;
    if (hub.holds.get(name)?.session !== session) hub.holds.set(name, { session, since: head() });
    return { hold: { since: hub.holds.get(name).since, journal: "fake" } };
  };
  hub.close = () =>
    new Promise((r) => {
      for (const s of streams) s.res.destroy();
      server.closeAllConnections?.();
      server.close(r);
    });
  return hub;
}

export function fakeClient(hub, principal, watcherOpts = {}) {
  const acks = [];
  return {
    acks,
    principal,
    peer: principal,
    harness: "pi",
    canonicalPrincipal: null,
    register: async (info) => hub.register?.(info) ?? {},
    whoami: async () => ({}),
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
export function startInstance(hub, store, { principal = "dev-2", sessionId = "sess-A" } = {}) {
  const handlers = {};
  const messages = [];
  const pi = {
    registerTool() {},
    registerCommand() {},
    on(name, fn) {
      handlers[name] = fn;
    },
    sendMessage(message) {
      messages.push(message.content);
      handlers.context_with_system({ messages: [{ role: "custom", ...message }] });
      handlers.turn_end({ outcome: "completed" });
    },
    appendEntry(customType, data) {
      store.push({ type: "custom", customType, data, sessionId });
    },
  };
  const client = fakeClient(hub, principal);
  const ext = registerPostboxExtension(pi, { client, onError: () => {} });
  const ctx = {
    mode: "interactive",
    cwd: "/work",
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => store.filter((e) => e.sessionId === sessionId),
      getBranch: () => store.filter((e) => e.sessionId === sessionId),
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

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitUntil(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await sleep(10);
  }
  throw new Error("condition not met in " + ms + " ms");
}
