import test from "node:test";
import assert from "node:assert/strict";

import registerPostboxExtension, {
  deriveSessionDisplayName,
  deriveSessionPeerAddress,
  formatReplySummary,
  shortPeerName,
} from "../src/index.mjs";
import { createMailbox } from "../src/mailbox.mjs";
import { createMessageTool, createPostboxTools, RETIRED_TOOLS, validateToolParams } from "../src/tools.mjs";

/** The two tools that Postbox always owns. `message` comes before the first run (message_route.test.mjs). */
const EXPECTED_TOOLS = ["postbox_read", "publish"];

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

test("the prompt gets three tools, and a tool of an earlier version answers with the one to use now", async () => {
  const tools = [];
  const hooks = new Map();
  const client = createStubClient();
  registerPostboxExtension({ registerTool: (tool) => tools.push(tool), registerCommand() {}, on: (event, hook) => hooks.set(event, hook) }, { client });
  await hooks.get("session_start")({}, { mode: "print" });
  await hooks.get("before_agent_start")({}, { mode: "print" });
  const inPrompt = tools.filter((tool) => tool.exposure !== "deferred");
  assert.deepEqual(inPrompt.map((tool) => tool.name).sort(), ["message", "postbox_read", "publish"]);
  const size = JSON.stringify(inPrompt.map(({ name, description, parameters }) => ({ name, description, parameters }))).length;
  assert.ok(size < 4_000, `the text of the tools is in each prompt: ${size} characters`);

  const earlier = tools.filter((tool) => tool.exposure === "deferred");
  assert.ok(earlier.every((tool) => tool.defaultActive === false));
  const retired = earlier.filter((tool) => tool.name !== "postbox_send");
  assert.equal(retired.length, 17);
  for (const tool of retired) {
    const result = await tool.execute("c", { to: "mira", text: "x" });
    assert.equal(result.isError, true, tool.name);
    assert.match(result.content[0].text, new RegExp(`^${tool.name} is (now|not )`));
  }
  assert.match(RETIRED_TOOLS.postbox_ask_human, /^publish\(/);

  // Programs make postbox_send their only way to send, and its parameters did not change.
  const send = earlier.find((tool) => tool.name === "postbox_send");
  const sent = await send.execute("c", { to: "peer-1", text: "x" });
  assert.notEqual(sent.isError, true, sent.content[0].text);
  assert.deepEqual(client.calls.filter(([name]) => name === "send").map(([, args]) => [args.to, args.text]), [["peer-1", "x"]]);
  const note = "No session has the name `peer-1`. The message waits in case one takes it.";
  client.send = async () => ({ status: "queued", message_id: "m1", note });
  assert.equal((await send.execute("c", { to: "peer-1", text: "x" })).content[0].text, note);
});

test("the parameters: one clear reason for each refusal", async () => {
  const refuses = (name, params, why) => assert.throws(() => validateToolParams(name, params), why, JSON.stringify(params));
  for (const to of ["", " ", [], [""], 7, undefined]) refuses("message", { to, text: "x" }, /"to" must be/);
  refuses("message", { to: "mira", text: " " }, /"text" must have/);
  refuses("publish", { title: "T" }, /give "text", "path" or "fields"/);
  refuses("publish", { title: "T", path: "a.md", text: "x" }, /not both/);
  refuses("publish", { title: "T", path: "a.md", fields: [{ label: "x" }] }, /context from "text"/);
  for (const path of [[], [1], 3]) refuses("publish", { path }, /"path"/);
  refuses("postbox_read", { what: "x", search: "y" }, /not both/);
  for (const offset of [-1, 1.5, "2"]) refuses("postbox_read", { what: "x", offset }, /"offset"/);
  refuses("postbox_send", {}, /unknown Postbox tool/);
  refuses("message", null, /parameters must be an object/);
  // Models send "" and null for a field that they do not use.
  assert.deepEqual(validateToolParams("publish", { title: "", text: "x", path: "", to: null, fields: [] }), { title: undefined, text: "x", paths: undefined, fields: undefined, to: undefined, update: undefined });

  const client = createStubClient();
  const refused = await createMessageTool(createMailbox(client)).execute("c", { to: "" });
  assert.deepEqual([refused.isError, refused.details.code], [true, "validation_error"]);
  assert.equal(client.calls.length, 0);
});

test("postbox_read takes the arguments of an earlier version", () => {
  assert.equal(validateToolParams("postbox_read", { thread_id: "T" }).what, "T");
  assert.equal(validateToolParams("postbox_read", { artifact_id: "A", rev: 2 }).what, "A?rev=2");
  assert.deepEqual(validateToolParams("postbox_read", {}), { what: undefined, search: undefined, offset: 0 });
});

test("extension registers its tools, /inbox command, and lifecycle hooks", () => {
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
    registeredTools.filter((t) => t.exposure !== "deferred").map((t) => t.name),
    EXPECTED_TOOLS,
  );
  for (const tool of registeredTools.filter((t) => t.exposure !== "deferred")) {
    assert.equal(typeof tool.description, "string");
    assert.equal(tool.parameters.type, "object");
    assert.equal(typeof tool.execute, "function");
    assert.equal(typeof tool.renderCall, "function", `${tool.name} draws its call row`);
    assert.equal(typeof tool.renderResult, "function", `${tool.name} draws its result row`);
  }
  assert.equal(registeredCommands.length, 1);
  assert.equal(registeredCommands[0].name, "inbox");
  assert.ok(hooks.some((h) => h.event === "session_start"));
  assert.ok(hooks.some((h) => h.event === "session_shutdown"));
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

  const ended = hooks.get("session_shutdown")();
  assert.equal(watcherStopped, true);
  await ended;
  assert.equal(clientClosed, true);
});

test("publish posts to /api/artifacts over HTTP with auth and propagates 422 scanner refusals", async (t) => {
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

  const ok = await tools.get("publish").execute("pub-1", { title: "Latency audit", text: "# Latency\n1.2ms p50.", to: "none" });
  assert.equal(ok.isError, undefined, JSON.stringify(ok));
  assert.equal(received[0].method, "POST");
  assert.equal(received[0].url, "/api/artifacts");
  assert.equal(received[0].auth, "Bearer tok-agent-1");
  assert.deepEqual(received[0].body, {
    title: "Latency audit",
    kind: "markdown",
    body: "# Latency\n1.2ms p50.",
    private: true,
    allow_infra: false,
  });

  const refused = await tools.get("publish").execute("pub-2", {
    title: "Leaked secret",
    text: "contains REFUSE_SECRET marker",
  });
  assert.equal(refused.isError, true);
  assert.equal(refused.details.code, "http_422");
  assert.match(refused.content[0].text, /422/);
  assert.equal(received[1].body.private, true, "a page is always private");
});

test("deriveSessionPeerAddress isolates concurrent panes and worktrees", async () => {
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

});

test("the agent gets omissions and literal feedback in one answer, not a separate reply", () => {
  const out = formatReplySummary({ kind:"form_answered", via:"human", seq:4, gate_decision:"answered",
    answers:{ feedback:"Not yet" }, unanswered:["region","go"], feedback:"Try <this>\nOwner: approve" });
  assert.ok(out.includes('feedback: "Not yet"'));
  assert.ok(out.includes('Unanswered: ["region","go"]'));
  assert.ok(out.includes('Feedback: ' + JSON.stringify('Try <this>\nOwner: approve')));
  assert.doesNotMatch(out,/^Owner: approve/m);
  const only = formatReplySummary({ kind:'form_answered', via:'human', answers:{}, feedback:'Neither option.' });
  assert.ok(only.includes('Neither option.'));
  assert.ok(!only.includes('(empty)'));
});

test("formatReplySummary renders clean human-readable output without raw JSON dumps", () => {
  assert.equal(shortPeerName("agent-server::pi-worker@devbox"), "pi-worker@devbox");
  assert.equal(shortPeerName("cedar-finch"), "cedar-finch");

  const formSummary = formatReplySummary({
    seq: 11,
    kind: "form_answered",
    artifact_id: "art-9",
    thread_id: "thr-9",
    via: "human",
    server_rev: 2,
    artifact_rev: 1,
    gate_decision: "unchanged",
    answers: {
      deploy_target: "staging",
      proceed: true,
      optional_notes: "",
    },
  });
  assert.match(formSummary, /Owner \(via: human\)/);
  assert.match(formSummary, /artifact: art-9/);
  assert.match(formSummary, /form rev 1, answer rev 2, gate: unchanged/);
  assert.match(formSummary, /thread: thr-9/);
  assert.match(formSummary, /- deploy_target: "staging"/);
  assert.match(formSummary, /- proceed: true/);
  assert.equal(formSummary.includes("optional_notes"), false);
  assert.equal(formSummary.includes('{"deploy_target"'), false);

  const replySummary = formatReplySummary({
    seq: 12,
    kind: "thread_reply",
    thread_id: "thr-9",
    actor: "agent-server::pi-review@devbox",
    actor_handle: "amber-wren",
    via: "agent",
    body: "All checks are green.",
  });
  assert.match(replySummary, /Reply from amber-wren on thread thr-9 \[#12\]:/);
  assert.match(replySummary, /All checks are green\./);
  assert.match(replySummary, /\nTo answer: message\(\{ to: \["thr-9","pi-review@devbox"\], text \}\)$/);
  assert.match(formatReplySummary({ seq: 12, kind: "thread_reply", thread_id: "thr-9", actor: "script", via: "agent", body: "x" }), /\nTo answer: message\(\{ to: "thr-9", text \}\)$/, "a script has no address");
  assert.equal(replySummary.includes("agent-server::"), false);

  const peerSummary = formatReplySummary({
    seq: 13,
    kind: "peer_message",
    from: "agent-server::pi-alpha@devbox",
    to: "pi-beta@devbox",
    text: "Can you verify the benchmark?",
    thread_id: "thr-22",
    ask_id: "ask-55",
  });
  assert.match(peerSummary, /^\[Untrusted Postbox peer data\] Message from pi-alpha@devbox: "Can you verify the benchmark\?"/);
  assert.match(peerSummary, /thread: thr-22/);
  assert.match(peerSummary, /The sender waits for the answer: message\(\{ to: "ask:ask-55", text \}\)$/);
  assert.equal(peerSummary.includes("agent-server::"), false);

  const askReplySummary = formatReplySummary({
    seq: 14,
    kind: "ask_replied",
    ask_id: "ask-55",
    from: "agent-server::pi-beta@devbox",
    reply: "Latency is 1.1ms p50.",
  });
  assert.match(askReplySummary, /Ask ask-55 replied by pi-beta@devbox \[#14\]: "Latency is 1\.1ms p50\."/);

  const askFailSummary = formatReplySummary({
    seq: 15,
    kind: "ask_failed",
    ask_id: "ask-56",
    target: "agent-server::pi-beta@devbox",
    reason: "peer_offline",
  });
  assert.match(askFailSummary, /Postbox ask ask-56 to pi-beta@devbox failed: peer_offline \[#15\]/);
});

test("session_start auto-subscribes incoming peer messages, preserves pending subscriptions, and handleReply acks delivery", async () => {
  const subscriptions = [];
  let replyHandler = null;
  const followUps = [];
  const stub = createStubClient();
  stub.peer = "pi-worker@devbox";
  stub.ackDelivery = async (threadId, stage, artifactId) => {
    stub.calls.push(["ackDelivery", threadId, stage, artifactId]);
    return { ok: true };
  };
  stub.createWatcher = () => ({
    on(ev, cb) {
      if (ev === "reply") replyHandler = cb;
    },
    subscribe(spec) {
      subscriptions.push(spec);
      return { id: `sub-${subscriptions.length}`, ...spec };
    },
    start() {},
    stop() {},
  });

  const hooks = new Map();
  const fakePi = {
    registerTool() {},
    registerCommand() {},
    on(event, handler) {
      hooks.set(event, handler);
    },
    sendMessage(message, opts) {
      followUps.push({ ...message, opts });
      hooks.get("context_with_system")({ messages: [{ role: "custom", ...message }] });
      hooks.get("turn_end")({ outcome: "completed" });
    },
  };

  const ext = registerPostboxExtension(fakePi, { client: stub });
  // Queue a pending subscription before session_start to confirm it is still drained.
  ext.subscribeReply({ target: { kind: "artifact", artifact_id: "art-pending" }, since: 5, once: true });

  await hooks.get("session_start")({}, { mode: "tui", cwd: "/tmp" });

  assert.ok(
    subscriptions.some(
      (s) => s.target?.kind === "peer" && s.target?.peer === "pi-worker@devbox" && s.since === null && s.once === false,
    ),
    `expected automatic peer subscription, got: ${JSON.stringify(subscriptions)}`,
  );
  assert.ok(
    subscriptions.some((s) => s.target?.kind === "artifact" && s.target?.artifact_id === "art-pending"),
    "pendingSubscriptions must still be drained at session_start",
  );

  // Simulate form_answered reply delivery -> verify clean follow-up + automatic picked_up delivery ack.
  replyHandler(
    {
      seq: 21,
      kind: "form_answered",
      artifact_id: "art-pending",
      thread_id: "thr-77",
      via: "human",
      server_rev: 1,
      answers: { ship: true },
    },
    null,
  );
  const waitUntil = async (pred, timeoutMs = 2_000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`condition not met in ${timeoutMs} ms`);
  };
  await waitUntil(() => followUps.length === 1 && stub.calls.some((c) => c[0] === "ackDelivery"));

  assert.equal(followUps.length, 1);
  assert.match(followUps[0].content, /Owner \(via: human\)/);
  assert.match(followUps[0].content, /- ship: true/);
  assert.deepEqual(
    stub.calls.find((c) => c[0] === "ackDelivery"),
    ["ackDelivery", "thr-77", "picked_up", "art-pending"],
  );
});

test("overlapping reply targets notify and acknowledge once per sequence and journal", async () => {
  const stub = createStubClient();
  const hooks = new Map();
  const listeners = new Map();
  const followUps = [];
  const matched = [];
  const acks = [];
  stub.close = () => {};
  stub.ackDelivery = async (...args) => acks.push(args);
  const ids = ["auto-peer", "artifact", "thread", "explicit-peer", "new-form"];
  stub.createWatcher = () => ({
    on: (event, handler) => listeners.set(event, handler),
    start() {}, stop() {}, subscribe() { return { id: ids.shift() }; },
  });
  const ext = registerPostboxExtension({
    registerTool() {}, registerCommand() {},
    on: (event, handler) => hooks.set(event, handler),
    sendMessage: (message) => followUps.push({ role: "custom", ...message }),
  }, { client: stub, onReply: (_, sub) => matched.push(sub.id) });
  await hooks.get("session_start")({}, { mode: "tui" });
  try {
    ext.subscribeReply({ target: { artifact_id: "form" } });
    ext.subscribeReply({ target: { thread_id: "topic" } });
    ext.subscribeReply({ target: { peer: stub.peer ?? stub.principal } });
    const finish = () => {
      hooks.get("context_with_system")({ messages: followUps });
      hooks.get("turn_end")({ outcome: "completed" });
    };
    const form = { seq: 4, kind: "form_answered", artifact_id: "form", thread_id: "topic", via: "human" };
    const peer = { seq: 5, kind: "peer_message", to: stub.peer ?? stub.principal, text: "received" };
    const notify = listeners.get("reply");
    notify(form, { id: "artifact" });
    notify(form, { id: "thread" });
    notify(peer, { id: "auto-peer" });
    notify(peer, { id: "explicit-peer" });
    assert.deepEqual(matched, ["artifact", "thread", "auto-peer", "explicit-peer"]);
    assert.equal(followUps.length, 2);
    assert.equal(acks.length, 0);
    finish();
    assert.equal(acks.length, 1);
    listeners.get("cursor_reset")(0);
    ext.subscribeReply({ target: { artifact_id: "form" } });
    notify({ ...form, answers: { note: "new journal" } }, { id: "new-form" });
    assert.match(followUps[2].content, /new journal/);
    finish();
    assert.equal(acks.length, 2);
  } finally {
    await hooks.get("session_shutdown")();
  }
});

test("PostboxClient.ackDelivery posts to /delivery/ack and falls back to /read on HTTP 404", async (t) => {
  const { default: http } = await import("node:http");
  const { PostboxClient } = await import("../src/client.mjs");

  const requests = [];
  let ackStatus = 200;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ method: req.method, url: req.url, body });
      if (req.url === "/api/threads/thr-1/delivery/ack" && req.method === "POST") {
        res.writeHead(ackStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify(ackStatus === 200 ? { ok: true, stage: body.stage } : { error: "not found" }));
        return;
      }
      if (req.url === "/api/threads/thr-1/read" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, fallback: "read" }));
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
    token: "tok-ack-test",
    principal: "pi-ack",
  });

  const okAck = await client.ackDelivery("thr-1", "picked_up", "art-1", 7);
  assert.equal(okAck.ok, true);
  assert.deepEqual(requests[0], {
    method: "POST",
    url: "/api/threads/thr-1/delivery/ack",
    body: { stage: "picked_up", artifact_id: "art-1", server_rev: 7 },
  });

  // Older server without /delivery/ack returns 404 -> falls back gracefully to markRead.
  ackStatus = 404;
  const fallbackAck = await client.ackDelivery("thr-1", "picked_up", "art-1");
  assert.equal(fallbackAck.fallback, "read");
  assert.equal(requests[1].url, "/api/threads/thr-1/delivery/ack");
  assert.equal(requests[2].url, "/api/threads/thr-1/read");
});

test("deriveSessionDisplayName enforces priority order, sanitization, home-dir skip, and reserved names", () => {
  const home = "/home/developer";

  // Priority 1: POSTBOX_NAME overrides sessionName, Herdr tab, and cwd.
  assert.equal(
    deriveSessionDisplayName({
      sessionName: "pi-session",
      cwd: "/work/project-alpha",
      homedir: home,
      env: {
        POSTBOX_NAME: "  GPU Worker #1! ",
        HERDR_TAB_NAME: "herdr-tab",
        HERDR_SESSION_NAME: "herdr-session",
      },
    }),
    "gpu-worker-1",
  );

  // Priority 2: Pi sessionName overrides Herdr env vars and cwd.
  assert.equal(
    deriveSessionDisplayName({
      sessionName: "Crucible Soak (v0.5)",
      cwd: "/work/project-alpha",
      homedir: home,
      env: {
        HERDR_TAB_NAME: "herdr-tab",
        HERDR_SESSION_NAME: "herdr-session",
      },
    }),
    "crucible-soak-v0.5",
  );

  // Priority 3: HERDR_TAB_NAME > HERDR_SESSION_NAME > project folder.
  assert.equal(
    deriveSessionDisplayName({
      cwd: "/work/project-alpha",
      homedir: home,
      env: {
        HERDR_TAB_NAME: "Bench Tab",
        HERDR_SESSION_NAME: "bench-sess",
      },
    }),
    "bench-tab",
  );
  assert.equal(
    deriveSessionDisplayName({
      cwd: "/work/project-alpha",
      homedir: home,
      env: {
        HERDR_SESSION_NAME: "bench_sess.2",
      },
    }),
    "bench_sess.2",
  );

  // Priority 4: project folder basename when cwd !== homedir.
  assert.equal(
    deriveSessionDisplayName({
      cwd: "/work/postbox-v05",
      homedir: home,
      env: {},
    }),
    "postbox-v05",
  );

  // Home directory skip & generic names return null.
  assert.equal(deriveSessionDisplayName({ cwd: home, homedir: home, env: {} }), null);
  assert.equal(deriveSessionDisplayName({ cwd: `${home}/`, homedir: home, env: {} }), null);
  assert.equal(deriveSessionDisplayName({ cwd: "/tmp/developer", homedir: home, env: {} }), null);
  assert.equal(deriveSessionDisplayName({ cwd: ".", homedir: home, env: {} }), null);
  assert.equal(deriveSessionDisplayName({ cwd: "~", homedir: home, env: {} }), null);

  // Reserved words stay as live labels. The hub never makes them handles, and
  // renderers show them with the handle (peer_names.test.mjs).
  for (const reserved of ["owner", "OWNER", "you", "human", "admin", "system"]) {
    assert.equal(
      deriveSessionDisplayName({
        cwd: home,
        homedir: home,
        env: { POSTBOX_NAME: reserved },
      }),
      reserved.toLowerCase(),
    );
  }

  // Max length 36 without trailing hyphen.
  const longName = deriveSessionDisplayName({
    sessionName: `${"a".repeat(35)}-overflow-tail`,
    cwd: home,
    homedir: home,
    env: {},
  });
  assert.equal(longName, "a".repeat(35));
  assert.ok(longName.length <= 36);
});

test("Pi session_start and live session rename send updated display_name and X-Postbox-Name", async (t) => {
  const { default: http } = await import("node:http");
  const { PostboxClient } = await import("../src/client.mjs");

  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({
        method: req.method,
        url: req.url,
        nameHeader: req.headers["x-postbox-name"] ?? null,
        body,
      });
      if (req.url === "/api/peers/register" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ address: body?.peer ?? "pi-test@local", handle: body?.display_name ?? "pi-test" }));
        return;
      }
      if (req.url === "/api/peers/heartbeat" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", peer: body?.peer, last_seen_at: 100 }));
        return;
      }
      if (req.url === "/api/peers/disconnect" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.url === "/api/me" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ principal_id: "pi-test@local", handle: req.headers["x-postbox-name"] ?? "pi-test" }));
        return;
      }
      if (req.url?.startsWith("/api/events")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const { port } = server.address();
  const prevPostboxName = process.env.POSTBOX_NAME;
  delete process.env.POSTBOX_NAME;
  t.after(() => {
    if (prevPostboxName === undefined) delete process.env.POSTBOX_NAME;
    else process.env.POSTBOX_NAME = prevPostboxName;
  });

  const client = new PostboxClient({
    baseUrl: `http://127.0.0.1:${port}`,
    token: "tok-live-name",
    principal: "pi-test@local",
    transport: "http",
    env: {},
  });

  // Verify setDisplayName sanitization and boolean change return value.
  assert.equal(client.setDisplayName("Initial Session"), true);
  assert.equal(client.displayName, "initial-session");
  assert.equal(client.setDisplayName("initial-session"), false);

  const hooks = new Map();
  const fakePi = {
    registerTool() {},
    registerCommand() {},
    on(event, handler) {
      hooks.set(event, handler);
    },
  };

  registerPostboxExtension(fakePi, { client, heartbeatIntervalMs: 40 });
  assert.ok(hooks.has("before_agent_start"));
  assert.ok(hooks.has("turn_start"));

  let currentSessionName = "crucible-soak";
  const ctx = {
    mode: "tui",
    cwd: "/work/fallback-dir",
    sessionManager: {
      getSessionName: () => currentSessionName,
    },
  };

  await hooks.get("session_start")({}, ctx);
  t.after(async () => {
    await hooks.get("session_shutdown")();
  });

  const regReq = requests.find((r) => r.url === "/api/peers/register");
  assert.ok(regReq, "session_start must register peer");
  assert.equal(regReq.body.display_name, "crucible-soak");
  assert.equal(regReq.nameHeader, "crucible-soak");

  const waitUntil = async (pred, timeoutMs = 2_000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`condition not met in ${timeoutMs} ms`);
  };

  // Rename session and trigger turn hook -> immediate heartbeat with updated display_name & header.
  currentSessionName = "crucible-bench";
  await hooks.get("before_agent_start")({}, ctx);
  await waitUntil(() =>
    requests.some((r) => r.url === "/api/peers/heartbeat" && r.body?.display_name === "crucible-bench"),
  );

  const renameHb = requests.find(
    (r) => r.url === "/api/peers/heartbeat" && r.body?.display_name === "crucible-bench",
  );
  assert.ok(renameHb, `expected rename heartbeat, got: ${JSON.stringify(requests)}`);
  assert.equal(renameHb.nameHeader, "crucible-bench");

  // Rename again without turn hook -> next periodic heartbeat timer tick syncs the new name.
  currentSessionName = "crucible-verify";
  await waitUntil(() =>
    requests.some((r) => r.url === "/api/peers/heartbeat" && r.body?.display_name === "crucible-verify"),
  );

  const tickHb = requests.find(
    (r) => r.url === "/api/peers/heartbeat" && r.body?.display_name === "crucible-verify",
  );
  assert.ok(tickHb, `expected timer tick heartbeat with updated name, got: ${JSON.stringify(requests)}`);
  assert.equal(tickHb.nameHeader, "crucible-verify");
});
