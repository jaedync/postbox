import test from "node:test";
import assert from "node:assert/strict";

import {
  createPaint,
  formatBytes,
  markdownLines,
  renderSegs,
  renderSplit,
  sanitizeText,
  shortId,
  textWidth,
  truncateText,
  visibleWidth,
  wrapSegs,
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
