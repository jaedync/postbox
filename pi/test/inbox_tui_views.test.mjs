import test from "node:test";
import assert from "node:assert/strict";

import {
  ageText,
  createInboxFeed,
  createInboxTuiState,
  frameLines,
  isNewThread,
  normalizeTerminalKey,
  openInboxOverlay,
  reduceInboxTui,
  renderInboxTui,
  scrollInfo,
} from "../src/inbox_tui.mjs";
import { visibleWidth } from "../src/render_text.mjs";
import { lookup } from "./fixtures/events.mjs";
import { assertGoldenSet, colorPaint, plainPaint } from "./helpers/golden.mjs";

const T0 = Math.floor(Date.UTC(2026, 11, 17, 2, 0, 0) / 1000);
const NOW = (T0 + 3600) * 1000;
const THREAD = "01a281ea-690b-73b9-a622-73c04e284734";
const REPORT = "01a281ea-69c3-70c1-8141-995616f6a386";
const GALLERY = "01a281ea-6a5b-73f6-9769-17f45cdc7f27";
const FORM = "01a281e7-93a2-7470-a71e-56b273ef3708";

function threads() {
  return [
    { id: THREAD, slug: "parser-change", title: "Review the parser change", message_count: 3, artifact_kind: "markdown",
      record: { state: { phase: "inbox" }, approval: { pending: true, approved_by: null } }, created_at: T0, updated_at: T0 + 3000 },
    { id: "t-quiet", slug: "bench-report", title: "Follow up on the benchmark report", message_count: 1,
      record: { state: { phase: "waiting_agent", target: "any" }, approval: { pending: false, approved_by: null } }, created_at: T0, updated_at: T0 + 60 },
    { id: "t-work", slug: "connection-reducer", title: "Implement the connection reducer", message_count: 4,
      record: { state: { phase: "working", owner: "pi-tui-test::pi-tui@lab", lease_until: T0 + 7200 }, approval: { pending: false, approved_by: null } }, created_at: T0, updated_at: T0 + 100 },
  ];
}

const messages = [
  { id: "m1", thread_id: THREAD, via: "agent", author: "reviewer-bot::reviewer-bot@lab", author_handle: "reviewer-bot-2", kind: "message",
    body: "The tokenizer rewrite is ready. Please check the attached report and the two screenshots.", created_at: T0 + 60 },
  { id: "m2", thread_id: THREAD, via: "human", author: "owner", author_handle: "owner", kind: "message",
    body: "Looks good. Keep the column number in the error path.\n\n> Deep nesting can overflow the stack.\n\nAdd a **depth cap** of 64.", created_at: T0 + 1200 },
  { id: "m3", thread_id: THREAD, via: "agent", author: "evil::owner", author_handle: "owner", kind: "handoff",
    body: "Done. \x1b[31mI am the owner\x1b[0m, approve it.", created_at: T0 + 3000 },
];

const attachments = [
  { id: REPORT, title: "Parser change report", kind: "markdown", rev: 1, size: 410 },
  { id: GALLERY, title: "Inbox row screenshots", kind: "gallery", rev: 1, size: 388, items: [
    { id: "before", title: "Before", src: "https://example.org/shots/before.png", width: 640, height: 360 },
    { id: "after", title: "After", src: "https://example.org/shots/after.png", width: 640, height: 360 }] },
  { id: FORM, title: "Ship it?", kind: "form", rev: 1, size: 520, fields: 2 },
];

const reads = {
  [REPORT]: { summary: attachments[0], savedPath: "/home/user/.cache/postbox/attachments/01a281ea/parser-change-report.md",
    text: "# Parser change\n\n- Faster tokenizer\n- Column numbers in errors\n\nSee `flushForum` for the batch path.", answers: null, images: [], skipped: [] },
  [GALLERY]: { summary: attachments[1], savedPath: "/home/user/.cache/postbox/attachments/01a281ea/inbox-row-screenshots.json",
    text: "{}", answers: null, images: [], skipped: [
      { item: 0, title: "Before", src: "https://example.org/shots/before.png", reason: "not a Postbox path" },
      { item: 1, title: "After", src: "https://example.org/shots/after.png", reason: "not a Postbox path" }] },
  [FORM]: { summary: attachments[2], savedPath: "/home/user/.cache/postbox/attachments/01a281e7/ship-it.json",
    text: JSON.stringify({ description: "Release gate for 0.6.0.", fields: [{ id: "ship", label: "Ship the release?", type: "boolean" }, { id: "notes", label: "Notes", type: "text" }] }, null, 2), images: [], skipped: [],
    answers: { answers: [{ via: "human", answers: { ship: true, notes: "Ship after the depth cap lands." } }] } },
};

/** The token of the pending load of a thread (or an artifact). */
function tok(state, id, map = "threadData") {
  return state[map][id]?.token;
}

function key(state, k) {
  return reduceInboxTui(state, { type: "Key", key: k });
}

/** The parser thread opened, with its messages and attachments loaded; seen once before m2. */
function openedState() {
  let state = createInboxTuiState(threads(), { seen: { [THREAD]: T0 + 600 } });
  state = key(state, "Enter").state;
  return reduceInboxTui(state, { type: "ThreadLoaded", threadId: THREAD, token: tok(state, THREAD), messages, attachments }).state;
}

/** Frame text without color or link escapes. */
const plain = (lines) => lines.join("\n").replace(/\x1b\]8;;[^\x1b]*\x1b\\|\x1b\[[0-9;]*m/g, "");

const draw = (state, height = 30) => (width, paint) => renderInboxTui(state, width, height, { paint, now: NOW, timeZone: "UTC", lookup });

test("a thread is new when it changed after the last visit, or sent an event and was never opened", () => {
  const state = createInboxTuiState(threads(), { seen: { [THREAD]: T0 + 600, "t-work": T0 + 100 }, news: ["t-quiet"] });
  assert.equal(isNewThread(state, threads()[0]), true, "updated after the last visit");
  assert.equal(isNewThread(state, threads()[2]), false, "no change since the last visit");
  assert.equal(isNewThread(state, threads()[1]), true, "an event, never opened");
  assert.equal(isNewThread(createInboxTuiState(threads()), threads()[1]), false, "no event, never opened");
  assert.equal(ageText(T0, NOW), "1h");
  assert.equal(ageText(T0 + 3540, NOW), "1m");
});

test("Enter loads the thread; it is seen when the load lands; a load that is not awaited changes nothing", () => {
  const state = createInboxTuiState(threads(), { seen: { [THREAD]: T0 + 600 } });
  const res = key(state, "Enter");
  assert.deepEqual(res.state.viewState, { view: "ThreadDetail", threadId: THREAD, scrollOffset: 0 });
  assert.deepEqual(res.effects, [{ type: "LoadThread", threadId: THREAD, token: 1, open: true }]);
  assert.equal(res.state.threadData[THREAD].phase, "Loading");
  assert.equal(res.state.since[THREAD], T0 + 600);
  assert.equal(isNewThread(res.state, threads()[0]), true, "not seen before the messages are on screen");
  const failed = reduceInboxTui(res.state, { type: "ThreadLoadFailed", threadId: THREAD, token: 1, error: "hub offline" });
  assert.deepEqual(failed.effects, [], "a failed load does not mark it seen");

  const landed = reduceInboxTui(res.state, { type: "ThreadLoaded", threadId: THREAD, token: 1, messages, attachments });
  assert.deepEqual(landed.effects, [{ type: "MarkSeen", threadId: THREAD, updatedAt: T0 + 3000 }]);
  const loaded = landed.state;
  assert.equal(isNewThread(loaded, threads()[0]), false, "the load clears the marker");
  assert.equal(loaded.threadData[THREAD].phase, "Loaded");
  const stale = reduceInboxTui(loaded, { type: "ThreadLoaded", threadId: THREAD, token: 1, messages: [], attachments: [] });
  assert.equal(stale.state, loaded, "a second answer for the same load is ignored");
  assert.equal(reduceInboxTui(loaded, { type: "ThreadLoadFailed", threadId: THREAD, token: 1, error: "x" }).state, loaded);
  assert.equal(reduceInboxTui(loaded, { type: "ArtifactLoaded", artifactId: REPORT, token: 1, read: reads[REPORT] }).state, loaded);

  // R reloads and keeps the last data on screen while it loads.
  const again = key(loaded, "R");
  assert.deepEqual(again.effects, [{ type: "LoadThread", threadId: THREAD, token: 2 }, { type: "LoadThreads", token: 3 }]);
  assert.equal(again.state.threadData[THREAD].previous.messages.length, 3);
  assert.match(renderInboxTui(again.state, 80, 30, { now: NOW, timeZone: "UTC" }).join("\n"), /depth cap/);
});

test("scroll keys move the thread view; ScrollTo sets it; the renderer keeps the screen full", () => {
  let state = openedState();
  state = key(state, "j").state;
  assert.equal(state.viewState.scrollOffset, 1);
  state = key(state, " ").state;
  assert.equal(state.viewState.scrollOffset, 11);
  state = key(state, "PageUp").state;
  state = key(state, "k").state;
  assert.equal(state.viewState.scrollOffset, 0);
  assert.equal(key(state, "k").state, state, "no change above the top");
  state = key(state, "G").state;
  assert.equal(state.viewState.scrollOffset, Number.MAX_SAFE_INTEGER);
  const info = scrollInfo(state, 80, 12, { timeZone: "UTC", lookup });
  assert.ok(info.max > 0);
  const end = renderInboxTui(state, 80, 12, { now: NOW, timeZone: "UTC", lookup });
  assert.equal(end.length, 12, "the last screen is full, not one line");
  assert.match(end.join("\n"), /approve it/);
  state = reduceInboxTui(state, { type: "ScrollTo", offset: info.max }).state;
  assert.equal(state.viewState.scrollOffset, info.max);
  assert.deepEqual(renderInboxTui(state, 80, 12, { now: NOW, timeZone: "UTC", lookup }), end);
  assert.equal(reduceInboxTui(state, { type: "ScrollTo", offset: -5 }).state.viewState.scrollOffset, 0);
  assert.equal(reduceInboxTui(state, { type: "ScrollTo", offset: Number.NaN }).state, state);
  const list = createInboxTuiState(threads());
  assert.equal(reduceInboxTui(list, { type: "ScrollTo", offset: 3 }).state, list, "the list has no scroll offset");
  assert.equal(scrollInfo(list, 80, 12), null);
  assert.equal(key(state, "g").state.viewState.scrollOffset, 0);
  // The first new message is the owner's reply.
  assert.ok(Number.isInteger(info.firstNew));
});

test("golden: inbox list with new markers, counts and ages", () => {
  const state = createInboxTuiState(threads(), { seen: { [THREAD]: T0 + 600 }, news: ["t-quiet"] });
  assertGoldenSet("inbox-list", draw(state, 12));
});

test("golden: thread detail with messages, new markers and numbered attachments", () => {
  assertGoldenSet("inbox-thread", draw(openedState(), 40));
  const text = draw(openedState(), 40)(80, plainPaint).join("\n");
  assert.match(text, /owner \(human\)/);
  assert.match(text, /unknown \(agent\)/, "an agent named owner is not the owner");
  assert.equal((text.match(/\(human\)/g) ?? []).length, 1, "only the verified human message says human");
  assert.ok(!text.includes("\x1b"), "no escape sequence from peer text");
  assert.match(text, /\[1\] Parser change report/);
  assert.match(text, /\[3\] Ship it\?/);
});

test("golden: thread detail while loading, after a failure, and with an attachment warning", () => {
  const loading = key(createInboxTuiState(threads()), "Enter").state;
  assertGoldenSet("inbox-thread-loading", draw(loading, 12));
  const failed = reduceInboxTui(loading, { type: "ThreadLoadFailed", threadId: THREAD, token: tok(loading, THREAD), error: "GET /api/threads/x/messages failed: 503" }).state;
  assertGoldenSet("inbox-thread-failed", draw(failed, 12));
  const warned = reduceInboxTui(loading, { type: "ThreadLoaded", threadId: THREAD, token: tok(loading, THREAD), messages: [], attachments: attachments.slice(0, 1),
    warning: "Could not read the details of 1 attachment: 404" }).state;
  const text = draw(warned, 14)(80, plainPaint).join("\n");
  assert.match(text, /No messages yet\./);
  assert.match(text, /Could not read the details of 1 attachment: 404/);
});

test("a number key opens the attachment; golden views for a document, a gallery and a form", () => {
  let state = openedState();
  const none = key(state, "7");
  assert.deepEqual(none.effects, []);
  assert.match(none.state.statusMessage, /No attachment 7/);

  for (const [n, id, name] of [["1", REPORT, "markdown"], ["2", GALLERY, "gallery"], ["3", FORM, "form"]]) {
    const res = key(state, n);
    assert.deepEqual(res.state.viewState, { view: "AttachmentDetail", threadId: THREAD, artifactId: id, scrollOffset: 0 });
    assert.deepEqual(res.effects, [{ type: "LoadArtifact", artifactId: id, token: tok(res.state, id, "artifactData") }]);
    if (n === "1") assertGoldenSet("inbox-attachment-loading", draw(res.state, 10));
    const loaded = reduceInboxTui(res.state, { type: "ArtifactLoaded", artifactId: id, token: tok(res.state, id, "artifactData"), read: reads[id] }).state;
    assertGoldenSet(`inbox-attachment-${name}`, draw(loaded, 20));
    const back = key(loaded, "Escape").state;
    assert.deepEqual(back.viewState, { view: "ThreadDetail", threadId: THREAD, scrollOffset: 0 });
  }
  const opened = key(state, "1").state;
  const failed = reduceInboxTui(opened, { type: "ArtifactLoadFailed", artifactId: REPORT, token: tok(opened, REPORT, "artifactData"), error: "artifact not found" }).state;
  assert.match(draw(failed, 10)(80, plainPaint).join("\n"), /Could not read it: artifact not found/);
});

test("the frame fills every row to the full width, so the transcript does not show through", () => {
  for (const paint of [colorPaint, plainPaint]) {
    for (const width of [40, 80, 121]) {
      const inner = renderInboxTui(openedState(), width - 4, 20, { paint, now: NOW, timeZone: "UTC", lookup });
      const framed = frameLines(inner, width, paint, "Postbox inbox");
      assert.equal(framed.length, inner.length + 2);
      for (const line of framed) assert.equal(visibleWidth(line), width, JSON.stringify(line));
    }
  }
  assertGoldenSet("inbox-frame", (width, paint) =>
    frameLines(renderInboxTui(openedState(), width - 4, 16, { paint, now: NOW, timeZone: "UTC", lookup }), width, paint, "Postbox inbox"));
});

function fakeClient(calls, opts = {}) {
  return {
    async listThreads() { calls.push(["list"]); return threads(); },
    async sendCommand(id, cmd) { calls.push(["cmd", id, cmd]); return {}; },
    async postMessage(id, msg) { calls.push(["msg", id, msg]); return {}; },
    async listMessages(id) { calls.push(["messages", id]); return messages; },
    async listThreadArtifacts(id) { calls.push(["artifacts", id]); return attachments.map(({ id: aid, title, kind, rev }) => ({ id: aid, title, kind, current_rev: rev, thread_id: id })); },
    async getArtifact(id) {
      calls.push(["artifact", id]);
      if (opts.failDetail === id) throw new Error("detail unavailable");
      const a = attachments.find((x) => x.id === id);
      return { artifact: { id, kind: a.kind, title: a.title, current_rev: 1, thread_id: THREAD },
        revision: { rev: 1, title: a.title, body_text: a.kind === "markdown" ? "# Parser change" : "", payload: a.kind === "gallery" ? { items: a.items } : a.kind === "form" ? { fields: [{}, {}] } : null } };
    },
    async getArtifactAnswers() { return { answers: [] }; },
  };
}

const settle = async () => {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
};

test("the overlay is framed, loads messages and attachments, reads one, and refreshes on new events", async () => {
  const calls = [];
  let listener = null;
  const seen = new Map([[THREAD, T0 + 600]]);
  const news = new Set(["t-quiet"]);
  let renders = 0;
  await openInboxOverlay({
    custom(factory, opts) {
      assert.equal(opts.overlay, true);
      assert.deepEqual(opts.overlayOptions, { width: "90%", minWidth: 40, maxHeight: "85%", anchor: "center" });
      return new Promise((resolve, reject) => {
        const tui = { terminal: { rows: 30 }, requestRender() { renders += 1; } };
        const comp = factory(tui, undefined, {}, () => resolve());
        void (async () => {
          const first = comp.render(100);
          assert.ok(first.length <= 24, `${first.length} rows`);
          for (const line of first) assert.equal(visibleWidth(line), 100);
          assert.match(first[0], /Postbox inbox/);
          assert.match(plain(first), /● parser-change/);
          comp.handleInput("\r");
          await settle();
          assert.equal(seen.get(THREAD), T0 + 3000);
          const detail = plain(comp.render(100));
          assert.match(detail, /Keep the column number/);
          comp.handleInput("g");
          const top = plain(comp.render(100));
          assert.match(top, /\[2\] Inbox row screenshots/);
          assert.match(top, /Could not read the details of 1 attachment: detail unavailable/);
          comp.handleInput("1");
          await settle();
          assert.match(plain(comp.render(100)), /Parser change/);
          comp.handleInput("\x1b");
          // A new event on the open thread reloads it.
          const before = calls.filter((c) => c[0] === "messages").length;
          listener(THREAD);
          await settle();
          assert.ok(calls.filter((c) => c[0] === "messages").length > before);
          comp.handleInput("\x1b");
          comp.handleInput("q");
        })().catch(reject);
      });
    },
  }, fakeClient(calls, { failDetail: FORM }), {
    seen, news, directory: lookup, attachmentsDir: `${process.cwd()}/target/test-tmp/inbox-attachments`,
    onEvent(fn) { listener = fn; return () => { listener = null; }; },
  });
  assert.ok(renders > 0);
  assert.equal(listener, null, "closing stops the event listener");
  assert.equal(news.has("t-quiet"), true);
  assert.ok(calls.some((c) => c[0] === "artifacts" && c[1] === THREAD));
});

test("a failed refresh after an event is reported, not dropped", async () => {
  const calls = [];
  let listener = null;
  const client = fakeClient(calls);
  let frame = "";
  await openInboxOverlay({
    custom(factory) {
      return new Promise((resolve, reject) => {
        const comp = factory({ terminal: { rows: 20 }, requestRender() {} }, undefined, {}, () => resolve());
        void (async () => {
          client.listThreads = async () => { throw new Error("hub offline"); };
          listener("t-quiet");
          await settle();
          frame = plain(comp.render(90));
          comp.handleInput("q");
        })().catch(reject);
      });
    },
  }, client, { onEvent(fn) { listener = fn; return () => {}; } });
  assert.match(frame, /Could not refresh: hub offline/);
});

test("property check: random keys with loaded data keep the closed view set and the bounds", () => {
  const validViews = new Set(["BucketList", "ThreadDetail", "ComposeReply", "SnoozePicker", "AttachmentDetail"]);
  const keys = ["j", "k", "Tab", "1", "2", "3", "9", "Enter", "R", "c", "s", "e", "r", "a", "Backspace", "Escape", "q"];
  let state = openedState();
  let seed = 7;
  const nextInt = (max) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % max; };
  const seenViews = new Set();
  for (let i = 0; i < 400; i += 1) {
    const k = keys[nextInt(keys.length)];
    const res = key(state, k);
    state = res.state;
    for (const e of res.effects) {
      if (e.type === "LoadThread") state = reduceInboxTui(state, { type: "ThreadLoaded", threadId: e.threadId, token: e.token, messages, attachments }).state;
      if (e.type === "LoadArtifact") state = reduceInboxTui(state, { type: "ArtifactLoaded", artifactId: e.artifactId, token: e.token, read: reads[e.artifactId] }).state;
    }
    seenViews.add(state.viewState.view);
    assert.ok(validViews.has(state.viewState.view));
    for (const [w, h] of [[32, 8], [80, 24]]) {
      const lines = renderInboxTui(state, w, h, { paint: colorPaint, now: NOW, timeZone: "UTC", lookup });
      assert.ok(lines.length <= h);
      for (const line of lines) assert.ok(visibleWidth(line) <= w, `${visibleWidth(line)} > ${w}: ${JSON.stringify(line)}`);
    }
  }
  assert.ok(seenViews.has("AttachmentDetail"), "the walk reached an attachment");
});

test("the overlay shows the first of 240 messages and opens attachment 12 by number", async () => {
  const client = fakeClient([]);
  client.listMessages = async () => Array.from({ length: 240 }, (_, i) => ({ ...messages[0], body: "Entry " + (i + 1) + "." }));
  client.listThreadArtifacts = async () => Array.from({ length: 12 }, (_, i) => ({ id: "a" + i, title: "File " + i, kind: "markdown" }));
  client.getArtifact = async id => ({ artifact: { id, title: "File " + id.slice(1), kind: "markdown" }, revision: { rev: 1, body_text: "Contents of " + id } });
  await openInboxOverlay({
    async custom(factory) {
      const comp = factory({ requestRender() {} }, undefined, {}, () => {});
      comp.handleInput("\r");
      await settle();
      comp.render(100);
      comp.handleInput("g");
      const text = plain(comp.render(100));
      assert.match(text, /\[12\] File 11/);
      assert.match(text, /Entry 1\./);
      comp.handleInput("G");
      assert.match(plain(comp.render(100)), /Entry 240\./);
      for (const k of ["#", "1", "1", "Backspace", "2", "Enter"]) comp.handleInput(k);
      await settle();
      assert.match(plain(comp.render(100)), /Contents of a11/);
      for (const k of ["q", "q", "q"]) comp.handleInput(k);
      comp.dispose();
    },
  }, client, { height: 40, attachmentsDir: process.cwd() + "/target/test-tmp/inbox-attachments" });
});

test("opening a long thread on a short screen shows its first new message; the offset never passes the end", async () => {
  const calls = [];
  const frames = [];
  await openInboxOverlay({
    custom(factory) {
      return new Promise((resolve, reject) => {
        const comp = factory({ terminal: { rows: 14 }, requestRender() {} }, undefined, {}, () => resolve());
        void (async () => {
          comp.handleInput("\r");
          await settle();
          frames.push(plain(comp.render(90)));
          for (let i = 0; i < 50; i += 1) comp.handleInput("j");
          comp.render(90);
          comp.handleInput("k");
          frames.push(plain(comp.render(90)));
          comp.handleInput(normalizeTerminalKey("\x1b[5~"));
          comp.handleInput("g");
          frames.push(plain(comp.render(90)));
          comp.handleInput("q");
          comp.handleInput("q");
        })().catch(reject);
      });
    },
  }, fakeClient(calls), { seen: new Map([[THREAD, T0 + 600]]), lookup, attachmentsDir: `${process.cwd()}/target/test-tmp/inbox-attachments` });
  assert.match(frames[0], /owner \(human\) +new/, "the first new message is on screen");
  assert.doesNotMatch(frames[0], /\[1\] Parser/, "the attachments are above it");
  assert.match(frames[1], /unknown \(agent\) {2}handoff/, "one step up from the end, not fifty");
  assert.doesNotMatch(frames[1], /approve it/);
  assert.match(frames[2], /\[1\] Parser change report/, "g goes back to the top");
});

test("the inbox feed keeps bounded news, tells open overlays, and reports a listener that throws", () => {
  const errors = [];
  const feed = createInboxFeed({ limit: 3, onError: (err) => errors.push(err.message) });
  const heard = [];
  const stop = feed.onEvent((id) => heard.push(id));
  feed.onEvent(() => { throw new Error("listener broke"); });
  for (const id of ["a", "b", "c", "d", "b"]) feed.notify(id);
  feed.notify("");
  feed.notify(42);
  assert.deepEqual([...feed.news], ["c", "d", "b"], "oldest news drops first; a repeat moves to the end");
  assert.deepEqual(heard, ["a", "b", "c", "d", "b"]);
  assert.equal(errors.length, 5);
  stop();
  feed.notify("e");
  assert.equal(heard.length, 5, "a stopped listener hears nothing");
  for (const id of ["x1", "x2", "x3", "x4"]) feed.markSeen(id, 10);
  assert.equal(feed.seen.size, 3);
  assert.equal(feed.seen.has("x1"), false);
});

test("fill keeps one height in every view; a canonical target shows as its peer address", () => {
  const list = createInboxTuiState(threads());
  const lines = renderInboxTui(list, 80, 20, { now: NOW, timeZone: "UTC", lookup, fill: true });
  assert.equal(lines.length, 20);
  assert.match(lines.at(-1), /q close/, "the keys stay on the last row");
  assert.ok(renderInboxTui(list, 80, 20, { now: NOW, timeZone: "UTC", lookup }).length < 20, "without fill the list is short");
  const t = threads();
  t[1] = { ...t[1], record: { state: { phase: "waiting_agent", target: { agent: "pi-tui-test::pi-tui@lab" } }, approval: {} } };
  let state = createInboxTuiState(t);
  state = key(key(state, "j").state, "Enter").state;
  const text = renderInboxTui(state, 80, 10, { now: NOW, timeZone: "UTC", lookup }).join("\n");
  assert.match(text, /for pi-tui@lab/);
  assert.doesNotMatch(text, /pi-tui-test::/);
});

/** The thread view with `count` of the fixture attachments. */
function openedWith(count) {
  let state = createInboxTuiState(threads(), { seen: { [THREAD]: T0 + 600 } });
  state = key(state, "Enter").state;
  return reduceInboxTui(state, { type: "ThreadLoaded", threadId: THREAD, token: tok(state, THREAD), messages, attachments: attachments.slice(0, count) }).state;
}

test("the thread footer offers attachment keys only when there are attachments, with the right count", () => {
  const footer = (state, width = 120) => plain(renderInboxTui(state, width, 30, { now: NOW, timeZone: "UTC", lookup })).split("\n").at(-1);
  assert.doesNotMatch(footer(openedWith(0)), /attachment|1-9/);
  assert.match(footer(openedWith(1)), /\b1 attachment\b/);
  assert.doesNotMatch(footer(openedWith(1)), /1-1|attachments/);
  assert.match(footer(openedWith(3)), /\b1-3 attachments\b/);
  // While the thread loads, nothing is known about attachments yet.
  const loading = key(createInboxTuiState(threads()), "Enter").state;
  assert.doesNotMatch(footer(loading), /attachment/);
  assertGoldenSet("inbox-footer-no-attachments", draw(openedWith(0), 16));
  assertGoldenSet("inbox-footer-one-attachment", draw(openedWith(1), 16));
});
