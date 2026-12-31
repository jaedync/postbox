// A real hub with agents and a person in WebKit with touch, for the tests of the app. POSTBOX_WEB_DIR tests the web files of a folder.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { after, before } from 'node:test';
import { webFromDisk } from './web_dir.mjs';

const target = resolve(process.env.CARGO_TARGET_DIR || join(import.meta.dirname, '../../target'));
const binary = resolve(process.env.POSTBOX_BIN || join(target, 'debug/postbox'));
let pw;
let browser;

before(async () => {
  assert.ok(existsSync(binary), 'Build postbox or set POSTBOX_BIN before running this test');
  mkdirSync(target, { recursive: true });
  pw = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
  pw = pw.default || pw;
  browser = await pw.webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER });
});
after(() => browser?.close());

export async function hub(t) {
  const dir = mkdtempSync(join(target, 'channels-live-'));
  const password = randomBytes(24).toString('hex');
  const env = { HOME: dir, POSTBOX_ADMIN_PASSWORD: password };
  let child;
  t.after(async () => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const boot = spawnSync(binary, ['--data-dir', dir, 'token', 'bootstrap', '--principal', 'owner', '--label', 'live'], { env, encoding: 'utf8' });
  assert.equal(boot.status, 0, 'Failed to bootstrap the isolated hub');
  const human = JSON.parse(boot.stdout).token;
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const addr = '127.0.0.1:' + socket.address().port;
  await new Promise((done, fail) => socket.close((error) => (error ? fail(error) : done())));
  const origin = 'http://' + addr;
  child = spawn(binary, ['serve', '--mode', 'hub', '--addr', addr, '--data-dir', dir], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(20_000) });

  async function call(method, path, body, token, peer) {
    const answer = await fetch(origin + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(10_000), body: body && JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(peer ? { 'X-Postbox-Peer': peer, 'X-Postbox-Name': peer.split('@')[0] } : {}) },
    });
    assert.ok(answer.ok, `${method} ${path} returned ${answer.status} ${answer.ok ? '' : await answer.text()}`);
    return answer.status === 204 ? null : answer.json();
  }
  const { token } = await call('POST', '/api/tokens', { scope: 'agent', label: 'agents' }, human);
  async function agent(name) {
    const peer = name + '@box';
    const run = (method, path, body) => call(method, path, body, token, peer);
    await run('POST', '/api/peers/register', { peer, display_name: name, forum_listening: true, forum_receipts: true, agent_wakes: true });
    return {
      peer, run,
      work: (note, done, total, channel) => run('PUT', '/api/me/work', { state: 'working', note, channel, done, total }),
      say: (id, body, kind = 'message') => run('POST', `/api/threads/${id}/messages`, { kind, body }),
      async post(title, body, channel) {
        const made = await run('POST', '/api/threads', { title, slug: title.toLowerCase().replace(/[^a-z0-9]+/g, '-') });
        await run('PUT', `/api/threads/${made.id}/channel`, { channel });
        await run('POST', `/api/threads/${made.id}/messages`, { kind: 'message', body });
        return made.id;
      },
      async ask(title, channel, fields = [{ id: 'go', type: 'choice', label: 'Go ahead?', required: true, options: ['Yes', 'No'] }], thread = null) {
        const made = await run('POST', '/api/artifacts', { title, kind: 'form', ...(thread ? { thread_id: thread } : { create_thread: true, initial_phase: 'inbox' }), payload: { fields } });
        const id = made.thread_id ?? made.artifact?.thread_id;
        await run('PUT', `/api/threads/${id}/channel`, { channel });
        return { id, artifact: made.id ?? made.artifact?.id };
      },
    };
  }
  return { origin, password, agent, person: (method, path, body) => call(method, path, body, human) };
}

export async function assertSoon(check, message) {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.fail(message);
}

/** No text that a box cuts, nothing on another thing, nothing outside the screen (web/src/layout-faults.js). */
export async function layoutOk(page, name) {
  await page.waitForFunction(() => !document.getAnimations().some((move) => move.playState === 'running' && Number.isFinite(move.effect.getComputedTiming().endTime)));
  const faults = await page.evaluate(async () => {
    // The address has the version of the hub, and the page loaded this file already.
    const { name: file } = performance.getEntriesByType('resource').find((entry) => entry.name.endsWith('/src/layout-faults.js'));
    const { describeFault, layoutFaults } = await import(file);
    return layoutFaults().map((fault) => describeFault(fault)).map(({ kind, path, detail }) => [kind, path, detail].join(' ; '));
  });
  assert.deepEqual(faults, [], name);
}

export async function open(t, h, profile, path = '/') {
  const context = await browser.newContext({ ...pw.devices[profile], serviceWorkers: 'block' });
  t.after(() => context.close());
  await webFromDisk(context);
  assert.equal((await context.request.post(h.origin + '/api/auth/login', { data: { password: h.password } })).status(), 200);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const faults = [];
  // WebKit reports the second one for each request that a change of page stops. All requests go to the origin of the page.
  // The third one is a script of Playwright 1.63 (`serviceWorkers: 'block'`) in the sandboxed frame of a file.
  const noise = ['interactive-widget', 'due to access control checks', 'Service Worker is disabled because the context is sandboxed'];
  const fault = (text) => { if (!noise.some((part) => text.includes(part))) faults.push(text); };
  page.on('pageerror', (error) => fault(String(error)));
  page.on('console', (message) => { if (message.type() === 'error') fault(message.text()); });
  await page.goto(h.origin + path);
  return { page, faults };
}
