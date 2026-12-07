import test from "node:test";
import assert from "node:assert/strict";

import {
  MUSEUMS,
  PERIODS,
  SEASONS,
  captionOf,
  periodOf,
  pickPainting,
  remember,
  seasonOf,
  seedOf,
} from "../src/calm-pick.js";
import { PAINTINGS } from "../src/paintings.js";

test("periodOf maps hours to dawn, day, dusk, and night", () => {
  assert.equal(periodOf(new Date(2026, 5, 10, 3, 0)), "night");
  assert.equal(periodOf(new Date(2026, 5, 10, 6, 30)), "dawn");
  assert.equal(periodOf(new Date(2026, 5, 10, 12, 0)), "day");
  assert.equal(periodOf(new Date(2026, 5, 10, 18, 45)), "dusk");
  assert.equal(periodOf(new Date(2026, 5, 10, 22, 0)), "night");
});

test("seasonOf maps northern hemisphere months accurately", () => {
  assert.equal(seasonOf(new Date(2026, 11, 15)), "winter");
  assert.equal(seasonOf(new Date(2026, 0, 15)), "winter");
  assert.equal(seasonOf(new Date(2026, 3, 15)), "spring");
  assert.equal(seasonOf(new Date(2026, 6, 15)), "summer");
  assert.equal(seasonOf(new Date(2026, 9, 15)), "autumn");
});

test("seedOf produces YYYY-MM-DD deterministic date key", () => {
  assert.equal(seedOf(new Date(2026, 0, 5)), "2026-01-05");
  assert.equal(seedOf(new Date(2026, 11, 29)), "2026-12-29");
});

test("pickPainting is universal and deterministic regardless of per-browser recent history", () => {
  const when = { seed: "2026-12-06", period: "dusk", season: "winter" };
  const first = pickPainting(PAINTINGS, when, []);
  const repeat = pickPainting(PAINTINGS, when, []);
  const withClientHistory = pickPainting(PAINTINGS, when, [first.id, "other-id"]);
  assert.ok(first);
  assert.equal(first.id, repeat.id);
  assert.equal(first.id, withClientHistory.id);

  // Consecutive days pick distinct paintings without repeating.
  const nextDay = pickPainting(PAINTINGS, { seed: "2026-12-07", period: "dusk", season: "winter" });
  assert.ok(nextDay);
  assert.notEqual(nextDay.id, first.id);
});

test("pickPainting prefers exact period and season tier when enough fresh items exist", () => {
  const list = Array.from({ length: 10 }, (_, i) => ({
    id: `dusk-winter-${i}`,
    period: "dusk",
    season: "winter",
  })).concat([
    { id: "day-summer-0", period: "day", season: "summer" },
  ]);
  const pick = pickPainting(list, { seed: "2026-12-06", period: "dusk", season: "winter" }, [], 8);
  assert.equal(pick.period, "dusk");
  assert.equal(pick.season, "winter");
});

test("pickPainting returns null on empty list and picks deterministically from small lists", () => {
  assert.equal(pickPainting([], { seed: "2026-12-06", period: "day", season: "summer" }, []), null);
  const tiny = [
    { id: "a", period: "day", season: "any" },
    { id: "b", period: "day", season: "any" },
    { id: "c", period: "day", season: "any" },
  ];
  const seen = new Set();
  for (const day of ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"]) {
    const p = pickPainting(tiny, { seed: day, period: "day", season: "summer" });
    assert.ok(p);
    seen.add(p.id);
  }
  assert.equal(seen.size, 3);
});

test("remember keeps newest first, deduplicates, and caps length", () => {
  assert.deepEqual(remember(["b", "a", "c"], "a", 3), ["a", "b", "c"]);
  assert.deepEqual(remember(["b", "a", "c"], "d", 3), ["d", "b", "a"]);
});

test("captionOf formats title, artist, year, and museum cleanly", () => {
  const c = captionOf({
    title: "Sunrise, Conway Castle",
    artist: "David Cox",
    date: "1830",
    museum: "aic",
    page: "https://www.artic.edu/artworks/114047",
  });
  assert.equal(c.title, "Sunrise, Conway Castle");
  assert.equal(c.by, "David Cox, 1830");
  assert.equal(c.museum, MUSEUMS.aic);
  assert.equal(c.page, "https://www.artic.edu/artworks/114047");
  assert.equal(PERIODS.length, 4);
  assert.equal(SEASONS.length, 4);
});

test("PAINTINGS catalog contains only public museum URLs and valid periods/seasons", () => {
  assert.ok(PAINTINGS.length > 100);
  const allowedPeriods = new Set([...PERIODS, "any"]);
  const allowedSeasons = new Set([...SEASONS, "any"]);
  for (const p of PAINTINGS) {
    assert.ok(allowedPeriods.has(p.period), `invalid period ${p.period}`);
    assert.ok(allowedSeasons.has(p.season), `invalid season ${p.season}`);
    assert.ok(p.page.startsWith("https://"), `non-https page ${p.page}`);
  }
});
