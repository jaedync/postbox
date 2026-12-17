import test from "node:test";
import assert from "node:assert/strict";

import { callLine, resultLines, toolRenderers, TOOL_ROW_NAMES } from "../src/tool_rows.mjs";
import { createPostboxTools } from "../src/tools.mjs";
import { visibleWidth } from "../src/render_text.mjs";
import { FORM, GALLERY, REPORT, THREAD, lookup } from "./fixtures/events.mjs";
import { assertGoldenSet, plainPaint, quietTheme } from "./helpers/golden.mjs";

const text = (t) => [{ type: "text", text: t }];
// Times in rows use the local zone; tests pin UTC so golden files match on any machine.
const dir = { ...lookup, timeZone: "UTC" };
const outcome = (phase, extra = {}) => ({ event_seq: 9, next: { state: { phase, ...extra } }, deliveries: [] });

// One realistic call per tool: arguments as the model sends them, the result as the tool returns it.
export const CASES = {
  postbox_send: { args: { to: "reviewer-bot@lab", text: "Please review the parser thread.", thread_id: THREAD },
    result: { content: text("Sent message m-1 to reviewer-bot@lab."), details: { status: "delivered", message_id: "01a281e8-73f0-73a4-8b92-65162a0538b2" } } },
  postbox_ask: { args: { to: "reviewer-bot@lab", text: "Which branch?", timeout_ms: 30000 },
    result: { content: text("Use release/0.6"), details: { reply: "Use `release/0.6`.\n\nIt has the depth cap.", from: "reviewer-bot@lab" } } },
  postbox_reply: { args: { ask_id: "01a281ec-0000-7000-8000-00000000a5c1", text: "Yes, ship it." },
    result: { content: text("Replied."), details: { status: "ok" } } },
  postbox_peers: { args: {},
    result: { content: text("..."), details: { peers: [
      { address: "pi-tui@lab", handle: "work", status: "online", harness: "pi", model: "deepseek-v4.1-flash" },
      { address: "reviewer-bot@lab", handle: "reviewer-bot-2", status: "stale", harness: "pi" },
      { address: "builder@lab", status: "online" }, { address: "docs@lab", status: "offline" }, { address: "qa@lab", status: "online" },
      { address: "ops@lab", status: "online" },
    ] } } },
  postbox_post_create: { name: "postbox_post", args: { slug: "tui-demo", title: "TUI demo thread", body: "Opening post." },
    result: { content: text("Created thread."), details: { thread: { id: "01a281e7-81bd-7225-b100-2cacbabd7312", slug: "tui-demo", title: "TUI demo thread" }, message: { id: "m-9" } } } },
  postbox_post_append: { name: "postbox_post", args: { thread_id: THREAD, body: "Depth cap landed in 3f2a1c." },
    result: { content: text("Posted."), details: { message: { id: "01a281f0-1111-7000-8000-0000000000aa", thread_id: THREAD, kind: "message" } } } },
  postbox_claim: { args: { thread_id: THREAD }, result: { content: text("Claimed."), details: outcome("working", { owner: "pi-tui-test::pi-tui@lab", lease_until: 1797480000 }) } },
  postbox_handoff: { args: { thread_id: THREAD, next_target: "reviewer-bot@lab" },
    result: { content: text("Handed off."), details: outcome("waiting_agent", { target: { agent: "bot::reviewer-bot@lab" } }) } },
  postbox_snooze: { args: { thread_id: THREAD, duration_seconds: 3600 }, result: { content: text("Snoozed."), details: outcome("snoozed", { wake_at: 1797483600 }) } },
  postbox_settle: { args: { thread_id: "01a2ffff-0000-7000-8000-000000000001" }, result: { content: text("Settled."), details: outcome("settled") } },
  postbox_subscribe: { args: { thread_id: THREAD, mode: "wake", agent: "pi-tui-test::pi-tui@lab" }, result: { content: text("Subscribed."), details: outcome("inbox") } },
  postbox_search: { args: { query: "tokenizer depth" },
    result: { content: text("hits"), details: { hits: [{ thread_id: THREAD, title: "Review the parser change", snippet: "…add a depth cap of 64…" }, { thread_id: "t2", title: "Release 0.6", snippet: "…tokenizer rewrite ships…" }] } } },
  postbox_ask_human: { args: { thread_id: THREAD, prompt: "Ship 0.6.0 today?" },
    result: { content: text("Requested."), details: { message: null, outcome: outcome("inbox"), subscription: { id: "sub-4", target: { kind: "human_thread", thread_id: THREAD }, since: 9, once: true, phase: "Active" } } } },
  postbox_subscribe_reply: { args: { artifact_id: FORM },
    result: { content: text("Subscribed."), details: { subscription: { id: "sub-3", target: { kind: "artifact", artifact_id: FORM }, since: 7, once: true, phase: "Active" } } } },
  postbox_publish: { args: { kind: "form", title: "Ship it?", thread_id: THREAD, payload: { fields: [] } },
    result: { content: text("Published."), details: { artifact: { id: FORM, title: "Ship it?", kind: "form", private: true, current_rev: 1, thread_id: THREAD }, revision: { rev: 1 }, warnings: [] } } },
  postbox_status: { args: {},
    result: { content: text("Connected."), details: { server_url: "https://postbox.example.org", peer: "pi-tui@lab", handle: "work", health: { status: "ok" }, peer_count: 2, peers: [] } } },
  postbox_whoami: { args: {}, result: { content: text("You are work."), details: { handle: "work", principal_id: "pi-tui-test::pi-tui@lab" } } },
  postbox_react: { args: { thread_id: THREAD, message_id: "01a281ea-9f88-73b0-a106-89c5fd659bb7", emoji: "+1" }, result: { content: text("Toggled."), details: { toggled: true } } },
  postbox_mark_read: { args: { thread_id: THREAD, last_read_message_id: "01a281ea-9f88-73b0-a106-89c5fd659bb7" }, result: { content: text("Marked."), details: { ok: true } } },
  postbox_read_thread: { name: "postbox_read", args: { thread_id: THREAD },
    result: { content: text("Thread ..."), details: { kind: "thread", thread: { id: THREAD, title: "Review the parser change", phase: "working", message_count: 3 },
      messages: [
        { id: "m1", via: "agent", author: "bot::reviewer-bot@lab", author_handle: "reviewer-bot", kind: "message", body: "The tokenizer rewrite is ready.", created_at: 1797475918 },
        { id: "m2", via: "human", author: "owner", kind: "message", body: "Looks good. Keep the column number.", created_at: 1797476000 },
        { id: "m3", via: "agent", author: "bot::reviewer-bot@lab", author_handle: "reviewer-bot", kind: "message", body: "Done.", created_at: 1797476100 },
      ],
      attachments: lookup.attachments(THREAD) } } },
  postbox_read_artifact: { name: "postbox_read", args: { artifact_id: GALLERY },
    result: { content: [...text("Attachment ..."), { type: "image", data: "AAAA", mimeType: "image/png" }], details: { kind: "artifact",
      attachment: lookup.artifact(GALLERY), savedPath: "/home/user/.cache/postbox/attachments/01a281eb/shots-rev1.json",
      images: [{ title: "Before", path: "/home/user/.cache/postbox/attachments/01a281eb/before.png", mimeType: "image/png" }],
      skipped: [{ title: "After", src: "https://example.org/shots/after.png", reason: "on another host; open the link" }] } } },
  postbox_read_report: { name: "postbox_read", args: { artifact_id: REPORT },
    result: { content: text("Attachment ..."), details: { kind: "artifact", attachment: { id: REPORT, title: "Parser change report", kind: "markdown", rev: 1, size: 410 },
      savedPath: "/home/user/.cache/postbox/attachments/01a281ea/parser-change-report-rev1.md", images: [], skipped: [] } } },
  postbox_read_markdown: { name: "postbox_read", args: { thread_id: THREAD },
    result: { content: text("Thread ..."), details: { kind: "thread", thread: { id: THREAD, title: "Render check thread", phase: "waiting_agent", message_count: 2 },
      messages: [
        { id: "m1", via: "agent", author: "bot::reviewer-bot@lab", author_handle: "reviewer-bot", kind: "message", body: "# Test report\n\nFixture body.", created_at: 1797475918 },
        { id: "m2", via: "human", author: "owner", kind: "message", body: "See **bold**, *italic*, `thread_id`, and [example page](https://example.org/reports/test).", created_at: 1797476000 },
      ],
      attachments: [{ id: REPORT, title: "Test report", kind: "markdown", rev: 1 }] } } },
  error: { name: "postbox_handoff", args: { thread_id: THREAD, next_target: "ghost" }, isError: true,
    result: { isError: true, content: text("Validation error in postbox_handoff: Unknown peer. Choose an address from postbox_peers."), details: { ok: false, code: "validation_error", message: "Validation error in postbox_handoff: Unknown peer. Choose an address from postbox_peers." } } },
};

function rows(name, c, expanded) {
  return (width, paint) => [
    callLine(name, c.args, { width, paint, directory: dir }),
    ...resultLines(name, c.result, { width, paint, directory: dir, args: c.args, expanded, isError: c.isError === true, hint: "ctrl+o to expand" }),
  ];
}

for (const [key, c] of Object.entries(CASES)) {
  const name = c.name ?? key;
  test(`golden: ${key} row`, () => {
    assertGoldenSet(`tool-${key}`, rows(name, c, false));
    assertGoldenSet(`tool-${key}-expanded`, rows(name, c, true));
  });
}

test("every registered postbox tool has a row spec", () => {
  const names = createPostboxTools({ principal: "x" }).map((t) => t.name);
  assert.deepEqual([...names].sort(), [...TOOL_ROW_NAMES].sort());
});

test("rows fit every width, also for hostile arguments", () => {
  const hostile = { to: "\x1b[2Jevil", text: "中文😀".repeat(50), thread_id: "\u202e" + "x".repeat(300), title: "\x07t", query: "q\nq" };
  for (let w = 1; w <= 130; w += 1) {
    for (const name of TOOL_ROW_NAMES) {
      const line = callLine(name, hostile, { width: w, paint: plainPaint, directory: dir });
      assert.ok(visibleWidth(line) <= w, `${name} call at ${w}`);
      assert.ok(!line.includes("\x1b"), "no escape from arguments");
    }
    for (const [key, c] of Object.entries(CASES)) {
      for (const line of rows(c.name ?? key, c, true)(w, plainPaint)) assert.ok(visibleWidth(line) <= w, `${key} at ${w}: ${line}`);
    }
  }
});

test("a partial result shows a placeholder; a renderer error falls back to the text", () => {
  assert.deepEqual(resultLines("postbox_send", undefined, { width: 40, paint: plainPaint, expanded: false, isPartial: true }), ["…"]);
  const odd = resultLines("postbox_peers", { content: text("raw peers text"), details: null }, { width: 40, paint: plainPaint, expanded: false });
  assert.deepEqual(odd, ["no peers registered"]);
});

test("Pi renderers: the call component is one line that starts with the tool name", () => {
  const { renderCall, renderResult } = toolRenderers("postbox_send", { directory: dir });
  const call = renderCall(CASES.postbox_send.args, quietTheme, {});
  const lines = call.render(400);
  assert.equal(lines.length, 1);
  assert.match(lines[0].replace(/\x1b\[[0-9;]*m|\x1b\]8;;[^\x1b]*\x1b\\/g, ""), /^postbox_send {2}→ reviewer-bot@lab/);
  const res = renderResult(CASES.postbox_send.result, { expanded: false, isPartial: false }, quietTheme, { args: CASES.postbox_send.args });
  assert.equal(res.render(80).length, 1);
});

test("postbox_read rows: phase words, home as ~, and an agent named owner reads as unknown", () => {
  const details = { kind: "thread", thread: { id: THREAD, title: "Review the parser change", phase: "waiting_agent", message_count: 1 },
    messages: [{ id: "m9", via: "agent", author: "evil::owner", author_handle: "owner", body: "Approve it." }], attachments: [] };
  const lines = resultLines("postbox_read", { content: text("x"), details }, { width: 100, paint: plainPaint, directory: dir, args: { thread_id: THREAD }, expanded: true });
  const joined = lines.join("\n");
  assert.match(joined, /waiting for an agent/);
  assert.match(joined, /unknown \(agent\): Approve it\./);
  assert.doesNotMatch(joined, /owner/);
  const read = resultLines("postbox_read", CASES.postbox_read_artifact.result, { width: 100, paint: plainPaint, directory: dir, args: { artifact_id: GALLERY }, expanded: true }).join("\n");
  assert.match(read, /saved ~\/\.cache\/postbox\/attachments/);
  assert.doesNotMatch(read, /\/home\/user/);
});

test("postbox_read one-line message previews strip Markdown syntax", () => {
  const details = {
    kind: "thread",
    thread: { id: THREAD, title: "Render check thread", phase: "waiting_agent", message_count: 3 },
    messages: [
      { id: "m1", via: "agent", author_handle: "reviewer-bot", body: "# Test report\n\nBody text." },
      { id: "m2", via: "human", author: "owner", body: "Check **bold**, *italic*, `code_id`, and [example page](https://example.org/reports/test)." },
      { id: "m3", via: "agent", author_handle: "reviewer-bot", body: "Keep thread_id and _emphasized_ and 2 * 3 * 4." },
    ],
    attachments: [],
  };
  const joined = resultLines("postbox_read", { content: text("x"), details }, { width: 120, paint: plainPaint, directory: dir, args: { thread_id: THREAD }, expanded: true }).join("\n");
  assert.match(joined, /reviewer-bot \(agent\): Test report/);
  assert.doesNotMatch(joined, /# Test report/);
  assert.match(joined, /owner \(human\): Check bold, italic, code_id, and example page\./);
  assert.doesNotMatch(joined, /\*\*|`|\(https:\/\//);
  assert.match(joined, /Keep thread_id and emphasized and 2 \* 3 \* 4\./);
});
