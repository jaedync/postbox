import assert from 'node:assert/strict';
import test from 'node:test';
import { matchingAgents, nameAtCaret, recipientText, transitionComposer } from '../src/channel-composer.js';
import { createChannelData, partsOf, sendPost, transitionLink } from '../src/channel-data.js';

test('a press during a send does nothing, and a failed send goes back to the text', () => {
  assert.equal(transitionComposer('Editing', 'send'), 'Sending');
  assert.equal(transitionComposer('Sending', 'send'), 'Sending');
  assert.equal(transitionComposer('Sending', 'failed'), 'Editing');
  assert.equal(transitionComposer('Editing', 'sent'), 'Editing');
});

test('the list of names opens only at an @ that starts a word', () => {
  assert.deepEqual(nameAtCaret('ask @bui', 8), { query: 'bui', start: 5 });
  assert.deepEqual(nameAtCaret('@', 1), { query: '', start: 1 });
  assert.equal(nameAtCaret('me@host', 7), null);
  assert.equal(nameAtCaret('@builder done', 13), null);
});

test('agents of this channel that listen come first', () => {
  const agents = [{ handle: 'a-far', listening: true }, { handle: 'a-near', listening: true, near: true }, { handle: 'a-off', listening: false }, { handle: 'other', listening: true }];
  assert.deepEqual(matchingAgents(agents, 'a-', (agent) => agent.near).map((agent) => agent.handle), ['a-near', 'a-far', 'a-off']);
});

test('the composer says who gets the text', () => {
  const to = (...handles) => recipientText({ tag: 'Agents', agents: handles.map((handle) => ({ handle })) });
  assert.deepEqual(to('builder'), { lead: 'To', name: 'builder' });
  assert.deepEqual(to('builder', 'mira'), { lead: 'To', name: 'builder, mira' });
  assert.deepEqual(to('builder', 'mira', 'otto'), { lead: 'To', name: '3 agents' });
  assert.deepEqual(recipientText({ tag: 'Away', handles: ['mira', 'otto'] }), { lead: 'Not listening:', name: 'mira, otto' });
  assert.deepEqual(recipientText({ tag: 'Nobody', why: 'chosen' }), { lead: 'To nobody', name: null });
  assert.deepEqual(recipientText({ tag: 'Nobody', why: 'none' }), { lead: 'No agent gets this', name: null });
});

test('a second try of a post goes on with the same thread, and new words take a new one', async () => {
  const calls = [];
  let made = 0;
  let fail = true;
  const api = {
    createThread: async ({ title }) => { calls.push('create ' + title); return { id: 't' + ++made }; },
    placeThread: async (id, channel) => { calls.push('place ' + id + ' ' + channel); },
    trashThread: async (id) => { calls.push('trash ' + id); },
  };
  const deliver = async (id) => { calls.push('post ' + id); if (fail) throw new Error('409'); };
  const draft = {};
  await assert.rejects(sendPost(api, draft, { title: 'one', channel: 'infra', deliver }));
  assert.equal(draft.thread.id, 't1');
  await assert.rejects(sendPost(api, draft, { title: 'one', channel: 'infra', deliver }));
  assert.deepEqual(calls, ['create one', 'place t1 infra', 'post t1', 'post t1']);
  fail = false;
  assert.equal(await sendPost(api, draft, { title: 'two', channel: 'infra', deliver }), 't2');
  assert.deepEqual(calls.slice(4), ['trash t1', 'create two', 'place t2 infra', 'post t2']);
  assert.equal(draft.thread, null);
  calls.length = 0;
  await sendPost(api, draft, { title: 'three', channel: 'general', deliver });
  assert.deepEqual(calls, ['create three', 'post t3'], 'general holds the threads without a place');
});

test('an unfinished post keeps its thread until that thread is in the trash, and a thread that is gone is no obstacle', async () => {
  const gone = Object.assign(new Error('gone'), { status: 404 });
  let trash = new Error('down');
  let made = 0;
  const api = { createThread: async () => ({ id: 't' + ++made }), placeThread: async () => {}, trashThread: async () => { if (trash) throw trash; } };
  const draft = { thread: { id: 'old', title: 'one', placed: true } };
  await assert.rejects(sendPost(api, draft, { title: 'two', channel: 'infra', deliver: async () => {} }));
  assert.equal(draft.thread.id, 'old', 'the empty thread is still there, so the next try takes it away');
  trash = gone;
  await assert.rejects(sendPost(api, draft, { title: 'two', channel: 'infra', deliver: async () => { throw gone; } }));
  assert.equal(draft.thread, null, 'another page took the thread away, so the next try makes a new one');
  draft.thread = { id: 'trashed', title: 'one', placed: true };
  trash = Object.assign(new Error('in the trash'), { status: 409 });
  assert.equal(await sendPost(api, draft, { title: 'three', channel: 'infra', deliver: async () => {} }), 't' + made, 'a thread that is in the trash is no obstacle');
});

test('a file that did not load loads again, and the page never takes the failure for the file', async () => {
  let tries = 0;
  const raw = { artifact: { id: 'a', title: 'A', current_rev: 1, kind: 'markdown' }, revision: { rev: 1, kind: 'markdown', body: 'Text' } };
  const api = { getArtifact: async () => { tries += 1; if (tries < 3) throw Object.assign(new Error('down'), { status: 503 }); return raw; } };
  let changed = () => {};
  const store = createChannelData(api, { onChange: () => changed(), onError: () => {}, retryMs: 2 });
  const thread = { id: 't', artifact_id: 'a', artifact_rev: 1, artifact_server_rev: 1 };
  assert.equal(store.file(thread).value, null);
  await new Promise((resolve) => { changed = () => { if (store.file(thread).value) resolve(); }; });
  assert.equal(tries, 3);
  assert.equal(store.file(thread).error, null);
});

test('the lists load again when the event stream starts, so an event before it is not lost', async () => {
  let live = null;
  let lists = 0;
  const api = { getMe: async () => ({ handle: 'owner' }), listThreads: async () => { lists += 1; return []; }, listChannels: async () => ({ channels: [], placements: {}, work: [], views: [] }), listPeers: async () => [], getActivity: async () => ({ items: [] }),
    subscribeEvents: (on) => { live = on.onLive; return () => {}; } };
  const store = createChannelData(api, { onChange: () => {}, onError: () => {} });
  await store.start();
  assert.equal(lists, 1);
  live({}, { opened: true, reconnected: false });
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(lists, 2);
  assert.equal(store.get().link, 'Live');
  live({}, { reconnected: false });
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(lists, 2, 'an event on an open stream loads only what it can change');
});

test('an event reloads only the parts that it can change, and an unknown one reloads all', () => {
  assert.deepEqual(partsOf('peer_updated'), ['peers', 'directory']);
  assert.deepEqual(partsOf('thread_reply'), ['threads']);
  assert.deepEqual(partsOf('peer_activity'), ['peers', 'talk']);
  assert.ok(partsOf('peer_activity', 't').includes('threads'), 'an agent put a file in a thread');
  assert.equal(partsOf('resync').length, 4);
});

test('the link shows Late after a loss and never leaves SignedOut', () => {
  assert.equal(transitionLink('Loading', 'loaded'), 'Late');
  assert.equal(transitionLink('Loading', 'live'), 'Live');
  assert.equal(transitionLink('Live', 'loaded'), 'Live');
  assert.equal(transitionLink('Live', 'lost'), 'Late');
  assert.equal(transitionLink('SignedOut', 'live'), 'SignedOut');
});
