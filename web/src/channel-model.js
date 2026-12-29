// Channels as a view over the threads of the hub. A thread is one post in a channel, and its messages are
// the replies. All functions here are pure: the page gives them the time and the data.

import { isRequest, senderOf } from './state.js';

export const GENERAL = 'general';
export const STALL_SECS = 20 * 60;
export const QUIET_SECS = 7 * 24 * 3600;
const RECENT_MEMBER_SECS = 3 * 24 * 3600;
const COMPACT_SECS = 5 * 60;
const FOLD_FROM = 5;
const FOLD_TAIL = 2;
const TITLE_CHARS = 80;

export const isAgent = (person) => person?.via === 'agent';
const isPerson = (person) => person?.via === 'human';

/** `Needs`: the reader must act. `News`: new and for the reader. `Quiet`: new between agents. `Seen`: nothing new. */
export const ATTENTION = Object.freeze({ needs: 'Needs', news: 'News', quiet: 'Quiet', seen: 'Seen' });

export const channelOf = (thread, directory) => directory.placements[thread.id] ?? GENERAL;

export function takesPart(thread) {
  return thread.following === true || (thread.contributors ?? []).some(isPerson);
}

/** The mark of the reader in a channel. A channel without a mark is new since the day that it was made. */
export function seenAtOf(name, directory) {
  return directory.views.find((view) => view.channel === name)?.seen_at ??
    directory.channels.find((channel) => channel.name === name)?.created_at ?? 0;
}

/**
 * Only a thing that the reader must answer gets a number. A post is new until the reader sees its channel. Replies
 * are news in a thread where the reader takes part. Replies between agents never make a channel bold.
 */
export function attentionOf(thread, viewer, seenAt = 0) {
  if (isRequest(thread)) return ATTENTION.needs;
  const phase = thread.record?.state?.phase;
  if (phase === 'settled' || phase === 'snoozed') return ATTENTION.seen;
  const unread = thread.unread_for_human === true;
  if (unread && viewer?.handle && mentionsIn(thread.last_message_preview ?? '').includes(viewer.handle.toLowerCase())) return ATTENTION.needs;
  const newest = thread.contributors?.[0];
  if (isPerson(newest) && newest.handle === viewer?.handle) return ATTENTION.seen;
  if (thread.created_at > seenAt && !isPerson(authorOf(thread))) return ATTENTION.news;
  if (!unread || replyCount(thread) === 0) return ATTENTION.seen;
  return takesPart(thread) ? ATTENTION.news : ATTENTION.quiet;
}

export function mentionsIn(text) {
  const found = [];
  for (const [, name] of String(text).matchAll(/(?:^|[^\w@/.])@([a-z0-9][\w.-]{0,79})/gi)) {
    const clean = name.replace(/[.-]+$/, '').toLowerCase();
    if (!found.includes(clean)) found.push(clean);
  }
  return found;
}

const lastAt = (thread) => Math.max(thread.updated_at ?? 0, thread.created_at ?? 0);

/** One row for each channel, in the order of the alphabet, so that a channel keeps its place in the list. */
export function channelRows({ directory, threads, viewer, now, agents = [] }) {
  const muted = new Set(directory.views.filter((view) => view.muted).map((view) => view.channel));
  const rows = new Map(directory.channels.map((channel) => [channel.name, { ...channel, needs: 0, news: false, at: 0, last: null, working: 0 }]));
  if (!rows.has(GENERAL)) rows.set(GENERAL, { name: GENERAL, purpose: '', lead: null, state: 'open', needs: 0, news: false, at: 0, last: null, working: 0 });
  for (const thread of threads) {
    const row = rows.get(channelOf(thread, directory));
    if (!row) continue;
    const attention = attentionOf(thread, viewer, seenAtOf(row.name, directory));
    if (attention === ATTENTION.needs) row.needs += 1;
    if (attention === ATTENTION.news && !muted.has(row.name)) row.news = true;
    if (lastAt(thread) > row.at) Object.assign(row, { at: lastAt(thread), last: thread });
  }
  for (const agent of agents) {
    const row = agent.state === 'Working' && rows.get(agent.channel);
    if (row) row.working += 1;
  }
  return [...rows.values()]
    .filter((row) => row.state !== 'archived' && (row.name !== GENERAL || row.at > 0 || rows.size === 1))
    .map((row) => ({ ...row, muted: muted.has(row.name), quiet: row.needs === 0 && !row.news && row.working === 0 && now - row.at > QUIET_SECS && now - (row.created_at ?? 0) > QUIET_SECS }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The writer of a post. The first message names it, and before that comes the file and the newest writer. */
export function authorOf(thread, messages = null) {
  const first = messages?.[0];
  if (thread.artifact_author?.handle) return thread.artifact_author;
  if (first?.author_handle) return { handle: first.author_handle, via: first.via };
  const [writer] = thread.contributors ?? [];
  if (writer) return writer;
  const sender = senderOf(thread);
  return sender ? { handle: sender, via: 'agent' } : { handle: 'unknown', via: 'agent' };
}

/**
 * The first message of a thread without a file is the post itself, so it is not a reply. The card of a form shows
 * its questions and its newest answer, so the messages with the same words are not replies.
 */
export function repliesOf(thread, messages) {
  if (!thread.artifact_id) return messages.slice(1);
  const shown = thread.artifact_kind === 'form' && !isRequest(thread) ? messages.findLast((message) => message.kind === 'form_answer') : null;
  return messages.filter((message) => message.kind !== 'form' && message !== shown);
}

/** A step of the work is not a reply. Without the messages, the count of the hub is the best answer. */
export function replyCount(thread, messages = null) {
  if (messages) return repliesOf(thread, messages).filter((message) => message.kind !== 'progress').length;
  const inCard = !thread.artifact_id || (thread.artifact_kind === 'form' && !isRequest(thread));
  return Math.max(0, (thread.message_count ?? 0) - (inCard ? 1 : 0));
}

/** The words of an answer that a form sent: `Submitted answers for "Title":` and one line for each question. */
export function formAnswerOf(message) {
  if (message.kind !== 'form_answer') return null;
  const [, title, rest] = /^Submitted answers for "([\s\S]*?)":\s*\n([\s\S]*)$/.exec(message.body) ?? [];
  return title ? { title, body: rest } : null;
}

export function titleFrom(text) {
  const line = String(text).trim().split('\n')[0].trim();
  if (line.length <= TITLE_CHARS) return line;
  const cut = line.slice(0, TITLE_CHARS - 1);
  const space = cut.lastIndexOf(' ');
  return (space > TITLE_CHARS / 2 ? cut.slice(0, space) : cut) + '…';
}

/** A post from the composer has its first line as its title, so the page shows that line once. */
export function splitPost(title, body) {
  const text = String(body ?? '').trim();
  const head = String(title ?? '').trim().replace(/…$/, '').trim();
  return { title: text && head && text.startsWith(head) ? null : String(title ?? '').trim() || null, body: text };
}

const dayKey = (at) => new Date(at * 1000).toDateString();

/**
 * A watcher writes the same notice again and again: "PR #543 unreviewed (4.1 h)". Titles that differ only in their
 * numbers are one notice. A post with a file, a request or a person in it is never a notice.
 */
function noticeKey(thread) {
  const author = authorOf(thread);
  if (thread.artifact_id || !isAgent(author) || isRequest(thread) || takesPart(thread)) return null;
  return author.handle + ' ' + String(thread.title).replace(/\([^)]*\)/g, '').replace(/\d+/g, '#').trim();
}

/** Each notice of a day once, at the place of its newest post, with the earlier ones in it. */
function foldNotices(threads) {
  const newest = new Map();
  const folded = [];
  for (const thread of [...threads].sort((a, b) => b.created_at - a.created_at)) {
    const key = noticeKey(thread);
    const slot = key && dayKey(thread.created_at) + ' ' + key;
    if (slot && newest.has(slot)) {
      newest.get(slot).earlier.push(thread);
      continue;
    }
    const post = { at: thread.created_at, thread, earlier: [] };
    if (slot) newest.set(slot, post);
    folded.push(post);
  }
  return folded;
}

/**
 * The rows of a channel, oldest first: a line for each day, the line for new posts, the posts, and one line
 * for all that agents said to each other between two posts.
 */
export function channelTimeline({ threads, talk = [], firstNew = null }) {
  const posts = foldNotices(threads);
  let newAt = threads.find((thread) => thread.id === firstNew)?.created_at ?? Infinity;
  const says = talk.map((item) => ({ at: item.at, item }));
  const all = [...posts, ...says].sort((a, b) => a.at - b.at || (a.thread ? 0 : 1) - (b.thread ? 0 : 1));
  const rows = [];
  let day = null;
  for (const entry of all) {
    if (dayKey(entry.at) !== day) {
      day = dayKey(entry.at);
      rows.push({ type: 'day', key: 'day-' + day, at: entry.at });
    }
    if (entry.thread) {
      if (entry.at >= newAt) {
        rows.push({ type: 'new', key: 'new' });
        newAt = Infinity;
      }
      rows.push({ type: 'post', key: entry.thread.id, at: entry.at, thread: entry.thread, earlier: entry.earlier });
      continue;
    }
    const open = rows.at(-1);
    if (open?.type === 'talk') open.items.push(entry.item);
    else rows.push({ type: 'talk', key: 'talk-' + entry.item.id, at: entry.at, items: [entry.item] });
  }
  return rows;
}

export function talkSummary(items) {
  const count = new Map();
  for (const item of items) {
    for (const name of [item.from_handle, item.to_handle]) if (name) count.set(name, (count.get(name) ?? 0) + 1);
  }
  const names = [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
  return { names, messages: items.length, from: items[0].at, to: items.at(-1).at };
}

/** `4/9 Run the checks` or `40% Run the checks`. Text without a measure is a note. */
export function parseProgress(body) {
  const text = String(body ?? '').trim();
  const steps = /^(\d{1,5})\s*\/\s*(\d{1,5})\b[\s:.,·-]*/.exec(text);
  if (steps && Number(steps[2]) > 0 && Number(steps[1]) <= Number(steps[2])) {
    return { done: Number(steps[1]), total: Number(steps[2]), note: text.slice(steps[0].length) };
  }
  const percent = /^(\d{1,3})\s*%[\s:.,·-]*/.exec(text);
  if (percent && Number(percent[1]) <= 100) return { done: Number(percent[1]), total: 100, note: text.slice(percent[0].length) };
  return { done: null, total: null, note: text };
}

/**
 * The replies of a thread. Each agent has one progress line, which its next update replaces and its next post
 * ends. A long run of agent posts keeps its first and its newest ones, and one row holds the rest.
 */
export function threadRows(messages, { viewer = null } = {}) {
  const live = new Map();
  messages.forEach((message, at) => {
    if (message.kind === 'progress') live.set(message.author_handle, at);
    else live.delete(message.author_handle);
  });
  const shown = messages.filter((message, at) => message.kind !== 'progress' || live.get(message.author_handle) === at);
  const rows = [];
  let run = [];
  const calls = (message) => viewer?.handle && mentionsIn(message.body).includes(viewer.handle.toLowerCase());
  const post = (message) => {
    const before = rows.at(-1);
    const compact = before?.type === 'post' && before.message.author_handle === message.author_handle &&
      before.message.kind !== 'progress' && message.created_at - before.message.created_at < COMPACT_SECS;
    rows.push({ type: message.kind === 'progress' ? 'progress' : 'post', key: message.id, message, compact });
  };
  const flush = () => {
    if (run.length < FOLD_FROM) run.forEach(post);
    else {
      post(run[0]);
      const hidden = run.slice(1, -FOLD_TAIL);
      rows.push({ type: 'fold', key: 'fold-' + hidden[0].id, messages: hidden });
      run.slice(-FOLD_TAIL).forEach(post);
    }
    run = [];
  };
  for (const message of shown) {
    if (isAgent(message) && message.kind !== 'progress' && !calls(message)) run.push(message);
    else {
      flush();
      post(message);
    }
  }
  flush();
  return rows;
}

const seenAt = (peer, work) => Math.max(work?.at ?? 0, peer?.last_activity_at ?? 0);

/** `Working`, `Silent` (it reported work, and nothing came for a long time), `Idle` or `Offline`. */
export function agentStateOf(peer, work, now) {
  if (!peer || peer.status === 'offline') return 'Offline';
  if (work?.state !== 'working') return 'Idle';
  return now - seenAt(peer, work) < STALL_SECS ? 'Working' : 'Silent';
}

/** The channel of each agent: the one that it reports, or else the one of its newest post. */
export function homesOf({ directory, threads }) {
  const homes = new Map();
  for (const thread of [...threads].sort((a, b) => lastAt(a) - lastAt(b))) {
    for (const person of [thread.artifact_author, ...(thread.contributors ?? [])]) if (isAgent(person)) homes.set(person.handle, channelOf(thread, directory));
  }
  for (const work of directory.work) if (work.channel) homes.set(work.handle, work.channel);
  return homes;
}

/**
 * The talk between agents for one channel. One session often speaks with all others, so an item goes to the home
 * of the end that has fewer partners: that end names the subject.
 */
export function talkOf(items, homes, name) {
  const partners = new Map();
  const meet = (a, b) => partners.set(a, (partners.get(a) ?? new Set()).add(b));
  for (const item of items) { meet(item.from_handle, item.to_handle); meet(item.to_handle, item.from_handle); }
  const homeOf = (item) => {
    const ends = [item.from_handle, item.to_handle].filter((handle) => homes.has(handle)).sort((a, b) => partners.get(a).size - partners.get(b).size);
    return homes.get(ends[0]) ?? GENERAL;
  };
  return items.filter((item) => homeOf(item) === name);
}

const STATE_ORDER = { Working: 0, Silent: 1, Idle: 2, Offline: 3 };

/** Every agent that is online, with its channel. The channel comes from its report, then from its newest post. */
export function agentRows({ peers, directory, threads, now }) {
  const works = new Map(directory.work.map((work) => [work.handle, work]));
  const homes = homesOf({ directory, threads: threads.filter((thread) => now - lastAt(thread) <= RECENT_MEMBER_SECS) });
  const rows = new Map();
  for (const peer of peers) {
    if (!peer.handle || peer.status === 'offline') continue;
    const work = works.get(peer.handle);
    const state = agentStateOf(peer, work, now);
    const before = rows.get(peer.handle);
    if (before && before.seen >= (peer.last_seen_at ?? 0)) continue;
    rows.set(peer.handle, {
      handle: peer.handle, via: 'agent', address: peer.address, listening: peer.forum_listening === true && peer.status === 'online',
      state, note: work?.note ?? null, steps: work?.steps ?? null, since: work?.since ?? peer.last_activity_at ?? null, seen: peer.last_seen_at ?? 0,
      signAt: seenAt(peer, work) || null, channel: homes.get(peer.handle) ?? null, model: peer.model ?? null, harness: peer.harness ?? null,
    });
  }
  return [...rows.values()].sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.handle.localeCompare(b.handle));
}

/**
 * Who gets a new post. One agent wakes, never all of them. A name in the text wins. In a thread comes the agent
 * that holds the work, then the one that asked, then the newest writer. In a channel comes its lead.
 */
export function recipientFor({ text = '', agents, thread = null, lead = null, chosen = null }) {
  const byName = new Map(agents.map((agent) => [agent.handle.toLowerCase(), agent]));
  const pick = (handle, why) => {
    const agent = handle && byName.get(String(handle).toLowerCase());
    return agent?.listening ? { tag: 'Agent', handle: agent.handle, address: agent.address, why } : null;
  };
  for (const name of mentionsIn(text)) {
    if (!byName.has(name)) continue;
    return pick(name, 'named') ?? { tag: 'Away', handle: byName.get(name).handle, why: 'named' };
  }
  if (chosen === 'nobody') return { tag: 'Nobody' };
  if (chosen) return pick(chosen, 'chosen') ?? { tag: 'Away', handle: chosen, why: 'chosen' };
  if (thread) {
    const writers = (thread.contributors ?? []).filter(isAgent).map((person) => person.handle);
    const order = [[thread.owner_handle, 'works on it'], [thread.artifact_author?.handle, 'posted it'], ...writers.map((handle) => [handle, 'wrote last'])];
    for (const [handle, why] of order) {
      const found = pick(handle, why);
      if (found) return found;
    }
  }
  return pick(lead, 'leads the channel') ?? { tag: 'Nobody' };
}

function score(query, text) {
  const name = text.toLowerCase();
  if (name === query) return 5;
  if (name.startsWith(query)) return 4;
  if (new RegExp('[^a-z0-9]' + query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(name)) return 3;
  return name.includes(query) ? 2 : 0;
}

/** Quick switch. `#` keeps channels and `@` keeps agents. */
export function switchTargets(raw, { channels, agents, threads, directory }, limit = 9) {
  const sigil = /^[#@]/.exec(raw.trim())?.[0];
  const query = raw.trim().replace(/^[#@]/, '').toLowerCase();
  const items = [];
  const add = (item, name, weight) => {
    const points = query ? score(query, name) : 1;
    if (points) items.push({ ...item, points: points + weight });
  };
  if (sigil !== '@') for (const row of channels) add({ type: 'channel', name: row.name, detail: row.purpose, needs: row.needs, news: row.news }, row.name, 0.6 + (row.needs || row.news ? 0.3 : 0));
  if (sigil !== '#') for (const agent of agents) add({ type: 'agent', name: agent.handle, detail: agent.note, state: agent.state }, agent.handle, 0.4);
  if (!sigil && query) for (const thread of threads) add({ type: 'thread', name: thread.title, id: thread.id, channel: channelOf(thread, directory), at: lastAt(thread) }, thread.title, 0);
  return items.sort((a, b) => b.points - a.points || (b.at ?? 0) - (a.at ?? 0) || a.name.localeCompare(b.name)).slice(0, limit);
}

export function ago(seconds) {
  if (seconds < 60) return 'now';
  if (seconds < 3600) return Math.floor(seconds / 60) + ' min';
  if (seconds < 86_400) return Math.floor(seconds / 3600) + ' h';
  return Math.floor(seconds / 86_400) + ' d';
}

export function dayLabel(at, now, locale = undefined) {
  if (dayKey(at) === dayKey(now)) return 'Today';
  if (dayKey(at) === dayKey(now - 86_400)) return 'Yesterday';
  const date = new Date(at * 1000);
  const sameYear = date.getFullYear() === new Date(now * 1000).getFullYear();
  return date.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', ...(sameYear ? {} : { year: 'numeric' }) });
}

export const clockTime = (at, locale = undefined) => new Date(at * 1000).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
