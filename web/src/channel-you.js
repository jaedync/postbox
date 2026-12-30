// For you: each question for the reader as a whole card, answered here. Then the replies to the reader, and the
// reminders. When no question waits, the painting of the day has the place.
import { loadStoredToken } from './api.js';
import { askKey } from './ask-state.js';
import { periodOf, seedOf } from './calm-pick.js';
import { createCalmController } from './calm.js';
import { ATTENTION, asksInForm, asksMe, authorOf, channelOf, isAgent, postTime, replyCount, takesPart, wordsOf } from './channel-model.js';
import { button, fileCard, moreButton, nameOf, postSig, replyBar, textBody, timeNode, wakeText, wholeForm, face } from './channel-parts.js';
import { hashOf } from './channel-route.js';
import { levelOf, section, threadRow } from './channel-views.js';
import { el } from './viewers.js';

/** Each row loads its thread, so a long list starts with the newest ones. */
const MAX_NEWS = 30;
/** With this many cards left the painting loads, so it is there when the last card goes. */
const LOAD_AT = 2;

/** The newest question first. `ctx.ui.askedAt` has the time of each one, and news in its thread does not move its card. */
export function asksOf(ctx) {
  const at = (thread) => ctx.ui.askedAt.get(thread.id)?.at ?? thread.created_at;
  return ctx.threads.filter((thread) => asksMe(thread)).sort((a, b) => at(b) - at(a));
}

function askCard(ctx, thread) {
  const { value: messages } = ctx.store.messages(thread);
  const file = thread.artifact_kind === 'form' ? ctx.store.file(thread).value : null;
  const isForm = asksInForm(thread, file);
  const artifact = isForm ? file : null;
  const texts = isForm ? [] : wordsOf(messages ?? [], thread.question);
  const [words] = texts;
  const author = words ? { handle: words.author_handle, via: words.via } : authorOf(thread, isForm ? null : messages);
  const node = el('article', 'ask');
  node.dataset.thread = thread.id;
  const title = artifact?.title ?? thread.title;
  node.setAttribute('aria-label', title);
  const name = channelOf(thread, ctx.data.directory);
  const place = el('a', 'post-place', '#' + name);
  place.href = hashOf({ place: { tag: 'Channel', name }, pane: { tag: 'Thread', id: thread.id, tab: 'replies' } });
  const main = el('div', 'post-main', el('header', 'ask-head', face(author, 24), el('span', 'post-name', nameOf(ctx, author)), place, timeNode(words?.created_at ?? thread.created_at, 'post-time', postTime(words?.created_at ?? thread.created_at, ctx.now())), moreButton(ctx, thread)),
    el('h2', 'ask-title', title));
  if (isForm) {
    const card = el('section', 'form-card');
    if (artifact) {
      card.dataset.form = JSON.stringify([artifact.id, ctx.store.file(thread).sig, Boolean(artifact.editing), artifact.conflict ?? null]);
      card.append(wholeForm(ctx, thread, artifact, { whole: true }));
    } else card.classList.add('is-loading');
    main.append(card);
  } else {
    if (words) main.append(...texts.flatMap((message) => textBody(ctx, message.id, message.body)));
    else if (!messages) main.append(el('div', 'post-body is-loading'));
    if (thread.artifact_id && thread.artifact_kind !== 'form') main.append(fileCard(ctx, thread));
    const box = el('section', 'form-card is-box');
    box.dataset.form = askKey(thread); // The next question of this thread has another box.
    ctx.answerBox(box, thread);
    main.append(box);
  }
  const bar = replyBar(ctx, thread, messages, false);
  const newest = messages?.findLast(({ kind }) => kind !== 'progress');
  if (bar && (isForm || (newest && !texts.includes(newest)))) main.append(bar);
  node.append(main);
  return node;
}

/** Replies in a thread of the reader, and posts that name the reader. News of a channel shows in the list of channels. */
function newsOf(ctx) {
  return ctx.threads.filter((thread) => {
    if (asksMe(thread) || !thread.unread_for_human) return false;
    const level = levelOf(ctx, thread);
    return level === ATTENTION.needs || (level === ATTENTION.news && replyCount(thread) > 0 && takesPart(thread));
  }).sort((a, b) => b.updated_at - a.updated_at);
}

export function youRows(ctx, painting) {
  const waits = asksOf(ctx);
  const news = newsOf(ctx);
  const later = ctx.threads.filter((thread) => thread.record?.state?.phase === 'snoozed').sort((a, b) => a.record.state.wake_at - b.record.state.wake_at);
  const rows = waits.map((thread) => ({ key: thread.id, sig: postSig(ctx, thread, 'ask'), build: () => askCard(ctx, thread) }));
  painting.sync(waits.length, waits.length <= LOAD_AT);
  if (!waits.length) rows.push({ key: '~painting', sig: '', build: () => painting.node });
  if (news.length) rows.push(section('news', 'Replies'));
  const all = ctx.ui.expanded.has('you-news');
  rows.push(...(all ? news : news.slice(0, MAX_NEWS)).map((thread) => ({ key: thread.id, sig: postSig(ctx, thread, 'row'), build: () => threadRow(ctx, thread) })));
  if (!all && news.length > MAX_NEWS) rows.push({ key: '~news', sig: String(news.length), build: () => { const text = `Show older replies (${news.length - MAX_NEWS})`; return button('fold', text, () => { ctx.ui.expanded.add('you-news'); ctx.redraw(); }, text); } });
  if (later.length) rows.push(section('later', 'Reminders'));
  rows.push(...later.map((thread) => ({ key: thread.id, sig: postSig(ctx, thread, 'later'), build: () => threadRow(ctx, thread, { note: wakeText(thread.record.state.wake_at, ctx.now()) }) })));
  return rows;
}

const TAGS = Object.freeze({ CALM_LOADING: 'Loading', CALM_READY: 'Ready', CALM_FALLBACK: 'Fallback', CALM_HIDE: 'Hidden' });
const HIDDEN = Object.freeze({ tag: 'Hidden', painting: null });

/** The painting of the day, the same one on each device. It opens again when the last card goes. */
export function createPainting(api) {
  const node = el('div', 'calm-mount');
  let art = HIDDEN;
  let shown = false;
  let slot = null;
  const dark = () => document.documentElement.style.colorScheme === 'dark';
  const calm = createCalmController({
    dispatch: ({ type, painting = null }) => { art = { tag: TAGS[type], painting }; paint(); },
    isDark: dark, getToken: loadStoredToken, withSession: api.withSession, label: 'Nothing waits for you', quiet: 'Nothing waits for you.',
  });
  function paint() {
    calm.renderInto(node, shown ? art : HIDDEN);
  }
  return {
    node,
    get state() { return art.tag; },
    sync(waits, wanted) {
      const now = new Date();
      const next = seedOf(now) + periodOf(now);
      if (slot !== null && next !== slot) calm.sync(false, art.tag); // Another time of the day has another painting.
      slot = next;
      calm.sync(wanted, art.tag);
      shown = waits === 0;
      paint();
    },
  };
}

/** What the page says after an answer. The reader can open the answer again from there. */
export function sentText(thread) {
  return isAgent(thread.artifact_author) ? 'Sent to ' + thread.artifact_author.handle : 'Sent';
}
