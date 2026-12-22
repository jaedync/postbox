import assert from 'node:assert/strict';
import test from 'node:test';
import { addressOf, viewOfAddress } from '../src/addresses.js';
import { createInitialState, parseHashDeepLink, reduce } from '../src/state.js';

const thread = (id, more = {}) => ({ id, slug: id, title: id, record: { state: { phase: 'inbox' } }, unread_for_human: true, updated_at: 1, participants: [], ...more });
const start = (viewportWidth, more = {}) => reduce(createInitialState({ viewportWidth, ...more }), { type: 'THREADS_LOADED', threads: [thread('one'), thread('two')] });
const after = (state, ...actions) => actions.reduce(reduce, state);
const PHONE = 390; const MAC = 1440;

test('each view has its own address, and the address gives the view back', () => {
  const pair = 'pair:dev 1::ö/%2F';
  const cases = [
    [[], '', { tag: 'Mail', filter: 'inbox' }],
    [[{ type: 'NAVIGATE_MAIL', filter: 'all' }], '#/mail/all', { tag: 'Mail', filter: 'all' }],
    [[{ type: 'OPEN_SETTINGS' }], '#/settings', { tag: 'Settings' }],
    [[{ type: 'OPEN_AGENTS' }], '#/agents', { tag: 'Agents', conversation: null }],
    [[{ type: 'OPEN_AGENTS' }, { type: 'SELECT_AGENT_CONVERSATION', key: 'thread:one' }], '#/agents/thread:one', { tag: 'Agents', conversation: 'thread:one' }],
    [[{ type: 'OPEN_AGENTS' }, { type: 'SELECT_AGENT_CONVERSATION', key: pair }], '#/agents/pair:dev%201::%C3%B6%2F%252F', { tag: 'Agents', conversation: pair }],
    [[{ type: 'OPEN_SEARCH', query: '' }], '#/search', { tag: 'Search', query: '' }],
    [[{ type: 'OPEN_SEARCH', query: '' }, { type: 'SEARCH_SUBMITTED', query: '50% off / a#b', requestId: 1 }], '#/search/50%25%20off%20%2F%20a%23b', { tag: 'Search', query: '50% off / a#b' }],
  ];
  for (const width of [PHONE, MAC]) {
    for (const [actions, address, view] of cases) {
      assert.equal(addressOf(after(start(width), ...actions)), address);
      assert.deepEqual(viewOfAddress(address), view);
      assert.equal(parseHashDeepLink(address), null, 'the link reader leaves the address of a view alone');
    }
    const open = after(start(width), { type: 'OPEN_THREAD', id: 'two' });
    assert.equal(addressOf(open), '#/thread/two');
    assert.deepEqual(parseHashDeepLink('#/thread/two'), { kind: 'thread', id: 'two' });
    assert.equal(viewOfAddress('#/thread/two'), null);
  }
});

test('half of a character in a search makes an address too', () => {
  const search = after(start(PHONE), { type: 'OPEN_SEARCH', query: '' }, { type: 'SEARCH_SUBMITTED', query: 'x\uD83D y', requestId: 1 });
  assert.equal(addressOf(search), '#/search/x%EF%BF%BD%20y');
});

test('the address names a thread only after the reader opened it', () => {
  const first = start(MAC);
  assert.equal(first.activeThreadId, 'one', 'the split view shows the first row by itself');
  assert.equal(addressOf(first), '');
  const down = after(first, { type: 'MOVE_SELECTION', delta: 1 });
  assert.equal(addressOf(down), '#/thread/two');
  assert.equal(addressOf(after(start(PHONE), { type: 'MOVE_SELECTION', delta: 1 })), '', 'a phone list shows no thread');
  const gone = after(down, { type: 'THREAD_TRASHED', id: 'two' });
  assert.equal(addressOf(gone), '', 'the next row comes by itself');
  const typing = after(first, { type: 'OPEN_SEARCH', query: '' }, { type: 'SEARCH_QUERY_CHANGED', query: 'dra' });
  assert.equal(addressOf(typing), '#/search');
});

test('an address that names no view gives null', () => {
  for (const hash of ['#/settings/x', '#/agents/%E0%A4%A', '#/agents/nobody', '#/agents/thread:a/b', '#/search/%', '#/mail/none', '#/Settings', '#settings', '#/searching', `#/search/${'x'.repeat(600)}`]) {
    assert.equal(viewOfAddress(hash), null, hash);
  }
});

test('a thread opens in the list that its history entry names', () => {
  const state = after(start(MAC), { type: 'OPEN_SETTINGS' });
  const all = after(state, { type: 'OPEN_THREAD', id: 'two', filter: 'all', linkVisit: true });
  assert.deepEqual([all.view.filter, all.lastMailFilter, all.activeThreadId], ['all', 'all', 'two']);
  const wrong = after(state, { type: 'OPEN_THREAD', id: 'two', filter: 'trash', linkVisit: true });
  assert.equal(wrong.view.filter, 'inbox', 'a list without the thread is not used');
});
