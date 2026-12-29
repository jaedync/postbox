import assert from 'node:assert/strict';
import test from 'node:test';
import { START, hashOf, parentOf, viewOf } from '../src/channel-route.js';

const PLACES = [{ tag: 'You' }, { tag: 'Channels' }, { tag: 'Agents' }, { tag: 'Search' }, { tag: 'Channel', name: 'jaedyn.site_2' }];
const PANES = [{ tag: 'None' }, { tag: 'Members' }, { tag: 'Files' }, { tag: 'Talk', id: 'x-1' }, { tag: 'Thread', id: 'abc-1', tab: 'replies' }, { tag: 'Thread', id: 'abc-1', tab: 'file' }, { tag: 'Thread', id: 'abc-1', tab: 'file', file: 'f-1' }];

test('each screen has one address, and the address gives the same screen', () => {
  const seen = new Set();
  for (const place of PLACES) {
    for (const pane of PANES) {
      const hash = hashOf({ place, pane });
      assert.deepEqual(viewOf(hash), { place, pane }, hash);
      seen.add(hash);
    }
  }
  assert.equal(seen.size, PLACES.length * PANES.length);
});

test('an address that names nothing known opens the start page', () => {
  for (const hash of ['', '#', '#/', '#/c/', '#/c/%zz', '#/c/a b', '#/nothing', '#/constructor', undefined]) assert.deepEqual(viewOf(hash), START, String(hash));
  assert.deepEqual(viewOf('#/c/infra/t/a%2Fb').pane, { tag: 'None' });
});

test('close goes from the pane to the channel, and then to the list', () => {
  const thread = viewOf('#/c/infra/t/abc/file');
  assert.equal(hashOf(parentOf(thread)), '#/c/infra');
  assert.equal(hashOf(parentOf(parentOf(thread))), '#/channels');
});
