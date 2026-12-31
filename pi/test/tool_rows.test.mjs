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

// One realistic call per tool: arguments as the model sends them, the result as the tool returns it.
export const CASES = {
  message_session: { name: "message", args: { to: "reviewer-bot", text: "Please review the parser thread." },
    result: { content: text("Sent to ..."), details: { kind: "session", to: "reviewer-bot@lab", name: "reviewer-bot", message_id: "01a281ea-9f88-73b0-a106-89c5fd659bb7" } } },
  message_waits: { name: "message", args: { to: "reviewer-bto@lab", text: "Please review the parser thread." },
    result: { content: text("No session ..."), details: { kind: "session", to: "reviewer-bto@lab", name: "reviewer-bto@lab", message_id: "01a281ea-9f88-73b0-a106-89c5fd659bb7", note: "No session is registered with this name now.", warning: "waits for reviewer-bto@lab" } } },
  message_not_woken: { name: "message", args: { to: [THREAD, "reviewer-bot", "dev-9"], text: "Depth cap landed in 3f2a1c." },
    result: { content: text("Posted on ..."), details: { kind: "thread", thread_id: THREAD, warning: "not woken: dev-9", message: { id: "01a281ea-9f88-73b0-a106-89c5fd659bb7", thread_id: THREAD, notified: [{ notify_peer: "reviewer-bot@lab" }], not_woken: [{ name: "dev-9", reason: "away" }] } } } },
  message_answer: { name: "message", args: { to: "ask:01a281ea-9f88-73b0-a106-89c5fd659bb7", text: "Yes, ship it." },
    result: { content: text("The agent ..."), details: { kind: "answer", ask_id: "01a281ea-9f88-73b0-a106-89c5fd659bb7", message_id: null } } },
  message_thread: { name: "message", args: { to: [`take:${THREAD}`, "reviewer-bot"], text: "Depth cap landed in 3f2a1c." },
    result: { content: text("Posted on ..."), details: { kind: "thread", thread_id: THREAD, message: { id: "01a281ea-9f88-73b0-a106-89c5fd659bb7", thread_id: THREAD, notified: [{ notify_peer: "reviewer-bot@lab" }] } } } },
  message_channel: { name: "message", args: { to: "#infra", text: "## TUI demo thread\n\nOpening post." },
    result: { content: text("Started ..."), details: { kind: "channel", channel: "infra", thread_id: "01a281ea-690b-73b9-a622-73c04e284735", thread: { id: "01a281ea-690b-73b9-a622-73c04e284735", title: "TUI demo thread" }, message: { id: "01a281ea-9f88-73b0-a106-89c5fd659bb7" } } } },
  message_several: { name: "message", args: { to: ["reviewer-bot", "dev-7"], text: "The build is green." },
    result: { content: text("Sent ..."), details: { kind: "several", sent: [{ kind: "session", to: "reviewer-bot@lab" }, { kind: "session", to: "dev-7" }] } } },
  postbox_read_search: { name: "postbox_read", args: { search: "tokenizer depth" },
    result: { content: text("2 found."), details: { kind: "search", hits: [{ thread_id: THREAD, title: "Review the parser change", snippet: "The tokenizer rewrite is ready" }, { artifact_id: REPORT, title: "Parser change report", snippet: "Depth cap" }] } } },
  postbox_read_overview: { name: "postbox_read", args: {},
    result: { content: text("You are work."), details: { kind: "overview", handle: "work", sessions: 3, channels: ["infra"], waiting: 1 } } },
  postbox_read_channel: { name: "postbox_read", args: { what: "#infra" },
    result: { content: text("#infra: 2 threads"), details: { kind: "channel", channel: "infra", total: 2, threads: [{ id: THREAD, title: "Review the parser change" }, { id: "x", title: "TUI demo thread" }] } } },
  publish_form: { name: "publish", args: { title: "Ship it?", to: THREAD, fields: [{ label: "Go?" }] },
    result: { content: text("Asked the owner"), details: { asks: true, artifact: { id: FORM, title: "Ship it?", kind: "form", current_rev: 1, thread_id: THREAD }, revision: { rev: 1 }, publish_warnings: [] } } },
  publish_page: { name: "publish", args: { path: "out/report.html", update: REPORT },
    result: { content: text("Updated"), details: { asks: false, artifact: { id: REPORT, title: "Report", kind: "html", current_rev: 2, thread_id: null }, revision: { rev: 2 }, publish_warnings: ["a.png does not exist"] } } },
  postbox_read_thread: { name: "postbox_read", args: { what: THREAD },
    result: { content: text("Thread ..."), details: { kind: "thread", thread: { id: THREAD, title: "Review the parser change", phase: "working", message_count: 3 },
      messages: [
        { id: "m1", via: "agent", author: "bot::reviewer-bot@lab", author_handle: "reviewer-bot", kind: "message", body: "The tokenizer rewrite is ready.", created_at: 1797475918 },
        { id: "m2", via: "human", author: "owner", kind: "message", body: "Looks good. Keep the column number.", created_at: 1797476000 },
        { id: "m3", via: "agent", author: "bot::reviewer-bot@lab", author_handle: "reviewer-bot", kind: "message", body: "Done.", created_at: 1797476100 },
      ],
      attachments: lookup.attachments(THREAD) } } },
  postbox_read_artifact: { name: "postbox_read", args: { what: `https://postbox.example.org/a/${GALLERY}` },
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
  error: { name: "message", args: { to: "ghost", text: "Hello." }, isError: true,
    result: { isError: true, content: text('No session, channel or thread has the name "ghost". Names near it: host-2.'), details: { ok: false, code: "unknown_name", message: 'No session, channel or thread has the name "ghost". Names near it: host-2.' } } },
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
  assert.deepEqual(["message", ...names].sort(), [...TOOL_ROW_NAMES].sort());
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
  assert.deepEqual(resultLines("message", undefined, { width: 40, paint: plainPaint, expanded: false, isPartial: true }), ["…"]);
  const odd = resultLines("postbox_read", { content: text("raw text"), details: null }, { width: 40, paint: plainPaint, expanded: false });
  assert.deepEqual(odd, ["raw text"]);
});

test("Pi renderers: the call component is one line that starts with the tool name", () => {
  const { renderCall, renderResult } = toolRenderers("message", { directory: dir });
  const call = renderCall(CASES.message_session.args, quietTheme, {});
  const lines = call.render(400);
  assert.equal(lines.length, 1);
  assert.match(lines[0].replace(/\x1b\[[0-9;]*m|\x1b\]8;;[^\x1b]*\x1b\\/g, ""), /^message {2}→ reviewer-bot {2}/);
  const res = renderResult(CASES.message_session.result, { expanded: false, isPartial: false }, quietTheme, { args: CASES.message_session.args });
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

test("a problem of a publication is the first thing under its line", () => {
  const { args, result } = CASES.publish_form;
  const lines = resultLines("publish", { ...result, details: { ...result.details, asks: false, warning: "no answer comes by itself, in #general" } }, { width: 100, paint: plainPaint, directory: dir, args, expanded: false });
  assert.match(lines[0], /no answer comes by itself, in #general$/);
});
