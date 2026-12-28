import test from 'node:test';
import assert from 'node:assert/strict';
import { createListRetry, createReadOrder } from '../src/read-order.js';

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

/** Timers that the test fires itself. */
function fakeTimers() {
  let last = 0;
  const waiting = new Map();
  return {
    waiting,
    delays: [],
    setTimer(fn, ms) { waiting.set(++last, fn); this.delays.push(ms); return last; },
    clearTimer(id) { waiting.delete(id); },
    fire() { const [[id, fn]] = waiting; waiting.delete(id); fn(); },
  };
}

function retryWith(run = () => {}) {
  const timers = fakeTimers();
  const retry = createListRetry({ run, setTimer: (fn, ms) => timers.setTimer(fn, ms), clearTimer: (id) => timers.clearTimer(id) });
  return { retry, timers };
}

test('a failed list is read again with longer waits, up to one minute', () => {
  let runs = 0;
  const { retry, timers } = retryWith(() => { runs += 1; retry.started(); });
  retry.started();
  for (let i = 0; i < 7; i += 1) {
    retry.failed();
    assert.equal(timers.waiting.size, 1);
    timers.fire();
  }
  assert.equal(runs, 7);
  assert.deepEqual(timers.delays, [2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]);
});

test('a list that answers ends the retry, and the next failure starts with the short wait', () => {
  const { retry, timers } = retryWith();
  retry.failed();
  retry.started();
  retry.failed();
  retry.started();
  retry.stop();
  assert.equal(timers.waiting.size, 0);
  retry.failed();
  assert.deepEqual(timers.delays, [2000, 4000, 2000]);
});

test('a read that starts for another reason takes the place of the waiting retry', () => {
  const { retry, timers } = retryWith(() => assert.fail('the timer was cleared'));
  retry.failed();
  retry.started();
  assert.equal(timers.waiting.size, 0, 'the hub gets one list request, not two');
  retry.failed();
  retry.stop();
  assert.equal(timers.waiting.size, 0, 'sign-out leaves no timer');
});

test('in each order of reads, failures, answers and stops, one retry waits at most, and only after a failure', () => {
  let seed = 11;
  const next = (limit) => { seed = (seed * 1103515245 + 12345) % 2147483648; return (seed >> 8) % limit; };
  for (let round = 0; round < 300; round += 1) {
    let runs = 0;
    const { retry, timers } = retryWith(() => { runs += 1; });
    let waits = false;
    for (let turn = 0; turn < 40; turn += 1) {
      const event = ['started', 'failed', 'failed', 'stop', 'fire'][next(5)];
      const before = runs;
      if (event === 'fire') {
        if (timers.waiting.size) timers.fire();
        assert.equal(runs, before + (waits ? 1 : 0));
        waits = false;
      } else {
        retry[event]();
        waits = event === 'failed';
        assert.equal(runs, before);
      }
      assert.equal(timers.waiting.size, waits ? 1 : 0, `round ${round}, ${event}`);
      assert.ok(timers.delays.every((ms) => ms >= 2000 && ms <= 60_000));
    }
  }
});
