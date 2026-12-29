import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { MOTION_MS, shiftBetween } from '../src/glide.js';

const box = (top, height = 50) => ({ top, height });

test('a row moves by the difference of the two places, and a far or hidden row does not move', () => {
  assert.equal(shiftBetween(box(60), box(0)), 60);
  assert.equal(shiftBetween(box(5), box(5)), 0, 'it is already there');
  assert.equal(shiftBetween(box(0), box(2000)), 0, 'a far row is a new place');
  assert.equal(shiftBetween(null, box(0)), 0);
  assert.equal(shiftBetween(box(0), box(60, 0)), 0, 'a hidden row has no place');
});

test('no movement is longer than 120 ms, and none forces a layout for its own end', () => {
  for (const [name, ms] of Object.entries(MOTION_MS)) assert.ok(ms <= 120, `${name}: ${ms} ms`);
  const source = readFileSync(new URL('../src/glide.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /offsetWidth|offsetHeight|getComputedStyle/);
});
