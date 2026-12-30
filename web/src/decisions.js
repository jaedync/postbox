// Drafts live only in this tab, in Mail and in the channels. A different user or a different request must never inherit consent.
const drafts = new Map();
let replies = new Map();
let held = null;
const revisionOf = form => form.artifact_rev ?? form.rev ?? 1;
const kindOf = field => field.kind ?? field.type;

// The text of each question, to find the ones that a new revision keeps. The fields of a form never
// change in place, so one list of fields needs this one time, and not at each key.
const signatures = new WeakMap();
function signatureOf(fields) {
  let signature = signatures.get(fields);
  if (!signature) signatures.set(fields, signature = new Map(fields.map(field => [field.id, JSON.stringify(field)])));
  return signature;
}

export function dropDrafts(id) {
  if (id != null) return drafts.delete(id);
  drafts.clear();
  held = null;
  replies.clear();
  replies = new Map();
}

function withoutConsent(draft) {
  const isConsent = id => kindOf(JSON.parse(draft.fields.get(id) ?? '{}')) === 'confirm';
  return { ...draft, values: Object.fromEntries(Object.entries(draft.values).filter(([id]) => !isConsent(id))) };
}

/** No answer came, or a server on the way was in trouble. The hub can still have the text. */
export const noAnswer = error => error?.status === undefined || error.status >= 500;

/**
 * The form answers and replies of `owner`, or else the ones that wait already. A reply without an answer has its first try.
 * Mail gives the recipient of each reply. The channels have none, so there a reply keeps the one that it came with.
 */
function waitingFor(owner, recipientOf) {
  const texts = [...replies].map(([id, { state, recipient }]) => [id, unsentText(state), state.tried ?? null, (recipientOf ? recipientOf(id) : recipient) ?? null]).filter(([, text]) => text.trim());
  const forms = new Map([...drafts].map(([id, draft]) => [id, withoutConsent(draft)]));
  return forms.size + texts.length > 0 && owner != null ? { owner, drafts: forms, texts } : held;
}

/** A session ended. The form answers and replies wait out of reach until `owner` signs in again, who then gives a consent again. */
export function holdDrafts(owner, recipientOf) {
  const waiting = waitingFor(owner, recipientOf);
  dropDrafts();
  held = waiting;
}

const STASH_KEY = 'postbox.drafts.v1';
export const BOXES_KEY = 'postbox.channel_boxes.v1';

/** The reader signed out. The next one at this tab must not find any text. */
export function forgetStash(storage) {
  for (const key of [STASH_KEY, BOXES_KEY]) storage.removeItem(key);
}

/** Mail and the channels are two pages. The page that the reader leaves gives the texts to the next page of this tab. */
export function stashDrafts(owner, storage, recipientOf) {
  const waiting = waitingFor(owner, recipientOf);
  if (!waiting) return storage.removeItem(STASH_KEY);
  const forms = [...waiting.drafts].map(([id, draft]) => [id, { ...draft, fields: [...draft.fields] }]);
  return storage.setItem(STASH_KEY, JSON.stringify({ owner: waiting.owner, forms, texts: waiting.texts }));
}

/** The texts of the page before wait until `returnDrafts` knows the reader. */
export function unstashDrafts(storage) {
  const { owner, forms, texts } = JSON.parse(storage.getItem(STASH_KEY) ?? '{}');
  storage.removeItem(STASH_KEY);
  if (forms) held = { owner, drafts: new Map(forms.map(([id, draft]) => [id, { ...draft, fields: new Map(draft.fields) }])), texts };
}

/** Someone signed in. Returns true when that is the writer, and the form answers and replies are back. `onRecipient` gets the recipient of each reply that had one. */
export function returnDrafts(isWriter, onRecipient) {
  if (!held) return false;
  const waiting = held;
  held = null;
  if (!isWriter(waiting.owner)) return false;
  for (const [id, draft] of waiting.drafts) drafts.set(id, drafts.has(id) ? joinedDraft(draft, drafts.get(id)) : draft);
  for (const [id, text, tried, recipient] of waiting.texts) {
    if (recipient) onRecipient?.(id, recipient);
    const now = replies.get(id);
    if (!now) { replies.set(id, { recipient, state: { tag: 'Editing', text, ...(Array.isArray(tried?.known) && { tried }) } }); continue; }
    now.recipient ??= recipient;
    const event = { type: 'held', text, ...(Array.isArray(tried?.known) && { tried }) };
    if (now.sync) now.sync(event);
    else now.state = transitionReply(now.state, event);
  }
  return true;
}

/** The reader answered here before the page knew who it is. No text of before gets lost, and a new choice takes the place of the old one. */
function joinedDraft(before, now) {
  const answer = (id, value) => {
    const field = JSON.parse(now.fields.get(id) ?? '{}');
    const old = before.values[id];
    if (before.fields.get(id) !== now.fields.get(id) || old === undefined) return value;
    const start = field.default ?? (kindOf(field) === 'scale' ? field.min ?? 1 : '');
    if (value == null || String(value) === '' || String(value) === String(start)) return old;
    return kindOf(field) === 'text' ? joined(String(old ?? ''), value) : value;
  };
  const values = Object.fromEntries(Object.entries(now.values).map(([id, value]) => [id, answer(id, value)]));
  return { ...now, values, feedback: joined(before.feedback, now.feedback), boxOpen: now.boxOpen || before.boxOpen };
}

/** The clocks of the device and the hub can differ. */
const CLOCK_SLACK_MS = 120_000;

/** The topics that the page showed last, the handle of its reader, and who hears that a reply without an answer came. */
let page = { threads: [], me: undefined, onCame: undefined };

const topicOf = id => page.threads.find(thread => thread.id === id);
const sameWords = (messages, text) => (messages ?? []).filter(message => message.body.trim() === text);
const isMine = message => message.via === 'human' && message.author_handle === page.me;

/** The first try of a reply. The messages can load later than the box, so the count of the topic also says what it had. */
function firstTry(id, value) {
  const { message_count: count = 0, messages } = topicOf(id) ?? {};
  const text = value.trim();
  return { at: Date.now(), text, count, known: sameWords(messages, text).map(message => message.id) };
}

/**
 * A reply without an answer stays in its box, because nobody knows whether the hub has it. The messages of its topic
 * can show that it came. One that the topic had before the first try is another reply with the same words.
 */
function settle() {
  for (const [id, draft] of [...replies]) {
    const { tag, tried } = draft.state;
    if (tag !== 'Editing' || !tried) continue;
    const later = topicOf(id)?.messages?.slice(tried.count);
    if (!sameWords(later, tried.text).some(message => isMine(message) && !tried.known.includes(message.id) && message.created_at * 1000 > tried.at - CLOCK_SLACK_MS)) continue;
    if (draft.sync) draft.sync({ type: 'came' });
    else draft.state = transitionReply(draft.state, { type: 'came' });
    if (draft.state.text) continue;
    replies.delete(id);
    page.onCame?.(id);
    draft.onSaved?.();
  }
}

/** The page shows these topics to this reader now. */
export function settleReplies(threads, me, onCame) {
  page = { threads, me, onCame };
  settle();
}

/**
 * True when no answer can go out for a draft any more. The page must know that: without a list, and
 * for a form without a topic, the request counts as open. A new revision keeps its request open.
 */
function requestClosed(id, draft, { threads, trashedThreads, view, listLoaded }) {
  const row = threads.find(thread => thread.id === draft.threadId || thread.artifact_id === id);
  const threadId = draft.threadId ?? row?.id;
  if (!listLoaded || threadId == null || (view.tag === 'Artifact' && view.id === id)) return false;
  if (topicGone(threadId, { threads, trashedThreads, listLoaded })) return true;
  // A report can take the place of the form in the list. The delivery still names the form.
  const isSent = delivery => delivery?.artifact_id === id && ['sent', 'delivered', 'picked_up'].includes(delivery.stage);
  if (row.artifact_id && row.artifact_id !== id) return row.artifact_kind === 'form' || (isSent(row.delivery) && !draft.editing);
  if (row.record?.approval?.pending) return false;
  // A person can change an answer that they sent, until another answer comes in.
  if (isSent(row.delivery) && (row.artifact?.editing || row.artifact_server_rev === draft.version)) return false;
  return isSent(row.delivery) || row.record?.state?.phase === 'settled';
}

function topicGone(id, { threads, trashedThreads, listLoaded }) {
  return listLoaded && (trashedThreads.some(thread => thread.id === id) || !threads.some(thread => thread.id === id));
}

/** The forms that keep their text through `saveDraft` or `bindReply`. `hasDrafts` decides for that text. */
const STORED_EDITORS = '.postbox-form, .forum-composer, .agent-forum-composer';
export const isStoredEditor = area => area.closest(STORED_EDITORS) != null;

/**
 * True when the page keeps text that the reader did not send. `workspace` has the lists and the view
 * of the page: with it, a draft counts only while its request or its topic can still take the text.
 */
export function hasDrafts(workspace = null) {
  if (held != null) return true;
  if (!workspace) return drafts.size > 0 || replies.size > 0;
  return [...drafts].some(([id, draft]) => !requestClosed(id, draft, workspace)) ||
    [...replies].some(([id, reply]) => reply.state.tag === 'Sending' || !topicGone(id, workspace));
}

/**
 * Each key saves the draft at once, so no text can be lost: with the saved signature this only copies the values.
 * `boxOpen` says that the form shows its own box for feedback, also when the reader emptied it.
 */
export function saveDraft(form, values, feedback = '', boxOpen = false) {
  if (!form.id) return;
  drafts.set(form.id, { threadId: form.thread_id ?? null, editing: form.editing === true, fields: signatureOf(form.fields), revision: revisionOf(form), version: form.server_rev, values: { ...values }, feedback, boxOpen });
}

export function draftFor(form) {
  const saved = drafts.get(form.id);
  if (!saved) return { changed: false, values: {} };
  const changed = saved.revision !== revisionOf(form) || saved.version !== form.server_rev;
  const { feedback, boxOpen } = saved;
  if (!changed) return { changed, values: { ...saved.values }, feedback, boxOpen };
  const signature = signatureOf(form.fields);
  const retained = form.fields.filter(field =>
    kindOf(field) !== 'confirm' && Object.hasOwn(saved.values, field.id) &&
    saved.fields.get(field.id) === signature.get(field.id));
  return { changed, values: Object.fromEntries(retained.map(field => [field.id, saved.values[field.id]])), feedback, boxOpen };
}

// An override is a separate action. Repeating Submit or typing in the form cannot authorize one.
const submitTransitions = Object.freeze({
  editing: { complete: 'sending', incomplete: 'review' },
  review: { cancel: 'editing', input: 'editing', complete: 'sending', override: 'sending' },
  sending: { finish: 'editing' },
});

export function transitionSubmission(mode, event) {
  const transitions = submitTransitions[mode];
  return Object.hasOwn(transitions, event) ? transitions[event] : mode;
}

/** Both texts, the older one first. The same words count one time. */
const joined = (older, newer) => (older.trim() === newer.trim() ? [newer] : [older, newer]).filter(text => text.trim()).join('\n\n');
/** The words that are on their way leave the box when an older text comes back to it. They still can fail. */
const unsentText = state => (state.sentApart ? joined(state.text, state.tried.text) : state.text);
const withoutEnd = (text, end) => (text.endsWith(end) ? text.slice(0, -end.length) : text);
/** A box that the reader emptied is done with its reply: the same words later are a new one. */
const editing = (text, tried) => ({ tag: 'Editing', text, ...(tried && text.trim() && { tried }) });

// Only a pending send needs a reference to the latest mounted editor. A new
// edit survives the send even if the user types the same words a second time.
export function transitionReply(state, event) {
  const sending = state.tag === 'Sending';
  const again = state.tried !== undefined && state.tried.text === state.text.trim();
  switch (event.type) {
    case 'mount':
      return sending ? { ...state, editor: event.editor } : state;
    case 'input':
      return sending ? { ...state, text: event.value, edited: true } : editing(event.value, state.tried);
    case 'held': // The text of the page before. The reader wrote here before the page knew who it is, so both texts stay.
      if (state.text.trim() === event.text.trim()) return sending ? state : editing(state.text, state.tried ?? event.tried);
      if (!sending) return editing(joined(event.text, state.text), state.tried);
      return { ...state, text: state.edited ? joined(event.text, state.text) : event.text, edited: true, sentApart: state.sentApart || !state.edited };
    case 'submit':
      if (sending || !state.text.trim()) return state;
      return { tag: 'Sending', text: state.text, edited: false, editor: event.editor, tried: again ? state.tried : event.tried, again };
    case 'saved':
    case 'failed':
      if (!sending) return state;
      if (event.type === 'saved') return { tag: 'Editing', text: state.edited ? state.text : '' };
      // A second try can get a refusal while the hub has the text of the first one.
      return { ...editing(unsentText(state), (state.again || noAnswer(event.error)) && state.tried), error: event.error };
    case 'came':
      if (sending) return state;
      // An older text can stand before the words that came.
      return { tag: 'Editing', text: again ? '' : withoutEnd(state.text, '\n\n' + state.tried.text) };
    default:
      return state;
  }
}

export function bindReply(form, input, button, { threadId, send, onError, onSaved, onRestoreError }) {
  const session = replies;
  const draft = session.get(threadId) ?? { state: { tag: 'Editing', text: input.value ?? '' } };
  const sync = event => {
    if (session !== replies) return;
    const state = draft.state = transitionReply(draft.state, event);
    if (input.value !== state.text) input.value = state.text;
    button.disabled = state.tag === 'Sending' || !state.text.trim();
    if (!threadId) return;
    if (state.text.trim() || state.tag === 'Sending') session.set(threadId, draft);
    else { session.delete(threadId); delete draft.recipient; }
  };
  const editor = { sync, onError, onSaved };
  const submit = async event => {
    event.preventDefault();
    if (session !== replies || draft.state.tag !== 'Editing' || !input.value?.trim()) return;
    if (input.value !== draft.state.text) sync({ type: 'input', value: input.value });
    sync({ type: 'submit', editor, tried: firstTry(threadId, draft.state.text) });
    try {
      await send(draft.state.text.trim());
    } catch (error) {
      if (session !== replies) return;
      const current = draft.state.editor;
      const failure = error ?? new Error('Could not send the reply.');
      current.sync({ type: 'failed', error:failure });
      settle(); // The topic can show the reply before its request fails.
      if (draft.state.error) current.onError(failure);
      return;
    }
    if (session !== replies) return;
    const current = draft.state.editor;
    current.sync({ type: 'saved' });
    current.onSaved?.();
  };
  input.addEventListener('input', () => sync({ type: 'input', value: input.value }));
  input.addEventListener('keydown', event => {
    if (!(event.metaKey || event.ctrlKey) || event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    if (!event.repeat) void submit(event);
  });
  form.addEventListener('submit', submit);
  Object.assign(draft, { sync, onSaved });
  sync({ type: 'mount', editor });
  if (draft.state.error) onRestoreError?.(draft.state.error);
}

export function canReplyToThread(thread) {
  if (!thread || thread.trashed_at != null) return false;
  if (thread.artifact_kind !== 'form' && thread.artifact?.kind !== 'form') return true;
  if (thread.record?.approval?.pending || thread.artifact?.editing || thread.artifact?.conflict) return false;
  const stage = deliveryFor(thread)?.stage;
  if (stage === 'waiting_human') return false;
  return !!thread.artifact?.submittedAt || ['sent', 'delivered', 'picked_up'].includes(stage);
}

export function missingAnswers(fields, answers) {
  return fields.filter(field => {
    if (!field.required) return false;
    const value = Object.hasOwn(answers,field.id) ? answers[field.id] : null;
    if (kindOf(field) === 'confirm') return typeof value !== 'boolean';
    if (kindOf(field) === 'multi') return !Array.isArray(value) || !value.length;
    return value == null || !String(value).trim();
  });
}

export function answerRows(fields, answers) {
  const rows = [];
  for (const field of fields) {
    if (!Object.hasOwn(answers, field.id)) continue;
    const raw = answers[field.id];
    if (raw == null || raw === '' || (Array.isArray(raw) && !raw.length)) continue;
    const values = Array.isArray(raw) ? raw.map(String) : [String(raw)];
    if (kindOf(field) === 'confirm' && typeof raw === 'boolean') {
      values[0] = raw ? (field.statement || 'Confirm approval') : 'Decline';
    }
    rows.push({ label: field.label || field.id, values });
  }
  return rows;
}

// Summary reads can finish between the artifact and answer requests. Only the
// advertised revision can populate the cache, even if the ID stayed the same.
export function supersededLoad(before, after) {
  return before.artifact_id !== after.artifact_id || before.artifact_rev !== after.artifact_rev ||
    before.artifact_server_rev !== after.artifact_server_rev;
}

export function deliveryFor(thread) {
  const delivery = thread?.delivery;
  if (delivery?.artifact_id && thread.artifact_id && delivery.artifact_id !== thread.artifact_id) return null;
  return delivery ?? null;
}

// Delivery confirms receipt, never execution. Work status comes from the thread.
export function workStatus(thread) {
  const state = thread.record?.state;
  if (state?.phase === 'settled') return 'Thread closed';
  if (state?.phase === 'working') return (thread.owner_handle || state.owner || 'Agent') + ' is working';
  if (state?.phase === 'waiting_agent' && state.target?.agent) return 'Assigned to ' + state.target.agent;
  if (state?.phase === 'snoozed') return 'Snoozed';
  return '';
}
