import assert from 'node:assert/strict';
import test from 'node:test';
import { groupItems, groupName, itemHref, mergeFirstPage } from '../src/library.js';
import { addressOf, viewOfAddress } from '../src/addresses.js';
import { createInitialState, reduce } from '../src/state.js';

const now = new Date(2026, 11, 22, 0, 30).getTime();
const at = (...parts) => new Date(...parts).getTime() / 1000;

test('a day has its name for one week, then the month', () => {
  for (const [time, name] of [
    [at(2026, 11, 22, 0, 10), 'Today'], [at(2026, 11, 23), 'Today'], [at(2026, 11, 21, 23, 59), 'Yesterday'], [at(2026, 11, 21), 'Yesterday'],
    [at(2026, 11, 20, 12), 'Sunday'], [at(2026, 11, 16), 'Wednesday'], [at(2026, 11, 15, 23, 59), 'December'], [at(2026, 9, 1), 'October'], [at(2025, 11, 30), 'December 2025'],
  ]) assert.equal(groupName(time, now, 'en-US'), name);
  // The clock changes on October 25 in many places: 25 hours are still one day.
  assert.equal(groupName(at(2026, 9, 25), new Date(2026, 9, 26, 1).getTime(), 'en-US'), 'Yesterday');
});

test('items of one day share a group, in the order of the hub', () => {
  const items = [at(2026, 11, 22), at(2026, 11, 21, 9), at(2026, 11, 21, 8), at(2026, 10, 2)].map((updated_at, id) => ({ id, updated_at }));
  assert.deepEqual(groupItems(items, now, 'en-US').map(({ name, items: list }) => [name, list.map(({ id }) => id)]), [['Today', [0]], ['Yesterday', [1, 2]], ['November', [3]]]);
  assert.deepEqual(groupItems([], now), []);
});

test('a fresh first page keeps the older items and drops what is gone', () => {
  const item = (id, updated_at, title = id) => ({ id, updated_at, title });
  const old = [item('d', 40), item('c', 30), item('b', 20), item('a', 10)];
  // e is new, and c changed and moved up.
  const first = [item('c', 60, 'c2'), item('e', 50), item('d', 40)];
  assert.deepEqual(mergeFirstPage(old, first, '40.d').map(({ title }) => title), ['c2', 'e', 'd', 'b', 'a']);
  assert.deepEqual(mergeFirstPage(old, [item('d', 40), item('b', 20)], '20.b').map(({ id }) => id), ['d', 'b', 'a'], 'c is gone from the page that held it');
  assert.deepEqual(mergeFirstPage(old, first, null), first, 'a first page that is also the last one is all');
  assert.deepEqual(mergeFirstPage([item('b', 20), item('a', 10)], [item('z', 90), item('y', 80)], '80.y').map(({ id }) => id), ['z', 'y'], 'items can be missing between the page and the older ones');
  assert.deepEqual(mergeFirstPage([item('b', 20), item('a', 20)], [item('c', 20), item('b', 20)], '20.b').map(({ id }) => id), ['c', 'b', 'a']);
});

test('a card links to the thread, or to the artifact without one', () => {
  assert.equal(itemHref({ id: 'x', thread_id: 't' }), '#/thread/t');
  assert.equal(itemHref({ id: 'x', thread_id: null }), '#/artifact/x');
});

test('the library is a view with an address for each type', () => {
  const start = createInitialState({ viewportWidth: 1440 });
  const all = reduce(start, { type: 'OPEN_LIBRARY' });
  assert.deepEqual(all.view, { tag: 'Library', type: null });
  assert.equal(addressOf(all), '#/library');
  const models = reduce(all, { type: 'OPEN_LIBRARY', only: 'model' });
  assert.equal(addressOf(models), '#/library/model');
  assert.equal(reduce(models, { type: 'OPEN_LIBRARY', only: 'model' }), models);
  assert.deepEqual(viewOfAddress('#/library/model'), { tag: 'Library', type: 'model' });
  assert.deepEqual(viewOfAddress('#/library'), { tag: 'Library', type: null });
  for (const bad of ['#/library/zip', '#/library/model/x', '#/libraryx']) assert.equal(viewOfAddress(bad), null);
  assert.equal(reduce(models, { type: 'CLOSE_OR_BACK' }).view.tag, 'Mail');
});
