import assert from 'node:assert/strict';
import test from 'node:test';
import { matchingAgents, nameAtCaret, recipientText, transitionComposer } from '../src/channel-composer.js';
import { partsOf, transitionLink } from '../src/channel-data.js';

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
  assert.deepEqual(recipientText({ tag: 'Agent', handle: 'builder' }), { lead: 'Goes to', name: 'builder' });
  assert.deepEqual(recipientText({ tag: 'Nobody' }), { lead: 'Wakes nobody', name: null });
});

test('an event reloads only the parts that it can change, and an unknown one reloads all', () => {
  assert.deepEqual(partsOf('peer_updated'), ['peers', 'directory']);
  assert.deepEqual(partsOf('thread_reply'), ['threads']);
  assert.equal(partsOf('resync').length, 4);
});

test('the link shows Late after a loss and never leaves SignedOut', () => {
  assert.equal(transitionLink('Loading', 'loaded'), 'Late');
  assert.equal(transitionLink('Loading', 'live'), 'Live');
  assert.equal(transitionLink('Live', 'loaded'), 'Live');
  assert.equal(transitionLink('Live', 'lost'), 'Late');
  assert.equal(transitionLink('SignedOut', 'live'), 'SignedOut');
});
