import assert from 'node:assert/strict';
import test from 'node:test';
import { OPEN, answeredView, askKey, transitionAsk } from '../src/ask-state.js';
import { asksMe } from '../src/channel-model.js';

const form = (rev = 1, stage = 'waiting_human') => ({ id: 't', artifact_id: 'a', artifact_kind: 'form', artifact_rev: rev, message_count: 1, delivery: { stage }, record: { state: { phase: 'inbox' }, approval: { pending: true } }, contributors: [{ handle: 'mira', via: 'agent' }] });
const send = (thread, at = 100) => transitionAsk(OPEN, { type: 'send', key: askKey(thread), at });
const data = (state, thread, now) => transitionAsk(state, { type: 'data', asks: asksMe(thread), key: askKey(thread), now });

test('a sent answer hides its question until the hub agrees', () => {
  let state = send(form());
  assert.equal(state.tag, 'Sending');
  assert.equal(data(state, form(), 101), state, 'an older list does not bring it back');
  state = transitionAsk(state, { type: 'sent', at: 102 });
  assert.equal(state.tag, 'Sent');
  assert.equal(data(state, form(), 103), state);
  assert.equal(data(state, form(1, 'sent'), 103).tag, 'Sent', 'the approval of the thread still waits');
  assert.equal(data(state, { ...form(1, 'sent'), record: { state: { phase: 'inbox' } } }, 103), OPEN);
});

test('a failed answer and a new question show the question again', () => {
  assert.equal(transitionAsk(send(form()), { type: 'failed' }), OPEN);
  const sent = transitionAsk(send(form()), { type: 'sent', at: 100 });
  assert.equal(data(sent, form(2), 101), OPEN);
});

test('a question never stays hidden when the hub goes on asking', () => {
  const sent = transitionAsk(send(form()), { type: 'sent', at: 100 });
  assert.equal(data(sent, form(), 129), sent);
  assert.equal(data(sent, form(), 131), OPEN);
  assert.equal(data(send(form()), form(), 9999).tag, 'Sending', 'the request itself has a time limit');
});

test('events that do not belong to a state change nothing', () => {
  assert.equal(transitionAsk(OPEN, { type: 'sent', at: 1 }), OPEN);
  assert.equal(transitionAsk(OPEN, { type: 'failed' }), OPEN);
  const sending = send(form());
  assert.equal(transitionAsk(sending, { type: 'send', key: 'x', at: 1 }), sending);
  assert.throws(() => transitionAsk(OPEN, { type: 'other' }));
});

test('an answered question counts nowhere, for a form and for words', () => {
  const words = { ...form(), artifact_id: null, artifact_kind: null, delivery: null };
  for (const thread of [form(), words]) {
    assert.equal(asksMe(thread), true);
    assert.equal(asksMe(answeredView(thread)), false);
    assert.equal(asksMe(thread), true, 'the thread itself does not change');
  }
  assert.notEqual(askKey(words), askKey({ ...words, message_count: 2 }));
});
