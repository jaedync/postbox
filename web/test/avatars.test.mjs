import test from "node:test";
import assert from "node:assert/strict";

import {
  avatarToneOf,
  createAvatarNode,
  generateAgentPattern,
  hashHandle,
  initialsOf,
} from "../src/avatars.js";

function installMockDom() {
  const prevDocument = globalThis.document;
  class MockSvgNode {
    constructor(tag) {
      this.tagName = tag.toLowerCase();
      this.attrs = new Map();
      this.children = [];
      this.textContent = "";
    }
    setAttribute(name, value) {
      this.attrs.set(name, String(value));
    }
    getAttribute(name) {
      return this.attrs.get(name) ?? null;
    }
    append(...nodes) {
      for (const n of nodes) this.children.push(n);
    }
    findAll(tag) {
      const target = tag.toLowerCase();
      const out = [];
      const walk = (node) => {
        if (node.tagName === target) out.push(node);
        for (const child of node.children || []) walk(child);
      };
      walk(this);
      return out;
    }
  }
  globalThis.document = {
    createElementNS(_ns, tag) {
      return new MockSvgNode(tag);
    },
  };
  return () => {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  };
}

test("generateAgentPattern is deterministic, 5x5 vertically symmetric, anchored, and bounded in [8, 15]", () => {
  const handles = [
    "crucible-soak",
    "postbox-ui",
    "release-bot",
    "docs-sync",
    "a",
    "z",
    "agent-0",
    "agent-1",
    "agent-2",
    "agent-3",
    "worker-alpha",
    "worker-beta",
    "qa-runner",
    "build-linux",
    "build-macos",
    "security-scan",
    "nightly-bench",
    "db-migrator",
    "",
  ];

  const serialized = new Set();

  for (const handle of handles) {
    const p1 = generateAgentPattern(handle);
    const p2 = generateAgentPattern(handle);
    assert.deepEqual(p1, p2, `pattern for ${handle} must be deterministic`);

    assert.equal(p1.length, 5, "pattern must have 5 rows");
    let count = 0;
    for (let y = 0; y < 5; y += 1) {
      assert.equal(p1[y].length, 5, "each row must have 5 cols");
      for (let x = 0; x < 5; x += 1) {
        assert.equal(typeof p1[y][x], "boolean");
        assert.equal(p1[y][x], p1[y][4 - x], `vertical symmetry failed for ${handle} at (${x}, ${y})`);
        if (p1[y][x]) count += 1;
      }
    }

    assert.ok(count >= 8 && count <= 15, `density out of [8, 15] for "${handle}": got ${count}`);

    // Center or near-center anchor cells must be populated so every sigil is anchored.
    const centerAnchored = p1[2][2] || (p1[2][1] && p1[2][3]) || (p1[1][2] && p1[3][2]);
    assert.equal(centerAnchored, true, `anchor missing for "${handle}"`);

    serialized.add(p1.map((row) => row.map((v) => (v ? "1" : "0")).join("")).join("/"));
  }

  // Distinct handles must yield distinct patterns (no collapse to a few templates).
  assert.ok(serialized.size >= handles.length - 1, `expected diverse patterns, got ${serialized.size}/${handles.length}`);
});

test("createAvatarNode renders zero <text> elements across all sizes for human and agent", () => {
  const restore = installMockDom();
  try {
    const sizes = [16, 20, 24, 28, 32, 40];
    for (const size of sizes) {
      const humanSvg = createAvatarNode("owner", "human", size);
      assert.equal(humanSvg.getAttribute("width"), String(size));
      assert.equal(humanSvg.getAttribute("height"), String(size));
      assert.equal(humanSvg.getAttribute("viewBox"), "0 0 32 32");
      assert.equal(humanSvg.findAll("text").length, 0, `human avatar at ${size}px must have zero <text>`);
      assert.equal(humanSvg.findAll("circle").length, 2, "human avatar needs outer seal + head circle");
      assert.equal(humanSvg.findAll("path").length, 1, "human avatar needs shoulder arch path");
      assert.equal(humanSvg.findAll("circle")[0].getAttribute("fill"), "#b85328");

      const agentSvg = createAvatarNode("crucible-soak", "agent", size);
      assert.equal(agentSvg.getAttribute("width"), String(size));
      assert.equal(agentSvg.getAttribute("height"), String(size));
      assert.equal(agentSvg.getAttribute("viewBox"), "0 0 32 32");
      assert.equal(agentSvg.findAll("text").length, 0, `agent avatar at ${size}px must have zero <text>`);
      const rects = agentSvg.findAll("rect");
      const activeCount = generateAgentPattern("crucible-soak").flat().filter(Boolean).length;
      assert.equal(rects.length, 1 + activeCount, "agent avatar needs badge rect + one rect per active cell");
      assert.equal(rects[0].getAttribute("rx"), "7");
    }
  } finally {
    restore();
  }
});

test("distinct agent handles render distinct geometric glyphs and use curated natural pigments", () => {
  const restore = installMockDom();
  try {
    const handles = ["crucible-soak", "postbox-ui", "release-bot", "docs-sync"];
    const glyphs = new Set();
    const tones = new Set();

    for (const h of handles) {
      const svg = createAvatarNode(h, "agent", 32);
      const cellCoords = svg
        .findAll("rect")
        .slice(1)
        .map((r) => `${r.getAttribute("x")},${r.getAttribute("y")}`)
        .join("|");
      glyphs.add(cellCoords);
      const tone = avatarToneOf(h, "agent");
      tones.add(tone.bg);
      assert.ok(/^#[0-9a-f]{6}$/i.test(tone.bg));
      assert.ok(/^#[0-9a-f]{6}$/i.test(tone.fg));
    }

    assert.equal(glyphs.size, handles.length, "demo handles must have distinct geometric glyphs");
    assert.equal(avatarToneOf("owner", "human").bg, "#b85328");
    assert.equal(typeof hashHandle("release-bot"), "number");
    assert.equal(initialsOf("release-bot", "agent"), "RB");
    assert.ok(tones.size >= 2);
  } finally {
    restore();
  }
});

test("generateAgentPattern satisfies symmetry, density [8, 15], and anchor invariants across 500 handles", () => {
  const unique = new Set();
  for (let i = 0; i < 500; i += 1) {
    const handle = `session-${i}-${(i * 2654435761) >>> 0}`;
    const p = generateAgentPattern(handle);
    let count = 0;
    for (let y = 0; y < 5; y += 1) {
      for (let x = 0; x < 5; x += 1) {
        assert.equal(p[y][x], p[y][4 - x]);
        if (p[y][x]) count += 1;
      }
    }
    assert.ok(count >= 8 && count <= 15, `handle ${handle} density=${count}`);
    assert.ok(p[2][2] || (p[2][1] && p[2][3]) || (p[1][2] && p[3][2]));
    unique.add(p.map((row) => row.map((v) => (v ? "1" : "0")).join("")).join("/"));
  }
  assert.ok(unique.size >= 450, `expected high uniqueness across 500 handles, got ${unique.size}`);
});
