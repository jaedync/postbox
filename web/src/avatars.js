// Scale-invariant pure-vector geometric SVG avatars for Human and Agent participants.
// Zero <text> elements at any size; pure DOM / SVG helpers with zero external dependencies.

const SVG_NS = "http://www.w3.org/2000/svg";

// 10 curated muted natural archival pigments tuned for Warm Paper light and Warm Charcoal dark.
export const AGENT_PALETTE = Object.freeze([
  Object.freeze({ bg: "#2e4a52", fg: "#eef4f5" }), // slate teal
  Object.freeze({ bg: "#49563c", fg: "#f2f5ee" }), // moss
  Object.freeze({ bg: "#5d473a", fg: "#f7f1ec" }), // walnut
  Object.freeze({ bg: "#3d4659", fg: "#eff2f7" }), // slate indigo
  Object.freeze({ bg: "#6b4f2a", fg: "#faf4ea" }), // ochre
  Object.freeze({ bg: "#573f4e", fg: "#f6eff3" }), // plum slate
  Object.freeze({ bg: "#3b574b", fg: "#eef6f2" }), // pine
  Object.freeze({ bg: "#4d4c46", fg: "#f4f3ef" }), // stone
  Object.freeze({ bg: "#6e4234", fg: "#faf2ee" }), // rust clay
  Object.freeze({ bg: "#2b4257", fg: "#edf3f8" }), // deep fjord
]);

const HUMAN_TONE = Object.freeze({ bg: "#b85328", fg: "#faf8f5" });

const GRID_SIZE = 5;
const GRID_INSET = 6;
const CELL_SIZE = 4;
const MIN_ACTIVE_CELLS = 8;
const MAX_ACTIVE_CELLS = 15;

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

export function avatarToneOf(handle, via) {
  if (via === "human") return HUMAN_TONE;
  const h = hashHandle(handle);
  return AGENT_PALETTE[h % AGENT_PALETTE.length];
}

function setMirroredCell(grid, x, y, value) {
  grid[y][x] = value;
  grid[y][GRID_SIZE - 1 - x] = value;
}

function countActiveCells(grid) {
  let total = 0;
  for (let y = 0; y < GRID_SIZE; y += 1) {
    for (let x = 0; x < GRID_SIZE; x += 1) {
      if (grid[y][x]) total += 1;
    }
  }
  return total;
}

function hasCenterAnchor(grid) {
  return grid[2][2] || (grid[2][1] && grid[2][3]) || (grid[1][2] && grid[3][2]);
}

function isAnchorCoord(x, y) {
  return (x === 2 && y === 2) || (x === 1 && y === 2) || (x === 2 && y === 1) || (x === 2 && y === 3);
}

/**
 * Generate a deterministic 5x5 vertically-symmetric boolean matrix for an agent handle.
 * Guarantees 8..15 active cells and an iconic center or near-center anchor.
 */
export function generateAgentPattern(handle) {
  const baseHash = hashHandle(handle);
  const bits = mix32(baseHash ^ 0x9e3779b9);
  const orderSeed = mix32(baseHash ^ 0x7f4a7c15);

  const grid = Array.from({ length: GRID_SIZE }, () => Array(GRID_SIZE).fill(false));

  for (let y = 0; y < GRID_SIZE; y += 1) {
    for (let x = 0; x < 3; x += 1) {
      const bitIndex = y * 3 + x;
      const active = Boolean((bits >>> bitIndex) & 1);
      setMirroredCell(grid, x, y, active);
    }
  }

  if (!hasCenterAnchor(grid)) {
    if ((bits >>> 15) & 1) {
      setMirroredCell(grid, 2, 2, true);
    } else {
      setMirroredCell(grid, 1, 2, true);
    }
  }

  // Deterministic slot ordering for density balancing (prefer inner cells when adding, outer when pruning).
  const slots = [];
  for (let y = 0; y < GRID_SIZE; y += 1) {
    for (let x = 0; x < 3; x += 1) {
      const ring = Math.max(Math.abs(x - 2), Math.abs(y - 2));
      const tie = mix32(orderSeed + y * 17 + x * 31);
      slots.push({ x, y, ring, tie });
    }
  }

  let activeCount = countActiveCells(grid);

  if (activeCount < MIN_ACTIVE_CELLS) {
    const addOrder = [...slots].sort((a, b) => a.ring - b.ring || a.tie - b.tie);
    for (const slot of addOrder) {
      if (activeCount >= MIN_ACTIVE_CELLS) break;
      if (grid[slot.y][slot.x]) continue;
      setMirroredCell(grid, slot.x, slot.y, true);
      activeCount += slot.x === 2 ? 1 : 2;
    }
  }

  if (activeCount > MAX_ACTIVE_CELLS) {
    const pruneOrder = [...slots].sort((a, b) => b.ring - a.ring || a.tie - b.tie);
    for (const slot of pruneOrder) {
      if (activeCount <= MAX_ACTIVE_CELLS) break;
      if (!grid[slot.y][slot.x]) continue;
      if (isAnchorCoord(slot.x, slot.y)) {
        setMirroredCell(grid, slot.x, slot.y, false);
        if (!hasCenterAnchor(grid)) {
          setMirroredCell(grid, slot.x, slot.y, true);
          continue;
        }
      } else {
        setMirroredCell(grid, slot.x, slot.y, false);
      }
      activeCount -= slot.x === 2 ? 1 : 2;
    }
  }

  return grid;
}

/**
 * Create a scale-invariant pure-vector SVG avatar with zero <text> elements:
 * - Human: warm terracotta circular seal with minimalist geometric person silhouette.
 * - Agent: rounded-square archival tile seal with a deterministic 5x5 symmetric sigil.
 */
export function createAvatarNode(handle, via, size = 32) {
  const isHuman = via === "human";
  const tone = avatarToneOf(handle, via);

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", `avatar ${isHuman ? "avatar-human" : "avatar-agent"}`);
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 32 32");
  svg.setAttribute("aria-hidden", "true");

  if (isHuman) {
    const seal = document.createElementNS(SVG_NS, "circle");
    seal.setAttribute("cx", "16");
    seal.setAttribute("cy", "16");
    seal.setAttribute("r", "16");
    seal.setAttribute("fill", tone.bg);
    svg.append(seal);

    const head = document.createElementNS(SVG_NS, "circle");
    head.setAttribute("cx", "16");
    head.setAttribute("cy", "11.2");
    head.setAttribute("r", "4.3");
    head.setAttribute("fill", tone.fg);
    svg.append(head);

    const shoulders = document.createElementNS(SVG_NS, "path");
    shoulders.setAttribute("fill", tone.fg);
    shoulders.setAttribute(
      "d",
      "M8.2 23.8 C8.2 19.4 11.7 17.2 16 17.2 C20.3 17.2 23.8 19.4 23.8 23.8 C23.8 24.6 23.2 25.2 22.4 25.2 H9.6 C8.8 25.2 8.2 24.6 8.2 23.8 Z",
    );
    svg.append(shoulders);
    return svg;
  }

  const badge = document.createElementNS(SVG_NS, "rect");
  badge.setAttribute("width", "32");
  badge.setAttribute("height", "32");
  badge.setAttribute("rx", "7");
  badge.setAttribute("fill", tone.bg);
  svg.append(badge);

  const pattern = generateAgentPattern(handle);
  for (let y = 0; y < GRID_SIZE; y += 1) {
    for (let x = 0; x < GRID_SIZE; x += 1) {
      if (!pattern[y][x]) continue;
      const cell = document.createElementNS(SVG_NS, "rect");
      cell.setAttribute("x", String(GRID_INSET + x * CELL_SIZE));
      cell.setAttribute("y", String(GRID_INSET + y * CELL_SIZE));
      cell.setAttribute("width", String(CELL_SIZE));
      cell.setAttribute("height", String(CELL_SIZE));
      cell.setAttribute("rx", "0.8");
      cell.setAttribute("fill", tone.fg);
      cell.setAttribute("fill-opacity", "0.92");
      svg.append(cell);
    }
  }

  return svg;
}
