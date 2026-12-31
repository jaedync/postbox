import assert from 'node:assert/strict';
import { test } from 'node:test';
import { springCurve } from '../src/list-motion.js';

test('the glide starts still, ends at its place and goes less than 1 percent past it', () => {
  const curve = springCurve();
  assert.equal(curve[0], 0);
  assert.equal(curve.at(-1), 1);
  assert.ok(Math.max(...curve) < 1.01, String(Math.max(...curve)));
  assert.ok(curve.every((value) => Number.isFinite(value)));
  const peak = curve.indexOf(Math.max(...curve));
  assert.deepEqual(curve.slice(0, peak + 1), curve.slice(0, peak + 1).toSorted((a, b) => a - b), 'and never goes back on its way');
});
