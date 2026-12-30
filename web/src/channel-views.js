// The screens of the channel page. Each function returns rows for `reconcile` or a finished node. The page
// (channels.js) owns the state and gives it here as `ctx`.

import { stripMarkdownPreview } from './agents-view.js';
import { ATTENTION, ago, asksMe, attentionOf, authorOf, channelOf, channelTimeline, dayLabel, lastWordOf, replyCount, repliesOf, seenAtOf, talkOf, threadFiles, threadOfAgent, threadRows } from './channel-model.js';
import {
  ART, button, face, iconButton, kindOf, liveLine, nameOf, postSig, reconcile, renderDay, renderNew, renderPost, renderProgress, renderReply, renderTalk, stepsBar, stepsText, textBody, wakeText,
} from './channel-parts.js';
import { hashOf } from './channel-route.js';
import { el, icon } from './viewers.js';

/** Each row loads its thread, so a long list starts with the newest ones. */
const MAX_NEWS = 30;
const minutes = (ctx, at) => ago(Math.max(0, ctx.now() - at));
const link = (view, cls, ...children) => {
  const node = el('a', cls, ...children);
  node.href = hashOf(view);
  return node;
};
const count = (value) => (value ? el('span', 'count', String(value)) : null);

// ---------------------------------------------------------------- list of channels

export function channelRow(ctx, row, { detail = false } = {}) {
  const here = ctx.view.place.tag === 'Channel' && ctx.view.place.name === row.name;
  const last = detail && row.last && lastWordOf(row.last);
  const node = link({ place: { tag: 'Channel', name: row.name } }, 'side-row' + (here ? ' is-here' : '') + (row.news || row.needs ? ' is-news' : '') + (row.muted ? ' is-muted' : ''),
    el('span', 'side-mark', icon(...ART.hash)),
    el('span', 'side-text', el('span', 'side-name', row.name), last ? el('span', 'side-last', `${nameOf(ctx, last.author)}: ${stripMarkdownPreview(last.text)}`) : null),
    row.working && !row.needs ? el('span', 'side-work', icon(...ART.pulse), String(row.working)) : null, count(row.needs));
  if (here) node.setAttribute('aria-current', 'page');
  const facts = [row.needs ? `${row.needs} for you` : null, row.news ? 'new posts' : null, row.working ? `${row.working} at work` : null].filter(Boolean);
  node.setAttribute('aria-label', [row.name, ...facts].join(', '));
  return node;
}

export function sideRows(ctx, { detail = false } = {}) {
  const at = (row) => JSON.stringify([row.needs, row.news, row.working, row.muted, ctx.view.place.name === row.name, detail && [row.last?.id, row.last?.updated_at], detail]);
  const [loud, quiet] = [ctx.channels.filter((row) => !row.quiet || row.name === ctx.view.place.name), ctx.channels.filter((row) => row.quiet && row.name !== ctx.view.place.name)];
  const rows = loud.map((row) => ({ key: row.name, sig: at(row), build: () => channelRow(ctx, row, { detail }) }));
  if (!quiet.length) return rows;
  const open = ctx.ui.quietOpen;
  rows.push({ key: '~quiet', sig: String([open, quiet.length]), build: () => {
    const node = button('side-fold', open ? 'Hide quiet channels' : 'Show quiet channels', () => { ctx.ui.quietOpen = !open; ctx.redraw(); }, open ? 'Hide quiet channels' : `${quiet.length} quiet ${quiet.length === 1 ? 'channel' : 'channels'}`);
    node.setAttribute('aria-expanded', String(open));
    return node;
  } });
  if (open) rows.push(...quiet.map((row) => ({ key: row.name, sig: at(row), build: () => channelRow(ctx, row, { detail }) })));
  return rows;
}

// ---------------------------------------------------------------- a channel

export const levelOf = (ctx, thread) => attentionOf(thread, ctx.viewer, seenAtOf(channelOf(thread, ctx.data.directory), ctx.data.directory));

/** The posts of a channel, oldest first. */
export function postsOf(ctx, name) {
  return ctx.threads.filter((thread) => channelOf(thread, ctx.data.directory) === name).sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
}

export function flowRows(ctx, name, { limit, firstNew }) {
  const all = postsOf(ctx, name);
  const threads = all.slice(-limit);
  const from = all.length > threads.length ? threads[0].created_at : 0;
  const talk = talkOf(ctx.data.talk, ctx.homes, name).filter((item) => item.at >= from);
  const rows = channelTimeline({ threads, talk, firstNew, alone: (thread) => levelOf(ctx, thread) === ATTENTION.needs }).map((row, at, list) => {
    if (row.type === 'day') return { ...row, sig: dayLabel(row.at, ctx.now()), build: () => renderDay(dayLabel(row.at, ctx.now())) };
    if (row.type === 'new') return { ...row, sig: '', build: renderNew };
    if (row.type === 'talk') return { ...row, sig: row.items.length + ':' + Boolean(row.items.at(-1).reply), build: () => renderTalk(ctx, row) };
    const before = list[at - 1];
    const unread = levelOf(ctx, row.thread) === ATTENTION.news && replyCount(row.thread) > 0 && row.thread.unread_for_human;
    const options = { unread, compact: false, after: before?.type };
    return { ...row, sig: postSig(ctx, row.thread, options), build: () => renderPost(ctx, row.thread, options) };
  }).flatMap((row) => (row.earlier?.length ? [row, noticeRow(ctx, row)] : [row]));
  const waits = (entry) => !entry.value && !entry.error;
  const loading = threads.some((thread) => waits(ctx.store.messages(thread)) || (thread.artifact_id && waits(ctx.store.file(thread))));
  // A new post is seen only with its words and its file. One that is gone from the hub has none.
  const here = (entry) => Boolean(entry.value) || entry.error?.status === 404;
  const seenAt = seenAtOf(name, ctx.data.directory);
  const whole = !loading && threads.every((thread) => thread.created_at <= seenAt || (here(ctx.store.messages(thread)) && (!thread.artifact_id || here(ctx.store.file(thread)))));
  return { rows, loading, whole, more: all.length - threads.length, total: all.length };
}

/** The earlier notices of the same kind, under the newest one. */
function noticeRow(ctx, { key, earlier }) {
  const id = 'like-' + key;
  const open = ctx.ui.expanded.has(id);
  const times = open ? earlier.map((thread) => minutes(ctx, thread.updated_at)) : null;
  return { type: 'notices', key: id, sig: JSON.stringify([open, earlier.length, times]), build: () => {
    const label = earlier.length === 1 ? '1 earlier notice like this' : `${earlier.length} earlier notices like this`;
    const fold = button('fold is-notice', label, () => { ctx.ui.expanded[open ? 'delete' : 'add'](id); ctx.redraw(); }, label);
    fold.setAttribute('aria-expanded', String(open));
    return el('div', 'notices', fold, ...(open ? earlier.map((thread) => button('notice', 'Open ' + thread.title, () => ctx.openThread(thread, 'replies'), el('span', 'notice-title', thread.title), el('span', 'post-time', minutes(ctx, thread.created_at)))) : []));
  } };
}

export function emptyChannel(ctx, name) {
  return el('div', 'empty', el('h2', null, '#' + name), el('p', null, 'No posts yet. Write the first one, or let an agent post here with ', el('code', null, `channel: "${name}"`), '.'));
}

// ---------------------------------------------------------------- rows of other lists

export function threadRow(ctx, thread, { note = null } = {}) {
  const { value: messages } = ctx.store.messages(thread);
  const last = messages?.at(-1);
  const author = last ? { handle: last.author_handle, via: last.via } : authorOf(thread, messages);
  const place = channelOf(thread, ctx.data.directory);
  const node = link({ place: ctx.view.place.tag === 'You' ? ctx.view.place : { tag: 'Channel', name: place }, pane: { tag: 'Thread', id: thread.id, tab: replyCount(thread, messages) || !thread.artifact_id ? 'replies' : 'file' } }, 'row',
    face(author, 36),
    el('span', 'row-text',
      el('span', 'row-head', el('span', 'row-name', nameOf(ctx, author)), el('span', 'post-place', '#' + place), el('span', 'post-time', note ?? minutes(ctx, last?.created_at ?? thread.updated_at))),
      el('span', 'row-title', thread.title),
      last ? el('span', 'row-preview', stripMarkdownPreview(last.body).slice(0, 180)) : null));
  return node;
}

const section = (key, title, extra = null) => ({ key: 'h-' + key, sig: title + (extra ?? ''), build: () => el('h2', 'list-title', title, extra ? el('span', 'list-count', extra) : null) });

/** All that needs the reader, from every channel, and one line that says how the agents do. */
export function youRows(ctx) {
  const waits = ctx.threads.filter((thread) => asksMe(thread)).sort((a, b) => b.created_at - a.created_at);
  const options = { showChannel: true, short: ctx.phone() && waits.length > 1 }; // One question can fill a phone, and then the next one is out of sight.
  const news = ctx.threads.filter((thread) => !asksMe(thread) && replyCount(thread) > 0 && [ATTENTION.news, ATTENTION.needs].includes(levelOf(ctx, thread))).sort((a, b) => b.updated_at - a.updated_at);
  const later = ctx.threads.filter((thread) => thread.record?.state?.phase === 'snoozed').sort((a, b) => a.record.state.wake_at - b.record.state.wake_at);
  const working = ctx.agents.filter((agent) => agent.state === 'Working');
  const silent = ctx.agents.filter((agent) => agent.state === 'Silent');
  const brief = waits.length > 0;
  const now = { key: 'now', sig: JSON.stringify([brief, ...working.concat(silent).map((agent) => (brief ? agent.handle : [agent.handle, agent.note, agent.steps, minutes(ctx, agent.since)]))]), build: () => nowCard(ctx, working, silent, brief) };
  const rows = brief ? [] : [now];
  if (waits.length) rows.push(section('waits', 'Questions for you', String(waits.length)));
  rows.push(...waits.map((thread) => ({ key: thread.id, sig: postSig(ctx, thread, options), build: () => renderPost(ctx, thread, options) })));
  if (news.length) rows.push(section('news', 'New replies'));
  const all = ctx.ui.expanded.has('you-news');
  rows.push(...(all ? news : news.slice(0, MAX_NEWS)).map((thread) => ({ key: thread.id, sig: postSig(ctx, thread, 'row'), build: () => threadRow(ctx, thread) })));
  if (!all && news.length > MAX_NEWS) rows.push({ key: '~news', sig: String(news.length), build: () => { const text = `Show older replies (${news.length - MAX_NEWS})`; return button('fold', text, () => { ctx.ui.expanded.add('you-news'); ctx.redraw(); }, text); } });
  if (later.length) rows.push(section('later', 'Reminders'));
  rows.push(...later.map((thread) => ({ key: thread.id, sig: postSig(ctx, thread, 'later'), build: () => threadRow(ctx, thread, { note: wakeText(thread.record.state.wake_at, ctx.now()) }) })));
  if (brief) rows.push(now);
  if (!waits.length && !news.length) rows.splice(1, 0, { key: 'clear', sig: '', build: () => el('div', 'empty', el('h2', null, 'Nothing waits for you'), el('p', null, 'New posts are in the channels with a bold name.')) });
  return rows;
}

/** What the agents do now. It is one line while something waits for the reader, so the question stays on top. */
function nowCard(ctx, working, silent, brief) {
  const card = el('section', 'now');
  card.setAttribute('aria-label', 'Agents now');
  const head = link({ place: { tag: 'Agents' } }, 'now-head', brief && working.length ? el('span', 'faces', ...working.slice(0, 4).map((agent) => face(agent, 24))) : null, el('span', null, working.length ? `${working.length} ${working.length === 1 ? 'agent' : 'agents'} at work` : 'No agent is at work'), silent.length ? el('span', 'now-silent', `${silent.length} silent`) : null);
  card.append(head);
  if (brief) return card;
  for (const agent of [...working.slice(0, 4), ...silent.slice(0, 2)]) card.append(agentLine(ctx, agent));
  return card;
}

/** One agent: a tap opens the thread that it works on, and the button starts a message to it. */
function agentLine(ctx, agent) {
  const thread = threadOfAgent(agent.handle, ctx.threads);
  const open = button('agent-open', thread ? `Open ${thread.title}, the thread of ${agent.handle}` : `Message ${agent.handle}`, () => (thread ? ctx.act.showThread(thread) : ctx.act.address(agent)), face(agent, 32), el('span', 'agent-text',
    el('span', 'agent-head', el('strong', null, agent.handle), agent.channel && ctx.view.place.name !== agent.channel ? el('span', 'post-place', '#' + agent.channel) : null, agentTime(ctx, agent)),
    agent.note || agent.steps ? el('span', 'agent-note', el('span', null, agent.note ?? ''), agent.steps ? stepsBar(agent.steps) : null, agent.steps ? el('span', 'live-steps', stepsText(agent.steps)) : null) : null));
  return el('div', 'agent-row', open, agent.listening ? iconButton('Message ' + agent.handle, ART.reply, () => ctx.act.address(agent), 'agent-message') : null);
}

function agentTime(ctx, agent) {
  if (agent.state === 'Silent') return el('span', 'agent-time is-silent', 'no sign for ' + minutes(ctx, agent.signAt ?? agent.since));
  if (agent.state === 'Working') return el('span', 'agent-time', minutes(ctx, agent.since));
  return el('span', 'agent-time', agent.since ? 'idle ' + minutes(ctx, agent.since) : 'idle');
}

export function agentListRows(ctx, agents) {
  const groups = [['Working', 'At work'], ['Silent', 'No sign for a while'], ['Idle', 'Idle']];
  return groups.flatMap(([state, title]) => {
    const some = agents.filter((agent) => agent.state === state);
    if (!some.length) return [];
    return [section(state, title, String(some.length)), ...some.map((agent) => ({ key: 'a-' + agent.handle, sig: JSON.stringify([agent.note, agent.steps, agent.state, minutes(ctx, agent.since ?? 0), minutes(ctx, agent.signAt ?? 0), agent.listening, agent.channel, ctx.view.place.name, threadOfAgent(agent.handle, ctx.threads)?.id]), build: () => agentLine(ctx, agent) }))];
  });
}

// ---------------------------------------------------------------- side pane

export function repliesRows(ctx, thread) {
  const { value: messages, sig, error } = ctx.store.messages(thread);
  const { post, rows: files } = threadFiles(thread, messages, ctx.store.files(thread).value);
  const rows = [{ key: 'root', sig: postSig(ctx, post, 'pane'), build: () => renderPost(ctx, post, { inPane: true }) }];
  if (error && !messages) return [...rows, { key: 'error', sig: '', build: () => el('p', 'pane-note', 'The replies did not load. The page tries again.') }];
  const replies = repliesOf(thread, messages ?? []);
  const count = replyCount(thread, messages);
  if (replies.length || files.length) rows.push({ key: 'line', sig: String(count), build: () => el('div', 'reply-line', el('span', null, count === 1 ? '1 reply' : count ? count + ' replies' : files.length ? 'Files' : 'Work')) });
  let day = null;
  for (const row of threadRows([...replies, ...files].sort((a, b) => a.created_at - b.created_at), { viewer: ctx.viewer })) {
    const at = (row.message ?? row.messages[0]).created_at;
    const label = dayLabel(at, ctx.now());
    if (day !== label && (day !== null || label !== dayLabel(thread.created_at, ctx.now()))) rows.push({ key: 'day-' + label, sig: label, build: () => renderDay(label) });
    day = label;
    if (row.type === 'fold' && ctx.ui.expanded.has(row.key)) {
      rows.push(...row.messages.map((message) => replyRow(ctx, thread, message, false)));
    } else if (row.type === 'fold') {
      rows.push({ key: row.key, sig: String(row.messages.length), build: () => button('fold', `Show ${row.messages.length} more replies`, () => { ctx.ui.expanded.add(row.key); ctx.redraw(); }, `${row.messages.length} more replies`) });
    } else if (row.type === 'progress') {
      rows.push({ key: row.key, sig: minutes(ctx, row.message.created_at), build: () => renderProgress(ctx, row.message) });
    } else rows.push(replyRow(ctx, thread, row.message, row.compact, sig));
  }
  return rows;
}

function replyRow(ctx, thread, message, compact) {
  const notices = ctx.store.messages(thread).notices.filter((entry) => entry.message_id === message.id);
  const late = notices.some((notice) => notice.status === 'waiting' && ctx.now() - notice.requested_at > 45);
  if (message.kind === 'file') return { key: message.id, sig: compact + postSig(ctx, message.thread, 'row'), build: () => renderReply(ctx, thread, message, { compact }) };
  return { key: message.id, sig: JSON.stringify([compact, message.reactions, notices.map((notice) => notice.status).join(), late, ctx.ui.expanded.has(message.id)]), build: () => renderReply(ctx, thread, message, { compact }) };
}

export function talkRows(ctx, id) {
  const name = ctx.view.place.name;
  const row = channelTimeline({ threads: [], talk: talkOf(ctx.data.talk, ctx.homes, name) }).find((entry) => entry.type === 'talk' && entry.items.some((item) => item.id === id));
  if (!row) return [{ key: 'gone', sig: '', build: () => el('p', 'pane-note', 'These messages are gone.') }];
  return row.items.map((item) => ({ key: item.id, sig: JSON.stringify([item.status, Boolean(item.reply), ctx.ui.expanded.has(item.id)]), build: () => {
    const node = el('article', 'post is-reply', el('div', 'post-gutter', face({ handle: item.from_handle, via: 'agent' }, 32)),
      el('div', 'post-main', el('header', 'post-head', el('span', 'post-name', item.from_handle), el('span', 'post-place', 'to ' + item.to_handle), el('span', 'post-time', dayLabel(item.at, ctx.now()) === 'Today' ? minutes(ctx, item.at) : dayLabel(item.at, ctx.now()))),
        ...textBody(ctx, item.id, item.body), ...(item.reply ? [el('blockquote', 'talk-reply', el('strong', null, item.reply.from_handle + ' '), ...textBody(ctx, item.id + '-r', item.reply.body, { full: true }))] : [])));
    return node;
  } }));
}

export function fileRows(ctx, name) {
  const files = ctx.threads.filter((thread) => thread.artifact_id && channelOf(thread, ctx.data.directory) === name).sort((a, b) => b.updated_at - a.updated_at);
  if (!files.length) return [{ key: 'none', sig: '', build: () => el('p', 'pane-note', 'Reports, pages, pictures and forms of this channel show here.') }];
  return files.slice(0, 80).map((thread) => ({ key: thread.id, sig: String(thread.updated_at), build: () => {
    const { label, art } = kindOf(thread);
    return link({ place: ctx.view.place, pane: { tag: 'Thread', id: thread.id, tab: 'file' } }, 'row is-file', el('span', 'file-tile', icon(...art)),
      el('span', 'row-text', el('span', 'row-title', thread.title), el('span', 'file-facts', [label, authorOf(thread).handle, minutes(ctx, thread.updated_at)].join(' · '))));
  } }));
}

export { iconButton, liveLine, reconcile };
