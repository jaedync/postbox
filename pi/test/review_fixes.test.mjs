// Regression tests for the review of the Pi transcript and /inbox work.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { readArtifact, saveArtifact, MAX_IMAGE_TRIES } from "../src/attachments.mjs";
import { createDirectory, transitionEntry, MAX_ENTRIES } from "../src/directory.mjs";
import { createInboxFeed, createInboxTuiState, frameLines, reduceInboxTui, renderInboxTui } from "../src/inbox_tui.mjs";
import { eventView } from "../src/message_view.mjs";
import { agentName, charWidth, createPaint, markdownLines, renderSegs, sanitizeText, textWidth, visibleWidth, wrapSegs } from "../src/render_text.mjs";
import { resultLines } from "../src/tool_rows.mjs";
import { plainPaint } from "./helpers/golden.mjs";

const TMP = path.resolve(import.meta.dirname, "../../target/test-tmp/review-fixes");

test("unassigned code points in mark blocks are removed, so a line never passes the width", () => {
  const evil = "x" + "\u20ff".repeat(200) + "\u{1e0ff}".repeat(50);
  assert.equal(sanitizeText(evil), "x");
  const line = renderSegs([{ text: sanitizeText(evil) }], 80, createPaint(undefined, { noColor: true }));
  assert.ok(visibleWidth(line) <= 80);
  // Assigned marks after a letter take no column; the Myanmar and Arabic marks Pi gives a column count one.
  assert.equal(textWidth("e\u0301"), 1);
  assert.equal(charWidth("\u065f"), 1);
  assert.equal(charWidth("\u1031"), 1);
  assert.equal(charWidth("\t"), 3);
  // Format characters go: bidi controls, Arabic letter mark, Mongolian vowel separator, annotation marks, soft hyphen.
  assert.equal(sanitizeText("a\u061cb\u180ec\ufff9d\ufffae\ufffbf\u00adg\u202eh\u{e0041}i"), "abcdefghi");
});

// Differential check against Pi's own measure. Set PI_TUI_UTILS to pi-tui's dist/utils.js to run it.
test("every width is an upper bound of Pi's measure", { skip: !process.env.PI_TUI_UTILS && "PI_TUI_UTILS is not set" }, async () => {
  const { visibleWidth: piWidth } = await import(process.env.PI_TUI_UTILS);
  const pool = ["a", " ", "é", "e\u0301", "\u0301", "\u20ff", "\u1acf", "\u065f", "\u1031", "\u0903", "क्ष", "ำ", "中", "ｱ", "😀", "👍🏽",
    "🇺🇸", "#\u20e3", "\u200d", "\ufe0f", "\t", "\u3164", "\u115f", "\u1160", "☺", "⌚", "\u2028", "\u0e33", "\u{1f9ff}", "\u{e0001}", "\u00ad", "\u0600"];
  let seed = 11;
  const next = (n) => { seed = (seed * 1103515245 + 12345) >>> 0; return seed % n; };
  for (let i = 0; i < 3000; i += 1) {
    let raw = "";
    const len = 1 + next(12);
    for (let j = 0; j < len; j += 1) raw += pool[next(pool.length)];
    const clean = sanitizeText(raw).replace(/\n/g, " ");
    for (const width of [3, 10, 40]) {
      const line = renderSegs([{ text: clean }], width, createPaint(undefined, { noColor: true }));
      assert.ok(piWidth(line) <= width, `${JSON.stringify(raw)} at ${width}: Pi measures ${piWidth(line)}`);
    }
    assert.ok(piWidth(clean) <= textWidth(clean), `${JSON.stringify(raw)}: Pi ${piWidth(clean)} > ours ${textWidth(clean)}`);
  }
});

test("hostile Markdown renders in bounded time and size", { timeout: 10_000 }, () => {
  for (const body of ["a" + " ".repeat(200_000) + "b", "[".repeat(200_000), "x".repeat(2_000_000), "\n".repeat(200_000) + "x",
    "# a" + " ".repeat(100_000) + "x", "`a".repeat(100_000), "- ".repeat(100_000) + "x"]) {
    const lines = markdownLines(body, 80);
    assert.ok(lines.length <= 64_000 / 80 + 802, `${lines.length} lines`);
  }
  const words = wrapSegs([{ text: "y".repeat(100_000) }], 80);
  assert.equal(words.length, 1250);
  assert.ok(words.every((l) => textWidth(l.map((x) => x.text).join("")) <= 80));
  assert.match(markdownLines("z".repeat(70_000), 80).at(-1).map((x) => x.text).join(""), /6000 more characters not shown/);
});

test("the directory keeps the rows on screen: 501 threads fetch once each", async () => {
  let calls = 0;
  const dir = createDirectory({ getThread: async (id) => (calls++, { id, title: id }) });
  const ids = Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => `t${i}`);
  for (let pass = 0; pass < 5; pass += 1) {
    ids.forEach((id) => dir.thread(id));
    await new Promise((r) => setTimeout(r, 0));
  }
  assert.equal(calls, MAX_ENTRIES + 1);
});

test("news during a load makes the directory load again after it lands", async () => {
  let release;
  let lists = 0;
  const dir = createDirectory({ listThreadArtifacts: () => (lists += 1, lists === 1 ? new Promise((r) => { release = r; }) : Promise.resolve([{ id: "a2", title: "New", kind: "markdown" }])) });
  assert.equal(dir.attachments("t"), undefined);
  await new Promise((r) => setTimeout(r, 0));
  dir.touchThread("t");
  release([{ id: "a1", title: "Old", kind: "markdown" }]);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(dir.attachments("t").map((a) => a.id), ["a1"], "the old answer shows once");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(dir.attachments("t").map((a) => a.id), ["a2"], "then the next read has the new list");
  assert.equal(transitionEntry({ phase: "Loading" }, { type: "stale" }, 1).stale, true);
});

test("a failed directory fetch keeps its reason; a failed detail is marked on the attachment", async () => {
  const dir = createDirectory({
    getThread: async () => { throw new Error("503 from hub"); },
    listThreadArtifacts: async () => [{ id: "a1", title: "R", kind: "markdown" }],
    getArtifact: async () => { throw new Error("404"); },
  });
  dir.thread("t");
  dir.attachments("t");
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(dir.failure("thread", "t"), "503 from hub");
  assert.equal(dir.attachments("t")[0].detailError, "404");
});

test("a saved attachment stays in its folder whatever revision the hub sends", () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  const file = saveArtifact({ artifact: { id: "a1", kind: "markdown", title: "x", current_rev: "1/../../../../pwn" }, revision: { body_text: "hi" } }, TMP);
  assert.equal(file, path.join(TMP, "a1", "x-rev0.md"));
  const dots = saveArtifact({ artifact: { id: "..", kind: "markdown", title: "../../y" }, revision: { rev: 3, body_text: "hi" } }, TMP);
  assert.equal(path.dirname(path.dirname(dots)), TMP);
  fs.rmSync(TMP, { recursive: true, force: true });
});

test("one read tries at most MAX_IMAGE_TRIES image sources", async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  let fetches = 0;
  const items = Array.from({ length: 40 }, (_, i) => ({ id: `i${i}`, title: `I${i}`, src: `/api/x/${i}` }));
  const client = {
    getArtifact: async () => ({ artifact: { id: "g1", kind: "gallery", title: "G" }, revision: { rev: 1, payload: { items } } }),
    fetchHubBytes: async () => (fetches += 1, { bytes: Buffer.from("not an image at all") }),
  };
  const read = await readArtifact(client, "g1", { dir: TMP });
  assert.equal(fetches, MAX_IMAGE_TRIES);
  assert.equal(read.skipped.filter((s) => /sources are tried/.test(s.reason)).length, 40 - MAX_IMAGE_TRIES);
  fs.rmSync(TMP, { recursive: true, force: true });
});

test("a form whose answers fail to load says so; a 404 means no answers", async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  const base = { getArtifact: async () => ({ artifact: { id: "f1", kind: "form", title: "F" }, revision: { rev: 1, payload: { fields: [] } } }) };
  const broken = await readArtifact({ ...base, getArtifactAnswers: async () => { throw Object.assign(new Error("500 internal"), { status: 500 }); } }, "f1", { dir: TMP });
  assert.equal(broken.answersError, "500 internal");
  const none = await readArtifact({ ...base, getArtifactAnswers: async () => { throw Object.assign(new Error("not found"), { status: 404 }); } }, "f1", { dir: TMP });
  assert.equal(none.answersError, null);
  const row = resultLines("postbox_read", { content: [{ type: "text", text: "x" }], details: { kind: "artifact", attachment: broken.summary, savedPath: broken.savedPath, images: [], skipped: [], answersError: "500 internal" } },
    { width: 80, paint: plainPaint, expanded: true, args: { artifact_id: "f1" } }).join("\n");
  assert.match(row, /answers not read 500 internal/);
  fs.rmSync(TMP, { recursive: true, force: true });
});

const threads = (order) => order.map((id, i) => ({ id, slug: id, title: id, record: { state: { phase: "inbox" }, approval: {} }, created_at: 1, updated_at: 10 + i }));

test("the selection follows its thread when a refresh reorders the list", () => {
  let state = createInboxTuiState(threads(["A", "B", "C"]));
  state = reduceInboxTui(state, { type: "Key", key: "j" }).state;
  state = reduceInboxTui(state, { type: "ThreadsLoaded", threads: threads(["C", "A", "B"]) }).state;
  assert.deepEqual(reduceInboxTui(state, { type: "Key", key: "e" }).effects, [{ type: "SettleThread", threadId: "B" }]);
});

test("only the answer to the newest thread load is used", () => {
  const [T] = threads(["T"]);
  let state = createInboxTuiState([T]);
  const open = reduceInboxTui(state, { type: "Key", key: "Enter" });
  state = reduceInboxTui(open.state, { type: "Key", key: "R" }).state;
  const first = open.effects[0].token;
  const second = state.threadData.T.token;
  assert.notEqual(first, second);
  const m1 = { id: "m1", body: "one", created_at: 1 };
  const m2 = { id: "m2", body: "two", created_at: 2 };
  const late = reduceInboxTui(state, { type: "ThreadLoaded", threadId: "T", token: first, messages: [m1], attachments: [] }).state;
  assert.equal(late, state, "the older answer is ignored");
  state = reduceInboxTui(state, { type: "ThreadLoaded", threadId: "T", token: second, messages: [m1, m2], attachments: [] }).state;
  assert.equal(state.threadData.T.messages.length, 2);
  assert.equal(reduceInboxTui(state, { type: "ThreadLoaded", threadId: "T", messages: [], attachments: [] }).state, state, "no token, no change");
});

test("reply and snooze go back to where they opened from", () => {
  const [T] = threads(["T"]);
  let state = createInboxTuiState([T]);
  // From the list: Esc goes back to the list.
  let s = reduceInboxTui(state, { type: "Key", key: "r" }).state;
  assert.deepEqual(reduceInboxTui(s, { type: "Key", key: "Escape" }).state.viewState, { view: "BucketList" });
  s = reduceInboxTui(state, { type: "Key", key: "s" }).state;
  assert.deepEqual(reduceInboxTui(s, { type: "Key", key: "Escape" }).state.viewState, { view: "BucketList" });
  // From the thread: Esc goes back to the thread.
  state = reduceInboxTui(state, { type: "Key", key: "Enter" }).state;
  s = reduceInboxTui(state, { type: "Key", key: "s" }).state;
  assert.deepEqual(reduceInboxTui(s, { type: "Key", key: "Escape" }).state.viewState, { view: "ThreadDetail", threadId: "T", scrollOffset: 0 });
  s = reduceInboxTui(state, { type: "Key", key: "r" }).state;
  assert.deepEqual(reduceInboxTui(s, { type: "Key", key: "Escape" }).state.viewState, { view: "ThreadDetail", threadId: "T", scrollOffset: 0 });
});

test("news on the open thread is read: after Esc the thread is not new", () => {
  const [T] = threads(["T"]);
  let state = createInboxTuiState([T]);
  state = reduceInboxTui(state, { type: "Key", key: "Enter" }).state;
  const res = reduceInboxTui(state, { type: "ThreadsLoaded", threads: [{ ...T, updated_at: 99 }] });
  assert.deepEqual(res.effects, [{ type: "MarkSeen", threadId: "T", updatedAt: 99 }]);
  state = reduceInboxTui(res.state, { type: "Key", key: "Escape" }).state;
  assert.doesNotMatch(renderInboxTui(state, 60, 6).join("\n"), /●/);
});

test("the reply box takes any script and pasted text, not control keys", () => {
  const [T] = threads(["T"]);
  let state = reduceInboxTui(createInboxTuiState([T]), { type: "Key", key: "r" }).state;
  for (const k of ["é", "中文", "line one\nline two", "\x1b[C", "Tab", "\x07"]) state = reduceInboxTui(state, { type: "Key", key: k }).state;
  assert.equal(state.viewState.draft, "é中文line one line two");
});

test("odd hub values do not break rows: prototype names, spoofed handles, a narrow frame", () => {
  const constructorPhase = createInboxTuiState([{ id: "T", slug: "t", title: "t", record: { state: { phase: "constructor" }, approval: {} } }]);
  const opened = reduceInboxTui(constructorPhase, { type: "Key", key: "Enter" }).state;
  assert.match(renderInboxTui(opened, 60, 8).join("\n"), /constructor/);
  assert.equal(eventView({ kind: "artifact_reviewed", action: "toString", summary: "x", via: "human" }).notes[0], "toString");
  assert.equal(agentName("owner (human)"), "unknown");
  assert.equal(agentName("reviewer-bot@lab"), "reviewer-bot@lab");
  const peers = resultLines("postbox_peers", { details: { peers: [{ address: "owner", status: "online" }] } }, { width: 60, paint: plainPaint, expanded: true }).join("\n");
  assert.doesNotMatch(peers, /owner/);
  for (const w of [0, 1, 3]) assert.ok(frameLines(["abc", "de"], w, plainPaint).every((l) => visibleWidth(l) <= w));
});

test("the feed tells an open overlay once for each event", () => {
  const feed = createInboxFeed();
  const heard = [];
  feed.onEvent((id) => heard.push(id));
  feed.notify("T", 5);
  feed.notify("T", 5);
  feed.notify("T", 6);
  feed.notify("T");
  assert.deepEqual(heard, ["T", "T", "T"]);
});
