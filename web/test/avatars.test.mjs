import test from "node:test";
import assert from "node:assert/strict";

import {
  AGENT_PALETTE,
  EMBLEM_FAMILIES,
  avatarToneOf,
  createAvatarNode,
  describeAgentIdentity,
  hashHandle,
  initialsOf,
} from "../src/avatars.js";
import { contrastRatio } from "../src/themes.js";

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
    serialize() {
      const attrStr = [...this.attrs.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join(" ");
      const kids = this.children.map((c) => c.serialize()).join("");
      return `<${this.tagName} ${attrStr}>${kids}</${this.tagName}>`;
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

test("AGENT_PALETTE has >= 24 tri-tone palettes (light and dark) all passing WCAG primary >= 4.5 and accent >= 3.0", () => {
  assert.ok(AGENT_PALETTE.length >= 24, `expected >= 24 palettes, got ${AGENT_PALETTE.length}`);

  let lightCount = 0;
  let darkCount = 0;
  const bgSet = new Set();

  for (const tone of AGENT_PALETTE) {
    assert.match(tone.bg, /^#[0-9a-f]{6}$/i);
    assert.match(tone.primary, /^#[0-9a-f]{6}$/i);
    assert.match(tone.accent, /^#[0-9a-f]{6}$/i);
    assert.equal(tone.fg, tone.primary, "fg alias must match primary for compatibility");

    const primaryRatio = contrastRatio(tone.primary, tone.bg);
    const accentRatio = contrastRatio(tone.accent, tone.bg);
    assert.ok(
      primaryRatio >= 4.5,
      `palette ${tone.name} primary/bg contrast too low: ${primaryRatio.toFixed(2)}`,
    );
    assert.ok(
      accentRatio >= 3.0,
      `palette ${tone.name} accent/bg contrast too low: ${accentRatio.toFixed(2)}`,
    );

    bgSet.add(tone.bg);
    if (tone.mode === "light") lightCount += 1;
    else if (tone.mode === "dark") darkCount += 1;
  }

  assert.equal(bgSet.size, AGENT_PALETTE.length, "every palette must have a distinct background color");
  assert.ok(lightCount >= 8, `expected rich light palettes, got ${lightCount}`);
  assert.ok(darkCount >= 8, `expected rich dark palettes, got ${darkCount}`);
});

test("createAvatarNode renders zero <text> across all sizes (20, 24, 28, 32, 48) for human and all 16 agent families", () => {
  const restore = installMockDom();
  try {
    const sizes = [20, 24, 28, 32, 48];

    for (const size of sizes) {
      const humanSvg = createAvatarNode("owner", "human", size);
      assert.equal(humanSvg.getAttribute("width"), String(size));
      assert.equal(humanSvg.getAttribute("height"), String(size));
      assert.equal(humanSvg.getAttribute("viewBox"), "0 0 32 32");
      assert.equal(humanSvg.findAll("text").length, 0, `human avatar at ${size}px must have zero <text>`);
      assert.equal(humanSvg.findAll("circle").length, 2, "human avatar needs outer seal + head circle");
      assert.equal(humanSvg.findAll("path").length, 1, "human avatar needs shoulder arch path");
      assert.ok(
        humanSvg.findAll("circle")[0].getAttribute("fill").includes("var(--accent-fill"),
        "human seal must bind to --accent-fill with terracotta fallback",
      );
    }

    // Find at least one handle per emblem family and verify every family renders cleanly across sizes
    const familyHandles = new Map();
    for (let i = 0; i < 400 && familyHandles.size < EMBLEM_FAMILIES.length; i += 1) {
      const h = `fleet-agent-${i}`;
      const id = describeAgentIdentity(h);
      if (!familyHandles.has(id.family)) familyHandles.set(id.family, h);
    }
    assert.equal(familyHandles.size, 16, "must cover all 16 emblem families");

    const renderedShapes = new Set();
    for (const [family, handle] of familyHandles.entries()) {
      for (const size of sizes) {
        const svg = createAvatarNode(handle, "agent", size);
        assert.equal(svg.getAttribute("width"), String(size));
        assert.equal(svg.getAttribute("height"), String(size));
        assert.equal(svg.getAttribute("viewBox"), "0 0 32 32");
        assert.equal(svg.getAttribute("data-avatar-family"), family);
        assert.equal(svg.findAll("text").length, 0, `${family} at ${size}px must have zero <text>`);
        assert.ok(svg.children.length >= 3, `${family} must render tile, emblem group, and border`);
        assert.ok(svg.children[1].children.length >= 1, `${family} emblem group must not be empty`);
        if (size === 32) renderedShapes.add(svg.children[1].serialize());
      }
    }
    assert.equal(renderedShapes.size, 16, "each of the 16 families must produce distinct SVG geometry");
  } finally {
    restore();
  }
});

test("describeAgentIdentity hits all 16 emblem families across 500 handles with healthy distribution", () => {
  assert.equal(EMBLEM_FAMILIES.length, 16);

  const familyCounts = new Map(EMBLEM_FAMILIES.map((f) => [f, 0]));
  const variantCounts = new Map(Array.from({ length: 8 }, (_, i) => [i, 0]));
  const uniqueTuples = new Set();

  for (let i = 0; i < 500; i += 1) {
    const handle = `session-${i}-${(i * 2654435761) >>> 0}`;
    const id1 = describeAgentIdentity(handle);
    const id2 = describeAgentIdentity(handle);
    assert.deepEqual(id1, id2, `identity must be deterministic for ${handle}`);

    assert.ok(EMBLEM_FAMILIES.includes(id1.family));
    assert.ok(id1.variant >= 0 && id1.variant < 8);
    assert.ok(id1.paletteIndex >= 0 && id1.paletteIndex < AGENT_PALETTE.length);
    assert.ok(contrastRatio(id1.primary, id1.bg) >= 4.5);
    assert.ok(contrastRatio(id1.accent, id1.bg) >= 3.0);

    familyCounts.set(id1.family, familyCounts.get(id1.family) + 1);
    variantCounts.set(id1.variant, variantCounts.get(id1.variant) + 1);
    uniqueTuples.add(`${id1.family}:${id1.variant}:${id1.paletteIndex}`);
  }

  for (const [family, count] of familyCounts.entries()) {
    assert.ok(count >= 12, `family ${family} underrepresented across 500 handles: ${count}`);
  }
  for (const [variant, count] of variantCounts.entries()) {
    assert.ok(count >= 35, `variant ${variant} underrepresented across 500 handles: ${count}`);
  }
  assert.ok(uniqueTuples.size >= 450, `expected high uniqueness across 500 handles, got ${uniqueTuples.size}`);
});

test("30-agent fleet has zero duplicate (family, variant, paletteIndex) tuples and preserves utility APIs", () => {
  const fleet = [
    "release-bot",
    "crucible-soak",
    "postbox-ui",
    "docs-sync",
    "build-linux",
    "build-macos",
    "security-scan",
    "nightly-bench",
    "db-migrator",
    "qa-runner",
    "ci-triage",
    "lint-ratchet",
    "formal-checker",
    "webkit-auditor",
    "theme-compiler",
    "avatar-studio",
    "api-gateway",
    "queue-worker",
    "metrics-probe",
    "trace-collector",
    "cache-warmer",
    "schema-guard",
    "diff-reviewer",
    "deploy-canary",
    "backup-verifier",
    "alert-router",
    "log-compactor",
    "search-indexer",
    "pack-signer",
    "sync-daemon",
  ];

  assert.equal(fleet.length, 30);
  const tuples = new Set();
  const families = new Set();

  for (const handle of fleet) {
    const id = describeAgentIdentity(handle);
    const repeat = describeAgentIdentity(handle);
    assert.deepEqual(id, repeat);

    const key = `${id.family}:${id.variant}:${id.paletteIndex}`;
    assert.equal(tuples.has(key), false, `duplicate identity tuple ${key} for ${handle}`);
    tuples.add(key);
    families.add(id.family);

    const tone = avatarToneOf(handle, "agent");
    assert.equal(tone.bg, id.bg);
    assert.equal(tone.primary, id.primary);
    assert.equal(tone.accent, id.accent);
  }

  assert.equal(tuples.size, 30);
  assert.ok(families.size >= 10, `expected broad family diversity across 30 agents, got ${families.size}`);

  // Preserved helper API checks
  assert.equal(typeof hashHandle("release-bot"), "number");
  assert.equal(hashHandle("release-bot"), hashHandle("release-bot"));
  assert.equal(initialsOf("release-bot", "agent"), "RB");
  assert.equal(initialsOf("", "human"), "YO");
  assert.equal(avatarToneOf("owner", "human").bg, "#a6461f");
});

test("all 128 (family, variant) silhouettes render distinct vector geometry with zero <text>", () => {
  const restore = installMockDom();
  try {
    const seenPairs = new Map();
    for (let i = 0; i < 4000 && seenPairs.size < 128; i += 1) {
      const handle = `silhouette-probe-${i}`;
      const id = describeAgentIdentity(handle);
      const pairKey = `${id.family}:${id.variant}`;
      if (!seenPairs.has(pairKey)) {
        seenPairs.set(pairKey, { handle, id });
      }
    }
    assert.equal(seenPairs.size, 128, "must reach all 16 x 8 = 128 family/variant pairs");

    const normalizedShapes = new Set();
    for (const [pairKey, { handle, id }] of seenPairs.entries()) {
      const svg = createAvatarNode(handle, "agent", 32);
      assert.equal(svg.findAll("text").length, 0, `${pairKey} must have zero <text>`);
      // Strip palette hex values so we strictly verify geometric silhouette uniqueness
      const shapeOnly = svg.children[1]
        .serialize()
        .replaceAll(id.bg, "BG")
        .replaceAll(id.primary, "PRI")
        .replaceAll(id.accent, "ACC");
      assert.equal(
        normalizedShapes.has(shapeOnly),
        false,
        `duplicate geometric silhouette detected for ${pairKey}`,
      );
      normalizedShapes.add(shapeOnly);
    }
    assert.equal(normalizedShapes.size, 128);
  } finally {
    restore();
  }
});
