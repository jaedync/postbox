// Scale-invariant pure-vector geometric SVG avatars for Human and Agent participants.
// 16 architectural/geometric/botanical/celestial emblem families x 8 structural variants x 32 tri-tone palettes
// = 4,096 distinct deterministic visual identities with zero <text> elements at any size.

const SVG_NS = "http://www.w3.org/2000/svg";

export const EMBLEM_FAMILIES = Object.freeze([
  "split-disc",
  "orbital",
  "twin-arch",
  "prism",
  "compass",
  "strata",
  "ziggurat",
  "constellation",
  "botanical",
  "eclipse",
  "torus",
  "hourglass",
  "chevron",
  "spiral",
  "lattice",
  "monolith",
]);

function defineTone(name, mode, bg, primary, accent) {
  return Object.freeze({
    name,
    mode,
    bg,
    fg: primary,
    primary,
    accent,
  });
}

// 32 perceptually-spaced tri-tone archival & terminal palettes (16 deep + 16 light).
// Every palette guarantees >= 4.5:1 primary/bg contrast and >= 3.0:1 accent/bg contrast.
export const AGENT_PALETTE = Object.freeze([
  // 16 deep palettes
  defineTone("midnight-amber", "dark", "#162033", "#eef4ff", "#f4b860"),
  defineTone("pine-coral", "dark", "#142c28", "#eaf7f3", "#f2846b"),
  defineTone("plum-citron", "dark", "#2a1830", "#f7eefb", "#e4d45b"),
  defineTone("espresso-turquoise", "dark", "#2b1e17", "#faf2ea", "#52d1c4"),
  defineTone("indigo-peach", "dark", "#1f2447", "#eff1ff", "#f7a072"),
  defineTone("forest-rose", "dark", "#1c2d1e", "#eef6ee", "#f292b2"),
  defineTone("burgundy-sky", "dark", "#3a1822", "#fdf0f3", "#7cc6f5"),
  defineTone("charcoal-tangerine", "dark", "#1e2024", "#f2f3f5", "#f58c42"),
  defineTone("teal-marigold", "dark", "#10343f", "#eaf6fa", "#f5c249"),
  defineTone("slate-lime", "dark", "#262f3b", "#eff4fa", "#a8e05f"),
  defineTone("aubergine-mint", "dark", "#341d2d", "#faf0f6", "#6ee0b4"),
  defineTone("umber-azure", "dark", "#3d2b12", "#fdf5e6", "#8cc8ff"),
  defineTone("cobalt-sun", "dark", "#16325b", "#eef5ff", "#ffd166"),
  defineTone("olive-lilac", "dark", "#2a2f1a", "#f4f6ea", "#d4a5ff"),
  defineTone("crimson-sand", "dark", "#47191f", "#fff0f1", "#f5c77e"),
  defineTone("obsidian-cyan", "dark", "#121820", "#e8f1f8", "#5ce1e6"),
  // 16 light palettes
  defineTone("paper-cobalt", "light", "#f3efe6", "#1c2f59", "#c2411c"),
  defineTone("mint-forest", "light", "#e6f3ec", "#15402d", "#b84714"),
  defineTone("blush-plum", "light", "#f8eaee", "#4d1d34", "#1b656e"),
  defineTone("sand-indigo", "light", "#f5ebd6", "#262d5c", "#b03227"),
  defineTone("sky-navy", "light", "#e6f0fa", "#143252", "#ad4613"),
  defineTone("butter-espresso", "light", "#f7f0d4", "#3b2514", "#186350"),
  defineTone("lavender-violet", "light", "#efeafd", "#2f1f5c", "#a8334b"),
  defineTone("sage-cedar", "light", "#eaf0e4", "#243828", "#8a440f"),
  defineTone("peach-mahogany", "light", "#fcece3", "#5c1d18", "#1a5673"),
  defineTone("ice-teal", "light", "#e4f3f5", "#123e47", "#9e3052"),
  defineTone("stone-cerulean", "light", "#edece6", "#1c1d21", "#1d589c"),
  defineTone("apricot-walnut", "light", "#faead9", "#472916", "#215585"),
  defineTone("lilac-mulberry", "light", "#f4e8f5", "#471b4a", "#19613d"),
  defineTone("pistachio-moss", "light", "#ebf2dc", "#2c3b16", "#963322"),
  defineTone("powder-midnight", "light", "#e8ecf7", "#1b254a", "#96440c"),
  defineTone("chalk-garnet", "light", "#f6ecec", "#541822", "#16575c"),
]);

const HUMAN_TONE = Object.freeze({
  name: "human-terracotta",
  mode: "dark",
  bg: "#a6461f",
  fg: "#faf8f5",
  primary: "#faf8f5",
  accent: "#f6ebe5",
});

// ---------------------------------------------------------------------------
// Deterministic Hashing & Identity Derivation
// ---------------------------------------------------------------------------

export function hashHandle(text) {
  let h = 0x811c9dc5;
  const src = String(text || "unknown");
  for (let i = 0; i < src.length; i += 1) {
    h ^= src.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function mix32(value) {
  let x = value >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return x >>> 0;
}

export function initialsOf(handle, via) {
  const clean = String(handle || (via === "human" ? "you" : "ag")).trim();
  const parts = clean.split(/[-_@\s]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

export function describeAgentIdentity(handle) {
  const base = hashHandle(handle);
  const hFamily = mix32(base ^ 0x9e3779b9);
  const hVariant = mix32(base ^ 0x7f4a7c15);
  const hPalette = mix32(base ^ 0x517cc1b7);

  const familyIndex = hFamily % EMBLEM_FAMILIES.length;
  const variant = hVariant % 8;
  const paletteIndex = hPalette % AGENT_PALETTE.length;
  const tone = AGENT_PALETTE[paletteIndex];
  const rotation = (variant % 4) * 90;

  return Object.freeze({
    family: EMBLEM_FAMILIES[familyIndex],
    familyIndex,
    variant,
    paletteIndex,
    bg: tone.bg,
    primary: tone.primary,
    accent: tone.accent,
    rotation,
  });
}

export function avatarToneOf(handle, via) {
  if (via === "human") return HUMAN_TONE;
  const id = describeAgentIdentity(handle);
  return AGENT_PALETTE[id.paletteIndex];
}

// ---------------------------------------------------------------------------
// Pure SVG Element Primitives
// ---------------------------------------------------------------------------

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) {
      node.setAttribute(k, String(v));
    }
  }
  return node;
}

function rotatedGroup(angleDeg) {
  if (!angleDeg) return svgEl("g");
  return svgEl("g", { transform: `rotate(${angleDeg} 16 16)` });
}

// ---------------------------------------------------------------------------
// 16 Distinct Emblem Family Renderers (8 structural variants each)
// ---------------------------------------------------------------------------

function renderSplitDisc(g, { variant, primary, accent, bg }) {
  const rot = (variant % 4) * 90;
  const wrap = rotatedGroup(rot);
  if (variant < 4) {
    // Bauhaus halved disc with opposing accent wedge and contrasting inner dot
    wrap.append(
      svgEl("path", { d: "M16 5 A11 11 0 0 0 16 27 Z", fill: primary }),
      svgEl("path", { d: "M16 5 A11 11 0 0 1 27 16 L16 16 Z", fill: accent }),
      svgEl("circle", { cx: 16, cy: 16, r: 3.4, fill: bg }),
      svgEl("circle", { cx: 21.5, cy: 21.5, r: 2.6, fill: primary }),
    );
  } else {
    // Quartered Bauhaus disc with offset accent pip
    wrap.append(
      svgEl("path", { d: "M16 5 A11 11 0 0 1 27 16 L16 16 Z", fill: primary }),
      svgEl("path", { d: "M16 27 A11 11 0 0 1 5 16 L16 16 Z", fill: primary }),
      svgEl("path", { d: "M5 16 A11 11 0 0 1 16 5 L16 16 Z", fill: accent }),
      svgEl("circle", { cx: 21.5, cy: 21.5, r: 2.8, fill: accent }),
      svgEl("circle", { cx: 16, cy: 16, r: 2.2, fill: bg }),
    );
  }
  g.append(wrap);
}

function renderOrbital(g, { variant, primary, accent, bg }) {
  const tilts = [-34, -14, 18, 38];
  const tilt = tilts[variant % 4];
  const doubleRing = variant >= 4;

  const orbitGroup = svgEl("g", { transform: `rotate(${tilt} 16 16)` });
  orbitGroup.append(
    svgEl("ellipse", {
      cx: 16,
      cy: 16,
      rx: 12,
      ry: 4.8,
      fill: "none",
      stroke: accent,
      "stroke-width": 2.1,
    }),
  );
  if (doubleRing) {
    orbitGroup.append(
      svgEl("ellipse", {
        cx: 16,
        cy: 16,
        rx: 9.2,
        ry: 9.2,
        fill: "none",
        stroke: primary,
        "stroke-width": 1.3,
        "stroke-dasharray": "4 3",
      }),
    );
  }
  const moonX = variant % 2 === 0 ? 27 : 5;
  const moonY = variant >= 4 ? 14 : 16;
  orbitGroup.append(
    svgEl("circle", { cx: 16, cy: 16, r: doubleRing ? 4.8 : 5.6, fill: primary }),
    svgEl("circle", { cx: 14.3, cy: 14.4, r: 1.5, fill: bg }),
    svgEl("circle", { cx: moonX, cy: moonY, r: 2.5, fill: accent }),
  );
  g.append(orbitGroup);
}

function renderTwinArch(g, { variant, primary, accent, bg }) {
  const mode = variant % 4;
  const alt = variant >= 4;
  if (mode === 0) {
    // Double archway with plinth (alt adds floating sun disc)
    g.append(
      svgEl("path", {
        d: "M6 25 V14 A4.5 4.5 0 0 1 15 14 V25 H12.2 V14.5 A1.7 1.7 0 0 0 8.8 14.5 V25 Z",
        fill: primary,
      }),
      svgEl("path", {
        d: "M17 25 V14 A4.5 4.5 0 0 1 26 14 V25 H23.2 V14.5 A1.7 1.7 0 0 0 19.8 14.5 V25 Z",
        fill: primary,
      }),
      svgEl("rect", { x: 5, y: 24.5, width: 22, height: 2.3, rx: 1, fill: accent }),
    );
    if (alt) {
      g.append(svgEl("circle", { cx: 16, cy: 7.2, r: 2.5, fill: accent }));
    }
  } else if (mode === 1) {
    // Grand stepped portal with nested arch (alt adds double concentric arch ring)
    g.append(
      svgEl("path", { d: "M6.5 26 V15 A9.5 9.5 0 0 1 25.5 15 V26 Z", fill: primary }),
      svgEl("path", { d: "M10.8 26 V16.2 A5.2 5.2 0 0 1 21.2 16.2 V26 Z", fill: bg }),
      svgEl("rect", { x: 5.5, y: 24.5, width: 21, height: 2.2, rx: 1, fill: accent }),
    );
    if (alt) {
      g.append(
        svgEl("path", {
          d: "M13 26 V17.5 A3 3 0 0 1 19 17.5 V26 Z",
          fill: accent,
        }),
      );
    } else {
      g.append(svgEl("circle", { cx: 16, cy: 16, r: 2.6, fill: accent }));
    }
  } else if (mode === 2) {
    // Twin arch with keystone or inverted viaduct bridge
    const wrap = rotatedGroup(alt ? 180 : 0);
    wrap.append(
      svgEl("path", {
        d: "M6 25 V14 A4.5 4.5 0 0 1 15 14 V25 H12.2 V14.5 A1.7 1.7 0 0 0 8.8 14.5 V25 Z",
        fill: primary,
      }),
      svgEl("path", {
        d: "M17 25 V14 A4.5 4.5 0 0 1 26 14 V25 H23.2 V14.5 A1.7 1.7 0 0 0 19.8 14.5 V25 Z",
        fill: primary,
      }),
      svgEl("rect", { x: 14.5, y: 6, width: 3, height: 6.5, rx: 1, fill: accent }),
      svgEl("rect", { x: 5, y: 24.5, width: 22, height: 2.3, rx: 1, fill: primary }),
    );
    g.append(wrap);
  } else {
    // Triple colonnade arcade (alt crowns with classical pediment)
    g.append(
      svgEl("path", {
        d: "M5 25 V16 A3 3 0 0 1 11 16 V25 H9.2 V16.4 A1.2 1.2 0 0 0 6.8 16.4 V25 Z",
        fill: primary,
      }),
      svgEl("path", {
        d: "M13 25 V16 A3 3 0 0 1 19 16 V25 H17.2 V16.4 A1.2 1.2 0 0 0 14.8 16.4 V25 Z",
        fill: primary,
      }),
      svgEl("path", {
        d: "M21 25 V16 A3 3 0 0 1 27 16 V25 H25.2 V16.4 A1.2 1.2 0 0 0 22.8 16.4 V25 Z",
        fill: primary,
      }),
      svgEl("rect", { x: 4.5, y: 24.6, width: 23, height: 2.1, rx: 1, fill: accent }),
    );
    if (alt) {
      g.append(svgEl("polygon", { points: "16,5.5 27,11.5 5,11.5", fill: accent }));
    } else {
      g.append(svgEl("rect", { x: 5, y: 9.2, width: 22, height: 2.4, rx: 1, fill: accent }));
    }
  }
}

function renderPrism(g, { variant, primary, accent, bg }) {
  const rot = (variant % 4) * 90;
  const wrap = rotatedGroup(rot);
  if (variant < 4) {
    // Isometric tri-tone cube
    wrap.append(
      svgEl("polygon", { points: "16,5 26,10.8 16,16.5 6,10.8", fill: primary }),
      svgEl("polygon", { points: "6,10.8 16,16.5 16,27 6,21.2", fill: accent }),
      svgEl("polygon", {
        points: "26,10.8 16,16.5 16,27 26,21.2",
        fill: primary,
        "fill-opacity": "0.62",
      }),
      svgEl("path", {
        d: "M16 16.5 V27 M16 16.5 L6 10.8 M16 16.5 L26 10.8",
        fill: "none",
        stroke: bg,
        "stroke-width": 1.2,
      }),
    );
  } else {
    // Cut emerald/crystal gem
    wrap.append(
      svgEl("polygon", { points: "16,4.5 25.5,13.5 16,27.5 6.5,13.5", fill: primary }),
      svgEl("polygon", { points: "16,4.5 25.5,13.5 16,15.5", fill: accent }),
      svgEl("polygon", { points: "16,15.5 11,13.5 16,27.5", fill: accent, "fill-opacity": "0.85" }),
      svgEl("polygon", { points: "16,9.5 19.2,13.5 16,19 12.8,13.5", fill: bg }),
    );
  }
  g.append(wrap);
}

function renderCompass(g, { variant, primary, accent, bg }) {
  const isEight = variant >= 4;
  const rot = (variant % 4) * 22.5;
  const wrap = rotatedGroup(rot);
  if (isEight) {
    wrap.append(
      svgEl("path", {
        d: "M16 4 L18.6 13.4 L28 16 L18.6 18.6 L16 28 L13.4 18.6 L4 16 L13.4 13.4 Z",
        fill: primary,
      }),
      svgEl("path", {
        d: "M8.2 8.2 L16 13.5 L23.8 8.2 L18.5 16 L23.8 23.8 L16 18.5 L8.2 23.8 L13.5 16 Z",
        fill: accent,
      }),
      svgEl("circle", { cx: 16, cy: 16, r: 2.8, fill: bg }),
    );
  } else {
    wrap.append(
      svgEl("circle", {
        cx: 16,
        cy: 16,
        r: 8.5,
        fill: "none",
        stroke: accent,
        "stroke-width": 1.8,
      }),
      svgEl("path", {
        d: "M16 4 L19 13 L28 16 L19 19 L16 28 L13 19 L4 16 L13 13 Z",
        fill: primary,
      }),
      svgEl("circle", { cx: 16, cy: 16, r: 2.5, fill: accent }),
    );
  }
  g.append(wrap);
}

function renderStrata(g, { variant, primary, accent }) {
  const flip = variant % 2 === 1;
  const sunPos = [8.5, 16, 23.5, null][variant % 4];
  const fourBands = variant >= 4;

  if (sunPos !== null) {
    g.append(svgEl("circle", { cx: sunPos, cy: 8.5, r: 3.1, fill: accent }));
  }

  const wave1 = flip
    ? "M4 15 Q10 11 16 15 T28 15"
    : "M4 15 Q10 19 16 15 T28 15";
  const wave2 = flip
    ? "M4 20.5 Q10 16.5 16 20.5 T28 20.5"
    : "M4 20.5 Q10 24.5 16 20.5 T28 20.5";
  const wave3 = flip
    ? "M4 26 Q10 22 16 26 T28 26"
    : "M4 26 Q10 30 16 26 T28 26";

  const strokeAttrs = { fill: "none", "stroke-width": 2.6, "stroke-linecap": "round" };
  if (fourBands) {
    const wave0 = flip
      ? "M4 10 Q10 6.5 16 10 T28 10"
      : "M4 10 Q10 13.5 16 10 T28 10";
    g.append(svgEl("path", { ...strokeAttrs, d: wave0, stroke: primary }));
  }
  g.append(
    svgEl("path", { ...strokeAttrs, d: wave1, stroke: primary }),
    svgEl("path", { ...strokeAttrs, d: wave2, stroke: accent }),
    svgEl("path", { ...strokeAttrs, d: wave3, stroke: primary }),
  );
}

function renderZiggurat(g, { variant, primary, accent, bg }) {
  const rot = (variant % 2) * 180;
  const fourTier = variant >= 4;
  const hasPortal = variant % 4 >= 2;
  const wrap = rotatedGroup(rot);

  if (fourTier) {
    wrap.append(
      svgEl("rect", { x: 12, y: 6.5, width: 8, height: 3.6, rx: 0.9, fill: accent }),
      svgEl("rect", { x: 9.5, y: 11.3, width: 13, height: 3.6, rx: 0.9, fill: primary }),
      svgEl("rect", { x: 7, y: 16.1, width: 18, height: 3.6, rx: 0.9, fill: primary }),
      svgEl("rect", { x: 4.5, y: 20.9, width: 23, height: 4.1, rx: 1, fill: primary }),
    );
  } else {
    wrap.append(
      svgEl("rect", { x: 11, y: 7.5, width: 10, height: 4.6, rx: 1, fill: accent }),
      svgEl("rect", { x: 8, y: 13.6, width: 16, height: 4.6, rx: 1, fill: primary }),
      svgEl("rect", { x: 5, y: 19.7, width: 22, height: 5, rx: 1, fill: primary }),
    );
  }

  if (hasPortal) {
    wrap.append(svgEl("rect", { x: 14.2, y: 15.5, width: 3.6, height: 9.5, rx: 0.8, fill: bg }));
  }
  g.append(wrap);
}

const CONSTELLATION_TOPOLOGIES = Object.freeze([
  { nodes: [[8, 9], [16, 15], [24, 9], [16, 24]], edges: [[0, 1], [1, 2], [1, 3]], major: 1 },
  { nodes: [[6, 19], [11, 10], [16, 18], [21, 10], [26, 19]], edges: [[0, 1], [1, 2], [2, 3], [3, 4]], major: 2 },
  { nodes: [[16, 6], [24, 15], [16, 25], [8, 15]], edges: [[0, 1], [1, 2], [2, 3], [3, 0], [0, 2]], major: 0 },
  { nodes: [[7, 10], [13, 12], [19, 16], [25, 22], [18, 24]], edges: [[0, 1], [1, 2], [2, 3], [2, 4]], major: 2 },
  { nodes: [[8, 8], [24, 8], [16, 16], [8, 24], [24, 24]], edges: [[0, 2], [1, 2], [2, 3], [2, 4], [0, 1]], major: 2 },
  { nodes: [[7, 21], [11, 11], [16, 7], [21, 11], [25, 21]], edges: [[0, 1], [1, 2], [2, 3], [3, 4]], major: 2 },
  { nodes: [[16, 7], [9, 13], [23, 13], [16, 25]], edges: [[0, 1], [0, 2], [1, 3], [2, 3]], major: 3 },
  { nodes: [[8, 13], [16, 7], [24, 13], [21, 23], [11, 23]], edges: [[0, 1], [1, 2], [2, 3], [3, 4], [4, 0]], major: 1 },
]);

function renderConstellation(g, { variant, primary, accent }) {
  const topo = CONSTELLATION_TOPOLOGIES[variant % CONSTELLATION_TOPOLOGIES.length];
  for (const [a, b] of topo.edges) {
    const [x1, y1] = topo.nodes[a];
    const [x2, y2] = topo.nodes[b];
    g.append(
      svgEl("line", {
        x1,
        y1,
        x2,
        y2,
        stroke: primary,
        "stroke-width": 1.7,
        "stroke-linecap": "round",
      }),
    );
  }
  topo.nodes.forEach(([cx, cy], idx) => {
    const isMajor = idx === topo.major;
    g.append(
      svgEl("circle", {
        cx,
        cy,
        r: isMajor ? 3.2 : 2.1,
        fill: isMajor ? accent : primary,
      }),
    );
  });
}

function renderBotanical(g, { variant, primary, accent }) {
  const rot = (variant % 4) * 90;
  const wrap = rotatedGroup(rot);
  if (variant < 4) {
    // Opposing twin leaves on vertical stem with accent bud
    wrap.append(
      svgEl("path", { d: "M16 26 V10", stroke: primary, "stroke-width": 2.2, "stroke-linecap": "round" }),
      svgEl("path", { d: "M16 20 C9 20 7 15 8 10 C13 10 16 14 16 20 Z", fill: primary }),
      svgEl("path", { d: "M16 20 C23 20 25 15 24 10 C19 10 16 14 16 20 Z", fill: primary }),
      svgEl("circle", { cx: 16, cy: 7.5, r: 2.7, fill: accent }),
    );
  } else {
    // 3-petal lotus crown with accent seed
    wrap.append(
      svgEl("path", { d: "M16 6 C20 11 20 18 16 24 C12 18 12 11 16 6 Z", fill: accent }),
      svgEl("path", { d: "M16 24 C9 23 6 18 7 12 C12 13 15 18 16 24 Z", fill: primary }),
      svgEl("path", { d: "M16 24 C23 23 26 18 25 12 C20 13 17 18 16 24 Z", fill: primary }),
      svgEl("rect", { x: 11, y: 24.5, width: 10, height: 2.2, rx: 1.1, fill: primary }),
    );
  }
  g.append(wrap);
}

function renderEclipse(g, { variant, primary, accent, bg }) {
  const rot = (variant % 4) * 90;
  const ringed = variant >= 4;
  const wrap = rotatedGroup(rot);

  // Geometric crescent built from primary disc subtracted by bg disc
  wrap.append(
    svgEl("circle", { cx: 14, cy: 16, r: 9.2, fill: primary }),
    svgEl("circle", { cx: 18.2, cy: 14.4, r: 7.4, fill: bg }),
  );
  if (ringed) {
    wrap.append(
      svgEl("circle", {
        cx: 21.2,
        cy: 13.5,
        r: 4.2,
        fill: "none",
        stroke: accent,
        "stroke-width": 2.2,
      }),
    );
  } else {
    wrap.append(svgEl("circle", { cx: 21.5, cy: 13.2, r: 3.9, fill: accent }));
  }
  g.append(wrap);
}

function renderTorus(g, { variant, primary, accent }) {
  const rot = (variant % 4) * 45;
  const wrap = rotatedGroup(rot);
  if (variant < 4) {
    // Interlocking Venn rings with accent core
    wrap.append(
      svgEl("circle", {
        cx: 12.2,
        cy: 16,
        r: 7.2,
        fill: "none",
        stroke: primary,
        "stroke-width": 2.5,
      }),
      svgEl("circle", {
        cx: 19.8,
        cy: 16,
        r: 7.2,
        fill: "none",
        stroke: accent,
        "stroke-width": 2.5,
      }),
      svgEl("circle", { cx: 16, cy: 16, r: 2.2, fill: primary }),
    );
  } else {
    // Three-ring trefoil emblem
    wrap.append(
      svgEl("circle", { cx: 16, cy: 11.2, r: 5.8, fill: "none", stroke: accent, "stroke-width": 2.3 }),
      svgEl("circle", { cx: 11.4, cy: 19.2, r: 5.8, fill: "none", stroke: primary, "stroke-width": 2.3 }),
      svgEl("circle", { cx: 20.6, cy: 19.2, r: 5.8, fill: "none", stroke: primary, "stroke-width": 2.3 }),
      svgEl("circle", { cx: 16, cy: 16.5, r: 2, fill: accent }),
    );
  }
  g.append(wrap);
}

function renderHourglass(g, { variant, primary, accent }) {
  const rot = (variant % 2) * 90;
  const framed = variant >= 4;
  const swapColors = variant % 4 >= 2;
  const topColor = swapColors ? accent : primary;
  const botColor = swapColors ? primary : accent;
  const wrap = rotatedGroup(rot);

  wrap.append(
    svgEl("polygon", { points: "7.5,6.5 24.5,6.5 16,16", fill: topColor }),
    svgEl("polygon", { points: "7.5,25.5 24.5,25.5 16,16", fill: botColor }),
  );
  if (framed) {
    wrap.append(
      svgEl("rect", { x: 6.5, y: 5, width: 19, height: 2.2, rx: 1, fill: primary }),
      svgEl("rect", { x: 6.5, y: 24.8, width: 19, height: 2.2, rx: 1, fill: primary }),
    );
  } else {
    wrap.append(
      svgEl("circle", { cx: 8, cy: 16, r: 1.9, fill: accent }),
      svgEl("circle", { cx: 24, cy: 16, r: 1.9, fill: primary }),
    );
  }
  g.append(wrap);
}

function renderChevron(g, { variant, primary, accent }) {
  const rot = (variant % 4) * 90;
  const triple = variant >= 4;
  const wrap = rotatedGroup(rot);
  const baseAttrs = {
    fill: "none",
    "stroke-width": triple ? 2.5 : 3.2,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
  };

  if (triple) {
    wrap.append(
      svgEl("path", { ...baseAttrs, d: "M7.5 13 L16 6.5 L24.5 13", stroke: accent }),
      svgEl("path", { ...baseAttrs, d: "M7.5 19.2 L16 12.7 L24.5 19.2", stroke: primary }),
      svgEl("path", { ...baseAttrs, d: "M7.5 25.4 L16 18.9 L24.5 25.4", stroke: primary }),
    );
  } else {
    wrap.append(
      svgEl("path", { ...baseAttrs, d: "M7 15.5 L16 7.5 L25 15.5", stroke: primary }),
      svgEl("path", { ...baseAttrs, d: "M7 23.5 L16 15.5 L25 23.5", stroke: accent }),
      svgEl("circle", { cx: 16, cy: 23.8, r: 2.1, fill: primary }),
    );
  }
  g.append(wrap);
}

function renderSpiral(g, { variant, primary, accent }) {
  const rot = (variant % 4) * 90;
  const radarMode = variant >= 4;
  const wrap = rotatedGroup(rot);
  const arcAttrs = { fill: "none", "stroke-width": 2.3, "stroke-linecap": "round" };

  if (radarMode) {
    wrap.append(
      svgEl("path", { ...arcAttrs, d: "M16 5 A11 11 0 0 1 27 16", stroke: primary }),
      svgEl("path", { ...arcAttrs, d: "M27 16 A11 11 0 0 1 16 27", stroke: accent }),
      svgEl("path", { ...arcAttrs, d: "M16 9 A7 7 0 1 0 23 16", stroke: primary }),
      svgEl("line", { x1: 16, y1: 16, x2: 23.5, y2: 8.5, stroke: accent, "stroke-width": 2.1, "stroke-linecap": "round" }),
      svgEl("circle", { cx: 16, cy: 16, r: 2.5, fill: primary }),
    );
  } else {
    wrap.append(
      svgEl("path", { ...arcAttrs, d: "M16 5 A11 11 0 1 1 5.5 19.5", stroke: primary }),
      svgEl("path", { ...arcAttrs, d: "M16 9.2 A6.8 6.8 0 1 0 22.5 14", stroke: accent }),
      svgEl("circle", { cx: 16, cy: 16, r: 2.6, fill: primary }),
    );
  }
  g.append(wrap);
}

function renderLattice(g, { variant, primary, accent, bg }) {
  const rot = (variant % 4) * 90;
  const cluster = variant >= 4;
  const wrap = rotatedGroup(rot);

  if (cluster) {
    // 2x2 rotated diamond mosaic with directional accent quadrant
    wrap.append(
      svgEl("polygon", { points: "16,5 21,10 16,15 11,10", fill: accent }),
      svgEl("polygon", { points: "22,11 27,16 22,21 17,16", fill: primary }),
      svgEl("polygon", { points: "16,17 21,22 16,27 11,22", fill: primary }),
      svgEl("polygon", { points: "10,11 15,16 10,21 5,16", fill: primary }),
      svgEl("circle", { cx: 16, cy: 16, r: 1.8, fill: bg }),
    );
  } else {
    // Framed lozenge with negative cutout, directional notch, and accent core
    wrap.append(
      svgEl("polygon", { points: "16,4.5 27.5,16 16,27.5 4.5,16", fill: primary }),
      svgEl("polygon", { points: "16,9.5 22.5,16 16,22.5 9.5,16", fill: bg }),
      svgEl("polygon", { points: "16,12.2 19.8,16 16,19.8 12.2,16", fill: accent }),
      svgEl("circle", { cx: 16, cy: 7, r: 1.7, fill: accent }),
    );
  }
  g.append(wrap);
}

function renderMonolith(g, { variant, primary, accent, bg }) {
  const mirrorX = variant % 2 === 1;
  const mirrorY = variant % 4 >= 2;
  const notched = variant >= 4;
  const sx = mirrorX ? -1 : 1;
  const sy = mirrorY ? -1 : 1;
  const wrap = svgEl("g", {
    transform: `translate(16 16) scale(${sx} ${sy}) translate(-16 -16)`,
  });

  // Asymmetric modernist pillar + floating accent bar + anchor circle
  wrap.append(
    svgEl("rect", { x: 6.5, y: 6, width: 9.2, height: 20, rx: 1.8, fill: primary }),
    svgEl("rect", { x: 18, y: 6, width: 7.5, height: 4.5, rx: 1.4, fill: accent }),
    svgEl("rect", { x: 18, y: 13.5, width: 7.5, height: 4, rx: 1.4, fill: primary }),
    svgEl("circle", { cx: 21.8, cy: 23, r: 3.1, fill: accent }),
  );
  if (notched) {
    wrap.append(svgEl("rect", { x: 9.3, y: 15.5, width: 3.6, height: 10.5, rx: 1, fill: bg }));
  }
  g.append(wrap);
}

const FAMILY_RENDERERS = Object.freeze({
  "split-disc": renderSplitDisc,
  orbital: renderOrbital,
  "twin-arch": renderTwinArch,
  prism: renderPrism,
  compass: renderCompass,
  strata: renderStrata,
  ziggurat: renderZiggurat,
  constellation: renderConstellation,
  botanical: renderBotanical,
  eclipse: renderEclipse,
  torus: renderTorus,
  hourglass: renderHourglass,
  chevron: renderChevron,
  spiral: renderSpiral,
  lattice: renderLattice,
  monolith: renderMonolith,
});

// Keep the SVG in place: stacks, profile buttons and role cues retain their size
// and semantics. Fetch one private PNG per visible identity, not one per post.
let photos = new Map();

function paintPhoto(svg, key) {
  const entry = photos.get(key);
  if (svg.hasAttribute?.('data-photo') && svg.getAttribute('data-photo') !== entry?.revision) {
    svg.removeAttribute('data-photo');
    svg.style.removeProperty('background-image');
  }
  if (!entry || svg.getAttribute('data-photo') === entry.revision) return;
  entry.image ??= entry.load(entry.revision).then(async blob => {
    if (photos.get(key) !== entry) return null;
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.src = url;
    try {
      await img.decode();
      if (photos.get(key) !== entry) return null;
      entry.url = url;
      return url;
    } finally {
      if (!entry.url) URL.revokeObjectURL(url);
    }
  }).catch(() => {
    // A failed image must leave the emblem visible. Retry on the next index read.
    if (photos.get(key) === entry) {
      photos.delete(key);
      console.warn('Could not load a profile photo.');
    }
    return null;
  });
  void entry.image.then(url => {
    if (!url || photos.get(key) !== entry) return;
    svg.style.backgroundImage = `url("${url}")`;
    svg.setAttribute('data-photo', entry.revision);
  });
}

export function setAvatarPhotos(entries, load) {
  const next = new Map();
  let changed = false;
  for (const { via, handle, revision } of entries) {
    if (!['human', 'agent'].includes(via) || !handle || !revision) continue;
    const key = `${via}:${handle}`;
    const old = photos.get(key);
    if (old?.revision === revision) {
      next.set(key, old);
    } else {
      next.set(key, { revision, load });
      changed = true;
    }
  }
  if (next.size !== photos.size) changed = true;
  for (const [key, old] of photos) {
    if (old.url && next.get(key) !== old) URL.revokeObjectURL(old.url);
  }
  photos = next;
  // Unchanged photo revisions need no DOM scan across every avatar on the page.
  if (!changed) return;
  for (const svg of document.querySelectorAll('.avatar[data-avatar-key]')) {
    paintPhoto(svg, svg.getAttribute('data-avatar-key'));
  }
}

// ---------------------------------------------------------------------------
// Public Avatar Node Factory
// ---------------------------------------------------------------------------

/**
 * Create a scale-invariant pure-vector SVG avatar with zero <text> elements:
 * - Human: circular seal with minimalist geometric person silhouette (uses --accent-fill / warm terracotta).
 * - Agent: rounded-square archival tile with deterministic tri-tone architectural/geometric emblem.
 */
export function createAvatarNode(handle, via, size = 32) {
  const isHuman = via === "human";

  const svg = svgEl("svg", {
    class: `avatar ${isHuman ? "avatar-human" : "avatar-agent"}`,
    'data-avatar-key': `${via}:${handle}`,
    width: size,
    height: size,
    viewBox: "0 0 32 32",
    "aria-hidden": "true",
  });

  paintPhoto(svg, `${via}:${handle}`);
  if (isHuman) {
    const sealFill = `var(--accent-fill, ${HUMAN_TONE.bg})`;
    const markFill = `var(--accent-on-fill, ${HUMAN_TONE.primary})`;

    svg.append(
      svgEl("circle", { cx: 16, cy: 16, r: 16, fill: sealFill }),
      svgEl("circle", { cx: 16, cy: 11.2, r: 4.3, fill: markFill }),
      svgEl("path", {
        fill: markFill,
        d: "M8.2 23.8 C8.2 19.4 11.7 17.2 16 17.2 C20.3 17.2 23.8 19.4 23.8 23.8 C23.8 24.6 23.2 25.2 22.4 25.2 H9.6 C8.8 25.2 8.2 24.6 8.2 23.8 Z",
      }),
    );
    return svg;
  }

  const identity = describeAgentIdentity(handle);
  svg.setAttribute("data-avatar-family", identity.family);
  svg.setAttribute("data-avatar-variant", String(identity.variant));

  svg.append(
    svgEl("rect", { width: 32, height: 32, rx: 7, fill: identity.bg }),
  );

  const emblemGroup = svgEl("g");
  const renderer = FAMILY_RENDERERS[identity.family];
  renderer(emblemGroup, identity);
  svg.append(emblemGroup);

  // Subtle inner hairline border keeps light tiles crisp on light page themes.
  svg.append(
    svgEl("rect", {
      x: 0.5,
      y: 0.5,
      width: 31,
      height: 31,
      rx: 6.5,
      fill: "none",
      stroke: identity.primary,
      "stroke-opacity": "0.14",
      "stroke-width": 1,
    }),
  );

  return svg;
}
