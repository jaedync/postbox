import test from 'node:test';
import assert from 'node:assert/strict';
import { placeFloating } from '../src/overlay.js';

// A small generator with a fixed seed: the same boxes in every run.
function numbers(seed) {
  let state = seed;
  return (from, to) => { state = (state * 48271) % 2147483647; return from + (state / 2147483647) * (to - from); };
}

test('a floating box stays inside the viewport for every anchor, size and side', () => {
  const next = numbers(20261221);
  for (let run = 0; run < 5000; run += 1) {
    const viewport = { width: next(320, 1800), height: next(300, 1400) };
    const left = next(0, viewport.width - 10); const top = next(0, viewport.height - 10);
    const anchor = { left, top, right: Math.min(viewport.width, left + next(8, 200)), bottom: Math.min(viewport.height, top + next(8, 60)) };
    const size = { width: next(80, 700), height: next(40, 1600) };
    for (const align of ['start', 'end']) {
      const at = placeFloating(anchor, size, viewport, { align });
      const about = JSON.stringify({ viewport, anchor, size, align, at });
      assert.ok(at.left >= 8 - 1e-6 && at.left + at.width <= viewport.width - 8 + 1e-6, about);
      assert.ok(at.top >= 8 - 1e-6 && at.top + at.maxHeight <= viewport.height - 8 + 1e-6, about);
      assert.ok(at.maxHeight > 0, about);
    }
  }
});

test('a box that fits goes below its anchor and lines up with the chosen edge', () => {
  const anchor = { left: 500, right: 540, top: 100, bottom: 140 };
  const viewport = { width: 1000, height: 800 };
  assert.deepEqual(placeFloating(anchor, { width: 240, height: 200 }, viewport), { left: 300, top: 146, width: 240, maxHeight: 200, side: 'below' });
  assert.equal(placeFloating(anchor, { width: 240, height: 200 }, viewport, { align: 'start' }).left, 500);
});

test('a box near the bottom edge goes above its anchor', () => {
  const at = placeFloating({ left: 500, right: 540, top: 700, bottom: 740 }, { width: 240, height: 200 }, { width: 1000, height: 800 });
  assert.equal(at.side, 'above');
  assert.equal(at.top + at.maxHeight, 694);
});
