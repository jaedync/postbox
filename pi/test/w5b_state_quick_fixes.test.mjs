import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import registerPostboxExtension, {
  PostboxClient,
  matchesSubscriptionTarget,
} from "../src/index.mjs";
import {
  createInboxFeed,
  createInboxTuiState,
  isNewThread,
  openInboxOverlay,
  reduceInboxTui,
} from "../src/inbox_tui.mjs";
import { fakeClient } from "./helpers/fake_hub.mjs";

test("P-13: PostboxClient defaults peer RPCs to registered qualified peer and latches auto transport", async () => {
  const calls = [];
  const client = new PostboxClient({
    principal: "worker",
    baseUrl: "https://hub.example.test",
    token: "tok",
    transport: "auto",
  });
  client.httpJson = async (method, urlPath, body) => {
    calls.push({ method, urlPath, body });
    if (urlPath === "/api/peers/register") {
      return { address: "worker@box", handle: "worker", event_seq: 1 };
    }
    if (urlPath.startsWith("/api/peers/inbox/")) return [];
    return { status: "ok", correlation_id: "c1", reply: "ok", from: "other@box" };
  };

  await client.register({ name: "worker", machine: "box", cwd: "/tmp" });
  assert.equal(client.peer, "worker@box");
  assert.equal(client.activePeer(), "worker@box");

  await client.heartbeat();
  await client.send({ to: "lead@box", text: "hi" });
  await client.pollInbox();
  await client.ask({ to: "lead@box", text: "q", wait: false });
  await client.reply({ askId: "a1", text: "ans" });
  await client.disconnect();

  assert.equal(calls[1].body.peer, "worker@box");
  assert.equal(calls[2].body.from, "worker@box");
  assert.equal(calls[3].urlPath, "/api/peers/inbox/worker%40box");
  assert.equal(calls[4].body.from, "worker@box");
  assert.equal(calls[5].body.from, "worker@box");
  assert.equal(calls[6].body.peer, "worker@box");

  // Auto transport latches to unix after unix registration even if socketPath disappears briefly.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-p13-"));
  const sockPath = path.join(tmpDir, "local.sock");
  fs.writeFileSync(sockPath, "");
  try {
    const localClient = new PostboxClient({
      principal: "local-worker",
      baseUrl: "http://127.0.0.1:19999",
      socketPath: sockPath,
      transport: "auto",
    });
    localClient.rpc = async (req) => ({ status: "ok", op: req.op });
    assert.equal(localClient.usesHttpTransport(), false);
    await localClient.register({ id: "1", name: "local-worker", machine: "box", cwd: "/tmp" });
    fs.unlinkSync(sockPath);
    assert.equal(localClient.usesHttpTransport(), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P-14: closed /inbox overlay ignores late in-flight effects and never calls MarkSeen or requestRender", async () => {
  const thread = {
    id: "thr-1",
    slug: "t1",
    title: "Late Load",
    phase: "inbox",
    updated_at: 200,
    record: { state: { phase: "inbox" } },
  };
  let resolveMessages;
  let resolveClaim;
  let listThreadsCalls = 0;
  let markSeenCalls = 0;
  let renderCalls = 0;
  let closeOverlay;

  const client = {
    async listThreads() {
      listThreadsCalls += 1;
      return [thread];
    },
    listMessages() {
      return new Promise((resolve) => {
        resolveMessages = resolve;
      });
    },
    listThreadArtifacts() {
      return Promise.resolve([]);
    },
    sendCommand() {
      return new Promise((resolve) => {
        resolveClaim = resolve;
      });
    },
  };

  const seen = new Map();
  const seenProxy = {
    [Symbol.iterator]: () => seen[Symbol.iterator](),
    set(k, v) {
      markSeenCalls += 1;
      return seen.set(k, v);
    },
    delete: (k) => seen.delete(k),
  };

  let handleInputRef;
  let disposeRef;
  const ui = {
    custom(factory) {
      return new Promise((resolve) => {
        const tui = {
          terminal: { rows: 24 },
          requestRender() {
            renderCalls += 1;
          },
        };
        const component = factory(tui, {}, {}, (val) => {
          resolve(val);
        });
        handleInputRef = component.handleInput;
        disposeRef = component.dispose;
        closeOverlay = () => {
          component.handleInput("q");
        };
      });
    },
  };

  const overlayPromise = openInboxOverlay(ui, client, {
    feed: {
      seen,
      news: new Set(),
      newsAt: new Map(),
      onEvent: () => () => {},
      markSeen(id, at) {
        markSeenCalls += 1;
        seen.set(id, at);
      },
    },
  });

  // Wait a tick for initial listThreads and ui.custom mount.
  await new Promise((r) => setImmediate(r));
  assert.equal(listThreadsCalls, 1);

  // Start LoadThread (Enter) and ClaimThread ('c'), then return to BucketList (Escape) and close ('q').
  handleInputRef("\r");
  handleInputRef("c");
  const rendersBeforeClose = renderCalls;
  handleInputRef("\x1b");
  closeOverlay();
  disposeRef();
  const finalState = await overlayPromise;
  const rendersAfterClose = renderCalls;

  // Now resolve the in-flight promises after close.
  resolveMessages([{ id: "m1", body: "hello", created_at: 200 }]);
  resolveClaim({ ok: true });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(markSeenCalls, 0, "closed overlay must not mark thread seen");
  assert.equal(listThreadsCalls, 1, "closed overlay must not launch RefreshList");
  assert.equal(renderCalls, rendersAfterClose, "closed overlay must not call requestRender");
  assert.ok(rendersAfterClose >= rendersBeforeClose);
  assert.equal(finalState.seen["thr-1"], undefined);
});

test("P-15: starting turn watchdog resets run to Idle after START_LIMIT_MS even with zero held wakes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const hooks = {};
  const store = [];
  const sent = [];
  const watcher = new EventEmitter();
  const subs = new Map();
  watcher.start = () => {};
  watcher.stop = () => subs.clear();
  watcher.subscribe = ({ target, once }) => {
    const id = String(subs.size + 1);
    subs.set(id, { id, target, once });
    return { id, unsubscribe: () => subs.delete(id) };
  };
  const client = fakeClient({}, "worker@desk");
  client.createWatcher = () => watcher;
  client.register = async () => ({ event_seq: 0 });
  const ctx = {
    mode: "rpc",
    isIdle: () => true,
    sessionManager: { getSessionId: () => "session", getBranch: () => store },
  };
  registerPostboxExtension({
    registerTool() {},
    registerCommand() {},
    on(type, hook) { hooks[type] = hook; },
    appendEntry(customType, data) { store.push({ type: "custom", customType, data: structuredClone(data) }); },
    sendMessage(message, options) {
      // Simulate Pi dropping the requested turn (agent_start never fires).
      sent.push({ message, options });
    },
  }, { client, onError: (err) => { throw err; } });

  await hooks.session_start({}, ctx);
  t.after(async () => {
    await hooks.session_shutdown({}, ctx);
  });

  const emit = (ev) => {
    for (const sub of [...subs.values()]) {
      if (matchesSubscriptionTarget(sub.target, ev)) watcher.emit("reply", ev, sub);
    }
  };

  // Wake 1 enters Starting; Pi drops it (no agent_start). Zero other wakes are held.
  emit({ kind: "peer_message", seq: 1, from: "lead@desk", to: "worker@desk", text: "first" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].options.triggerTurn, true);

  // Advance past START_LIMIT_MS (30_000 ms) with NO second wake arriving during the window.
  t.mock.timers.tick(30_050);

  // Now wake 2 arrives: run must already be back to Idle, so wake 2 triggers a turn immediately.
  emit({ kind: "peer_message", seq: 2, from: "lead@desk", to: "worker@desk", text: "second" });
  assert.equal(sent.length, 2, "wake 2 must deliver immediately after Starting watchdog reset");
  assert.equal(sent[1].options.triggerTurn, true);
});

test("P-16: /inbox News marks already-seen thread unread even without updated_at bump and clears on open", () => {
  const thread = { id: "thr-1", slug: "s", title: "T", phase: "inbox", updated_at: 1000 };
  let state = createInboxTuiState([thread], { seen: { "thr-1": 1000 } });
  assert.equal(isNewThread(state, thread), false);

  // News arrives without changing threads.updated_at (e.g. form answer or attachment).
  state = reduceInboxTui(state, { type: "News", threadId: "thr-1", at: 1005 }).state;
  assert.equal(isNewThread(state, thread), true, "News must mark already-seen thread as new");

  // Opening and loading the thread clears state.news and state.newsAt and emits MarkSeen.
  const opened = reduceInboxTui(state, { type: "Key", key: "Enter" });
  state = opened.state;
  const loadEff = opened.effects.find((e) => e.type === "LoadThread");
  assert.ok(loadEff);
  const loaded = reduceInboxTui(state, {
    type: "ThreadLoaded",
    threadId: "thr-1",
    token: loadEff.token,
    messages: [],
    attachments: [],
  });
  state = loaded.state;
  assert.equal(isNewThread(state, thread), false, "ThreadLoaded must clear news");
  assert.deepEqual(state.news, []);
  assert.equal(Object.hasOwn(state.newsAt, "thr-1"), false);
  assert.ok(loaded.effects.some((e) => e.type === "MarkSeen" && e.threadId === "thr-1"));

  // Deterministic randomized event-order property test over News / Open / ThreadLoaded / Back.
  let seed = 0x5042_0016;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed;
  };
  let propState = createInboxTuiState([thread]);
  let expectedUnread = false;
  let pendingToken = null;
  for (let step = 0; step < 120; step += 1) {
    const op = nextRand() % 4;
    if (op === 0) {
      propState = reduceInboxTui(propState, { type: "News", threadId: "thr-1", at: 1000 + step }).state;
      expectedUnread = true;
      assert.equal(isNewThread(propState, thread), true);
    } else if (op === 1 && propState.viewState.view === "BucketList") {
      const res = reduceInboxTui(propState, { type: "Key", key: "Enter" });
      propState = res.state;
      pendingToken = res.effects.find((e) => e.type === "LoadThread")?.token ?? null;
    } else if (op === 2 && pendingToken !== null) {
      const res = reduceInboxTui(propState, {
        type: "ThreadLoaded",
        threadId: "thr-1",
        token: pendingToken,
        messages: [],
        attachments: [],
      });
      propState = res.state;
      pendingToken = null;
      if (propState.viewState.view === "ThreadDetail") {
        expectedUnread = false;
      }
      assert.equal(isNewThread(propState, thread), expectedUnread);
    } else if (op === 3 && propState.viewState.view === "ThreadDetail") {
      propState = reduceInboxTui(propState, { type: "Key", key: "Escape" }).state;
    }
  }

  // Also ensure createInboxFeed stays consistent.
  const feed = createInboxFeed();
  feed.notify("thr-1", 1, 1005);
  assert.equal(feed.news.has("thr-1"), true);
  feed.markSeen("thr-1", 1000);
  assert.equal(feed.news.has("thr-1"), false);

  // Regression (review MEDIUM-1): stale ThreadLoaded during LoadingAgain must not clear live News
  // before the follow-up reload completes.
  let raceState = createInboxTuiState([thread], { seen: { "thr-1": 1000 } });
  const open1 = reduceInboxTui(raceState, { type: "Key", key: "Enter" });
  raceState = open1.state;
  const tok1 = open1.effects.find((e) => e.type === "LoadThread").token;
  raceState = reduceInboxTui(raceState, { type: "News", threadId: "thr-1", at: 1001 }).state;
  raceState = reduceInboxTui(raceState, { type: "ReloadThread", threadId: "thr-1" }).state;
  const staleLanded = reduceInboxTui(raceState, {
    type: "ThreadLoaded",
    threadId: "thr-1",
    token: tok1,
    messages: [],
    attachments: [],
  });
  raceState = staleLanded.state;
  assert.equal(isNewThread(raceState, thread), true, "News must stay unread until follow-up reload finishes");
  assert.equal(staleLanded.effects.some((e) => e.type === "MarkSeen"), false);
  const tok2 = staleLanded.effects.find((e) => e.type === "LoadThread")?.token;
  assert.ok(tok2, "follow-up reload must be scheduled");
  // Leaving before tok2 lands keeps unread indicator intact.
  const leftEarly = reduceInboxTui(raceState, { type: "Key", key: "Escape" }).state;
  assert.equal(isNewThread(leftEarly, thread), true);
  // Staying until tok2 lands clears News and emits MarkSeen.
  const freshLanded = reduceInboxTui(raceState, {
    type: "ThreadLoaded",
    threadId: "thr-1",
    token: tok2,
    messages: [],
    attachments: [],
  });
  assert.equal(isNewThread(freshLanded.state, thread), false);
  assert.equal(freshLanded.effects.some((e) => e.type === "MarkSeen"), true);
});
