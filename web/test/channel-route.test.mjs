import assert from 'node:assert/strict';
import test from 'node:test';
import { START, hashOf, linkOf, parentOf, viewOf } from '../src/channel-route.js';

const PLACES = [{ tag: 'You' }, { tag: 'Channels' }, { tag: 'Artifacts' }, { tag: 'Settings' }, { tag: 'Agents' }, { tag: 'Search' }, { tag: 'Channel', name: 'acme.site_2' }];
const PANES = [{ tag: 'None' }, { tag: 'Members' }, { tag: 'Files' }, { tag: 'Talk', id: 'x-1' }, { tag: 'Artifact', id: 'f-2' }, { tag: 'Thread', id: 'abc-1', tab: 'replies' }, { tag: 'Thread', id: 'abc-1', tab: 'file' }, { tag: 'Thread', id: 'abc-1', tab: 'file', file: 'f-1' }];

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

test('a link of an agent, of a push or of Mail names a thread or an artifact, and the app finds its place', () => {
  assert.deepEqual(linkOf('#/thread/abc-1'), { tag: 'Thread', id: 'abc-1', post: null });
  assert.deepEqual(linkOf('#thread/abc-1'), { tag: 'Thread', id: 'abc-1', post: null });
  assert.deepEqual(linkOf('#/thread/abc-1/'), { tag: 'Thread', id: 'abc-1', post: null });
  assert.deepEqual(linkOf('#/thread/abc-1/post/m_2'), { tag: 'Thread', id: 'abc-1', post: 'm_2' });
  assert.deepEqual(linkOf('#/artifact/f-1'), { tag: 'Artifact', id: 'f-1' });
  assert.deepEqual(linkOf('', '?artifact=f-1'), { tag: 'Artifact', id: 'f-1' });
  assert.deepEqual(linkOf('#/thread/abc-1', '?artifact=f-1'), { tag: 'Thread', id: 'abc-1', post: null }, 'the newer part of the address wins');
  for (const [hash, search] of [['', ''], ['#/you'], ['#/c/infra/t/abc'], ['#/thread/'], ['#/thread/a%2Fb'], ['#/artifact/%zz'], ['', '?artifact=a/b'], ['', '?other=f-1'], [undefined, undefined]]) assert.equal(linkOf(hash, search), null, String(hash));
});

test('an address of Mail opens the place that has its content now', () => {
  for (const [hash, tag] of [['#/library', 'Artifacts'], ['#/library/page', 'Artifacts'], ['#/mail/artifacts', 'Artifacts'], ['#/mail/inbox', 'You'], ['#/mail/trash', 'You'], ['#/agents/thread:abc', 'Agents'], ['#/settings', 'Settings'], ['#/search/word', 'Search']]) {
    assert.deepEqual(viewOf(hash), { place: { tag }, pane: { tag: 'None' } }, hash);
  }
});

test('close goes from the pane to the channel, and then to the list', () => {
  const thread = viewOf('#/c/infra/t/abc/file');
  assert.equal(hashOf(parentOf(thread)), '#/c/infra');
  assert.equal(hashOf(parentOf(parentOf(thread))), '#/channels');
});
