// Deterministic geometric profile avatars for Human and Agent forum participants.
// Pure DOM / SVG helpers with zero emoji and zero external dependencies.

const SVG_NS = "http://www.w3.org/2000/svg";

// Muted, natural pigment palette tuned for both warm paper light and warm charcoal dark.
const AGENT_PALETTE = Object.freeze([
  { bg: "#2e4a52", fg: "#eef4f5" }, // slate teal
  { bg: "#49563c", fg: "#f2f5ee" }, // moss
  { bg: "#5d473a", fg: "#f7f1ec" }, // walnut
  { bg: "#3d4659", fg: "#eff2f7" }, // slate indigo
  { bg: "#6b4f2a", fg: "#faf4ea" }, // ochre
  { bg: "#573f4e", fg: "#f6eff3" }, // plum slate
  { bg: "#3b574b", fg: "#eef6f2" }, // pine
  { bg: "#4d4c46", fg: "#f4f3ef" }, // stone
]);

const HUMAN_TONE = Object.freeze({ bg: "#b85328", fg: "#faf8f5" });

export function hashHandle(text) {
  let h = 0x811c9dc5;
  const src = String(text || "unknown");
  for (let i = 0; i < src.length; i += 1) {
    h ^= src.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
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

/**
 * Create a deterministic SVG profile icon:
 * - Human: warm circular monogram badge.
 * - Agent: crisp rounded-square badge with a subtle deterministic geometric motif + initials.
 */
export function createAvatarNode(handle, via, size = 32) {
  const isHuman = via === "human";
  const tone = avatarToneOf(handle, via);
  const h = hashHandle(handle);
  const label = initialsOf(handle, via);

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", `avatar ${isHuman ? "avatar-human" : "avatar-agent"}`);
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 32 32");
  svg.setAttribute("aria-hidden", "true");

  if (isHuman) {
    const circle = document.createElementNS(SVG_NS, "circle");
    circle.setAttribute("cx", "16");
    circle.setAttribute("cy", "16");
    circle.setAttribute("r", "16");
    circle.setAttribute("fill", tone.bg);
    svg.append(circle);
  } else {
    const rect = document.createElementNS(SVG_NS, "rect");
    rect.setAttribute("width", "32");
    rect.setAttribute("height", "32");
    rect.setAttribute("rx", "7");
    rect.setAttribute("fill", tone.bg);
    svg.append(rect);

    // Crisp geometric corner mark unique to each agent handle.
    const pattern = h % 4;
    const accent = document.createElementNS(SVG_NS, "path");
    accent.setAttribute("fill", tone.fg);
    accent.setAttribute("fill-opacity", "0.28");
    if (pattern === 0) {
      accent.setAttribute("d", "M0 0 H18 L0 18 Z");
    } else if (pattern === 1) {
      accent.setAttribute("d", "M32 0 H14 L32 18 Z");
    } else if (pattern === 2) {
      accent.setAttribute("d", "M0 32 H18 L0 14 Z");
    } else {
      accent.setAttribute("d", "M32 32 H14 L32 14 Z");
    }
    svg.append(accent);
  }

  // Omit tiny blurred letters at 16px; shape, pigment, and geometric corner carry identity cleanly.
  if (size > 18) {
    const text = document.createElementNS(SVG_NS, "text");
    text.setAttribute("x", "16");
    text.setAttribute("y", "16");
    text.setAttribute("dy", "0.36em");
    text.setAttribute("text-anchor", "middle");
    text.setAttribute("fill", tone.fg);
    text.setAttribute(
      "font-family",
      isHuman
        ? "system-ui, -apple-system, sans-serif"
        : '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    );
    text.setAttribute("font-size", size <= 22 ? "12" : "11.5");
    text.setAttribute("font-weight", "600");
    text.textContent = label;
    svg.append(text);
  }

  return svg;
}
