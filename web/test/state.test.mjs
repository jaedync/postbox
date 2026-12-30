import test from "node:test";
import assert from "node:assert/strict";

import {

  AGENTS_MODES,
  BUCKETS,
  DEFAULT_LIST_WIDTH,
  MAIL_FILTERS,
  MAX_LIST_WIDTH,
  MIN_LIST_WIDTH,
  THEMES,
  activeThreadOf,
  bucketCounts,
  bucketOfThread,
  clampListWidth,
  createInitialState,
  createLiveRefresh,
  timelineOf,
  transitionLiveRefresh,
  formatDeliveryStatus,
  heldThreadId,
  isBulkSelecting,
  isReadOnlyArtifact,
  mailFilterCounts,
  mailFilterOfThread,
  isSignedOut,
  mapKeyToAction,
  parseDeepLinkLocation,
  hasArtifactQuery,
  chosenThreadId,
  mayActOn,
  advanceToken,
  parseHashDeepLink,
  parseMailHash,
  reduce,
  senderOf,
  syncDisplayOf,
  transitionAfterSend,
  visibleThreads,
} from "../src/state.js";
import { createKeyGuard } from "../src/tap-guard.js";
import { filterPaletteEntries, fuzzyScore } from "../src/palette.js";

test("the sender of a thread is an agent that wrote, not one that only read it", () => {
  const agent = (handle) => ({ handle, via: "agent" });
  const readers = [agent("a-reader"), agent("bracket-work")];
  const owner = { handle: "owner", via: "human" };
  // The newest agent post wins, because the row shows the text of the newest post.
  assert.equal(senderOf({ participants: readers, contributors: [owner, agent("bracket-work"), agent("old")] }), "bracket-work");
  // A file without a post: the agent that published it.
  assert.equal(senderOf({ participants: readers, artifact_author: agent("render-farm") }), "render-farm");
  assert.equal(senderOf({ participants: readers, artifact_author: agent("render-farm"), contributors: [owner] }), "render-farm");
  // A question from a person: the agent that works on it.
  assert.equal(senderOf({ participants: readers, contributors: [owner], owner_handle: "worker" }), "worker");
  assert.equal(senderOf({ participants: [owner], artifact_author: owner }), null);
  // An older hub sends only participants.
  assert.equal(senderOf({ participants: [owner, agent("solo")] }), "solo");
  assert.equal(senderOf(null), null);
});

test('a delayed Mail timeline must not roll back newer replies or reactions in Agents', async () => {
  const { acceptsTimeline } = await import('../src/state.js');
  const before = {id:'t', updated_at:1, message_count:1, messages:[{id:'a'}]};
  assert.equal(acceptsTimeline(before, {...before}, before.messages), true);
  for (const next of [{message_count:2}, {updated_at:2}, {messages:[{id:'a',reactions:['ok']}]}, {id:'other'}]) {
    assert.equal(acceptsTimeline(before, {...before, ...next}, before.messages), false);
  }
  assert.equal(acceptsTimeline(before, before, []), false);
});

test('stale message responses cannot replace a newer timeline, even within one second', () => {
  let state = createInitialState();
  const messages = [];
  for (let i = 1; i <= 64; i++) {
    const summary = {id:'activity', message_count:i, updated_at:7};
    state = reduce(state, {type:'THREADS_LOADED', threads:[summary]});
    const old = state.threads[0];
    messages.push({id:i, body:String(i)});
    const loaded = {type:'THREAD_MESSAGES_LOADED', threadId:old.id, expected:old, messages:[...messages]};
    state = reduce(state, loaded);
    assert.deepEqual(state.threads[0].messages, messages);
    const updated = {...state.threads[0], messages: messages.map(m => ({...m, edited:true}))};
    state = reduce(state, {type:'THREAD_UPSERT', thread:updated});
    assert.equal(reduce(state, loaded), state);
    assert.equal(reduce(state, {...loaded, expected:updated, messages:[]}), state);
  }
});

test('an empty Mail selection cannot target a preview with a shortcut', () => {
  const mail = reduce(createInitialState(), {type:'THREADS_LOADED', threads:sampleThreads()});
  const empty = reduce(mail, {type:'BULK_MODE_ENTER'});
  for (const key of ['s','Delete','Backspace','#']) assert.equal(mapKeyToAction(empty, {key}), null);
});

function sampleThreads() {
  return [
    {
      id: "t-1",
      slug: "release-check",
      title: "Release v0.4 checklist",
      record: { state: { phase: "inbox" }, approval: { pending: true, approved_by: null } },
      delivery: { stage: "waiting_human", artifact_id: "art-1", updated_at: 300 },
      updated_at: 300,
    },
    {
      id: "t-2",
      slug: "latency-audit",
      title: "Storage latency audit",
      record: { state: { phase: "inbox" }, approval: { pending: false, approved_by: null } },
      updated_at: 200,
    },
    {
      id: "t-3",
      slug: "icon-study",
      title: "Icon set study",
      record: { state: { phase: "working", owner: "release-bot", lease_until: 900 }, approval: { pending: false, approved_by: null } },
      updated_at: 250,
    },
    {
      id: "t-4",
      slug: "weekly-kpi",
      title: "Cluster throughput snapshot",
      record: { state: { phase: "snoozed", wake_at: 1200 }, approval: { pending: false, approved_by: null } },
      updated_at: 150,
    },
    {
      id: "t-5",
      slug: "schema-v3",
      title: "Schema migration verification",
      record: { state: { phase: "settled" }, approval: { pending: false, approved_by: "human" } },
      delivery: { stage: "picked_up", artifact_id: "art-5", picked_up_by_handle: "release-bot", updated_at: 110 },
      updated_at: 100,
    },
  ];
}

function sampleTrash() {
  return [
    {
      id: "t-trash-1",
      slug: "old-draft",
      title: "Retired draft report",
      record: { state: { phase: "settled" }, approval: { pending: false, approved_by: null } },
      updated_at: 50,
      trashed_at: 1000,
      purge_at: 1000 + 86400 * 30,
      trashed_by: "owner",
    },
  ];
}

test("Search scopes results and errors to the submitted query, including repeated queries and new visits", () => {
  const start = reduce(createInitialState(), { type: "OPEN_SEARCH" });
  const submit = (s, requestId) => reduce(s, { type: "SEARCH_SUBMITTED", query: "audit", requestId });
  const results = [{ thread_id: "t-2", title: "Storage latency audit", snippet: "latency [audit]" }];
  const finish = (s, requestId) => reduce(s, { type: "SEARCH_RESULTS_LOADED", requestId, results });
  const fail = (s, requestId) => reduce(s, { type: "SEARCH_FAILED", requestId, error: "Try again" });
  const first = submit(start, 1);
  assert.equal(first.view.phase, "Loading");
  const second = submit(first, 2);
  assert.equal(finish(second, 1), second);
  assert.equal(fail(second, 1), second);
  const finished = finish(second, 2);
  assert.equal(finished.view.phase, "Ready");
  assert.deepEqual(finished.view.results, results);
  const edit = { type: "SEARCH_QUERY_CHANGED", query: "new" };
  assert.deepEqual(reduce(finished, edit).view, { tag: "Search", phase: "Idle", query: "new" });
  const draft = reduce(first, edit);
  assert.equal(finish(draft, 1), draft);
  for (const active of [draft, first, finished]) {
    assert.equal(reduce(active, { type: "OPEN_SEARCH", query: "" }).view, active.view);
  }
  const failed = fail(second, 2);
  assert.equal(failed.view.phase, "Failed");
  assert.equal(failed.view.error, "Try again");
  assert.equal(finish(failed, 2), failed);
  for (const malformed of [null, [null], [{ title: "No thread ID" }], [{ thread_id: "t-2" }]]) {
    const state = reduce(first, { type: "SEARCH_RESULTS_LOADED", requestId: 1, results: malformed });
    assert.equal(state.view.phase, "Failed");
  }
  const mail = reduce(first, { type: "CLOSE_OR_BACK" });
  assert.equal(finish(mail, 1), mail);
  const reopened = reduce(mail, { type: "OPEN_SEARCH" });
  assert.equal(finish(reopened, 1), reopened);
  assert.equal(fail(reopened, 1), reopened);
  assert.deepEqual(reopened.view, start.view);
  assert.equal(reduce(finished, { type: "SEARCH_SUBMITTED", query: "  ", requestId: 3 }).view.phase, "Idle");
});

test("a split-pane search hit selects the right Mail filter and keeps bulk selection available", () => {
  const loaded = reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() });
  const searching = reduce(loaded, { type: "OPEN_SEARCH" });
  for (const [id, filter] of [["t-2", "inbox"], ["t-4", "snoozed"], ["t-3", "all"]]) {
    const split = reduce(searching, { type: "VIEWPORT_CHANGED", width: 1024 });
    const selected = reduce(split, { type: "OPEN_THREAD", id });
    assert.deepEqual(selected.view, { tag: "Mail", filter, readingId: id });
    assert.equal(activeThreadOf(selected)?.id, id);
    assert.ok(isBulkSelecting(reduce(selected, { type: "BULK_MODE_ENTER" })));
    assert.deepEqual(reduce(searching, { type: "OPEN_THREAD", id }).view, { tag: "Thread", id });
  }
});

test("initial state has closed Mail view, Agents defaults, password status, calm, sync, and split-pane defaults", () => {
  const s = createInitialState();
  assert.deepEqual(s.view, { tag: "Mail", filter: "inbox" });
  assert.equal(s.lastMailFilter, "inbox");
  assert.equal(s.agentsMode, "conversations");
  assert.equal(s.agentsFilterHandle, null);
  assert.equal(s.agentsSelectedConversation, null);
  assert.equal(s.isDefaultPassword, false);
  assert.equal(s.passwordSource, "unknown");
  assert.equal(s.passwordConfigured, true);
  assert.equal(s.passwordlessLan, false);
  assert.equal(s.canRemovePassword, false);
  assert.deepEqual(s.calm, { tag: "Hidden" });
  assert.deepEqual(s.sync, { tag: "Idle" });
  assert.deepEqual(s.afterSend, { tag: "Idle" });
  assert.deepEqual(s.palette, { tag: "Closed" });

  assert.equal(s.drawerOpen, false);
  assert.equal(s.theme, "system");
  assert.equal(s.activeThreadId, null);
  assert.deepEqual(s.selectedIds, []);
  assert.deepEqual(s.trashedThreads, []);
  assert.equal(s.listWidth, DEFAULT_LIST_WIDTH);
  assert.deepEqual(THEMES, ["system", "light", "dark"]);
  assert.deepEqual(MAIL_FILTERS, ["inbox", "artifacts", "snoozed", "all", "trash"]);
  assert.deepEqual(AGENTS_MODES, ["conversations", "feed"]);
  assert.deepEqual(BUCKETS, ["inbox", "all", "working", "waiting_agent", "snoozed", "settled", "trash"]);
});

test("formatDeliveryStatus formats all four stages and handles missing handles cleanly", () => {
  assert.deepEqual(formatDeliveryStatus({ stage: "waiting_human" }), {
    stage: "waiting_human",
    label: "Waiting on you",
    tone: "human",
  });
  assert.deepEqual(formatDeliveryStatus({ stage: "sent" }), {
    stage: "sent",
    label: "Sent, waiting for agent",
    tone: "pending",
  });
  assert.deepEqual(formatDeliveryStatus({ stage: "delivered", delivered_to_handle: "crucible-soak" }), {
    stage: "delivered",
    label: "Delivered to crucible-soak",
    tone: "agent",
  });
  assert.deepEqual(formatDeliveryStatus({ stage: "delivered" }), {
    stage: "delivered",
    label: "Delivered to agent",
    tone: "agent",
  });
  assert.deepEqual(formatDeliveryStatus({ stage: "picked_up", picked_up_by_handle: "release-bot" }), {
    stage: "picked_up",
    label: "Picked up by release-bot",
    tone: "ok",
  });
  assert.equal(formatDeliveryStatus(null), null);
  assert.equal(formatDeliveryStatus({ stage: "unknown" }), null);
});

test('a new sign-in cannot reuse the last confirmed viewer while the profile loads', () => {
  const owner = { handle: 'owner', via: 'human' };
  const previous = reduce(createInitialState(), { type: 'VIEWER_LOADED', viewer: owner });
  const locked = reduce(previous, { type: 'SYNC_AUTH_REQUIRED' });
  const reopened = reduce(locked, { type: 'THREADS_LOADED', threads: [] });
  assert.equal(locked.viewer, null);
  assert.equal(reopened.viewer, null);
  const reader = { handle: 'reader', via: 'human' };
  assert.equal(reduce(reopened, { type: 'VIEWER_LOADED', viewer: reader }).viewer, reader);
});

test('the page knows if the list of agents loaded in this session', () => {
  const start = createInitialState();
  assert.equal(start.peersLoaded, false);
  const loaded = reduce(start, { type: 'PEERS_LOADED', peers: [] });
  assert.equal(loaded.peersLoaded, true, 'an empty list is an answer too');
  assert.equal(reduce(loaded, { type: 'SYNC_AUTH_REQUIRED' }).peersLoaded, false);
});

test('a session that ends leaves no password status for the next reader', () => {
  const start = createInitialState();
  const open = reduce(start, { type: 'PASSWORD_STATUS_UPDATED', passwordSource: 'none', passwordlessLan: true });
  assert.equal(open.passwordlessLan, true);
  const { passwordSource, passwordConfigured, passwordlessLan, canRemovePassword } = reduce(open, { type: 'SYNC_AUTH_REQUIRED' });
  assert.deepEqual({ passwordSource, passwordConfigured, passwordlessLan, canRemovePassword },
    { passwordSource: 'unknown', passwordConfigured: true, passwordlessLan: false, canRemovePassword: false });
});

test('search restores a matching query and rejects results from a different query', () => {
  const start = createInitialState();
  let state = reduce(start, {type:'OPEN_SEARCH'});
  const results = [{thread_id:'a',title:'Trail'}];
  state = reduce(state, {type:'SEARCH_QUERY_CHANGED', query:'Trail'});
  state = reduce(state, {type:'SEARCH_SUBMITTED', query:'Trail',requestId:1});
  state = reduce(state, {type:'SEARCH_RESULTS_LOADED', requestId:1,results});
  state = reduce(state, {type:'OPEN_SETTINGS'});
  state = reduce(state, {type:'OPEN_SEARCH',query:''});
  assert.equal(state.view.query,'Trail');
  assert.deepEqual(state.view.results,results);
  state = reduce(state, {type:'SEARCH_QUERY_CHANGED',query:'Garden'});
  assert.equal(state.view.results,undefined);
  const stale = reduce(state, {type:'SEARCH_RESULTS_LOADED', requestId:1,results});
  assert.equal(stale,state);
  state = reduce(state, {type:'SYNC_AUTH_REQUIRED'});
  assert.deepEqual(state.view, { tag: "Search", phase: "Idle", query: "" });
  const reconnecting = reduce(state, { type: "SYNC_CONNECTING" });
  assert.deepEqual(reconnecting.view, { tag: "Search", phase: "Idle", query: "" });
  assert.equal(reduce(state,{type:'OPEN_SEARCH'}).view.query,'');
});

test("clampListWidth constrains split-pane width to [260, 520]", () => {
  assert.equal(MIN_LIST_WIDTH, 260);
  assert.equal(MAX_LIST_WIDTH, 520);
  assert.equal(clampListWidth(100), 260);
  assert.equal(clampListWidth(360), 360);
  assert.equal(clampListWidth(900), 520);
  assert.equal(clampListWidth("bad"), DEFAULT_LIST_WIDTH);

  let s = createInitialState();
  s = reduce(s, { type: "SET_LIST_WIDTH", width: 420 });
  assert.equal(s.listWidth, 420);
  s = reduce(s, { type: "SET_LIST_WIDTH", width: 50 });
  assert.equal(s.listWidth, 260);
});

test("reducer switches theme and password status cleanly and ignores invalid values", () => {
  let s = createInitialState();
  assert.equal(s.theme, "system");
  s = reduce(s, { type: "SET_THEME", theme: "dark" });
  assert.equal(s.theme, "dark");
  s = reduce(s, { type: "SET_THEME", theme: "neon" });
  assert.equal(s.theme, "dark");
  s = reduce(s, { type: "SET_THEME", theme: "light" });
  assert.equal(s.theme, "light");

  const password = ({ passwordConfigured, passwordSource, passwordlessLan, canRemovePassword, isDefaultPassword }) =>
    ({ passwordConfigured, passwordSource, passwordlessLan, canRemovePassword, isDefaultPassword });
  s = reduce(s, { type: "PASSWORD_STATUS_UPDATED", passwordSource: "none", passwordlessLan: true, canRemovePassword: true });
  assert.deepEqual(password(s), {
    passwordConfigured: false, passwordSource: "none", passwordlessLan: true, canRemovePassword: false, isDefaultPassword: false,
  });
  s = reduce(s, { type: "PASSWORD_STATUS_UPDATED", passwordSource: "stored", passwordlessLan: true, canRemovePassword: true });
  assert.deepEqual(password(s), {
    passwordConfigured: true, passwordSource: "stored", passwordlessLan: false, canRemovePassword: true, isDefaultPassword: false,
  });
  s = reduce(s, { type: "PASSWORD_STATUS_UPDATED", passwordSource: "env", passwordlessLan: true, canRemovePassword: true });
  assert.deepEqual(password(s), {
    passwordConfigured: true, passwordSource: "env", passwordlessLan: false, canRemovePassword: false, isDefaultPassword: false,
  });
  assert.equal(reduce(s, { type: "PASSWORD_STATUS_UPDATED", passwordSource: "bogus" }), s);
});

test("bucketOfThread and mailFilterOfThread map all phases cleanly", () => {
  assert.equal(bucketOfThread({ record: { state: { phase: "inbox" } } }), "inbox");
  assert.equal(bucketOfThread({ record: { state: { phase: "working" } } }), "working");
  assert.equal(bucketOfThread({ record: { state: { phase: "waiting_agent" } } }), "waiting_agent");
  assert.equal(bucketOfThread({ record: { state: { phase: "snoozed" } } }), "snoozed");
  assert.equal(bucketOfThread({ record: { state: { phase: "settled" } } }), "settled");
  assert.equal(bucketOfThread({ trashed_at: 1234, record: { state: { phase: "inbox" } } }), "trash");

  assert.equal(mailFilterOfThread({ record: { state: { phase: "inbox" } } }), "inbox");
  assert.equal(mailFilterOfThread({ record: { state: { phase: "working" } } }), "all");
  assert.equal(mailFilterOfThread({ record: { state: { phase: "snoozed" } } }), "snoozed");
  assert.equal(mailFilterOfThread({ record: { state: { phase: "settled" } } }), "all");
  assert.equal(mailFilterOfThread({ trashed_at: 1234 }), "trash");
});

test("mailFilterCounts and bucketCounts compute exact filter and trash totals", () => {
  const mCounts = mailFilterCounts(sampleThreads(), sampleTrash());
  assert.deepEqual(mCounts, { inbox: 2, artifacts: 0, snoozed: 1, all: 5, trash: 1 });

  const counts = bucketCounts(sampleThreads(), sampleTrash());
  assert.deepEqual(counts, {
    inbox: 2,
    all: 5,
    working: 1,
    waiting_agent: 0,
    snoozed: 1,
    settled: 1,
    trash: 1,
  });
});

const report = (id, phase = 'inbox', unread = true) => ({
  id, artifact_id: `art-${id}`, artifact_kind: 'markdown', unread_for_human: unread,
  record: { state: { phase }, approval: { pending: false } }, updated_at: 10, message_count: 1,
});

test('read-only artifacts exclude forms, requests, approvals and trash, even with stale delivery', () => {
  const item = report('one');
  const waiting = { stage: 'waiting_human', artifact_id: item.artifact_id };
  for (const kind of ['markdown', 'html', 'diff', 'dashboard', 'motion', 'gallery', 'card', 'other', null, undefined]) {
    assert.equal(isReadOnlyArtifact({ ...item, artifact_kind: kind }), true);
  }
  for (const other of [null, {}, { ...item, artifact_id: '' }, { ...item, artifact_id: null },
    { ...item, artifact_kind: 'form' }, { ...item, trashed_at: 0 }, { ...item, delivery: waiting },
    { ...item, record: { state: { phase: 'settled' }, approval: { pending: true } } }]) {
    assert.equal(isReadOnlyArtifact(other), false);
  }
  assert.equal(isReadOnlyArtifact({ ...item, delivery: { ...waiting, artifact_id: 'old' } }), true);
  assert.equal(mailFilterOfThread({ ...item, delivery: waiting }), 'inbox');
  assert.equal(mailFilterOfThread(report('later', 'snoozed')), 'snoozed');
});

test('Mail counts all Inbox items, but only unread reports. Artifacts shows read reports too, newest first', () => {
  const threads = [
    { ...report('old', 'settled', false), updated_at: 2 }, report('new', 'working'),
    { ...report('active', 'waiting_agent'), updated_at: 15 }, { ...report('request'), delivery: { stage: 'waiting_human' } },
    report('later', 'snoozed'), { ...report('gone'), trashed_at: 8 }, report('read', 'inbox', false),
    { ...report('message'), artifact_id: null, updated_at: 100 },
  ];
  const state = reduce(createInitialState(), { type: 'THREADS_LOADED', threads });
  assert.deepEqual(mailFilterCounts(threads, sampleTrash()), { inbox: 2, artifacts: 2, snoozed: 1, all: 7, trash: 1 });
  assert.deepEqual(visibleThreads(state).map(t => t.id), ['request', 'message']);
  const list = reduce(state, { type: 'NAVIGATE_MAIL', filter: 'artifacts' });
  assert.deepEqual(visibleThreads(list).map(t => t.id), ['active', 'new', 'read', 'old']);
  const opened = reduce(state, { type: 'OPEN_THREAD', id: 'old' });
  assert.equal(opened.lastMailFilter, 'artifacts');
  assert.equal(activeThreadOf(reduce(opened, { type: 'VIEWPORT_CHANGED', width: 1200 })).id, 'old');
  const allRead = Array.from({ length: 38 }, (_, i) => report(String(i), 'inbox', false));
  assert.deepEqual(mailFilterCounts(allRead), { inbox: 0, artifacts: 0, snoozed: 0, all: 38, trash: 0 });
});

test('property: Inbox and Artifacts partition the inbox phase. Neither includes snoozed or trashed items', () => {
  let state = createInitialState();
  for (const kind of [undefined, 'markdown', 'html', 'form', 'unknown']) {
    for (const artifact_id of [null, 'a']) for (const pending of [true, false]) {
      for (const delivery of [null, { stage: 'sent' }, { stage: 'waiting_human', artifact_id: 'a' },
        { stage: 'waiting_human', artifact_id: 'old' }]) for (const unread_for_human of [false, true]) {
        const thread = { ...report('one'), artifact_id, artifact_kind: kind, delivery, unread_for_human };
        state = reduce(state, { type: 'THREAD_UPSERT', thread });
        for (const phase of ['inbox', 'snoozed', 'inbox', 'working', 'waiting_agent', 'settled', 'inbox']) {
          state = reduce(state, { type: 'THREAD_PHASE_CHANGED', id: 'one', state: { phase }, approval: { pending } });
          const list = filter => visibleThreads(reduce(state, { type: 'NAVIGATE_MAIL', filter }));
          const inbox = list('inbox').length, artifacts = list('artifacts').length;
          assert.ok(inbox + artifacts <= 1);
          if (phase === 'inbox') assert.equal(inbox + artifacts, 1);
          if (phase === 'snoozed') assert.equal(inbox + artifacts, 0);
          const counts = mailFilterCounts(state.threads);
          assert.equal(counts.inbox, inbox);
          assert.equal(counts.artifacts, unread_for_human ? artifacts : 0);
        }
        state = reduce(state, { type: 'THREAD_TRASHED', id: 'one', trashed_at: 10 });
        for (const filter of ['inbox', 'artifacts']) {
          assert.equal(visibleThreads(reduce(state, { type: 'NAVIGATE_MAIL', filter })).length, 0);
        }
        state = reduce(state, { type: 'THREAD_RESTORED', id: 'one' });
      }
    }
  }
});

test('only valid Mail addresses restore a filter on reload', () => {
  for (const filter of MAIL_FILTERS) {
    const parsed = parseMailHash(`#/mail/${filter}`);
    assert.equal(parsed, filter);
    assert.deepEqual(createInitialState({ mailFilter: parsed }).view, { tag: 'Mail', filter });
    assert.equal(createInitialState({ mailFilter: parsed }).lastMailFilter, filter);
  }
  for (const other of ['#/thread/x', '#/artifact/x', '#/thread/t/post/m', '#/mail/unknown', '#/mail/artifacts/extra']) {
    assert.equal(parseMailHash(other), null);
  }
  assert.equal(createInitialState({ mailFilter: 'bad' }).lastMailFilter, 'inbox');
});

test('new revisions count once, even with no posts, and an older batch cannot read a new revision', () => {
  const first = { ...report('one', 'inbox', false), artifact_unread: true, artifact_rev: 1, message_count: 0 };
  const both = { ...report('two'), artifact_unread: true, artifact_rev: 1 };
  const load = threads => ({ type: 'THREADS_LOADED', threads });
  let state = reduce(createInitialState({ mailFilter: 'artifacts' }), load([first, both]));
  state = reduce(state, { type: 'VIEWER_LOADED', viewer: { via: 'human', principal_id: 'owner' } });
  const count = () => mailFilterCounts(state.threads, [], state.artifactReads).artifacts;
  assert.equal(count(), 2);
  state = reduce(state, { type: 'ARTIFACTS_READ_START' });
  const batch = state.artifactReads;
  assert.equal(count(), 0);
  state = reduce(state, load([{ ...first, artifact_rev: 2 }, both]));
  assert.equal(count(), 1);
  state = reduce(state, { type: 'ARTIFACTS_READ_DONE', batch, saved: new Set(['one', 'two']) });
  assert.equal(count(), 1);
  assert.equal(state.threads[0].artifact_unread, true);
  assert.equal(state.threads[1].artifact_unread, false);
  assert.equal(state.threads[1].unread_for_human, false);
});

test('a report batch needs the current human and cancels when the principal changes', () => {
  const mail = reduce(createInitialState({ mailFilter: 'artifacts' }), { type: 'THREADS_LOADED', threads: [report('one')] });
  const start = { type: 'ARTIFACTS_READ_START' };
  const viewer = { via: 'human', principal_id: 'owner', handle: 'owner' };
  const signedIn = who => reduce(mail, { type: 'VIEWER_LOADED', viewer: who });
  for (const who of [null, { ...viewer, via: 'agent' }]) {
    assert.equal(reduce(signedIn(who), start).artifactReads.tag, 'Idle');
  }
  const batch = reduce(signedIn(viewer), start);
  assert.equal(batch.artifactReads.tag, 'Saving');
  assert.equal(reduce(batch, { type: 'VIEWER_LOADED', viewer: { ...viewer, principal_id: 'other' } }).artifactReads.tag, 'Idle');
});

test('property: marking a batch read survives refreshes and never overwrites newer posts, failures or another sign-in', () => {
  const start = { type: 'ARTIFACTS_READ_START' };
  const count = s => mailFilterCounts(s.threads, [], s.artifactReads).artifacts;
  for (let mask = 0; mask < 64; mask++) {
    const items = [report('a'), report('b'), report('c')];
    const base = [report('later', 'snoozed'), report('read', 'inbox', false), { ...report('form'), artifact_kind: 'form' }];
    const load = threads => ({ type: 'THREADS_LOADED', threads: [...base, ...threads] });
    let state = reduce(createInitialState(), load(items));
    state = reduce(state, { type: 'VIEWER_LOADED', viewer: { via: 'human', principal_id: 'owner' } });
    assert.equal(reduce(state, start), state);
    state = reduce(state, { type: 'NAVIGATE_MAIL', filter: 'artifacts' });
    state = reduce(state, start);
    const batch = state.artifactReads;
    assert.equal(batch.tag, 'Saving');
    assert.deepEqual([...batch.targets.keys()], ['a', 'b', 'c']);
    assert.equal(count(state), 0);
    assert.equal(reduce(state, start), state);
    const saved = new Set(items.filter((_, i) => mask & (1 << i)).map(t => t.id));
    const changed = i => Boolean(mask & (8 << i));
    const latest = items.map((t, i) => ({ ...t, title: 'Live', message_count: changed(i) ? 2 : 1 }));
    state = reduce(state, load([...latest, report('new')]));
    assert.equal(count(state), latest.filter((_, i) => changed(i)).length + 1);
    const complete = { type: 'ARTIFACTS_READ_DONE', batch, saved };
    const locked = reduce(state, { type: 'SYNC_AUTH_REQUIRED' });
    assert.equal(reduce(locked, complete), locked);
    assert.deepEqual(locked.threads, [], 'the topics leave with the session');
    state = reduce(state, { type: 'OPEN_AGENTS' });
    const before = state.threads;
    state = reduce(state, complete);
    assert.equal(state.artifactReads.tag, 'Idle');
    assert.equal(count(state), latest.filter((t, i) => changed(i) || !saved.has(t.id)).length + 1);
    assert.deepEqual(state.threads, before.map(t => saved.has(t.id) && t.message_count === 1
      ? { ...t, unread_for_human: false } : t));
    assert.equal(reduce(state, complete), state);
  }
});

test("split-pane activeThreadId tracks selection on load, j/k navigation, and inline Mail filter switch", () => {
  let s = createInitialState();
  s = reduce(s, { type: "THREADS_LOADED", threads: sampleThreads() });
  assert.equal(visibleThreads(s).length, 2);
  assert.equal(s.activeThreadId, "t-1");
  assert.equal(activeThreadOf(s)?.id, "t-1");

  s = reduce(s, { type: "MOVE_SELECTION", delta: 1 });
  assert.equal(s.selectedIndex, 1);
  assert.equal(s.activeThreadId, "t-2");
  assert.equal(activeThreadOf(s)?.id, "t-2");

  s = reduce(s, { type: "NAVIGATE_MAIL", filter: "all" });
  assert.deepEqual(s.view, { tag: "Mail", filter: "all" });
  assert.equal(visibleThreads(s).length, 5);
  assert.equal(s.selectedIndex, 0);
  assert.equal(s.activeThreadId, "t-1");

  s = reduce(s, { type: "NAVIGATE_MAIL", filter: "snoozed" });
  assert.deepEqual(s.view, { tag: "Mail", filter: "snoozed" });
  assert.equal(s.activeThreadId, "t-4");
});

function linkedMail(width = 1280) {
  const mail = reduce(createInitialState({ viewportWidth: width }), { type: 'THREADS_LOADED', threads: sampleThreads() });
  assert.equal(activeThreadOf(mail)?.id, 't-1');
  return reduce(mail, { type: 'LINK_STARTED' });
}

test('a link holds Mail through late lists, resize, rejected picks, history and Escape', () => {
  for (const width of [390, 1280]) {
    let s = linkedMail(width);
    for (const action of [
      { type: 'LINK_FAILED' }, { type: 'NOTICE_CLEAR' }, { type: 'OPEN_SEARCH' },
      { type: 'OPEN_THREAD', id: 'missing' }, { type: 'CLOSE_OR_BACK' },
      { type: 'SELECT_THREAD', id: 't-4' }, { type: 'PALETTE_OPEN' },
      { type: 'OPEN_THREAD', id: 'missing' }, { type: 'PALETTE_CLOSE' },
      { type: 'NAVIGATE_MAIL', filter: 'all', fromHistory: true },
      { type: 'THREADS_LOADED', threads: sampleThreads() }, { type: 'TRASH_LOADED', threads: sampleTrash() },
      { type: 'THREAD_UPSERT', thread: sampleThreads()[0] }, { type: 'VIEWPORT_CHANGED', width: 1080 },
    ]) {
      s = reduce(s, action);
      assert.equal(s.linkHold.tag, 'Held', action.type);
      assert.equal(activeThreadOf(s), null);
      assert.equal(s.activeThreadId, null);
    }
    assert.equal(s.view.filter, 'all');
    for (const key of ['Enter', 'x', 's', 'Delete', '#']) assert.equal(mapKeyToAction(s, { key }), null);
    const filter = reduce(s, { type: 'NAVIGATE_MAIL', filter: 'all' });
    assert.equal(filter.linkHold.tag, 'None');
    assert.equal(activeThreadOf(filter)?.id, 't-1');
    for (const type of ['PALETTE_OPEN', 'OPEN_SEARCH']) {
      const picked = reduce(reduce(s, { type }), { type: 'OPEN_THREAD', id: 't-4' });
      assert.equal(picked.linkHold.tag, 'None');
      assert.equal(activeThreadOf(picked)?.id, 't-4');
    }
  }
});

test('a lost link clears the choice only while the same choice holds', () => {
  const chosen = reduce(linkedMail(1280), { type: 'OPEN_THREAD', id: 't-2' });
  assert.equal(chosenThreadId(chosen), 't-2');
  const serial = chosen.chosenSerial;
  const lost = reduce(chosen, { type: 'CHOICE_LOST', id: 't-2', serial });
  assert.equal(chosenThreadId(lost), null);
  assert.equal(lost.chosenSerial, serial + 1);
  assert.equal(lost.view, chosen.view, 'the view stays');
  assert.equal(reduce(chosen, { type: 'CHOICE_LOST', id: 't-2', serial: serial - 1 }), chosen, 'an older choice');
  assert.equal(reduce(chosen, { type: 'CHOICE_LOST', id: 't-1', serial }), chosen, 'another thread');
});

test('a rejected command holds a link whose thread left the list (the app reopens a post visit itself)', () => {
  const opened = reduce(reduce(linkedMail(1280), { type: 'OPEN_THREAD', id: 't-2', postVisit: true }), { type: 'LINK_OPENED' });
  const token = opened.linkHold.visit;
  const acting = reduce(opened, { type: 'READER_ACTING', id: 't-2' });
  // Another command snoozed the thread, so it left the Inbox list but stays known.
  const snoozed = reduce(acting, { type: 'THREAD_PHASE_CHANGED', id: 't-2', state: { phase: 'snoozed' }, keepVisit: true });
  assert.equal(activeThreadOf(snoozed)?.id, 't-2');
  const rejected = reduce(snoozed, { type: 'READER_ACTED', id: 't-2', ok: false, visit: token });
  assert.equal(rejected.linkHold.tag, 'Held', 'a hidden thread cannot stay the target of keys');
  assert.equal(activeThreadOf(rejected), null);
});

test('a rejected second command keeps the binding while the first command on the thread still runs', () => {
  for (const width of [390, 1280]) {
    const opened = reduce(reduce(linkedMail(width), { type: 'OPEN_THREAD', id: 't-2', postVisit: true }), { type: 'LINK_OPENED' });
    const token = opened.linkHold.visit;
    const twice = reduce(reduce(opened, { type: 'READER_ACTING', id: 't-2' }), { type: 'READER_ACTING', id: 't-2' });
    const rejected = reduce(twice, { type: 'READER_ACTED', id: 't-2', ok: false, visit: token });
    assert.equal(rejected.linkHold.tag, 'Bound');
    assert.ok(rejected.linkHold.acting, 'the first command still runs');
    const removed = reduce(rejected, { type: 'THREADS_LOADED', threads: sampleThreads().slice(0, 1) });
    assert.equal(removed.linkHold.tag, 'Bound', 'a refresh during the first command keeps the binding');
    const accepted = reduce(removed, { type: 'READER_ACTED', id: 't-2', ok: true, visit: token });
    assert.equal(accepted.linkHold.tag, 'None');
    const once = reduce(reduce(opened, { type: 'READER_ACTING', id: 't-2' }), { type: 'READER_ACTED', id: 't-2', ok: false, visit: token });
    assert.ok(!once.linkHold.acting, 'the last rejected command ends the acting state');
  }
});

test('a link can show only its own thread until it opens or fails', () => {
  for (const width of [390, 1280]) {
    for (const visit of ['postVisit', 'linkVisit']) {
      const target = reduce(linkedMail(width), { type: 'OPEN_THREAD', id: 't-2', [visit]: true });
      assert.deepEqual(target.linkHold, { tag: 'Target', threadId: 't-2' });
      assert.equal(activeThreadOf(target)?.id, 't-2');
      const opened = reduce(target, { type: 'LINK_OPENED' });
      assert.equal(opened.linkHold.tag, 'Bound'); assert.equal(opened.linkHold.threadId, 't-2');
      assert.equal(activeThreadOf(opened)?.id, 't-2');
      // Another client can trash or remove the opened target. No fallback row may take its place.
      for (const change of [
        { type: 'THREADS_LOADED', threads: sampleThreads().slice(0, 1) },
        { type: 'THREAD_TRASHED', id: 't-2' },
        { type: 'THREAD_PHASE_CHANGED', id: 't-2', state: { phase: 'snoozed' } },
      ]) {
        const gone = reduce(opened, change);
        const active = activeThreadOf(gone);
        assert.ok(active == null || active.id === 't-2', change.type + ' must not select ' + active?.id);
        assert.equal(reduce(gone, { type: 'THREADS_LOADED', threads: sampleThreads().slice(0, 1) }).activeThreadId !== 't-1', true);
      }
      const token = opened.linkHold.visit;
      assert.equal(reduce(opened, { type: 'READER_ACTED', id: 't-1', ok: true, visit: token }).linkHold.tag, 'Bound', 'only the bound thread counts');
      assert.equal(reduce(opened, { type: 'READER_ACTED', id: 't-2', ok: true, visit: token }).linkHold.tag, 'None');
      assert.equal(reduce(opened, { type: 'READER_ACTED', id: 't-2', ok: true }).linkHold.tag, 'Bound', 'a result without the visit releases nothing');
      assert.equal(reduce(target, { type: 'READER_ACTED', id: 't-2', ok: true, visit: token }).linkHold.tag, 'Target', 'a pending link is not released');
      // A command stays bound until the hub accepts it, even when a list update removes the thread first.
      const acting = reduce(opened, { type: 'READER_ACTING', id: 't-2' });
      const removed = reduce(acting, { type: 'THREADS_LOADED', threads: sampleThreads().slice(0, 1) });
      assert.ok(activeThreadOf(removed) == null || activeThreadOf(removed).id === 't-2', 'no fallback while the command runs');
      assert.equal(removed.linkHold.tag, 'Bound');
      const rejected = reduce(removed, { type: 'READER_ACTED', id: 't-2', ok: false, visit: token });
      assert.equal(rejected.linkHold.tag, 'Held', 'a rejected command on a thread that left the list holds');
      assert.equal(activeThreadOf(rejected), null);
      const keptOnScreen = reduce(acting, { type: 'READER_ACTED', id: 't-2', ok: false, visit: token });
      assert.equal(keptOnScreen.linkHold.tag, 'Bound'); assert.equal(keptOnScreen.linkHold.threadId, 't-2');
      assert.ok(!keptOnScreen.linkHold.acting, 'a rejected command on a visible thread stays bound');
      const accepted = reduce(removed, { type: 'READER_ACTED', id: 't-2', ok: true, visit: token });
      assert.equal(accepted.linkHold.tag, 'None');
      // In the split view the queue advances; a narrow Thread view goes back to the list after the command.
      if (width === 1280) assert.equal(activeThreadOf(accepted)?.id, 't-1', 'an accepted command advances the queue');
      // Going to another place is a deliberate move; normal use applies after it.
      for (const action of [{ type: 'OPEN_SETTINGS' }, { type: 'OPEN_AGENTS' }]) {
        assert.equal(reduce(opened, action).linkHold.tag, 'None', action.type);
      }
      // Back from a bound link returns to the list without a row choice.
      if (width === 390) {
        const back = reduce(opened, { type: 'CLOSE_OR_BACK' });
        assert.equal(back.linkHold.tag, 'Held', 'Back from a bound thread');
      }
      const chosen = reduce(opened, { type: 'OPEN_THREAD', id: 't-1' });
      assert.equal(chosen.linkHold.tag, 'None');
      assert.equal(activeThreadOf(chosen)?.id, 't-1');
      const missing = reduce(target, { type: 'THREADS_LOADED', threads: sampleThreads().slice(0, 1) });
      assert.equal(activeThreadOf(missing), null, 'never fall back when a list drops the target');
      const failed = reduce(target, { type: 'LINK_FAILED' });
      assert.equal(failed.linkHold.tag, 'Held');
      assert.equal(failed.view.tag, 'Mail');
      assert.equal(activeThreadOf(failed), null);
      const history = reduce(target, { type: 'NAVIGATE_MAIL', filter: 'inbox', fromHistory: true });
      assert.equal(history.linkHold.tag, 'Held');
      assert.equal(activeThreadOf(history), null);
    }
  }
});

test('a queue change cannot transfer a pending post visit to the next row', () => {
  const open = { type: 'OPEN_THREAD', id: 't-2', postVisit: true };
  const target = reduce(linkedMail(), open);
  const moved = sampleThreads();
  moved[1].record.state.phase = 'working';
  for (const change of [
    { type: 'THREADS_LOADED', threads: moved },
    { type: 'THREAD_TRASHED', id: 't-2' },
    { type: 'THREAD_PHASE_CHANGED', id: 't-2', state: { phase: 'snoozed' } },
  ]) {
    const displaced = reduce(target, change);
    const lateReveal = reduce(displaced, { type: 'LINK_OPENED' });
    assert.equal(activeThreadOf(lateReveal), null, change.type);
    assert.equal(lateReveal.linkHold.tag, 'Held');
  }
  // The same visit can select its new filter. A later refresh of an already
  // verified post must not start another hold.
  const selected = reduce(reduce(target, { type: 'THREADS_LOADED', threads: moved }), open);
  assert.equal(selected.view.filter, 'all');
  const opened = reduce(selected, { type: 'LINK_OPENED' });
  assert.equal(activeThreadOf(opened)?.id, 't-2');
  const reselected = reduce(opened, open).linkHold;
  assert.equal(reselected.tag, 'Bound'); assert.equal(reselected.threadId, 't-2');
});

test('x checks only the thread on screen', () => {
  const mail = reduce(createInitialState({ viewportWidth: 1280 }), { type: 'THREADS_LOADED', threads: sampleThreads() });
  const list = visibleThreads(mail);
  assert.ok(list.length >= 2);
  const shown = { ...mail, activeThreadId: list[1].id, selectedIndex: 0 };
  assert.equal(activeThreadOf(shown).id, list[1].id);
  assert.equal(mapKeyToAction(shown, { key: 'x' }), null, 'the list index names another row');
  const same = { ...mail, activeThreadId: list[0].id, selectedIndex: 0 };
  assert.deepEqual(mapKeyToAction(same, { key: 'x' }), { type: 'BULK_TOGGLE', id: list[0].id });
});

test('j and k start at opposite ends of a held list and do nothing on an empty list', () => {
  const s = linkedMail();
  for (const [key, id] of [['j', 't-1'], ['k', 't-2']]) {
    const move = mapKeyToAction(s, { key });
    const next = reduce(s, move);
    assert.equal(activeThreadOf(next)?.id, id);
    assert.equal(next.linkHold.tag, 'None');
    const empty = reduce(s, { type: 'THREADS_LOADED', threads: [] });
    assert.equal(reduce(empty, move).linkHold.tag, 'Held');
  }
});

test('only a valid conversation releases the hold in Agents', () => {
  let agents = reduce(linkedMail(), { type: 'OPEN_AGENTS' });
  agents = reduce(agents, { type: 'ACTIVITY_LOADED', activity: [
    { kind: 'send', from_handle: 'writer', to_handle: 'editor', body: 'Ready' },
  ] });
  for (const key of [null, '', 'thread:missing', 'pair:a::b', 'bogus']) {
    const rejected = reduce(agents, { type: 'SELECT_AGENT_CONVERSATION', key });
    assert.equal(rejected.linkHold.tag, 'Held');
    assert.equal(rejected.agentsSelectedConversation, null);
  }
  for (const key of ['thread:t-3', 'pair:editor::writer']) {
    const accepted = reduce(agents, { type: 'SELECT_AGENT_CONVERSATION', key });
    assert.equal(accepted.linkHold.tag, 'None');
    assert.equal(accepted.agentsSelectedConversation, key);
    assert.equal(reduce(accepted, { type: 'LINK_STARTED' }).agentsSelectedConversation, null);
  }
});

const KEYS = ['Delete', 'Backspace', '#', 's'];
const keyActs = s => KEYS.some(key => mapKeyToAction(s, { key, inEditable: false }) !== null);
const keyTargets = s => KEYS.map(key => mapKeyToAction(s, { key, inEditable: false })).filter(Boolean).map(a => a.id);
const desktopMail = () => reduce(createInitialState({ viewportWidth: 1280 }), { type: 'THREADS_LOADED', threads: sampleThreads() });

test('after a page load no thread is chosen: reads and single-thread keys wait for a reader choice', () => {
  const mail = desktopMail();
  assert.equal(activeThreadOf(mail)?.id, 't-1', 'the desktop still shows its default row');
  assert.equal(chosenThreadId(mail), null);
  assert.equal(keyActs(mail), false, 'no key acts on the default row');
  for (const [action, id] of [[{ type: 'SELECT_THREAD', id: 't-2' }, 't-2'], [{ type: 'OPEN_THREAD', id: 't-2' }, 't-2'],
    [{ type: 'MOVE_SELECTION', delta: 1 }, null], [{ type: 'OPEN_THREAD', id: 't-1' }, 't-1']]) {
    const s = reduce(mail, action);
    const shown = id ?? activeThreadOf(s)?.id;
    assert.equal(chosenThreadId(s), shown, action.type);
    assert.equal(mayActOn(s, shown), true, action.type);
    assert.deepEqual([...new Set(keyTargets(s))], [shown], action.type);
  }
  for (const action of [{ type: 'THREADS_LOADED', threads: sampleThreads() }, { type: 'VIEWPORT_CHANGED', width: 1400 },
    { type: 'NAVIGATE_MAIL', filter: 'all' }, { type: 'OPEN_THREAD', id: 't-3', linkVisit: true }, { type: 'OPEN_SEARCH' },
    { type: 'THREAD_UPSERT', thread: sampleThreads()[0] }]) {
    const s = reduce(mail, action);
    assert.equal(chosenThreadId(s), null, action.type);
    assert.equal(keyActs(s), false, action.type);
  }
  // A tap, click or typing in the thread on screen chooses it; never another thread.
  assert.equal(reduce(mail, { type: 'READER_CHOSE', id: 't-2' }), mail, 'not the thread on screen');
  assert.equal(chosenThreadId(reduce(mail, { type: 'READER_CHOSE', id: 't-1' })), 't-1');
  const heldNow = reduce(mail, { type: 'LINK_STARTED' });
  assert.equal(reduce(heldNow, { type: 'READER_CHOSE', id: 't-1' }), heldNow, 'never behind a hold');
});

test('the choice names one thread: a remote change or another filter does not move it to another row', () => {
  for (const width of [390, 1280]) {
    let s = reduce(reduce(createInitialState({ viewportWidth: width }), { type: 'THREADS_LOADED', threads: sampleThreads() }),
      { type: 'OPEN_THREAD', id: 't-1' });
    if (width < 1024) s = reduce(s, { type: 'CLOSE_OR_BACK' });
    assert.equal(chosenThreadId(s), 't-1');
    // Another client trashes the chosen thread; the live refresh selects the next row.
    s = reduce(s, { type: 'THREAD_TRASHED', id: 't-1' });
    assert.notEqual(activeThreadOf(s)?.id, 't-1');
    assert.equal(mayActOn(s, activeThreadOf(s)?.id), false, `${width}: the next row is not chosen`);
    assert.equal(keyActs(s), false, `${width}: no key acts on the next row`);
  }
  const all = reduce(reduce(desktopMail(), { type: 'SELECT_THREAD', id: 't-1' }), { type: 'NAVIGATE_MAIL', filter: 'all' });
  if (activeThreadOf(all)?.id !== 't-1') assert.equal(keyActs(all), false, 'another filter keeps the choice on its thread');
});

test('the queue advances after the reader own command only to the row it named when the command started', () => {
  const trash = { type: 'THREAD_TRASHED', id: 't-1' };
  const chosen = reduce(desktopMail(), { type: 'SELECT_THREAD', id: 't-1' });
  const token = advanceToken(chosen, 't-1', trash);
  assert.ok(token && token.to && token.to !== 't-1');
  // Normal triage: the result names the row that the update shows.
  const advanced = reduce(reduce(chosen, trash), { type: 'READER_ADVANCED', ...token });
  assert.equal(chosenThreadId(advanced), token.to);
  // No token for a thread that is not chosen.
  assert.equal(advanceToken(reduce(desktopMail(), { type: 'SELECT_THREAD', id: 't-2' }), 't-1', trash), null);
  // The intended next row left (another client trashed it): no advance.
  const gone = reduce(reduce(chosen, trash), { type: 'THREAD_TRASHED', id: token.to });
  assert.equal(chosenThreadId(reduce(gone, { type: 'READER_ADVANCED', ...token })), 't-1');
  assert.equal(keyActs(reduce(gone, { type: 'READER_ADVANCED', ...token })), false);
  // Another filter shows another row: no advance.
  const filter = reduce(reduce(chosen, trash), { type: 'NAVIGATE_MAIL', filter: 'trash' });
  assert.notEqual(chosenThreadId(reduce(filter, { type: 'READER_ADVANCED', ...token })), token.to === activeThreadOf(filter)?.id ? 'x' : token.to);
  // A new sign-in, then the same thread chosen again: the old result does not advance.
  let again = reduce(reduce(chosen, { type: 'SYNC_AUTH_REQUIRED' }), { type: 'THREADS_LOADED', threads: sampleThreads() });
  again = reduce({ ...again, sync: { tag: 'Live', cursor: 1 } }, { type: 'SELECT_THREAD', id: 't-1' });
  assert.equal(chosenThreadId(again), 't-1');
  const late = reduce(reduce(again, trash), { type: 'READER_ADVANCED', ...token });
  assert.equal(chosenThreadId(late), 't-1', 'an old result after a new sign-in');
  // A late command result keeps the sign-in screen.
  const signedOut = reduce(chosen, { type: 'SYNC_AUTH_REQUIRED' });
  const result = reduce(signedOut, { type: 'THREAD_PHASE_CHANGED', id: 't-2', state: { phase: 'snoozed' } });
  assert.equal(result.sync.tag, 'AuthRequired');
});

test('a standalone report, a new sign-in or the sign-in screen does not choose a thread', () => {
  // Closing a standalone report shows Mail with no chosen thread.
  let s = reduce(desktopMail(), { type: 'LINK_STARTED' });
  s = reduce(s, { type: 'OPEN_ARTIFACT', id: 'art-1', requestId: 1 });
  s = reduce(s, { type: 'ARTIFACT_LOADED', id: 'art-1', requestId: 1, artifact: { id: 'art-1', kind: 'markdown', title: 'Report' } });
  s = reduce(s, { type: 'LINK_OPENED' });
  assert.equal(s.view.tag, 'Artifact');
  s = reduce(s, { type: 'CLOSE_OR_BACK' });
  assert.equal(s.view.tag, 'Mail');
  assert.equal(keyActs(s), false, 'Escape from a standalone report');
  assert.equal(mayActOn(s, activeThreadOf(s)?.id), false);
  // A new sign-in retires an opened link and its visit token.
  const opened = reduce(reduce(linkedMail(), { type: 'OPEN_THREAD', id: 't-3', linkVisit: true }), { type: 'LINK_OPENED' });
  assert.equal(mayActOn(opened, 't-3'), true);
  const acting = reduce(opened, { type: 'READER_ACTING', id: 't-3' });
  const visit = acting.linkHold.visit;
  const signedOut = reduce(acting, { type: 'SYNC_AUTH_REQUIRED' });
  assert.notEqual(signedOut.linkHold.tag, 'Bound');
  assert.equal(chosenThreadId(signedOut), null);
  const late = reduce(signedOut, { type: 'READER_ACTED', id: 't-3', ok: true, visit });
  assert.equal(chosenThreadId(late), null, 'an old command result after a new sign-in');
  assert.equal(chosenThreadId(reduce(late, { type: 'READER_ADVANCED', from: 't-3' })), null);
  // On the sign-in screen no key maps to a list or thread action, and nothing is chosen.
  for (const key of ['j', 'k', 'Enter', 'x', ...KEYS]) assert.equal(mapKeyToAction(signedOut, { key, inEditable: false }), null, key);
  for (const action of [{ type: 'MOVE_SELECTION', delta: 1 }, { type: 'SELECT_THREAD', id: 't-1' }, { type: 'READER_CHOSE', id: 't-1' }]) {
    assert.equal(chosenThreadId(reduce(signedOut, action)), null, action.type);
  }
  // Search and the command palette show topics, so they stay closed too.
  assert.equal(mapKeyToAction(signedOut, { key: '/' }), null);
  for (const inEditable of [false, true]) assert.equal(mapKeyToAction(signedOut, { key: 'k', metaKey: true, inEditable }), null);
  for (const type of ['PALETTE_OPEN', 'PALETTE_TOGGLE']) assert.equal(reduce(signedOut, { type }).palette.tag, 'Closed', type);
  assert.equal(reduce(reduce(acting, { type: 'PALETTE_OPEN' }), { type: 'SYNC_AUTH_REQUIRED' }).palette.tag, 'Closed');
  assert.deepEqual(mapKeyToAction(signedOut, { key: 'Escape' }), { type: 'CLOSE_OR_BACK' });
  // The topics of the ended session leave the page. The screen stays until the hub sends a new list.
  const undo = { type: 'NOTICE_INFO', text: 'Moved to Trash.', undo: { kind: 'restore_threads', ids: ['t-1'] } };
  const ended = reduce(reduce(acting, undo), { type: 'SYNC_AUTH_REQUIRED' });
  for (const list of ['threads', 'trashedThreads', 'peers', 'activity', 'selectedIds']) assert.deepEqual(ended[list], [], list);
  // The same reader finds the open topic and conversation again. The ids show nothing.
  assert.equal(ended.activeThreadId, acting.activeThreadId);
  assert.ok(acting.activeThreadId);
  const talking = { ...acting, agentsSelectedConversation: 'thread:t-1' };
  assert.equal(reduce(talking, { type: 'SYNC_AUTH_REQUIRED' }).agentsSelectedConversation, 'thread:t-1');
  assert.equal(ended.notice.tag, 'None', 'Undo needs a session');
  for (const type of ['SYNC_CONNECTING', 'SYNC_RECONNECTING', 'SYNC_OFFLINE', 'SYNC_ERROR']) {
    const trying = reduce(ended, { type });
    assert.equal(isSignedOut(trying), true, type);
    assert.equal(mapKeyToAction(trying, { key: 'k', metaKey: true }), null, type);
    assert.equal(reduce(trying, { type: 'PALETTE_OPEN' }).palette.tag, 'Closed', type);
  }
  assert.equal(isSignedOut(reduce(ended, { type: 'THREADS_LOADED', threads: sampleThreads() })), false);
});

test('a change of the signed-in person clears the choice and an opened link; the first viewer load does not', () => {
  const v1 = { handle: 'owner', via: 'human', principal_id: 'p-1' };
  const v2 = { handle: 'other', via: 'human', principal_id: 'p-2' };
  const first = reduce(reduce(desktopMail(), { type: 'SELECT_THREAD', id: 't-1' }), { type: 'VIEWER_LOADED', viewer: v1 });
  assert.equal(chosenThreadId(first), 't-1', 'the first viewer load keeps the choice');
  const same = reduce(first, { type: 'VIEWER_LOADED', viewer: { ...v1 } });
  assert.equal(chosenThreadId(same), 't-1');
  const other = reduce(first, { type: 'VIEWER_LOADED', viewer: v2 });
  assert.equal(chosenThreadId(other), null);
  assert.equal(keyActs(other), false);
  assert.notEqual(other.chosenSerial, first.chosenSerial);
  const opened = reduce(reduce(reduce(linkedMail(), { type: 'VIEWER_LOADED', viewer: v1 }), { type: 'OPEN_THREAD', id: 't-3', linkVisit: true }), { type: 'LINK_OPENED' });
  assert.equal(mayActOn(opened, 't-3'), true);
  const switched = reduce(opened, { type: 'VIEWER_LOADED', viewer: v2 });
  assert.notEqual(switched.linkHold.tag, 'Bound');
  assert.equal(chosenThreadId(switched), null);
});

test('a snooze in an open thread on a phone names the row after the return to the list', () => {
  const phone = reduce(reduce(createInitialState({ viewportWidth: 390 }), { type: 'THREADS_LOADED', threads: sampleThreads() }),
    { type: 'OPEN_THREAD', id: 't-1' });
  assert.equal(phone.view.tag, 'Thread');
  const updates = [{ type: 'THREAD_PHASE_CHANGED', id: 't-1', state: { phase: 'snoozed' } }, { type: 'CLOSE_OR_BACK' }];
  const token = advanceToken(phone, 't-1', updates);
  assert.ok(token && token.to && token.to !== 't-1', 'a token for the next row');
  const after = updates.reduce((s, u) => reduce(s, u), phone);
  const advanced = reduce(after, { type: 'READER_ADVANCED', ...token });
  assert.equal(chosenThreadId(advanced), token.to);
  assert.deepEqual(mapKeyToAction(advanced, { key: 's', inEditable: false }), { type: 'COMMAND_THREAD', id: token.to, action: 'snooze' });
});

test('an accepted command on an opened link chooses that thread, so the queue can advance from it', () => {
  const opened = reduce(reduce(linkedMail(), { type: 'OPEN_THREAD', id: 't-3', linkVisit: true }), { type: 'LINK_OPENED' });
  const update = { type: 'THREAD_TRASHED', id: 't-3' };
  const token = advanceToken(opened, 't-3', update);
  assert.ok(token && token.to !== 't-3', 'the token names the row after the opened link');
  const acting = reduce(opened, { type: 'READER_ACTING', id: 't-3' });
  const acted = reduce(acting, { type: 'READER_ACTED', id: 't-3', ok: true, visit: acting.linkHold.visit });
  assert.equal(acted.linkHold.tag, 'None');
  assert.equal(chosenThreadId(acted), 't-3');
  const advanced = reduce(reduce(acted, update), { type: 'READER_ADVANCED', ...token });
  assert.equal(chosenThreadId(advanced), token.to);
});

test('property: random actions let reads and single-thread keys reach only the chosen thread', () => {
  const actions = [
    { type: 'LINK_STARTED' }, { type: 'LINK_FAILED' }, { type: 'LINK_OPENED' }, { type: 'SYNC_AUTH_REQUIRED' },
    { type: 'THREADS_LOADED', threads: sampleThreads() }, { type: 'TRASH_LOADED', threads: sampleTrash() },
    { type: 'VIEWPORT_CHANGED', width: 390 }, { type: 'VIEWPORT_CHANGED', width: 1300 },
    { type: 'PALETTE_OPEN' }, { type: 'CLOSE_OR_BACK' }, { type: 'OPEN_SEARCH' }, { type: 'OPEN_AGENTS' },
    { type: 'OPEN_THREAD', id: 't-2', postVisit: true }, { type: 'OPEN_THREAD', id: 't-3', linkVisit: true },
    { type: 'NAVIGATE_MAIL', filter: 'inbox', fromHistory: true }, { type: 'NAVIGATE_MAIL', filter: 'all' },
    { type: 'OPEN_THREAD', id: 'missing' }, { type: 'SELECT_THREAD', id: 't-1' }, { type: 'SELECT_THREAD', id: 'missing' },
    { type: 'MOVE_SELECTION', delta: -1 }, { type: 'MOVE_SELECTION', delta: 1 },
    { type: 'SELECT_AGENT_CONVERSATION', key: 'thread:t-3' }, { type: 'OPEN_THREAD', id: 't-4' },
    { type: 'THREAD_UPSERT', thread: sampleThreads()[1] }, { type: 'THREAD_TRASHED', id: 't-1' }, { type: 'THREAD_TRASHED', id: 't-2' },
    { type: 'READER_CHOSE', id: 't-1' }, { type: 'READER_CHOSE', id: 't-3' }, { type: 'READER_ADVANCED', from: 't-1' },
  ];
  const moves = new Set(['OPEN_THREAD', 'SELECT_THREAD', 'MOVE_SELECTION', 'LINK_OPENED', 'READER_CHOSE', 'READER_ADVANCED',
    'SELECT_AGENT_CONVERSATION', 'READER_ACTED']);
  for (const start of [1280, 390]) {
    let s = reduce(createInitialState({ viewportWidth: start }), { type: 'THREADS_LOADED', threads: sampleThreads() });
    let seed = 4242 + start;
    for (let i = 0; i < 4096; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const action = actions[seed % actions.length];
      const before = s;
      s = reduce(s, action);
      const label = `${start} ${i} ${action.type}`;
      if (s.sync.tag === 'AuthRequired') assert.equal(s.chosen, null, label);
      else if (!moves.has(action.type) || action.linkVisit || action.postVisit) {
        // Only a reader choice moves the choice; a reset clears it.
        if (['LINK_STARTED', 'LINK_FAILED'].includes(action.type) && s !== before) assert.equal(s.chosen, null, label);
        else assert.equal(s.chosen, before.chosen, label);
      }
      for (const id of keyTargets(s)) assert.equal(id, chosenThreadId(s), label);
      if (action.type === 'READER_CHOSE' && s !== before) assert.equal(activeThreadOf(before)?.id ?? action.id, action.id, label);
    }
  }
});

test('random link and reader actions never expose a fallback during a hold', () => {
  const actions = [
    { type: 'LINK_STARTED' }, { type: 'LINK_FAILED' }, { type: 'LINK_OPENED' },
    { type: 'THREADS_LOADED', threads: sampleThreads() }, { type: 'TRASH_LOADED', threads: sampleTrash() },
    { type: 'VIEWPORT_CHANGED', width: 390 }, { type: 'VIEWPORT_CHANGED', width: 1300 },
    { type: 'PALETTE_OPEN' }, { type: 'CLOSE_OR_BACK' }, { type: 'OPEN_SEARCH' }, { type: 'OPEN_AGENTS' },
    { type: 'OPEN_THREAD', id: 't-2', postVisit: true }, { type: 'OPEN_THREAD', id: 't-3', linkVisit: true },
    { type: 'NAVIGATE_MAIL', filter: 'inbox', fromHistory: true }, { type: 'NAVIGATE_MAIL', filter: 'bad' },
    { type: 'NAVIGATE_MAIL', filter: 'all' }, { type: 'OPEN_THREAD', id: 'missing' },
    { type: 'SELECT_THREAD', id: 't-1' }, { type: 'SELECT_THREAD', id: 'missing' },
    { type: 'MOVE_SELECTION', delta: -1 }, { type: 'MOVE_SELECTION', delta: 1 },
    { type: 'SELECT_AGENT_CONVERSATION', key: 'thread:t-3' }, { type: 'OPEN_THREAD', id: 't-4' },
  ];
  let s = linkedMail(), seed = 98143;
  for (let i = 0; i < 4096; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const action = actions[seed % actions.length];
    const before = s;
    s = reduce(s, action);
    if (s.linkHold.tag === 'Held') {
      assert.equal(activeThreadOf(s), null, action.type);
      assert.equal(s.agentsSelectedConversation, null);
    } else if (s.linkHold.tag === 'Target' || s.linkHold.tag === 'Bound') {
      const active = activeThreadOf(s);
      if (active) assert.equal(active.id, s.linkHold.threadId);
    } else assert.equal(s.linkHold.tag, 'None');
    if (before !== s && !action.fromHistory && !action.postVisit && !action.linkVisit &&
        ['MOVE_SELECTION', 'OPEN_THREAD', 'SELECT_THREAD', 'NAVIGATE_MAIL', 'SELECT_AGENT_CONVERSATION'].includes(action.type)) {
      assert.equal(s.linkHold.tag, 'None', action.type);
      if (action.type === 'OPEN_THREAD' || action.type === 'SELECT_THREAD') {
        assert.equal(activeThreadOf(s)?.id, action.id, `accepted ${action.type} from ${before.view.tag}`);
      }
    }
  }
});

test('topic filters reset selection, reject invalid values and clear on sign-out', () => {
  let state = reduce(createInitialState(), {type:'OPEN_AGENTS'});
  assert.equal(state.topicFilter,'all');
  let seed=71;
  for (let i=0; i<2048; i++) {
    seed = (Math.imul(1664525,seed)+1013904223)>>>0;
    const filter=['unread','following','unassigned','direct','all','invalid'][seed%6];
    state=reduce(state,{type:'SELECT_AGENT_CONVERSATION',key:'thread:a'});
    const next=reduce(state,{type:'FILTER_TOPICS',filter});
    if (filter==='invalid') assert.equal(next,state);
    else {
      assert.equal(next.agentsSelectedConversation,null);
      assert.equal(next.topicFilter,filter);
    }
    state=next;
  }
  assert.equal(reduce(state,{type:'SYNC_AUTH_REQUIRED'}).topicFilter,'all');
});

test("Agents view transitions mode, agent filter toggle, conversation selection, and Escape back", () => {
  let s = createInitialState();
  s = reduce(s, { type: "OPEN_AGENTS" });
  assert.deepEqual(s.view, { tag: "Agents" });
  assert.equal(s.agentsMode, "conversations");

  s = reduce(s, { type: "SET_AGENTS_MODE", mode: "feed" });
  assert.equal(s.agentsMode, "feed");
  s = reduce(s, { type: "SET_AGENTS_MODE", mode: "invalid" });
  assert.equal(s.agentsMode, "feed");

  s = reduce(s, { type: "TOGGLE_AGENT_FILTER", handle: "release-bot" });
  assert.equal(s.agentsFilterHandle, "release-bot");
  s = reduce(s, { type: "TOGGLE_AGENT_FILTER", handle: "release-bot" });
  assert.equal(s.agentsFilterHandle, null);

  s = reduce(s, { type: "SELECT_AGENT_CONVERSATION", key: "release-bot::crucible-soak" });
  assert.equal(s.agentsSelectedConversation, "release-bot::crucible-soak");

  // First CLOSE_OR_BACK clears selected conversation; second returns to Mail
  s = reduce(s, { type: "CLOSE_OR_BACK" });
  assert.deepEqual(s.view, { tag: "Agents" });
  assert.equal(s.agentsSelectedConversation, null);

  s = reduce(s, { type: "CLOSE_OR_BACK" });
  assert.deepEqual(s.view, { tag: "Mail", filter: "inbox" });
});

test("reducer transitions view, closes drawer on navigation, and preserves split selection", () => {
  let s = createInitialState();
  s = reduce(s, { type: "THREADS_LOADED", threads: sampleThreads() });

  s = reduce(s, { type: "DRAWER_TOGGLE" });
  assert.equal(s.drawerOpen, true);

  s = reduce(s, { type: "NAVIGATE_MAIL", filter: "all" });
  assert.deepEqual(s.view, { tag: "Mail", filter: "all" });
  assert.equal(s.drawerOpen, false);
  assert.equal(s.selectedIndex, 0);

  s = reduce(s, { type: "OPEN_THREAD", id: "t-3" });
  assert.deepEqual(s.view, { tag: "Thread", id: "t-3" });
  assert.equal(s.activeThreadId, "t-3");
  assert.equal(s.drawerOpen, false);

  s = reduce(s, { type: "CLOSE_OR_BACK" });
  assert.deepEqual(s.view, { tag: "Mail", filter: "all" });
});

test("resizing maps readers to split Mail without changing the filter, held receipt or active thread", () => {
  const start = reduce(createInitialState({ viewportWidth: 834 }), { type: "THREADS_LOADED", threads: sampleThreads() });
  for (const filter of ["inbox", "all"]) {
    let s = reduce(start, { type: "NAVIGATE_MAIL", filter });
    s = reduce(s, { type: "OPEN_THREAD", id: "t-2" });
    s = reduce(s, { type: "VIEWPORT_CHANGED", width: 1024 });
    assert.equal(s.view.tag, "Mail");
    assert.equal(s.view.filter, filter);
    assert.equal(activeThreadOf(s).id, "t-2");
    assert.equal(isBulkSelecting(reduce(s, { type: "BULK_MODE_ENTER" })), true);
    s = reduce(s, mapKeyToAction(s, { key: "Enter" }));
    assert.equal(s.view.tag, "Mail");
    assert.equal(isBulkSelecting(reduce(s, { type: "BULK_MODE_ENTER" })), true);
    s = reduce(s, { type: "AFTER_SEND_HOLD", threadId: "t-2" });
    s = reduce(s, { type: "THREAD_PHASE_CHANGED", id: "t-2", state: { phase: "waiting_agent" } });
    for (const width of [1023, 767, 768, 1024, 1440, 320]) {
      s = reduce(s, { type: "VIEWPORT_CHANGED", width });
      assert.equal(s.view.tag, width >= 1024 ? "Mail" : "Thread");
      assert.equal(s.lastMailFilter, filter);
      assert.equal(activeThreadOf(s).id, "t-2");
      assert.equal(heldThreadId(s), "t-2");
    }
  }
});

test("widening follows a reader that moved out of the filter without opening a different thread", () => {
  let s = reduce(createInitialState({ viewportWidth: 390 }), { type: "THREADS_LOADED", threads: sampleThreads() });
  s = reduce(s, { type: "OPEN_THREAD", id: "t-2" });
  s = reduce(s, { type: "THREAD_PHASE_CHANGED", id: "t-2", state: { phase: "snoozed" } });
  s = reduce(s, { type: "VIEWPORT_CHANGED", width: 1194 });
  assert.equal(s.view.filter, "snoozed");
  assert.equal(activeThreadOf(s).id, "t-2");
  assert.equal(reduce(s, { type: "OPEN_THREAD", id: "not-loaded" }), s);
  assert.equal(reduce(s, { type: "VIEWPORT_CHANGED", width: NaN }), s);
});

test("viewport sequences preserve selection, separate passive lists from readers and contain the drawer", () => {
  const base = reduce(createInitialState({ viewportWidth: 1024 }), { type: "THREADS_LOADED", threads: sampleThreads() });
  const widths = [390, 767, 768, 834, 1023, 1024, 1194];
  for (const a of widths) for (const b of widths) for (const c of widths) {
    for (const mode of ["list", "reader", "bulk"]) {
      let s = mode === "bulk" ? reduce(base, { type: "BULK_TOGGLE", id: "t-2" }) : base;
      for (const width of [a, b, c]) {
        const tablet = width >= 768 && width < 1024;
        const reader = mode === "reader" && width < 1024;
        const keepDrawer = s.drawerOpen && tablet;
        s = reduce(s, { type: "VIEWPORT_CHANGED", width, reading: mode !== "list" });
        assert.equal(s.view.tag, reader ? "Thread" : "Mail");
        assert.equal(s.drawerOpen, keepDrawer);
        assert.deepEqual(s.selectedIds, mode === "bulk" ? ["t-2"] : []);
        assert.equal(s.activeThreadId, base.activeThreadId);
        assert.equal(s.selectedIndex, base.selectedIndex);
        s = reduce(s, { type: "DRAWER_TOGGLE" });
        assert.equal(s.drawerOpen, tablet && !reader && !keepDrawer);
        if (s.drawerOpen) {
          assert.equal(mapKeyToAction(s, { key: "Delete" }), null);
          assert.equal(reduce(s, mapKeyToAction(s, { key: "Escape" })).drawerOpen, false);
        }
      }
    }
  }
});

test("bulk selection toggles, selects all, clears on Escape or filter switch", () => {
  let s = reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() });
  s = reduce(s, { type: "BULK_TOGGLE", id: "t-1" });
  assert.deepEqual(s.selectedIds, ["t-1"]);

  s = reduce(s, { type: "BULK_TOGGLE", id: "t-2" });
  assert.deepEqual(s.selectedIds, ["t-1", "t-2"]);

  s = reduce(s, { type: "BULK_TOGGLE", id: "t-1" });
  assert.deepEqual(s.selectedIds, ["t-2"]);

  s = reduce(s, { type: "BULK_SELECT_ALL" });
  assert.deepEqual(s.selectedIds, ["t-1", "t-2"]);

  assert.deepEqual(mapKeyToAction(s, { key: "Escape" }), { type: "BULK_CLEAR" });
  s = reduce(s, { type: "BULK_CLEAR" });
  assert.deepEqual(s.selectedIds, []);

  s = reduce(s, { type: "BULK_TOGGLE", id: "t-1" });
  s = reduce(s, { type: "NAVIGATE_MAIL", filter: "snoozed" });
  assert.deepEqual(s.selectedIds, []);
});

test("trash, restore, and purge transitions update active and trashed lists cleanly", () => {
  let s = reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() });
  s = reduce(s, { type: "TRASH_LOADED", threads: sampleTrash() });
  assert.equal(mailFilterCounts(s.threads, s.trashedThreads).inbox, 2);
  assert.equal(mailFilterCounts(s.threads, s.trashedThreads).trash, 1);

  s = reduce(s, {
    type: "THREAD_TRASHED",
    id: "t-1",
    trashed_at: 2000,
    purge_at: 2000 + 86400 * 30,
    trashed_by: "owner",
  });
  assert.equal(mailFilterCounts(s.threads, s.trashedThreads).inbox, 1);
  assert.equal(mailFilterCounts(s.threads, s.trashedThreads).trash, 2);
  assert.equal(s.activeThreadId, "t-2");

  s = reduce(s, { type: "NAVIGATE_MAIL", filter: "trash" });
  const trashVisible = visibleThreads(s);
  assert.equal(trashVisible.length, 2);
  assert.equal(trashVisible[0].id, "t-1");

  s = reduce(s, { type: "THREAD_RESTORED", id: "t-1" });
  assert.equal(mailFilterCounts(s.threads, s.trashedThreads).inbox, 2);
  assert.equal(mailFilterCounts(s.threads, s.trashedThreads).trash, 1);

  s = reduce(s, { type: "THREAD_PURGED", id: "t-trash-1" });
  assert.equal(mailFilterCounts(s.threads, s.trashedThreads).trash, 0);
  assert.equal(visibleThreads(s).length, 0);
});

test("notice state supports undo metadata for safe trash restore", () => {
  let s = createInitialState();
  s = reduce(s, {
    type: "NOTICE_INFO",
    text: "Moved to Trash.",
    undo: { kind: "restore_threads", ids: ["t-1"] },
  });
  assert.equal(s.notice.tag, "Info");
  assert.equal(s.notice.text, "Moved to Trash.");
  assert.deepEqual(s.notice.undo, { kind: "restore_threads", ids: ["t-1"] });

  s = reduce(s, { type: "NOTICE_CLEAR" });
  assert.deepEqual(s.notice, { tag: "None" });
});

test("reducer ignores invalid filter values including removed settled and needs_you", () => {
  const s0 = createInitialState();
  const s1 = reduce(s0, { type: "NAVIGATE_MAIL", filter: "archive" });
  assert.deepEqual(s1.view, { tag: "Mail", filter: "inbox" });
  const s2 = reduce(s0, { type: "NAVIGATE_MAIL", filter: "settled" });
  assert.deepEqual(s2.view, { tag: "Mail", filter: "inbox" });
  const s3 = reduce(s0, { type: "NAVIGATE_MAIL", filter: "needs_you" });
  assert.deepEqual(s3.view, { tag: "Mail", filter: "inbox" });
});

test("reducer handles calm watercolor lifecycle transitions cleanly", () => {
  const painting = { id: "aic-114047", title: "Sunrise, Conway Castle" };
  let s = createInitialState();
  s = reduce(s, { type: "CALM_LOADING", painting });
  assert.deepEqual(s.calm, { tag: "Loading", painting });

  s = reduce(s, { type: "CALM_READY", painting });
  assert.deepEqual(s.calm, { tag: "Ready", painting });

  s = reduce(s, { type: "CALM_FALLBACK", painting });
  assert.deepEqual(s.calm, { tag: "Fallback", painting });

  s = reduce(s, { type: "CALM_HIDE" });
  assert.deepEqual(s.calm, { tag: "Hidden" });
});

test("reducer handles sync lifecycle transitions (Idle -> Connecting -> Live -> Offline -> Reconnecting)", () => {
  let s = createInitialState();
  assert.equal(syncDisplayOf(s.sync).visible, false);

  s = reduce(s, { type: "SYNC_CONNECTING" });
  assert.deepEqual(s.sync, { tag: "Connecting" });
  assert.equal(syncDisplayOf(s.sync).visible, false);

  s = reduce(s, { type: "SYNC_LIVE", cursor: 42 });
  assert.deepEqual(s.sync, { tag: "Live", cursor: 42 });
  assert.equal(syncDisplayOf(s.sync).visible, false);
  assert.equal(syncDisplayOf(s.sync).attr, "live");

  s = reduce(s, { type: "SYNC_AUTH_REQUIRED" });
  assert.deepEqual(s.sync, { tag: "AuthRequired" });
  assert.equal(syncDisplayOf(s.sync).visible, true);
  assert.equal(syncDisplayOf(s.sync).attr, "auth");
  assert.equal(syncDisplayOf(s.sync).text, "Sign in required");

  s = reduce(s, { type: "SYNC_OFFLINE", error: "connection lost" });
  assert.deepEqual(s.sync, { tag: "Offline", error: "connection lost" });
  assert.equal(syncDisplayOf(s.sync).visible, true);
  assert.match(syncDisplayOf(s.sync).text, /Offline/i);

  s = reduce(s, { type: "SYNC_CONNECTING" });
  assert.deepEqual(s.sync, { tag: "Reconnecting" });
  assert.equal(syncDisplayOf(s.sync).visible, true);
  assert.equal(syncDisplayOf(s.sync).text, "Reconnecting...");

  s = reduce(s, { type: "SYNC_ERROR", error: "auth expired" });
  assert.deepEqual(s.sync, { tag: "Error", error: "auth expired" });
  assert.equal(syncDisplayOf(s.sync).visible, true);
  assert.match(syncDisplayOf(s.sync).text, /auth expired/);
});

test("reducer updates thread phase via THREAD_PHASE_CHANGED and returns to inbox zero cleanly", () => {
  let s = reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() });
  assert.equal(mailFilterCounts(s.threads).inbox, 2);

  s = reduce(s, { type: "THREAD_PHASE_CHANGED", id: "t-1", state: { phase: "snoozed", wake_at: 9999 } });
  s = reduce(s, { type: "THREAD_PHASE_CHANGED", id: "t-2", state: { phase: "snoozed", wake_at: 9999 } });
  assert.equal(mailFilterCounts(s.threads).inbox, 0);
  assert.equal(visibleThreads(s).length, 0);
  assert.equal(s.activeThreadId, null);
});

test('complete summaries remove trashed artifacts and expired delivery records, partial updates do not', () => {
  const summary = report('one');
  const row = { ...summary, artifact: { id: summary.artifact_id, kind: 'markdown' }, delivery: { stage: 'sent' } };
  const loaded = reduce(createInitialState(), { type: 'THREADS_LOADED', threads: [row] });
  const partial = reduce(loaded, { type: 'THREAD_PHASE_CHANGED', id: row.id, state: { phase: 'inbox' } });
  assert.equal(partial.threads[0].delivery, row.delivery);
  assert.equal(partial.threads[0].artifact, row.artifact);
  const next = { id: row.id, record: row.record, message_count: 2, unread_for_human: true };
  const warm = reduce(partial, { type: 'THREADS_LOADED', threads: [next] });
  assert.deepEqual(mailFilterCounts(warm.threads), mailFilterCounts([next]));
  assert.equal(warm.threads[0].artifact_id, undefined);
  assert.equal(warm.threads[0].artifact_kind, undefined);
  assert.equal(warm.threads[0].artifact, null);
  assert.equal(warm.threads[0].delivery, undefined);
  const noDelivery = reduce(loaded, { type: 'THREADS_LOADED', threads: [summary] });
  assert.equal(noDelivery.threads[0].delivery, undefined);
  assert.equal(noDelivery.threads[0].artifact, row.artifact);
});

test("THREADS_LOADED preserves loaded artifact while adopting server approval and delivery state", () => {
  let s = createInitialState();
  s = reduce(s, {
    type: "THREAD_UPSERT",
    thread: {
      id: "t-1",
      slug: "release-check",
      title: "Release v0.4 checklist",
      artifact_id: "art-1",
      artifact: { id: "art-1", kind: "form", server_rev: 1, fields: [] },
      record: { state: { phase: "inbox" }, approval: { pending: true, approved_by: null } },
      delivery: { stage: "waiting_human", artifact_id: "art-1", updated_at: 300 },
      updated_at: 300,
    },
  });

  s = reduce(s, {
    type: "THREADS_LOADED",
    threads: [
      {
        id: "t-1",
        slug: "release-check",
        title: "Release v0.4 checklist",
        artifact_id: "art-1",
        artifact_kind: "form",
        record: { state: { phase: "waiting_agent" }, approval: { pending: false, approved_by: "human" } },
        delivery: { stage: "delivered", artifact_id: "art-1", delivered_to_handle: "release-bot", updated_at: 310 },
        updated_at: 310,
      },
    ],
  });

  assert.equal(s.threads[0].artifact_id, "art-1");
  assert.equal(s.threads[0].artifact.id, "art-1");
  assert.equal(s.threads[0].record.approval.approved_by, "human");
  assert.equal(s.threads[0].delivery.stage, "delivered");
  assert.equal(s.threads[0].delivery.delivered_to_handle, "release-bot");
});

test("keyboard shortcut dispatcher maps Cmd+K, j/k/x/Delete/Enter/c/s///Escape and removes e settle", () => {
  // The reader chose the row; after a page load alone, single-thread keys wait.
  const s = reduce(reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() }), { type: 'SELECT_THREAD', id: 't-1' });

  assert.deepEqual(mapKeyToAction(s, { key: "k", metaKey: true }), { type: "PALETTE_TOGGLE" });
  assert.deepEqual(mapKeyToAction(s, { key: "K", ctrlKey: true }), { type: "PALETTE_TOGGLE" });
  assert.deepEqual(mapKeyToAction(s, { key: "j" }), { type: "MOVE_SELECTION", delta: 1 });
  assert.deepEqual(mapKeyToAction(s, { key: "k" }), { type: "MOVE_SELECTION", delta: -1 });
  assert.deepEqual(mapKeyToAction(s, { key: "x" }), { type: "BULK_TOGGLE", id: "t-1" });
  assert.deepEqual(mapKeyToAction(s, { key: "Delete" }), { type: "TRASH_REQUEST", id: "t-1" });
  assert.deepEqual(mapKeyToAction(s, { key: "Backspace" }), { type: "TRASH_REQUEST", id: "t-1" });
  assert.deepEqual(mapKeyToAction(s, { key: "Enter" }), { type: "OPEN_THREAD", id: "t-1" });
  assert.equal(mapKeyToAction(s, { key: "c" }), null, "No shortcut to create a thread");
  assert.deepEqual(mapKeyToAction(s, { key: "s" }), { type: "COMMAND_THREAD", id: "t-1", action: "snooze" });
  assert.equal(mapKeyToAction(s, { key: "e" }), null);
  assert.deepEqual(mapKeyToAction(s, { key: "/" }), { type: "OPEN_SEARCH", query: "" });

  assert.equal(mapKeyToAction(s, { key: "j", inEditable: true }), null);
  assert.equal(mapKeyToAction(s, { key: "Delete", inEditable: true }), null);
  assert.deepEqual(mapKeyToAction(s, { key: "Escape", inEditable: true }), { type: "CLOSE_OR_BACK" });
  assert.deepEqual(mapKeyToAction(s, { key: "k", metaKey: true, inEditable: true }), { type: "PALETTE_TOGGLE" });

  const inTrash = reduce(s, { type: "NAVIGATE_MAIL", filter: "trash" });
  assert.equal(mapKeyToAction(inTrash, { key: "Delete" }), null);

  const withPalette = reduce(s, { type: "PALETTE_OPEN" });
  assert.deepEqual(mapKeyToAction(withPalette, { key: "Escape" }), { type: "PALETTE_CLOSE" });
  assert.equal(mapKeyToAction(withPalette, { key: "j" }), null);

  const inThread = reduce(s, { type: "OPEN_THREAD", id: "t-2" });
  assert.equal(mapKeyToAction(inThread, { key: "e" }), null);
  assert.deepEqual(mapKeyToAction(inThread, { key: "s" }), { type: "COMMAND_THREAD", id: "t-2", action: "snooze" });
  assert.deepEqual(mapKeyToAction(inThread, { key: "Delete" }), { type: "TRASH_REQUEST", id: "t-2" });
  assert.deepEqual(mapKeyToAction(inThread, { key: "Escape" }), { type: "CLOSE_OR_BACK" });
});

test("tap-guard blocks destructive shortcuts during typing bursts and key repeat, allows deliberate press", () => {
  let clock = 10000;
  const guard = createKeyGuard({ now: () => clock });

  assert.equal(guard.canRunDestructive({ repeat: false }).allowed, true);

  const rep = guard.canRunDestructive({ repeat: true });
  assert.equal(rep.allowed, false);
  assert.equal(rep.reason, "key_repeat");

  guard.recordKey("a", { inEditable: false });
  clock += 80;
  guard.recordKey("b", { inEditable: false });
  clock += 80;
  guard.recordKey("c", { inEditable: false });
  clock += 300;
  const blocked = guard.canRunDestructive({ repeat: false });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, "typing_burst");

  clock += 2100;
  assert.equal(guard.canRunDestructive({ repeat: false }).allowed, true);

  guard.recordKey("x", { inEditable: true });
  clock += 500;
  assert.equal(guard.canRunDestructive({ repeat: false }).allowed, false);
  clock += 1600;
  assert.equal(guard.canRunDestructive({ repeat: false }).allowed, true);
});

test("palette fuzzyScore and filterPaletteEntries rank filters, actions, and threads cleanly", () => {
  assert.ok(fuzzyScore("Move to Trash", "trash") > 0);
  assert.ok(fuzzyScore("Theme: Dark", "tdrk") > 0);
  assert.equal(fuzzyScore("Inbox", "zzz"), 0);

  const commands = [
    { id: "mail-inbox", group: "Mail", title: "Inbox", run: () => {} },
    { id: "mail-trash", group: "Mail", title: "Trash", run: () => {} },
    { id: "act-trash", group: "Actions", title: "Move to Trash", keywords: "delete remove", run: () => {} },
    { id: "theme-dark", group: "Appearance", title: "Theme: Dark", run: () => {} },
  ];
  const threads = sampleThreads();

  const defaultGroups = filterPaletteEntries(commands, threads, "");
  assert.ok(defaultGroups.some((g) => g.group === "Mail"));
  assert.ok(defaultGroups.some((g) => g.group === "Threads"));

  const trashSearch = filterPaletteEntries(commands, threads, "trash");
  const flatTitles = trashSearch.flatMap((g) => g.items.map((it) => it.title));
  assert.ok(flatTitles.includes("Trash"));
  assert.ok(flatTitles.includes("Move to Trash"));

  const threadSearch = filterPaletteEntries(commands, threads, "latency");
  const threadFlat = threadSearch.flatMap((g) => g.items.map((it) => it.title));
  assert.ok(threadFlat.includes("Storage latency audit"));
});

test("afterSend closed lifecycle holds submitted form through THREAD_UPSERT, THREADS_LOADED, and SSE phase changes", () => {
  assert.deepEqual(transitionAfterSend({ tag: "Idle" }, { type: "AFTER_SEND_RELEASE", threadId: "t-1" }), {
    tag: "Idle",
  });
  const held = transitionAfterSend(
    { tag: "Idle" },
    { type: "AFTER_SEND_HOLD", threadId: "t-1", submittedAt: 5000 },
  );
  assert.deepEqual(held, { tag: "Holding", threadId: "t-1", submittedAt: 5000 });
  assert.deepEqual(transitionAfterSend(held, { type: "AFTER_SEND_RELEASE", threadId: "other" }), held);
  assert.deepEqual(transitionAfterSend(held, { type: "AFTER_SEND_CLEAR" }), { tag: "Idle" });

  // Submit t-1 in inbox (t-2 also in inbox)
  let s = reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() });
  assert.equal(activeThreadOf(s)?.id, "t-1");

  s = reduce(s, { type: "AFTER_SEND_HOLD", threadId: "t-1", submittedAt: 10_000 });
  assert.deepEqual(s.afterSend, { tag: "Holding", threadId: "t-1", submittedAt: 10_000 });
  assert.equal(heldThreadId(s), "t-1");

  // Server moves t-1 out of inbox via THREAD_UPSERT, SSE THREAD_PHASE_CHANGED, and THREADS_LOADED
  const updatedT1 = {
    ...s.threads.find((t) => t.id === "t-1"),
    record: { state: { phase: "waiting_agent", target: "any" }, approval: { pending: false, approved_by: "human" } },
    delivery: { stage: "sent", artifact_id: "art-1", updated_at: 305 },
  };
  s = reduce(s, { type: "THREAD_UPSERT", thread: updatedT1 });
  assert.equal(visibleThreads(s).map((t) => t.id).includes("t-1"), false);
  assert.equal(s.activeThreadId, "t-1");
  assert.equal(activeThreadOf(s)?.id, "t-1");

  s = reduce(s, {
    type: "THREAD_PHASE_CHANGED",
    id: "t-1",
    state: { phase: "working", owner: "release-bot" },
    approval: { pending: false, approved_by: "human" },
    delivery: { stage: "delivered", artifact_id: "art-1", delivered_to_handle: "release-bot", updated_at: 306 },
  });
  assert.equal(activeThreadOf(s)?.id, "t-1");
  assert.equal(activeThreadOf(s)?.delivery?.stage, "delivered");

  s = reduce(s, {
    type: "THREADS_LOADED",
    threads: s.threads.map((t) => (t.id === "t-1" ? { ...t, updated_at: 307 } : t)),
  });
  assert.equal(activeThreadOf(s)?.id, "t-1");

  // Releasing hold advances to the next inbox thread (t-2)
  s = reduce(s, { type: "AFTER_SEND_RELEASE", threadId: "t-1" });
  assert.deepEqual(s.afterSend, { tag: "Idle" });
  assert.equal(s.activeThreadId, "t-2");
  assert.equal(activeThreadOf(s)?.id, "t-2");
});

test("afterSend holds last inbox item open through Inbox Zero and advances to Inbox Zero on release", () => {
  const onlyOne = [sampleThreads()[0]];
  let s = reduce(createInitialState(), { type: "THREADS_LOADED", threads: onlyOne });
  assert.equal(activeThreadOf(s)?.id, "t-1");

  s = reduce(s, { type: "AFTER_SEND_HOLD", threadId: "t-1", submittedAt: 20_000 });
  s = reduce(s, {
    type: "THREAD_PHASE_CHANGED",
    id: "t-1",
    state: { phase: "waiting_agent", target: "any" },
    approval: { pending: false, approved_by: "human" },
    delivery: { stage: "sent", artifact_id: "art-1", updated_at: 310 },
  });

  // Inbox filter list is now empty, yet activeThreadOf keeps t-1 visible during hold
  assert.equal(visibleThreads(s).length, 0);
  assert.equal(activeThreadOf(s)?.id, "t-1");

  // Release transitions cleanly to Inbox Zero
  s = reduce(s, { type: "AFTER_SEND_RELEASE", threadId: "t-1" });
  assert.deepEqual(s.afterSend, { tag: "Idle" });
  assert.equal(s.activeThreadId, null);
  assert.equal(activeThreadOf(s), null);
});

test("receipt persists across updates until the reader navigates away", () => {
  let s = reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() });
  s = reduce(s, { type: "AFTER_SEND_HOLD", threadId: "t-1", submittedAt: 30_000 });
  s = reduce(s, {
    type: "THREAD_PHASE_CHANGED",
    id: "t-1",
    state: { phase: "waiting_agent", target: "any" },
    approval: { pending: false, approved_by: "human" },
  });
  assert.equal(activeThreadOf(s)?.id, "t-1");
  assert.equal(s.afterSend.tag, "Holding");

  // Navigating to another thread clears Staying
  s = reduce(s, { type: "SELECT_THREAD", id: "t-2" });
  assert.deepEqual(s.afterSend, { tag: "Idle" });
  assert.equal(activeThreadOf(s)?.id, "t-2");

  // Navigating to another filter or view also clears afterSend
  s = reduce(s, { type: "AFTER_SEND_HOLD", threadId: "t-2", submittedAt: 31_000 });
  s = reduce(s, { type: "NAVIGATE_MAIL", filter: "all" });
  assert.deepEqual(s.afterSend, { tag: "Idle" });

  s = reduce(s, { type: "AFTER_SEND_HOLD", threadId: "t-2", submittedAt: 32_000 });
  s = reduce(s, { type: "OPEN_AGENTS" });
  assert.deepEqual(s.afterSend, { tag: "Idle" });
});

test("mobile Thread view opened from inbox advances to next inbox thread or inbox list on AFTER_SEND_RELEASE", () => {
  let s = reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() });
  s = reduce(s, { type: "OPEN_THREAD", id: "t-1" });
  assert.deepEqual(s.view, { tag: "Thread", id: "t-1" });

  s = reduce(s, { type: "AFTER_SEND_HOLD", threadId: "t-1", submittedAt: 40_000 });
  s = reduce(s, {
    type: "THREAD_PHASE_CHANGED",
    id: "t-1",
    state: { phase: "waiting_agent", target: "any" },
    approval: { pending: false, approved_by: "human" },
  });
  assert.deepEqual(s.view, { tag: "Thread", id: "t-1" });
  assert.equal(activeThreadOf(s)?.id, "t-1");

  // Release with another inbox item opens next inbox item t-2
  s = reduce(s, { type: "AFTER_SEND_RELEASE", threadId: "t-1" });
  assert.deepEqual(s.afterSend, { tag: "Idle" });
  assert.deepEqual(s.view, { tag: "Thread", id: "t-2" });

  // Submit last inbox item t-2 in Thread view -> release returns to Mail inbox
  s = reduce(s, { type: "AFTER_SEND_HOLD", threadId: "t-2", submittedAt: 42_000 });
  s = reduce(s, {
    type: "THREAD_PHASE_CHANGED",
    id: "t-2",
    state: { phase: "waiting_agent", target: "any" },
    approval: { pending: false, approved_by: "human" },
  });
  s = reduce(s, { type: "AFTER_SEND_RELEASE", threadId: "t-2" });
  assert.deepEqual(s.afterSend, { tag: "Idle" });
  assert.deepEqual(s.view, { tag: "Mail", filter: "inbox" });
  assert.equal(activeThreadOf(s), null);
});

test("keyboard shortcuts during Holding target open held thread, never unseen inbox item, and L6 guards hold/trash", () => {
  // The reader chose t-1 and replied in it.
  let s = reduce(reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() }), { type: 'SELECT_THREAD', id: 't-1' });

  // L6: AFTER_SEND_HOLD ignores missing or trashed thread IDs
  s = reduce(s, { type: "AFTER_SEND_HOLD", threadId: "missing-thread", submittedAt: 1000 });
  assert.deepEqual(s.afterSend, { tag: "Idle" });

  // Hold t-1 and move t-1 out of inbox so list[0] is now t-2
  s = reduce(s, { type: "AFTER_SEND_HOLD", threadId: "t-1", submittedAt: 50_000 });
  s = reduce(s, {
    type: "THREAD_PHASE_CHANGED",
    id: "t-1",
    state: { phase: "waiting_agent", target: "any" },
    approval: { pending: false, approved_by: "human" },
  });
  assert.equal(visibleThreads(s)[0]?.id, "t-2");
  assert.equal(activeThreadOf(s)?.id, "t-1");

  // H1: s, Delete, Backspace, #, Enter must target held t-1. x checks only the thread on
  // screen: t-2 is not selected, so x must not check it (a later Delete would trash it).
  assert.deepEqual(mapKeyToAction(s, { key: "s" }), { type: "COMMAND_THREAD", id: "t-1", action: "snooze" });
  assert.deepEqual(mapKeyToAction(s, { key: "Delete" }), { type: "TRASH_REQUEST", id: "t-1" });
  assert.deepEqual(mapKeyToAction(s, { key: "Backspace" }), { type: "TRASH_REQUEST", id: "t-1" });
  assert.deepEqual(mapKeyToAction(s, { key: "#" }), { type: "TRASH_REQUEST", id: "t-1" });
  assert.deepEqual(mapKeyToAction(s, { key: "Enter" }), { type: "OPEN_THREAD", id: "t-1" });
  assert.equal(mapKeyToAction(s, { key: "x" }), null);


  // L6: THREAD_UPSERT with trashed_at clears afterSend for held thread
  const trashedT1 = { ...s.threads.find((t) => t.id === "t-1"), trashed_at: 9999 };
  s = reduce(s, { type: "THREAD_UPSERT", thread: trashedT1 });
  assert.deepEqual(s.afterSend, { tag: "Idle" });
  assert.equal(activeThreadOf(s)?.id, "t-2");
});

test("state machine stays invariant under randomized action sequences (property check)", () => {
  const validViews = new Set(["Mail", "Thread", "Agents", "Search", "Settings"]);
  const validFilters = new Set(MAIL_FILTERS);
  const validModes = new Set(AGENTS_MODES);
  const validCalms = new Set(["Hidden", "Loading", "Ready", "Fallback"]);
  const validSyncs = new Set(["Idle", "Connecting", "Reconnecting", "Live", "AuthRequired", "Offline", "Error"]);
  const validAfterSends = new Set(["Idle", "Holding"]);
  const validThemes = new Set(["system", "light", "dark"]);
  const validPalettes = new Set(["Closed", "Open"]);
  const validBulkModes = new Set(["Off", "Selecting"]);
  const actions = [
    { type: "THREADS_LOADED", threads: sampleThreads() },
    { type: "TRASH_LOADED", threads: sampleTrash() },
    { type: "NAVIGATE_MAIL", filter: "inbox" },
    { type: "NAVIGATE_MAIL", filter: "artifacts" },
    { type: "NAVIGATE_MAIL", filter: "snoozed" },
    { type: "NAVIGATE_MAIL", filter: "all" },
    { type: "NAVIGATE_MAIL", filter: "trash" },
    { type: "NAVIGATE_MAIL", filter: "settled" },
    { type: "NAVIGATE_MAIL", filter: "bogus" },
    { type: "OPEN_AGENTS" },
    { type: "SET_AGENTS_MODE", mode: "conversations" },
    { type: "SET_AGENTS_MODE", mode: "feed" },
    { type: "SET_AGENTS_MODE", mode: "bogus" },
    { type: "TOGGLE_AGENT_FILTER", handle: "release-bot" },
    { type: "SELECT_AGENT_CONVERSATION", key: "release-bot::crucible-soak" },
    { type: "PASSWORD_STATUS_UPDATED", passwordSource: "none", passwordlessLan: true, canRemovePassword: false },
    { type: "PASSWORD_STATUS_UPDATED", passwordSource: "stored", passwordlessLan: false, canRemovePassword: true },
    { type: "PASSWORD_STATUS_UPDATED", passwordSource: "bogus" },
    { type: "MOVE_SELECTION", delta: 1 },
    { type: "MOVE_SELECTION", delta: -1 },
    { type: "BULK_MODE_ENTER" },
    { type: "BULK_MODE_EXIT" },
    { type: "BULK_TOGGLE", id: "t-1" },
    { type: "BULK_SELECT_ALL" },
    { type: "BULK_CLEAR" },
    { type: "THREAD_TRASHED", id: "t-1", trashed_at: 2000, purge_at: 2000 + 86400 * 30 },
    { type: "THREAD_RESTORED", id: "t-1" },
    { type: "THREAD_PURGED", id: "t-trash-1" },
    { type: "SET_LIST_WIDTH", width: 200 },
    { type: "SET_LIST_WIDTH", width: 410 },
    { type: "SET_LIST_WIDTH", width: 800 },
    { type: "PALETTE_OPEN" },
    { type: "PALETTE_CLOSE" },
    { type: "PALETTE_TOGGLE" },
    { type: "OPEN_THREAD", id: "t-1" },
    { type: "OPEN_SEARCH", query: "audit" },
    { type: "OPEN_SETTINGS" },
    { type: "SET_THEME", theme: "dark" },
    { type: "SET_THEME", theme: "light" },
    { type: "SET_THEME", theme: "invalid" },
    { type: "DRAWER_TOGGLE" },
    { type: "CLOSE_OR_BACK" },
    { type: "SYNC_CONNECTING" },
    { type: "SYNC_RECONNECTING" },
    { type: "SYNC_LIVE", cursor: 7 },
    { type: "SYNC_AUTH_REQUIRED" },
    { type: "SYNC_OFFLINE", error: "timeout" },
    { type: "SYNC_ERROR", error: "denied" },
    { type: "CALM_LOADING", painting: { id: "p-1" } },
    { type: "CALM_READY", painting: { id: "p-1" } },
    { type: "CALM_FALLBACK", painting: { id: "p-1" } },
    { type: "CALM_HIDE" },
    { type: "AFTER_SEND_HOLD", threadId: "t-1", submittedAt: 50_000 },

    { type: "AFTER_SEND_RELEASE", threadId: "t-1" },
    { type: "AFTER_SEND_CLEAR" },
  ];

  let s = createInitialState();
  let rng = 0x5eed1234;
  for (let i = 0; i < 400; i++) {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    s = reduce(s, actions[rng % actions.length]);
    assert.ok(validViews.has(s.view.tag));
    if (s.view.tag === "Mail") {
      assert.ok(validFilters.has(s.view.filter));
    }
    assert.ok(validFilters.has(s.lastMailFilter));
    assert.ok(validModes.has(s.agentsMode));
    assert.ok(validCalms.has(s.calm.tag));
    assert.ok(validSyncs.has(s.sync.tag));
    assert.ok(validAfterSends.has(s.afterSend.tag));
    if (s.afterSend.tag === "Holding") {
      assert.equal(typeof s.afterSend.threadId, "string");
      assert.ok(s.afterSend.threadId.length > 0);
      assert.ok(Number.isFinite(s.afterSend.submittedAt));

    }
    assert.ok(validThemes.has(s.theme));
    assert.ok(validPalettes.has(s.palette.tag));
    assert.equal(typeof s.drawerOpen, "boolean");
    assert.equal(s.isDefaultPassword, false);
    assert.ok(["unknown", "stored", "env", "none"].includes(s.passwordSource));
    assert.equal(s.passwordConfigured, s.passwordSource !== "none");
    if (s.passwordConfigured) assert.equal(s.passwordlessLan, false);
    if (s.canRemovePassword) assert.equal(s.passwordSource, "stored");
    assert.ok(s.selectedIndex >= 0);
    assert.ok(s.listWidth >= MIN_LIST_WIDTH && s.listWidth <= MAX_LIST_WIDTH);
    assert.ok(Array.isArray(s.selectedIds));
    assert.ok(validBulkModes.has(s.bulkMode.tag));
    const bulkAllowed = s.view.tag === "Mail" && s.view.filter !== "trash" && visibleThreads(s).length > 0;
    if (!bulkAllowed) {
      assert.deepEqual(s.bulkMode, { tag: "Off" });
      assert.deepEqual(s.selectedIds, []);
      assert.equal(isBulkSelecting(s), false);
    } else if (s.selectedIds.length > 0) {
      assert.deepEqual(s.bulkMode, { tag: "Selecting" });
      assert.equal(isBulkSelecting(s), true);
    }
  }
});

test("closed bulkMode lifecycle enforces atomic invariants across SSE empty-inbox, Trash, and non-Mail views", () => {
  let s = createInitialState();
  // Empty inbox rejects BULK_MODE_ENTER, BULK_TOGGLE, BULK_SELECT_ALL
  s = reduce(s, { type: "BULK_MODE_ENTER" });
  assert.deepEqual(s.bulkMode, { tag: "Off" });
  s = reduce(s, { type: "BULK_TOGGLE", id: "t-1" });
  assert.deepEqual(s.bulkMode, { tag: "Off" });
  assert.deepEqual(s.selectedIds, []);
  s = reduce(s, { type: "BULK_SELECT_ALL" });
  assert.deepEqual(s.bulkMode, { tag: "Off" });
  assert.deepEqual(s.selectedIds, []);

  s = reduce(s, { type: "THREADS_LOADED", threads: sampleThreads() });
  s = reduce(s, { type: "BULK_MODE_ENTER" });
  assert.deepEqual(s.bulkMode, { tag: "Selecting" });
  assert.equal(isBulkSelecting(s), true);

  s = reduce(s, { type: "BULK_TOGGLE", id: "t-1" });
  assert.deepEqual(s.selectedIds, ["t-1"]);
  assert.deepEqual(s.bulkMode, { tag: "Selecting" });

  // Unchecking last item while explicitly in Selecting mode keeps mode active until exited
  s = reduce(s, { type: "BULK_TOGGLE", id: "t-1" });
  assert.deepEqual(s.selectedIds, []);
  assert.deepEqual(s.bulkMode, { tag: "Selecting" });

  // SSE emptying Inbox while in Selecting mode MUST clear bulkMode + selectedIds so filter bar is never locked out!
  s = reduce(s, { type: "BULK_TOGGLE", id: "t-1" });
  s = reduce(s, {
    type: "THREADS_LOADED",
    threads: sampleThreads().filter((t) => t.record.state.phase !== "inbox"),
  });
  assert.equal(visibleThreads(s).length, 0);
  assert.deepEqual(s.bulkMode, { tag: "Off" });
  assert.deepEqual(s.selectedIds, []);
  assert.equal(isBulkSelecting(s), false);

  // Non-Mail views (Agents, Search, Settings, Thread, NAVIGATE_BUCKET working) clear BOTH bulkMode and selectedIds
  for (const navAction of [
    { type: "OPEN_AGENTS" },
    { type: "OPEN_PEERS" },
    { type: "OPEN_SEARCH", query: "x" },
    { type: "OPEN_SETTINGS" },
    { type: "OPEN_THREAD", id: "t-1" },
    { type: "NAVIGATE_BUCKET", bucket: "working" },
  ]) {
    let m = reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() });
    m = reduce(m, { type: "BULK_TOGGLE", id: "t-1" });
    assert.deepEqual(m.selectedIds, ["t-1"]);
    m = reduce(m, navAction);
    assert.deepEqual(m.bulkMode, { tag: "Off" });
    assert.deepEqual(m.selectedIds, []);
    assert.equal(isBulkSelecting(m), false);
    // Attempting BULK_MODE_ENTER / BULK_TOGGLE / BULK_SELECT_ALL while outside Mail is rejected
    m = reduce(m, { type: "BULK_MODE_ENTER" });
    m = reduce(m, { type: "BULK_TOGGLE", id: "t-1" });
    m = reduce(m, { type: "BULK_SELECT_ALL" });
    assert.deepEqual(m.bulkMode, { tag: "Off" });
    assert.deepEqual(m.selectedIds, []);
  }

  // Escape / CLOSE_OR_BACK exits Selecting mode cleanly
  let e = reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() });
  e = reduce(e, { type: "BULK_MODE_ENTER" });
  e = reduce(e, { type: "CLOSE_OR_BACK" });
  assert.deepEqual(e.bulkMode, { tag: "Off" });
  assert.equal(isBulkSelecting(e), false);

  // Trash filter refuses BULK_MODE_ENTER, BULK_TOGGLE, BULK_SELECT_ALL
  e = reduce(e, { type: "TRASH_LOADED", threads: sampleTrash() });
  e = reduce(e, { type: "NAVIGATE_MAIL", filter: "trash" });
  e = reduce(e, { type: "BULK_MODE_ENTER" });
  e = reduce(e, { type: "BULK_TOGGLE", id: "t-trash-1" });
  e = reduce(e, { type: "BULK_SELECT_ALL" });
  assert.deepEqual(e.bulkMode, { tag: "Off" });
  assert.deepEqual(e.selectedIds, []);
  assert.equal(isBulkSelecting(e), false);
});

test("standalone Artifact view uses a closed tagged union with requestId guards, viewport stability, and Escape back", () => {
  let s = createInitialState({ viewportWidth: 1440 });
  s = reduce(s, { type: "THREADS_LOADED", threads: sampleThreads() });
  s = reduce(s, { type: "BULK_TOGGLE", id: "t-1" });
  assert.equal(isBulkSelecting(s), true);

  // Invalid empty ID is ignored.
  assert.equal(reduce(s, { type: "OPEN_ARTIFACT", id: "  " }), s);

  // Loading state clears bulk mode, palette, drawer, and afterSend.
  s = reduce(s, { type: "OPEN_ARTIFACT", id: "art-standalone-1", requestId: 10 });
  assert.deepEqual(s.view, { tag: "Artifact", id: "art-standalone-1", phase: "Loading", requestId: 10 });
  assert.equal(isBulkSelecting(s), false);
  assert.deepEqual(s.selectedIds, []);
  assert.equal(s.drawerOpen, false);
  assert.deepEqual(s.palette, { tag: "Closed" });
  assert.equal(activeThreadOf(s), null);

  // Stale requestId or mismatched ID cannot overwrite the active loading view.
  const artifact = { id: "art-standalone-1", kind: "markdown", title: "Audit", markdown: "# Audit" };
  assert.equal(
    reduce(s, { type: "ARTIFACT_LOADED", id: "art-standalone-1", requestId: 9, artifact }),
    s,
  );
  assert.equal(
    reduce(s, { type: "ARTIFACT_LOADED", id: "art-other", requestId: 10, artifact }),
    s,
  );
  assert.equal(
    reduce(s, { type: "ARTIFACT_FAILED", id: "art-standalone-1", requestId: 9, error: "Not found", status: 404 }),
    s,
  );

  // Matching requestId transitions Loading -> Ready.
  const ready = reduce(s, { type: "ARTIFACT_LOADED", id: "art-standalone-1", requestId: 10, artifact });
  assert.deepEqual(ready.view, { tag: "Artifact", id: "art-standalone-1", phase: "Ready", artifact });

  // In-place update (e.g. comment/review) updates Ready artifact without a requestId.
  const updatedArt = { ...artifact, comments: [{ id: "c-1", body: "Noted" }] };
  const updated = reduce(ready, { type: "ARTIFACT_LOADED", id: "art-standalone-1", artifact: updatedArt });
  assert.equal(updated.view.phase, "Ready");
  assert.equal(updated.view.artifact.comments.length, 1);

  // Resizing between split, tablet, and phone keeps the standalone Artifact view intact.
  const tablet = reduce(updated, { type: "VIEWPORT_CHANGED", width: 834 });
  assert.equal(tablet.viewport, "tablet");
  assert.equal(tablet.view.tag, "Artifact");
  assert.equal(tablet.view.phase, "Ready");
  // Drawer toggle is blocked in standalone Artifact view on tablet (same as Thread).
  assert.equal(reduce(tablet, { type: "DRAWER_TOGGLE" }).drawerOpen, false);
  const phone = reduce(tablet, { type: "VIEWPORT_CHANGED", width: 390 });
  assert.equal(phone.viewport, "phone");
  assert.equal(phone.view.tag, "Artifact");

  // Error phase captures status and message cleanly.
  const failed = reduce(s, {
    type: "ARTIFACT_FAILED",
    id: "art-standalone-1",
    requestId: 10,
    error: "Artifact not found.",
    status: 404,
  });
  assert.deepEqual(failed.view, {
    tag: "Artifact",
    id: "art-standalone-1",
    phase: "Error",
    error: "Artifact not found.",
    status: 404,
  });

  // Error phase rejects ARTIFACT_LOADED without a fresh OPEN_ARTIFACT.
  assert.equal(
    reduce(failed, { type: "ARTIFACT_LOADED", id: "art-standalone-1", artifact }),
    failed,
  );

  // Opening directly with preloaded artifact jumps straight to Ready.
  const direct = reduce(s, { type: "OPEN_ARTIFACT", id: "art-standalone-2", artifact: { id: "art-standalone-2", kind: "card", title: "Card" } });
  assert.deepEqual(direct.view, {
    tag: "Artifact",
    id: "art-standalone-2",
    phase: "Ready",
    artifact: { id: "art-standalone-2", kind: "card", title: "Card" },
  });

  // CLOSE_OR_BACK closes an open palette first while staying in Artifact view.
  const withPalette = reduce(direct, { type: "PALETTE_OPEN" });
  assert.equal(withPalette.palette.tag, "Open");
  const closedPalette = reduce(withPalette, { type: "CLOSE_OR_BACK" });
  assert.equal(closedPalette.palette.tag, "Closed");
  assert.equal(closedPalette.view.tag, "Artifact");

  // Escape / CLOSE_OR_BACK returns cleanly to last Mail filter.
  const backAction = mapKeyToAction(closedPalette, { key: "Escape", inEditable: false });
  assert.deepEqual(backAction, { type: "CLOSE_OR_BACK" });
  const back = reduce(closedPalette, backAction);
  assert.deepEqual(back.view, { tag: "Mail", filter: "inbox" });

  // SYNC_AUTH_REQUIRED exits Artifact view back to Mail so auth gate does not retain stale artifact data.
  const authedOut = reduce(ready, { type: "SYNC_AUTH_REQUIRED" });
  assert.equal(authedOut.sync.tag, "AuthRequired");
  assert.deepEqual(authedOut.view, { tag: "Mail", filter: "inbox" });
});

test('malformed thread and artifact routes do not fall through to Mail or a query link', () => {
  for (const hash of ['#/thread/', '#/thread/t-1/', '#/artifact/', '#/artifact/a%20b', '#/artifact/' + 'a'.repeat(129),
    '#/thread?id=missing', '#/artifact?id=missing', '#/thread%2Fmissing', '#/artifact%2Fmissing', '#thread/t-1/', '#/THREAD/t-1',
    '#%2Fthread%2Ft-1', '#%2Fartifact%2Fa-1', '#//thread/t-1/post/p-1', '#//artifact/a-1', '#///thread/t-1',
    '#%2Fthread%2Ft-1%2', '#/artifact%2Fa-1%ff', '#%2fTHREAD%2ft-1%zz',
    '#%2Fthread%2', '#%2Fartifact%2GART', '#/%74hread%ZZ/t-1', '#/thread%ff/t-1', '#%252Fthread%252Ft-1',
    '#%2Fthread%2001a2', '#/artifact%2001a2', '#/thread%20/t-1', '#/artifact%20/a-1', '#/thread.t-1',
    '#%2Fthread%3001a2', '#%2Fartifact%3001a2', '#%2Fthread%5F01', '#%2Fthread%7e01', '#%2Fthread%2Fpost%3001',
    '#%20/thread/t-1/post/p-1', '#/%20artifact/a-1', '# /thread/t-1', '#\t/artifact/a-1',
    '#' + [1, 2, 3, 4, 5, 6].reduce(text => encodeURIComponent(text), '/thread/t-1'),
    '#%C2%A0/thread/t-1/post/p-1', '#/%C2%A0artifact/a-1', '#%E2%80%89/thread/t-1', '#%E3%80%80/thread/t-1',
    '##/thread/t-1/post/p-1', '#%2thread/t-1', '#%C2%A0%2Fthread%2Ft-1',
    '#%2artifact/a-1', '#/%A0artifact/a-1', '#%ff/thread/t-1/post/p-1', '#%2F%2artifact/a-1', '#/%E2%80/thread/t-1', '#/%ZZ/thread/t-1',
    '#%2art%69fact/a-1', '#%2%61%72%74%69%66%61%63%74%2Fa-1', '#%ff%E3%80%80%E3%80%80%E3%80%80/thread/t-1/post/p-1',
    '#%aartifact/a-1', '#%2t%68read/t-1', '#/thread01a2/post/p-1', '#/thread01a2', '#/artifact01a2', '#thread01a2/post/p-1',
    '#thread01a2f3c4-8b98-74fb-b655-02d97917d75e', '#artifact01a2f3c4-8b98-74fb-b655-02d97917d75e', '#/t%Fhread/t-1/post/p-1', '#/art%Fifact/a-1']) {
    assert.deepEqual(parseHashDeepLink(hash), { kind: 'malformed' });
    assert.deepEqual(parseDeepLinkLocation('?artifact=valid', hash), { kind: 'malformed' });
  }
});

test('an artifact query key in another form is a broken artifact link', () => {
  for (const search of ['?artifact%3Da-1', '?artifact%20=a-1', '?Artifact=a-1', '?%2artifact=a-1', '?artifact=', '?artifact=a%20b', '?x=1&artifact%3D=a-1',
    '?art%2569fact=a-1', '?%2561%2572%2574%2569%2566%2561%2563%2574=a-1', '?art%Fifact=a-1']) {
    assert.equal(hasArtifactQuery(search), true, search);
  }
  for (const search of ['', '?demo=1', '?q=artifact', '?view=artifacts-list'.replace('artifacts-list', 'list')]) {
    assert.equal(hasArtifactQuery(search), false, search);
  }
  assert.deepEqual(parseDeepLinkLocation('?artifact=a-1', ''), { kind: 'artifact', id: 'a-1' });
});

test('page anchors that only start with a route name stay plain anchors', () => {
  for (const hash of ['#thread-intro', '#artifacts', '#forum-stream', '#reply-text', '#threads', '#thread_notes', '#artifact2', '#caf%C3%A9-thread', '#%E2%9C%93-done']) assert.equal(parseHashDeepLink(hash), null, hash);
});

test('a command result releases only the visit that started it', () => {
  const opened = reduce(reduce(linkedMail(), { type: 'OPEN_THREAD', id: 't-2', linkVisit: true }), { type: 'LINK_OPENED' });
  const acting = reduce(opened, { type: 'READER_ACTING', id: 't-2' });
  const oldVisit = acting.linkHold.visit;
  assert.ok(oldVisit, 'a bound link has a visit token');
  // Back and Forward start a new visit to the same thread while the old command runs.
  const again = reduce(reduce(reduce(acting, { type: 'LINK_STARTED' }), { type: 'OPEN_THREAD', id: 't-2', linkVisit: true }), { type: 'LINK_OPENED' });
  assert.equal(again.linkHold.tag, 'Bound');
  assert.notEqual(again.linkHold.visit, oldVisit);
  const late = reduce(again, { type: 'READER_ACTED', id: 't-2', ok: true, visit: oldVisit });
  assert.equal(late.linkHold, again.linkHold, 'an old result cannot release the new visit');
  const lateRejected = reduce(reduce(again, { type: 'THREADS_LOADED', threads: sampleThreads().slice(0, 1) }), { type: 'READER_ACTED', id: 't-2', ok: false, visit: oldVisit });
  assert.equal(activeThreadOf(lateRejected), null, 'no fallback after an old rejection');
  const own = reduce(again, { type: 'READER_ACTED', id: 't-2', ok: true, visit: again.linkHold.visit });
  assert.equal(own.linkHold.tag, 'None');
});

test('the queue keeps its place while a command on a bound thread runs', () => {
  const threads = sampleThreads();
  const loaded = reduce(createInitialState({ viewportWidth: 1280 }), { type: 'THREADS_LOADED', threads });
  const mail = reduce(loaded, { type: 'NAVIGATE_MAIL', filter: 'all' });
  const list = visibleThreads(mail).map(t => t.id);
  assert.ok(list.length >= 3, 'precondition: three rows');
  const middle = list[1];
  const opened = reduce(reduce(reduce(mail, { type: 'LINK_STARTED' }), { type: 'OPEN_THREAD', id: middle, linkVisit: true }), { type: 'LINK_OPENED' });
  const acting = reduce(opened, { type: 'READER_ACTING', id: middle });
  const removed = reduce(acting, { type: 'THREADS_LOADED', threads: threads.filter(t => t.id !== middle) });
  const done = reduce(removed, { type: 'READER_ACTED', id: middle, ok: true, visit: acting.linkHold.visit });
  assert.equal(activeThreadOf(done)?.id, list[2], 'the next row, not the first');
});

test("parseDeepLinkLocation gives hash routes precedence over ?artifact= and ignores plain fragment anchors", () => {
  // Hash route overrides lingering ?artifact= query param.
  assert.deepEqual(
    parseDeepLinkLocation("?artifact=art-standalone-1", "#/thread/t-42"),
    { kind: "thread", id: "t-42" },
  );
  assert.deepEqual(
    parseDeepLinkLocation("?artifact=art-standalone-1", "#/artifact/art-2"),
    { kind: "artifact", id: "art-2" },
  );

  // Ordinary anchor fragment does not parse as a hash deep link.
  assert.equal(parseHashDeepLink("#details"), null);
  assert.equal(parseHashDeepLink(""), null);
  assert.deepEqual(
    parseDeepLinkLocation("?artifact=art-standalone-1", "#details"),
    { kind: "artifact", id: "art-standalone-1" },
  );

  // Invalid characters in ?artifact= are rejected.
  assert.equal(parseDeepLinkLocation("?artifact=../etc/passwd", ""), null);
  assert.equal(parseDeepLinkLocation("?artifact=a%20b", ""), null);
});

test('an opened link stays on its thread when another device answers it', () => {
  for (const width of [390, 1280]) {
    for (const visit of ['postVisit', 'linkVisit']) {
      const opened = reduce(reduce(linkedMail(width), { type: 'OPEN_THREAD', id: 't-2', [visit]: true }), { type: 'LINK_OPENED' });
      const answered = sampleThreads().map(t => t.id === 't-2' ? { ...t, record: { ...t.record, state: { phase: 'waiting_agent' }, approval: { pending: false } } } : t);
      let s = reduce(opened, { type: 'THREADS_LOADED', threads: answered });
      assert.equal(visibleThreads(s).some(t => t.id === 't-2'), false, 'precondition: it left the Inbox');
      for (const action of [{ type: 'THREADS_LOADED', threads: answered }, { type: 'TRASH_LOADED', threads: sampleTrash() }, { type: 'VIEWPORT_CHANGED', width }]) {
        s = reduce(s, action);
        assert.equal(s.linkHold.tag, 'Bound', action.type);
        assert.equal(s.activeThreadId, 't-2');
        assert.equal(activeThreadOf(s)?.id, 't-2');
        assert.equal(chosenThreadId(s), 't-2');
      }
      const trashed = reduce(s, { type: 'THREAD_TRASHED', id: 't-2' });
      assert.equal(trashed.linkHold.tag, 'Held', 'a thread in the Trash is gone');
      assert.equal(activeThreadOf(trashed), null);
    }
  }
});

test('the request on screen stays in the split reader when another device answers it', () => {
  const answered = sampleThreads().map(t => t.id === 't-1' ? { ...t, record: { ...t.record, state: { phase: 'waiting_agent' }, approval: { pending: false } } } : t);
  const loaded = { type: 'THREADS_LOADED', threads: answered };
  const chosen = reduce(desktopMail(), { type: 'SELECT_THREAD', id: 't-1' });
  const s = reduce(chosen, loaded);
  assert.equal(visibleThreads(s).some(t => t.id === 't-1'), false, 'precondition: it left the Inbox');
  assert.equal(activeThreadOf(s)?.id, 't-1');
  assert.equal(activeThreadOf(reduce(s, loaded))?.id, 't-1', 'the next refresh keeps it');
  assert.equal(activeThreadOf(reduce(s, { type: 'SELECT_THREAD', id: 't-2' }))?.id, 't-2', 'the reader moves');
  assert.notEqual(activeThreadOf(reduce(s, { type: 'THREAD_TRASHED', id: 't-1' }))?.id, 't-1');
  assert.notEqual(activeThreadOf(reduce(desktopMail(), loaded))?.id, 't-1', 'the default row was not chosen');
  const snoozed = sampleThreads().map(t => t.id === 't-1' ? { ...t, record: { ...t.record, state: { phase: 'snoozed' } } } : t);
  assert.notEqual(activeThreadOf(reduce(chosen, { type: 'THREADS_LOADED', threads: snoozed }))?.id, 't-1', 'Snooze moves on');
});

test('after an answered request leaves the list, j opens the row that took its place and k the row above', () => {
  const [sample] = sampleThreads().filter(t => t.id === 't-1');
  const rows = ['a', 'b', 'c', 'd'].map(id => ({ ...sample, id, record: { ...sample.record, id } }));
  const answered = id => rows.map(t => t.id === id ? { ...t, record: { ...t.record, state: { phase: 'waiting_agent' }, approval: { pending: false } } } : t);
  const order = visibleThreads(reduce(desktopMail(), { type: 'THREADS_LOADED', threads: rows })).map(t => t.id);
  assert.equal(order.length, 4);
  const press = (at, delta) => {
    let s = reduce(desktopMail(), { type: 'THREADS_LOADED', threads: rows });
    s = reduce(s, { type: 'SELECT_THREAD', id: order[at] });
    s = reduce(s, { type: 'THREADS_LOADED', threads: answered(order[at]) });
    assert.equal(s.activeThreadId, order[at], 'precondition: it stays in the reader');
    return order.indexOf(reduce(s, { type: 'MOVE_SELECTION', delta }).activeThreadId);
  };
  assert.deepEqual([press(0, 1), press(1, 1), press(3, 1)], [1, 2, 2]);
  assert.deepEqual([press(1, -1), press(3, -1)], [0, 2]);
});

test('a timeline stays stale until a request that started after the last change answers', () => {
  const thread = { id: 't', message_count: 1, updated_at: 7 };
  const messages = [{ id: 'm', reactions: [] }];
  const load = (state) => ({ type: 'THREAD_MESSAGES_LOADED', threadId: 't', expected: state.threads[0], asked: timelineOf(state, 't') });
  let state = reduce(createInitialState(), { type: 'THREADS_LOADED', threads: [thread, { ...thread, id: 'other' }] });
  assert.equal(timelineOf(state, 't').tag, 'Current');
  state = reduce(state, { type: 'TIMELINES_CHANGED', threadId: 't' });
  assert.deepEqual([timelineOf(state, 't').tag, timelineOf(state, 'other').tag], ['Stale', 'Current']);
  const first = load(state);
  state = reduce(state, { type: 'TIMELINES_CHANGED', threadId: 't' });
  state = reduce(state, { ...first, messages, reads: [{ handle: 'qa', last_read_message_id: 'm' }] });
  assert.deepEqual([state.threads[0].messages, state.threads[0].reads.length], [messages, 1], 'its posts are still newer than those on screen');
  assert.equal(timelineOf(state, 't').tag, 'Stale');
  const second = load(state);
  // A list of the topics says nothing about reactions.
  state = reduce(state, { type: 'THREADS_LOADED', threads: [thread] });
  assert.equal(timelineOf(state, 't').tag, 'Stale');
  state = reduce(state, { ...second, expected: state.threads[0], messages });
  assert.equal(timelineOf(state, 't').tag, 'Current');
  assert.equal(state.threads[0].reads.length, 1, 'an answer without read marks keeps the known ones');
  // The stream lost events, so each topic can have changed.
  state = reduce(state, { type: 'TIMELINES_CHANGED' });
  assert.equal(timelineOf(state, 't').tag, 'Stale');
  assert.deepEqual(reduce(state, { type: 'SYNC_AUTH_REQUIRED' }).timelines, {});
});

test('live events in each order lead to one refresh that covers them, and none runs during a submit', () => {
  let seed = 31;
  const next = (limit) => { seed = (seed * 48271) % 2147483647; return seed % limit; };
  for (let round = 0; round < 500; round += 1) {
    const timers = new Map();
    let made = 0, submits = 0;
    // What changed since the last refresh that started.
    let open = { lists: false, activity: false };
    const refreshed = (scope) => {
      assert.equal(submits, 0, 'a new list would take the form of the reader away');
      if (open.activity) assert.equal(scope.activity, true, 'the agents changed too');
      open = { lists: false, activity: false };
    };
    const live = createLiveRefresh({
      isSubmitting: () => submits > 0, run: refreshed,
      setTimer: (fn) => { timers.set(made += 1, fn); return made; },
      clearTimer: (id) => assert.ok(timers.delete(id)),
    });
    const expire = () => { const [[id, fn]] = timers; timers.delete(id); fn(); };
    const endSubmit = () => { submits -= 1; if (!submits) { const held = live.submitsEnded(); if (held) refreshed(held); } };
    for (let step = 0; step < 40; step += 1) {
      const event = next(7);
      if (event <= 1) {
        live.changed(event === 1);
        open = { lists: true, activity: open.activity || event === 1 };
      } else if (event === 2) submits += 1;
      else if (event === 3 && submits) endSubmit();
      else if (event === 4 && timers.size) expire();
      else if (event === 5 && !submits) {
        const covered = live.listStarted();
        if (covered) refreshed(covered);
      } else if (event === 6 && submits) {
        live.listDropped(true);
        open = { lists: true, activity: true };
      }
      assert.ok(timers.size <= 1, 'one timer');
      assert.ok(!open.lists || timers.size || submits, 'each change has a refresh to come');
    }
    while (submits) endSubmit();
    if (timers.size) expire();
    assert.deepEqual([open.lists, timers.size], [false, 0]);
  }
});

test('the live refresh has three states, and the end of the session clears it', () => {
  const idle = { tag: 'Idle' }, scope = { activity: true };
  const scheduled = transitionLiveRefresh(idle, { type: 'CHANGED', activity: true });
  assert.deepEqual(scheduled, { tag: 'Scheduled', scope });
  assert.deepEqual(transitionLiveRefresh(scheduled, { type: 'CHANGED', activity: false }), { tag: 'Scheduled', scope }, 'a smaller change keeps the scope');
  const held = transitionLiveRefresh(scheduled, { type: 'DUE', submitting: true });
  assert.deepEqual(held, { tag: 'HeldBySubmit', scope });
  assert.equal(transitionLiveRefresh(held, { type: 'LIST_STARTED' }), held, 'the page drops that list too');
  assert.deepEqual(transitionLiveRefresh(held, { type: 'SUBMITS_ENDED' }), idle);
  for (const refresh of [idle, scheduled, held]) assert.deepEqual(transitionLiveRefresh(refresh, { type: 'STOPPED' }), idle);
  assert.throws(() => transitionLiveRefresh(idle, { type: 'OTHER' }));
});
