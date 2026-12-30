import assert from 'node:assert/strict';
import test from 'node:test';
import { OPEN, answeredView, askKey, transitionAsk } from '../src/ask-state.js';
import { asksInForm, asksMe } from '../src/channel-model.js';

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
  assert.equal(data(state, form(1, 'sent'), 103), OPEN, 'the form is answered, and the thread asks again in words');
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
    for (const tag of ['Sending', 'Sent']) assert.equal(asksMe(answeredView(thread, { tag })), false);
    assert.equal(asksMe(thread), true, 'the thread itself does not change');
  }
  assert.notEqual(askKey(words), askKey({ ...words, message_count: 2 }));
});

test('a thread asks in its form only while nobody answered that form', () => {
  assert.equal(asksInForm(form()), true);
  assert.equal(asksInForm(form(1, 'sent')), false, 'a new question in words after an answered form');
  const noDelivery = { ...form(), delivery: null };
  assert.equal(asksInForm(noDelivery), true);
  assert.equal(asksInForm(noDelivery, { submittedAt: null }), true);
  assert.equal(asksInForm(noDelivery, { submittedAt: 5 }), false);
  assert.equal(asksInForm({ ...form(), artifact_kind: 'markdown' }), false);
  assert.equal(asksInForm({ ...form(), record: { state: { phase: 'settled' } } }), false);
});

test('while an answer is on its way, the view keeps the stage that the hub has', () => {
  assert.deepEqual(answeredView(form(), { tag: 'Sending' }).delivery, { stage: 'sent', before: 'waiting_human' });
  assert.deepEqual(answeredView(form(), { tag: 'Sent' }).delivery, { stage: 'sent' });
});
