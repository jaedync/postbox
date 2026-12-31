// A real server without a password, and new WebKit browsers without a cookie, for the tests of LAN access.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { after } from 'node:test';
import { loadPlaywright } from './ux_stability_gate.mjs';
import { webFromDisk } from './web_dir.mjs';
import { cancelledFetch } from './webkit-errors.mjs';

const target = resolve(process.env.CARGO_TARGET_DIR || join(import.meta.dirname, '../../target'));
const binary = resolve(process.env.POSTBOX_BIN || join(target, 'debug/postbox'));

const { webkit, devices } = await loadPlaywright();
const browser = await webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER });
after(() => browser.close());

export const profiles = {
  'iPhone 15': devices['iPhone 15'],
  'iPad Pro 11': devices['iPad Pro 11'],
  'iPad Pro 12.9': { ...devices['iPad Pro 11'], viewport: { width: 1024, height: 1366 } },
  desktop: { viewport: { width: 1440, height: 900 } },
};

/** Starts a server with its own data, no password and one topic that an agent posted. */
export const startServer = (t, ...flags) => startServerWith(t, {}, ...flags);

/** The same with more variables in the environment of the server. */
export async function startServerWith(t, variables, ...flags) {
  const home = mkdtempSync(join(process.env.TMPDIR || target, 'lan-passwordless-'));
  const data = ['--data-dir', join(home, 'data')];
  const env = { HOME: home, ...variables };
  const boot = spawnSync(binary, [...data, 'token', 'bootstrap', '--principal', 'owner', '--label', 'seed'], { env, encoding: 'utf8' });
  assert.equal(boot.status, 0, boot.stderr);
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const addr = `127.0.0.1:${socket.address().port}`;
  await new Promise((done) => socket.close(done));
  const child = spawn(binary, [...data, 'serve', '--addr', addr, ...flags], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(async () => {
    child.kill();
    await once(child, 'exit');
    rmSync(home, { recursive: true, force: true });
  });
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  const origin = `http://${addr}`;
  const headersFor = (token) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
  // A new password ends every other human token, so an agent writes the topics.
  const made = await fetch(`${origin}/api/tokens`, {
    method: 'POST', headers: headersFor(JSON.parse(boot.stdout).token), body: JSON.stringify({ scope: 'agent', label: 'writer', principal_id: 'writer' }),
  });
  assert.ok(made.ok, String(made.status));
  const headers = headersFor((await made.json()).token);
  const post = async (path, body) => {
    const answer = await fetch(`${origin}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    assert.ok(answer.ok, String(answer.status));
    return answer.json();
  };
  const topic = (title) => post('/api/threads', { slug: `topic-${crypto.randomUUID()}`, title, initial_phase: 'inbox', body: title });
  await topic('Release gate');
  return { origin, topic, post };
}

/** Opens Mail, or the page at the path, in a new browser that has no cookie. The page records each sign-in screen that it draws. */
export async function freshBrowser(t, server, profile, { path = '/mail', prepare, ...options } = {}) {
  const context = await browser.newContext({ ...profiles[profile], serviceWorkers: 'block', ...options });
  await webFromDisk(context);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  // `serviceWorkers: 'block'` runs a script in each frame, and that script fails in a sandboxed frame.
  const blocked = (error) => /^Service Worker is disabled because the context is sandboxed/.test(error.message);
  page.on('pageerror', (error) => { if (!cancelledFetch(error) && !blocked(error)) errors.push(error.message); });
  const lanSessions = [];
  page.on('response', (answer) => {
    if (new URL(answer.url()).pathname === '/api/auth/lan-session') lanSessions.push(answer.status());
  });
  t.after(async () => { await context.close(); assert.deepEqual(errors, []); });
  await page.addInitScript(() => {
    window.signInScreens = [];
    const look = () => {
      const screen = document.querySelector('.auth-gate, #password-input, input[type="password"]');
      if (screen) window.signInScreens.push(screen.id || screen.className);
    };
    new MutationObserver(look).observe(document, { childList: true, subtree: true });
  });
  await prepare?.(page, context);
  const answer = await page.goto(server.origin + path);
  return { page, context, lanSessions, html: await answer.text() };
}


/** The sign-in screens that the page drew, also for one frame. */
export const signInScreens = (page) => page.evaluate(() => window.signInScreens);
