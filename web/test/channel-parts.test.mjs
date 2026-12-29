import assert from 'node:assert/strict';
import { test } from 'node:test';
import { liveOf } from '../src/channel-parts.js';

const ctx = { agentsByName: new Map([['lead', { state: 'Working', signAt: 100 }]]) };
const thread = { record: { state: { phase: 'inbox' } } };
const said = (author_handle, kind, body) => ({ author_handle, kind, body, created_at: 100 });

test('a step sent in the same second as a post shows, and a later post ends it', () => {
  const messages = [said('lead', 'message', 'I start.'), said('lead', 'progress', '2/5 Read the code')];
  assert.deepEqual(liveOf(ctx, thread, messages)?.steps, { done: 2, total: 5 });
  assert.equal(liveOf(ctx, thread, [...messages, said('other', 'message', 'I look too.')])?.handle, 'lead');
  assert.equal(liveOf(ctx, thread, [...messages, said('lead', 'message', 'Done.')]), null);
});
