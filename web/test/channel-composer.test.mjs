import assert from 'node:assert/strict';
import test from 'node:test';
import { matchingAgents, nameAtCaret, recipientText, stashBoxes, transitionComposer, unstashBoxes } from '../src/channel-composer.js';
import { createChannelData, partsOf, sendPost, sendText, transitionLink, untilAnswer } from '../src/channel-data.js';

const refused = (status) => Object.assign(new Error('refused'), { status });
/** The storage of a tab. */
const tab = () => { const kept = new Map(); return { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value), removeItem: (key) => kept.delete(key), size: () => kept.size }; };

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
    getThreadTimeline: async () => ({ messages: [] }),
  };
  const deliver = async (id) => { calls.push('post ' + id); if (fail) throw refused(409); };
  const draft = {};
  const send = (title, channel = 'infra') => sendPost(api, draft, { title, text: title, channel, deliver });
  await assert.rejects(send('one'));
  assert.equal(draft.thread.id, 't1');
  await assert.rejects(send('one'));
  assert.deepEqual(calls, ['create one', 'place t1 infra', 'post t1', 'post t1']);
  fail = false;
  assert.equal(await send('two'), 't2');
  assert.deepEqual(calls.slice(4), ['trash t1', 'create two', 'place t2 infra', 'post t2']);
  assert.equal(draft.thread, null);
  calls.length = 0;
  await send('three', 'general');
  assert.deepEqual(calls, ['create three', 'post t3'], 'general holds the threads without a place');
});

test('an unfinished post keeps its thread until that thread is in the trash, and a thread that is gone is no obstacle', async () => {
  const gone = refused(404);
  let trash = new Error('down');
  let made = 0;
  const api = { getThreadTimeline: async () => ({ messages: [] }), createThread: async () => ({ id: 't' + ++made }), placeThread: async () => {}, trashThread: async () => { if (trash) throw trash; } };
  const draft = { thread: { id: 'old', title: 'one', placed: true } };
  const send = (title, deliver = async () => {}) => sendPost(api, draft, { title, text: title, channel: 'infra', deliver });
  await assert.rejects(send('two'));
  assert.equal(draft.thread.id, 'old', 'the empty thread is still there, so the next try takes it away');
  trash = gone;
  await assert.rejects(send('two', async () => { throw gone; }));
  assert.equal(draft.thread, null, 'another page took the thread away, so the next try makes a new one');
  draft.thread = { id: 'trashed', title: 'one', placed: true };
  trash = refused(409);
  assert.equal(await send('three'), 't' + made, 'a thread that is in the trash is no obstacle');
});

test('a post to a channel that is gone or closed leaves no empty thread behind', async () => {
  for (const status of [404, 409]) {
    const trashed = [];
    const api = { getThreadTimeline: async () => ({ messages: [] }), createThread: async () => ({ id: 't1' }), placeThread: async () => { throw refused(status); }, trashThread: async (id) => { trashed.push(id); } };
    const draft = {};
    await assert.rejects(sendPost(api, draft, { title: 'one', text: 'one', channel: 'old', deliver: async () => {} }), (error) => error.shown && /#old takes no new posts/.test(error.message));
    assert.deepEqual([trashed, draft.thread], [['t1'], null]);
  }
});

test('older words of the reader never count as a reply that got lost', async () => {
  const messages = [{ id: 'm1', via: 'human', author_handle: 'ana', body: 'Yes' }, { id: 'm2', via: 'agent', author_handle: 'mira', body: 'May I deploy build 2?' }];
  const api = { getThreadTimeline: async () => ({ viewer_handle: 'ana', messages: [...messages] }) };
  const draft = {};
  const lost = async () => { throw new TypeError('Load failed'); };
  await assert.rejects(sendText(api, draft, { id: 't', text: 'Yes', known: null, deliver: lost }), 'the page did not have the messages yet');
  await assert.rejects(sendText(api, draft, { id: 't', text: 'Yes', known: null, deliver: lost }), 'the second try does not take the old words either');
  await sendText(api, draft, { id: 't', text: 'Yes', known: null, deliver: async () => { messages.push({ id: 'm3', via: 'human', author_handle: 'ana', body: 'Yes' }); throw new TypeError('Load failed'); } });
  assert.deepEqual([messages.length, draft.open], [3, null]);
  const down = { getThreadTimeline: lost };
  await assert.rejects(sendText(down, draft, { id: 't', text: 'Yes', known: null, deliver: async () => assert.fail('nothing goes out before the page knows the thread') }));
});

/** A hub that can lose its answer, its next request or both. All that the reader sent must be there one time. */
function hubThatFails() {
  const threads = new Map();
  let count = 0;
  let faults = [];
  const step = (run) => {
    const fault = faults.shift() ?? 'none';
    if (fault === 'request') throw new TypeError('Load failed');
    const value = run();
    if (fault === 'answer') throw new TypeError('Load failed');
    if (fault === 'server') throw refused(502);
    return value;
  };
  const api = {
    createThread: async ({ title }) => step(() => { const id = 't' + ++count; threads.set(id, { title, trashed: false, messages: [] }); return { id }; }),
    placeThread: async () => step(() => null),
    trashThread: async (id) => step(() => { threads.get(id).trashed = true; }),
    getThreadTimeline: async (id) => step(() => ({ viewer_handle: 'owner', messages: [...threads.get(id).messages] })),
  };
  const deliver = (text) => async (id) => step(() => { threads.get(id).messages.push({ id: 'm' + ++count, via: 'human', author_handle: 'owner', body: text }); });
  return { api, threads, deliver, fail: (next) => { faults = next; }, sent: () => [...threads.values()].filter((thread) => !thread.trashed).flatMap((thread) => thread.messages.map((message) => message.body)) };
}

test('each text goes out one time, whatever request or answer gets lost, also when the page loads again', async () => {
  const kinds = ['none', 'none', 'request', 'answer', 'server'];
  let seed = 11;
  const random = (below) => { seed = (seed * 48271) % 2147483647; return seed % below; };
  let retried = 0;
  for (let round = 0; round < 400; round += 1) {
    const hub = hubThatFails();
    hub.threads.set('old', { title: 'Old', trashed: false, messages: [{ id: 'm0', via: 'human', author_handle: 'owner', body: 'yes' }, { id: 'm00', via: 'agent', author_handle: 'mira', body: 'Again?' }] });
    let draft = {};
    const wanted = [];
    for (const [at, text] of ['yes', 'Restart the job', 'Restart the job'].entries()) {
      const reply = random(2) === 0;
      const known = random(3) === 0 ? null : hub.threads.get('old').messages.map((message) => message.id);
      for (let tries = 0, done = false; !done; tries += 1) {
        assert.ok(tries < 40);
        hub.fail(tries < 30 ? Array.from({ length: 8 }, () => kinds[random(kinds.length)]) : []);
        const deliver = hub.deliver(text);
        try {
          await (reply ? sendText(hub.api, draft, { id: 'old', text, known, deliver }) : sendPost(hub.api, draft, { title: text, text, channel: 'infra', deliver }));
          done = true;
        } catch { retried += 1; }
        if (random(3) === 0) draft = JSON.parse(JSON.stringify(draft));
      }
      hub.fail([]);
      wanted.push(text);
      assert.deepEqual(hub.sent().toSorted(), ['Again?', 'yes', ...wanted].toSorted(), `round ${round}, text ${at}`);
    }
  }
  assert.ok(retried > 200, 'the faults did their work');
});

test('a post that came through is never put in the trash for other words', async () => {
  const hub = hubThatFails();
  const draft = {};
  const send = (text) => sendPost(hub.api, draft, { title: text, text, channel: 'general', deliver: hub.deliver(text) });
  hub.fail(['none', 'answer', 'request']);
  await assert.rejects(send('Rotate the keys'));
  hub.fail([]);
  await send('Rotate the keys today');
  assert.deepEqual(hub.sent(), ['Rotate the keys', 'Rotate the keys today']);
});

test('the texts of the boxes come back to their writer in the next page of the tab, one time', () => {
  const storage = tab();
  const drafts = new Map([['c:infra', { text: 'Half a post', chosen: 'mira', thread: { id: 't1', title: 'Half', placed: true }, open: null }], ['c:postbox', { text: ' ', chosen: null, thread: null }]]);
  stashBoxes(drafts, { handle: 'ana' }, storage);
  const mine = (writer) => writer?.handle === 'ana';
  const next = new Map([['c:web', { text: 'Newer' }]]);
  unstashBoxes(next, mine, storage);
  assert.deepEqual([...next], [['c:web', { text: 'Newer' }], ['c:infra', drafts.get('c:infra')]]);
  assert.equal(storage.size(), 0);
  stashBoxes(drafts, { handle: 'ana' }, storage);
  const other = new Map();
  unstashBoxes(other, (writer) => writer?.handle === 'ben', storage);
  unstashBoxes(other, mine, storage);
  assert.equal(other.size, 0, 'another reader ends the wait');
  stashBoxes(drafts, { handle: 'ana' }, storage);
  stashBoxes(new Map(), { handle: 'ana' }, storage);
  assert.equal(storage.size(), 0, 'an empty page keeps nothing');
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

test('the lists load again when the event stream starts, so an event before it is not lost', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const later = () => { t.mock.timers.tick(1000); return new Promise((resolve) => setImmediate(resolve)); };
  let live = null;
  let lists = 0;
  const api = { getMe: async () => ({ handle: 'owner' }), listThreads: async () => { lists += 1; return []; }, listChannels: async () => ({ channels: [], placements: {}, work: [], views: [] }), listPeers: async () => [], getActivity: async () => ({ items: [] }),
    subscribeEvents: (on) => { live = on.onLive; return () => {}; } };
  const store = createChannelData(api, { onChange: () => {}, onError: () => {} });
  await store.start();
  assert.equal(lists, 1);
  live({}, { opened: true, reconnected: false });
  await later();
  assert.equal(lists, 2);
  assert.equal(store.get().link, 'Live');
  live({}, { reconnected: false });
  await later();
  assert.equal(lists, 2, 'an event on an open stream loads only what it can change');
});

test('the last of two fast choices is the last one at the hub and on the page', async () => {
  const saved = [];
  const waits = [Promise.withResolvers(), Promise.withResolvers()];
  const api = { changeChannelView: async (channel, change) => { await waits[saved.length].promise; saved.push(change.push); if (change.push === 'none') throw new Error('down'); return { channel, ...change }; } };
  const store = createChannelData(api, { onChange: () => {}, onError: () => {} });
  const choices = [store.changeView('infra', { push: 'none' }), store.changeView('infra', { push: 'all' })];
  waits[1].resolve();
  waits[0].resolve();
  assert.deepEqual((await Promise.allSettled(choices)).map(({ status }) => status), ['rejected', 'fulfilled'], 'a failure stops no later choice');
  assert.deepEqual([saved, store.get().directory.views], [['none', 'all'], [{ channel: 'infra', push: 'all' }]]);
});

test('a reader who may not see who has a post still reads the posts', async () => {
  let changed = () => {};
  const refusal = Object.assign(new Error('no'), { status: 403 });
  const api = { getThreadTimeline: async () => ({ messages: [{ id: 'm', body: 'Hi' }] }), listNotifications: async () => { throw refusal; } };
  const store = createChannelData(api, { onChange: () => changed(), onError: () => {}, retryMs: 2 });
  const thread = { id: 't', message_count: 1, updated_at: 1 };
  store.messages(thread);
  await new Promise((resolve) => { changed = resolve; });
  const { value, notices, error } = store.messages(thread);
  assert.deepEqual([value?.length, notices, error], [1, [], null]);
});

test('an event reloads only the parts that it can change, and an unknown one reloads all', () => {
  assert.deepEqual(partsOf('peer_updated'), ['peers', 'directory']);
  assert.deepEqual(partsOf('thread_reply'), ['threads']);
  assert.deepEqual(partsOf('work_updated'), ['directory'], 'the threads stay as they are');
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

test('a request runs until the hub answers, and a refusal or a reader who went on ends it', async () => {
  const failure = (status) => Object.assign(new Error('no'), { status });
  const answers = (...list) => async () => { const next = list.shift(); if (next instanceof Error) throw next; return next; };
  const waits = [];
  const onWait = (tries) => waits.push(tries);
  assert.equal(await untilAnswer(answers(failure(502), new TypeError('Load failed'), 'here'), { onWait, firstMs: 1 }), 'here');
  assert.deepEqual(waits, [1, 2]);
  await assert.rejects(untilAnswer(answers(failure(502), failure(403), 'here'), { firstMs: 1 }), { status: 403 });
  await assert.rejects(untilAnswer(answers(new RangeError('a fault of the page'), 'here'), { firstMs: 1 }), RangeError);
  let open = true;
  assert.equal(await untilAnswer(answers(failure(502), 'here'), { firstMs: 1, goesOn: () => open, onWait: () => { open = false; } }), null);
});
