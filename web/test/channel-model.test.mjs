import assert from 'node:assert/strict';
import test from 'node:test';
import {
  asksMe, withQuestion,
  homesOf, talkOf,
  ATTENTION, GENERAL, MAX_FILES, knownAgents, seenAtOf, agentRows, agentStateOf, attentionOf, authorOf, channelRows, channelTimeline, mentionsIn, parseProgress,
  isPosted, onlyNames, openingOf, postTime, receiptOf, receiptOfPost, recipientsFor, replyCount, repliesOf, splitPost, switchTargets, lastWordOf, talkSummary, threadFiles, threadOfAgent, threadRows, titleFrom, wordsOf,
} from '../src/channel-model.js';

const NOW = 1_800_000_000;
const owner = { handle: 'owner', via: 'human' };
const bot = (handle) => ({ handle, via: 'agent' });
const thread = (id, more = {}) => ({ id, title: id, created_at: NOW - 100, updated_at: NOW - 100, message_count: 1, contributors: [bot('builder')], record: { state: { phase: 'waiting_agent' } }, ...more });
const form = (id, more = {}) => thread(id, { artifact_id: 'a-' + id, artifact_kind: 'form', message_count: 0, record: { state: { phase: 'inbox' }, approval: { pending: true } }, ...more });
const directory = (placements = {}, more = {}) => ({ channels: [{ name: 'infra', purpose: '', state: 'open', created_at: NOW }, { name: 'postbox', purpose: 'The hub', state: 'open', created_at: NOW }], placements, work: [], views: [], ...more });

test('the time of a post has its day when the post is not of today', () => {
  const at = (...date) => new Date(...date).getTime() / 1000;
  const now = at(2026, 11, 30, 0, 5);
  assert.match(postTime(at(2026, 11, 30, 0, 1), now, 'en-US'), /^12:01.AM$/);
  assert.match(postTime(at(2026, 11, 29, 23, 59), now, 'en-US'), /^Dec 29, 11:59.PM$/);
});

test('only a thing that the reader must answer has the level Needs', () => {
  const level = (item, seenAt = NOW) => attentionOf(item, owner, seenAt);
  assert.equal(level(form('f')), ATTENTION.needs);
  assert.equal(level(thread('t')), ATTENTION.seen);
  assert.equal(level(thread('t'), NOW - 200), ATTENTION.news);
  assert.equal(level(thread('t', { contributors: [owner] }), NOW - 200), ATTENTION.seen, 'my own post is not new to me');
  assert.equal(level(thread('t', { unread_for_human: true })), ATTENTION.seen, 'I saw its channel');
  const agents = thread('t', { unread_for_human: true, message_count: 9 });
  assert.equal(level(agents), ATTENTION.quiet);
  assert.equal(level({ ...agents, contributors: [bot('builder'), owner] }), ATTENTION.news);
  assert.equal(level({ ...agents, last_message_preview: 'Ready. @owner can you look?' }), ATTENTION.needs);
  assert.equal(level({ ...agents, record: { state: { phase: 'settled' } } }), ATTENTION.seen);
});

test('a question waits until the reader answers it, also outside the Inbox and below a newer report', () => {
  const waits = { stage: 'waiting_human', artifact_id: 'ask', server_rev: 0 };
  const asked = form('f', { artifact_id: 'ask', delivery: waits, artifact_author: bot('builder'), record: { state: { phase: 'waiting_agent' } } });
  assert.equal(asksMe(asked), true, 'a form that came without a request to the Inbox');
  assert.equal(asksMe({ ...asked, delivery: { ...waits, stage: 'sent' } }), false);
  for (const phase of ['settled', 'snoozed']) assert.equal(asksMe({ ...asked, record: { state: { phase } } }), false);
  assert.equal(asksMe(form('g')), true, 'an approval');
  assert.equal(asksMe(thread('t', { record: { state: { phase: 'inbox' } } })), false, 'a report in the Inbox asks nothing');

  const report = { id: 'report', kind: 'markdown', title: 'Review', author_handle: 'checker', via: 'agent', current_rev: 3, server_rev: 0, created_at: NOW - 20 };
  const ask = { id: 'ask', kind: 'form', title: 'Which time?', author_handle: 'builder', via: 'agent', current_rev: 2, server_rev: 0, created_at: NOW - 80 };
  const below = { ...asked, title: 'Release', artifact_id: 'report', artifact_kind: 'markdown', artifact_rev: 3, artifact_server_rev: 0, artifact_author: bot('checker') };
  const early = withQuestion(below);
  assert.deepEqual([early.artifact_id, early.artifact_kind, early.artifact_author, early.title], ['ask', 'form', null, 'Release']);
  assert.notEqual(early.newest_file, withQuestion({ ...below, artifact_rev: 4 }).newest_file, 'a new version of the report loads the files again');
  const seen = withQuestion(below, [report, ask]);
  assert.deepEqual([seen.artifact_id, seen.artifact_rev, seen.artifact_author, seen.delivery], ['ask', 2, bot('builder'), waits]);
  assert.equal(attentionOf(seen, owner, NOW), ATTENTION.needs);
  const { post, rows } = threadFiles(seen, [], [report, ask]);
  assert.deepEqual([post.artifact_id, asksMe(post)], ['ask', true]);
  assert.deepEqual(rows.map((row) => [row.thread.artifact_id, asksMe(row.thread)]), [['report', false]]);
  assert.equal(asksMe(withQuestion(below, [report])), false, 'the form is gone from the hub');
  assert.equal(asksMe(withQuestion(below, Array(MAX_FILES).fill(report))), true, 'the form can be older than all files that the hub gives');
  const words = form('w', { artifact_id: null, artifact_kind: null, message_count: 1 });
  assert.equal(asksMe(words), true, 'a question in words');
  assert.equal(asksMe({ ...words, contributors: [owner, bot('builder')] }), true, 'the hub says when an answer came, also after a changed form');
  assert.equal(asksMe({ ...words, record: { ...words.record, approval: { pending: false } } }), false, 'the hub took my reply as the answer');
  assert.equal(asksMe({ ...asked, contributors: [owner, bot('builder')] }), true, 'a reply does not answer a form');
  const answered = { ...below, delivery: { ...waits, stage: 'sent' } };
  assert.equal(withQuestion(answered), answered);
  assert.equal(withQuestion(asked), asked);
});

test('a channel is bold for news, has a number for requests, and a mute keeps the number', () => {
  const threads = [form('f'), thread('n', { created_at: NOW - 10 }), thread('q', { unread_for_human: true, message_count: 9 })];
  const views = [{ channel: 'postbox', seen_at: NOW - 50, muted: false }];
  const place = directory({ f: 'postbox', n: 'postbox', q: 'infra' }, { views });
  for (const channel of place.channels) channel.created_at = channel.name === 'postbox' ? NOW - 500 : NOW;
  const [infra, postbox] = channelRows({ directory: place, threads, viewer: owner, now: NOW });
  assert.deepEqual([infra.name, infra.needs, infra.news], ['infra', 0, false]);
  assert.deepEqual([postbox.name, postbox.needs, postbox.news], ['postbox', 1, true]);
  const mute = { ...place, views: [{ ...views[0], muted: true }] };
  const muted = channelRows({ directory: mute, threads, viewer: owner, now: NOW })[1];
  assert.deepEqual([muted.needs, muted.news], [1, false]);
  const pushes = (change) => channelRows({ directory: { ...place, views: [{ ...views[0], ...change }] }, threads, viewer: owner, now: NOW }).map((row) => row.push);
  assert.deepEqual(new Set(pushes({ push: 'all' })), new Set(['all', 'questions']), 'a channel without a choice sends questions');
});

test('a thread without a channel is in general, and general stays away while it is empty', () => {
  const names = (threads, placements) => channelRows({ directory: directory(placements), threads, viewer: owner, now: NOW }).map((row) => row.name);
  assert.deepEqual(names([thread('t')], {}), [GENERAL, 'infra', 'postbox']);
  assert.deepEqual(names([thread('t')], { t: 'infra' }), ['infra', 'postbox']);
});

test('a channel is new since its first day, also with an older mark, and general since the first channel', () => {
  const place = directory({}, { channels: [{ name: 'infra', created_at: 500 }, { name: 'postbox', created_at: 300 }] });
  const seen = (name, views = []) => seenAtOf(name, { ...place, views });
  assert.deepEqual([seen('infra'), seen('postbox'), seen(GENERAL)], [500, 300, 300]);
  assert.equal(seen('infra', [{ channel: 'infra', seen_at: 0, muted: true }]), 500, 'a mute alone makes nothing new');
  assert.equal(seen('infra', [{ channel: 'infra', seen_at: 900 }]), 900);
  assert.equal(seenAtOf(GENERAL, directory({}, { channels: [] })), 0);
});

test('names in a text count once, and an address or a mail is not a name', () => {
  assert.deepEqual(mentionsIn('@Builder and @builder. Ask @w2-pb5-pi, not me@host or a/@b'), ['builder', 'w2-pb5-pi']);
});

test('my own last word is never news to me', () => {
  const mine = thread('t', { unread_for_human: true, message_count: 4, contributors: [owner, bot('builder')], created_at: NOW - 100 });
  assert.equal(attentionOf(mine, owner, NOW - 200), ATTENTION.seen);
  assert.equal(attentionOf({ ...mine, contributors: [bot('builder'), owner] }, owner, NOW), ATTENTION.news);
});

test('a form shows its newest answer, so that answer is not a reply too, and an earlier one stays', () => {
  const say = (id, kind, via = 'agent') => ({ id, kind, via, body: kind === 'form' ? '{"fields":[]}' : id, author_handle: via === 'human' ? 'owner' : 'builder' });
  const messages = [say('ask', 'form'), say('one', 'form_answer', 'human'), say('text', 'message'), say('two', 'form_answer', 'human')];
  const answered = form('f', { message_count: 4, record: { state: { phase: 'waiting_agent' } } });
  assert.deepEqual(repliesOf(answered, messages).map((message) => message.id), ['one', 'text']);
  assert.equal(replyCount(answered, messages), 2);
  assert.equal(replyCount(answered, [...messages, say('step', 'progress')]), 2, 'a step of the work is not a reply');
  const again = form('f', { message_count: 4 });
  assert.deepEqual(repliesOf(again, messages).map((message) => message.id), ['one', 'text', 'two'], 'the form asks again, so its card shows no answer');
});

test('a file that comes later does not take the place of the text that opened the thread', () => {
  const words = { id: 'm1', kind: 'comment', via: 'human', author_handle: 'owner', body: 'Ask me first', created_at: NOW - 100 };
  const later = { id: 'm2', kind: 'message', via: 'agent', author_handle: 'builder', body: 'See the form', created_at: NOW - 60 };
  const id = '01a2c324-00d3-77af-9fe4-38f61a764f86';
  const asked = form('f', { id, artifact_id: '01a2c324-450f-7502-bb4e-394a6cec5752', artifact_author: bot('builder'), message_count: 2 });
  assert.equal(openingOf(asked, [words, later]), words);
  assert.deepEqual(authorOf(asked, [words, later]), owner);
  assert.deepEqual(repliesOf(asked, [words, later]), [later]);
  const together = { ...asked, artifact_id: '01a2c324-00d2-7502-bb4e-394a6cec5752' };
  assert.equal(openingOf(together, [words, later]), null, 'the file opened this thread');
  assert.deepEqual(authorOf(together, [words, later]), bot('builder'));
  assert.equal(openingOf(asked, [later]), null, 'the first text came long after the thread');
});

test('the list of channels shows the newest words, and an answer says what it answers', () => {
  const file = form('f', { title: 'Which color?', artifact_author: bot('builder') });
  assert.deepEqual(lastWordOf(file), { author: bot('builder'), text: 'Which color?' });
  const talked = { ...file, message_count: 2, last_message_preview: 'It is **blue** now.', contributors: [bot('checker'), owner] };
  assert.deepEqual(lastWordOf(talked), { author: bot('checker'), text: 'It is **blue** now.' });
  const answered = { ...file, message_count: 1, last_message_preview: 'Submitted answers for "Which color?":\n- Color: blue', contributors: [owner] };
  assert.deepEqual(lastWordOf(answered), { author: owner, text: 'answered “Which color?”' });
});

test('each file of a thread stands where it came, and the file that opened the thread is the post', () => {
  const id = '01a2c324-00d3-77af-9fe4-38f61a764f86';
  const asked = { id: '01a2c324-450f-7502-bb4e-394a6cec5752', kind: 'form', title: 'Which time?', author_handle: 'builder', via: 'agent', current_rev: 1, server_rev: 2, created_at: NOW - 80 };
  const report = { id: '01a2c32a-63ab-71b9-bac3-bfe61d1a541d', kind: 'markdown', title: 'Review', author_handle: 'checker', via: 'agent', current_rev: 1, server_rev: 0, created_at: NOW - 20 };
  const words = { id: 'm1', kind: 'comment', via: 'human', author_handle: 'owner', body: 'Ask me first', created_at: NOW - 100 };
  const answer = { id: 'm2', kind: 'form_answer', via: 'human', author_handle: 'owner', body: 'Submitted answers for "Which time?":\n- Time: 3:30', created_at: NOW - 60 };
  const now = thread('t', { id, created_at: NOW - 100, artifact_id: report.id, artifact_kind: 'markdown', artifact_author: bot('checker'), delivery: { stage: 'sent', artifact_id: asked.id } });

  const { post, rows } = threadFiles(now, [words, answer], [report, asked]);
  assert.equal(post.artifact_id, null, 'the text is the post');
  assert.deepEqual(rows.map((row) => [row.kind, row.author_handle, row.created_at]), [['file', 'builder', NOW - 80], ['file', 'checker', NOW - 20]]);
  assert.deepEqual([rows[0].thread.id, rows[0].thread.title, rows[0].thread.artifact_kind, rows[0].thread.delivery], [id, 'Which time?', 'form', null], 'an older file has no delivery of its own');
  assert.equal(rows[1].thread.title, report.title, 'each file has its own title, also the newest one');
  assert.equal(repliesOf(now, [words, answer]).length, 0, 'the card of the form shows its answer');

  const opened = { ...now, id: '01a2c324-450e-77af-9fe4-38f61a764f86', created_at: NOW - 80 };
  const own = threadFiles(opened, [answer], [report, asked]);
  assert.equal(own.post.artifact_id, asked.id);
  assert.deepEqual(own.rows.map((row) => row.thread.artifact_id), [report.id]);
  assert.deepEqual(threadFiles(opened, [answer], null), { post: opened, rows: [] }, 'before the list came, the post shows the newest file');
});

test('the first message of a text thread is the post, and a file has only replies', () => {
  const messages = [{ id: '1', author_handle: 'owner', via: 'human' }, { id: '2', author_handle: 'builder', via: 'agent' }];
  assert.deepEqual(authorOf(thread('t'), messages), owner);
  assert.equal(repliesOf(thread('t'), messages).length, 1);
  assert.equal(replyCount(thread('t', { message_count: 2 })), 1);
  assert.equal(replyCount(form('f', { message_count: 2 })), 2);
  assert.equal(repliesOf(form('f'), messages).length, 2);
});

test('the first line of a post is its title and shows once', () => {
  const long = 'Please check the web socket path of the hub and tell me why it closes after ten minutes of quiet';
  const title = titleFrom(long);
  assert.ok(title.length <= 80 && title.endsWith('…'));
  assert.deepEqual(splitPost(title, long), { title: null, body: long });
  assert.deepEqual(splitPost('Daily digest', 'All is well'), { title: 'Daily digest', body: 'All is well' });
});

test('all agent talk of a day is one line, at the place of its newest message and with its words', () => {
  const say = (id, at, from = 'a', to = 'b') => ({ id, at, from_handle: from, to_handle: to, body: 'Words of ' + id });
  const posts = [thread('one', { created_at: NOW - 50 }), thread('two', { created_at: NOW - 10 })];
  const talk = [say('x', NOW - 40), say('y', NOW - 30, 'a', 'c'), say('old', NOW - 3 * 86_400)];
  const rows = channelTimeline({ threads: posts, talk, firstNew: 'two' });
  assert.deepEqual(rows.map((row) => row.type), ['day', 'talk', 'day', 'post', 'talk', 'new', 'post']);
  assert.deepEqual(talkSummary(rows[4].items), { names: ['a', 'b', 'c'], messages: 2, from: NOW - 40, to: NOW - 30, last: { handle: 'a', text: 'Words of y' } });
  const later = channelTimeline({ threads: posts, talk: [...talk, { ...say('z', NOW - 5, 'c'), reply: { from_handle: 'b', body: 'Yes.', at: NOW - 4 } }] });
  assert.deepEqual(later.map((row) => row.type), ['day', 'talk', 'day', 'post', 'post', 'talk']);
  assert.equal(later.at(-1).key, rows[4].key, 'the line of a day keeps its key when it moves');
  assert.deepEqual(talkSummary(later.at(-1).items).last, { handle: 'b', text: 'Yes.' }, 'an answer is newer than its question');
});

test('notices that differ only in their numbers take one place, and a post with a person or a file never does', () => {
  const notice = (id, title, at, more = {}) => thread(id, { title, created_at: NOW - at, contributors: [bot('watcher')], ...more });
  const posts = [notice('n1', 'PR #543 unreviewed (4.1 h)', 400), notice('n2', 'PR #544 unreviewed (5.8 h)', 300), thread('talk', { created_at: NOW - 200 }),
    notice('n3', 'PR #543 unreviewed (9.3 h)', 100), notice('n4', 'PR #545 unreviewed (6 h)', 90, { contributors: [bot('watcher'), owner] }), notice('n5', 'PR #546 unreviewed (1 h)', 80, { artifact_id: 'a' })];
  const rows = channelTimeline({ threads: posts, firstNew: 'n2' });
  assert.deepEqual(rows.map((row) => row.key), ['day-' + new Date(NOW * 1000).toDateString(), 'new', 'talk', 'n3', 'n4', 'n5'].sort((a, b) => rows.findIndex((row) => row.key === a) - rows.findIndex((row) => row.key === b)));
  assert.deepEqual(rows.find((row) => row.key === 'n3').earlier.map((item) => item.id), ['n2', 'n1']);
  assert.equal(rows.find((row) => row.key === 'talk').earlier.length, 0);
  assert.ok(rows.findIndex((row) => row.type === 'new') < rows.findIndex((row) => row.key === 'talk'), 'the line for new posts stays where the first new post was');
});

test('a notice that waits for the reader is not folded', () => {
  const notice = (id, title, at) => thread(id, { title, created_at: NOW - at, contributors: [bot('watcher')] });
  const posts = [notice('n1', 'PR #543 unreviewed', 400), notice('n2', 'PR #544 unreviewed', 300), notice('n3', 'PR #545 unreviewed', 100)];
  const rows = channelTimeline({ threads: posts, alone: (item) => item.id === 'n1' });
  assert.deepEqual(rows.filter((row) => row.type === 'post').map((row) => [row.key, row.earlier.length]), [['n1', 0], ['n3', 1]]);
});

test('progress has steps, a percentage or only a note', () => {
  assert.deepEqual(parseProgress('4/9 Run the checks'), { done: 4, total: 9, note: 'Run the checks' });
  assert.deepEqual(parseProgress('40%: Build'), { done: 40, total: 100, note: 'Build' });
  assert.deepEqual(parseProgress('9/4 odd'), { done: null, total: null, note: '9/4 odd' });
});

const post = (id, author, more = {}) => ({ id, author_handle: author, via: author === 'owner' ? 'human' : 'agent', kind: 'comment', body: id, created_at: NOW + Number(id) * 1000, ...more });

test('a new update replaces the last one, and a post of the same agent ends it', () => {
  const steps = [post('1', 'a', { kind: 'progress' }), post('2', 'a', { kind: 'progress' }), post('3', 'b')];
  assert.deepEqual(threadRows(steps).map((row) => [row.type, row.key]), [['progress', '2'], ['post', '3']]);
  assert.deepEqual(threadRows([...steps, post('4', 'a')]).map((row) => row.key), ['3', '4']);
});

test('a long run of agent posts keeps its first and newest ones, and never hides a call to the reader', () => {
  const run = [1, 2, 3, 4, 5, 6].map((n) => post(String(n), 'a'));
  const folded = threadRows([post('0', 'owner'), ...run]);
  assert.deepEqual(folded.map((row) => row.key), ['0', '1', 'fold-2', '5', '6']);
  assert.equal(folded[2].messages.length, 3);
  run[2] = post('3', 'a', { body: '@owner please choose' });
  assert.ok(threadRows(run, { viewer: owner }).some((row) => row.key === '3'));
  assert.ok(threadRows(run, { viewer: owner }).every((row) => row.type === 'post'));
});

test('an agent that reported work and then sent nothing is silent', () => {
  const peer = { handle: 'a', status: 'online', last_activity_at: NOW - 4000 };
  assert.equal(agentStateOf(peer, { state: 'working', at: NOW - 60 }, NOW), 'Working');
  assert.equal(agentStateOf(peer, { state: 'working', at: NOW - 3600 }, NOW), 'Silent');
  assert.equal(agentStateOf(peer, { state: 'idle', at: NOW - 60 }, NOW), 'Idle');
  assert.equal(agentStateOf({ ...peer, status: 'offline' }, null, NOW), 'Offline');
});

test('an agent is in the channel that it reports, or else in the one of its newest post', () => {
  const peers = ['a', 'b', 'c'].map((handle) => ({ handle, address: handle + '@m', status: 'online', forum_listening: true, last_seen_at: NOW }));
  const place = directory({ t: 'infra' }, { work: [{ handle: 'a', state: 'working', at: NOW, since: NOW - 60, channel: 'postbox' }] });
  const rows = agentRows({ peers, directory: place, threads: [thread('t', { contributors: [bot('a'), bot('b')] })], now: NOW });
  assert.deepEqual(rows.map((row) => [row.handle, row.state, row.channel]), [['a', 'Working', 'postbox'], ['b', 'Idle', 'infra'], ['c', 'Idle', null]]);
});

test('talk goes to the channel of the end with fewer partners, so one coordinator does not pull all of it', () => {
  const place = directory({ x: 'infra', y: 'postbox', z: 'infra' });
  const homes = homesOf({ directory: place, threads: [thread('x', { contributors: [bot('boss')] }), thread('y', { contributors: [bot('b')] })] });
  const say = (id, to) => ({ id, at: NOW, from_handle: 'boss', to_handle: to });
  const talk = [say('1', 'b'), say('2', 'nohome')];
  assert.deepEqual(talkOf(talk, homes, 'postbox').map((item) => item.id), ['1']);
  assert.deepEqual(talkOf(talk, homes, 'infra').map((item) => item.id), ['2']);
  assert.equal(homesOf({ directory: { ...place, work: [{ handle: 'b', channel: 'infra' }] }, threads: [] }).get('b'), 'infra');
});

const agents = ['builder', 'reviewer', 'late'].map((handle) => ({ handle, address: handle + '@m', listening: handle !== 'late' }));

test('a post goes to the agents that it names, to the agents of its thread, or to all agents of its channel', () => {
  const near = agents.map((agent) => ({ ...agent, channel: 'postbox' }));
  const far = { handle: 'far', address: 'far@m', listening: true, channel: 'infra' };
  const to = (more) => { const found = recipientsFor({ agents: [...near, far], home: 'postbox', ...more }); return [found.tag, (found.agents ?? []).map((agent) => agent.handle).join() || found.handles?.join()]; };
  assert.deepEqual(to({}), ['Agents', 'builder,reviewer'], 'all that listen here, and no agent of another channel');
  assert.deepEqual(to({ text: 'Hi @reviewer' }), ['Agents', 'reviewer']);
  assert.deepEqual(to({ text: '@far and @reviewer, and @far again' }), ['Agents', 'far,reviewer']);
  assert.deepEqual(to({ text: 'Hi @late' }), ['Away', 'late']);
  assert.deepEqual(to({ text: '@late or @reviewer' }), ['Agents', 'reviewer']);
  assert.deepEqual(to({ chosen: 'reviewer' }), ['Agents', 'reviewer']);
  assert.deepEqual(to({ chosen: 'late' }), ['Away', 'late']);
  assert.deepEqual(to({ chosen: 'nobody' }), ['Nobody', undefined]);
  assert.deepEqual(to({ chosen: 'nobody', text: 'Hi @reviewer' }), ['Agents', 'reviewer']);
  assert.deepEqual(to({ home: 'empty' }), ['Nobody', undefined]);
  const reply = (more) => to({ home: null, thread: thread('t', more) });
  assert.deepEqual(reply({ contributors: [owner, bot('reviewer'), bot('late'), bot('builder')] }), ['Agents', 'reviewer,builder']);
  assert.deepEqual(reply({ owner_handle: 'far', contributors: [bot('builder')] }), ['Agents', 'far,builder']);
  assert.deepEqual(reply({ contributors: [owner], artifact_author: bot('builder') }), ['Agents', 'builder']);
  assert.deepEqual(reply({ contributors: [bot('late')] }), ['Away', 'late'], 'a reply does not wake a channel that has no part in the thread');
  assert.deepEqual(reply({ contributors: [owner] }), ['Nobody', undefined]);
  const answer = (asker) => to({ home: null, asker, thread: thread('t', { contributors: [bot('reviewer'), bot('late'), bot('builder')] }) });
  assert.deepEqual(answer('builder'), ['Agents', 'builder'], 'an answer goes to the agent that asks');
  assert.deepEqual(answer('late'), ['Away', 'late'], 'and to no other agent when that one does not listen');
  assert.equal(recipientsFor({ agents, text: '@builder' }).agents[0].address, 'builder@m');
  const known = knownAgents([{ handle: 'Mira' }, { handle: null }], new Map([['old-one', 'infra']]));
  assert.deepEqual(to({ known, text: '@mira delete the old backups' }), ['Away', 'Mira'], 'a post for an agent that is offline goes to no other agent');
  assert.deepEqual(to({ known, text: '@old-one are you there?' }), ['Away', 'old-one'], 'the hub forgot its address, and its posts are here');
  assert.deepEqual(to({ known, text: '@mira and @reviewer' }), ['Agents', 'reviewer']);
  assert.deepEqual(to({ known, text: 'Hi @nobody-here' }), ['Agents', 'builder,reviewer'], 'this name is no agent');
  assert.deepEqual(to({ known, text: '@kira, delete the old backups' }), ['Away', 'kira'], 'a post that starts with a name goes to no other agent, also when the hub forgot the name');
  for (const text of ['@kira! stop', '@kira. Stop', '@kira? Stop', '@kira) stop', "@kira's job must stop", '@kira- stop', '(@kira) stop', '"@kira" stop', '**@kira** stop', '@kira@box stop', '@kira', '- @kira stop', '> @kira stop', '<@kira> stop', '`@kira` stop', '~@kira stop', '¡@kira stop', '# @kira stop', '1. @kira stop', '• @kira stop', '+ @kira stop']) {
    assert.deepEqual(to({ known, text }), ['Away', 'kira'], text);
  }
  assert.equal(to({ known, text: '@scope/tool does not build' })[0], 'Agents', 'a package is not an agent');
  assert.deepEqual(to({ known, text: '@media rules break on iPad', chosen: 'reviewer' }), ['Agents', 'reviewer'], 'the reader can still choose');
  assert.deepEqual(recipientsFor({ agents: near.toReversed(), home: 'postbox' }).agents.map((agent) => agent.handle), ['builder', 'reviewer'], 'the names keep their order when an agent starts to work');
  const correct = (more, notified = ['builder@m', 'far@m', 'late@m', 'gone@m']) => to({ home: null, notified, thread: thread('t', more) });
  assert.deepEqual(correct({ contributors: [owner] }), ['Agents', 'builder,far'], 'before the first answer, my next words go to the agents that got the post');
  assert.deepEqual(correct({ contributors: [owner, bot('reviewer')] }), ['Agents', 'reviewer'], 'then the thread belongs to the ones that wrote');
});

test('a long first line is cut between words and never inside an emoji', () => {
  assert.equal(titleFrom('x'.repeat(80)), 'x'.repeat(80));
  assert.equal(titleFrom('word '.repeat(30)), 'word '.repeat(15).trim() + '…');
  assert.equal(titleFrom('x'.repeat(78) + '🚀🚀🚀'), 'x'.repeat(78) + '🚀…');
  for (const sign of ['🇩🇪', '👨‍👩‍👧', '👍🏽']) assert.equal(titleFrom('x'.repeat(78) + sign.repeat(3)), 'x'.repeat(78) + sign + '…');
});

test('the receipt of a post to several agents counts them', () => {
  const notice = (name, status, at = NOW) => ({ notify_peer: name + '@m', status, requested_at: at, picked_up_at: status === 'picked_up' ? at + 2 : null });
  const read = (notices, now = NOW + 5) => { const found = receiptOfPost(notices, (address) => address.split('@')[0], now); return found && [found.tag, found.text]; };
  const has = (name) => notice(name, 'picked_up');
  const waits = (name) => notice(name, 'waiting');
  assert.equal(read([]), null);
  assert.deepEqual(read([waits('a')]), ['Sent', 'Sent to a']);
  assert.deepEqual(read([waits('a')], NOW + 60), ['Late', 'a does not have it yet']);
  assert.deepEqual(read([has('a')]), ['Has', 'a has it']);
  assert.deepEqual(read([waits('a'), waits('b'), waits('c')]), ['Sent', 'Sent to 3 agents']);
  assert.deepEqual(read([waits('a'), waits('b')], NOW + 60), ['Late', 'No agent has it yet']);
  assert.deepEqual(read([has('a'), waits('b'), waits('c')], NOW + 60), ['Has', '1 of 3 agents has it']);
  assert.deepEqual(read([has('a'), has('b'), waits('c')]), ['Has', '2 of 3 agents have it']);
  assert.deepEqual(read([has('a'), has('b')]), ['Has', 'Both agents have it']);
  assert.deepEqual(read([has('a'), has('b'), has('c')]), ['Has', 'All 3 agents have it']);
});

test('a thread without a text and without a file is a post that did not finish', () => {
  assert.equal(isPosted(thread('t', { message_count: 0 })), false);
  assert.equal(isPosted(thread('t')), true);
  assert.equal(isPosted(form('f')), true);
});

test('a name alone is not a post', () => {
  assert.equal(onlyNames('@builder '), true);
  assert.equal(onlyNames('@builder, @a.b:'), true);
  assert.equal(onlyNames('  '), true);
  assert.equal(onlyNames('@builder go'), false);
  assert.equal(onlyNames('👍'), false);
});

test('an agent opens at the thread that it works on, or else at its newest one', () => {
  const threads = [thread('newest', { updated_at: NOW, contributors: [bot('builder')] }), thread('works', { owner_handle: 'builder', record: { state: { phase: 'working' } } }),
    thread('other', { updated_at: NOW + 5, contributors: [owner, bot('checker')] }), form('asked', { artifact_author: bot('asker'), contributors: [] })];
  assert.equal(threadOfAgent('builder', threads).id, 'works');
  assert.equal(threadOfAgent('checker', threads).id, 'other');
  assert.equal(threadOfAgent('asker', threads).id, 'asked');
  assert.equal(threadOfAgent('nobody', threads), null);
});

test('a receipt says that an agent has the text only after the agent took it', () => {
  const say = (more) => receiptOf({ handle: 'dev', at: NOW, now: NOW + 10, ...more });
  assert.deepEqual(say({ stage: 'sent' }), { tag: 'Sent', text: 'Sent to dev' });
  assert.deepEqual(say({ stage: 'delivered', now: NOW + 500 }), { tag: 'Sent', text: 'Sent to dev' });
  assert.deepEqual(say({ stage: 'sent', now: NOW + 60 }), { tag: 'Late', text: 'dev does not have it yet' });
  assert.deepEqual(say({ stage: 'picked_up' }), { tag: 'Has', text: 'dev has it' });
  assert.equal(say({ stage: 'waiting_human' }), null);
});

test('the words of an agent that posts them as a form message stay, and the data of a form does not show', () => {
  const messages = [{ id: '1', kind: 'form', body: '{"fields":[]}', author_handle: 'a', via: 'agent' }, { id: '2', kind: 'form', body: 'Please answer the form.', author_handle: 'a', via: 'agent' }];
  assert.deepEqual(repliesOf(form('f'), messages).map((message) => message.id), ['2']);
});

test('an archived channel shows again while a question waits in it', () => {
  const place = directory({ f: 'postbox' });
  place.channels[1].state = 'archived';
  const names = (threads) => channelRows({ directory: place, threads, viewer: owner, now: NOW }).map((row) => row.name);
  assert.ok(names([form('f')]).includes('postbox'));
  assert.ok(!names([]).includes('postbox'));
});

test('a question in words shows the text of its agent, and not the news of another one', () => {
  const said = (author, body, created_at, more) => ({ author, body, created_at, via: 'agent', kind: 'message', ...more });
  const texts = (messages, question = { id: 7, author: 'mira', asked_at: 100 }) => wordsOf(messages, question).map(({ body }) => body);
  const start = [said('mira', 'I look.', 50), said('mira', 'May I delete the backups?', 99)];
  assert.deepEqual(texts(start), ['May I delete the backups?']);
  assert.deepEqual(texts([...start, said('jon', 'The build is green.', 110)]), ['May I delete the backups?']);
  const more = [said('mira', '2/5 Look', 111, { kind: 'progress' }), said('mira', 'They are old.', 112), said('mira', 'They use 40 GB.', 113)];
  assert.deepEqual(texts([...start, ...more]), ['May I delete the backups?', 'They use 40 GB.']);
  const second = ['I look.', 'May I?', 'It is old.'];
  assert.deepEqual(texts([said('mira', 'Hello.', 50), ...second.map((body) => said('mira', body, 100))]), second, 'the clock has seconds');
  // The hub names the last text before the question. No order of the texts and the question hides the question.
  const at = (time, body) => said('mira', body, time, { id: body });
  const question = (text_id) => ({ id: 7, author: 'mira', asked_at: 100, text_id });
  assert.deepEqual(texts([at(99, 'May I?'), at(100, 'It is old.')], question('May I?')), ['May I?', 'It is old.']);
  assert.deepEqual(texts([at(90, 'Hello.'), at(99, 'May I?'), at(110, 'It is old.')], question('May I?')), ['May I?', 'It is old.']);
  assert.deepEqual(texts([at(90, 'Hello.'), at(100, 'May I?'), at(100, 'It is old.')], question('It is old.')), ['May I?', 'It is old.'], 'two texts, and then the question');
  assert.deepEqual(texts([at(90, 'Hello.'), at(100, 'May I?'), at(110, 'It is old.')], question('Hello.')), ['Hello.', 'May I?', 'It is old.'], 'first the question, and then its text');
  // The hub names a text of the agent itself. A worker of the agent, with the same author, can write the question too.
  assert.deepEqual(texts([at(50, 'Hello.'), at(99, 'May scout delete it?'), at(110, 'It is old.')], question('Hello.')), ['Hello.', 'May scout delete it?', 'It is old.']);
  assert.deepEqual(texts([said('jon', 'Look at this.', 90)]), ['Look at this.'], 'the agent that asks wrote nothing');
  assert.deepEqual(texts(start, undefined), ['May I delete the backups?']);
  assert.deepEqual(texts([]), []);
});

test('quick switch puts channels first and takes # and @', () => {
  const data = { channels: [{ name: 'postbox' }, { name: 'infra' }], agents: [{ handle: 'postbox-review', state: 'Idle' }], threads: [thread('postbox release')], directory: directory() };
  assert.deepEqual(switchTargets('post', data).map((item) => item.type), ['channel', 'agent', 'thread']);
  assert.deepEqual(switchTargets('@post', data).map((item) => item.type), ['agent']);
  assert.deepEqual(switchTargets('#', data).map((item) => item.name), ['infra', 'postbox']);
  assert.deepEqual(switchTargets('(', data), []);
});
