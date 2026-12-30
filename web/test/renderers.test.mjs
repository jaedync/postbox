import test from "node:test";
import assert from "node:assert/strict";
import { dropDrafts, saveDraft } from "../src/decisions.js";
import { readFileSync } from "node:fs";

import {
  applyDiffDecision,
  formatConfirmStatement,
  formatMessageBody,
  parseInlineTokens,
  parseMarkdownBlocks,
  renderFormArtifact,
  renderFormMediaList,
  renderGalleryArtifact,
  renderMarkdownFragment,
  safeHref,
  safeImageSrc,
  splitMatchSegments,
  validateFormSubmission,
} from "../src/renderers.js";
import { parseMermaid, renderMermaidSvg } from "../src/mermaid.js";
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

test("a task in a list shows a box with its state, and other text in brackets stays", () => {
  const prevDoc = globalThis.document;
  globalThis.document = createFakeDom();
  try {
    const all = walkFake(renderMarkdownFragment("- [ ] open **one**\n- [x] done\n- [X] done too\n- [link](https://example.org)\n- [ ]\n- plain"));
    const items = all.filter((n) => n.tagName === "LI").map((n) => [n.className ?? "", collectFakeText(n)]);
    assert.deepEqual(items, [
      ["md-task", "Open: open one"], ["md-task is-done", "Done: done"], ["md-task is-done", "Done: done too"],
      ["", "link"], ["", "[ ]"], ["", "plain"],
    ]);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("safeImageSrc matches the server and never enables data links", () => {
  const table = new URL("../../crates/postbox-artifacts/tests/image_sources.json", import.meta.url);
  for (const [src, allowed] of JSON.parse(readFileSync(table))) {
    assert.equal(safeImageSrc(src), allowed ? src : null, JSON.stringify(src));
    if (/^data:/i.test(src)) assert.equal(safeHref(src), null);
  }
  for (const value of [null, undefined, {}, 12]) assert.equal(safeImageSrc(value), null);
  const nearLimit = "data:image/png;base64," + "A".repeat(2 * 1024 * 1024 - 24);
  assert.ok(safeImageSrc(nearLimit) === nearLimit);
  assert.ok(safeImageSrc(nearLimit + "AAAA") === null);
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

  const missing = validateFormSubmission(schema, { target: "staging" });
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

test("renderFormArtifact leaves the delivery state to the header, and shows one box for notes", () => {
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.className = "";
      this.textContent = "";
      this.dataset = {};
      this.style = {};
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

    // The header of the thread says where the request is. The form does not say it again.
    for (const stage of ["waiting_human", "sent", "picked_up"]) {
      const form = renderFormArtifact(formArt, { delivery: { stage, picked_up_by_handle: "release-bot" } });
      assert.equal(walk(form).some((n) => (n.className || "").includes("form-delivery-bar")), false, stage);
    }

    for (const [count, hidden] of [[64_000, true], [64_001, false]]) {
      const form = renderFormArtifact({ ...formArt, editing: true, feedback: "𐀀".repeat(count) });
      const error = walk(form).find(n => n.className === "feedback-error");
      assert.equal(error.hidden, hidden, String(count));
      if (!hidden) assert.equal(error.textContent, "Remove 1 character.");
    }

    // One box for notes. The form has one at its end, and an agent often adds its own.
    const notesBoxes = (fields, more = {}) => walk(renderFormArtifact({ ...formArt, ...more, fields: [...formArt.fields, ...fields] }))
      .filter((n) => n.className === "form-feedback" && !n.hidden).length;
    const field = (id, label, required = false) => ({ id, kind: "text", label, required });
    assert.equal(notesBoxes([]), 1);
    for (const own of [
      field("notes", "Other instructions (optional)"), field("detail", "Comments or request for more detail"),
      field("q5", "Anything else?"), field("q10_other", "10. Anything else to add or keep out?"), field("tweaks", "Optional copy or layout tweaks"),
      field("q7", "Extra notes or requests"), field("q8", "5. Notes (optional)"),
    ]) assert.equal(notesBoxes([own]), 0, own.label);
    for (const specific of [
      field("topic", "Topic of the blog post"), field("hosts", "Other hosts to include"), field("more", "Extra packages"),
      field("reviewers", "Additional reviewers"), field("q2", "Release notes"), field("target_other", "Another target"), field("role", "Your role in the brother-in-law study"), field("notes", "Release notes", true),
      { ...field("notes", "Notes?"), kind: "choice", options: ["Yes", "No"] },
    ]) assert.equal(notesBoxes([specific]), 1, specific.label);
    // Text that the reader already sent in the box stays there to edit.
    assert.equal(notesBoxes([field("notes", "Notes")], { editing: true, feedback: "Use 0.5" }), 1);
    // A box that the reader empties stays while they work in it.
    const working = { ...formArt, id: "art-form-working", fields: [...formArt.fields, field("notes", "Notes")] };
    for (const [open, count] of [[true, 1], [false, 0]]) {
      saveDraft(working, {}, "", open);
      assert.equal(walk(renderFormArtifact(working)).filter((n) => n.className === "form-feedback" && !n.hidden).length, count);
    }
    dropDrafts(working.id);
    const tags = (label) => walk(renderFormArtifact({ ...formArt, fields: [field("notes", label)] })).filter((n) => n.className === "optional-label" ).length;
    assert.equal(tags("Notes") - tags("Optional notes or instructions"), 1, "the label already says optional");
  } finally {
    globalThis.document = prevDoc;
  }
});

function createFakeDom() {
  class FakeText {
    constructor(text) {
      this.nodeType = 3;
      this.textContent = String(text ?? "");
      this.children = [];
    }
  }
  class FakeEl {
    constructor(tag, ns = null) {
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this.ns = ns;
      this.children = [];
      this.className = "";
      this.textContent = "";
      this.dataset = {};
      this.style = {};
      this.hidden = false;
      this.type = "";
      this.name = "";
      this.value = "";
      this.checked = false;
      this.src = "";
      this.alt = "";
      this.href = "";
      this.poster = "";
      this.loading = "";
      this.preload = "";
      this.controls = false;
      this.playsInline = false;
      this.autoplay = false;
      this.muted = false;
      this.loop = false;
      this.start = 1;
      this.attributes = new Map();
      this.classList = { toggle: () => {} };
      this.listeners = new Map();
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "class") this.className = String(v);
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        if (n.isFragment) {
          for (const c of n.children) this.children.push(c);
        } else {
          this.children.push(n);
        }
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    addEventListener(ev, fn) {
      this.listeners.set(ev, fn);
    }
    querySelectorAll() {
      return [];
    }
    normalize() {}
    remove() {
      this.removed = true;
    }
  }
  class FakeFragment {
    constructor() {
      this.isFragment = true;
      this.children = [];
    }
    append(...nodes) {
      for (const n of nodes) if (n) this.children.push(n);
    }
  }
  const body = new FakeEl("body");
  return {
    body,
    createElement: (tag) => new FakeEl(tag),
    createElementNS: (ns, tag) => new FakeEl(tag, ns),
    createTextNode: (txt) => new FakeText(txt),
    createDocumentFragment: () => new FakeFragment(),
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

function walkFake(node, out = []) {
  if (!node) return out;
  out.push(node);
  for (const child of node.children || []) walkFake(child, out);
  return out;
}

function collectFakeText(node) {
  if (!node) return "";
  if (node.nodeType === 3) return node.textContent;
  const own = node.children.length === 0 ? node.textContent || "" : "";
  return own + node.children.map(collectFakeText).join("");
}

test("data images render in galleries, Markdown, zoom, forms and posters, not links or video sources", t => {
  const prevDoc = globalThis.document;
  globalThis.document = createFakeDom();
  t.after(() => { globalThis.document = prevDoc; });
  const png = "data:image/png;base64,iVBORw0KGgo=";
  const webp = "data:image/webp;base64,UklGRg==";
  const images = node => walkFake(node).filter(n => n.tagName === "IMG");
  const gallery = renderGalleryArtifact({ items: [{ src: webp }, { src: png }] }, {});
  assert.deepEqual(images(gallery).map(img => img.src), [webp, png]);
  const md = renderMarkdownFragment(`![One](${png})\n\nTwo: ![Two](${webp}) and [link](${png})`);
  assert.deepEqual(images(md).map(img => img.src), [png, webp]);
  assert.ok(!walkFake(md).some(n => n.tagName === "A"));
  const media = renderFormMediaList([
    { kind: "image", url: png }, { kind: "video", url: webp },
    { kind: "video", url: "/movie.mp4", poster: webp },
  ]);
  assert.equal(images(media)[0].src, png);
  assert.deepEqual(walkFake(media).filter(n => n.tagName === "VIDEO").map(n => n.poster), [webp]);
});

test("rejected images show a clear state and log the reason once without their source", t => {
  const prevDoc = globalThis.document;
  globalThis.document = createFakeDom();
  t.after(() => { globalThis.document = prevDoc; });
  const warn = t.mock.method(console, "warn", () => {});
  const src = "data:image/svg+xml;base64,PHN2Zy8+";
  const gallery = renderGalleryArtifact({ items: [{ src }, { src, swatch: "#fff" }] }, {});
  assert.ok(!walkFake(gallery).some(n => n.tagName === "IMG" || n.tagName === "SVG"));
  assert.equal(collectFakeText(gallery).match(/Image unavailable/g)?.length, 2);
  const md = renderMarkdownFragment(`![One](${src})\n\nAnother: ![Two](${src})`);
  assert.equal(collectFakeText(md).match(/Image unavailable/g)?.length, 2);
  assert.match(collectFakeText(renderFormMediaList([{ kind: "image", url: src }])), /Image unavailable/);
  assert.equal(warn.mock.callCount(), 1);
  const reason = warn.mock.calls[0].arguments.join(" ");
  assert.match(reason, /invalid|unsupported|unsafe/i);
  assert.ok(!reason.includes(src));

  const broken = renderGalleryArtifact({ items: [{ src: "data:image/png;base64,AA==" }] }, {});
  const img = walkFake(broken).find(n => n.tagName === "IMG");
  let replacement;
  img.replaceWith = node => { replacement = node; };
  img.listeners.get("error")();
  assert.equal(collectFakeText(replacement), "Image unavailable");
  assert.equal(warn.mock.callCount(), 2);
  assert.match(warn.mock.calls[1].arguments.join(" "), /decode/i);
});

test("parseMarkdownBlocks & renderMarkdownFragment support ordered lists, callouts, blockquotes, hr, line breaks, italics, images, and reject XSS", () => {
  const src = [
    "## Decision Brief",
    "",
    "Line one with *italic*, **bold**, and `code`  ",
    "Line two after break\\",
    "Line three",
    "",
    "1. First step",
    "   continuation detail",
    "2. Second step",
    "",
    "> [!WARNING]",
    "> Check `production` quotas before rollout.",
    "",
    "> Plain quote line",
    "",
    "---",
    "",
    "![Architecture chart](/api/blobs/arch.png)",
    "",
    "![Bad image](javascript:alert(1))",
    "",
    "![Bad data](data:text/html,<script>alert(1)</script>)",
  ].join("\n");

  const blocks = parseMarkdownBlocks(src);
  assert.equal(blocks[0].type, "heading");
  assert.equal(blocks[1].type, "paragraph");
  assert.ok(blocks[1].text.includes("\n"));
  assert.equal(blocks[2].type, "ordered_list");
  assert.equal(blocks[2].start, 1);
  assert.equal(blocks[2].items.length, 2);
  assert.ok(blocks[2].items[0].includes("continuation detail"));
  assert.equal(blocks[3].type, "callout");
  assert.equal(blocks[3].variant, "warning");
  assert.equal(blocks[4].type, "blockquote");
  assert.equal(blocks[5].type, "hr");
  assert.equal(blocks[6].type, "image");
  assert.equal(blocks[6].url, "/api/blobs/arch.png");

  const prevDoc = globalThis.document;
  globalThis.document = createFakeDom();
  try {
    const frag = renderMarkdownFragment(src);
    const all = walkFake(frag);
    assert.ok(all.some((n) => n.tagName === "OL" && n.className.includes("md-list-ordered")));
    assert.ok(all.some((n) => n.tagName === "BR"));
    assert.ok(all.some((n) => n.tagName === "EM" && collectFakeText(n) === "italic"));
    assert.ok(all.some((n) => n.tagName === "STRONG" && collectFakeText(n) === "bold"));
    assert.ok(all.some((n) => n.tagName === "CODE" && n.textContent === "code"));
    assert.ok(all.some((n) => n.tagName === "ASIDE" && n.className.includes("md-callout-warning")));
    assert.ok(all.some((n) => n.tagName === "BLOCKQUOTE"));
    assert.ok(all.some((n) => n.tagName === "HR"));
    const imgs = all.filter((n) => n.tagName === "IMG");
    assert.equal(imgs.length, 1, "only safe image must render as <img>");
    assert.equal(imgs[0].src, "/api/blobs/arch.png");
    assert.equal(imgs[0].loading, "lazy");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("Mermaid pure-JS SVG renderer supports flowchart, sequenceDiagram, stateDiagram, fallback, and escapes XSS labels", () => {
  const flowAst = parseMermaid('flowchart LR\nA["Start <script>alert(1)</script>"] -->|ok| B{Ready?}\nB -.-> C([Done])');
  assert.equal(flowAst.supported, true);
  assert.equal(flowAst.direction, "LR");
  assert.equal(flowAst.nodes.length, 3);
  assert.equal(flowAst.edges.length, 2);

  const seqAst = parseMermaid("sequenceDiagram\nparticipant U as Owner\nparticipant A as Agent\nU->>A: Approve\nA-->>U: Deployed");
  assert.equal(seqAst.supported, true);
  assert.equal(seqAst.participants.length, 2);
  assert.equal(seqAst.events.length, 2);

  const stateAst = parseMermaid("stateDiagram-v2\n[*] --> Inbox\nInbox --> Settled : human approves\nSettled --> [*]");
  assert.equal(stateAst.supported, true);
  assert.equal(stateAst.edges.length, 3);

  const unsupported = parseMermaid("pie title Fruits\n\"Apples\" : 42");
  assert.equal(unsupported.supported, false);

  const prevDoc = globalThis.document;
  globalThis.document = createFakeDom();
  try {
    const flowSvg = renderMermaidSvg('flowchart TD\nA["<script>alert(1)</script>"] --> B[Safe]');
    assert.ok(flowSvg);
    assert.equal(flowSvg.tagName, "SVG");
    const texts = walkFake(flowSvg).filter((n) => n.tagName === "TEXT" || n.tagName === "TSPAN");
    assert.ok(texts.some((t) => t.textContent.includes("<script>alert(1)</script>")));
    assert.equal(walkFake(flowSvg).some((n) => n.tagName === "SCRIPT"), false);

    const seqSvg = renderMermaidSvg("sequenceDiagram\nA->>B: Ping\nB-->>A: Pong");
    assert.ok(seqSvg && seqSvg.tagName === "SVG");

    const stateSvg = renderMermaidSvg("stateDiagram-v2\n[*] --> Working\nWorking --> [*]");
    assert.ok(stateSvg && stateSvg.tagName === "SVG");

    assert.equal(renderMermaidSvg("gantt\ntitle X"), null);

    // Markdown fenced mermaid renders SVG, while unsupported mermaid falls back to <pre><code>.
    const mdFrag = renderMarkdownFragment("```mermaid\nflowchart LR\nA --> B\n```\n\n```mermaid\npie\n\"A\" : 1\n```");
    const nodes = walkFake(mdFrag);
    assert.ok(nodes.some((n) => n.tagName === "SVG" && (n.className || "").includes("mermaid-svg")));
    assert.ok(nodes.some((n) => (n.className || "").includes("md-mermaid-fallback")));
  } finally {
    globalThis.document = prevDoc;
  }
});

test("renderFormArtifact renders rich Markdown brief, form & field media, video, per-field description, and inline code/bold in labels & options", () => {
  const prevDoc = globalThis.document;
  globalThis.document = createFakeDom();
  try {
    const formArt = {
      id: "art-rich-form",
      kind: "form",
      server_rev: 3,
      description: "## Summary\n1. Compare pipelines\n2. Pick winner\n\n> [!NOTE]\n> Zero downtime expected.",
      media: [
        { kind: "image", url: "/api/blobs/before-after.png", alt: "Comparison", caption: "Before vs After" },
        { kind: "video", url: "https://example.org/walkthrough.mp4", poster: "/api/blobs/poster.png", caption: "Demo clip", autoplay_muted: false },
        { kind: "diagram", format: "mermaid", source: "flowchart LR\nA[Ingest] --> B[Store]", caption: "Data flow" },
        { kind: "image", url: "javascript:alert(1)", alt: "Blocked xss" },
        { kind: "video", url: "data:text/html,<script>alert(1)</script>" },
      ],
      fields: [
        {
          id: "engine",
          kind: "choice",
          label: "Target for `release-worker`",
          description: "Pick **one** engine. See [benchmarks](https://example.org/bench).",
          media: [{ kind: "image", url: "/paintings/aic-1.webp", alt: "Latency curve" }],
          required: true,
          options: ["Keep `v1` (safe)", "Switch to **v2** (fast)"],
        },
        {
          id: "confirm",
          kind: "confirm",
          label: "Final sign-off",
          statement: "Approve rollout of `release-worker`",
          required: true,
        },
      ],
      answers: {},
    };

    const el = renderFormArtifact(formArt);
    const all = walkFake(el);

    // Rich brief wrapper
    const brief = all.find((n) => (n.className || "").includes("form-brief"));
    assert.ok(brief, "form description must render inside .form-brief");
    assert.ok(walkFake(brief).some((n) => n.tagName === "OL"));
    assert.ok(walkFake(brief).some((n) => n.tagName === "ASIDE" && n.className.includes("md-callout-note")));

    // Form & field media: 2 safe images (1 form + 1 field), 1 safe video, 1 SVG diagram; unsafe URLs rejected
    const imgs = all.filter((n) => n.tagName === "IMG");
    assert.equal(imgs.length, 2);
    assert.ok(imgs.every((img) => !img.src.startsWith("javascript:") && !img.src.startsWith("data:")));

    const videos = all.filter((n) => n.tagName === "VIDEO");
    assert.equal(videos.length, 1);
    assert.equal(videos[0].src, "https://example.org/walkthrough.mp4");
    assert.equal(videos[0].poster, "/api/blobs/poster.png");
    assert.equal(videos[0].controls, true);
    assert.equal(videos[0].playsInline, true);
    assert.equal(videos[0].preload, "metadata");

    const svgs = all.filter((n) => n.tagName === "SVG");
    assert.equal(svgs.length, 1);

    // Per-field description
    const fieldDesc = all.find((n) => (n.className || "").includes("form-field-description"));
    assert.ok(fieldDesc);
    assert.ok(walkFake(fieldDesc).some((n) => n.tagName === "STRONG" && collectFakeText(n) === "one"));
    assert.ok(walkFake(fieldDesc).some((n) => n.tagName === "A" && n.href === "https://example.org/bench"));

    // Inline code in legend & options while keeping raw input.value intact
    const legends = all.filter((n) => n.tagName === "LEGEND");
    assert.ok(walkFake(legends[0]).some((n) => n.tagName === "CODE" && n.textContent === "release-worker"));
    const radios = all.filter((n) => n.tagName === "INPUT" && n.type === "radio");
    assert.equal(radios[0].value, "Keep `v1` (safe)");
    assert.equal(radios[1].value, "Switch to **v2** (fast)");
    const choiceSpans = all.filter((n) => (n.className || "").includes("choice-label"));
    assert.ok(walkFake(choiceSpans[0]).some((n) => n.tagName === "CODE" && n.textContent === "v1"));
    assert.ok(walkFake(choiceSpans[1]).some((n) => n.tagName === "STRONG" && collectFakeText(n) === "v2"));
    assert.ok(collectFakeText(choiceSpans[2]).includes("release-worker"));

    assert.equal(renderFormMediaList([]), null);
    assert.match(collectFakeText(renderFormMediaList([{ kind: "image", url: "file:///etc/passwd", alt: "nope" }])), /Image unavailable/);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("adversarial regressions: c++ fence, empty heading, deeply nested callouts, mermaid fanout DoS, protocol-relative /\\, and no images inside form labels", () => {
  // 1. Fence with symbols (c++) and trailing-space empty heading (# ) must never hang.
  const cppBlocks = parseMarkdownBlocks("```c++\nint main() {}\n```");
  assert.equal(cppBlocks.length, 1);
  assert.equal(cppBlocks[0].type, "code");
  assert.equal(cppBlocks[0].lang, "c++");
  assert.equal(cppBlocks[0].text, "int main() {}");

  const emptyHeading = parseMarkdownBlocks("# ");
  assert.equal(emptyHeading.length, 1);
  assert.equal(emptyHeading[0].type, "paragraph");
  assert.equal(emptyHeading[0].text, "#");

  // 2. Protocol-relative // and /\ URLs must be rejected.
  assert.equal(safeHref("//evil.example/a.png"), null);
  assert.equal(safeHref("/\\evil.example/a.png"), null);
  assert.equal(safeHref("/api/blobs/ok.png"), "/api/blobs/ok.png");

  // 3. Mermaid complexity caps: 500x500 & fanout, oversized source, and >200 sequence events fall back safely.
  const fanout =
    "flowchart TD\n" +
    Array.from({ length: 500 }, (_, i) => `A${i}`).join(" & ") +
    " --> " +
    Array.from({ length: 500 }, (_, i) => `B${i}`).join(" & ");
  assert.equal(parseMermaid(fanout).supported, false);

  const hugeSeq = "sequenceDiagram\n" + Array.from({ length: 205 }, (_, i) => `A->>B: msg ${i}`).join("\n");
  assert.equal(parseMermaid(hugeSeq).supported, false);

  const prevDoc = globalThis.document;
  globalThis.document = createFakeDom();
  try {
    // Deeply nested callout (1500x) must not throw RangeError and must cap nesting at 3.
    const deepFrag = renderMarkdownFragment("> [!NOTE] ".repeat(1500));
    const asides = walkFake(deepFrag).filter((n) => n.tagName === "ASIDE");
    assert.equal(asides.length, 3, "nested callouts must cap at max depth 3");

    // Mermaid fanout returns null so caller uses <pre><code> fallback.
    assert.equal(renderMermaidSvg(fanout), null);
    const fallbackFrag = renderMarkdownFragment(`\`\`\`mermaid\n${fanout}\n\`\`\``);
    assert.ok(walkFake(fallbackFrag).some((n) => (n.className || "").includes("md-mermaid-fallback")));

    // Inline images inside form <legend> or choice <label> must not nest <figure>/<img>.
    const labelForm = renderFormArtifact({
      id: "art-label-img",
      kind: "form",
      server_rev: 1,
      fields: [
        {
          id: "pick",
          kind: "choice",
          label: "Pick ![icon](/api/blobs/icon.png) option",
          options: ["Choice ![pic](/api/blobs/pic.png) A"],
          required: true,
        },
      ],
      answers: {},
    });
    const formImgs = walkFake(labelForm).filter((n) => n.tagName === "IMG" || n.tagName === "FIGURE");
    assert.equal(formImgs.length, 0, "images must not render inside <legend> or choice <label>");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("a saved answer is read-only with one live delivery status and an explicit next action", () => {
  const prev = globalThis.document;
  globalThis.document = createFakeDom();
  try {
    const schema = {
      kind: "form", id: "answer", artifact_rev: 2, submittedAt: 1700000000,
      fields: [{ id: "deploy", type: "choice", label: "Deploy?", options: ["Yes", "No"] }],
      answers: { deploy: "No" },
    };
    for (const stage of ["sent", "delivered", "picked_up"]) {
      const node = renderFormArtifact(schema, {
        delivery: { stage, handle: "worker" }, onNext() {}, afterSend: { tag: "Holding", threadId: "t" },
      });
      const nodes = walkFake(node);
      const withClass = (cls) => nodes.filter(n => n.className?.split(" ").includes(cls));
      assert.equal(withClass("delivery-pill").length, 1);
      assert.equal(withClass("answer-receipt").length, 1);
      assert.equal(withClass("form-next").length, 1);
      assert.equal(withClass("form-stay-btn").length, 0);
      assert.ok(nodes.some(n => n.textContent === "No"));
      assert.ok(!nodes.some(n => n.textContent === "Approved" || n.type === "submit"));
    }
    const previous = walkFake(renderFormArtifact({ ...schema, editing: true }, {
      previousRequest: true, onEdit: assert.fail, onNext() {},
    }));
    assert.ok(previous.some(n => n.textContent === "Previous answer"));
    assert.ok(previous.some(n => n.textContent === "No"));
    assert.ok(!previous.some(n => n.className?.includes("form-edit") || n.tagName === "FORM"));
    const stale = renderFormArtifact({ ...schema, conflict: {server_rev:4} });
    assert.ok(!walkFake(stale).some(n => n.type === "submit"));
  } finally {
    globalThis.document = prev;
  }
});

test("renderCardArtifact, renderMotionArtifact, and renderDashboardArtifact render safely without innerHTML", async () => {
  const mod = await import("../src/renderers.js");
  assert.equal(typeof mod.renderCardArtifact, "function");
  assert.equal(typeof mod.renderMotionArtifact, "function");
  assert.equal(typeof mod.renderDashboardArtifact, "function");

  const prev = globalThis.document;
  globalThis.document = createFakeDom();
  try {
    const cardNode = mod.renderCardArtifact({
      id: "a-card",
      title: "Release Summary",
      kind: "card",
      rev: 2,
      author: "release-bot",
      description: "All 48 tests passed.",
      tags: ["release", "verified"],
    });
    const cardTree = walkFake(cardNode);
    assert.ok(cardTree.some((n) => n.textContent === "All 48 tests passed."));
    assert.ok(cardTree.some((n) => n.textContent === "#release"));
    assert.ok(cardTree.some((n) => n.textContent === "#verified"));

    const motionNode = mod.renderMotionArtifact({
      id: "a-motion",
      title: "Hero Reveal",
      kind: "motion",
      fps: 60,
      duration_ms: 1500,
      width: 1280,
      height: 720,
      tracks: [
        {
          id: "t1",
          target: "hero-title",
          property: "opacity",
          keyframes: [
            { time_ms: 0, value: 0, easing: "ease_out" },
            { time_ms: 1500, value: 1, easing: "linear" },
          ],
        },
      ],
    });
    const motionTree = walkFake(motionNode);
    assert.ok(motionTree.some((n) => (n.textContent || "").includes("60 fps")));
    assert.ok(motionTree.some((n) => (n.textContent || "").includes("1280×720")));
    assert.ok(motionTree.some((n) => (n.textContent || "").includes("hero-title")));

    const dashNode = mod.renderDashboardArtifact({
      id: "a-dash",
      kind: "dashboard",
      kpis: [{ label: "p95", value: "4.2 ms", delta: "-0.5" }],
      tables: [
        { id: "tb1", title: "Lanes", columns: ["Lane", "Done"], rows: [["Core", "12"]] },
        { id: "tb2", title: "Errors", columns: ["Code", "Count"], rows: [["500", "0"]] },
      ],
      series: [
        { id: "s1", title: "Throughput", kind: "bar", points: [{ x: "Mon", y: 10 }, { x: "Tue", y: 20 }] },
      ],
    });
    const dashTree = walkFake(dashNode);
    assert.equal(dashTree.filter((n) => n.tagName === "TABLE").length, 2, "must render every table in tables[]");
    assert.ok(dashTree.some((n) => n.textContent === "Throughput"), "must render series blocks");
  } finally {
    globalThis.document = prev;
  }
});

test("renderDiffArtifact honors chosenRev across revision selection and unified/split toggles", async () => {
  const { renderDiffArtifact } = await import("../src/renderers.js");
  const prev = globalThis.document;
  globalThis.document = createFakeDom();
  try {
    const decided = [];
    const diffArt = {
      id: "art-diff-rev",
      kind: "diff",
      artifact_rev: 2,
      current_rev: 2,
      filePath: "src/new.rs",
      decisions: { h2: "pending" },
      hunks: [
        {
          id: "h2",
          header: "@@ -10,2 +10,2 @@ fn v2",
          lines: [
            { kind: "del", text: "v1_body()" },
            { kind: "add", text: "v2_body()" },
          ],
        },
      ],
      revisions: [
        {
          rev: 1,
          kind: "diff",
          payload: {
            files: [{
              new_path: "src/old.rs",
              hunks: [{
                id: "h1",
                header: "@@ -1,2 +1,2 @@ fn v1",
                lines: [
                  { kind: "removed", text: "init_v0()" },
                  { kind: "added", text: "v1_body()" },
                ],
              }],
            }],
          },
        },
        {
          rev: 2,
          kind: "diff",
          payload: {
            files: [{
              new_path: "src/new.rs",
              hunks: [{
                id: "h2",
                header: "@@ -10,2 +10,2 @@ fn v2",
                lines: [
                  { kind: "removed", text: "v1_body()" },
                  { kind: "added", text: "v2_body()" },
                ],
              }],
            }],
          },
        },
      ],
    };

    const node = renderDiffArtifact(diffArt, {
      onHunkDecision: async (hunkId, decision, rev) => {
        decided.push({ hunkId, decision, rev });
        return decision;
      },
    });
    const text = () => collectFakeText(node);
    assert.ok(text().includes("src/new.rs"));
    assert.ok(text().includes("v2_body()"));
    assert.ok(!text().includes("init_v0()"));

    const select = walkFake(node).find((n) => n.className === "rev-select");
    assert.ok(select, "revision select must be mounted");
    select.value = "1";
    select.listeners.get("change")();
    assert.ok(text().includes("src/old.rs"), "file path label must update to chosenRev");
    assert.ok(text().includes("init_v0()"), "chosenRev hunks must render");
    assert.ok(!text().includes("v2_body()"), "latest revision hunks must not stay on screen");

    const splitBtn = walkFake(node).find((n) => n.tagName === "BUTTON" && n.textContent === "Side-by-side");
    splitBtn.listeners.get("click")();
    assert.ok(text().includes("init_v0()"), "split view must keep Rev 1 content");
    assert.ok(!text().includes("v2_body()"));

    const acceptRev1 = walkFake(node).find((n) => n.tagName === "BUTTON" && n.textContent === "Accept");
    acceptRev1.listeners.get("click")();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(decided, [{ hunkId: "h1", decision: "accepted", rev: 1 }]);

    select.value = "2";
    select.listeners.get("change")();
    assert.ok(text().includes("src/new.rs"));
    assert.ok(text().includes("v2_body()"));
    assert.ok(!text().includes("init_v0()"));

    // When opened directly on an older rev 1 (e.g., cross-kind switch from rev 2 html),
    // the revision bar must start on rev 1 rather than clobbering it with rev 2.
    const openedRev1 = renderDiffArtifact({
      ...diffArt,
      artifact_rev: 1,
      filePath: "src/old.rs",
      hunks: [{ id: "h1", header: "@@ -1,2 +1,2 @@ fn v1", lines: [{ kind: "add", text: "v1_body()" }] }],
      revisions: [
        diffArt.revisions[0],
        { rev: 2, kind: "html", payload: {} },
      ],
    }, {});
    assert.ok(collectFakeText(openedRev1).includes("v1_body()"));
    assert.equal(walkFake(openedRev1).find((n) => n.className === "rev-select").value, "1");
  } finally {
    globalThis.document = prev;
  }
});
