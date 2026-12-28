import assert from 'node:assert/strict';
import { test } from 'node:test';
import { wayBetween } from '../src/glide.js';

const box = (left, top, width = 100, height = 50) => ({ left, top, width, height });

test('a plate moves by the difference of the two boxes, and a far or hidden box does not move', () => {
  assert.deepEqual(wayBetween(box(0, 0), box(10, 60, 200, 25)), { x: -10, y: -60, scaleX: 0.5, scaleY: 2 });
  assert.equal(wayBetween(box(5, 5), box(5, 5)), null, 'it is already there');
  assert.equal(wayBetween(box(0, 0), box(0, 2000)), null, 'a far row is a new place');
  assert.equal(wayBetween(null, box(0, 0)), null);
  assert.equal(wayBetween(box(0, 0), box(0, 60, 0, 0)), null, 'a hidden control has no place');
});
