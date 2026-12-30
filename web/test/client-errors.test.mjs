// A page tells the hub about its errors. No address, no long id and no text of a thread may leave with them.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createApiClient } from '../src/api.js';
import { describeError, reportError, reportRefusal, watchErrors } from '../src/client-errors.js';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.2 Mobile/15E148 Safari/604.1';

function page({ userAgent = IPHONE, touch = 5, installed = true, status = 204 } = {}) {
  const listeners = {};
  const sent = [];
  return {
    listeners, sent,
    navigator: { userAgent, maxTouchPoints: touch, standalone: installed },
    document: { querySelector: () => ({ content: '0123456789abcdef' }) },
    addEventListener: (type, run) => { listeners[type] = run; },
    async fetch(path, options) {
      assert.equal(path, '/api/client-errors');
      assert.equal(options.method, 'POST');
      assert.equal(options.credentials, 'same-origin');
      if (status === 'offline') throw new TypeError('Load failed');
      sent.push(JSON.parse(options.body));
      return new Response(null, { status });
    },
  };
}

test('a report names the place, the error, the device and the release', async () => {
  const env = page();
  await reportError('push', 'save', Object.assign(new Error('invalid push subscription'), { status: 400 }), { env, detail: 'a.push.apple.com' });
  const [{ source, ...report }] = env.sent;
  assert.deepEqual(report, {
    area: 'push', step: 'save', name: 'Error', message: '400 invalid push subscription a.push.apple.com',
    device: 'iPhone app, version 26.2', ui_version: '0123456789abcdef',
  });
  assert.match(source, /^client-errors\.test\.mjs:\d+:\d+/);
});

test('the device has a plain name', async () => {
  const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.2 Safari/605.1.15';
  for (const [options, device] of [
    [{ installed: false }, 'iPhone browser, version 26.2'],
    [{ userAgent: MAC, touch: 5 }, 'iPad app, version 26.2'],
    [{ userAgent: MAC, touch: 0 }, 'Mac app, version 26.2'],
    [{ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148' }, 'iPhone app, version 18.7'],
    [{ userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36' }, 'Android app, version 140.0.0.0'],
    [{ userAgent: '', touch: 0, installed: null }, 'Other browser'],
  ]) {
    const env = page(options);
    await reportError('page', 'error', new Error('x'), { env });
    assert.equal(env.sent[0].device, device);
  }
});

test('addresses, long ids and the text around a stack stay on the device', () => {
  const error = new Error('Could not load https://hub.example/a/secret?token=abc for 01a2c370-09c6-72b3-b51f-3d2c4cb83cbe');
  error.stack = 'draw@https://hub.example/src/app.js:12:3\nhttps://hub.example/src/channels.js:9:1\nsecret text';
  assert.deepEqual(describeError(error), { name: 'Error', message: 'Could not load (address) for (id)', source: 'app.js:12:3 channels.js:9:1' });
  for (const [value, expected] of [['plain', ['Error', 'plain']], [null, ['Error', 'null']], [{ secret: 1 }, ['Error', 'object']]]) {
    const { name, message } = describeError(value);
    assert.deepEqual([name, message], expected);
  }
  assert.equal(describeError(new Error('word '.repeat(200))).message.length, 300);
  const parse = (text) => { try { return JSON.parse(text); } catch (error) { return describeError(error).message; } };
  assert.doesNotMatch(parse('Dear Jane, secret'), /Dear|Jane|secret/);
  assert.equal(describeError(new Error('jane.doe@example.com has no thread at hub.example.net/a/draft')).message, '(address) has no thread at (address)');
});

test('an error with a very long text does not hold the page', () => {
  // A pattern that goes over the whole text again and again takes minutes here.
  assert.equal(describeError(new Error('x'.repeat(200_000))).message, '(id)');
});

test('a page sends equal errors once, and twenty errors at most', async () => {
  const env = page();
  for (let n = 0; n < 3; n++) await reportError('page', 'error', new Error('same'), { env });
  assert.equal(env.sent.length, 1);
  for (let n = 0; n < 40; n++) await reportError('page', 'error', new Error('kind ' + 'abcdefghijklmnopqrstuvwxyz'[n % 26] + (n > 25)), { env });
  assert.equal(env.sent.length, 20);
});

test('a lost connection, an ended request and an ended session are no faults of the page', async () => {
  const env = page();
  for (const error of [
    new TypeError('Load failed'), new TypeError('Failed to fetch'), new TypeError('The hub did not answer. Try again.'),
    new DOMException('Fetch is aborted', 'AbortError'), Object.assign(new Error('x'), { sessionEnded: true }), Object.assign(new Error('x'), { status: 401 }),
  ]) await reportError('page', 'rejection', error, { env });
  assert.deepEqual(env.sent, []);
});

test('the page listens for the errors that no code handles', async () => {
  const env = page();
  watchErrors(env);
  env.listeners.error({ error: new TypeError('undefined is not an object') });
  env.listeners.error({ message: 'No object', filename: 'https://hub.example/src/app.js', lineno: 4, colno: 2 });
  env.listeners.error({ message: 'Script error.' });
  env.listeners.error({ message: 'ResizeObserver loop completed with undelivered notifications.' });
  env.listeners.unhandledrejection({ reason: new Error('late') });
  await new Promise(setImmediate);
  assert.deepEqual(env.sent.map(({ step, name, message }) => [step, name, message]), [
    ['error', 'TypeError', 'undefined is not an object'], ['error', 'Error', 'No object'], ['rejection', 'Error', 'late'],
  ]);
  assert.equal(env.sent[1].source, 'app.js:4:2');
});

test('a refusal of the hub counts when the page sent something wrong or the hub failed', async () => {
  const env = page();
  const refuse = (status, url = 'https://hub.example/api/threads/01a2c370-09c6-72b3-b51f-3d2c4cb83cbe/command?x=1') => reportRefusal(Object.assign(new Error('no'), { status }), url, env);
  for (const status of [401, 404, 405, 409, 429, 502, 503, 504]) await refuse(status);
  assert.deepEqual(env.sent, []);
  await refuse(400);
  await refuse(400, 'https://hub.example/api/channels/acme-lawsuit/view');
  await refuse(500, '');
  assert.deepEqual(env.sent.map(({ area, step }) => [area, step]), [['api', '/api/threads/:id/command'], ['api', '/api/channels/:id/view'], ['api', '']]);
});

test('each failure inside the hub gets a report, also when its answer is plain text', async () => {
  for (const [status, body, count] of [[500, 'lock poisoned', 1], [500, '{"error":"storage error"}', 1], [501, 'x', 1], [400, 'invalid input', 1], [502, '<html>', 0]]) {
    const env = page();
    const api = createApiClient({ getToken: () => 'token', fetchImpl: async () => new Response(body, { status }), onRefusal: (error, url) => reportRefusal(error, url, env) });
    await assert.rejects(api.listChannels());
    await new Promise(setImmediate);
    assert.equal(env.sent.length, count, `${status} ${body}`);
  }
});

test('a report that fails never makes another error', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  for (const status of ['offline', 500]) await reportError('page', 'error', new Error('x'), { env: page({ status }) });
  assert.equal(warn.mock.callCount(), 2);
  await reportError('page', 'error', new Error('x'), { env: {} });
});
