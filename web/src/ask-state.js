// A question leaves the page at the moment that the reader answers it, before the hub took the answer.

import { asksInForm } from './channel-model.js';

/** A list that came late can still have the question. After this time the hub does ask, and the page must show it. */
const AGREE_SECS = 30;

/** A second tap on Submit comes in this time, and then the next card can be under the finger. */
const DOUBLE_TAP_MS = 500;
/** A card that the reader did not touch does not go out in this time after the last answer. */
const UNTOUCHED_MS = 1000;
const FINGER_PX = 40;

export const OPEN = Object.freeze({ tag: 'Open' });

/** Which question a thread asks now. A new version of the form is another question. News below words is not. */
export const askKey = (thread) => (asksInForm(thread) ? `f:${thread.artifact_id}:${thread.artifact_rev}` : `w:${thread.question?.id ?? ''}`);

/**
 * Open -> Sending -> Sent -> Open.
 * - Sending: the answer is on its way, and the question is out of sight. A failure brings it back.
 * - Sent: the hub took the answer, and the data of the page can still be older.
 */
export function transitionAsk(state, event) {
  switch (event.type) {
    case 'send': return state.tag === 'Open' ? { tag: 'Sending', key: event.key } : state;
    case 'sent': return state.tag === 'Sending' ? { tag: 'Sent', key: state.key, at: event.at } : state;
    case 'failed': return state.tag === 'Sending' ? OPEN : state;
    case 'data': return state.tag === 'Sent' && (!event.asks || event.key !== state.key || event.now - state.at > AGREE_SECS) ? OPEN : state;
    default: throw new Error('Unknown event of a question');
  }
}

/**
 * Is this tap the second tap of a double tap on Submit? It must not change or answer the next question.
 * answer: the time and the place of the last answer, or null. tap.touched: when the reader last touched that card, or 0.
 */
export function isSecondTap(answer, tap) {
  if (!answer || tap.touched > answer.at) return false;
  const since = tap.at - answer.at;
  if (tap.sends) return since < (tap.touched ? DOUBLE_TAP_MS : UNTOUCHED_MS);
  return since < DOUBLE_TAP_MS && Math.hypot(tap.x - answer.x, tap.y - answer.y) < FINGER_PX;
}

/**
 * The thread as it is when the hub has the answer, so no list and no number counts it. While the answer is on its way,
 * `before` names the stage that the hub has, and the form in a channel stays the same one.
 */
export function answeredView(thread, state) {
  const { record, delivery } = thread;
  return {
    ...thread,
    delivery: delivery?.stage === 'waiting_human' ? { ...delivery, stage: 'sent', ...(state.tag === 'Sending' && { before: delivery.stage }) } : delivery,
    record: record?.approval?.pending ? { ...record, approval: { ...record.approval, pending: false } } : record,
  };
}
