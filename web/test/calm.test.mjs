import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCalmController } from '../src/calm.js';

const settled = () => new Promise((done) => setImmediate(done));

test('state changes during the first load ask for one painting, and a hidden inbox drops it', async () => {
  const waiting = [];
  const actions = [];
  const original = globalThis.fetch;
  globalThis.fetch = () => new Promise((resolve) => waiting.push(resolve));
  try {
    const calm = createCalmController({ dispatch: (action) => actions.push(action.type), isDark: () => false });
    const none = () => Response.json({ available: false, date: '2026-12-27', period: 'day', season: 'winter' });
    for (let i = 0; i < 4; i++) calm.sync(true, 'Hidden');
    await settled();
    assert.equal(waiting.length, 1);
    waiting[0](none());
    await settled();
    assert.deepEqual(actions, ['CALM_FALLBACK']);

    calm.sync(true, 'Hidden');
    await settled();
    calm.sync(false, 'Hidden');
    waiting[1](none());
    await settled();
    assert.deepEqual(actions, ['CALM_FALLBACK'], 'a painting for an inbox that is no longer empty is not shown');
    calm.sync(true, 'Hidden');
    await settled();
    assert.equal(waiting.length, 3, 'the next empty inbox asks again');
  } finally {
    globalThis.fetch = original;
  }
});
