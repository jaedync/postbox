import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import register from "../src/index.mjs";
import { fakeClient } from "./helpers/fake_hub.mjs";

const THREAD = "01a281ea-690b-73b9-a622-73c04e284734";

test("/inbox marks threads that sent this session events, and an open overlay reloads on new events", async () => {
  const hooks = {};
  const commands = new Map();
  const client = fakeClient({}, "pi-tui@lab");
  const watcher = new EventEmitter();
  watcher.start = watcher.stop = () => {};
  watcher.subscribe = () => ({ id: "watch", unsubscribe() {} });
  client.createWatcher = () => watcher;
  let lists = 0;
  client.listThreads = async () => {
    lists += 1;
    return [{ id: THREAD, slug: "parser-change", title: "Review the parser change", record: { state: { phase: "inbox" }, approval: {} }, created_at: 1, updated_at: 2 }];
  };
  client.getThread = async () => ({ id: THREAD, title: "Review the parser change" });
  client.listThreadArtifacts = async () => [];
  const ctx = { mode: "rpc", isIdle: () => true, sessionManager: { getSessionId: () => "session", getSessionFile: () => null, getBranch: () => [] } };
  register({
    registerTool() {}, sendMessage() {}, appendEntry() {},
    registerCommand(name, spec) { commands.set(name, spec); },
    on(name, hook) { hooks[name] = hook; },
  }, { client, onError: assert.fail });
  try {
    await hooks.session_start({}, ctx);
    watcher.emit("reply", { kind: "thread_reply", seq: 5, thread_id: THREAD, via: "agent", author: "reviewer-bot", body: "ready" });
    let frame = "";
    let reloaded = false;
    await commands.get("inbox").handler("", {
      ui: {
        custom(factory, opts) {
          assert.equal(opts.overlay, true);
          return new Promise((resolve) => {
            const comp = factory({ terminal: { rows: 20 }, requestRender() {} }, undefined, {}, () => resolve());
            frame = comp.render(80).join("\n");
            const before = lists;
            watcher.emit("reply", { kind: "thread_reply", seq: 6, thread_id: THREAD, via: "agent", author: "reviewer-bot", body: "again" });
            setTimeout(() => {
              reloaded = lists > before;
              comp.handleInput("q");
            }, 15);
          });
        },
      },
    });
    assert.match(frame, /● parser-change/, "the thread that sent an event is marked new");
    assert.ok(reloaded, "a new event while the overlay is open refreshes the list");
  } finally {
    await hooks.session_shutdown({}, ctx);
  }
});

test("open /inbox marks live News and uses eventSeconds for both reply and wake events", async () => {
  const T_REPLY = "01a281ea-690b-73b9-a622-73c04e280001";
  const T_WAKE = "01a281ea-690b-73b9-a622-73c04e280002";
  const T_LIVE = "01a281ea-690b-73b9-a622-73c04e280003";
  const hooks = {};
  const commands = new Map();
  const client = fakeClient({}, "pi-tui@lab");
  const watcher = new EventEmitter();
  watcher.start = watcher.stop = () => {};
  watcher.subscribe = () => ({ id: "watch", unsubscribe() {} });
  client.createWatcher = () => watcher;

  const threads = [
    { id: T_REPLY, slug: "from-reply", title: "From reply", record: { state: { phase: "inbox" }, approval: {} }, created_at: 1, updated_at: 1_000_050 },
    { id: T_WAKE, slug: "from-wake", title: "From wake", record: { state: { phase: "inbox" }, approval: {} }, created_at: 1, updated_at: 1_000_050 },
    { id: T_LIVE, slug: "from-live", title: "From live", record: { state: { phase: "inbox" }, approval: {} }, created_at: 1, updated_at: 1_000_050 },
  ];
  client.listThreads = async () => threads;
  client.getThread = async (id) => threads.find((t) => t.id === id);
  client.listThreadArtifacts = async () => [];
  client.listMessages = async () => [
    { id: "m-old", via: "agent", author: "bot", author_handle: "bot", kind: "message", body: "older message", created_at: 900_000 },
    { id: "m-new", via: "agent", author: "bot", author_handle: "bot", kind: "message", body: "fresh event message", created_at: 1_000_000 },
  ];

  const ctx = { mode: "rpc", isIdle: () => true, sessionManager: { getSessionId: () => "session", getSessionFile: () => null, getBranch: () => [] } };
  register({
    registerTool() {}, sendMessage() {}, appendEntry() {},
    registerCommand(name, spec) { commands.set(name, spec); },
    on(name, hook) { hooks[name] = hook; },
  }, { client, onError: assert.fail });

  const openAndInspect = async (driver) => {
    await commands.get("inbox").handler("", {
      ui: {
        custom(factory) {
          return new Promise((resolve, reject) => {
            const comp = factory({ terminal: { rows: 24 }, requestRender() {} }, undefined, {}, () => resolve());
            Promise.resolve(driver(comp)).then(() => comp.handleInput("q"), reject);
          });
        },
      },
    });
  };
  const settle = async () => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
  };

  try {
    await hooks.session_start({}, ctx);
    // 1) Historical reply event (index.mjs reply path) and wake event (index.mjs wake path) use eventSeconds(ev).
    watcher.emit("reply", { kind: "thread_reply", seq: 10, at: 1_000_000, thread_id: T_REPLY, via: "agent", author: "bot", body: "fresh" });
    watcher.emit("wake", { kind: "thread_state_changed", seq: 11, at: 1_000_000, thread_id: T_WAKE });

    let replyDetail = "";
    let wakeDetail = "";
    let liveBefore = "";
    let liveAfter = "";
    let liveDetail = "";

    await openAndInspect(async (comp) => {
      liveBefore = comp.render(90).join("\n");
      // Open T_REPLY (index 0) and check "new" marker uses eventSeconds(ev) = 1_000_000 (not Date.now()).
      comp.handleInput("\r");
      await settle();
      replyDetail = comp.render(90).join("\n");
      comp.handleInput("\x1b");
      // Move to T_WAKE (index 1) and open it.
      comp.handleInput("j");
      comp.handleInput("\r");
      await settle();
      wakeDetail = comp.render(90).join("\n");
      comp.handleInput("\x1b");
      // Emit a live event for T_LIVE while /inbox is open (updated_at unchanged); News dispatch must mark it new.
      watcher.emit("reply", { kind: "thread_reply", seq: 12, at: 1_000_000, thread_id: T_LIVE, via: "agent", author: "bot", body: "live" });
      await settle();
      liveAfter = comp.render(90).join("\n");
      // Move to T_LIVE (index 2) and open it: its newsAt from the live News dispatch must mark m-new as new.
      comp.handleInput("j");
      comp.handleInput("\r");
      await settle();
      liveDetail = comp.render(90).join("\n");
      comp.handleInput("\x1b");
    });

    assert.doesNotMatch(liveBefore, /● from-live/, "T_LIVE starts without news");
    assert.match(liveAfter, /● from-live/, "live News dispatch marks T_LIVE with a dot while overlay is open");
    const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m|\x1b\]8;;[^\x1b]*\x1b\\/g, "");
    for (const [label, frame] of [["reply", replyDetail], ["wake", wakeDetail], ["live", liveDetail]]) {
      const lines = stripAnsi(frame).split("\n");
      const oldIdx = lines.findIndex((l) => l.includes("older message"));
      const newIdx = lines.findIndex((l) => l.includes("fresh event message"));
      assert.ok(oldIdx > 0 && newIdx > 0, `${label}: both messages rendered`);
      assert.doesNotMatch(lines[oldIdx - 1], /\bnew\b/, `${label}: older message header is not marked new`);
      assert.match(lines[newIdx - 1], /\bnew\b/, `${label}: fresh message header at eventSeconds is marked new`);
    }
  } finally {
    await hooks.session_shutdown({}, ctx);
  }
});
