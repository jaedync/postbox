// A question leaves the page at the moment that the reader answers it, before the hub took the answer.

import { asksInForm } from './channel-model.js';

/** A list that came late can still have the question. After this time the hub does ask, and the page must show it. */
const AGREE_SECS = 30;

export const OPEN = Object.freeze({ tag: 'Open' });

/** Which question a thread asks now. A new version of the form, or new words, are another question. */
export const askKey = (thread) => (asksInForm(thread) ? `f:${thread.artifact_id}:${thread.artifact_rev}` : `w:${thread.message_count}`);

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
