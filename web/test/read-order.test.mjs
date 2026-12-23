import test from 'node:test';
import assert from 'node:assert/strict';
import { createReadOrder } from '../src/read-order.js';

test('a slow answer shows while newer reads still run, and never replaces a newer answer', () => {
  const reads = createReadOrder();
  const [first, second, third] = [reads.start(), reads.start(), reads.start()];
  assert.equal(first.show(), true, 'the first answer shows although two reads started after it');
  assert.equal(third.show(), true);
  assert.equal(second.isCurrent(), false);
  assert.equal(second.show(), false, 'an older answer does not replace a newer one');
});

test('only the newest read reports a failure', () => {
  const reads = createReadOrder();
  const first = reads.start();
  assert.equal(first.isNewest(), true);
  const second = reads.start();
  assert.equal(first.isNewest(), false);
  second.show();
  assert.equal(second.isNewest(), false, 'its answer has shown');
});

test('a change makes the running reads out of date, and says if one ran', () => {
  const reads = createReadOrder();
  assert.equal(reads.discard(), false);
  const before = reads.start();
  assert.equal(reads.discard(), true, 'a new read must follow');
  assert.equal(before.isCurrent(), false);
  assert.equal(before.show(), false);
  assert.equal(reads.discard(), false);
  assert.equal(reads.start().show(), true);
});

test('in each order of starts, answers and changes, the page shows the newest answer that counts', () => {
  // A small generator with a fixed seed: the same orders in each run.
  let seed = 7;
  const next = (limit) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % limit; };
  for (let round = 0; round < 500; round += 1) {
    const reads = createReadOrder();
    const running = [];
    let version = 0, shown = -1, changedAt = 0;
    for (let turn = 0; turn < 40; turn += 1) {
      const kind = next(5);
      if (kind < 2) running.push({ read: reads.start(), version: version++ });
      else if (kind < 4 && running.length) {
        const [{ read, version: answer }] = running.splice(next(running.length), 1);
        const counts = answer > shown && answer >= changedAt;
        assert.equal(read.show(), counts, `round ${round}`);
        if (counts) shown = answer;
      } else if (kind === 4) {
        reads.discard();
        changedAt = version;
      }
    }
  }
});
