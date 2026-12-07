// Pure deterministic time-of-day and season museum watercolor selection for Inbox Zero.
// Universal across all users for a given date/period/season with zero per-browser state.

export const PERIODS = Object.freeze(["dawn", "day", "dusk", "night"]);
export const SEASONS = Object.freeze(["winter", "spring", "summer", "autumn"]);
export const MUSEUMS = Object.freeze({
  aic: "Art Institute of Chicago",
  cma: "Cleveland Museum of Art",
  met: "The Met",
  nga: "National Gallery of Art",
  ycba: "Yale Center for British Art",
});

const MIN_POOL = 24;

export function periodOf(date) {
  const h = date.getHours() + date.getMinutes() / 60;
  if (h < 5) return "night";
  if (h < 8.5) return "dawn";
  if (h < 17) return "day";
  if (h < 20.5) return "dusk";
  return "night";
}

export function seasonOf(date) {
  const m = date.getMonth();
  if (m === 11 || m < 2) return "winter";
  if (m < 5) return "spring";
  if (m < 8) return "summer";
  return "autumn";
}

export function seedOf(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function daysFromSeed(seed) {
  const match = String(seed || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return Math.floor(Date.now() / 86_400_000);
  const utcMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Math.max(0, Math.floor(utcMs / 86_400_000));
}

/**
 * Deterministic universal calendar-cycle selection.
 * Never depends on per-browser `recent` history so every user sees the same painting.
 */
export function pickPainting(list, when, _recent = [], min = MIN_POOL) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const { period, season, seed } = when;
  const tiers = [
    [period, season],
    [period, "any"],
    ["any", season],
    ["any", "any"],
    [null, season],
    [null, null],
  ];
  const fits = (p, [wantPeriod, wantSeason]) =>
    (wantPeriod === null || p.period === wantPeriod) &&
    (wantSeason === null || p.season === wantSeason);

  const taken = new Set();
  const pool = [];
  for (const want of tiers) {
    for (const p of list) {
      if (!taken.has(p.id) && fits(p, want)) {
        taken.add(p.id);
        pool.push(p);
      }
    }
    if (pool.length >= min) break;
  }
  const activePool = pool.length > 0 ? pool : list;
  const slot = daysFromSeed(seed);
  const len = activePool.length;
  const cycle = Math.floor(slot / len);
  const pos = slot % len;

  const order = activePool.map((_, i) => i);
  let rng = fnv1a(`postbox-calm-v1|${period}|${season}|cycle-${cycle}`) || 1;
  for (let i = order.length - 1; i > 0; i -= 1) {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    const j = rng % (i + 1);
    const tmp = order[i];
    order[i] = order[j];
    order[j] = tmp;
  }
  return activePool[order[pos]] || activePool[0];
}

export function remember(recent, id, max) {
  return [id, ...(recent || []).filter((other) => other !== id)].slice(0, max);
}

export function captionOf(p) {
  const artist = p.artist || "Unknown artist";
  return {
    title: p.title || "Untitled",
    by: p.date ? `${artist}, ${p.date}` : artist,
    museum: p.museum_name || MUSEUMS[p.museum] || "",
    page: p.page || "",
  };
}
