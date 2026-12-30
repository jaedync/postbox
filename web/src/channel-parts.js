// The parts of a conversation: a post with its file or form, a reply, a line of agent talk, and the live line.

import { QUICK_REACTIONS, stripMarkdownPreview } from './agents-view.js';
import { createAvatarNode } from './avatars.js';
import {
  ago, asksInForm, asksMe, authorOf, channelOf, clockTime, dayLabel, isAgent, mentionsIn, formAnswerOf, openingOf, parseProgress, postTime, receiptOf, receiptOfPost, replyCount, repliesOf, splitPost, talkSummary,
} from './channel-model.js';
import { answerRows, draftFor, dropDrafts } from './decisions.js';
import { openMenu } from './overlay.js';
import { renderFormArtifact, renderMarkdownFragment } from './renderers.js';
import { ICONS, el, icon } from './viewers.js';

const LONG_CHARS = 420;
const LONG_LINES = 7;
// A form of this size fits a phone screen, so the reader answers it in the conversation. A long background is
// folded in the form itself.
const INLINE_FIELDS = 2;
const INLINE_OPTIONS = 8;

export const ART = Object.freeze({
  reply: ['M4 4.5h12v8.5H9.5L6 16v-3H4z'],
  smile: ['M10 3.2a6.8 6.8 0 1 0 0 13.6 6.8 6.8 0 0 0 0-13.6', 'M7.6 8.3h.01', 'M12.4 8.3h.01', 'M7.2 11.8c1.5 1.9 4.1 1.9 5.6 0'],
  more: ['M4.6 9.4a.6.6 0 1 0 0 1.2.6.6 0 0 0 0-1.2', 'M10 9.4a.6.6 0 1 0 0 1.2.6.6 0 0 0 0-1.2', 'M15.4 9.4a.6.6 0 1 0 0 1.2.6.6 0 0 0 0-1.2'],
  check: ['M4.5 10.5 8.2 14 15.5 6.5'],
  clock: ['M10 3.2a6.8 6.8 0 1 0 0 13.6 6.8 6.8 0 0 0 0-13.6', 'M10 6.4V10l2.6 1.6'],
  link: ['M8.4 11.6a3 3 0 0 0 4.3 0l2.6-2.6a3 3 0 0 0-4.3-4.3l-1 1', 'M11.6 8.4a3 3 0 0 0-4.3 0L4.7 11A3 3 0 0 0 9 15.3l1-1'],
  hash: ['M8.2 3.5 6.6 16.5', 'M13.4 3.5l-1.6 13', 'M4 7.7h12.6', 'M3.4 12.3H16'],
  back: ['M12.5 4.5 7 10l5.5 5.5'],
  close: ['M5 5l10 10', 'M15 5 5 15'],
  people: ['M7.5 9.6a2.6 2.6 0 1 0 0-5.2 2.6 2.6 0 0 0 0 5.2', 'M2.8 15.8c.4-2.6 2.3-4 4.7-4s4.3 1.4 4.7 4', 'M12.6 4.8a2.4 2.4 0 0 1 0 4.4', 'M14.2 12.2c1.7.5 2.8 1.7 3.1 3.6'],
  files: ICONS.markdown, folder: ICONS.folder,
  form: ['M4 3.5h12v13H4z', 'M6.8 7.5l1 1 1.7-2', 'M11.4 7.6h2', 'M6.8 12.4l1 1 1.7-2', 'M11.4 12.5h2'],
  bell: ['M5.2 13.5V9a4.8 4.8 0 0 1 9.6 0v4.5l1.2 1.4H4z', 'M8.4 17h3.2'],
  search: ['M9 3.8a5.2 5.2 0 1 0 0 10.4A5.2 5.2 0 0 0 9 3.8', 'M12.8 12.8 16.4 16.4'],
  send: ['M10 16V4.6', 'M5.2 9.2 10 4.4l4.8 4.8'],
  up: ['M5 12l5-5 5 5'], down: ['M5 8l5 5 5-5'], full: ['M12 3.5h4.5V8', 'M16.2 3.8 11.5 8.5', 'M8 16.5H3.5V12', 'M3.8 16.2l4.7-4.7'],
  plus: ICONS.plus, pulse: ['M2.8 10.5h3.4l2-5 3.4 9.4 2-4.4h3.6'],
});

const KINDS = Object.freeze({
  markdown: ['Document', ICONS.markdown], html: ['Page', ICONS.page], files: ['Files', ICONS.folder], form: ['Questions', ART.form],
  diff: ['Changes', ICONS.text], gallery: ['Pictures', ICONS.image], dashboard: ['Dashboard', ICONS.table], card: ['Card', ICONS.markdown], motion: ['Motion', ICONS.video],
});
const VIEWS = Object.freeze({
  page: ['Page', ICONS.page], image: ['Picture', ICONS.image], video: ['Video', ICONS.video], audio: ['Audio', ICONS.audio], model: ['3D model', ICONS.model],
  pdf: ['PDF', ICONS.pdf], table: ['Table', ICONS.table], text: ['Text', ICONS.text], markdown: ['Document', ICONS.markdown], folder: ['Folder', ICONS.folder],
});

export function kindOf(thread) {
  const viewer = thread.artifact_view?.viewer;
  const [label, art] = VIEWS[viewer] ?? KINDS[thread.artifact_kind] ?? ['File', ICONS.download];
  return { label, art };
}

export function button(cls, label, run, ...children) {
  const node = el('button', cls, ...(children.length ? children : [label]));
  node.type = 'button';
  if (children.length) node.setAttribute('aria-label', label);
  node.addEventListener('click', (event) => run(event, node));
  return node;
}

export function iconButton(label, art, run, cls = '') {
  const node = button(('btn btn-quiet icon-btn ' + cls).trim(), label, run, icon(...art));
  node.title = label;
  return node;
}

export const nameOf = (ctx, person) => (person.via === 'human' && person.handle === ctx.viewer?.handle ? 'You' : person.handle);

export function face(person, size = 36) {
  return createAvatarNode(person.handle, person.via, size);
}

/**
 * A post draws again when a reply or a step of the work comes. The form in it stays in the page while the form itself is
 * the same, so the reader keeps the focus, the caret and the keyboard.
 */
function keepForm(old, fresh) {
  const kept = old.querySelector(':scope > .post-main > .form-card[data-form]');
  const next = fresh.querySelector(':scope > .post-main > .form-card[data-form]');
  if (!kept || kept.dataset.form !== next?.dataset.form) return false;
  const swap = (from, to, stays, goes) => {
    for (const node of [...from.childNodes]) if (node !== stays) node.remove();
    let before = true;
    for (const node of [...to.childNodes]) {
      if (node === goes) before = false;
      else if (before) stays.before(node);
      else from.append(node);
    }
  };
  swap(kept.parentElement, next.parentElement, kept, next);
  swap(old, fresh, kept.parentElement, fresh.querySelector(':scope > .post-main'));
  old.className = fresh.className;
  return true;
}

/**
 * Children keep their node while their signature stays the same. A node that moves loses the focus, so the others
 * move around the node that has it.
 */
const signatures = new WeakMap();
export function reconcile(host, rows, build) {
  const have = new Map([...host.children].map((node) => [node.dataset.key, node]));
  const wanted = new Set(rows.map((row) => row.key));
  for (const [key, node] of have) if (!wanted.has(key)) node.remove();
  let at = host.firstElementChild;
  for (const row of rows) {
    const old = have.get(row.key);
    have.delete(row.key);
    let node = old;
    if (!old || signatures.get(old) !== row.sig) {
      node = build(row);
      node.dataset.key = row.key;
      signatures.set(node, row.sig);
      if (old && keepForm(old, node)) {
        signatures.set(old, row.sig);
        node = old;
      } else if (old) {
        if (at === old) at = node;
        old.replaceWith(node);
      }
    }
    if (node !== at && node.parentNode === host && node.contains(document.activeElement)) {
      while (at !== node) { const next = at.nextElementSibling; at.remove(); at = next; }
    }
    if (node === at) at = at.nextElementSibling;
    else host.insertBefore(node, at);
  }
}

export function timeNode(at, cls = 'post-time', text = clockTime(at)) {
  const node = el('time', cls, text);
  node.dateTime = new Date(at * 1000).toISOString();
  node.title = new Date(at * 1000).toLocaleString();
  return node;
}

/** Marks each known name in a text. Only the text nodes change, so no markup can come in. */
function markNames(ctx, root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) if (walker.currentNode.data.includes('@') && !walker.currentNode.parentElement?.closest('code, pre, a')) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const names = mentionsIn(node.data).filter((name) => ctx.agentsByName.has(name) || name === ctx.viewer?.handle?.toLowerCase());
    if (!names.length) continue;
    const pattern = new RegExp('(@(?:' + names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + '))(?![\\w-])', 'gi');
    const parts = node.data.split(pattern).filter(Boolean).map((part) => {
      const name = part.startsWith('@') ? part.slice(1).toLowerCase() : null;
      if (!names.includes(name)) return part;
      return el('span', name === ctx.viewer?.handle?.toLowerCase() ? 'mention is-you' : 'mention', part);
    });
    node.replaceWith(...parts);
  }
}

export function textBody(ctx, key, body, { full = false } = {}) {
  const node = el('div', 'post-body', renderMarkdownFragment(body));
  markNames(ctx, node);
  const long = !full && (body.length > LONG_CHARS || body.split('\n').length > LONG_LINES);
  if (!long) return [node];
  const open = ctx.ui.expanded.has(key);
  node.classList.toggle('is-cut', !open);
  const more = button('post-more', open ? 'Show less' : 'Show more', () => {
    if (open) ctx.ui.expanded.delete(key); else ctx.ui.expanded.add(key);
    ctx.redraw();
  });
  return [node, more];
}

function pills(ctx, thread, message) {
  if (!message?.reactions?.length) return null;
  return el('div', 'pills', ...message.reactions.map((reaction) => {
    const pill = button('pill' + (reaction.reacted_by_me ? ' is-mine' : ''), `${reaction.emoji} ${reaction.count}`, () => ctx.act.react(thread, message, reaction.emoji),
      el('span', 'pill-emoji', reaction.emoji), el('span', null, String(reaction.count)));
    pill.setAttribute('aria-pressed', String(reaction.reacted_by_me === true));
    pill.title = (reaction.handles ?? []).join(', ');
    return pill;
  }));
}

function reactionRow(ctx, thread, message) {
  const row = el('div', 'menu-reactions');
  for (const { emoji, label } of QUICK_REACTIONS) {
    const choice = button('menu-item reaction-choice', 'React with ' + label, () => { ctx.closeMenu(); ctx.act.react(thread, message, emoji); }, emoji);
    row.append(choice);
  }
  return row;
}

function openPostMenu(ctx, anchor, thread, message, { reply }) {
  const at = ctx.now();
  const evening = new Date(at * 1000);
  evening.setHours(19, 0, 0, 0);
  const morning = new Date(at * 1000);
  morning.setDate(morning.getDate() + 1);
  morning.setHours(8, 0, 0, 0);
  const remind = [['In 1 hour', at + 3600], ...(evening.getTime() / 1000 > at + 3600 ? [['This evening', evening.getTime() / 1000]] : []), ['Tomorrow morning', morning.getTime() / 1000]];
  const phase = thread.record?.state?.phase;
  openMenu(anchor, [
    message ? reactionRow(ctx, thread, message) : [],
    [...(reply ? [{ label: 'Reply', icon: icon(...ART.reply), run: () => ctx.openThread(thread, 'replies') }] : []),
      { label: 'Copy link', icon: icon(...ART.link), run: () => ctx.act.copyLink(thread) }],
    reply ? remind.map(([label, wake]) => ({ label: 'Remind me ' + label.toLowerCase(), note: clockTime(wake), icon: icon(...ART.clock), run: () => ctx.act.snooze(thread, wake) })) : [],
    reply ? [...(phase === 'settled' ? [] : [{ label: 'Mark as done', icon: icon(...ART.check), run: () => ctx.act.settle(thread) }]),
      { label: 'Move to a channel', icon: icon(...ART.hash), keepFocus: true, run: () => ctx.act.move(thread, anchor) }] : [],
  ], { label: 'Post actions' });
}

export const moreButton = (ctx, thread, message = null, { reply = true } = {}) => iconButton('More', ART.more, (_, node) => openPostMenu(ctx, node, thread, message, { reply }), 'post-tool');

function tools(ctx, thread, message, { reply }) {
  const more = moreButton(ctx, thread, message, { reply });
  const react = message ? iconButton('React', ART.smile, (_, node) => openMenu(node, [reactionRow(ctx, thread, message)], { label: 'React' }), 'post-tool is-hover') : null;
  const answer = reply ? iconButton('Reply', ART.reply, () => ctx.openThread(thread, 'replies'), 'post-tool is-hover') : null;
  return el('div', 'post-tools', react, answer, more);
}

// ---------------------------------------------------------------- files

function posterOf(thread, artifact) {
  const src = thread.artifact_view?.poster_url;
  if (src) return src;
  const item = thread.artifact_kind === 'gallery' && artifact?.items?.find((entry) => entry.src || entry.url || entry.image_url);
  return item ? item.src || item.url || item.image_url : null;
}

function excerptOf(artifact) {
  if (artifact?.kind !== 'markdown') return '';
  const text = String(artifact.markdown ?? '').replace(/^\s*#\s+.*\n+/, '').replace(/^\s*\|.*$/gm, ''); // A table says nothing in one line.
  return stripMarkdownPreview(text).replace(/[|*_-]{3,}/g, ' ').slice(0, 220);
}

function readingTime(artifact) {
  if (artifact?.kind !== 'markdown') return null;
  const words = String(artifact.markdown ?? '').split(/\s+/).length;
  return words > 300 ? Math.round(words / 220) + ' min' : null;
}

export function fileCard(ctx, thread) {
  const { value: artifact } = ctx.store.file(thread);
  const { label, art } = kindOf(thread);
  const poster = posterOf(thread, artifact);
  const facts = [label, readingTime(artifact), thread.artifact_view?.file_count > 1 ? thread.artifact_view.file_count + ' files' : null,
    thread.artifact_rev > 1 ? 'version ' + thread.artifact_rev : null].filter(Boolean).join(' · ');
  const excerpt = excerptOf(artifact);
  const text = el('span', 'file-text', el('span', 'file-title', artifact?.title ?? thread.title), el('span', 'file-facts', facts), excerpt ? el('span', 'file-excerpt', excerpt) : null);
  const open = button('doc-card' + (poster ? ' has-poster' : ''), `Open ${thread.title}`, () => ctx.openThread(thread, 'file'), poster ? null : el('span', 'file-tile', icon(...art)), text);
  if (poster) {
    const image = el('img', 'file-poster');
    image.src = poster;
    image.alt = '';
    image.loading = 'lazy';
    image.addEventListener('error', () => { image.remove(); open.classList.remove('has-poster'); open.prepend(el('span', 'file-tile', icon(...art))); }, { once: true });
    open.prepend(image);
  }
  return open;
}

// ---------------------------------------------------------------- forms

function fitsInline(artifact) {
  const options = artifact.fields.reduce((sum, field) => sum + (field.options?.length ?? 2), 0);
  const media = (artifact.media?.length ?? 0) + artifact.fields.reduce((sum, field) => sum + (field.media?.length ?? 0), 0);
  return artifact.fields.length <= INLINE_FIELDS && options <= INLINE_OPTIONS && !media;
}

/** A long background shows its first lines, and the reader opens the rest in its place. */
function cutBrief(root) {
  const brief = root.querySelector('.form-brief');
  if (!brief || (brief.textContent.length <= LONG_CHARS && brief.children.length < LONG_LINES)) return;
  brief.classList.add('is-cut');
  brief.after(button('post-more', 'Show more', (_, node) => { node.textContent = brief.classList.toggle('is-cut') ? 'Show more' : 'Show less'; }));
}

/** The form itself, the same one as in Mail. Its answer goes out as the person who is signed in. */
export function wholeForm(ctx, thread, artifact, { whole = false } = {}) {
  const put = (next) => ctx.store.putFile(next);
  const root = renderFormArtifact(artifact, {
    openBackground: whole,
    delivery: thread.delivery ?? null,
    requester: isAgent(thread.artifact_author) ? thread.artifact_author.handle : null,
    onEdit: () => put({ ...artifact, editing: true }),
    onCancel: () => { dropDrafts(artifact.id); put({ ...artifact, editing: false }); },
    onReload: () => ctx.store.reloadFile(artifact.id),
    onSubmit: (payload) => ctx.act.answer(thread, artifact, payload),
  });
  if (whole) cutBrief(root);
  const note = root.querySelector('.form-feedback textarea');
  if (note) { Object.assign(note, { placeholder: 'Add a note', rows: 1 }); note.setAttribute('aria-label', 'Add a note'); }
  return root;
}

/** What became of the answer: the agent took it, or it did not yet. A thread that is done needs no receipt. */
function answerReceipt(ctx, thread, artifact) {
  const delivery = thread.delivery;
  if (!delivery?.stage || thread.record?.state?.phase === 'settled') return null;
  const handle = delivery.picked_up_by_handle || delivery.delivered_to_handle || delivery.handle || (isAgent(thread.artifact_author) ? thread.artifact_author.handle : 'the agent');
  return receiptOf({ stage: delivery.stage, handle, at: artifact.submittedAt, now: ctx.now() });
}

function receiptNode(receipt) {
  return el('p', 'post-receipt' + (receipt.tag === 'Late' ? ' is-late' : ''), receipt.tag === 'Has' ? icon(...ART.check) : null, receipt.text);
}

/** An answered form is one quiet line: what the reader said. The file pane has the questions. */
function answerLine(ctx, thread, artifact) {
  const said = answerRows(artifact.fields, artifact.answers).map((row) => row.values.join(', ').replace(/\s*\(recommended[^)]*\)\s*/i, ' ').trim());
  const words = [...said, artifact.feedback ? 'with a note' : null].filter(Boolean).join(' · ');
  const head = artifact.unanswered?.length ? 'You answered in part: ' : 'You answered: ';
  const line = button('answer-line', head + words, () => ctx.openThread(thread, 'file'), icon(...ART.check), el('span', 'answer-words', el('span', 'answer-head', head), words));
  const receipt = answerReceipt(ctx, thread, artifact);
  return receipt ? el('div', 'answer', line, receiptNode(receipt)) : line;
}

export function formCard(ctx, thread, { inPane = false } = {}) {
  const { value: artifact } = ctx.store.file(thread);
  if (!artifact) return el('div', 'form-card is-loading');
  // A form that nobody answered stays open, also when its thread does not wait for the reader.
  const waits = asksInForm(thread, artifact) || artifact.editing || (!artifact.submittedAt && thread.record?.state?.phase !== 'settled');
  if (!waits && artifact.submittedAt) return answerLine(ctx, thread, artifact);
  if (!waits) return button('doc-card', `Open ${thread.title}`, () => ctx.openThread(thread, 'file'), el('span', 'file-tile', icon(...ART.form)), el('span', 'file-text', el('span', 'file-title', thread.title), el('span', 'file-facts', 'Questions · closed')));
  const card = el('section', 'form-card');
  card.setAttribute('aria-label', thread.title);
  if (inPane || !fitsInline(artifact)) {
    const started = Object.keys(draftFor(artifact).values).length > 0;
    const count = artifact.fields.length;
    const lead = stripMarkdownPreview(artifact.description ?? '').slice(0, 600) || artifact.fields.slice(0, 2).map((field) => field.label).join(' · ');
    card.classList.add('is-short');
    card.append(el('p', 'form-lead', lead), el('div', 'form-foot', el('span', 'file-facts', count === 1 ? '1 question' : count + ' questions'),
      button('btn btn-primary', started ? 'Continue' : 'Answer', () => ctx.openThread(thread, 'file'))));
    return card;
  }
  const { sig } = ctx.store.file(thread);
  card.dataset.form = JSON.stringify([artifact.id, sig, Boolean(artifact.editing), artifact.conflict ?? null, thread.delivery?.before ?? thread.delivery?.stage ?? null]);
  card.append(wholeForm(ctx, thread, artifact));
  return card;
}

// ---------------------------------------------------------------- live work

export function stepsBar(steps) {
  const bar = el('span', 'steps');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', String(steps.total));
  bar.setAttribute('aria-valuenow', String(steps.done));
  const fill = el('span', 'steps-fill');
  fill.style.width = Math.round((steps.done / steps.total) * 100) + '%';
  bar.append(fill);
  return bar;
}

export const stepsText = (steps) => (steps.total === 100 ? steps.done + '%' : `${steps.done} of ${steps.total}`);

/** Who works on a thread now. It comes from the lease, or from the newest progress message. */
export function liveOf(ctx, thread, messages) {
  const phase = thread.record?.state;
  const progress = messages?.findLast((message, at) => message.kind === 'progress' && !messages.slice(at + 1).some((next) => next.author_handle === message.author_handle && next.kind !== 'progress'));
  const handle = phase?.phase === 'working' ? thread.owner_handle ?? null : progress?.author_handle ?? null;
  if (!handle || phase?.phase === 'settled') return null;
  const agent = ctx.agentsByName.get(handle.toLowerCase());
  const mine = progress?.author_handle === handle ? progress : null;
  const measure = mine ? parseProgress(mine.body) : null;
  const signAt = Math.max(mine?.created_at ?? 0, agent?.signAt ?? 0, phase?.phase === 'working' && !mine ? thread.updated_at : 0);
  const steps = measure?.total ? { done: measure.done, total: measure.total } : null;
  return { handle, said: Boolean(mine), note: measure?.note || null, steps, signAt, silent: !agent || agent.state !== 'Working' };
}

export function liveLine(ctx, live) {
  const line = el('div', 'live' + (live.silent ? ' is-silent' : ''));
  const quiet = ctx.now() - live.signAt;
  line.append(face({ handle: live.handle, via: 'agent' }, 20), el('span', 'live-text', el('strong', null, live.handle), ' ', live.note ?? 'works on it'));
  if (live.steps) line.append(stepsBar(live.steps), el('span', 'live-steps', stepsText(live.steps)));
  if (live.silent && quiet > 60) line.append(el('span', 'live-steps', 'last sign ' + ago(quiet) + ' ago'));
  return line;
}

// ---------------------------------------------------------------- posts

export function wakeText(at, now) {
  const day = dayLabel(at, now);
  return (day === 'Today' ? 'at ' : new Date(at * 1000).toLocaleDateString(undefined, { weekday: 'short' }) + ' ') + clockTime(at);
}

/** The delivery of the newest post of the reader. A receipt says that the agent has it, not that it is done. */
function receiptLine(ctx, thread, message) {
  const notices = ctx.store.messages(thread).notices.filter((entry) => entry.message_id === message?.id);
  const nameOf = (address) => ctx.agents.find((agent) => agent.address === address)?.handle ?? address.split('@')[0];
  const receipt = receiptOfPost(notices, nameOf, ctx.now());
  if (!receipt) return null;
  const at = Math.max(...notices.map((notice) => notice.picked_up_at ?? 0));
  const node = receiptNode(receipt.tag === 'Has' ? { ...receipt, text: `${receipt.text} · ${clockTime(at)}` } : receipt);
  if (notices.length > 1) node.title = notices.map((notice) => `${nameOf(notice.notify_peer)}: ${notice.status === 'picked_up' ? 'has it' : 'waits'}`).join('\n');
  return node;
}

function stateTag(ctx, thread) {
  const phase = thread.record?.state;
  if (phase?.phase === 'settled') return el('span', 'post-tag is-done', icon(...ART.check), 'Done');
  if (phase?.phase === 'snoozed') return el('span', 'post-tag', icon(...ART.clock), 'Back ' + wakeText(phase.wake_at ?? 0, ctx.now()));
  if (asksMe(thread)) return el('span', 'post-tag is-needs', 'Waits for you');
  return null;
}

export function replyBar(ctx, thread, messages, unread) {
  const count = replyCount(thread, messages);
  if (!count) return null;
  const replies = repliesOf(thread, messages ?? []).filter((message) => message.kind !== 'progress');
  const people = [];
  for (const message of [...replies].reverse()) if (!people.some((person) => person.handle === message.author_handle)) people.push({ handle: message.author_handle, via: message.via });
  if (!people.length) people.push(...(thread.contributors ?? []));
  const last = replies.at(-1);
  const preview = stripMarkdownPreview(last?.body ?? thread.last_message_preview ?? '').slice(0, 160);
  const bar = button('reply-bar' + (unread ? ' is-new' : ''), `Open the thread, ${count} ${count === 1 ? 'reply' : 'replies'}`, () => ctx.openThread(thread, 'replies'),
    el('span', 'faces', ...people.slice(0, 3).map((person) => face(person, 22))),
    el('span', 'reply-count', count === 1 ? '1 reply' : count + ' replies'),
    el('span', 'reply-preview', last ? el('span', 'reply-who', nameOf(ctx, { handle: last.author_handle, via: last.via }) + ': ') : null, preview),
    el('span', 'post-time', ago(ctx.now() - (last?.created_at ?? thread.updated_at))));
  return bar;
}

export function postSig(ctx, thread, options) {
  const detail = ctx.store.messages(thread);
  const file = thread.artifact_id ? ctx.store.file(thread) : null;
  const live = liveOf(ctx, thread, detail.value);
  const late = file?.value?.submittedAt && thread.delivery?.stage === 'sent' ? answerReceipt(ctx, thread, file.value)?.tag : null;
  return JSON.stringify([late, thread.title, thread.updated_at, thread.message_count, thread.record?.state, thread.question?.id, thread.delivery?.stage, thread.unread_for_human, thread.artifact_rev,
    detail.sig ?? null, file?.sig ?? null, file?.value?.editing ?? null, file?.value?.conflict ?? null, ctx.ui.expanded.has(thread.id), live, live && Math.floor((ctx.now() - live.signAt) / 60),
    replyCount(thread) ? ago(ctx.now() - thread.updated_at) : null, options, ctx.data.directory.placements[thread.id], new Date(ctx.now() * 1000).toDateString()]);
}

/** The form or the file of a post. Under the words of another writer, the card names the agent that brought it. */
function attachment(ctx, thread, { inPane, under }) {
  const isForm = thread.artifact_kind === 'form';
  const sender = thread.artifact_author;
  const from = under && sender?.handle && sender.handle !== under.handle
    ? [el('p', 'post-from', face(sender, 20), el('strong', null, sender.handle), isForm ? 'asks' : 'added a file')] : [];
  if (!isForm) return [...from, fileCard(ctx, thread)];
  const title = under ? ctx.store.file(thread).value?.title : thread.title;
  return [...from, ...(title ? [el('h3', 'post-title', title)] : []), formCard(ctx, thread, { inPane })];
}

/** One post of a channel. `inPane` is the same post at the top of its thread. */
export function renderPost(ctx, thread, { compact = false, inPane = false, unread = false } = {}) {
  const { value: messages } = ctx.store.messages(thread);
  const author = authorOf(thread, messages);
  const first = openingOf(thread, messages);
  const node = el('article', 'post' + (compact ? ' is-compact' : '') + (asksMe(thread) ? ' is-request' : '') + (thread.record?.state?.phase === 'settled' ? ' is-done' : ''));
  node.dataset.thread = thread.id;
  const head = el('header', 'post-head', el('span', 'post-name', nameOf(ctx, author)), timeNode(thread.created_at, 'post-time', inPane ? postTime(thread.created_at, ctx.now()) : undefined));
  const tag = stateTag(ctx, thread);
  if (tag) head.append(tag);
  const main = el('div', 'post-main', head);
  if (first || !thread.artifact_id) {
    const text = splitPost(thread.title, first?.body);
    if (text.title) main.append(el('h3', 'post-title', text.title));
    if (text.body) main.append(...textBody(ctx, thread.id, text.body, { full: inPane }));
  }
  const receipt = first && receiptLine(ctx, thread, first);
  if (receipt) main.append(receipt);
  if (thread.artifact_id) main.append(...attachment(ctx, thread, { inPane, under: first && author }));
  const reactions = pills(ctx, thread, first);
  if (reactions) main.append(reactions);
  const live = liveOf(ctx, thread, messages);
  if (live && !(inPane && live.said)) main.append(liveLine(ctx, live)); // In its thread, a step stands under the newest reply.
  const bar = inPane ? null : replyBar(ctx, thread, messages, unread);
  if (bar) main.append(bar);
  node.append(el('div', 'post-gutter', face(author, 36)), main, tools(ctx, thread, first, { reply: !inPane }));
  return node;
}

export function renderReply(ctx, thread, message, { compact = false } = {}) {
  const author = { handle: message.author_handle, via: message.via };
  const node = el('article', 'post is-reply' + (compact ? ' is-compact' : ''));
  node.dataset.message = message.id;
  const main = el('div', 'post-main');
  if (!compact) main.append(el('header', 'post-head', el('span', 'post-name', nameOf(ctx, author)), timeNode(message.created_at)));
  if (message.kind === 'file') main.append(...attachment(ctx, message.thread, { inPane: true }));
  const answer = formAnswerOf(message);
  if (answer) main.append(el('p', 'answer-to', icon(...ART.check), 'Answered “' + answer.title + '”'));
  if (message.body) main.append(...textBody(ctx, message.id, answer?.body ?? message.body));
  const receipt = receiptLine(ctx, thread, message);
  if (receipt) main.append(receipt);
  const reactions = pills(ctx, thread, message);
  if (reactions) main.append(reactions);
  node.append(el('div', 'post-gutter', compact ? timeNode(message.created_at, 'gutter-time') : face(author, 32)), main, ...(message.kind === 'file' ? [] : [tools(ctx, thread, message, { reply: false })]));
  return node;
}

export function renderProgress(ctx, message) {
  const measure = parseProgress(message.body);
  const live = { handle: message.author_handle, note: measure.note || null, steps: measure.total ? measure : null, signAt: message.created_at, silent: ctx.now() - message.created_at > 20 * 60 };
  return el('div', 'live-row', liveLine(ctx, live));
}

/** All that agents said to each other in one day, in one quiet line with the newest words. */
export function renderTalk(ctx, row) {
  const { names, messages, last } = talkSummary(row.items);
  const others = names.filter((name) => name !== last.handle);
  return button('talk-line', `${messages} ${messages === 1 ? 'message' : 'messages'} between ${names.join(', ')}`, () => ctx.open({ place: ctx.view.place, pane: { tag: 'Talk', id: row.items[0].id } }),
    el('span', 'faces', ...[last.handle, ...others].slice(0, 2).map((handle) => face({ handle, via: 'agent' }, 20))),
    el('span', 'talk-text', el('span', 'talk-who', last.handle), el('span', 'talk-words', stripMarkdownPreview(last.text).slice(0, 160))),
    el('span', 'talk-count', messages === 1 ? '1 message' : messages + ' messages'));
}

export function renderDay(text) {
  const node = el('div', 'day-line', el('span', null, text));
  node.setAttribute('role', 'separator');
  return node;
}

export function renderNew() {
  const node = el('div', 'new-line', el('span', null, 'New'));
  node.setAttribute('role', 'separator');
  return node;
}
