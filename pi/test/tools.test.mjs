import test from "node:test";
import assert from "node:assert/strict";

import registerPostboxExtension, {
  deriveSessionDisplayName,
  deriveSessionPeerAddress,
  formatReplySummary,
  shortPeerName,
} from "../src/index.mjs";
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
  "postbox_read",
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

test("extension registers all 19 tools, /inbox command, and lifecycle hooks", () => {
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
    assert.equal(typeof tool.renderCall, "function", `${tool.name} draws its call row`);
    assert.equal(typeof tool.renderResult, "function", `${tool.name} draws its result row`);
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

test("peer listings and handoffs use the same registered address", async () => {
  const client = createStubClient();
  const peer = { address: "worker@desk", name: "worker", machine: "desk", status: "online" };
  const peers = [peer];
  client.listPeers = async () => peers;
  const tools = new Map(createPostboxTools(client).map((t) => [t.name, t]));
  const handoff = (next_target) => tools.get("postbox_handoff").execute("route", { thread_id: "thread", next_target });
  const listing = await tools.get("postbox_peers").execute("list", {});
  assert.match(listing.content[0].text, /worker@desk \(online\)/);
  for (const target of ["worker", { agent: "worker" }, "worker@desk"]) {
    const result = await handoff(target);
    assert.equal(result.isError, undefined);
    assert.deepEqual(client.calls.pop(), ["sendCommand", "thread", { action: "handoff", next_target: { agent: peer.address } }]);
    assert.match(result.content[0].text, /worker@desk/);
  }
  peers.push({ ...peer, address: "worker@lab", machine: "lab" });
  for (const target of ["worker", { agent: "missing" }, "worker@elsewhere"]) {
    const result = await handoff(target);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /postbox_peers|worker@desk.*worker@lab/);
    assert.equal(client.calls.length, 0, "leave the lease intact");
  }
  assert.equal((await handoff("worker@lab")).isError, undefined);
  assert.deepEqual(client.calls.pop()[2].next_target, { agent: "worker@lab" });
  client.listPeers = async () => { throw new Error("directory unavailable"); };
  const unavailable = await handoff("worker");
  assert.equal(unavailable.isError, true);
  assert.match(unavailable.content[0].text, /postbox_peers/);
  assert.equal(client.calls.length, 0);
  for (const target of ["any", { agent: "team::worker@desk" }]) {
    assert.equal((await handoff(target)).isError, undefined);
    assert.deepEqual(client.calls.pop()[2].next_target, target);
  }
});

test("a split hub name cannot silently become an unqualified routing key", async () => {
  const client = createStubClient();
  client.listPeers = async () => [{ name: "worker", machine: "desk", status: "online" }];
  const tools = new Map(createPostboxTools(client).map((t) => [t.name, t]));
  const result = await tools.get("postbox_handoff").execute("route", { thread_id: "thread", next_target: "worker" });
  assert.equal(result.isError, undefined);
  assert.deepEqual(client.calls.at(-1)[2].next_target, { agent: "worker@desk" });
});

test("a Unix broker peer keeps its registered local name", async () => {
  const client = createStubClient();
  const tools = new Map(createPostboxTools(client).map((t) => [t.name, t]));
  const result = await tools.get("postbox_handoff").execute("route", { thread_id: "thread", next_target: "peer-1" });
  assert.equal(result.isError, undefined);
  assert.deepEqual(client.calls.at(-1)[2].next_target, { agent: "peer-1" });
});

test("the first watch on a published form starts at its publication", async () => {
  const client = createStubClient();
  client.publishArtifact = async () => ({ artifact: { id: "form-1" }, revision: { rev: 1 }, event_seq: 7 });
  client.sendCommand = async () => ({ event_seq: 12 });
  const since = [];
  const subscribeReply = (opts) => {
    since.push([opts.target.kind, opts.since]);
    return { id: "sub", target: opts.target, since: opts.since, once: opts.once, state: { phase: "Active" } };
  };
  const tools = new Map(createPostboxTools(client, { subscribeReply }).map((t) => [t.name, t]));
  const run = async (name, args) => assert.equal((await tools.get(name).execute("c", args)).isError, undefined);
  const publish = () => run("postbox_publish", { kind: "form", title: "Ship?", thread_id: "thr-1", payload: { fields: [{ id: "go", type: "confirm", label: "Go?" }] } });
  // The owner can answer at 8, before the request at 12 opens.
  await publish();
  await run("postbox_ask_human", { thread_id: "thr-1", artifact_id: "form-1" });
  await run("postbox_ask_human", { thread_id: "thr-1", artifact_id: "form-1" });
  await publish();
  await run("postbox_subscribe_reply", { artifact_id: "form-1" });
  await run("postbox_subscribe_reply", { artifact_id: "form-1" });
  await publish();
  await run("postbox_ask_human", { thread_id: "thr-1" });
  assert.deepEqual(since.splice(0), [["artifact", 7], ["artifact", 12], ["artifact", 7], ["artifact", null], ["human_thread", 12]]);

  // A watch with its own cursor also uses the publication up. Otherwise the next watch gets the same answer again.
  await publish();
  await run("postbox_subscribe_reply", { artifact_id: "form-1", since: 7 });
  await run("postbox_subscribe_reply", { artifact_id: "form-1" });
  assert.deepEqual(since.splice(0), [["artifact", 7], ["artifact", null]]);
});

test("postbox_send says when no session has the name", async () => {
  const note = "No session has the name `miraa`. The message waits in case one takes it. Names near it: mira@desk.";
  const client = { ...createStubClient(), send: async () => ({ status: "queued", message_id: "m-1", note }) };
  const send = createPostboxTools(client).find((t) => t.name === "postbox_send");
  assert.equal((await send.execute("c1", { to: "miraa", text: "hello" })).content[0].text, note);
});

test("tools dispatch validated requests to PostboxClient", async () => {
  const client = createStubClient();
  const tools = new Map(createPostboxTools(client).map((t) => [t.name, t]));

  const sendRes = await tools.get("postbox_send").execute("c1", { to: "peer-1", text: "hello" });
  assert.equal(sendRes.isError, undefined);
  assert.equal(client.calls[0][0], "send");

  const handoffRes = await tools.get("postbox_handoff").execute("c2", {
    thread_id: "thr-1",
    next_target: "team::agent-b@desk",
  });
  assert.equal(handoffRes.isError, undefined);
  assert.deepEqual(client.calls[1], [
    "sendCommand",
    "thr-1",
    { action: "handoff", next_target: { agent: "team::agent-b@desk" } },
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

  const ended = hooks.get("session_shutdown")();
  assert.equal(watcherStopped, true);
  await ended;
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
  assert.equal(received[1].body.private, true, "postbox_publish must default to private: true");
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
  assert.match(peerSummary, /postbox_reply\(ask_id: "ask-55"\)/);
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

test("postbox_publish defaults create_thread to true (inbox) when unthreaded and honors create_thread: false", async (t) => {
  const { default: http } = await import("node:http");
  const { PostboxClient } = await import("../src/client.mjs");

  assert.equal(validateToolParams("postbox_publish", { title: "Report", body: "# Hi" }).create_thread, true);
  assert.equal(
    validateToolParams("postbox_publish", { title: "Report", body: "# Hi", create_thread: false }).create_thread,
    false,
  );
  assert.throws(
    () => validateToolParams("postbox_publish", { title: "Report", body: "# Hi", create_thread: "yes" }),
    /create_thread/i,
  );

  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = JSON.parse(raw);
      bodies.push(body);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          artifact: {
            id: `art-${bodies.length}`,
            slug: "report",
            title: body.title,
            kind: body.kind,
            thread_id: body.thread_id ?? (body.create_thread ? `thr-${bodies.length}` : null),
          },
          revision: { artifact_id: `art-${bodies.length}`, rev: 1, title: body.title },
          warnings: [],
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const client = new PostboxClient({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    token: "tok-pi-test",
    principal: "agent-pi",
  });
  const tools = new Map(createPostboxTools(client).map((tool) => [tool.name, tool]));

  const r1 = await tools.get("postbox_publish").execute("p1", {
    title: "Pi Audit Report",
    body: "# Pi Audit\nAll green.",
  });
  assert.equal(r1.isError, undefined, JSON.stringify(r1));
  assert.equal(bodies[0].create_thread, true);
  assert.equal(bodies[0].initial_phase, "inbox");

  const r2 = await tools.get("postbox_publish").execute("p2", {
    title: "Pi Standalone",
    body: "# Standalone",
    create_thread: false,
  });
  assert.equal(r2.isError, undefined, JSON.stringify(r2));
  assert.equal(bodies[1].create_thread, undefined);
  assert.equal(bodies[1].initial_phase, undefined);

  const r3 = await tools.get("postbox_publish").execute("p3", {
    title: "Pi Attached",
    body: "# Attached",
    thread_id: "thr-existing",
  });
  assert.equal(r3.isError, undefined, JSON.stringify(r3));
  assert.equal(bodies[2].thread_id, "thr-existing");
  assert.equal(bodies[2].create_thread, undefined);
  assert.equal(bodies[2].initial_phase, undefined);

  const r4 = await tools.get("postbox_publish").execute("p4", {
    title: "Pi Rev 2",
    body: "# Rev 2",
    artifact_id: "art-1",
    create_thread: true,
  });
  assert.equal(r4.isError, undefined, JSON.stringify(r4));
  assert.equal(bodies[3].artifact_id, "art-1");
  assert.equal(bodies[3].create_thread, undefined);
  assert.equal(bodies[3].initial_phase, undefined);
});

test("Q4: Pi postbox_claim and PostboxClient support lease renewal and claim-409 fallback", async (t) => {
  const { PostboxClient } = await import("../src/client.mjs");
  const http = await import("node:http");

  const actions = [];
  let owner = null;
  let state = null;
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(state ? 200 : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "thr-1", record: { state }, ...(state?.phase === "working" && { owner_handle: "mira" }) }));
      return;
    }
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      const caller = req.headers["x-postbox-peer"] || "unknown";
      actions.push({ caller, action: body.action });
      if (body.action === "claim") {
        if (owner === null) {
          owner = caller;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ next: { state: { phase: "working", owner, lease_until: 1300 } }, deliveries: [] }));
          return;
        }
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "already working" }));
        return;
      }
      if (body.action === "renew") {
        if (owner === caller) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ next: { state: { phase: "working", owner, lease_until: 1600 } }, deliveries: [] }));
          return;
        }
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not owner" }));
        return;
      }
      res.writeHead(400).end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const clientA = new PostboxClient({ baseUrl, token: "tok-a", peer: "worker-a@m1", transport: "http" });
  const clientB = new PostboxClient({ baseUrl, token: "tok-b", peer: "worker-b@m1", transport: "http" });
  const toolsA = new Map(createPostboxTools(clientA).map((tool) => [tool.name, tool]));
  const toolsB = new Map(createPostboxTools(clientB).map((tool) => [tool.name, tool]));

  assert.throws(() => validateToolParams("postbox_claim", { thread_id: "thr-1", renew: "yes" }), /boolean/i);

  // 1. Initial claim succeeds.
  const c1 = await toolsA.get("postbox_claim").execute("t1", { thread_id: "thr-1" });
  assert.equal(c1.isError, undefined, JSON.stringify(c1));
  assert.match(c1.content[0].text, /Claimed thread thr-1/);

  // 2. Second claim by owner falls back to renew on HTTP 409.
  const c2 = await toolsA.get("postbox_claim").execute("t2", { thread_id: "thr-1" });
  assert.equal(c2.isError, undefined, JSON.stringify(c2));
  assert.match(c2.content[0].text, /Renewed lease on thread thr-1/);
  assert.equal(c2.details.next.state.lease_until, 1600);

  // 3. Direct renew: true skips claim and sends renew directly.
  const c3 = await toolsA.get("postbox_claim").execute("t3", { thread_id: "thr-1", renew: true });
  assert.equal(c3.isError, undefined, JSON.stringify(c3));
  assert.match(c3.content[0].text, /Renewed lease on thread thr-1/);

  // 4. Client helpers renewThread and claimThread work directly.
  const directRenew = await clientA.renewThread("thr-1");
  assert.equal(directRenew.next.state.lease_until, 1600);
  const helperClaim = await clientA.claimThread("thr-1");
  assert.equal(helperClaim.next.state.lease_until, 1600);

  // 5. Non-owner claim/renew still fails with 409.
  const bClaim = await toolsB.get("postbox_claim").execute("t4", { thread_id: "thr-1" });
  assert.equal(bClaim.isError, true);
  await assert.rejects(() => clientB.renewThread("thr-1"), /409/);
  const asked = actions.length;

  // 6. The refusal says whether another agent has the work, or nobody can have it.
  for (const [now, text] of [
    [{ phase: "working", owner: "tok::worker-a@m1" }, /409.*mira has this thread and does the work/],
    [{ phase: "settled" }, /409.*nobody can claim it: it is settled/],
    [{ phase: "inbox" }, /nobody can claim it: it is in the inbox of the owner/],
    [{ phase: "waiting_agent", target: { agent: "x" } }, /waits for another agent/],
  ]) {
    state = now;
    const refused = await toolsB.get("postbox_claim").execute("t5", { thread_id: "thr-1" });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, text);
  }

  assert.deepEqual(actions.slice(0, asked), [
    { caller: "worker-a@m1", action: "claim" },
    { caller: "worker-a@m1", action: "claim" },
    { caller: "worker-a@m1", action: "renew" },
    { caller: "worker-a@m1", action: "renew" },
    { caller: "worker-a@m1", action: "renew" },
    { caller: "worker-a@m1", action: "claim" },
    { caller: "worker-a@m1", action: "renew" },
    { caller: "worker-b@m1", action: "claim" },
    { caller: "worker-b@m1", action: "renew" },
    { caller: "worker-b@m1", action: "renew" },
  ]);
});
