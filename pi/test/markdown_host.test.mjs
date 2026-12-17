// Pi's Markdown component for message bodies and markdown attachments, with guards for peer text.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createInboxTuiState, frameLines, reduceInboxTui, renderInboxTui } from "../src/inbox_tui.mjs";
import {
  createMarkdownBudget,
  createPiMarkdown,
  isRawRow,
  markdownRows,
  piMarkdownSafe,
  PI_MARKDOWN_MAX_CHARS,
  PI_MARKDOWN_MAX_MARKERS,
} from "../src/markdown_host.mjs";
import { messageLines } from "../src/message_view.mjs";
import { onPaintProblem, visibleWidth } from "../src/render_text.mjs";
import { AT, events, lookup } from "./fixtures/events.mjs";
import { assertGoldenSet, colorPaint, plainPaint, quietTheme } from "./helpers/golden.mjs";
import { piTui, PI_TUI_VERSION } from "./helpers/pi_tui.mjs";

const NO_PI = !piTui && "no Pi install found and PI_TUI_DIR is not set";
const GOLDEN_VERSION_FILE = path.resolve(import.meta.dirname, "golden/pi-markdown.version");
const recorded = fs.existsSync(GOLDEN_VERSION_FILE) ? fs.readFileSync(GOLDEN_VERSION_FILE, "utf8").trim() : null;
// Goldens of Pi's own layout hold only for the pi-tui version that made them.
const GOLDEN_SKIP = NO_PI || (process.env.UPDATE_GOLDEN !== "1" && recorded !== PI_TUI_VERSION
  && `the Pi Markdown goldens were made with pi-tui ${recorded}; found ${PI_TUI_VERSION}; run with UPDATE_GOLDEN=1 to remake them`);

const fg = (key) => (text) => quietTheme.fg(key, text);
/** The quiet palette as Pi's markdown theme. */
const mdTheme = {
  heading: (t) => quietTheme.fg("mdHeading", quietTheme.bold(t)), link: fg("mdLink"), linkUrl: fg("mdLinkUrl"), code: fg("mdCode"),
  codeBlock: fg("mdCodeBlock"), codeBlockBorder: fg("mdCodeBlockBorder"), quote: fg("mdQuote"), quoteBorder: fg("mdQuoteBorder"),
  hr: fg("mdHr"), listBullet: fg("mdListBullet"), bold: quietTheme.bold, italic: (t) => `\x1b[3m${t}\x1b[23m`,
  strikethrough: (t) => `\x1b[9m${t}\x1b[29m`, underline: (t) => `\x1b[4m${t}\x1b[24m`,
};
const host = piTui ? createPiMarkdown({ Markdown: piTui.Markdown, getMarkdownTheme: () => mdTheme, getCapabilities: piTui.getCapabilities, setCapabilities: piTui.setCapabilities }) : null;

const REPORT_TEXT = [
  "# Parser change",
  "",
  "The tokenizer is faster. See the [full report](https://example.org/reports/parser) for the method.",
  "",
  "| Case | Before | After |",
  "|------|--------|-------|",
  "| flat | 1.2 ms | 0.9 ms |",
  "| nested | 4.8 ms | 2.1 ms |",
  "",
  "- Column numbers in errors",
  "- A depth cap of 64",
  "",
  "```js",
  "flushForum(batch);",
  "```",
].join("\n");

const fakeHost = (fn) => ({ kind: "pi", lines: fn });

test("piMarkdownSafe accepts normal Markdown and refuses what costs Pi's parser too much", () => {
  assert.equal(piMarkdownSafe(REPORT_TEXT), true);
  assert.equal(piMarkdownSafe("x".repeat(PI_MARKDOWN_MAX_CHARS + 1)), false);
  assert.equal(piMarkdownSafe("_a ".repeat(PI_MARKDOWN_MAX_MARKERS + 1)), false, "many emphasis runs in one paragraph");
  assert.equal(piMarkdownSafe(Array.from({ length: 200 }, () => "_a ".repeat(40)).join("\n\n").slice(0, 8000)), true, "the count is per paragraph");
  assert.equal(piMarkdownSafe("> ".repeat(40) + "x"), false, "deep quote nesting");
  assert.equal(piMarkdownSafe("| a | b |\n|---|---|\n" + "| 1 | 2 |\n".repeat(300)), true, "table pipes cost nothing");
});

test("markdownRows: Pi rows when safe, plain rows otherwise, one budget per layout, failures fall back and are told", () => {
  const seen = [];
  const ok = fakeHost((text, width, opts) => (seen.push([width, opts.noColor]), ["", "line one".padEnd(width), "line two".padEnd(width), "  "]));
  const rows = markdownRows("hello", 20, { host: ok, paint: colorPaint, color: "toolOutput" });
  assert.deepEqual(rows, [{ raw: "line one".padEnd(20) }, { raw: "line two".padEnd(20) }], "blank edges are dropped");
  assert.ok(rows.every(isRawRow));
  markdownRows("hello", 20, { host: ok, paint: plainPaint });
  assert.deepEqual(seen.at(-1), [20, true], "NO_COLOR reaches the host");
  assert.ok(!markdownRows("_a ".repeat(60), 20, { host: ok, paint: colorPaint }).some(isRawRow), "unsafe text uses the plain renderer");
  const budget = createMarkdownBudget(10);
  assert.ok(markdownRows("12345678", 20, { host: ok, paint: colorPaint, budget }).every(isRawRow));
  assert.ok(!markdownRows("12345678", 20, { host: ok, paint: colorPaint, budget }).some(isRawRow), "the budget is spent");
  const told = [];
  onPaintProblem((m) => told.push(m));
  try {
    const failed = markdownRows("**bold**", 20, { host: fakeHost(() => { throw new Error("boom"); }), paint: colorPaint });
    assert.ok(failed.length > 0 && !failed.some(isRawRow));
    assert.ok(told.some((m) => /Pi's Markdown component failed \(boom\)/.test(m)));
  } finally {
    onPaintProblem(null);
  }
  assert.throws(() => createPiMarkdown({}), /Markdown component/);
});

test("markdownRows strips escape and control sequences before Pi's component sees the text", () => {
  let got = null;
  const echo = fakeHost((text) => ((got = text), [text]));
  markdownRows("a \x1b]8;;https://evil.example/\x07label\x1b]8;;\x07 b \x1b[31mred\x1b[0m \x07c\r\nd", 80, { host: echo, paint: colorPaint });
  assert.equal(got, "a label b red c\nd");
});

test("Pi's component draws tables, lists and code, inside the width; links show their address", { skip: NO_PI }, () => {
  const caps = piTui.getCapabilities();
  piTui.setCapabilities({ ...caps, hyperlinks: true });
  try {
    for (const width of [40, 80, 120]) {
      for (const paint of [colorPaint, plainPaint]) {
        const rows = markdownRows(REPORT_TEXT, width, { host, paint, color: "toolOutput" });
        assert.ok(rows.every(isRawRow));
        const text = rows.map((r) => r.raw).join("\n");
        assert.doesNotMatch(text, /\| Case \|/, "no raw table pipes");
        assert.match(text, /┌|─/, "a drawn table");
        assert.match(text, /example\.org\/reports\/parser/, "the link address shows");
        assert.doesNotMatch(text, /\x1b\]8;/, "no hidden hyperlink target");
        for (const r of rows) assert.ok(piTui.visibleWidth(r.raw) <= width, `${piTui.visibleWidth(r.raw)} > ${width}`);
        if (paint === plainPaint) assert.doesNotMatch(text, /\x1b/, "NO_COLOR has no escapes");
      }
    }
    assert.equal(piTui.getCapabilities().hyperlinks, true, "the capability is restored");
  } finally {
    piTui.setCapabilities(caps);
  }
});

function reportState() {
  const T = { id: "T", slug: "parser-change", title: "Review the parser change", record: { state: { phase: "inbox" }, approval: {} }, created_at: 1, updated_at: 2 };
  let state = createInboxTuiState([T]);
  const open = reduceInboxTui(state, { type: "Key", key: "Enter" });
  state = reduceInboxTui(open.state, { type: "ThreadLoaded", threadId: "T", token: open.effects[0].token,
    messages: [{ id: "m1", via: "agent", author_handle: "reviewer-bot", created_at: AT / 1000, body: REPORT_TEXT }],
    attachments: [{ id: "R", title: "Parser change report", kind: "markdown" }] }).state;
  return state;
}

test("/inbox lays message bodies and markdown attachments out with Pi's component", { skip: NO_PI }, () => {
  let state = reportState();
  const opts = (paint) => ({ paint, now: AT + 3_600_000, timeZone: "UTC", markdown: host });
  const thread = renderInboxTui(state, 96, 40, opts(plainPaint)).join("\n");
  assert.doesNotMatch(thread, /\| Case \|/);
  assert.match(thread, /┌/);
  state = reduceInboxTui(state, { type: "Key", key: "1" }).state;
  state = reduceInboxTui(state, { type: "ArtifactLoaded", artifactId: "R", token: state.artifactData.R.token,
    read: { summary: { id: "R", title: "Parser change report", kind: "markdown" }, savedPath: "/home/user/.cache/postbox/attachments/R/report.md",
      text: REPORT_TEXT, images: [], skipped: [] } }).state;
  for (const width of [80, 120]) {
    for (const paint of [colorPaint, plainPaint]) {
      const framed = frameLines(renderInboxTui(state, width - 4, 30, opts(paint)), width, paint, "Postbox inbox");
      for (const line of framed) assert.equal(piTui.visibleWidth(line), width, JSON.stringify(line));
    }
  }
  assert.doesNotMatch(renderInboxTui(state, 96, 30, opts(plainPaint)).join("\n"), /\| Case \|/);
});

test("golden: Pi Markdown in a transcript block and in the /inbox attachment view", { skip: GOLDEN_SKIP }, () => {
  if (process.env.UPDATE_GOLDEN === "1") fs.writeFileSync(GOLDEN_VERSION_FILE, `${PI_TUI_VERSION}\n`);
  const msg = { customType: "postbox-reply", timestamp: AT, details: { events: [{ ...events.peer_message, text: REPORT_TEXT }] } };
  assertGoldenSet("pimd-message", (width, paint) => messageLines(msg, { width, expanded: true, paint, lookup, timeZone: "UTC", hint: "ctrl+o to expand", markdown: host }));
  assertGoldenSet("pimd-message-collapsed", (width, paint) => messageLines(msg, { width, expanded: false, paint, lookup, timeZone: "UTC", hint: "ctrl+o to expand", markdown: host }));
  const codeMsg = { customType: "postbox-reply", timestamp: AT, details: { events: [{ ...events.peer_message,
    text: "# Code check\n\n```js\nconst a = 1;\n\nconst b = 2;\n\nconst c = 3;\n```\n\nDone." }] } };
  assertGoldenSet("pimd-message-collapsed-code", (width, paint) => messageLines(codeMsg, { width, expanded: false, paint, lookup, timeZone: "UTC", hint: "ctrl+o to expand", markdown: host }));
  let state = reportState();
  state = reduceInboxTui(state, { type: "Key", key: "1" }).state;
  state = reduceInboxTui(state, { type: "ArtifactLoaded", artifactId: "R", token: state.artifactData.R.token,
    read: { summary: { id: "R", title: "Parser change report", kind: "markdown" }, savedPath: "/home/user/.cache/postbox/attachments/R/report.md",
      text: REPORT_TEXT, images: [], skipped: [] } }).state;
  assertGoldenSet("pimd-inbox-attachment", (width, paint) =>
    frameLines(renderInboxTui(state, width - 4, 30, { paint, now: AT, timeZone: "UTC", markdown: host }), width, paint, "Postbox inbox"));
});

test("a folded transcript block ends at a paragraph break, not inside a table", () => {
  const lines = ["Head", "", "para one", "para two", "", "┌──┐", "│a │", "└──┘", "", "tail"];
  const msg = { customType: "postbox-reply", timestamp: AT, details: { events: [{ ...events.peer_message, text: "any" }] } };
  const folded = messageLines(msg, { width: 80, expanded: false, paint: plainPaint, lookup, timeZone: "UTC", hint: "ctrl+o to expand",
    markdown: fakeHost(() => [...lines]) }).join("\n");
  assert.match(folded, /para two/);
  assert.doesNotMatch(folded, /┌/, "no half table");
  assert.match(folded, /… 6 more lines \(ctrl\+o to expand\)/);
  const short = messageLines(msg, { width: 80, expanded: false, paint: plainPaint, lookup, timeZone: "UTC", hint: "ctrl+o to expand",
    markdown: fakeHost(() => ["a", "b", "c", "d", "e", "f", "g", "h"]) }).join("\n");
  assert.match(short, /f\n.*… 2 more lines/, "no paragraph break: the usual cut");
});

test("a folded transcript block counts Pi's lines for its 'more lines' note", { skip: NO_PI }, () => {
  const msg = { customType: "postbox-reply", timestamp: AT, details: { events: [{ ...events.peer_message, text: REPORT_TEXT }] } };
  const folded = messageLines(msg, { width: 100, expanded: false, paint: plainPaint, lookup, timeZone: "UTC", hint: "ctrl+o to expand", markdown: host }).join("\n");
  assert.match(folded, /… \d+ more lines \(ctrl\+o to expand\)/);
  const expanded = messageLines(msg, { width: 100, expanded: true, paint: plainPaint, lookup, timeZone: "UTC", hint: "ctrl+o to expand", markdown: host }).join("\n");
  assert.match(expanded, /flushForum\(batch\);/);
  for (const line of expanded.split("\n")) assert.ok(visibleWidth(line) <= 100);
});

test("a folded transcript block never cuts mid-table or mid-code-fence", { skip: NO_PI }, () => {
  const fold = (text, width = 80) => {
    const msg = { customType: "postbox-reply", timestamp: AT, details: { events: [{ ...events.peer_message, text }] } };
    return messageLines(msg, { width, expanded: false, paint: plainPaint, lookup, timeZone: "UTC", hint: "ctrl+o to expand", markdown: host }).join("\n");
  };
  // Heading + blank + table: must stop after heading, never show a lone top border or half-table.
  const headTable = "# Title\n\n| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n| 5 | 6 |\n| 7 | 8 |\n";
  const fHeadTable = fold(headTable);
  assert.match(fHeadTable, /Title/);
  assert.doesNotMatch(fHeadTable, /┌|│ A/, "no cut table after heading");
  assert.match(fHeadTable, /… \d+ more lines/);

  // Intro + code fence with blank lines inside: must stop after intro, never leave an unclosed fence.
  const introCode = "Intro line.\n\n```js\nline1();\n\nline2();\n\nline3();\n```\n\nAfter.";
  const fIntroCode = fold(introCode);
  assert.match(fIntroCode, /Intro line\./);
  assert.doesNotMatch(fIntroCode, /```/, "no unclosed code fence");
  assert.match(fIntroCode, /… \d+ more lines/);

  // Table-only taller than BODY_PREVIEW: stops before the table instead of leaving a broken half-table.
  const tableOnly = "| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n| 5 | 6 |\n| 7 | 8 |\n";
  const fTableOnly = fold(tableOnly);
  assert.doesNotMatch(fTableOnly, /┌|│ A/, "no broken half-table at line 0");
  assert.match(fTableOnly, /… \d+ more lines/);

  // Code-fence-only taller than BODY_PREVIEW: stops before the fence.
  const codeOnly = "```js\na();\nb();\n\nc();\nd();\ne();\nf();\n```";
  const fCodeOnly = fold(codeOnly);
  assert.doesNotMatch(fCodeOnly, /```/, "no unclosed fence at line 0");
  assert.match(fCodeOnly, /… \d+ more lines/);

  // Short table that fits completely in BODY_PREVIEW followed by more blocks: whole table is shown.
  const shortTable = "| A | B |\n|---|---|\n| 1 | 2 |\n\nParagraph 1.\n\nParagraph 2.\n\nParagraph 3.";
  const fShortTable = fold(shortTable);
  assert.match(fShortTable, /┌[\s\S]*└/, "complete short table is shown");
});

test("piMarkdownSafe and markdownRows block exponential blockquote nesting", { skip: NO_PI }, () => {
  for (const [width, depth] of [[80, 50], [80, 64], [40, 30], [20, 9], [12, 5]]) {
    const deep = ">".repeat(depth) + "x";
    if (depth > 8) assert.equal(piMarkdownSafe(deep), false, `depth ${depth} must fail piMarkdownSafe`);
    const rows = markdownRows(deep, width, { host, paint: colorPaint });
    assert.ok(rows.length <= 8, `depth ${depth} at width ${width} produced ${rows.length} rows`);
    assert.equal(Boolean(rows[0]?.raw), false, `depth ${depth} at width ${width} must fall back to plain renderer`);
  }
});

test("narrow widths fall back to plain renderer so output never overflows width", { skip: NO_PI }, () => {
  for (const width of [1, 2, 3, 4, 5]) {
    const msg = { customType: "postbox-reply", timestamp: AT, details: { events: [{ ...events.peer_message, text: width === 5 ? "你好" : "hello world" }] } };
    for (const line of messageLines(msg, { width, expanded: true, paint: colorPaint, lookup, timeZone: "UTC", hint: "ctrl+o", markdown: host })) {
      assert.ok(piTui.visibleWidth(line) <= width, `messageLines width ${width} overflowed: ${piTui.visibleWidth(line)}`);
    }
  }
  let state = reportState();
  state = reduceInboxTui(state, { type: "Key", key: "1" }).state;
  state = reduceInboxTui(state, { type: "ArtifactLoaded", artifactId: "R", token: state.artifactData.R.token,
    read: { summary: { id: "R", title: "Report", kind: "markdown" }, savedPath: null, text: "hello world", images: [], skipped: [] } }).state;
  for (const width of [1, 2, 3]) {
    for (const line of renderInboxTui(state, width, 20, { paint: colorPaint, now: AT, timeZone: "UTC", markdown: host })) {
      assert.ok(piTui.visibleWidth(line) <= width, `renderInboxTui width ${width} overflowed: ${piTui.visibleWidth(line)}`);
    }
  }
});

test("plain-rendered collapsed code block with blank lines stops before the code block", () => {
  const codeMsg = { customType: "postbox-reply", timestamp: AT, details: { events: [{ ...events.peer_message,
    text: "# Code check\n\n```js\nconst a = 1;\n\nconst b = 2;\n\nconst c = 3;\n```\n\nDone." }] } };
  const folded = messageLines(codeMsg, { width: 80, expanded: false, paint: plainPaint, lookup, timeZone: "UTC", hint: "ctrl+o to expand" }).join("\n");
  assert.match(folded, /Code check/);
  assert.doesNotMatch(folded, /const a = 1;/, "plain collapsed preview must not cut inside code block");
  assert.match(folded, /… \d+ more lines/);
});
