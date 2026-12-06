// Pure time-of-day and season museum watercolor selection for Inbox Zero.
// No DOM dependencies; directly unit-testable in Node.

export const PERIODS = Object.freeze(["dawn", "day", "dusk", "night"]);
export const SEASONS = Object.freeze(["winter", "spring", "summer", "autumn"]);
export const MUSEUMS = Object.freeze({
  aic: "Art Institute of Chicago",
  cma: "Cleveland Museum of Art",
  met: "The Met",
  nga: "National Gallery of Art",
  ycba: "Yale Center for British Art",
});

const MIN_FRESH = 8;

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
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function choose(pool, when) {
  return pool[fnv1a(`${when.seed}|${when.period}`) % pool.length];
}

export function pickPainting(list, when, recent, min = MIN_FRESH) {
  if (!list.length) return null;
  const { period, season } = when;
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

  const shown = new Set(recent);
  const taken = new Set();
  const pool = [];
  for (const want of tiers) {
    for (const p of list) {
      if (!taken.has(p.id) && fits(p, want)) {
        taken.add(p.id);
        pool.push(p);
      }
    }
    const fresh = pool.filter((p) => !shown.has(p.id));
    if (fresh.length >= min) return choose(fresh, when);
  }

  const fresh = list.filter((p) => !shown.has(p.id));
  if (fresh.length) return choose(fresh, when);
  return list.reduce((best, p) => (recent.indexOf(p.id) > recent.indexOf(best.id) ? p : best));
}

export function remember(recent, id, max) {
  return [id, ...recent.filter((other) => other !== id)].slice(0, max);
}

export function captionOf(p) {
  const artist = p.artist || "Unknown artist";
  return {
    title: p.title || "Untitled",
    by: p.date ? `${artist}, ${p.date}` : artist,
    museum: MUSEUMS[p.museum] || "",
    page: p.page,
  };
}
