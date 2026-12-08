import test from "node:test";
import assert from "node:assert/strict";

import {
  applyDiffDecision,
  formatConfirmStatement,
  formatMessageBody,
  paginateGallery,
  parseInlineTokens,
  parseMarkdownBlocks,
  renderFormArtifact,
  safeHref,
  splitMatchSegments,
  validateFormSubmission,
} from "../src/renderers.js";
import { earlierRevision, lineDiff, revisionText } from "../src/diff.js";

test("safeHref allows http, https, and relative paths, and blocks javascript/data/vbscript URLs", () => {
  assert.equal(safeHref("https://example.org/doc"), "https://example.org/doc");
  assert.equal(safeHref("http://localhost:8080/x"), "http://localhost:8080/x");
  assert.equal(safeHref("/threads/t-1"), "/threads/t-1");
  assert.equal(safeHref("javascript:alert(1)"), null);
  assert.equal(safeHref("  JaVaScRiPt:alert(1)"), null);
  assert.equal(safeHref("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(safeHref("vbscript:msgbox(1)"), null);
});

test("parseMarkdownBlocks parses headings, paragraphs, lists, tables, and fenced code safely", () => {
  const src = [
    "# Audit Summary",
    "",
    "Latency fell after WAL tuning. <script>alert('xss')</script>",
    "",
    "- First item",
    "- Second item",
    "",
    "```sql",
    "PRAGMA journal_mode = WAL;",
    "```",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    "| p95 | 4.2 ms |",
  ].join("\n");

  const blocks = parseMarkdownBlocks(src);
  assert.equal(blocks[0].type, "heading");
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[0].text, "Audit Summary");

  assert.equal(blocks[1].type, "paragraph");
  assert.ok(blocks[1].text.includes("<script>alert('xss')</script>"));

  assert.equal(blocks[2].type, "list");
  assert.deepEqual(blocks[2].items, ["First item", "Second item"]);

  assert.equal(blocks[3].type, "code");
  assert.equal(blocks[3].lang, "sql");
  assert.equal(blocks[3].text, "PRAGMA journal_mode = WAL;");

  assert.equal(blocks[4].type, "table");
  assert.deepEqual(blocks[4].headers, ["Metric", "Value"]);
  assert.deepEqual(blocks[4].rows, [["p95", "4.2 ms"]]);
});

test("parseInlineTokens treats raw HTML as literal text and neutralizes unsafe link schemes", () => {
  const tokens = parseInlineTokens(
    "Click [bad](javascript:alert(1)) or [ok](https://example.org) and `code` with <img src=x onerror=alert(1)>",
  );
  const badLink = tokens.find((t) => t.type === "link" && t.text === "bad");
  assert.equal(badLink, undefined);
  const goodLink = tokens.find((t) => t.type === "link" && t.text === "ok");
  assert.equal(goodLink.href, "https://example.org");
  const codeTok = tokens.find((t) => t.type === "code");
  assert.equal(codeTok.text, "code");
  const rawHtml = tokens.filter((t) => t.type === "text").map((t) => t.text).join("");
  assert.ok(rawHtml.includes("<img src=x onerror=alert(1)>"));
});

test("validateFormSubmission enforces required fields and explicit via: human confirmation", () => {
  const schema = {
    server_rev: 2,
    fields: [
      { id: "target", kind: "choice", label: "Deploy target", required: true, options: ["staging", "prod"] },
      { id: "confirm", kind: "confirm", label: "Confirm human approval", required: true },
    ],
  };

  const missing = validateFormSubmission(schema, { target: "staging", confirm: false });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((e) => e.field === "confirm"));

  const ok = validateFormSubmission(schema, { target: "staging", confirm: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.payload.server_rev, 2);
  assert.equal(ok.payload.human_confirmed, true);
});

test("applyDiffDecision tracks per-hunk accept/reject immutably", () => {
  const d0 = { h1: "pending", h2: "pending" };
  const d1 = applyDiffDecision(d0, "h1", "accepted");
  assert.equal(d0.h1, "pending");
  assert.equal(d1.h1, "accepted");
  assert.equal(d1.h2, "pending");
  const d2 = applyDiffDecision(d1, "h2", "rejected");
  assert.equal(d2.h2, "rejected");
});

test("paginateGallery slices items and clamps page bounds", () => {
  const items = [1, 2, 3, 4, 5, 6, 7];
  const p0 = paginateGallery(items, 0, 3);
  assert.deepEqual(p0.slice, [1, 2, 3]);
  assert.equal(p0.page, 0);
  assert.equal(p0.totalPages, 3);

  const pEnd = paginateGallery(items, 99, 3);
  assert.deepEqual(pEnd.slice, [7]);
  assert.equal(pEnd.page, 2);
});

test("formatConfirmStatement and formatMessageBody strip protocol jargon cleanly", () => {
  assert.equal(
    formatConfirmStatement("Approve release promotion as human principal (via: human)"),
    "Approve release promotion",
  );
  assert.equal(formatConfirmStatement("Approve as human principal (via: human)"), "Confirm approval");
  assert.equal(formatConfirmStatement(""), "Confirm approval");
  assert.equal(formatConfirmStatement("Approve release promotion"), "Approve release promotion");

  assert.equal(formatMessageBody("Submitted form answers (rev 2) via: human."), "Submitted response.");
  assert.equal(formatMessageBody("All 142 tests passed."), "All 142 tests passed.");
});

test("lineDiff produces unified line edits with folded unchanged context", () => {
  const oldText = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"].join("\n");
  const newText = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "X", "k"].join("\n");
  const d = lineDiff(oldText, newText, { context: 2 });
  assert.equal(d.added, 1);
  assert.equal(d.removed, 1);
  assert.equal(d.rough, false);
  assert.ok(d.rows.some((r) => r.kind === "gap" && r.count > 0));
  assert.ok(d.rows.some((r) => r.kind === "del" && r.text === "j"));
  assert.ok(d.rows.some((r) => r.kind === "add" && r.text === "X"));

  const same = lineDiff("hello\nworld", "hello\nworld");
  assert.equal(same.added, 0);
  assert.equal(same.removed, 0);
});

test("earlierRevision and revisionText resolve prior versions cleanly", () => {
  const revs = [
    { rev: 1, body_text: "first draft" },
    { rev: 2, body_text: "second draft" },
    { rev: 3, payload: { markdown: "third draft" } },
  ];
  assert.equal(earlierRevision(revs, 1), null);
  assert.equal(earlierRevision(revs, 2).rev, 1);
  assert.equal(earlierRevision(revs, 3).rev, 2);
  assert.equal(revisionText(revs[0]), "first draft");
  assert.equal(revisionText(revs[2]), "third draft");
});

test("splitMatchSegments splits text case-insensitively without HTML interpretation", () => {
  const segs = splitMatchSegments("SQLite <script>WAL</script> wal mode", "wal");
  assert.deepEqual(segs, [
    { text: "SQLite <script>", match: false },
    { text: "WAL", match: true },
    { text: "</script> ", match: false },
    { text: "wal", match: true },
    { text: " mode", match: false },
  ]);
  assert.deepEqual(splitMatchSegments("unchanged", ""), [{ text: "unchanged", match: false }]);
});

test("renderFormArtifact suppresses waiting_human delivery bar when hideWaitingHumanPill is true, keeping post-submit delivery pills", () => {
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.className = "";
      this.textContent = "";
      this.dataset = {};
      this.hidden = false;
      this.type = "";
      this.name = "";
      this.value = "";
      this.checked = false;
      this.attributes = new Map();
      this.classList = { toggle: () => {} };
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    append(...nodes) {
      for (const n of nodes) if (n) this.children.push(n);
    }
    addEventListener() {}
  }

  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => new FakeEl(tag),
  };

  try {
    const walk = (node, out = []) => {
      out.push(node);
      for (const child of node.children || []) walk(child, out);
      return out;
    };
    const formArt = {
      id: "art-form-test",
      kind: "form",
      server_rev: 1,
      fields: [{ id: "confirm", kind: "confirm", label: "Approval", required: true }],
      answers: {},
    };

    const hiddenWaiting = renderFormArtifact(formArt, {
      delivery: { stage: "waiting_human" },
      hideWaitingHumanPill: true,
    });
    assert.equal(
      walk(hiddenWaiting).some((n) => (n.className || "").includes("form-delivery-bar")),
      false,
      "hideWaitingHumanPill must suppress .form-delivery-bar for waiting_human",
    );

    const shownWaiting = renderFormArtifact(formArt, {
      delivery: { stage: "waiting_human" },
      hideWaitingHumanPill: false,
    });
    assert.equal(
      walk(shownWaiting).some((n) => (n.className || "").includes("form-delivery-bar")),
      true,
      "default renderFormArtifact must keep .form-delivery-bar for waiting_human",
    );

    const sentForm = renderFormArtifact(formArt, {
      delivery: { stage: "sent" },
      hideWaitingHumanPill: true,
    });
    const sentBar = walk(sentForm).find((n) => (n.className || "").includes("form-delivery-bar"));
    assert.ok(sentBar, "sent stage must keep .form-delivery-bar even with hideWaitingHumanPill");
    assert.equal(sentBar.children[0].textContent, "Sent, waiting for agent");

    const pickedUpForm = renderFormArtifact(formArt, {
      delivery: { stage: "picked_up", picked_up_by_handle: "release-bot" },
      hideWaitingHumanPill: true,
    });
    const pickedBar = walk(pickedUpForm).find((n) => (n.className || "").includes("form-delivery-bar"));
    assert.ok(pickedBar, "picked_up stage must keep .form-delivery-bar even with hideWaitingHumanPill");
    assert.equal(pickedBar.children[0].textContent, "Picked up by release-bot");
  } finally {
    globalThis.document = prevDoc;
  }
});
