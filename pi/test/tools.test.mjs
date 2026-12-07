import test from "node:test";
import assert from "node:assert/strict";

import registerPostboxExtension, { deriveSessionPeerAddress } from "../src/index.mjs";
import { createPostboxTools, validateToolParams } from "../src/tools.mjs";

const EXPECTED_TOOLS = [
  "postbox_send",
  "postbox_ask",
  "postbox_reply",
  "postbox_peers",
  "postbox_post",
  "postbox_claim",
  "postbox_handoff",
  "postbox_snooze",
  "postbox_settle",
  "postbox_subscribe",
  "postbox_search",
  "postbox_ask_human",
  "postbox_subscribe_reply",
  "postbox_publish",
  "postbox_status",
  "postbox_whoami",
  "postbox_react",
  "postbox_mark_read",
];

function createStubClient() {
  const calls = [];
  return {
    calls,
    principal: "agent-test",
    async send(args) {
      calls.push(["send", args]);
      return { status: "ok", message_id: "m-1" };
    },
    async ask(args) {
      calls.push(["ask", args]);
      return { status: "ok", message_id: "a-1", reply: "yes" };
    },
    async reply(args) {
      calls.push(["reply", args]);
      return { status: "ok", message_id: args.askId };
    },
    async listPeers() {
      calls.push(["listPeers"]);
      return [{ id: "p1", name: "peer-1", machine: "local", status: "idle", cwd: "/tmp", last_seen_at: 1 }];
    },
    async createThread(args) {
      calls.push(["createThread", args]);
      return { id: "thr-1", slug: args.slug, title: args.title, record: { state: { phase: "waiting_agent" } } };
    },
    async postMessage(threadId, body) {
      calls.push(["postMessage", threadId, body]);
      return { id: "msg-1", thread_id: threadId, kind: body.kind, body: body.body };
    },
    async publishArtifact(args) {
      calls.push(["publishArtifact", args]);
      return {
        artifact: { id: "art-1", slug: args.slug ?? "report", title: args.title, kind: args.kind ?? "markdown" },
        revision: { artifact_id: "art-1", rev: 1, title: args.title },
        warnings: [],
      };
    },
    async sendCommand(threadId, cmd) {
      calls.push(["sendCommand", threadId, cmd]);
      return { next: { state: { phase: "working" } }, deliveries: [] };
    },
    async search(query, opts) {
      calls.push(["search", query, opts]);
      return [{ thread_id: "thr-1", title: "Hit", snippet: "matched" }];
    },
    async listThreads() {
      calls.push(["listThreads"]);
      return [];
    },
    async register(info) {
      calls.push(["register", info]);
      return { status: "ok" };
    },
    async healthz() {
      calls.push(["healthz"]);
      return { status: "ok", service: "postbox" };
    },
    async whoami() {
      calls.push(["whoami"]);
      return { principal_id: "agent-test", via: "agent", scope: "agent", handle: "cedar-finch" };
    },
    async toggleReaction(threadId, messageId, emoji) {
      calls.push(["toggleReaction", threadId, messageId, emoji]);
      return { added: true, emoji, counts: { [emoji]: 1 } };
    },
    async markRead(threadId, lastReadMessageId) {
      calls.push(["markRead", threadId, lastReadMessageId]);
      return { ok: true, thread_id: threadId };
    },
    createWatcher() {
      return {
        on() {},
        start() {},
        stop() {},
      };
    },
  };
}

test("extension registers all 18 tools, /inbox command, and lifecycle hooks", () => {
  const registeredTools = [];
  const registeredCommands = [];
  const hooks = [];
  const fakePi = {
    registerTool(tool) {
      registeredTools.push(tool);
    },
    registerCommand(name, spec) {
      registeredCommands.push({ name, spec });
    },
    on(event, handler) {
      hooks.push({ event, handler });
    },
  };

  registerPostboxExtension(fakePi, { client: createStubClient() });

  assert.deepEqual(
    registeredTools.map((t) => t.name),
    EXPECTED_TOOLS,
  );
  for (const tool of registeredTools) {
    assert.equal(typeof tool.description, "string");
    assert.equal(tool.parameters.type, "object");
    assert.equal(typeof tool.execute, "function");
  }
  assert.equal(registeredCommands.length, 1);
  assert.equal(registeredCommands[0].name, "inbox");
  assert.ok(hooks.some((h) => h.event === "session_start"));
  assert.ok(hooks.some((h) => h.event === "session_shutdown"));
});

test("strict input validation rejects missing fields and invalid targets cleanly", () => {
  assert.throws(() => validateToolParams("postbox_send", { to: "" }), /to/i);
  assert.throws(() => validateToolParams("postbox_send", { to: "peer-1", text: "" }), /text/i);
  assert.throws(
    () => validateToolParams("postbox_ask", { to: "peer-1", text: "hi", timeout_ms: 0 }),
    /timeout_ms/i,
  );
  assert.throws(() => validateToolParams("postbox_reply", { ask_id: "", text: "ok" }), /ask_id/i);
  assert.throws(() => validateToolParams("postbox_post", {}), /thread_id|slug/i);
  assert.throws(() => validateToolParams("postbox_claim", {}), /thread_id/i);
  assert.throws(
    () => validateToolParams("postbox_handoff", { thread_id: "t-1", next_target: "" }),
    /next_target/i,
  );
  assert.throws(
    () => validateToolParams("postbox_handoff", { thread_id: "t-1", next_target: { agent: "" } }),
    /next_target/i,
  );
  assert.throws(
    () => validateToolParams("postbox_snooze", { thread_id: "t-1", duration_seconds: -5 }),
    /duration_seconds|wake_at/i,
  );
  assert.throws(() => validateToolParams("postbox_settle", { thread_id: "" }), /thread_id/i);
  assert.throws(
    () => validateToolParams("postbox_subscribe", { thread_id: "t-1", mode: "loud" }),
    /mode/i,
  );
  assert.throws(() => validateToolParams("postbox_search", { query: "  " }), /query/i);
  assert.throws(
    () => validateToolParams("postbox_search", { query: "abc", limit: 500 }),
    /limit/i,
  );
  assert.throws(() => validateToolParams("postbox_ask_human", {}), /thread_id/i);
  assert.throws(() => validateToolParams("postbox_publish", { slug: "s", title: "t" }), /content/i);
});

test("tool execute returns structured error payload on validation failure", async () => {
  const client = createStubClient();
  const tools = new Map(createPostboxTools(client).map((t) => [t.name, t]));

  const res = await tools.get("postbox_send").execute("call-1", { to: "" });
  assert.equal(res.isError, true);
  assert.equal(res.details.code, "validation_error");
  assert.match(res.content[0].text, /validation error/i);
  assert.equal(client.calls.length, 0);
});

test("tools dispatch validated requests to PostboxClient", async () => {
  const client = createStubClient();
  const tools = new Map(createPostboxTools(client).map((t) => [t.name, t]));

  const sendRes = await tools.get("postbox_send").execute("c1", { to: "peer-1", text: "hello" });
  assert.equal(sendRes.isError, undefined);
  assert.equal(client.calls[0][0], "send");

  const handoffRes = await tools.get("postbox_handoff").execute("c2", {
    thread_id: "thr-1",
    next_target: "agent-b",
  });
  assert.equal(handoffRes.isError, undefined);
  assert.deepEqual(client.calls[1], [
    "sendCommand",
    "thr-1",
    { action: "handoff", next_target: { agent: "agent-b" } },
  ]);

  const askHumanRes = await tools.get("postbox_ask_human").execute("c3", {
    thread_id: "thr-1",
    prompt: "Approve deploy?",
  });
  assert.equal(askHumanRes.isError, undefined);
  assert.deepEqual(client.calls[2], [
    "postMessage",
    "thr-1",
    { kind: "question", body: "Approve deploy?" },
  ]);
  assert.deepEqual(client.calls[3], ["sendCommand", "thr-1", { action: "ask_human" }]);

  const pubRes = await tools.get("postbox_publish").execute("c4", {
    slug: "report-1",
    title: "Benchmark report",
    content: "# Results\nAll green.",
  });
  assert.equal(pubRes.isError, undefined);
  assert.equal(client.calls[4][0], "publishArtifact");
  assert.equal(client.calls[4][1].title, "Benchmark report");
  assert.equal(client.calls[4][1].kind, "markdown");
  assert.equal(client.calls[4][1].body, "# Results\nAll green.");
  assert.equal(client.calls[4][1].slug, "report-1");
  assert.equal(
    client.calls.slice(4).some((c) => c[0] === "postMessage"),
    false,
    "postbox_publish must route through /api/artifacts instead of raw thread messages",
  );

  // Exercise remaining tools cleanly.
  assert.equal((await tools.get("postbox_ask").execute("c5", { to: "peer-1", text: "status?" })).content[0].text, "yes");
  assert.equal((await tools.get("postbox_reply").execute("c6", { ask_id: "a-1", text: "ok" })).isError, undefined);
  assert.match((await tools.get("postbox_peers").execute("c7", {})).content[0].text, /peer-1/);
  assert.equal(
    (await tools.get("postbox_post").execute("c8", { slug: "s1", title: "T1", body: "hello", subscribers: [["agent-b", "wake"]] })).isError,
    undefined,
  );
  assert.equal((await tools.get("postbox_post").execute("c9", { thread_id: "thr-1", body: "append" })).isError, undefined);
  assert.equal((await tools.get("postbox_claim").execute("c10", { thread_id: "thr-1" })).isError, undefined);
  assert.equal((await tools.get("postbox_snooze").execute("c11", { thread_id: "thr-1", duration_seconds: 60 })).isError, undefined);
  assert.equal((await tools.get("postbox_snooze").execute("c12", { thread_id: "thr-1", wake_at: 2_000_000_000 })).isError, undefined);
  assert.equal((await tools.get("postbox_settle").execute("c13", { thread_id: "thr-1" })).isError, undefined);
  assert.equal((await tools.get("postbox_subscribe").execute("c14", { thread_id: "thr-1", mode: "digest" })).isError, undefined);
  assert.match((await tools.get("postbox_search").execute("c15", { query: "matched", limit: 5 })).content[0].text, /thr-1/);
  assert.equal((await tools.get("postbox_publish").execute("c16", { thread_id: "thr-1", content: "updated" })).isError, undefined);
});

test("extension lifecycle hooks register peer, start/stop watcher, and invoke /inbox command", async () => {
  let watcherStarted = false;
  let watcherStopped = false;
  let clientClosed = false;
  let wakeCb = null;
  const stub = createStubClient();
  stub.close = () => {
    clientClosed = true;
  };
  stub.createWatcher = () => ({
    on(ev, cb) {
      if (ev === "wake") wakeCb = cb;
    },
    start() {
      watcherStarted = true;
    },
    stop() {
      watcherStopped = true;
    },
  });

  const hooks = new Map();
  let inboxHandler = null;
  const wakes = [];
  const fakePi = {
    registerTool() {},
    registerCommand(name, spec) {
      if (name === "inbox") inboxHandler = spec.handler;
    },
    on(event, handler) {
      hooks.set(event, handler);
    },
  };

  registerPostboxExtension(fakePi, {
    client: stub,
    onWake: (ev, cur) => wakes.push({ ev, cur }),
  });

  await hooks.get("session_start")({}, { mode: "tui", cwd: "/tmp" });
  assert.equal(watcherStarted, true);
  assert.ok(stub.calls.some((c) => c[0] === "register"));
  wakeCb({ kind: "thread_updated" }, "ev-9");
  assert.equal(wakes.length, 1);

  const notices = [];
  await inboxHandler("", { ui: { notify: (msg) => notices.push(msg) } });
  assert.equal(notices.length, 1);

  hooks.get("session_shutdown")();
  assert.equal(watcherStopped, true);
  assert.equal(clientClosed, true);
});

test("postbox_publish posts to /api/artifacts over HTTP with auth and propagates 422 scanner refusals", async (t) => {
  const { default: http } = await import("node:http");
  const { PostboxClient } = await import("../src/client.mjs");

  const received = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      received.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      if (req.url === "/api/artifacts" && req.method === "POST") {
        if (String(body?.body || "").includes("REFUSE_SECRET")) {
          res.writeHead(422, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "publish refused by security scanner", code: "secret_detected" }));
          return;
        }
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            artifact: { id: "art-live-1", slug: "audit", title: body.title, kind: body.kind, thread_id: body.thread_id ?? null },
            revision: { artifact_id: "art-live-1", rev: 1, title: body.title },
            warnings: [],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const { port } = server.address();
  const client = new PostboxClient({
    baseUrl: `http://127.0.0.1:${port}`,
    token: "tok-agent-1",
    principal: "agent-1",
  });
  const tools = new Map(createPostboxTools(client).map((tool) => [tool.name, tool]));

  const ok = await tools.get("postbox_publish").execute("pub-1", {
    title: "Latency audit",
    slug: "latency-audit",
    kind: "markdown",
    body: "# Latency\n1.2ms p50.",
    thread_id: "thr-9",
    private: true,
  });
  assert.equal(ok.isError, undefined, JSON.stringify(ok));
  assert.equal(received[0].method, "POST");
  assert.equal(received[0].url, "/api/artifacts");
  assert.equal(received[0].auth, "Bearer tok-agent-1");
  assert.deepEqual(received[0].body, {
    title: "Latency audit",
    slug: "latency-audit",
    kind: "markdown",
    body: "# Latency\n1.2ms p50.",
    thread_id: "thr-9",
    private: true,
    allow_infra: false,
  });

  const refused = await tools.get("postbox_publish").execute("pub-2", {
    title: "Leaked secret",
    content: "contains REFUSE_SECRET marker",
  });
  assert.equal(refused.isError, true);
  assert.equal(refused.details.code, "http_422");
  assert.match(refused.content[0].text, /422/);
});

test("PostboxClient falls back to POSTBOX_SERVER env var when POSTBOX_URL is unset", async () => {
  const { PostboxClient } = await import("../src/client.mjs");
  const prevUrl = process.env.POSTBOX_URL;
  const prevServer = process.env.POSTBOX_SERVER;
  try {
    delete process.env.POSTBOX_URL;
    process.env.POSTBOX_SERVER = "http://127.0.0.1:9911/";
    const client = new PostboxClient();
    assert.equal(client.baseUrl, "http://127.0.0.1:9911");

    process.env.POSTBOX_URL = "http://127.0.0.1:9922/";
    const clientPreferUrl = new PostboxClient();
    assert.equal(clientPreferUrl.baseUrl, "http://127.0.0.1:9922");
  } finally {
    if (prevUrl === undefined) delete process.env.POSTBOX_URL;
    else process.env.POSTBOX_URL = prevUrl;
    if (prevServer === undefined) delete process.env.POSTBOX_SERVER;
    else process.env.POSTBOX_SERVER = prevServer;
  }
});

test("deriveSessionPeerAddress isolates concurrent panes/worktrees and forum tools dispatch cleanly", async () => {
  const peer1 = deriveSessionPeerAddress({
    env: { HERDR_PANE_ID: "w1:p1" },
    cwd: "/work/crucible-soak",
    hostname: "devbox",
    prefix: "pi",
  });
  const peer2 = deriveSessionPeerAddress({
    env: { HERDR_PANE_ID: "w1:p2" },
    cwd: "/work/crucible-phase",
    hostname: "devbox",
    prefix: "pi",
  });
  assert.notEqual(peer1, peer2);
  assert.match(peer1, /^pi-crucible-soak-w1-p1-[0-9a-f]{4}@devbox$/);
  assert.match(peer2, /^pi-crucible-phase-w1-p2-[0-9a-f]{4}@devbox$/);
  // Two processes sharing the exact same Herdr pane and cwd still derive distinct addresses.
  const peer1b = deriveSessionPeerAddress({
    env: { HERDR_PANE_ID: "w1:p1" },
    cwd: "/work/crucible-soak",
    hostname: "devbox",
    prefix: "pi",
  });
  assert.notEqual(peer1, peer1b);

  const client = createStubClient();
  const tools = new Map(createPostboxTools(client).map((t) => [t.name, t]));
  const statusRes = await tools.get("postbox_status").execute("s1", {});
  assert.equal(statusRes.isError, undefined);
  assert.equal(statusRes.details.handle, "cedar-finch");

  const whoamiRes = await tools.get("postbox_whoami").execute("w1", {});
  assert.equal(whoamiRes.isError, undefined);
  assert.equal(whoamiRes.details.handle, "cedar-finch");

  const reactRes = await tools.get("postbox_react").execute("r1", {
    thread_id: "thr-1",
    message_id: "msg-1",
    emoji: "👍",
  });
  assert.equal(reactRes.isError, undefined);

  const readRes = await tools.get("postbox_mark_read").execute("rd1", {
    thread_id: "thr-1",
    last_read_message_id: "msg-1",
  });
  assert.equal(readRes.isError, undefined);
});
