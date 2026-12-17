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
