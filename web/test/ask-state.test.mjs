import assert from 'node:assert/strict';
import test from 'node:test';
import { OPEN, answeredView, askKey, isSecondTap, transitionAsk } from '../src/ask-state.js';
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

test('the next question in words does not wait for the end of the last one', () => {
  const words = (id) => ({ ...form(), artifact_id: null, artifact_kind: null, delivery: null, question: { id, author: 'mira', asked_at: 100 } });
  const sent = transitionAsk(send(words(7)), { type: 'sent', at: 100 });
  assert.equal(data(sent, words(7), 101), sent, 'the list is from before the answer');
  assert.equal(data(sent, words(8), 101), OPEN);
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
  const asked = (id) => askKey({ ...words, question: { id, author: 'mira', asked_at: 100 } });
  assert.equal(askKey({ ...words, message_count: 2, question: { id: 7 } }), asked(7), 'news of the agent is not another question');
  assert.notEqual(asked(8), asked(7), 'the next question of the thread');
});

test('the second tap of a double tap on Submit does nothing to the next card', () => {
  const answer = { at: 5000, x: 200, y: 330 };
  const tap = (ms, more) => isSecondTap(answer, { at: 5000 + ms, x: 205, y: 326, sends: false, touched: 0, ...more });
  assert.equal(tap(200), true, 'a choice of the next card under the same finger');
  assert.equal(tap(200, { sends: true }), true);
  assert.equal(tap(200, { y: 500 }), false, 'a tap at another place means that place');
  assert.equal(tap(700), false, 'a later tap on a choice means it');
  assert.equal(tap(700, { sends: true }), true, 'a card that nobody touched does not go out so soon');
  assert.equal(tap(1100, { sends: true }), false);
  assert.equal(tap(700, { sends: true, touched: 4000 }), false, 'a card that the reader filled before');
  assert.equal(tap(300, { sends: true, touched: 4000 }), true);
  assert.equal(tap(300, { sends: true, y: 500, touched: 5100 }), false, 'the reader touched this card after the answer');
  assert.equal(isSecondTap(null, { at: 5100, x: 0, y: 0, sends: true, touched: 0 }), false, 'no answer yet');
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
