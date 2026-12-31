// Channels as a view over the threads of the hub. A thread is one post in a channel, and its messages are
// the replies. All functions here are pure: the page gives them the time and the data.

import { senderOf } from './state.js';

export const GENERAL = 'general';
export const STALL_SECS = 20 * 60;
export const QUIET_SECS = 7 * 24 * 3600;
const RECENT_MEMBER_SECS = 3 * 24 * 3600;
const COMPACT_SECS = 5 * 60;
const OPENING_SECS = 5;
const FOLD_FROM = 5;
const FOLD_TAIL = 2;
const TITLE_CHARS = 80;
/** The hub gives this many files of a thread, the newest ones. */
export const MAX_FILES = 200;

export const isAgent = (person) => person?.via === 'agent';
const isPerson = (person) => person?.via === 'human';

/** `Needs`: the reader must act. `News`: new and for the reader. `Quiet`: new between agents. `Seen`: nothing new. */
export const ATTENTION = Object.freeze({ needs: 'Needs', news: 'News', quiet: 'Quiet', seen: 'Seen' });

export const channelOf = (thread, directory) => directory.placements[thread.id] ?? GENERAL;

export function takesPart(thread) {
  return thread.following === true || (thread.contributors ?? []).some(isPerson);
}

/**
 * A question for the reader: a form that nobody answered, or a question in words. Mail counts it only in the Inbox and
 * only as the newest file of its thread. In a channel it waits until the reader answers it. The hub closes a question
 * in words when a person writes in the thread, so later news of the agent does not bring it back.
 */
export function asksMe(thread) {
  const phase = thread.record?.state?.phase;
  if (phase === 'settled' || phase === 'snoozed') return false;
  if (thread.delivery?.stage === 'waiting_human') return true;
  return thread.record?.approval?.pending === true;
}

/**
 * True when the question of a thread is its form. A thread with an answered form can ask again in words. `form` is the
 * loaded form. Without it a delivery says that an answer went out.
 */
export function asksInForm(thread, form = null) {
  if (!asksMe(thread) || thread.artifact_kind !== 'form') return false;
  return thread.delivery?.stage === 'waiting_human' || !(form ? form.submittedAt : thread.delivery);
}

const isText = ({ via, kind }) => via === 'agent' && !['progress', 'form', 'form_answer', 'file'].includes(kind);

/**
 * The texts of a question in words: what its agent wrote as it asked, and the newest text that it wrote after it. The
 * news of another agent is not the question. `question` comes from the hub (questions.rs) and names the last text of
 * the agent itself before it. A worker of the agent can write one after that. The clock has seconds, and an agent can
 * also ask first and then write, so each text of that second can be the question too. An older hub names no text.
 */
export function wordsOf(messages, question) {
  const texts = messages.filter(isText);
  const own = texts.filter(({ author }) => author === question?.author);
  if (!own.length) return texts.slice(-1);
  const before = own.findLast(({ created_at: at }) => at <= question.asked_at) ?? own[0];
  const asked = own.filter((text) => text === before || text.created_at === question.asked_at || (question.text_id && text.id === question.text_id));
  return [...new Set([...asked, own.at(-1)])];
}

/**
 * The mark of the reader in a channel. A channel is new since the day that it was made, also when its reader only
 * muted it. The general channel has no such day, and it starts with the first of the other channels.
 */
export function seenAtOf(name, directory) {
  const made = directory.channels.filter((channel) => name === GENERAL || channel.name === name).map((channel) => channel.created_at ?? 0);
  return Math.max(directory.views.find((view) => view.channel === name)?.seen_at ?? 0, made.length ? Math.min(...made) : 0);
}

/**
 * Only a thing that the reader must answer gets a number. A post is new until the reader sees its channel. Replies
 * are news in a thread where the reader takes part. Replies between agents never make a channel bold.
 */
export function attentionOf(thread, viewer, seenAt = 0) {
  if (asksMe(thread)) return ATTENTION.needs;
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

/** A post is three writes. A thread that has no text and no file yet is not a post: its writer has the words in a box. */
export const isPosted = (thread) => thread.message_count > 0 || Boolean(thread.artifact_id) || asksMe(thread);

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
  const pushes = new Map(directory.views.map((view) => [view.channel, view.push]));
  const rows = new Map(directory.channels.map((channel) => [channel.name, { ...channel, needs: 0, news: false, at: 0, last: null, working: 0 }]));
  if (!rows.has(GENERAL)) rows.set(GENERAL, { name: GENERAL, purpose: '', state: 'open', needs: 0, news: false, at: 0, last: null, working: 0 });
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
    .filter((row) => (row.state !== 'archived' || row.needs > 0) && (row.name !== GENERAL || row.at > 0 || rows.size === 1))
    .map((row) => ({ ...row, muted: muted.has(row.name), push: pushes.get(row.name) ?? 'questions', quiet: row.needs === 0 && !row.news && row.working === 0 && now - row.at > QUIET_SECS && now - (row.created_at ?? 0) > QUIET_SECS }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The hub makes its ids from the time, in milliseconds. */
const madeAt = (id) => (/^[0-9a-f]{8}-[0-9a-f]{4}-7/.test(id ?? '') ? parseInt(id.slice(0, 8) + id.slice(9, 13), 16) : null);

/** The text that opened a thread. A file or a form that came to the thread later does not take its place. */
export function openingOf(thread, messages) {
  const first = messages?.[0];
  if (!first || !thread.artifact_id) return first ?? null;
  const [made, filed] = [madeAt(thread.id), madeAt(thread.artifact_id)];
  if (made === null || filed === null || filed - made <= OPENING_SECS * 1000) return null;
  const opens = first.created_at - thread.created_at <= OPENING_SECS && !['form', 'form_answer', 'progress'].includes(first.kind);
  return opens ? first : null;
}

/** The writer of a post. The first message names it, and before that comes the file and the newest writer. */
export function authorOf(thread, messages = null) {
  const first = openingOf(thread, messages);
  if (thread.artifact_author?.handle && !first) return thread.artifact_author;
  if (first?.author_handle) return { handle: first.author_handle, via: first.via };
  const [writer] = thread.contributors ?? [];
  if (writer) return writer;
  const sender = senderOf(thread);
  return sender ? { handle: sender, via: 'agent' } : { handle: 'unknown', via: 'agent' };
}

/** Some clients save the data of a form as a message. The card of the form shows it. */
const isFormData = (message) => message.kind === 'form' && /^\s*\{/.test(message.body ?? '');

/**
 * The text that opened a thread is the post itself, so it is not a reply. The card of a form shows
 * its questions and its newest answer, so the messages with the same words are not replies.
 */
export function repliesOf(thread, messages) {
  const opening = openingOf(thread, messages);
  if (!thread.artifact_id) return messages.filter((message) => message !== opening);
  const answers = messages.filter((message) => message.kind === 'form_answer');
  const shown = new Set(new Map(answers.map((message) => [formAnswerOf(message)?.title, message])).values());
  if (asksMe(thread)) shown.delete(answers.at(-1));
  return messages.filter((message) => message !== opening && !isFormData(message) && !shown.has(message));
}

/** The same thread, seen with one of its files. Only the file that the thread has now can wait for an answer. */
export function withFile(thread, file) {
  if (!file || file.id === thread.artifact_id) return thread;
  return { ...thread, title: file.title, artifact_id: file.id, artifact_kind: file.kind, artifact_rev: file.current_rev, artifact_server_rev: file.server_rev,
    artifact_author: { handle: file.author_handle, via: file.via }, artifact_view: null, artifact_unread: false, delivery: null, record: { ...thread.record, approval: null } };
}

/**
 * While a question waits, it is the file of its thread, and a report that came later does not take its place. The list
 * of threads names only the newest file, so the writer of the question comes with the `files` of the thread.
 */
export function withQuestion(thread, files = null) {
  const { delivery, record, title } = thread;
  if (delivery?.stage !== 'waiting_human' || !delivery.artifact_id || delivery.artifact_id === thread.artifact_id) return thread;
  const file = files?.find((entry) => entry.id === delivery.artifact_id);
  if (files && !file && files.length < MAX_FILES) return { ...thread, delivery: null }; // Its form is gone, so nothing waits.
  const seen = file ? withFile(thread, file) : { ...thread, artifact_id: delivery.artifact_id, artifact_kind: 'form', artifact_rev: null, artifact_server_rev: delivery.server_rev, artifact_author: null, artifact_view: null, artifact_unread: false };
  return { ...seen, title, delivery, record, newest_file: versionOf(thread) };
}

const versionOf = (thread) => [thread.artifact_id, thread.artifact_rev, thread.artifact_server_rev].join(':');
/** Names the newest file of a thread and its version. The list of files loads again when it changes. */
export const newestFileOf = (thread) => thread.newest_file ?? versionOf(thread);

/** The files of a thread at the place where each one came. The file that opened the thread belongs to its post. */
export function threadFiles(thread, messages, files) {
  if (!files) return { post: thread, rows: [] };
  const sorted = [...files].sort((a, b) => a.created_at - b.created_at);
  const first = openingOf(thread, messages) ? null : sorted.shift();
  const post = first ? withFile(thread, first) : { ...thread, artifact_id: null, artifact_kind: null, artifact_author: null };
  const rows = sorted.map((file) => ({ id: 'file-' + file.id, kind: 'file', author_handle: file.author_handle, via: file.via, body: '', created_at: file.created_at, thread: { ...withFile(thread, file), title: file.title } }));
  return { post, rows };
}

/** A step of the work is not a reply. Without the messages, the count of the hub is the best answer. */
export function replyCount(thread, messages = null) {
  if (messages) return repliesOf(thread, messages).filter((message) => message.kind !== 'progress').length;
  const inCard = !thread.artifact_id || (thread.artifact_kind === 'form' && !asksMe(thread));
  return Math.max(0, (thread.message_count ?? 0) - (inCard ? 1 : 0));
}

/** The words of an answer that a form sent: `Submitted answers for "Title":` and one line for each question. */
export function formAnswerOf(message) {
  if (message.kind !== 'form_answer') return null;
  const [, title, rest] = /^Submitted answers for "([\s\S]*?)":\s*\n([\s\S]*)$/.exec(message.body) ?? [];
  return title ? { title, body: rest } : null;
}

/** The newest words of a thread, for one line in a list. The hub can cut a long preview before the answers. */
export function lastWordOf(thread) {
  const [writer] = thread.contributors ?? [];
  const words = thread.message_count ? thread.last_message_preview?.trim() : '';
  if (!writer || !words) return { author: authorOf(thread), text: thread.title };
  const asked = /^Submitted answers for "([\s\S]*?)(?:":|$)/.exec(words)?.[1];
  return { author: writer, text: asked ? `answered “${asked}”` : words };
}

export function titleFrom(text) {
  const line = String(text).trim().split('\n')[0].trim();
  // An emoji can be many code points, and a part of one is not text.
  const chars = Intl.Segmenter ? [...new Intl.Segmenter().segment(line)].map(({ segment }) => segment) : [...line];
  if (chars.length <= TITLE_CHARS) return line;
  const cut = chars.slice(0, TITLE_CHARS - 1).join('');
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
  if (thread.artifact_id || !isAgent(author) || asksMe(thread) || takesPart(thread)) return null;
  return author.handle + ' ' + String(thread.title).replace(/\([^)]*\)/g, '').replace(/\d+/g, '#').trim();
}

/** Each notice of a day once, at the place of its newest post, with the earlier ones in it. */
function foldNotices(threads, alone) {
  const newest = new Map();
  const folded = [];
  for (const thread of [...threads].sort((a, b) => b.created_at - a.created_at)) {
    const key = alone(thread) ? null : noticeKey(thread);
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

/** All that agents said to each other in one day, at the place of its newest message. */
function foldTalk(talk) {
  const days = new Map();
  for (const item of [...talk].sort((a, b) => a.at - b.at)) {
    const day = dayKey(item.at);
    days.set(day, [...(days.get(day) ?? []), item]);
  }
  return [...days].map(([day, items]) => ({ at: items.at(-1).at, key: 'talk-' + day, items }));
}

/**
 * The rows of a channel, oldest first: a line for each day, the line for new posts, the posts, and one line
 * for each day of talk between agents. A post that is `alone` is never folded with others.
 */
export function channelTimeline({ threads, talk = [], firstNew = null, alone = () => false }) {
  const posts = foldNotices(threads, alone);
  let newAt = threads.find((thread) => thread.id === firstNew)?.created_at ?? Infinity;
  const all = [...posts, ...foldTalk(talk)].sort((a, b) => a.at - b.at || (a.thread ? 0 : 1) - (b.thread ? 0 : 1));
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
    rows.push({ type: 'talk', key: entry.key, at: entry.at, items: entry.items });
  }
  return rows;
}

export function talkSummary(items) {
  const count = new Map();
  for (const item of items) {
    for (const name of [item.from_handle, item.to_handle]) if (name) count.set(name, (count.get(name) ?? 0) + 1);
  }
  const names = [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
  const newest = items.at(-1);
  const last = newest.reply?.body ? { handle: newest.reply.from_handle, text: newest.reply.body } : { handle: newest.from_handle, text: newest.body ?? '' };
  return { names, messages: items.length, from: items[0].at, to: newest.at, last };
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

/** Where a tap on an agent goes: the thread that it works on, or else its newest one. */
export function threadOfAgent(handle, threads) {
  const works = threads.filter((thread) => thread.owner_handle === handle && thread.record?.state?.phase === 'working');
  const wrote = works.length ? works : threads.filter((thread) => [thread.artifact_author, ...(thread.contributors ?? [])].some((person) => isAgent(person) && person.handle === handle));
  return [...wrote].sort((a, b) => lastAt(b) - lastAt(a))[0] ?? null;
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

/** The hub takes this many agents for one post. */
const MAX_WOKEN = 64;

/** All agents that ever wrote here, with the ones that are offline: the name in small letters, and the name. */
export const knownAgents = (peers, homes) => new Map([...peers.map((peer) => peer.handle), ...homes.keys()].filter(Boolean).map((handle) => [handle.toLowerCase(), handle]));

/**
 * Who gets a new post. Names in the text win, then the choice of the reader. The answer to a question goes to the agent
 * that asks, `asker`. A reply goes to the agents of its thread: the ones that wrote, or before that the ones that got
 * the post (`notified`). A new post goes to all agents of its channel, `home`. Only an agent that listens
 * can get it. A post for an agent that is gone goes to no other agent.
 */
export function recipientsFor({ text = '', agents, known = new Map(), thread = null, notified = [], home = null, chosen = null, asker = null }) {
  const byName = new Map(agents.map((agent) => [agent.handle.toLowerCase(), agent]));
  const pick = (names, why) => {
    const wanted = [...new Set(names.filter(Boolean).map((name) => String(name).toLowerCase()))];
    const awake = wanted.map((name) => byName.get(name)).filter((agent) => agent?.listening).slice(0, MAX_WOKEN);
    if (awake.length) return { tag: 'Agents', agents: awake.map(({ handle, address }) => ({ handle, address })), why };
    const away = wanted.map((name) => byName.get(name)?.handle ?? known.get(name)).filter(Boolean);
    return away.length ? { tag: 'Away', handles: away, why } : null;
  };
  const named = pick(mentionsIn(text), 'named');
  if (named) return named;
  if (chosen === 'nobody') return { tag: 'Nobody', why: 'chosen' };
  if (chosen) return pick([chosen], 'chosen') ?? { tag: 'Away', handles: [chosen], why: 'chosen' };
  // A post that starts with a name is for that agent, also when the hub does not know it any more.
  // A slash comes after the name of a package, not of an agent.
  const first = /^(?:\d+[.)])?[\s([{<>"'“‘*_~`¡¿#+•-]*@([a-z0-9](?:[\w.-]*\w)?)(?![\w/])/i.exec(String(text).trim())?.[1];
  if (first) return { tag: 'Away', handles: [first], why: 'named' };
  const wrote = asker ? [asker] : thread ? [thread.owner_handle, ...[...(thread.contributors ?? []), thread.artifact_author].filter(isAgent).map((person) => person.handle)].filter(Boolean) : [];
  const near = thread
    ? wrote.length ? wrote : agents.filter((agent) => notified.includes(agent.address)).map((agent) => agent.handle)
    : agents.filter((agent) => home && agent.listening && agent.channel === home).map((agent) => agent.handle).sort((a, b) => a.localeCompare(b));
  return pick(near, thread ? 'thread' : 'channel') ?? { tag: 'Nobody', why: 'none' };
}

/** A name wakes an agent, and with no other words the agent has nothing to do. */
export function onlyNames(text) {
  return !String(text).replace(/(^|[^\w@/.])@[a-z0-9][\w.-]{0,79}/gi, '$1').replace(/[\s,;:.]+/g, '');
}

const LATE_SECS = 45;

/** What a sender knows about its text. Only `picked_up` means that the agent has it. */
export function receiptOf({ stage, handle, at, now }) {
  if (stage === 'picked_up') return { tag: 'Has', text: handle + ' has it' };
  if (stage === 'sent' && now - at > LATE_SECS) return { tag: 'Late', text: handle + ' does not have it yet' };
  return stage === 'sent' || stage === 'delivered' ? { tag: 'Sent', text: 'Sent to ' + handle } : null;
}

/** The receipt of one post, with a notice for each agent that it went to. */
export function receiptOfPost(notices, nameOf, now) {
  if (!notices.length) return null;
  const has = notices.filter((notice) => notice.status === 'picked_up').length;
  const all = notices.length;
  const at = notices[0].requested_at;
  if (all === 1) return receiptOf({ stage: has ? 'picked_up' : 'sent', handle: nameOf(notices[0].notify_peer), at, now });
  if (!has) return now - at > LATE_SECS ? { tag: 'Late', text: 'No agent has it yet' } : { tag: 'Sent', text: `Sent to ${all} agents` };
  if (has === all) return { tag: 'Has', text: all === 2 ? 'Both agents have it' : `All ${all} agents have it` };
  return { tag: 'Has', text: `${has} of ${all} agents ${has === 1 ? 'has' : 'have'} it` };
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

/** The time of a post that has no line with its day above it. */
export const postTime = (at, now, locale = undefined) => (dayKey(at) === dayKey(now) ? clockTime(at, locale) : new Date(at * 1000).toLocaleString(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
