// The page answers a press, a key and a scroll at once. These are the rules that keep it so.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { createFieldFit } from '../src/agents-view.js';
import { setAvatarPhotos } from '../src/avatars.js';
import { draftFor, dropDrafts, hasDrafts, saveDraft } from '../src/decisions.js';
import { activeThreadOf, chosenThreadId, createInitialState, hasPinnedThread, listedThreads, reduce, visibleThreads } from '../src/state.js';
import { createFrameTask, createScrollRest, createTypingTask } from '../src/tap-guard.js';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

/** A clock whose timers run only when the test moves it. */
function clock() {
  let time = 0;
  let next = 1;
  const timers = new Map();
  return {
    now: () => time,
    setTimer: (fn, ms) => { timers.set(next, { fn, at: time + ms }); return next++; },
    clearTimer: (id) => timers.delete(id),
    waits: () => timers.size,
    spend: (ms) => { time += ms; },
    move(ms) {
      const end = time + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        time = Math.max(time, due[1].at);
        due[1].fn();
      }
      time = end;
    },
  };
}

test('no control, sheet, menu or row moves longer than 150 ms', () => {
  // A picture of the calm view, a chart and the mark of a working agent do not answer a press.
  const notAnswers = /\.calm|\.motion-|is-activity-pulse|\.startup|#startup|spin|pulse|skeleton|shimmer/;
  const long = [];
  for (const file of ['styles.css', 'agents.css']) {
    for (const line of read(file).split('\n')) {
      if (notAnswers.test(line)) continue;
      for (const [, value] of line.matchAll(/(?:transition|animation)(?:-duration)?:\s*([^;}]+)/g)) {
        for (const [, n, unit] of value.matchAll(/(?<![\w.-])(\d*\.?\d+)(ms|s)\b/g)) {
          const ms = unit === 's' ? n * 1000 : Number(n);
          if (ms > 150) long.push(file + ': ' + ms + ' ms in ' + line.trim().slice(0, 90));
        }
      }
    }
  }
  assert.deepEqual(long, []);
  assert.doesNotMatch(read('styles.css'), /--spring|is-gliding/);
});

test('a press on a touch screen changes the size of nothing', () => {
  const css = read('styles.css');
  const shrinks = [...css.matchAll(/^.*:active[^{]*\{[^}]*\b(?:scale|transform):[^}]*\}/gm)].map(([rule]) => rule.trim());
  assert.equal(shrinks.length, 1);
  assert.match(css.slice(0, css.indexOf(shrinks[0])), /@media [^{]*\(hover: hover\) and \(pointer: fine\)[^{]*\{[^@]*$/);
});

test('each scroll listener is passive, and says so on its own line', () => {
  const loud = [];
  for (const file of readdirSync(new URL('../src/', import.meta.url))) {
    for (const line of read('src/' + file).split('\n')) {
      if (/addEventListener\((['"])(?:scroll|touchstart|touchmove)\1/.test(line) && !line.includes('passive: true')) loud.push(file + ': ' + line.trim());
    }
  }
  assert.deepEqual(loud, []);
});

test('a scroll starts its work one time, at rest or after the longest wait', () => {
  const time = clock();
  let runs = 0;
  const rest = createScrollRest(() => { runs += 1; }, { ...time, restMs: 90, maxMs: 500 });
  for (let i = 0; i < 25; i += 1) { rest.scrolled(); time.move(16); assert.equal(time.waits(), 1, 'one timer for all events'); }
  assert.equal(runs, 0, 'no work during the first 400 ms');
  time.move(90);
  assert.equal(runs, 1);
  for (let i = 0; i < 100; i += 1) { rest.scrolled(); time.move(16); }
  assert.ok(runs >= 3 && runs <= 5, runs + ' runs in 1600 ms of scroll');
  time.move(1000);
  const all = runs;
  rest.scrolled();
  rest.stop();
  time.move(1000);
  assert.equal(runs, all, 'a pane that went away starts no work');
  rest.scrolled();
  assert.equal(rest.flush(), true, 'switching away flushes pending scroll work at once');
  assert.equal(runs, all + 1);
  assert.equal(time.waits(), 0);
  assert.equal(rest.flush(), false, 'a second flush runs nothing');
});

test('property: the last scroll event always gets its work, and no scroll waits longer than the limit', () => {
  let seed = 0x1234567;
  const random = (n) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
  for (let round = 0; round < 200; round += 1) {
    const time = clock();
    let lastRun = -1;
    let oldest = null;
    const rest = createScrollRest(() => { lastRun = time.now(); oldest = null; }, time);
    let lastEvent = 0;
    for (let i = 0; i < 40; i += 1) {
      lastEvent = time.now();
      oldest ??= lastEvent;
      rest.scrolled();
      time.move(random(140));
      if (oldest !== null) assert.ok(time.now() - oldest <= 500 + 140);
    }
    time.move(500);
    assert.ok(lastRun >= lastEvent, 'round ' + round);
    assert.equal(time.waits(), 0);
  }
});

test('work for a frame runs one time per frame', () => {
  const frames = [];
  let runs = 0;
  const task = createFrameTask(() => { runs += 1; }, { request: (fn) => frames.push(fn) });
  for (let i = 0; i < 5; i += 1) task.ask();
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(runs, 1);
  task.ask();
  frames.shift()();
  assert.equal(runs, 2);
});

test('fast work follows each key, and slow work waits for a pause and never gets lost', () => {
  const time = clock();
  let cost = 1;
  let runs = 0;
  const task = createTypingTask(() => { runs += 1; time.spend(cost); }, time);
  for (let i = 0; i < 4; i += 1) task.typed();
  assert.equal(runs, 4);
  cost = 40;
  task.typed();
  assert.equal(runs, 5, 'the first slow run is measured');
  for (let i = 0; i < 6; i += 1) { task.typed(); time.move(30); }
  assert.equal(runs, 5);
  assert.ok(task.flush(), 'Enter does not wait');
  assert.equal(runs, 6);
  assert.equal(task.flush(), false);
  task.typed();
  cost = 1;
  time.move(120);
  assert.equal(runs, 7);
  task.typed();
  assert.equal(runs, 8, 'fast again');
  const large = createTypingTask(() => { runs += 1; }, { ...time, isLarge: () => true });
  large.typed();
  assert.equal(runs, 8, 'large work waits also at the first key');
  large.stop();
  time.move(500);
  assert.equal(runs, 8);
});

test('the message field reads its height one time for each fit, and goes to auto only when it can get smaller', () => {
  let reads = 0;
  const heights = [];
  const input = {
    isConnected: true, value: '', lines: 1,
    get scrollHeight() { reads += 1; return 24 * this.lines; },
    style: { set height(value) { heights.push(value); } },
  };
  const fit = createFieldFit(input);
  fit();
  for (const letter of 'hello') { input.value += letter; fit(); }
  assert.deepEqual(heights, ['24px'], 'one line is written one time');
  assert.equal(reads, 6);
  input.value += '\n';
  input.lines = 2;
  fit();
  assert.equal(heights.at(-1), '48px');
  input.value = 'hello';
  input.lines = 1;
  fit();
  assert.deepEqual(heights.slice(-2), ['auto', '24px']);
});

test('the message field shrinks after a restored multiline draft clears or becomes a longer single line', () => {
  const heights = [];
  const restored = {
    isConnected: true, value: 'a\nb\nc\nd', lines: 4,
    get scrollHeight() { return 24 * this.lines; },
    style: { set height(value) { heights.push(value); } },
  };
  const fitRestored = createFieldFit(restored);
  fitRestored();
  assert.deepEqual(heights, ['96px']);
  restored.value = '';
  restored.lines = 1;
  fitRestored();
  assert.deepEqual(heights.slice(-2), ['auto', '24px'], 'clearing a restored multiline draft shrinks to one line');

  const pastedHeights = [];
  const pasted = {
    isConnected: true, value: 'a\nb\nc\nd', lines: 4,
    get scrollHeight() { return 24 * this.lines; },
    style: { set height(value) { pastedHeights.push(value); } },
  };
  const fitPasted = createFieldFit(pasted);
  fitPasted();
  pasted.value = '1234567890';
  pasted.lines = 1;
  fitPasted();
  assert.deepEqual(pastedHeights.slice(-2), ['auto', '24px'], 'replacing 4 lines with a longer 1-line paste shrinks to one line');
});

test('a key in a form serializes no question again, and a changed question still drops its answer', () => {
  dropDrafts();
  let serialized = 0;
  const field = (id, label) => ({ id, label, kind: 'text', toJSON() { serialized += 1; return { id, label }; } });
  const form = { id: 'latency', artifact_rev: 1, server_rev: 1, fields: [field('why', 'Why?'), field('when', 'When?')] };
  for (let i = 1; i <= 50; i += 1) saveDraft(form, { why: 'x'.repeat(i) }, 'note');
  assert.equal(serialized, 2, 'one time for each question');
  assert.ok(hasDrafts(), 'the last key is saved without a blur');
  assert.equal(draftFor(form).values.why.length, 50);
  const next = { ...form, artifact_rev: 2, fields: [field('why', 'Why now?'), field('when', 'When?')] };
  saveDraft(form, { why: 'typed', when: 'Monday' });
  assert.deepEqual(draftFor(next).values, { when: 'Monday' });
  dropDrafts();
});

const topic = (n) => ({ id: 't' + n, title: 'Topic ' + n, updated_at: 1000 - n, record: { state: { phase: 'inbox' } } });
const inbox = (count, width = 1280) => {
  let state = reduce(createInitialState(), { type: 'VIEWPORT_CHANGED', width });
  state = reduce(state, { type: 'THREADS_LOADED', threads: Array.from({ length: count }, (_, n) => topic(n)) });
  return state;
};
const shown = (state) => visibleThreads(state).map(({ id }) => id);

test('a topic leaves the list with the press, and a refusal puts it back in its place', () => {
  for (const effect of ['snooze', 'trash']) {
    const before = inbox(4);
    const after = reduce(before, { type: 'THREADS_LEAVING', ids: ['t1'], effect });
    assert.deepEqual(shown(after), ['t0', 't2', 't3'], effect);
    assert.equal(after.threads.length, 4, 'the data of the hub stay as they are');
    const refused = reduce(after, { type: 'THREAD_STAYED', id: 't1', entry: after.leaving.t1 });
    assert.deepEqual(shown(refused), ['t0', 't1', 't2', 't3'], effect);
    assert.deepEqual(refused.leaving, {});
  }
});

test('a held after-send topic advances on optimistic leave and restores on refusal', () => {
  for (const effect of ['snooze', 'trash']) {
    let state = reduce(inbox(2), { type: 'SELECT_THREAD', id: 't0' });
    state = reduce(state, { type: 'AFTER_SEND_HOLD', threadId: 't0' });
    assert.equal(activeThreadOf(state)?.id, 't0');
    const after = reduce(state, { type: 'THREADS_LEAVING', ids: ['t0'], effect });
    assert.equal(activeThreadOf(after)?.id, 't1', `${effect} advances off the held topic`);
    assert.equal(after.activeThreadId, 't1', `${effect} updates activeThreadId`);
    const refused = reduce(after, { type: 'THREAD_STAYED', id: 't0', entry: after.leaving.t0 });
    assert.equal(activeThreadOf(refused)?.id, 't0', `${effect} refusal restores the held topic`);

    let solo = reduce(inbox(1), { type: 'SELECT_THREAD', id: 't0' });
    solo = reduce(solo, { type: 'AFTER_SEND_HOLD', threadId: 't0' });
    assert.equal(hasPinnedThread(solo), true);
    const soloAfter = reduce(solo, { type: 'THREADS_LEAVING', ids: ['t0'], effect });
    assert.equal(activeThreadOf(soloAfter), null, `solo ${effect} clears active held topic`);
    assert.equal(hasPinnedThread(soloAfter), false);
    const soloRefused = reduce(soloAfter, { type: 'THREAD_STAYED', id: 't0', entry: soloAfter.leaving.t0 });
    assert.equal(activeThreadOf(soloRefused)?.id, 't0', `solo ${effect} refusal restores held topic`);
    assert.equal(hasPinnedThread(soloRefused), true);

    const bound = { ...inbox(1), linkHold: { tag: 'Bound', threadId: 't0', visit: 1 } };
    assert.equal(hasPinnedThread(bound), true, 'a bound link keeps the only Inbox topic pinned');
  }
});

test('a late refusal does not end a newer press', () => {
  const first = reduce(inbox(3), { type: 'THREADS_LEAVING', ids: ['t1'], effect: 'snooze' });
  const second = reduce(first, { type: 'THREADS_LEAVING', ids: ['t1'], effect: 'trash' });
  const late = reduce(second, { type: 'THREAD_STAYED', id: 't1', entry: first.leaving.t1 });
  assert.deepEqual(shown(late), ['t0', 't2']);
  assert.deepEqual(shown(reduce(late, { type: 'THREAD_STAYED', id: 't1', entry: second.leaving.t1 })), ['t0', 't1', 't2']);
});

test('property: in any order of presses, answers and new lists, no topic is lost or shown two times', () => {
  let seed = 0x2468ace;
  const random = (n) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
  for (let round = 0; round < 150; round += 1) {
    let state = inbox(6);
    const hub = new Map(state.threads.map((thread) => [thread.id, thread]));
    const open = []; // The presses whose answer is not here yet.
    for (let step = 0; step < 30; step += 1) {
      const move = random(4);
      if (move === 0) {
        const list = shown(state);
        if (list.length) {
          const id = list[random(list.length)];
          const effect = random(2) ? 'snooze' : 'trash';
          state = reduce(state, { type: 'THREADS_LEAVING', ids: [id], effect });
          open.push({ id, effect, entry: state.leaving[id] });
          assert.ok(!shown(state).includes(id), 'gone with the press');
        }
      } else if (move === 1 && open.length) {
        const { id, effect, entry } = open.splice(random(open.length), 1)[0];
        if (random(2)) state = reduce(state, { type: 'THREAD_STAYED', id, entry });
        else if (effect === 'trash') {
          hub.delete(id);
          state = reduce(state, { type: 'THREAD_TRASHED', id });
        } else {
          const record = { state: { phase: 'snoozed' } };
          hub.set(id, { ...hub.get(id), record });
          state = reduce(state, { type: 'THREAD_PHASE_CHANGED', id, phase: 'snoozed' });
        }
      } else if (move === 2) {
        state = reduce(state, { type: 'THREADS_LOADED', threads: [...hub.values()] });
      } else {
        const list = shown(state);
        if (list.length) state = reduce(state, { type: 'SELECT_THREAD', id: list[random(list.length)] });
      }
      const list = shown(state);
      assert.equal(new Set(list).size, list.length, 'one time each');
      for (const { id } of open) assert.ok(!list.includes(id) || !state.leaving[id], 'a topic that leaves is not in the list');
      if (state.activeThreadId) assert.ok(!state.leaving[state.activeThreadId], 'the open topic is not one that leaves');
    }
    for (const { id, entry } of open) state = reduce(state, { type: 'THREAD_STAYED', id, entry });
    assert.deepEqual(state.leaving, {}, 'round ' + round);
    state = reduce(state, { type: 'THREADS_LOADED', threads: [...hub.values()] });
    const expected = [...hub.values()].filter(({ record }) => record.state.phase === 'inbox').map(({ id }) => id).sort();
    assert.deepEqual(shown(state).sort(), expected, 'round ' + round);
    assert.equal(listedThreads(state), state.threads);
  }
});

test('one state sorts its list one time', () => {
  const state = inbox(5);
  assert.equal(visibleThreads(state), visibleThreads(state));
  assert.notEqual(visibleThreads(reduce(state, { type: 'THREADS_LEAVING', ids: ['t0'], effect: 'trash' })), visibleThreads(state));
  assert.equal(chosenThreadId(state), chosenThreadId(reduce(state, { type: 'NONE' })));
});

test('unchanged viewer, password status and empty trash keep the same state reference', () => {
  let state = createInitialState();
  const viewer = { principal_id: 'owner', handle: 'owner', via: 'human', scope: 'human', name: 'Owner' };
  state = reduce(state, { type: 'VIEWER_LOADED', viewer });
  assert.equal(reduce(state, { type: 'VIEWER_LOADED', viewer: { ...viewer } }), state);
  assert.notEqual(reduce(state, { type: 'VIEWER_LOADED', viewer: { ...viewer, principal_id: 'other' } }), state);

  state = reduce(state, { type: 'PASSWORD_STATUS_UPDATED', passwordSource: 'stored', passwordlessLan: false, canRemovePassword: true });
  assert.equal(
    reduce(state, { type: 'PASSWORD_STATUS_UPDATED', passwordSource: 'stored', passwordlessLan: false, canRemovePassword: true }),
    state,
  );
  assert.notEqual(
    reduce(state, { type: 'PASSWORD_STATUS_UPDATED', passwordSource: 'none', passwordlessLan: true, canRemovePassword: false }),
    state,
  );

  assert.equal(reduce(state, { type: 'TRASH_LOADED', threads: [] }), state);
});

test('setAvatarPhotos skips DOM scans when photo revisions do not change', () => {
  const previous = globalThis.document;
  let queries = 0;
  globalThis.document = { querySelectorAll: () => { queries += 1; return []; } };
  try {
    setAvatarPhotos([], () => Promise.resolve(null));
    queries = 0;
    const rev = [{ via: 'human', handle: 'owner', revision: 'rev-1' }];
    setAvatarPhotos(rev, () => Promise.resolve(null));
    assert.equal(queries, 1);
    setAvatarPhotos([{ via: 'human', handle: 'owner', revision: 'rev-1' }], () => Promise.resolve(null));
    assert.equal(queries, 1, 'same revision does not rescan avatars');
    setAvatarPhotos([{ via: 'human', handle: 'owner', revision: 'rev-2' }], () => Promise.resolve(null));
    assert.equal(queries, 2, 'new revision updates avatars');
    setAvatarPhotos([], () => Promise.resolve(null));
    assert.equal(queries, 3, 'cleared photos update avatars');
    setAvatarPhotos([], () => Promise.resolve(null));
    assert.equal(queries, 3, 'already empty skips rescan');
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});
