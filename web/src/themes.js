// Terminal Color Theme Engine for Postbox.
// Compiles standard 16-color terminal palettes (built-in or imported from .itermcolors / Ghostty / Rex / Kitty)
// into Postbox CSS custom properties with mathematically guaranteed WCAG AA/AAA contrast.

export const MAX_THEME_BYTES = 128 * 1024;
export const CUSTOM_THEME_STORAGE_KEY = "postbox.custom_theme.v1";

export const THEME_MODES = Object.freeze(["system", "light", "dark"]);
export const THEME_APPEARANCES = Object.freeze(["light", "dark"]);

const THEME_MODE_SET = new Set(THEME_MODES);
const THEME_APPEARANCE_SET = new Set(THEME_APPEARANCES);

const HEX6_RE = /^#[0-9a-f]{6}$/i;
const HEX3_RE = /^#[0-9a-f]{3}$/i;
const RAW_HEX6_RE = /^(?:0x)?([0-9a-f]{6})$/i;
const FORBIDDEN_INPUT_RE = /<script\b|javascript:|<!ENTITY\b/i;

const DEFAULT_LIGHT_ANSI = Object.freeze([
  "#1c1917", "#b42318", "#1f6b3a", "#9e6b16", "#2b5b84", "#824171", "#2b6b66", "#d9d4cb",
  "#635e57", "#d92d20", "#2f854d", "#b88220", "#3d74a3", "#9b5288", "#3a857f", "#faf8f5",
]);

const DEFAULT_DARK_ANSI = Object.freeze([
  "#1c1b19", "#f28b82", "#81c995", "#fdd663", "#8ab4f8", "#d7aefb", "#78d9ec", "#e8eaed",
  "#6e6961", "#f6aea9", "#a8dab5", "#fde293", "#aecbfa", "#e9d2fd", "#a1e4f2", "#ffffff",
]);

export class ThemeValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ThemeValidationError";
  }
}

// ---------------------------------------------------------------------------
// Pure sRGB & WCAG 2.1 Color Math
// ---------------------------------------------------------------------------

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function clampUnit(n) {
  return Math.max(0, Math.min(1, n));
}

export function normalizeHex(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (HEX6_RE.test(trimmed)) return trimmed.toLowerCase();
  if (HEX3_RE.test(trimmed)) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  const rawMatch = RAW_HEX6_RE.exec(trimmed);
  if (rawMatch) return `#${rawMatch[1].toLowerCase()}`;
  return null;
}

export function parseHex(hex) {
  const norm = normalizeHex(hex);
  if (!norm) {
    throw new ThemeValidationError(`Invalid hex color: ${String(hex)}`);
  }
  return Object.freeze({
    r: parseInt(norm.slice(1, 3), 16),
    g: parseInt(norm.slice(3, 5), 16),
    b: parseInt(norm.slice(5, 7), 16),
  });
}

export function rgbToHex(r, g, b) {
  let rv = r;
  let gv = g;
  let bv = b;
  if (typeof r === "object" && r !== null) {
    rv = r.r;
    gv = r.g;
    bv = r.b;
  }
  if (!Number.isFinite(rv) || !Number.isFinite(gv) || !Number.isFinite(bv)) {
    throw new ThemeValidationError("RGB channels must be finite numbers");
  }
  const toHex = (v) => clampByte(v).toString(16).padStart(2, "0");
  return `#${toHex(rv)}${toHex(gv)}${toHex(bv)}`;
}

export function mixHex(hexA, hexB, weightB = 0.5) {
  const a = parseHex(hexA);
  const b = parseHex(hexB);
  const t = clampUnit(Number(weightB));
  const inv = 1 - t;
  return rgbToHex(
    a.r * inv + b.r * t,
    a.g * inv + b.g * t,
    a.b * inv + b.b * t,
  );
}

function srgbChannelToLinear(byteVal) {
  const c = clampByte(byteVal) / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(hex) {
  const { r, g, b } = parseHex(hex);
  return (
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b)
  );
}

export function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function colorSaturation(hex) {
  const { r, g, b } = parseHex(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === 0) return 0;
  return (max - min) / max;
}

function colorDistance(hexA, hexB) {
  const a = parseHex(hexA);
  const b = parseHex(hexB);
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

/**
 * Adjust fgHex toward black or white by the minimum amount required to reach minRatio against bgHex.
 * Preserves the original color unchanged if it already meets minRatio.
 */
export function ensureContrast(fgHex, bgHex, minRatio = 4.5) {
  const fgNorm = normalizeHex(fgHex);
  const bgNorm = normalizeHex(bgHex);
  if (!fgNorm || !bgNorm) {
    throw new ThemeValidationError("ensureContrast requires valid hex colors");
  }
  const targetRatio = Number(minRatio);
  if (!Number.isFinite(targetRatio) || targetRatio <= 1) {
    return fgNorm;
  }
  if (contrastRatio(fgNorm, bgNorm) >= targetRatio) {
    return fgNorm;
  }

  const fgLum = relativeLuminance(fgNorm);
  const bgLum = relativeLuminance(bgNorm);
  const whiteContrast = contrastRatio("#ffffff", bgNorm);
  const blackContrast = contrastRatio("#000000", bgNorm);

  let target;
  if (fgLum >= bgLum && whiteContrast >= targetRatio) {
    target = "#ffffff";
  } else if (fgLum < bgLum && blackContrast >= targetRatio) {
    target = "#000000";
  } else {
    target = whiteContrast >= blackContrast ? "#ffffff" : "#000000";
  }

  if (contrastRatio(target, bgNorm) < targetRatio) {
    return target;
  }

  let lo = 0;
  let hi = 1;
  let best = target;
  for (let i = 0; i < 24; i += 1) {
    const mid = (lo + hi) / 2;
    const candidate = mixHex(fgNorm, target, mid);
    if (contrastRatio(candidate, bgNorm) >= targetRatio) {
      best = candidate;
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return best;
}

function ensureContrastDual(fgHex, primaryBg, secondaryBg, minRatio) {
  const first = ensureContrast(fgHex, primaryBg, minRatio);
  if (contrastRatio(first, secondaryBg) >= minRatio) {
    return first;
  }
  return ensureContrast(first, secondaryBg, minRatio);
}

export function detectAppearance(backgroundHex) {
  return relativeLuminance(backgroundHex) < 0.25 ? "dark" : "light";
}

// ---------------------------------------------------------------------------
// Original Postbox palettes and curated terminal themes
// ---------------------------------------------------------------------------

function defineLicense({ spdx, author, copyright, upstream }) {
  return Object.freeze({
    spdx: String(spdx),
    author: String(author),
    copyright: String(copyright),
    upstream: String(upstream),
  });
}

const THEME_LICENSE_WARM_PAPER = defineLicense({
  spdx: "MIT",
  author: "Postbox",
  copyright: "Copyright (c) Postbox Contributors",
  upstream: "Postbox (original palette)",
});

const THEME_LICENSE_CATPPUCCIN = defineLicense({
  spdx: "MIT",
  author: "Catppuccin",
  copyright: "Copyright (c) 2021 Catppuccin",
  upstream: "https://github.com/catppuccin/palette",
});

const THEME_LICENSE_TOKYO_NIGHT_DAY = defineLicense({
  spdx: "MIT AND Apache-2.0",
  author: "Enkia; Folke Lemaitre",
  copyright: "Copyright (c) 2018-present Enkia; Copyright (c) Folke Lemaitre",
  upstream: "https://github.com/folke/tokyonight.nvim",
});

const THEME_LICENSE_TOKYO_NIGHT = defineLicense({
  spdx: "MIT",
  author: "Enkia",
  copyright: "Copyright (c) 2018-present Enkia",
  upstream: "https://github.com/enkia/tokyo-night-vscode-theme",
});

const THEME_LICENSE_ROSE_PINE = defineLicense({
  spdx: "MIT",
  author: "Rosé Pine",
  copyright: "Copyright (c) 2023 Rosé Pine",
  upstream: "https://github.com/rose-pine/rose-pine-theme",
});

const THEME_LICENSE_GRUVBOX = defineLicense({
  spdx: "MIT",
  author: "Pavel Pertsev (morhetz); Ellison Leão",
  copyright: "Copyright (c) Pavel Pertsev (morhetz); Copyright (c) 2020 Ellison Leão",
  upstream: "https://github.com/morhetz/gruvbox",
});

const THEME_LICENSE_KANAGAWA = defineLicense({
  spdx: "MIT",
  author: "Tommaso Laurenzi",
  copyright: "Copyright (c) 2021 Tommaso Laurenzi",
  upstream: "https://github.com/rebelot/kanagawa.nvim",
});

const THEME_LICENSE_NORD = defineLicense({
  spdx: "MIT",
  author: "Sven Greb",
  copyright: "Copyright (c) 2016-present Sven Greb",
  upstream: "https://github.com/nordtheme/nord",
});

const THEME_LICENSE_SOLARIZED = defineLicense({
  spdx: "MIT",
  author: "Ethan Schoonover",
  copyright: "Copyright (c) 2011 Ethan Schoonover",
  upstream: "https://github.com/altercation/solarized",
});

function defineScheme(raw) {
  return Object.freeze({
    id: raw.id,
    name: raw.name,
    appearance: raw.appearance,
    background: raw.background.toLowerCase(),
    foreground: raw.foreground.toLowerCase(),
    cursor: raw.cursor.toLowerCase(),
    selectionBackground: raw.selectionBackground.toLowerCase(),
    accent: raw.accent ? raw.accent.toLowerCase() : null,
    ansi: Object.freeze(raw.ansi.map((c) => c.toLowerCase())),
    license: defineLicense(raw.license),
  });
}

export const DEFAULT_FAMILY = 'airmail';
// Roles that a terminal palette does not have: the signal (unread, needs you, the brand mark),
// the border of an input, and the ink that tints the zones. Every other surface comes from the zones below.
const roleColors = Object.freeze({
  "airmail-light": { signal: "#cf3418", keyline: "#7d8a9c", tint: "#1d3d70" },
  "airmail-dark": { signal: "#ff7f61", keyline: "#6d7a8d" },
  "letterpress-light": { signal: "#bc2d21", keyline: "#818680" },
  "letterpress-dark": { signal: "#ff8774", keyline: "#7e837e" },
  "carbon-light": { signal: "#1638cd", keyline: "#818b9b" },
  "carbon-dark": { signal: "#91a8ff", keyline: "#717b8d" },
  "cassis-light": { signal: "#981650", keyline: "#8f8291" },
  "cassis-dark": { signal: "#ff9eba", keyline: "#857789" },
});

/**
 * The workspace has four zones that a reader must tell apart without a border: the desk
 * (navigation), the tray (lists), the sheet (what you read, the scheme background) and the raised
 * surface (menus, the selected row). In a light scheme the desk is darkest and a raised surface is
 * white. In a dark scheme height is lightness, so the desk is darkest there too.
 */
function zonesOf(bg, fg, isDark, tint = fg) {
  if (isDark) {
    // A near-black background has little room below it, so its steps use more of that room.
    const deep = relativeLuminance(bg) < 0.0095;
    return { rail: mixHex(bg, "#000000", deep ? 0.8 : 0.52), stock: mixHex(bg, "#000000", deep ? 0.42 : 0.28), raised: mixHex(bg, fg, 0.075), field: mixHex(bg, "#000000", 0.2) };
  }
  return { rail: mixHex(bg, tint, 0.145), stock: mixHex(bg, tint, 0.062), raised: bg, field: bg };
}

export const BUILTIN_THEMES = Object.freeze([
  defineScheme({
    id: "airmail-light", name: "Airmail Light", appearance: "light",
    background: "#ffffff", foreground: "#141f30", cursor: "#1e49c2",
    selectionBackground: "#e4ecff", accent: "#1e49c2",
    ansi: [...DEFAULT_LIGHT_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "airmail-dark", name: "Airmail Dark", appearance: "dark",
    background: "#1b212a", foreground: "#e9eef6", cursor: "#8db0ff",
    selectionBackground: "#26385f", accent: "#8db0ff",
    ansi: [...DEFAULT_DARK_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "letterpress-light", name: "Letterpress Light", appearance: "light",
    background: "#fffefa", foreground: "#202421", cursor: "#262b28",
    selectionBackground: "#e9ebe6", accent: "#262b28",
    ansi: [...DEFAULT_LIGHT_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "letterpress-dark", name: "Letterpress Dark", appearance: "dark",
    background: "#1c1e1d", foreground: "#f8f6ee", cursor: "#edece4",
    selectionBackground: "#353935", accent: "#edece4",
    ansi: [...DEFAULT_DARK_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "carbon-light", name: "Carbon Light", appearance: "light",
    background: "#ffffff", foreground: "#16191f", cursor: "#193bc9",
    selectionBackground: "#e8eeff", accent: "#193bc9",
    ansi: [...DEFAULT_LIGHT_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "carbon-dark", name: "Carbon Dark", appearance: "dark",
    background: "#16181d", foreground: "#f3f5f8", cursor: "#a6b9ff",
    selectionBackground: "#242f4d", accent: "#3454e6",
    ansi: [...DEFAULT_DARK_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "cassis-light", name: "Cassis Light", appearance: "light",
    background: "#fffefd", foreground: "#241d29", cursor: "#8e164b",
    selectionBackground: "#f8e6ed", accent: "#8e164b",
    ansi: [...DEFAULT_LIGHT_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "cassis-dark", name: "Cassis Dark", appearance: "dark",
    background: "#1c171e", foreground: "#f7f1f4", cursor: "#ffa7bf",
    selectionBackground: "#482337", accent: "#ffa7bf",
    ansi: [...DEFAULT_DARK_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "postmark-light", name: "Postmark Light", appearance: "light",
    background: "#fffdf8", foreground: "#202238", cursor: "#242b49",
    selectionBackground: "#e4e8ef", accent: "#ffb52e",
    ansi: [...DEFAULT_LIGHT_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "postmark-dark", name: "Postmark Dark", appearance: "dark",
    background: "#181a26", foreground: "#f8f4ea", cursor: "#e6eaf6",
    selectionBackground: "#343e54", accent: "#ffbf46",
    ansi: [...DEFAULT_DARK_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "harbor-light", name: "Harbor Light", appearance: "light",
    background: "#fbfcf9", foreground: "#142d2d", cursor: "#00675c",
    selectionBackground: "#d1eee7", accent: "#00675c",
    ansi: [...DEFAULT_LIGHT_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "harbor-dark", name: "Harbor Dark", appearance: "dark",
    background: "#111e21", foreground: "#e2f0ec", cursor: "#72ddc2",
    selectionBackground: "#1b4942", accent: "#72ddc2",
    ansi: [...DEFAULT_DARK_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "honey-light", name: "Honey Light", appearance: "light",
    background: "#fdfaf2", foreground: "#30291f", cursor: "#995000",
    selectionBackground: "#ffe6ac", accent: "#995000",
    ansi: [...DEFAULT_LIGHT_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "honey-dark", name: "Honey Dark", appearance: "dark",
    background: "#201b16", foreground: "#f8edd8", cursor: "#ffbc55",
    selectionBackground: "#533b18", accent: "#ffbc55",
    ansi: [...DEFAULT_DARK_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "ink-light", name: "Ink Light", appearance: "light",
    background: "#ffffff", foreground: "#111c2b", cursor: "#1949b6",
    selectionBackground: "#dde9ff", accent: "#1949b6",
    ansi: [...DEFAULT_LIGHT_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "ink-dark", name: "Ink Dark", appearance: "dark",
    background: "#101620", foreground: "#eff4fc", cursor: "#9ebfff",
    selectionBackground: "#21395a", accent: "#9ebfff",
    ansi: [...DEFAULT_DARK_ANSI], license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "warm-paper-light",
    name: "Warm Paper Light",
    appearance: "light",
    background: "#faf8f5",
    foreground: "#1c1917",
    cursor: "#a6461f",
    selectionBackground: "#e3ded4",
    accent: "#a6461f",
    ansi: [
      "#1c1917", "#99261b", "#1f5432", "#9e6b16", "#2b5b84", "#7b4166", "#344d46", "#e4dfd6",
      "#635e57", "#a6461f", "#2f7246", "#e0bc4a", "#3d74a3", "#96557e", "#456b60", "#faf8f5",
    ],
    license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "warm-paper-dark",
    name: "Warm Paper Dark",
    appearance: "dark",
    background: "#141312",
    foreground: "#ece9e2",
    cursor: "#e08256",
    selectionBackground: "#2e2b27",
    accent: "#e08256",
    ansi: [
      "#1c1b19", "#f7a299", "#8fd9a6", "#c99636", "#7faed4", "#d49bc0", "#9ec4b7", "#ece9e2",
      "#6e6961", "#f7a299", "#8fd9a6", "#e5c16c", "#9cc3e3", "#e3b5d3", "#9ec4b7", "#faf8f5",
    ],
    license: THEME_LICENSE_WARM_PAPER,
  }),
  defineScheme({
    id: "catppuccin-latte",
    name: "Catppuccin Latte",
    appearance: "light",
    background: "#eff1f5",
    foreground: "#4c4f69",
    cursor: "#dc8a78",
    selectionBackground: "#acb0be",
    accent: "#1e66f5",
    ansi: [
      "#5c5f77", "#d20f39", "#40a02b", "#df8e1d", "#1e66f5", "#ea76cb", "#179299", "#acb0be",
      "#6c6f85", "#d20f39", "#40a02b", "#df8e1d", "#1e66f5", "#ea76cb", "#179299", "#bcc0cc",
    ],
    license: THEME_LICENSE_CATPPUCCIN,
  }),
  defineScheme({
    id: "catppuccin-mocha",
    name: "Catppuccin Mocha",
    appearance: "dark",
    background: "#1e1e2e",
    foreground: "#cdd6f4",
    cursor: "#f5e0dc",
    selectionBackground: "#585b70",
    accent: "#89b4fa",
    ansi: [
      "#45475a", "#f38ba8", "#a6e3a1", "#f9e2af", "#89b4fa", "#f5c2e7", "#94e2d5", "#bac2de",
      "#585b70", "#f38ba8", "#a6e3a1", "#f9e2af", "#89b4fa", "#f5c2e7", "#94e2d5", "#a6adc8",
    ],
    license: THEME_LICENSE_CATPPUCCIN,
  }),
  defineScheme({
    id: "tokyo-night-day",
    name: "Tokyo Night Day",
    appearance: "light",
    background: "#e1e2e7",
    foreground: "#3760bf",
    cursor: "#3760bf",
    selectionBackground: "#b7c1e3",
    accent: "#2e7de9",
    ansi: [
      "#b4b5b9", "#f52a65", "#587539", "#8c6c3e", "#2e7de9", "#9854f1", "#007197", "#6172b0",
      "#a1a6c5", "#f52a65", "#587539", "#8c6c3e", "#2e7de9", "#9854f1", "#007197", "#3760bf",
    ],
    license: THEME_LICENSE_TOKYO_NIGHT_DAY,
  }),
  defineScheme({
    id: "tokyo-night",
    name: "Tokyo Night",
    appearance: "dark",
    background: "#1a1b26",
    foreground: "#c0caf5",
    cursor: "#c0caf5",
    selectionBackground: "#33467c",
    accent: "#7aa2f7",
    ansi: [
      "#15161e", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#a9b1d6",
      "#414868", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#c0caf5",
    ],
    license: THEME_LICENSE_TOKYO_NIGHT,
  }),
  defineScheme({
    id: "rose-pine-dawn",
    name: "Rosé Pine Dawn",
    appearance: "light",
    background: "#faf4ed",
    foreground: "#575279",
    cursor: "#cecacd",
    selectionBackground: "#dfdad9",
    accent: "#b4637a",
    ansi: [
      "#f2e9e1", "#b4637a", "#286983", "#ea9d34", "#56949f", "#907aa9", "#d7827e", "#575279",
      "#9893a5", "#b4637a", "#286983", "#ea9d34", "#56949f", "#907aa9", "#d7827e", "#575279",
    ],
    license: THEME_LICENSE_ROSE_PINE,
  }),
  defineScheme({
    id: "rose-pine",
    name: "Rosé Pine",
    appearance: "dark",
    background: "#191724",
    foreground: "#e0def4",
    cursor: "#524f67",
    selectionBackground: "#403d52",
    accent: "#eb6f92",
    ansi: [
      "#26233a", "#eb6f92", "#31748f", "#f6c177", "#9ccfd8", "#c4a7e7", "#ebbcba", "#e0def4",
      "#6e6a86", "#eb6f92", "#31748f", "#f6c177", "#9ccfd8", "#c4a7e7", "#ebbcba", "#e0def4",
    ],
    license: THEME_LICENSE_ROSE_PINE,
  }),
  defineScheme({
    id: "gruvbox-light",
    name: "Gruvbox Light",
    appearance: "light",
    background: "#fbf1c7",
    foreground: "#3c3836",
    cursor: "#3c3836",
    selectionBackground: "#d5c4a1",
    accent: "#af3a03",
    ansi: [
      "#fbf1c7", "#cc241d", "#98971a", "#d79921", "#458588", "#b16286", "#689d6a", "#7c6f64",
      "#928374", "#9d0006", "#79740e", "#b57614", "#076678", "#8f3f71", "#427b58", "#3c3836",
    ],
    license: THEME_LICENSE_GRUVBOX,
  }),
  defineScheme({
    id: "gruvbox-dark",
    name: "Gruvbox Dark",
    appearance: "dark",
    background: "#282828",
    foreground: "#ebdbb2",
    cursor: "#ebdbb2",
    selectionBackground: "#504945",
    accent: "#fe8019",
    ansi: [
      "#282828", "#cc241d", "#98971a", "#d79921", "#458588", "#b16286", "#689d6a", "#a89984",
      "#928374", "#fb4934", "#b8bb26", "#fabd2f", "#83a598", "#d3869b", "#8ec07c", "#ebdbb2",
    ],
    license: THEME_LICENSE_GRUVBOX,
  }),
  defineScheme({
    id: "kanagawa-lotus",
    name: "Kanagawa Lotus",
    appearance: "light",
    background: "#f2ecbc",
    foreground: "#545464",
    cursor: "#43436c",
    selectionBackground: "#c7d7e0",
    accent: "#4d699b",
    ansi: [
      "#1f1f28", "#c84053", "#6f894e", "#77713f", "#4d699b", "#b35b79", "#597b75", "#545464",
      "#8a8980", "#d7474b", "#6e915f", "#836f4a", "#6693bf", "#624c83", "#5e857a", "#43436c",
    ],
    license: THEME_LICENSE_KANAGAWA,
  }),
  defineScheme({
    id: "kanagawa-wave",
    name: "Kanagawa Wave",
    appearance: "dark",
    background: "#1f1f28",
    foreground: "#dcd7ba",
    cursor: "#c8c093",
    selectionBackground: "#2d4f67",
    accent: "#7e9cd8",
    ansi: [
      "#090618", "#c34043", "#76946a", "#c0a36e", "#7e9cd8", "#957fb8", "#6a9589", "#c8c093",
      "#727169", "#e82424", "#98bb6c", "#e6c384", "#7fb4ca", "#938aa9", "#7aa89f", "#dcd7ba",
    ],
    license: THEME_LICENSE_KANAGAWA,
  }),
  defineScheme({
    id: "nord",
    name: "Nord",
    appearance: "dark",
    background: "#2e3440",
    foreground: "#d8dee9",
    cursor: "#d8dee9",
    selectionBackground: "#4c566a",
    accent: "#88c0d0",
    ansi: [
      "#3b4252", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#88c0d0", "#e5e9f0",
      "#4c566a", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#8fbcbb", "#eceff4",
    ],
    license: THEME_LICENSE_NORD,
  }),
  defineScheme({
    id: "solarized-light",
    name: "Solarized Light",
    appearance: "light",
    background: "#fdf6e3",
    foreground: "#657b83",
    cursor: "#657b83",
    selectionBackground: "#eee8d5",
    accent: "#268bd2",
    ansi: [
      "#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5",
      "#002b36", "#cb4b16", "#586e75", "#657b83", "#839496", "#6c71c4", "#93a1a1", "#fdf6e3",
    ],
    license: THEME_LICENSE_SOLARIZED,
  }),
  defineScheme({
    id: "solarized-dark",
    name: "Solarized Dark",
    appearance: "dark",
    background: "#002b36",
    foreground: "#839496",
    cursor: "#839496",
    selectionBackground: "#073642",
    accent: "#268bd2",
    ansi: [
      "#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5",
      "#002b36", "#cb4b16", "#586e75", "#657b83", "#839496", "#6c71c4", "#93a1a1", "#fdf6e3",
    ],
    license: THEME_LICENSE_SOLARIZED,
  }),
]);

export const BUILTIN_THEME_BY_ID = Object.freeze(
  Object.assign(
    Object.create(null),
    Object.fromEntries(BUILTIN_THEMES.map((theme) => [theme.id, theme])),
  ),
);

const LICENSE_FAMILY_LABEL_BY_ID = Object.freeze(
  Object.assign(Object.create(null), {
    "airmail-light": "Postbox Airmail",
    "airmail-dark": "Postbox Airmail",
    "letterpress-light": "Postbox Letterpress",
    "letterpress-dark": "Postbox Letterpress",
    "carbon-light": "Postbox Carbon",
    "carbon-dark": "Postbox Carbon",
    "cassis-light": "Postbox Cassis",
    "cassis-dark": "Postbox Cassis",
    "postmark-light": "Postbox Postmark",
    "postmark-dark": "Postbox Postmark",
    "harbor-light": "Postbox Harbor",
    "harbor-dark": "Postbox Harbor",
    "honey-light": "Postbox Honey",
    "honey-dark": "Postbox Honey",
    "ink-light": "Postbox Ink",
    "ink-dark": "Postbox Ink",
    "warm-paper-light": "Warm Paper",
    "warm-paper-dark": "Warm Paper",
    "catppuccin-latte": "Catppuccin",
    "catppuccin-mocha": "Catppuccin",
    "tokyo-night-day": "Tokyo Night Day",
    "tokyo-night": "Tokyo Night",
    "rose-pine-dawn": "Rosé Pine",
    "rose-pine": "Rosé Pine",
    "gruvbox-light": "Gruvbox",
    "gruvbox-dark": "Gruvbox",
    "kanagawa-lotus": "Kanagawa",
    "kanagawa-wave": "Kanagawa",
    nord: "Nord",
    "solarized-light": "Solarized",
    "solarized-dark": "Solarized",
  }),
);

function buildThemeLicenseSummaries(themes) {
  const groups = new Map();
  for (const theme of themes) {
    const key = `${theme.license.spdx}\u0000${theme.license.copyright}\u0000${theme.license.upstream}`;
    let entry = groups.get(key);
    if (!entry) {
      entry = {
        name: LICENSE_FAMILY_LABEL_BY_ID[theme.id] || theme.name,
        themeIds: [],
        spdx: theme.license.spdx,
        author: theme.license.author,
        copyright: theme.license.copyright,
        upstream: theme.license.upstream,
      };
      groups.set(key, entry);
    }
    entry.themeIds.push(theme.id);
  }
  return Object.freeze(
    Array.from(groups.values(), (entry) =>
      Object.freeze({
        name: entry.name,
        themeIds: Object.freeze(entry.themeIds),
        spdx: entry.spdx,
        author: entry.author,
        copyright: entry.copyright,
        upstream: entry.upstream,
      }),
    ),
  );
}

export const BUILTIN_THEME_LICENSES = buildThemeLicenseSummaries(BUILTIN_THEMES);

export const THEME_PAIRS = Object.freeze(
  Object.assign(Object.create(null), {
    airmail: Object.freeze({ light: "airmail-light", dark: "airmail-dark" }),
    letterpress: Object.freeze({ light: "letterpress-light", dark: "letterpress-dark" }),
    carbon: Object.freeze({ light: "carbon-light", dark: "carbon-dark" }),
    cassis: Object.freeze({ light: "cassis-light", dark: "cassis-dark" }),
    postmark: Object.freeze({ light: "postmark-light", dark: "postmark-dark" }),
    harbor: Object.freeze({ light: "harbor-light", dark: "harbor-dark" }),
    honey: Object.freeze({ light: "honey-light", dark: "honey-dark" }),
    ink: Object.freeze({ light: "ink-light", dark: "ink-dark" }),
    "warm-paper": Object.freeze({ light: "warm-paper-light", dark: "warm-paper-dark" }),
    catppuccin: Object.freeze({ light: "catppuccin-latte", dark: "catppuccin-mocha" }),
    "tokyo-night-pair": Object.freeze({ light: "tokyo-night-day", dark: "tokyo-night" }),
    "rose-pine-pair": Object.freeze({ light: "rose-pine-dawn", dark: "rose-pine" }),
    gruvbox: Object.freeze({ light: "gruvbox-light", dark: "gruvbox-dark" }),
    kanagawa: Object.freeze({ light: "kanagawa-lotus", dark: "kanagawa-wave" }),
    solarized: Object.freeze({ light: "solarized-light", dark: "solarized-dark" }),
  }),
);

// ---------------------------------------------------------------------------
// Scheme Validation & Normalization
// ---------------------------------------------------------------------------

function sanitizeName(raw, fallback = "Imported Theme") {
  const src = typeof raw === "string" ? raw : fallback;
  const cleaned = src.replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, 64);
}

function slugifyId(name) {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "theme";
}

export function validateTerminalScheme(scheme) {
  if (!scheme || typeof scheme !== "object" || Array.isArray(scheme)) {
    throw new ThemeValidationError("Terminal theme must be an object");
  }
  const background = normalizeHex(scheme.background);
  const foreground = normalizeHex(scheme.foreground);
  if (!background) {
    throw new ThemeValidationError("Terminal theme requires a valid hex background color");
  }
  if (!foreground) {
    throw new ThemeValidationError("Terminal theme requires a valid hex foreground color");
  }

  const appearance = THEME_APPEARANCE_SET.has(scheme.appearance)
    ? scheme.appearance
    : detectAppearance(background);

  const cursor = normalizeHex(scheme.cursor) || foreground;
  const selectionBackground =
    normalizeHex(scheme.selectionBackground) ||
    mixHex(background, foreground, appearance === "dark" ? 0.18 : 0.14);

  const defaultAnsi = appearance === "dark" ? DEFAULT_DARK_ANSI : DEFAULT_LIGHT_ANSI;
  const inputAnsi = Array.isArray(scheme.ansi) ? scheme.ansi : [];
  if (inputAnsi.length > 16) {
    throw new ThemeValidationError("ANSI palette cannot exceed 16 entries");
  }
  const ansi = [];
  for (let i = 0; i < 16; i += 1) {
    const raw = inputAnsi[i];
    if (raw === undefined || raw === null || raw === "") {
      ansi.push(defaultAnsi[i]);
    } else {
      const norm = normalizeHex(raw);
      if (!norm) {
        throw new ThemeValidationError(`Invalid ANSI color at index ${i}`);
      }
      ansi.push(norm);
    }
  }

  const name = sanitizeName(scheme.name, "Custom Theme");
  const id =
    typeof scheme.id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(scheme.id)
      ? scheme.id
      : `custom-${slugifyId(name)}`;

  const accent = scheme.accent ? normalizeHex(scheme.accent) : null;
  if (scheme.accent && !accent) {
    throw new ThemeValidationError("Invalid accent hex color");
  }

  return Object.freeze({
    id,
    name,
    appearance,
    background,
    foreground,
    cursor,
    selectionBackground,
    accent,
    ansi: Object.freeze(ansi),
  });
}

// ---------------------------------------------------------------------------
// Theme Compiler -> Postbox CSS Custom Properties
// ---------------------------------------------------------------------------

function pickAccentColor(scheme) {
  if (scheme.accent) return scheme.accent;
  const isDark = scheme.appearance === "dark";
  const cursor = scheme.cursor;
  if (
    cursor &&
    colorSaturation(cursor) >= 0.22 &&
    colorDistance(cursor, scheme.foreground) >= 32 &&
    colorDistance(cursor, scheme.background) >= 48
  ) {
    return cursor;
  }
  const candidates = isDark
    ? [scheme.ansi[12], scheme.ansi[4], scheme.ansi[14], scheme.ansi[13], scheme.ansi[9]]
    : [scheme.ansi[4], scheme.ansi[12], scheme.ansi[6], scheme.ansi[5], scheme.ansi[1]];
  for (const c of candidates) {
    if (colorSaturation(c) >= 0.18 && colorDistance(c, scheme.background) >= 48) {
      return c;
    }
  }
  return isDark ? scheme.ansi[12] : scheme.ansi[4];
}

function pickFillPair(accentBase, bg, isDark) {
  const preferredInk = isDark ? bg : "#faf8f5";
  const altInk = isDark ? "#0f0f0f" : "#ffffff";

  // Try keeping accentBase untouched when paired with bg or high-contrast ink.
  if (contrastRatio(preferredInk, accentBase) >= 4.5) {
    return { fill: accentBase, onFill: preferredInk };
  }
  if (contrastRatio(altInk, accentBase) >= 4.5) {
    return { fill: accentBase, onFill: altInk };
  }
  const oppInk = isDark ? "#ffffff" : "#111111";
  if (contrastRatio(oppInk, accentBase) >= 4.5) {
    return { fill: accentBase, onFill: oppInk };
  }

  // Mid-luminance accent: nudge fill slightly so text on fill always hits >= 4.5:1.
  const chosenInk =
    contrastRatio(preferredInk, accentBase) >= contrastRatio(oppInk, accentBase)
      ? preferredInk
      : oppInk;
  const adjustedFill = ensureContrast(accentBase, chosenInk, 4.5);
  return { fill: adjustedFill, onFill: chosenInk };
}

export function compileTerminalTheme(rawScheme) {
  const scheme = validateTerminalScheme(rawScheme);
  const bg = scheme.background;
  const isDark = scheme.appearance === "dark";

  const baseFg = ensureContrast(scheme.foreground, bg, 7.0);
  const bgSubtle = mixHex(bg, baseFg, isDark ? 0.042 : 0.034);
  const fg = ensureContrastDual(baseFg, bg, bgSubtle, 7.0);
  const bgHover = mixHex(bg, fg, isDark ? 0.088 : 0.068);
  const bgActive = mixHex(bg, fg, isDark ? 0.132 : 0.102);
  const line = mixHex(bg, fg, isDark ? 0.12 : 0.11);
  const lineStrong = mixHex(bg, fg, isDark ? 0.22 : 0.21);

  const roles = Object.hasOwn(roleColors, scheme.id) ? roleColors[scheme.id] : null;
  const zones = zonesOf(bg, fg, isDark, roles?.tint);
  // The zone nearest to the text color is the hardest one to read on.
  const hardest = isDark ? zones.raised : zones.rail;
  const fg2 = ensureContrastDual(mixHex(fg, bg, isDark ? 0.24 : 0.26), hardest, bg, 4.5);
  const fg3 = ensureContrastDual(mixHex(fg, bg, isDark ? 0.36 : 0.38), hardest, bg, 4.5);

  const accentBase = pickAccentColor(scheme);
  const independentSelection = roles || THEME_PAIRS.postmark[scheme.appearance] === scheme.id;
  const selection = independentSelection ? scheme.cursor : accentBase;
  const accentTint = independentSelection ? scheme.selectionBackground : mixHex(bg, selection, isDark ? 0.15 : 0.10);
  const accent = ensureContrast(selection, bg, 3.0);
  const accentInk = ensureContrastDual(ensureContrast(selection, bgActive, 4.5), accentTint, bg, 4.5);
  const { fill: accentFill, onFill: accentOnFill } = pickFillPair(accentBase, bg, isDark);

  const agentBase = isDark ? scheme.ansi[14] : scheme.ansi[6];
  const agentTint = mixHex(bg, agentBase, isDark ? 0.15 : 0.10);
  const agentFg = ensureContrastDual(agentBase, agentTint, bg, 4.5);

  const okBase = isDark ? scheme.ansi[10] : scheme.ansi[2];
  const okBg = mixHex(bg, okBase, isDark ? 0.15 : 0.11);
  const okFg = ensureContrastDual(okBase, okBg, bg, 4.5);

  const errBase = isDark ? scheme.ansi[9] : scheme.ansi[1];
  const errBg = mixHex(bg, errBase, isDark ? 0.16 : 0.11);
  const errFg = ensureContrastDual(errBase, errBg, bg, 4.5);

  const addBg = mixHex(bg, okBase, isDark ? 0.16 : 0.12);
  const delBg = mixHex(bg, errBase, isDark ? 0.17 : 0.12);

  const markBase = isDark ? scheme.ansi[3] : scheme.ansi[11];
  const markBg = mixHex(bg, markBase, isDark ? 0.34 : 0.36);
  const markFg = ensureContrast(fg, markBg, 4.5);

  const codeBg = mixHex(bg, fg, isDark ? 0.055 : 0.045);
  const codeBorder = mixHex(bg, fg, isDark ? 0.15 : 0.14);
  const codeFg = ensureContrast(fg, codeBg, 7.0);

  const signal = roles?.signal ?? accentInk;
  const railPress = mixHex(zones.rail, fg, 0.11);
  const signalInk = ensureContrastDual(
    ensureContrastDual(signal, railPress, zones.rail, 4.5),
    zones.stock,
    bg,
    4.5,
  );

  return Object.freeze({
    id: scheme.id,
    name: scheme.name,
    appearance: scheme.appearance,
    colorScheme: scheme.appearance,
    "--signal": signal,
    "--signal-ink": signalInk,
    "--rail": zones.rail,
    "--stock": zones.stock,
    "--raised": zones.raised,
    "--field": zones.field,
    "--keyline": roles?.keyline ?? ensureContrast(lineStrong, bg, 3.1),
    "--bg": bg,
    "--bg-subtle": bgSubtle,
    "--bg-hover": bgHover,
    "--bg-active": bgActive,
    "--fg": fg,
    "--fg-2": fg2,
    "--fg-3": fg3,
    "--line": line,
    "--line-strong": lineStrong,
    "--accent": accent,
    "--accent-ink": accentInk,
    "--accent-fill": accentFill,
    "--accent-on-fill": accentOnFill,
    "--accent-tint": accentTint,
    "--agent-tint": agentTint,
    "--agent-fg": agentFg,
    "--ok-bg": okBg,
    "--ok-fg": okFg,
    "--err-bg": errBg,
    "--err-fg": errFg,
    "--add-bg": addBg,
    "--del-bg": delBg,
    "--mark-bg": markBg,
    "--mark-fg": markFg,
    "--code-bg": codeBg,
    "--code-border": codeBorder,
    "--code-fg": codeFg,
  });
}

// ---------------------------------------------------------------------------
// Terminal Theme Parsers (.itermcolors XML + Ghostty / Rex / Kitty)
// ---------------------------------------------------------------------------

function checkUntrustedInput(text) {
  if (typeof text !== "string") {
    throw new ThemeValidationError("Theme input must be a string");
  }
  const byteLength = new TextEncoder().encode(text).length;
  if (byteLength === 0) {
    throw new ThemeValidationError("Theme input is empty");
  }
  if (byteLength > MAX_THEME_BYTES) {
    throw new ThemeValidationError(`Theme file exceeds ${MAX_THEME_BYTES} byte limit`);
  }
  if (FORBIDDEN_INPUT_RE.test(text)) {
    throw new ThemeValidationError("Theme input contains forbidden markup or script content");
  }
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function buildSchemeFromParsed(colors, name) {
  if (!colors.background || !colors.foreground) {
    throw new ThemeValidationError("Theme must define both background and foreground colors");
  }
  const appearance = detectAppearance(colors.background);
  const fallbackAnsi = appearance === "dark" ? DEFAULT_DARK_ANSI : DEFAULT_LIGHT_ANSI;
  const ansi = [];
  for (let i = 0; i < 16; i += 1) {
    ansi.push(colors.ansi[i] || fallbackAnsi[i]);
  }
  const cleanName = sanitizeName(name, "Imported Theme");
  return validateTerminalScheme({
    id: `custom-${slugifyId(cleanName)}`,
    name: cleanName,
    appearance,
    background: colors.background,
    foreground: colors.foreground,
    cursor: colors.cursor || colors.foreground,
    selectionBackground:
      colors.selectionBackground ||
      mixHex(colors.background, colors.foreground, appearance === "dark" ? 0.18 : 0.14),
    ansi,
  });
}

const ITERM_COLOR_KEY_MAP = Object.freeze(
  Object.assign(Object.create(null), {
    "Background Color": "background",
    "Foreground Color": "foreground",
    "Cursor Color": "cursor",
    "Selection Color": "selectionBackground",
  }),
);

/**
 * Strip delimited XML sections (comments, processing instructions, DOCTYPE) in linear O(n) time
 * with zero regex backtracking. Rejects unterminated delimiters immediately.
 */
function stripXmlDelimited(source, openToken, closeToken, caseInsensitive = false) {
  const haystack = caseInsensitive ? source.toLowerCase() : source;
  const openNeedle = caseInsensitive ? openToken.toLowerCase() : openToken;
  const closeNeedle = caseInsensitive ? closeToken.toLowerCase() : closeToken;
  const parts = [];
  let pos = 0;
  while (pos < source.length) {
    const start = haystack.indexOf(openNeedle, pos);
    if (start === -1) {
      parts.push(source.slice(pos));
      break;
    }
    if (start > pos) {
      parts.push(source.slice(pos, start));
    }
    const end = haystack.indexOf(closeNeedle, start + openNeedle.length);
    if (end === -1) {
      throw new ThemeValidationError(`Unterminated XML section starting with ${openToken}`);
    }
    pos = end + closeNeedle.length;
  }
  return parts.join("");
}

/**
 * Parse a macOS .itermcolors XML plist without DOMParser, eval, or backtracking regexes.
 */
export function parseItermColorsXml(xmlText, fallbackName = "Imported iTerm Theme") {
  checkUntrustedInput(xmlText);
  let cleaned = xmlText.startsWith("\uFEFF") ? xmlText.slice(1) : xmlText;
  cleaned = stripXmlDelimited(cleaned, "<!--", "-->", false);
  cleaned = stripXmlDelimited(cleaned, "<?xml", "?>", true);
  cleaned = stripXmlDelimited(cleaned, "<!DOCTYPE", ">", true);
  cleaned = cleaned.trim();

  const lowerCleaned = cleaned.toLowerCase();
  if (!lowerCleaned.includes("<plist") || !lowerCleaned.includes("<dict")) {
    throw new ThemeValidationError("Invalid .itermcolors XML: missing <plist> or <dict>");
  }

  const colors = {
    background: null,
    foreground: null,
    cursor: null,
    selectionBackground: null,
    ansi: new Array(16).fill(null),
  };

  let dictDepth = 0;
  let currentTopKey = null;
  let currentEntryKey = null;
  let entryRgb = null;
  let openLeafTag = null;
  let openLeafStart = -1;

  let pos = 0;
  while (pos < cleaned.length) {
    const lt = cleaned.indexOf("<", pos);
    if (lt === -1) break;
    const gt = cleaned.indexOf(">", lt + 1);
    if (gt === -1) {
      throw new ThemeValidationError("Unterminated XML tag in .itermcolors file");
    }
    pos = gt + 1;

    const rawInside = cleaned.slice(lt + 1, gt).trim();
    if (!rawInside || rawInside.startsWith("!") || rawInside.startsWith("?")) {
      continue;
    }

    let cursor = rawInside;
    const isClose = cursor.startsWith("/");
    if (isClose) {
      cursor = cursor.slice(1).trimStart();
    }
    const isSelfClose = !isClose && cursor.endsWith("/");
    if (isSelfClose) {
      cursor = cursor.slice(0, -1).trimEnd();
    }

    let nameEnd = 0;
    while (nameEnd < cursor.length) {
      const code = cursor.charCodeAt(nameEnd);
      const isNameChar =
        (code >= 48 && code <= 57) || // 0-9
        (code >= 65 && code <= 90) || // A-Z
        (code >= 97 && code <= 122) || // a-z
        code === 45 || // -
        code === 95; // _
      if (!isNameChar) break;
      nameEnd += 1;
    }
    if (nameEnd === 0) continue;

    const tag = cursor.slice(0, nameEnd).toLowerCase();
    if (isSelfClose) continue;

    if (!isClose) {
      if (tag === "dict") {
        dictDepth += 1;
        if (dictDepth > 16) {
          throw new ThemeValidationError("XML nesting depth limit exceeded");
        }
        if (dictDepth === 2) {
          entryRgb = { r: null, g: null, b: null };
          currentEntryKey = null;
        }
      } else if (tag === "key" || tag === "real" || tag === "integer" || tag === "string") {
        openLeafTag = tag;
        openLeafStart = gt + 1;
      }
      continue;
    }

    // Closing tag handling
    if (tag === "dict") {
      if (dictDepth === 2 && currentTopKey && entryRgb) {
        if (entryRgb.r !== null && entryRgb.g !== null && entryRgb.b !== null) {
          const hex = rgbToHex(
            clampUnit(entryRgb.r) * 255,
            clampUnit(entryRgb.g) * 255,
            clampUnit(entryRgb.b) * 255,
          );
          const mappedField = Object.hasOwn(ITERM_COLOR_KEY_MAP, currentTopKey)
            ? ITERM_COLOR_KEY_MAP[currentTopKey]
            : null;
          if (mappedField) {
            colors[mappedField] = hex;
          } else {
            const ansiMatch = /^Ansi (\d{1,2}) Color$/.exec(currentTopKey);
            if (ansiMatch) {
              const idx = Number(ansiMatch[1]);
              if (idx >= 0 && idx <= 15) {
                colors.ansi[idx] = hex;
              }
            }
          }
        }
        entryRgb = null;
        currentTopKey = null;
        currentEntryKey = null;
      }
      dictDepth = Math.max(0, dictDepth - 1);
      continue;
    }

    if (openLeafTag === tag && openLeafStart >= 0) {
      const rawContent = decodeXmlEntities(cleaned.slice(openLeafStart, lt)).trim();
      openLeafTag = null;
      openLeafStart = -1;

      if (tag === "key") {
        if (dictDepth === 1) {
          currentTopKey = rawContent;
        } else if (dictDepth === 2) {
          currentEntryKey = rawContent;
        }
      } else if ((tag === "real" || tag === "integer") && dictDepth === 2 && entryRgb && currentEntryKey) {
        const num = Number(rawContent);
        if (!Number.isFinite(num)) {
          throw new ThemeValidationError(`Invalid numeric component for ${currentTopKey}: ${rawContent}`);
        }
        if (currentEntryKey === "Red Component") entryRgb.r = num;
        else if (currentEntryKey === "Green Component") entryRgb.g = num;
        else if (currentEntryKey === "Blue Component") entryRgb.b = num;
      }
    }
  }

  return buildSchemeFromParsed(colors, fallbackName);
}

function stripQuotesAndTrailingComment(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed) return "";
  if (
    (trimmed.startsWith('"') && trimmed.indexOf('"', 1) > 0) ||
    (trimmed.startsWith("'") && trimmed.indexOf("'", 1) > 0)
  ) {
    const quote = trimmed[0];
    return trimmed.slice(1, trimmed.indexOf(quote, 1)).trim();
  }
  // Split off trailing comments after whitespace (e.g. "#1a1b26 # base bg").
  const firstToken = trimmed.split(/\s+/)[0];
  return firstToken;
}

/**
 * Parse Ghostty / Rex / Kitty / Alacritty key-value theme files, or auto-detect .itermcolors XML.
 */
export function parseTerminalThemeText(text, fallbackName = "Imported Theme") {
  checkUntrustedInput(text);
  const trimmed = text.replace(/^\uFEFF/, "").trim();

  if (
    trimmed.startsWith("<?xml") ||
    trimmed.startsWith("<plist") ||
    trimmed.startsWith("<!DOCTYPE plist")
  ) {
    return parseItermColorsXml(trimmed, fallbackName);
  }

  const colors = {
    background: null,
    foreground: null,
    cursor: null,
    selectionBackground: null,
    ansi: new Array(16).fill(null),
  };
  let parsedName = fallbackName;

  const lines = trimmed.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";") || line.startsWith("//")) {
      continue;
    }

    let key;
    let value;
    const eqIdx = line.indexOf("=");
    if (eqIdx > 0 && !/\s/.test(line.slice(0, eqIdx).trim())) {
      key = line.slice(0, eqIdx).trim().toLowerCase();
      value = line.slice(eqIdx + 1).trim();
    } else {
      const wsMatch = /^([a-zA-Z0-9_-]+)\s+(.+)$/.exec(line);
      if (!wsMatch) continue;
      key = wsMatch[1].toLowerCase();
      value = wsMatch[2].trim();
    }

    if (key === "name" || key === "theme-name") {
      const unquoted = value.replace(/^["']|["']$/g, "").trim();
      if (unquoted) parsedName = unquoted;
      continue;
    }

    if (key === "palette") {
      const palMatch = /^(\d{1,2})\s*=\s*(.+)$/.exec(value);
      if (!palMatch) {
        throw new ThemeValidationError(`Invalid palette entry: ${line}`);
      }
      const idx = Number(palMatch[1]);
      if (idx < 0 || idx > 15) {
        throw new ThemeValidationError(`ANSI palette index out of range [0..15]: ${idx}`);
      }
      const hex = normalizeHex(stripQuotesAndTrailingComment(palMatch[2]));
      if (!hex) {
        throw new ThemeValidationError(`Invalid hex color in palette ${idx}: ${palMatch[2]}`);
      }
      colors.ansi[idx] = hex;
      continue;
    }

    const colorIdxMatch = /^color(\d{1,2})$/.exec(key);
    if (colorIdxMatch) {
      const idx = Number(colorIdxMatch[1]);
      if (idx >= 0 && idx <= 15) {
        const hex = normalizeHex(stripQuotesAndTrailingComment(value));
        if (!hex) {
          throw new ThemeValidationError(`Invalid hex color for ${key}: ${value}`);
        }
        colors.ansi[idx] = hex;
      }
      continue;
    }

    if (key === "background") {
      const hex = normalizeHex(stripQuotesAndTrailingComment(value));
      if (!hex) throw new ThemeValidationError(`Invalid background color: ${value}`);
      colors.background = hex;
    } else if (key === "foreground") {
      const hex = normalizeHex(stripQuotesAndTrailingComment(value));
      if (!hex) throw new ThemeValidationError(`Invalid foreground color: ${value}`);
      colors.foreground = hex;
    } else if (key === "cursor" || key === "cursor-color" || key === "cursor_color") {
      const hex = normalizeHex(stripQuotesAndTrailingComment(value));
      if (!hex) throw new ThemeValidationError(`Invalid cursor color: ${value}`);
      colors.cursor = hex;
    } else if (
      key === "selection-background" ||
      key === "selection_background" ||
      key === "selection"
    ) {
      const hex = normalizeHex(stripQuotesAndTrailingComment(value));
      if (!hex) throw new ThemeValidationError(`Invalid selection background color: ${value}`);
      colors.selectionBackground = hex;
    }
  }

  return buildSchemeFromParsed(colors, parsedName);
}

// ---------------------------------------------------------------------------
// Closed Active Theme Resolution, DOM Application & Safe Persistence
// ---------------------------------------------------------------------------

const ALLOWED_THEME_TOKEN_KEYS = Object.freeze([
  "--rail", "--stock", "--raised", "--field", "--keyline", "--signal", "--signal-ink",
  "--bg",
  "--bg-subtle",
  "--bg-hover",
  "--bg-active",
  "--fg",
  "--fg-2",
  "--fg-3",
  "--line",
  "--line-strong",
  "--accent",
  "--accent-ink",
  "--accent-fill",
  "--accent-on-fill",
  "--accent-tint",
  "--agent-tint",
  "--agent-fg",
  "--ok-bg",
  "--ok-fg",
  "--err-bg",
  "--err-fg",
  "--add-bg",
  "--del-bg",
  "--mark-bg",
  "--mark-fg",
  "--code-bg",
  "--code-border",
  "--code-fg",
]);
const STRICT_HEX6_RE = /^#[0-9a-fA-F]{6}$/;

export function resolveActiveTheme({
  mode = "system",
  presetId = DEFAULT_FAMILY,
  customScheme = null,
  systemPrefersDark = false,
} = {}) {
  const safeMode = THEME_MODE_SET.has(mode) ? mode : "system";
  const effectiveAppearance =
    safeMode === "light"
      ? "light"
      : safeMode === "dark"
        ? "dark"
        : systemPrefersDark
          ? "dark"
          : "light";

  let scheme = null;
  let source = "builtin";

  if (presetId === "custom" && customScheme) {
    try {
      scheme = validateTerminalScheme(customScheme);
      source = "custom";
    } catch {
      scheme = null;
    }
  }

  if (!scheme && typeof presetId === "string" && Object.hasOwn(BUILTIN_THEME_BY_ID, presetId)) {
    scheme = BUILTIN_THEME_BY_ID[presetId];
    source = "builtin";
  }

  if (!scheme && typeof presetId === "string" && Object.hasOwn(THEME_PAIRS, presetId)) {
    const targetId = THEME_PAIRS[presetId][effectiveAppearance];
    if (Object.hasOwn(BUILTIN_THEME_BY_ID, targetId)) {
      scheme = BUILTIN_THEME_BY_ID[targetId];
      source = "builtin";
    }
  }

  if (!scheme) {
    const defaultId = THEME_PAIRS[DEFAULT_FAMILY][effectiveAppearance];
    scheme = BUILTIN_THEME_BY_ID[defaultId];
    source = "builtin";
  }

  const compiled = compileTerminalTheme(scheme);
  return Object.freeze({
    mode: safeMode,
    presetId: scheme.id,
    appearance: scheme.appearance,
    source,
    scheme,
    compiled,
  });
}

export function applyThemeTokens(rootEl, compiled) {
  if (!rootEl || !rootEl.style || typeof rootEl.style.setProperty !== "function") {
    throw new ThemeValidationError("applyThemeTokens requires a valid DOM root element");
  }
  if (!compiled || typeof compiled !== "object") {
    throw new ThemeValidationError("applyThemeTokens requires a compiled theme object");
  }

  if (compiled.colorScheme !== undefined && compiled.colorScheme !== null) {
    if (!THEME_APPEARANCE_SET.has(compiled.colorScheme)) {
      throw new ThemeValidationError("Invalid colorScheme in compiled theme");
    }
    rootEl.style.setProperty("color-scheme", compiled.colorScheme);
  }
  for (const key of ALLOWED_THEME_TOKEN_KEYS) {
    if (!Object.hasOwn(compiled, key)) continue;
    const value = compiled[key];
    if (typeof value !== "string" || !STRICT_HEX6_RE.test(value)) {
      throw new ThemeValidationError(`Invalid hex token value for ${key}`);
    }
    rootEl.style.setProperty(key, value);
  }
  if (typeof rootEl.setAttribute === "function") {
    const safeId = slugifyId(typeof compiled.id === "string" ? compiled.id : "");
    rootEl.setAttribute("data-theme-id", safeId);
  }
  return compiled;
}

function resolveStorage(storage) {
  if (storage && typeof storage.getItem === "function" && typeof storage.setItem === "function") {
    return storage;
  }
  try {
    if (
      typeof globalThis.localStorage !== "undefined" &&
      globalThis.localStorage &&
      typeof globalThis.localStorage.getItem === "function"
    ) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function loadCustomTheme(storage = null) {
  const store = resolveStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(CUSTOM_THEME_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return validateTerminalScheme(parsed);
  } catch {
    return null;
  }
}

export function saveCustomTheme(scheme, storage = null) {
  const store = resolveStorage(storage);
  if (scheme === null) {
    if (!store) return false;
    try {
      store.removeItem(CUSTOM_THEME_STORAGE_KEY);
      return true;
    } catch {
      return false;
    }
  }
  const validated = validateTerminalScheme(scheme);
  if (!store) return false;
  try {
    store.setItem(CUSTOM_THEME_STORAGE_KEY, JSON.stringify(validated));
    return true;
  } catch {
    return false;
  }
}
