import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialState, reduce } from '../src/state.js';
import { parsePostHash, postHref, nextPostLink, permitsRead, leavesPost } from '../src/post-links.js';

const first = { threadId: 'topic-1', messageId: 'item_A' };
const second = { threadId: 'topic-2', messageId: 'item_A' };

test('permalinks preserve the app path, not credentials, transient queries or old fragments', () => {
  const url = postHref(first, 'https://example.org/mail/?artifact=abc&filter=all#/thread/old');
  assert.equal(url, 'https://example.org/mail/#/thread/topic-1/post/item_A');
  assert.deepEqual(parsePostHash(new URL(url).hash), first);
  assert.equal(postHref(first, 'https://example.org/?demo=1&extra=ignore'), 'https://example.org/?demo=1#/thread/topic-1/post/item_A');
  for (const value of ['', 'name/post/spoof', 'x?y', '#', '%20', 'x'.repeat(129), undefined, 12]) {
    assert.equal(postHref({ ...first, messageId: value }, url), null);
    if (typeof value === 'string') assert.equal(parsePostHash(`#/thread/a/post/${value}`), null);
  }
  assert.equal(parsePostHash('#/thread/t'), null);
});

test('search accepts old thread-only hits but rejects malformed post coordinates', () => {
  let state = reduce(createInitialState(), { type: 'OPEN_SEARCH' });
  state = reduce(state, { type: 'SEARCH_SUBMITTED', requestId: 2, query: 'result' });
  for (const [message_id, phase] of [[null, 'Ready'], [undefined, 'Ready'], ['ok', 'Ready'], ['/bad', 'Failed'], [42, 'Failed']]) {
    const results = [{ thread_id: 't', title: 'Result', message_id }];
    assert.equal(reduce(state, { type: 'SEARCH_RESULTS_LOADED', requestId: 2, results }).view.phase, phase);
  }
});

test('a reopened post visit reveals again, and only for its own target', () => {
  const linked = { tag: 'Linked', target: first };
  assert.deepEqual(nextPostLink(linked, { type: 'REOPEN', target: first }), { tag: 'Opening', target: first });
  assert.equal(nextPostLink(linked, { type: 'REOPEN', target: second }), linked);
  const idle = { tag: 'Idle' };
  assert.equal(nextPostLink(idle, { type: 'REOPEN', target: first }), idle);
  const missing = { tag: 'Missing', target: first };
  assert.equal(nextPostLink(missing, { type: 'REOPEN', target: first }), missing);
});

test('only snoozing the linked thread consumes its post address', () => {
  const link = { tag: 'Linked', target: first };
  const snooze = { type: 'THREAD_PHASE_CHANGED', id: first.threadId, state: { phase: 'snoozed' } };
  assert.equal(leavesPost(link, { ...snooze, id: second.threadId }, false), false);
  assert.equal(leavesPost(link, { ...snooze, state: { phase: 'working' } }, false), false);
  assert.equal(leavesPost(link, snooze, false), true);
});

test('link transitions never acknowledge a fallback thread or a different latest post', () => {
  let state = { tag: 'Idle' };
  let seed = 293;
  const actions = [
    { type: 'VISIT', target: first }, { type: 'VISIT', target: second },
    { type: 'OPEN', target: first }, { type: 'OPEN', target: second },
    { type: 'REVEAL', target: first }, { type: 'REVEAL', target: second },
    { type: 'AUTH' }, { type: 'MISSING', target: second }, { type: 'LEAVE' },
    { type: 'REOPEN', target: first }, { type: 'REOPEN', target: second },
  ];
  const seen = new Set();
  for (let i = 0; i < 12000; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const action = actions[seed % actions.length];
    const before = state;
    state = nextPostLink(before, action);
    seen.add(state.tag);
    if (action.type !== 'VISIT' && action.target && action.target !== before.target) assert.equal(state, before);
    if (action.type === 'LEAVE') assert.equal(state.tag, 'Idle');
    if (action.type === 'VISIT') assert.equal(state.tag, 'Waiting');
    if (state.tag === 'Linked' && state !== before) assert.equal(before.tag, 'Opening');
    for (const t of [first, second]) {
      assert.equal(permitsRead(state, t.threadId, 'tail'), state.tag === 'Idle');
      assert.equal(permitsRead(state, t.threadId, t.messageId), state.tag === 'Idle' || (state.tag === 'Linked' && state.target === t));
    }
  }
  assert.deepEqual([...seen].sort(), ['Idle', 'Linked', 'Missing', 'Opening', 'Waiting']);
});
