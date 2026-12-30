// cargo build --offline --bin postbox && node --test web/test/session_history_live.mjs
// Requires the same PLAYWRIGHT_MODULE and WEBKIT_LAUNCHER as touch_gate.mjs.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const target = resolve(process.env.CARGO_TARGET_DIR || join(import.meta.dirname, '../../target'));
const binary = resolve(process.env.POSTBOX_BIN || join(target, 'debug/postbox'));

test('WebKit: a forum profile still has timed session facts after the hub process restarts', async t => {
  const dir = mkdtempSync(join(target, 'history-live-'));
  const env = { HOME: dir };
  let hub, origin;
  async function stop() {
    if (!hub?.pid || hub.exitCode !== null || hub.signalCode !== null) return;
    const exited = once(hub, 'exit');
    hub.kill();
    await exited;
  }
  t.after(async () => {
    await stop();
    rmSync(dir, {recursive: true, force: true});
  });
  async function start() {
    hub = spawn(binary, ['serve', '--mode', 'hub', '--addr', '127.0.0.1:0', '--data-dir', dir], {
      env, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const [banner] = await once(hub.stdout, 'data', {signal: AbortSignal.timeout(10_000)});
    origin = /listening \(mode=hub\) on (http:\/\/127\.0\.0\.1:\d+)/.exec(String(banner))?.[1];
    assert.ok(origin, 'The disposable hub must bind a loopback port');
  }
  const boot = spawnSync(binary, [
    '--data-dir', dir, 'token', 'bootstrap', '--principal', 'owner', '--label', 'history-test',
  ], { env, encoding: 'utf8' });
  assert.equal(boot.status, 0, 'Failed to bootstrap the disposable hub');
  const human = JSON.parse(boot.stdout).token;
  const peer = 'editor@lab';
  async function api(path, body, token = agent) {
    const response = await fetch(origin + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Postbox-Peer': peer },
      body: JSON.stringify(body),
    });
    assert.ok(response.ok, `${path}: ${response.status}`);
    return response.json();
  }
  await start();
  const { token: agent } = await api('/api/tokens', { scope: 'agent', label: 'test' }, human);
  const { handle } = await api('/api/peers/register', { peer, forum_listening: true });
  await api('/api/threads', {slug: 'draft', title: 'Draft', initial_phase: 'inbox', body: 'Check the draft.'});
  await api('/api/peers/disconnect', {peer});
  await api('/api/peers/register', {peer, forum_listening: true});
  await stop();
  await start();
  assert.deepEqual(await api('/api/peers'), []);
  const history = await api('/api/peers/history?peer=editor%40lab');
  assert.deepEqual(history.events.map(e => e.kind), ['hub_restarted', 'returned', 'disconnected', 'registered']);
  const pw = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await (pw.default || pw).webkit.launch({executablePath: process.env.WEBKIT_LAUNCHER});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width: 375, height: 667}, isMobile: true, hasTouch: true, serviceWorkers: 'block'});
  page.setDefaultTimeout(10_000);
  await page.route(url => url.origin !== origin, route => route.abort());
  await page.context().addCookies([{name: 'postbox_session', value: human, url: origin, httpOnly: true}]);
  const requests = [];
  page.on('request', r => {
    const url = new URL(r.url());
    if (url.pathname === '/api/peers/history') requests.push(url.search);
  });
  await page.goto(origin + '/mail');
  await page.locator('.thread-row-main').first().tap();
  await page.locator(`.forum-post [data-profile-handle="${handle}"]`).first().tap();
  const card = page.locator('.profile-popover:not([hidden])');
  await card.getByText('Hub restarted', {exact:true}).waitFor();
  assert.match(await card.innerText(), /editor@lab/);
  assert.doesNotMatch(await card.innerText(), /Listening|Online|Idle|Offline/);
  assert.deepEqual(await card.locator('time').evaluateAll(nodes => nodes.map(n => Date.parse(n.dateTime) / 1000)),
    [history.last_seen_at, ...history.events.map(e => e.at)]);
  assert.ok(await card.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight
      && [...el.querySelectorAll('dd')].every(n => n.scrollWidth <= n.clientWidth);
  }), 'The complete facts and times must fit on the phone');
  assert.deepEqual(requests, [`?handle=${handle}`]);
  await page.goto(origin + '/mail?demo=1');
  await page.locator('.thread-row-main').first().tap();
  await page.locator('[data-profile-via="agent"]:visible').first().tap();
  await card.waitFor();
  assert.deepEqual(requests, [`?handle=${handle}`], 'The preview must not access private history');
});
