import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiClient } from '../src/api.js';

// Observe resource ownership, including abandoned timers, without waiting for real deadlines.
function setup(t, stableAfterMs = 300) {
  let now = 0, id = 0;
  const timers = new Map();
  t.mock.method(Date, 'now', () => now);
  for (const kind of ['Timeout', 'Interval']) {
    t.mock.method(globalThis, 'set' + kind, (fn, ms) => {
      timers.set(++id, { fn, at: now + ms, period: kind === 'Interval' ? ms : 0 });
      return id;
    });
    t.mock.method(globalThis, 'clear' + kind, key => timers.delete(key));
  }
  function advance(ms) {
    const until = now + ms;
    while (true) {
      const [key, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] ?? [];
      if (!timer || timer.at > until) break;
      now = timer.at;
      if (timer.period) timer.at += timer.period;
      else timers.delete(key);
      timer.fn();
    }
    now = until;
  }
  const tickets = [], sources = [], live = [], events = [], auth = [], offline = [];
  const api = createApiClient({
    fetchImpl: (url, { signal }) => new Promise(resolve => {
      if (url === '/api/auth/lan-session') return resolve(new Response('{}', { status: 403 }));
      // Allow late completions even when the signal has fired.
      tickets.push({ signal, pending: true, finish(status = 200) {
        this.pending = false;
        resolve(new Response(JSON.stringify({ ticket: 'test' }), { status }));
      } });
    }),
    EventSourceImpl: class {
      listeners = new Map();
      constructor() { sources.push(this); }
      close() { this.closed = true; }
      addEventListener(name, fn) { this.listeners.set(name, fn); }
      emit(type) { this.listeners.get(type)({ type, data: '{}' }); }
    },
  });
  const stop = api.subscribeEvents({
    retryBaseMs: 100, stableAfterMs, onOffline: reason => offline.push(reason),
    onAuthRequired: reason => auth.push(reason), onLive: cursor => live.push(cursor),
    onEvent: (_, type) => events.push(type),
  });
  t.after(stop);
  return { advance, timers, tickets, sources, stop, auth, live, events, offline };
}
const drain = () => new Promise(resolve => setImmediate(resolve));

test('a stalled ticket times out, aborts and retries with backoff, including after a silent stream', async t => {
  const { tickets, sources, advance, stop, timers } = setup(t);
  advance(135_000);
  assert.ok(tickets.length > 1, 'ticket fetch must not stall forever');
  assert.ok(tickets.slice(0, -1).every(req => req.signal.aborted));
  assert.ok(!tickets.at(-1).signal.aborted);
  tickets.at(-1).finish();
  await drain();
  sources[0].onopen();
  const before = tickets.length;
  advance(51_000);
  assert.ok(sources[0].closed);
  // The silent stream counts as a failure; the replacement ticket follows the backoff.
  for (let i = 0; i < 60 && tickets.length === before; i++) advance(1000);
  assert.ok(tickets.length > before, 'a replacement ticket is requested');
  const replacement = tickets.at(-1);
  advance(135_000);
  assert.ok(replacement.signal.aborted);
  const current = tickets.at(-1);
  assert.notEqual(current, replacement);
  stop();
  assert.ok(current.signal.aborted);
  current.finish();
  await drain();
  assert.equal(sources.length, 1);
  assert.equal(timers.size, 0);
});

test('resume does not replace an active attempt, and old callbacks cannot revive a lost stream', async t => {
  const { tickets, sources, stop, live, events } = setup(t);
  stop.retryNow();
  assert.equal(tickets.length, 1);
  tickets[0].finish();
  await drain();
  stop.retryNow();
  assert.equal(tickets.length, 1);
  sources[0].onopen();
  sources[0].onerror();
  sources[0].emit('thread_updated');
  assert.deepEqual(events, []);
  assert.deepEqual(live, [1]);
  assert.equal(stop.isOpen(), false);
});

test('only a second beat after the dwell or an application event proves the open stream', async t => {
  const { tickets, sources, stop, advance, timers } = setup(t);
  tickets[0].finish();
  await drain();
  sources[0].onopen();
  assert.equal(stop.isOpen(), true);
  assert.equal(stop.isStable(), false);
  sources[0].emit('heartbeat');
  advance(300);
  assert.equal(stop.isStable(), false, 'the dwell alone is not enough');
  sources[0].emit('heartbeat');
  assert.equal(stop.isStable(), true);
  sources[0].onerror();
  assert.equal(stop.isStable(), false);
  stop.retry();
  tickets[1].finish();
  await drain();
  sources[1].onopen();
  sources[0].emit('thread_updated');
  assert.equal(stop.isStable(), false, 'an old source cannot prove the new stream');
  sources[1].emit('thread_updated');
  assert.equal(stop.isStable(), true);
  stop();
  assert.equal(stop.isStable(), false);
  assert.equal(timers.size, 0);
});

test('zero dwell still counts consecutive drops after the connect beat', async t => {
  const { tickets, sources, stop, offline, live } = setup(t, 0);
  for (let i = 0; i < 4; i++) {
    tickets[i].finish();
    await drain();
    sources[i].onopen();
    sources[i].emit('heartbeat');
    if (i < 3) {
      sources[i].onerror();
      stop.retry();
    }
  }
  assert.equal(offline.length, 1);
  assert.deepEqual(live, [1, 2]);
  sources[3].emit('heartbeat');
  assert.equal(stop.isStable(), true);
  assert.deepEqual(live, [1, 2, 4]);
});

test('ticket denial cancels all timers and prevents retry', async t => {
  const { tickets, auth, timers, stop } = setup(t);
  tickets[0].finish(401);
  await drain();
  assert.equal(auth.length, 1);
  stop.retryNow();
  assert.equal(tickets.length, 1);
  assert.equal(timers.size, 0);
});

test('random connection events keep at most one ticket or source, and none after stop', async t => {
  const { tickets, sources, advance, timers, stop, auth } = setup(t);
  let seed = 12345;
  const next = n => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) % n);
  const actions = ['offline', 'online', 'pageshow', 'visibility', 'heartbeat', 'error', 'time',
    'open', 'ticket', 'ticket', 'ticketError', 'stale', 'time', 'auth', 'unsubscribe'];
  let stopped = false;
  for (let i = 0; i < 700; i++) {
    const action = actions[next(i < 600 ? actions.length - 2 : actions.length)];
    const source = sources.at(-1);
    switch (action) {
      case 'offline': stop.offline(); break;
      case 'online': stop.retryNow(); break;
      case 'visibility': case 'pageshow': if (!stop.checkLiveness()) stop.retryNow(); break;
      case 'heartbeat': source?.emit('heartbeat'); break;
      case 'error': source?.onerror(); break;
      case 'time': advance(next(75_000)); break;
      case 'open': source?.onopen(); break;
      case 'ticket': tickets.at(-1).finish(); break;
      case 'ticketError': tickets.at(-1).finish(503); break;
      case 'stale': sources[0]?.emit('thread_updated'); break;
      case 'auth': tickets.at(-1).finish(401); break;
      case 'unsubscribe': stop(); stopped = true; break;
    }
    await drain();
    stopped ||= auth.length > 0;
    const count = sources.filter(s => !s.closed).length + tickets.filter(req => req.pending && !req.signal?.aborted).length;
    assert.ok(count <= 1, `${action} at ${i}: ${count} active attempts`);
    if (stopped) assert.deepEqual([count, timers.size], [0, 0]);
    else assert.ok(count || timers.size, `no recovery path after ${action} at ${i}`);
  }
  assert.ok(stopped && sources.length > 5);
});
