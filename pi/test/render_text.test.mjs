import test from "node:test";
import assert from "node:assert/strict";

import {
  createPaint,
  firstPlainLine,
  formatBytes,
  markdownLines,
  renderSegs,
  renderSplit,
  sanitizeText,
  shortId,
  stripMarkdownLine,
  textWidth,
  truncateText,
  visibleWidth,
  wrapSegs,
  agentName,
  displayPath,
} from "../src/render_text.mjs";

const plain = createPaint(undefined, { noColor: true });
const draw = (lines, width) => lines.map((l) => renderSegs(l, width, plain));

test("sanitizeText drops escape sequences, controls, bidi overrides and tabs", () => {
  const hostile = "a\x1b[31mred\x1b[0m\tb\r\nc\u202e\u0007\x1b]8;;http://evil\x1b\\x\x1b]8;;\x1b\\ \u0301y\u009b2J";
  assert.equal(sanitizeText(hostile), "ared  b\ncx y2J");
  assert.equal(sanitizeText(42), "");
});

test("widths are an upper bound: wide and emoji characters count two columns", () => {
  assert.equal(textWidth("ab"), 2);
  assert.equal(textWidth("中文"), 4);
  assert.equal(textWidth("😀"), 2);
  assert.equal(textWidth("☕"), 2);
  assert.equal(textWidth("é"), 1);
  assert.equal(visibleWidth("\x1b[31mab\x1b[0m"), 2);
  assert.equal(truncateText("hello world", 8), "hello w…");
  assert.equal(truncateText("中文中文", 5), "中文…");
});

test("wrapSegs breaks at words, hard-breaks long words and keeps prefixes", () => {
  const lines = wrapSegs([{ text: "the quick brown fox jumps" }], 10, { first: [{ text: "- " }], rest: [{ text: "  " }] });
  assert.deepEqual(draw(lines, 10), ["- the", "  quick", "  brown", "  fox", "  jumps"]);
  const long = wrapSegs([{ text: "abcdefghijklmnop" }], 6);
  assert.deepEqual(draw(long, 6), ["abcdef", "ghijkl", "mnop"]);
});

test("markdownLines renders headings, lists, quotes, code and links as plain lines", () => {
  const body = "# Title\n\n- one **two** `x`\n2. next\n> quote\n```\ncode line\n```\n[docs](https://example.org/d) end\n---";
  assert.deepEqual(draw(markdownLines(body, 40), 40), [
    "Title",
    "",
    "• one two x",
    "2. next",
    "│ quote",
    "  code line",
    "docs (https://example.org/d) end",
    "────────────────────────",
  ]);
});

test("renderSegs and renderSplit never exceed the width", () => {
  const segs = [{ text: "a long header line " }, { text: "中文😀 tail" }];
  for (let w = 1; w <= 40; w += 1) {
    assert.ok(visibleWidth(renderSegs(segs, w, plain)) <= w, `segs at ${w}`);
    assert.ok(visibleWidth(renderSplit(segs, [{ text: "20:51" }], w, plain)) <= w, `split at ${w}`);
  }
  assert.equal(renderSplit([{ text: "left" }], [{ text: "right" }], 20, plain), "left           right");
});

test("hostile bodies stay linear and within width", () => {
  const deep = ">".repeat(5000) + " x\n" + "- ".repeat(3000) + "y";
  const lines = draw(markdownLines(sanitizeText(deep), 30), 30);
  assert.ok(lines.every((l) => visibleWidth(l) <= 30));
});

test("small formatters", () => {
  assert.equal(shortId("01a281e7-81bd-7225-b100-2cacbabd7312"), "01a281e7…7312");
  assert.equal(shortId("thr-1"), "thr-1");
  assert.equal(formatBytes(812), "812 B");
  assert.equal(formatBytes(1300), "1.3 KB");
});

test("displayPath shows the home folder as ~ only at a folder boundary", () => {
  assert.equal(displayPath("/home/ana/.cache/postbox/a.md", "/home/ana"), "~/.cache/postbox/a.md");
  assert.equal(displayPath("/home/ana", "/home/ana"), "~");
  assert.equal(displayPath("/home/anabel/x", "/home/ana"), "/home/anabel/x");
  assert.equal(displayPath("/srv/x", "/"), "/srv/x");
  assert.equal(displayPath("/a/\x1b[31mb", "/home/ana"), "/a/b");
});

test("agentName never lets an agent read as the owner", () => {
  assert.equal(agentName("reviewer-bot"), "reviewer-bot");
  assert.equal(agentName("Owner"), "unknown");
  assert.equal(agentName("human"), "unknown");
  assert.equal(agentName(""), "unknown");
  assert.equal(agentName(undefined), "unknown");
});

test("stripMarkdownLine and firstPlainLine remove Markdown syntax without breaking code or identifiers", () => {
  assert.equal(stripMarkdownLine("# Test report"), "Test report");
  assert.equal(stripMarkdownLine("### Section title ###"), "Section title");
  assert.equal(stripMarkdownLine("> ## Quoted **heading**"), "Quoted heading");
  assert.equal(stripMarkdownLine("**bold**, *italic*, ***both***, __u__, _i_, ~~old~~"), "bold, italic, both, u, i, old");
  assert.equal(stripMarkdownLine("Use `foo_bar` and ``a * b`` here"), "Use foo_bar and a * b here");
  assert.equal(stripMarkdownLine("See [example page](https://example.org/r) and ![chart](https://example.org/c.png)"), "See example page and chart");
  assert.equal(stripMarkdownLine("Check [**`Parser`**](https://example.org/p)"), "Check Parser");
  assert.equal(stripMarkdownLine("Keep thread_id and message_id and 2 * 3 * 4"), "Keep thread_id and message_id and 2 * 3 * 4");
  assert.equal(stripMarkdownLine("`[literal](https://example.org)`"), "[literal](https://example.org)");
  assert.equal(firstPlainLine("\n\n```js\nconst x = 1;\n```"), "const x = 1;");
  assert.equal(firstPlainLine("---\n\n# Heading\nBody"), "Heading");
  assert.equal(stripMarkdownLine("*".repeat(20_000)).length <= 4_000, true);
});
