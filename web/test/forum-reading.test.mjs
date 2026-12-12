import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arrivals, nextReading, newestFirst } from '../src/forum-reading.js';

test('hydration, backfill and reaction edits do not announce new posts', () => {
  assert.deepEqual(arrivals(null, ['a','b']), []);
  assert.deepEqual(arrivals(['a','b'], ['a','b','o']), []);
  assert.deepEqual(arrivals(['a','b'], ['a','b']), []);
  assert.deepEqual(arrivals([], ['a']), ['a']);
  assert.deepEqual(arrivals(['a','b'], ['c','a','b','z']), ['c']);
});

test('mixed bursts keep server tie order, history and unread count distinct', () => {
  let seed=42013;
  const pick=n=>((seed=Math.imul(seed,1664525)+1013904223>>>0)%n);
  let seen = ['start'], state = {tag:'Following'}, unread = 0;
  for (let i=1;i<=2048;i++) {
    const count=pick(6), following=pick(8)<3;
    const additions=Array.from({length:count},(_,j)=>i+':'+j);
    const next=[...additions,...seen,'old:'+i];
    const fresh=arrivals(seen,next);
    assert.deepEqual(fresh, additions);
    const sameSecond = additions.map(key=>({at:1,key}));
    assert.deepEqual(newestFirst(sameSecond).map(r=>r.key),additions.toReversed());
    assert.deepEqual(sameSecond.map(r=>r.key),additions);
    state=nextReading(state,following,fresh.length);
    unread=following?0:unread+count;
    assert.equal(state.count??0,unread);
    seen=next.slice(0,100);
  }
});
