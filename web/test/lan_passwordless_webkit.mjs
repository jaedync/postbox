// Passwordless LAN access and the password lifecycle on real servers, with touch on a phone and a tablet.
//   cargo build -p postbox-cli && node --test web/test/lan_passwordless_webkit.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer as createHttpServer, request } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { loadPlaywright } from './ux_stability_gate.mjs';
import { cancelledFetch } from './webkit-errors.mjs';

const target = resolve(process.env.CARGO_TARGET_DIR || join(import.meta.dirname, '../../target'));
const binary = resolve(process.env.POSTBOX_BIN || join(target, 'debug/postbox'));
const shots = process.env.LAN_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const { webkit, devices } = await loadPlaywright();
const browser = await webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER });
after(() => browser.close());

const profiles = {
  'iPhone 15': devices['iPhone 15'],
  'iPad Pro 11': devices['iPad Pro 11'],
  'iPad Pro 12.9': { ...devices['iPad Pro 11'], viewport: { width: 1024, height: 1366 } },
};
const FIRST = 'first-secret-11';
const SECOND = 'second-secret-22';

/** Starts a server with its own data, no password and one topic that an agent posted. */
async function startServer(t, ...flags) {
  const home = mkdtempSync(join(process.env.TMPDIR || target, 'lan-passwordless-'));
  const data = ['--data-dir', join(home, 'data')];
  const env = { HOME: home };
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
  const topic = async (title) => {
    const answer = await fetch(`${origin}/api/threads`, {
      method: 'POST', headers, body: JSON.stringify({ slug: `topic-${crypto.randomUUID()}`, title, initial_phase: 'inbox', body: title }),
    });
    assert.ok(answer.ok, String(answer.status));
  };
  await topic('Release gate');
  return { origin, topic };
}

// Keep the example origin in WebKit. Only this test server receives the TLS connection.
async function proxyHub(t, upstream) {
  const host = 'postbox.example.com';
  const pem = execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-nodes', '-days', '1', '-subj', `/CN=${host}`, '-keyout', '-', '-out', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const tls = createHttpsServer({ key: pem, cert: pem }, (req, res) => {
    const headers = { ...req.headers, host, 'x-forwarded-host': host,
      'x-forwarded-for': '100.64.0.10', 'x-forwarded-proto': 'https', via: '1.1 testproxy' };
    const relay = request(upstream, { path: req.url, method: req.method, headers }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    });
    relay.on('error', (err) => res.destroy(err));
    res.on('close', () => relay.destroy());
    req.pipe(relay);
  });
  const tunnel = createHttpServer();
  const sockets = new Set();
  tunnel.on('connect', (req, socket, head) => {
    if (req.url !== `${host}:443`) return socket.destroy();
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) socket.unshift(head);
    tls.emit('connection', socket);
  });
  tunnel.listen(0, '127.0.0.1');
  await once(tunnel, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    tunnel.close();
  });
  const proxy = { server: `http://127.0.0.1:${tunnel.address().port}` };
  return { origin: `https://${host}`, options: { proxy, ignoreHTTPSErrors: true } };
}

/** Opens the server in a new browser that has no cookie. The page records each sign-in screen that it draws. */
async function freshBrowser(t, server, profile, options = {}) {
  const context = await browser.newContext({ ...profiles[profile], serviceWorkers: 'block', ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on('pageerror', (error) => { if (!cancelledFetch(error)) errors.push(error.message); });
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
  const answer = await page.goto(server.origin);
  return { page, context, lanSessions, html: await answer.text() };
}

const inWorkspace = (page) => page.locator('.thread-row').first().waitFor();
const signInScreens = (page) => page.evaluate(() => window.signInScreens);
const landingPassword = (page) => page.locator('#password-input');
const settings = async (page) => {
  // A narrow tablet keeps the sidebar off screen until the reader opens the menu.
  const menu = page.locator('#menu-btn');
  if (await menu.isVisible()) {
    await inWorkspace(page);
    await menu.tap();
    await page.locator('#sidebar.is-open').waitFor();
  }
  await page.locator('[data-mobile-tab="settings"], #nav-settings-btn').filter({ visible: true }).first().tap();
  await page.locator('.password-change-form').waitFor();
};
const passwordCard = (page) => ({
  status: page.locator('#settings-pw-status'),
  done: page.locator('#settings-pw-ok'),
  error: page.locator('#settings-pw-error'),
  current: page.getByLabel('Current password'),
  next: page.getByLabel('New password', { exact: true }),
  confirm: page.getByLabel('Confirm new password'),
  set: page.getByRole('button', { name: 'Set password' }),
  update: page.getByRole('button', { name: 'Update password' }),
  remove: page.getByRole('button', { name: 'Remove password' }),
});
const signIn = async (page, password) => {
  await landingPassword(page).fill(password);
  await page.getByRole('button', { name: 'Sign in' }).tap();
};
/** A browser without a session gets the sign-in page, which accepts only `password`. */
const assertLockedTo = async (t, server, profile, password, refused) => {
  const { page, html } = await freshBrowser(t, server, profile);
  assert.match(html, /id="signin-form"/);
  assert.equal(await page.locator('.thread-row').count(), 0);
  await signIn(page, refused);
  await page.locator('#signin-error').getByText(/password/i).waitFor();
  await signIn(page, password);
  await inWorkspace(page);
};
const postStatus = (page, path, body) => page.evaluate(async ([to, json]) => {
  const answer = await fetch(to, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json) });
  return answer.status;
}, [path, body]);

for (const profile of Object.keys(profiles)) {
  const shot = (page, name) => (shots ? page.screenshot({ path: join(shots, `${profile.replaceAll(' ', '-')}-${name}.png`) }) : null);

  test(`${profile}: --mode local opens the workspace, and Settings sets, updates and removes the password`, async (t) => {
    const server = await startServer(t, '--mode', 'local');
    const owner = await freshBrowser(t, server, profile);
    const { page } = owner;
    await inWorkspace(page);
    assert.deepEqual(await signInScreens(page), [], 'no sign-in screen shows, not even for one frame');
    assert.deepEqual(owner.lanSessions, [200], 'the requests of the start share one session');
    const [cookie] = await owner.context.cookies();
    assert.equal(cookie.httpOnly, true);
    assert.equal(await page.evaluate(() => localStorage.getItem('postbox_api_token')), null);
    await server.topic('Live topic');
    await page.getByText('Live topic').first().waitFor();
    await shot(page, '1-open');

    const other = await freshBrowser(t, server, profile);
    await inWorkspace(other.page);

    await settings(page);
    const card = passwordCard(page);
    await card.status.getByText('No password set (open on LAN)', { exact: true }).waitFor();
    assert.equal(await card.current.isVisible(), false);
    assert.equal(await card.remove.isVisible(), false);
    assert.equal(await page.locator('.nav-pw-dot, #mobile-tab-settings-dot, #settings-default-pw-dot').filter({ visible: true }).count(), 0);
    await card.next.scrollIntoViewIfNeeded();
    await shot(page, '2-no-password');
    await card.next.fill(FIRST);
    await card.confirm.fill(SECOND);
    await card.set.tap();
    await card.error.getByText('New passwords do not match.').waitFor();
    await card.confirm.fill(FIRST);
    await card.set.tap();
    await card.done.getByText('Password set.').waitFor();
    await card.remove.waitFor();
    assert.equal(await card.status.isVisible(), false);
    assert.equal(await card.current.isVisible(), true);
    await shot(page, '3-password-set');

    // The session of the other browser ended, so its next request shows the sign-in screen.
    await server.topic('Topic after the password');
    await other.page.locator('.auth-gate').waitFor();
    assert.equal(await other.page.locator('.thread-row').count(), 0);
    await assertLockedTo(t, server, profile, FIRST, SECOND);

    await card.current.fill(SECOND);
    await card.next.fill(SECOND);
    await card.confirm.fill(SECOND);
    await card.update.tap();
    await card.error.getByText(/current password/i).waitFor();
    await card.current.fill(FIRST);
    await card.update.tap();
    await card.done.getByText('Password updated.').waitFor();
    await assertLockedTo(t, server, profile, SECOND, FIRST);

    // The button asks for the current password first.
    await card.remove.tap();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'pw-current-input');
    await card.current.fill(FIRST);
    await card.remove.tap();
    await card.error.getByText(/current password/i).waitFor();
    await card.current.fill(SECOND);
    await card.remove.tap();
    await card.done.getByText('Password removed.').waitFor();
    await card.status.getByText('No password set (open on LAN)', { exact: true }).waitFor();
    assert.equal(await card.current.isVisible(), false);
    await shot(page, '4-removed');

    const open = await freshBrowser(t, server, profile);
    await inWorkspace(open.page);
    assert.deepEqual(await signInScreens(open.page), []);
    // The locked browser gets a new session when it loads the page again.
    await other.page.reload();
    await inWorkspace(other.page);
  });

  test(`${profile}: Settings shows a password change of another browser and a refused token`, async (t) => {
    const server = await startServer(t, '--mode', 'local');
    const { page: first } = await freshBrowser(t, server, profile);
    await settings(first);
    const firstCard = passwordCard(first);
    await firstCard.next.fill(FIRST);
    await firstCard.confirm.fill(FIRST);
    await firstCard.set.tap();
    await firstCard.done.getByText('Password set.').waitFor();

    const { page } = await freshBrowser(t, server, profile);
    await signIn(page, FIRST);
    await inWorkspace(page);
    await settings(page);
    const card = passwordCard(page);
    await card.update.waitFor();
    await firstCard.current.fill(FIRST);
    await firstCard.remove.tap();
    await firstCard.done.getByText('Password removed.').waitFor();

    await card.current.fill(FIRST);
    await card.next.fill(SECOND);
    await card.confirm.fill(SECOND);
    await card.update.tap();
    await card.error.waitFor();
    await card.set.waitFor();
    assert.equal(await card.current.isVisible(), false);

    await page.getByLabel('Bearer token').fill('pbx_not_a_token');
    await page.locator('.token-form').getByRole('button', { name: 'Save' }).tap();
    await page.getByText('Token refused.').waitFor();
    await page.getByText('Signed in with browser session.').waitFor();
    assert.equal(await page.getByLabel('Bearer token').inputValue(), '');
  });

  test(`${profile}: an HTTPS proxy opens the hub until the owner sets a password`, async (t) => {
    const hub = await startServer(t, '--mode', 'hub', '--passwordless-lan',
      '--passwordless-lan-trust-proxy-cidrs', '127.0.0.1', '--passwordless-lan-hosts', 'postbox.example.com');
    const { origin, options } = await proxyHub(t, hub.origin);
    const open = () => freshBrowser(t, { origin }, profile, options);
    const owner = await open();
    await inWorkspace(owner.page);
    assert.deepEqual(await signInScreens(owner.page), []);
    assert.deepEqual(owner.lanSessions, [200]);
    const cookie = (await owner.context.cookies(origin)).find((item) => item.name === 'postbox_session');
    assert.ok(cookie?.secure && cookie.httpOnly);
    await settings(owner.page);
    const card = passwordCard(owner.page);
    await card.status.getByText('No password set (open on LAN)').waitFor();
    await card.next.fill(FIRST);
    await card.confirm.fill(FIRST);
    await card.set.tap();
    await card.remove.waitFor();
    await owner.page.getByText('If you remove the password, anyone on the LAN can open the workspace.').waitFor();
    const locked = await open();
    await landingPassword(locked.page).waitFor();
    assert.equal(await postStatus(locked.page, '/api/auth/lan-session', {}), 403);
    await card.current.fill(FIRST);
    await card.remove.tap();
    await card.done.getByText('Password removed.').waitFor();
    const reopened = await open();
    await inWorkspace(reopened.page);
    assert.deepEqual(reopened.lanSessions, [200]);
    assert.deepEqual(await signInScreens(reopened.page), []);
  });

  test(`${profile}: --mode hub without a password refuses every sign-in`, async (t) => {
    const server = await startServer(t, '--mode', 'hub');
    const { page, html } = await freshBrowser(t, server, profile);
    assert.match(html, /id="signin-form"/);
    assert.equal(await page.locator('.thread-row').count(), 0);
    assert.equal(await postStatus(page, '/api/auth/lan-session', {}), 403);
    assert.equal(await postStatus(page, '/api/auth/login', { password: 'postbox' }), 503);
    await signIn(page, FIRST);
    await page.locator('#signin-error').filter({ hasText: /\S/ }).waitFor();
    await shot(page, '5-hub-landing');
  });

  test(`${profile}: --mode hub --passwordless-lan opens for a direct LAN browser and not through a proxy`, async (t) => {
    const server = await startServer(t, '--mode', 'hub', '--passwordless-lan');
    const { page } = await freshBrowser(t, server, profile);
    await inWorkspace(page);
    assert.deepEqual(await signInScreens(page), []);

    const proxied = await freshBrowser(t, server, profile, { extraHTTPHeaders: { 'X-Forwarded-For': '192.168.1.20' } });
    assert.match(proxied.html, /id="signin-form"/);
    assert.equal(await postStatus(proxied.page, '/api/auth/lan-session', {}), 403);

    await settings(page);
    const card = passwordCard(page);
    await card.next.fill(FIRST);
    await card.confirm.fill(FIRST);
    await card.set.tap();
    await card.done.getByText('Password set.').waitFor();
    const status = await page.evaluate(async () => (await fetch('/api/auth/password/status')).json());
    assert.equal(status.configured, true);
    assert.equal(status.can_remove_password, true);
    await assertLockedTo(t, server, profile, FIRST, SECOND);
    await card.current.fill(FIRST);
    await card.remove.tap();
    await card.done.getByText('Password removed.').waitFor();
    await inWorkspace((await freshBrowser(t, server, profile)).page);
  });
}
