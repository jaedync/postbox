// cargo build -p postbox-cli && node --test web/test/artifact_links_webkit.mjs
// The hub serves the embedded app. Rebuild the binary after editing web/.
import { MAIL_NAV } from './layout_contract.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { loadPlaywright } from './ux_stability_gate.mjs';
import { cancelledFetch } from './webkit-errors.mjs';

const target = resolve(process.env.CARGO_TARGET_DIR || join(import.meta.dirname, '../../target'));
const binary = resolve(process.env.POSTBOX_BIN || join(target, 'debug/postbox'));
assert.ok(existsSync(binary), 'Build postbox or set POSTBOX_BIN before running this test');
mkdirSync(target, { recursive: true });
const { webkit, devices } = await loadPlaywright();
const browser = await webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER });
after(() => browser.close());

// Two synthetic blue 3 by 2 pixel images. No external resources.
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAMAAACqqpYoAAAAA1BMVEUAAP+KeNJXAAAAC0lEQVQI12NggAAAAAgAAS8g3TEAAAAASUVORK5CYII=';
const webp = 'data:image/webp;base64,UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoDAAIAAgA0JaACdLoAA5gA/vmTb/+QH/+QH/+QH/8gP+IXeyAwAA==';
const sources = [webp, png, webp, png, webp, png];

const settleRoute = async (op) => {
  try {
    await op();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/closed|already handled|intercepted|aborted/i.test(msg)) {
      throw err;
    }
  }
};

// POSTBOX_PREVIOUS_BIN: the binary of the release in production, for the upgrade test.
const previousBinary = process.env.POSTBOX_PREVIOUS_BIN ? resolve(process.env.POSTBOX_PREVIOUS_BIN) : null;

async function fixture(t, { bin = binary } = {}) {
  const dir = mkdtempSync(join(target, 'artifact-links-'));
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
  const boot = spawnSync(bin, ['--data-dir', dir, 'token', 'bootstrap', '--principal', 'owner', '--label', 'live-test'], { env, encoding: 'utf8' });
  assert.equal(boot.status, 0, 'Failed to bootstrap the isolated hub');
  const human = JSON.parse(boot.stdout).token;
  const local = Object.values(networkInterfaces()).flat().find(net => net.internal && net.family === 'IPv4');
  const socket = createServer().listen(0, local.address);
  await once(socket, 'listening');
  const addr = `${local.address}:${socket.address().port}`;
  await new Promise((done, fail) => socket.close(err => err ? fail(err) : done()));
  const origin = `http://${addr}`;
  async function serve(path) {
    child = spawn(path, ['serve', '--mode', 'hub', '--addr', addr, '--data-dir', dir], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    const [banner] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
    assert.ok(banner.toString().includes('listening (mode=hub) on ' + origin));
  }
  await serve(bin);
  // Replace the running hub with this build on the same address and data.
  async function upgrade() {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
    await serve(binary);
  }
  async function api(path, body, token = agent) {
    const res = await fetch(origin + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.ok(res.ok, `${path} returned ${res.status}`);
    return res.json();
  }
  const { token: agent } = await api('/api/tokens', { scope: 'agent', label: 'editor' }, human);
  const { id } = await api('/api/threads', { slug: 'review', title: 'Review pictures' });
  const command = `/api/threads/${id}/command`;
  await api(command, { action: 'claim' });
  const { artifact: gallery } = await api('/api/artifacts', {
    title: 'Pictures', kind: 'gallery', thread_id: id,
    payload: { items: sources.map((src, i) => ({ id: `item-${i}`, title: `Picture ${i}`, src })) },
  });
  const { artifact: form } = await api('/api/artifacts', {
    title: 'Decision', kind: 'form', thread_id: id,
    payload: { fields: [{ id: 'go', type: 'choice', label: 'Ready?', options: ['Yes', 'No'] }] },
  });
  await api(command, { action: 'ask_human' });
  assert.equal((await api('/api/threads')).find(row => row.id === id).artifact_id, form.id);
  const unread = async () => (await api('/api/threads', undefined, human)).find(row => row.id === id).unread_for_human;
  const settle = tid => api(`/api/threads/${tid}/command`, { action: 'settle' }, human);
  return { origin, password, gallery, form, id, api, unread, settle, human, upgrade };
}

async function signIn(page, origin, password, viewport = { width: 1440, height: 1400 }, path = '/mail') {
  await page.setViewportSize(viewport);
  await page.route(url => url.origin !== origin, route => route.abort());
  await page.goto(origin + path);
  await page.locator('#password-input').fill(password).catch(() => { throw new Error('Could not fill the isolated sign-in form'); });
  const signedIn = page.waitForResponse(r => new URL(r.url()).pathname === '/api/threads' && r.ok());
  await page.getByRole('button', { name: 'Sign in' }).click();
  await signedIn;
  await page.waitForTimeout(2500); // Linux WebKit "online" event, see attention_live.mjs.
}

function recordWrites(page) {
  const writes = [];
  page.on('request', req => {
    if (req.method() !== 'GET' && /\/api\/(threads|artifacts)\//.test(req.url())) writes.push(req.method() + ' ' + new URL(req.url()).pathname);
  });
  return writes;
}

async function newPage(t) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1400 }, serviceWorkers: 'block' });
  t.after(() => page.close());
  page.setDefaultTimeout(10_000);
  return page;
}

const phone = { width: 390, height: 844 };
const desktop = { width: 1440, height: 1400 };
const missingId = '01a20000-0000-7000-8000-000000000009';
const visit = (page, hash) => page.evaluate(value => new Promise(resolve => {
  window.addEventListener('hashchange', () => resolve(), { once: true });
  location.hash = value;
}), hash);

async function whilePending(page, hash, pattern, run) {
  const gate = Promise.withResolvers();
  await page.route(pattern, async route => { await gate.promise; await route.continue(); }, { times: 1 });
  const requested = page.waitForRequest(pattern);
  await visit(page, hash);
  const req = await requested;
  try {
    await run();
  } finally {
    gate.resolve();
    await (await req.response()).finished();
  }
}

async function checkHeld(page, writes) {
  await page.keyboard.press('Delete');
  await page.keyboard.press('s');
  const exposed = await page.locator([
    '.thread-row.is-selected', '.thread-row-main[aria-current="true"]', '.thread-detail[data-thread-id]',
    '.thread-tools', '.postbox-form', '.forum-composer', '.reaction-picker', '.trash-row-controls',
    '.forum-topic-row.is-selected', '.agents-stage',
  ].join(',')).evaluateAll(nodes => nodes.map(node => node.className));
  assert.deepEqual(exposed, [], 'no selected row, topic, form or thread controls');
  assert.deepEqual(writes, [], 'no unchosen thread was read or changed');
}

test('link hold removes the old Mail controls before the first GET finishes and after Back', async t => {
  const page = await newPage(t);
  const { origin, password, gallery } = await fixture(t);
  await signIn(page, origin, password);
  await page.locator('.thread-detail .postbox-form').waitFor();
  const writes = recordWrites(page);
  await whilePending(page, `#/artifact/${gallery.id}`, `**/api/artifacts/${gallery.id}`, async () => {
    await checkHeld(page, writes);
    await page.goBack();
    await checkHeld(page, writes);
  });
  await checkHeld(page, writes);
  await page.locator('.thread-row-main').click();
  await page.locator('.postbox-form').waitFor();
});

test('link hold hides Mail while a post needs a thread outside the list', async t => {
  const page = await newPage(t);
  const { origin, password } = await fixture(t);
  await signIn(page, origin, password);
  await page.locator('.thread-detail .postbox-form').waitFor();
  const writes = recordWrites(page);
  await whilePending(page, `#/thread/${missingId}/post/missing`, `**/api/threads/${missingId}`,
    () => checkHeld(page, writes));
  await page.getByText('Post unavailable.').waitFor();
  await checkHeld(page, writes);
});

test('a linked post that moves out of Inbox during hydration cannot open the next row', async t => {
  const page = await newPage(t);
  const { origin, password, api, settle } = await fixture(t);
  const { id } = await api('/api/threads', { slug: 'moving', title: 'Moving topic', initial_phase: 'inbox' });
  const message = await api(`/api/threads/${id}/messages`, { kind: 'comment', body: 'Moving post' });
  await signIn(page, origin, password);
  const writes = recordWrites(page);
  await whilePending(page, `#/thread/${id}/post/${message.id}`, `**/api/threads/${id}/timeline*`, async () => {
    await page.locator(`.thread-detail[data-thread-id="${id}"]`).waitFor();
    await page.locator('[data-mail-filter="inbox"].is-active').waitFor();
    const refreshed = page.waitForResponse('**/api/threads');
    await settle(id);
    await (await refreshed).finished();
    await page.locator('[data-mail-filter="all"].is-active').waitFor();
    assert.deepEqual(writes, [], 'the target post is not verified yet');
  });
  await page.locator(`.thread-detail[data-thread-id="${id}"] .linked-post`).waitFor();
  assert.ok(writes.every(write => write.endsWith(`/threads/${id}/read`)));
});

test('link hold survives a rejected Search hit and Escape before a live list update', async t => {
  const page = await newPage(t);
  const { origin, password, api, id, unread } = await fixture(t);
  await api(`/api/threads/${id}/messages`, { kind: 'comment', body: 'Still unread' });
  await signIn(page, origin, password, phone);
  const writes = recordWrites(page);
  await visit(page, `#/artifact/${missingId}`);
  await page.getByText(/not found/i).first().waitFor();
  await page.setViewportSize(desktop);
  const gate = Promise.withResolvers();
  await page.route('**/api/threads', async route => { await gate.promise; await route.continue(); });
  try {
    await api('/api/threads', { slug: 'unlisted', title: 'Unlisted destination' });
    await page.locator('#header-search-btn').click();
    await page.locator('.search-form input').fill('Unlisted');
    await page.locator('.search-form button').click();
    const hit = page.locator('button.search-hit').filter({ hasText: 'Unlisted destination' });
    await hit.click();
    assert.ok(await hit.isVisible(), 'the list has not received the result yet');
    await page.keyboard.press('Escape');
    await page.locator('.thread-row-main').first().waitFor();
    await checkHeld(page, writes);
    assert.equal(await unread(), true);
  } finally {
    gate.resolve();
  }
});

test('link hold leaves wide Agents without a default conversation until a topic click', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  await api(`/api/threads/${id}/messages`, { kind: 'comment', body: 'A discussion' });
  await signIn(page, origin, password, phone);
  const writes = recordWrites(page);
  await visit(page, `#/artifact/${missingId}`);
  await page.getByText(/not found/i).first().waitFor();
  await page.setViewportSize(desktop);
  await page.locator('.notice-dismiss').click();
  await page.locator('#nav-agents-btn').click();
  const topic = page.locator(`.forum-topic-row[data-thread-id="${id}"]`);
  await topic.waitFor();
  await checkHeld(page, writes);
  await topic.click();
  await page.locator(`.agent-forum-stream[data-thread-id="${id}"] .reaction-trigger-btn`).first().waitFor();
  await page.getByRole('button', { name: 'Follow', exact: true }).waitFor();
});

test('link hold rejects malformed routes on cold load and hash changes', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  await api(`/api/threads/${id}/messages`, { kind: 'comment', body: 'Do not read' });
  await signIn(page, origin, password, phone);
  const writes = recordWrites(page);
  await page.goto(`${origin}/mail#/thread/${missingId}/`);
  await page.locator('html[data-startup="ready"]').waitFor();
  await page.setViewportSize(desktop);
  await page.locator('.is-split .thread-row').first().waitFor();
  await checkHeld(page, writes);
  for (const hash of ['#/artifact/', '#/thread/', '#/artifact/garbled%20id', '#%2Fthread%2', '#/thread%ff/' + id, '#/thread%20/' + id]) {
    await page.locator('.notice-bar.is-error .notice-dismiss').click();
    await visit(page, hash);
    await page.locator('.notice-bar.is-error').waitFor();
    await checkHeld(page, writes);
  }
});

test('link hold survives Back to a Mail filter until the reader clicks that filter', async t => {
  const page = await newPage(t);
  const { origin, password, gallery } = await fixture(t);
  await signIn(page, origin, password, phone);
  const writes = recordWrites(page);
  const all = page.locator('[data-mail-filter="all"]');
  await all.click();
  await whilePending(page, `#/artifact/${gallery.id}`, `**/api/artifacts/${gallery.id}`, async () => {
    await page.goBack();
    assert.equal(new URL(page.url()).hash, '#/mail/all');
    await page.setViewportSize(desktop);
    await page.locator('.is-split .thread-row').first().waitFor();
    await checkHeld(page, writes);
  });
  await all.click();
  await page.locator('.postbox-form').waitFor();
});

for (const kind of ['thread', 'artifact']) {
  test(`Forward restores the ${kind} visit after Back to a linked post`, async t => {
    const page = await newPage(t);
    const { origin, password, api, form, id } = await fixture(t);
    const other = await api('/api/threads', { slug: 'first', title: 'First thread' });
    const message = await api(`/api/threads/${other.id}/messages`, { kind: 'comment', body: 'First post' });
    await signIn(page, origin, password);
    const post = `#/thread/${other.id}/post/${message.id}`;
    const target = kind === 'thread' ? `#/thread/${id}` : `#/artifact/${form.id}`;
    await visit(page, post);
    await page.locator('.linked-post').waitFor();
    await visit(page, target);
    const formView = page.locator(`.thread-detail[data-thread-id="${id}"] .postbox-form`);
    await formView.waitFor();
    await page.goBack();
    await page.locator('.linked-post').waitFor();
    assert.equal(new URL(page.url()).hash, post);
    await page.goForward();
    assert.equal(new URL(page.url()).hash, target);
    await formView.waitFor();
  });
}

test('a failed link shows no thread or its controls until the reader chooses one', async t => {
  const page = await newPage(t);
  const { origin, password } = await fixture(t);
  await signIn(page, origin, password);
  assert.ok(await page.locator('.thread-detail').count() > 0, 'precondition: the split view shows a thread');
  const writes = recordWrites(page);
  await page.evaluate(() => { location.hash = '#/artifact/01a20000-0000-7000-8000-000000000005'; });
  await page.getByText(/not found/i).first().waitFor();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.thread-detail').count(), 0, 'no provisional thread, Actions, form or reply box');
  assert.deepEqual(writes, []);
  await page.locator('.thread-row').first().click();
  await page.locator('.thread-detail').waitFor();
});

test('an opened thread link that another client trashes never falls back to another row', async t => {
  const page = await newPage(t);
  const { origin, password, id, api, human } = await fixture(t);
  const { id: other } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  await signIn(page, origin, password);
  const shown = await page.locator('.thread-detail').first().getAttribute('data-thread-id');
  const [target, fallback] = shown === id ? [other, id] : [id, other];
  await page.evaluate(value => { location.hash = value; }, `#/thread/${target}`);
  await page.locator(`.thread-detail[data-thread-id="${target}"]`).waitFor();
  await page.waitForTimeout(800);
  const writes = recordWrites(page);
  await api('/api/threads/' + fallback + '/messages', { kind: 'message', body: 'News on the other request.' });
  await page.waitForTimeout(800);
  await api('/api/threads/' + target + '/trash', {}, human);
  await page.waitForTimeout(2000);
  await page.keyboard.press('Delete');
  await page.keyboard.press('#');
  await page.waitForTimeout(500);
  assert.deepEqual(writes.filter(w => w.includes(fallback)), [], 'the fallback row is not read or trashed');
});

// Hold every list refresh until release(), so the cached summary of a trashed thread stays stale.
async function holdLists(page) {
  const gate = Promise.withResolvers();
  await page.route(url => url.pathname === '/api/threads', async route => { await gate.promise; await route.continue(); });
  return () => gate.resolve();
}

for (const step of ['Back', 'a rejected command']) {
  test(`a stale link stays held after ${step} until the list catches up`, async t => {
    const page = await newPage(t);
    const { origin, password, id, api, human } = await fixture(t);
    const { id: other } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
    const compact = step === 'Back';
    await signIn(page, origin, password, compact ? { width: 390, height: 844 } : undefined);
    const shown = compact ? null : await page.locator('.thread-detail').first().getAttribute('data-thread-id');
    const [target, fallback] = shown === other ? [id, other] : [other, id];
    await api('/api/threads/' + fallback + '/messages', { kind: 'message', body: 'News on the other request.' });
    await page.waitForTimeout(1000);
    const release = await holdLists(page);
    await api('/api/threads/' + target + '/trash', {}, human);
    await page.evaluate(value => { location.hash = value; }, `#/thread/${target}`);
    await page.waitForTimeout(1000);
    const writes = recordWrites(page);
    if (compact) {
      await page.goBack();
    } else {
      await page.keyboard.press('Delete');
      await page.keyboard.press('s');
    }
    await page.waitForTimeout(800);
    release();
    await page.waitForTimeout(1500);
    if (compact) await page.setViewportSize({ width: 1440, height: 1400 });
    await page.waitForTimeout(500);
    await page.keyboard.press('Delete');
    await page.keyboard.press('#');
    await page.waitForTimeout(500);
    assert.deepEqual(writes.filter(w => w.includes(fallback)), [], 'the fallback row is not read or trashed');
  });
}

test('Back to an artifact query address starts a link visit', async t => {
  const page = await newPage(t);
  const { origin, password, gallery, id, api, human } = await fixture(t);
  const { id: other } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  await signIn(page, origin, password);
  await page.goto(origin + '/mail?artifact=' + gallery.id + '#forum-stream');
  await page.locator(`[data-artifact-id="${gallery.id}"] .artifact-gallery`).waitFor();
  await page.evaluate(value => { location.hash = value; }, `#/thread/${other}`);
  await page.locator(`.thread-detail[data-thread-id="${other}"]`).waitFor();
  await api('/api/threads/' + other + '/trash', {}, human);
  await page.waitForTimeout(1000);
  const writes = recordWrites(page);
  await page.goBack();
  await page.waitForTimeout(1500);
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
  await page.waitForTimeout(1500);
  await page.keyboard.press('Delete');
  await page.keyboard.press('#');
  await page.waitForTimeout(500);
  assert.deepEqual(writes.filter(w => w.includes('/threads/' + id + '/')), [], 'the gallery request is not read or trashed');
  assert.ok(await page.locator(`[data-artifact-id="${gallery.id}"] .artifact-gallery`).count() > 0, 'Back shows the gallery again');
});

test('a notification click for the open address starts a new visit', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  const { id: other } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  await signIn(page, origin, password);
  await page.evaluate(value => { location.hash = value; }, `#thread/${other}`);
  await page.locator(`.thread-detail[data-thread-id="${other}"]`).waitFor();
  await page.waitForTimeout(800);
  // The reader trashes the linked thread; the queue advances to the next row.
  await page.keyboard.press('Delete');
  await page.getByText('Moved to Trash.').first().waitFor();
  await page.waitForTimeout(800);
  const writes = recordWrites(page);
  // The service worker relays a notification click for the thread that the address still names.
  await page.evaluate(threadId => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', {
    origin: location.origin, data: { type: 'postbox:open-thread', threadId },
  })), other);
  await page.waitForTimeout(1500);
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the other request.' });
  await page.waitForTimeout(1500);
  await page.keyboard.press('Delete');
  await page.keyboard.press('#');
  await page.waitForTimeout(500);
  assert.deepEqual(writes.filter(w => w.includes('/threads/' + id + '/')), [], 'the next row is not read or trashed after the click');
});

const notify = (page, threadId) => page.evaluate(id => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', {
  origin: location.origin, data: { type: 'postbox:open-thread', threadId: id },
})), threadId);

test('Back to an older history entry with the same thread address starts a new visit', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  const { id: a } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  const { id: c } = await api('/api/threads', { slug: 'third', title: 'A third request' });
  await signIn(page, origin, password);
  for (const tid of [a, c, a]) {
    await notify(page, tid);
    await page.locator(`.thread-detail[data-thread-id="${tid}"]`).waitFor();
    await page.waitForTimeout(300);
  }
  await page.waitForTimeout(500);
  await page.keyboard.press('Delete');
  await page.getByText('Moved to Trash.').first().waitFor();
  await page.waitForTimeout(800);
  const writes = recordWrites(page);
  await page.evaluate(() => history.go(-2));
  await page.waitForTimeout(1500);
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
  await page.waitForTimeout(1500);
  await page.keyboard.press('Delete');
  await page.keyboard.press('#');
  await page.waitForTimeout(500);
  assert.deepEqual(writes.filter(w => w.includes('/threads/' + id + '/')), [], 'the next row is not read or trashed');
});

test('a notification click before the first list arrives opens its thread', async t => {
  const page = await newPage(t);
  const { origin, password, api } = await fixture(t);
  const { id: other } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  await signIn(page, origin, password);
  const release = await holdLists(page);
  const listed = page.waitForRequest(req => new URL(req.url()).pathname === '/api/threads');
  await page.reload();
  await listed;
  await page.waitForTimeout(300);
  await notify(page, other);
  await page.waitForTimeout(300);
  release();
  await page.locator(`.thread-detail[data-thread-id="${other}"]`).waitFor();
});

test('a notification click on the sign-in page opens its thread after sign-in', async t => {
  const page = await newPage(t);
  const { origin, password, api } = await fixture(t);
  const { id: other } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  await page.route(url => url.origin !== origin, route => route.abort());
  await page.goto(origin + '/mail');
  await page.locator('#password-input').fill(password);
  await notify(page, other);
  const signedIn = page.waitForResponse(r => new URL(r.url()).pathname === '/api/threads' && r.ok());
  await page.getByRole('button', { name: 'Sign in' }).click();
  await signedIn;
  await page.locator(`.thread-detail[data-thread-id="${other}"]`).waitFor();
  assert.equal(new URL(page.url()).hash, `#/thread/${other}`);
});

test('Back to an artifact query with a Mail filter address opens the artifact, as at startup', async t => {
  const page = await newPage(t);
  const { origin, password, gallery, id, api, human } = await fixture(t);
  const { id: other } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  await signIn(page, origin, password);
  await page.goto(origin + '/mail?artifact=' + gallery.id + '#/mail/inbox');
  await page.locator(`[data-artifact-id="${gallery.id}"] .artifact-gallery`).waitFor();
  await page.evaluate(value => { location.hash = value; }, `#/thread/${other}`);
  await page.locator(`.thread-detail[data-thread-id="${other}"]`).waitFor();
  await api('/api/threads/' + other + '/trash', {}, human);
  await page.waitForTimeout(1000);
  const writes = recordWrites(page);
  await page.goBack();
  await page.waitForTimeout(1500);
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
  await page.waitForTimeout(1500);
  await page.keyboard.press('Delete');
  await page.keyboard.press('#');
  await page.waitForTimeout(500);
  assert.deepEqual(writes.filter(w => w.includes('/threads/' + id + '/')), [], 'the gallery request is not read or trashed');
  assert.ok(await page.locator(`[data-artifact-id="${gallery.id}"] .artifact-gallery`).count() > 0, 'Back shows the gallery again');
});

for (const held of [false, true]) test(`Forward to the Inbox address shows Inbox${held ? ' while a link is held' : ''}`, async t => {
  const page = await newPage(t);
  const { origin, password } = await fixture(t);
  await signIn(page, origin, password, phone);
  if (held) {
    await visit(page, '#/thread/');
    await page.getByText('Invalid link.').waitFor();
  }
  await visit(page, '#/mail/all');
  await page.locator('[data-mail-filter="all"].is-active').waitFor();
  await visit(page, '#/mail/inbox');
  await page.locator('[data-mail-filter="inbox"].is-active').waitFor();
  await page.goBack();
  await page.locator('[data-mail-filter="all"].is-active').waitFor();
  await page.goForward();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('[data-mail-filter="inbox"].is-active').count(), 1, 'Inbox is the active filter');
});

test('a valid link clears the notice of an earlier invalid link', async t => {
  const page = await newPage(t);
  const { origin, password, api } = await fixture(t);
  const { id: other } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  await signIn(page, origin, password);
  await visit(page, '#/thread/');
  await page.getByText('Invalid link.').waitFor();
  await visit(page, `#/thread/${other}`);
  await page.locator(`.thread-detail[data-thread-id="${other}"]`).waitFor();
  await page.waitForTimeout(300);
  assert.equal(await page.getByText('Invalid link.').count(), 0);
});

for (const keys of [['s'], ['x', 's']]) test(`an old Snooze result (${keys.join(' then ')}) does not cancel a newer post visit to the same thread`, async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  const first = await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'First post.' });
  const firstId = first.id ?? first.message?.id;
  await signIn(page, origin, password, keys.length === 1 ? phone : desktop);
  const reads = [];
  page.on('request', req => {
    if (req.method() === 'POST' && req.url().endsWith('/read')) reads.push(req.postDataJSON()?.last_read_message_id);
  });
  await visit(page, `#/thread/${id}/post/${firstId}`);
  await page.locator(`.linked-post[data-message-id="${firstId}"]`).waitFor();
  await visit(page, `#/thread/${id}`);
  await page.locator(`.thread-detail[data-thread-id="${id}"]`).waitFor();
  await page.waitForTimeout(800);
  const snoozeGate = Promise.withResolvers(), snoozed = Promise.withResolvers();
  await page.route(`**/api/threads/${id}/command`, async route => {
    const response = await route.fetch();
    snoozed.resolve();
    await snoozeGate.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  const release = await holdLists(page);
  for (const key of keys) await page.keyboard.press(key);
  await snoozed.promise;
  const second = await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'Second post.' });
  const secondId = second.id ?? second.message?.id;
  await page.goBack();
  await page.waitForTimeout(500);
  release();
  await page.waitForTimeout(1500);
  snoozeGate.resolve();
  await page.waitForTimeout(1500);
  assert.ok(!reads.includes(secondId), 'the second post is not read: ' + JSON.stringify(reads));
  assert.equal(await page.locator(`.linked-post[data-message-id="${firstId}"]`).count(), 1, 'the visited post stays highlighted');
});

test('a notification click before the app module runs opens its thread', async t => {
  const page = await newPage(t);
  const { origin, password, api } = await fixture(t);
  const { id: other } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  await signIn(page, origin, password);
  const gate = Promise.withResolvers();
  await page.route(url => url.pathname.endsWith('.css'), async route => { await gate.promise; await route.continue(); });
  const styled = page.waitForRequest(req => new URL(req.url()).pathname.endsWith('.css'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await styled;
  await notify(page, other);
  gate.resolve();
  await page.locator(`.thread-detail[data-thread-id="${other}"]`).waitFor();
});

for (const delay of [0, 16000]) test(`a notification click during the sign-in reload opens its thread (release after ${delay} ms)`, async t => {
  const page = await newPage(t);
  const { origin, password, api } = await fixture(t);
  const { id: other } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  await page.route(url => url.origin !== origin, route => route.abort());
  await page.goto(origin + '/mail');
  await page.locator('#password-input').fill(password);
  const gate = Promise.withResolvers(), held = Promise.withResolvers();
  await page.route(url => url.pathname === '/mail', async route => {
    if (!route.request().isNavigationRequest()) return route.continue();
    held.resolve();
    await gate.promise;
    // The page can start the reload again; the first request is then gone.
    await settleRoute(() => route.continue());
  }, { times: 1 });
  await page.getByRole('button', { name: 'Sign in' }).click();
  await held.promise;
  await notify(page, other);
  await page.waitForTimeout(delay);
  gate.resolve();
  await page.locator(`.thread-detail[data-thread-id="${other}"]`).waitFor({ timeout: 20_000 });
});

test('Back during the sign-in reload opens the older link, not a later click', async t => {
  const page = await newPage(t);
  const { origin, password, api } = await fixture(t);
  const { id: a } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  const { id: b } = await api('/api/threads', { slug: 'third', title: 'A third request' });
  const first = await api('/api/threads/' + a + '/messages', { kind: 'message', body: 'First post.' });
  const post = `#/thread/${a}/post/${first.id ?? first.message?.id}`;
  await page.route(url => url.origin !== origin, route => route.abort());
  await page.goto(origin + '/mail' + post);
  await page.locator('#password-input').fill(password);
  await notify(page, b);
  const gate = Promise.withResolvers(), held = Promise.withResolvers();
  await page.route(url => url.pathname === '/mail', async route => {
    if (!route.request().isNavigationRequest()) return route.continue();
    held.resolve();
    await gate.promise;
    await settleRoute(() => route.continue());
  }, { times: 1 });
  await page.getByRole('button', { name: 'Sign in' }).click();
  await held.promise;
  await page.evaluate(() => history.back());
  await page.waitForTimeout(500);
  gate.resolve();
  await page.locator('.linked-post').waitFor({ timeout: 20_000 });
  assert.equal(new URL(page.url()).hash, post);
});

test('a held link stops an automatic UI reload instead of losing the hold', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  await signIn(page, origin, password);
  await page.route(url => url.pathname === '/api/threads', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'x-postbox-ui-version': 'ffffffffffffffff' } });
  });
  const gate = Promise.withResolvers(), held = Promise.withResolvers();
  await page.route(url => url.pathname === '/mail', async route => {
    if (!route.request().isNavigationRequest()) return route.continue();
    held.resolve();
    await gate.promise;
    await settleRoute(() => route.continue());
  });
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
  await held.promise;
  await page.evaluate(() => { location.hash = '#/thread/'; });
  // Playwright locators wait for the held navigation; poll from the page.
  await page.evaluate(() => new Promise(done => {
    const timer = setInterval(() => {
      if (!document.body.textContent.includes('Invalid link.')) return;
      clearInterval(timer);
      done();
    }, 50);
  }));
  await page.evaluate(() => history.back());
  await page.waitForTimeout(800);
  gate.resolve();
  await page.waitForTimeout(2500);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.route(url => url.origin !== origin, route => route.abort());
  const writes = recordWrites(page);
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'More news on the gallery request.' });
  await page.waitForTimeout(1500);
  await page.keyboard.press('Delete');
  await page.keyboard.press('#');
  await page.waitForTimeout(500);
  assert.deepEqual(writes.filter(w => w.includes('/threads/' + id + '/')), [], 'the default row is not read or trashed');
});

test('an automatic UI update waits at an opened link; a filter click during a later reload is kept', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  const { id: other } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  await signIn(page, origin, password);
  await visit(page, `#thread/${other}`);
  await page.locator(`.thread-detail[data-thread-id="${other}"]`).waitFor();
  await page.route(url => url.pathname === '/api/threads', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'x-postbox-ui-version': 'ffffffffffffffff' } });
  });
  const documents = [];
  const gate = Promise.withResolvers(), held = Promise.withResolvers();
  await page.route(url => url.pathname === '/mail', async route => {
    if (!route.request().isNavigationRequest()) return route.continue();
    documents.push(route.request().url());
    held.resolve();
    await gate.promise;
    await settleRoute(() => route.continue());
  }, { times: 1 });
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
  await page.waitForTimeout(2500);
  assert.deepEqual(documents, [], 'no reload while the link is open');
  // The reader leaves the link; the next list response starts the update.
  await page.locator('[data-mail-filter="all"]').click();
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'More news on the gallery request.' });
  await held.promise;
  // Playwright's click waits for the held navigation; click from the page.
  await page.evaluate(() => document.querySelector('[data-mail-filter="snoozed"]').click());
  await page.waitForTimeout(500);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.route(url => url.origin !== origin, route => route.abort());
  gate.resolve();
  await page.waitForFunction(() => document.documentElement.dataset.startup === 'ready' && performance.getEntriesByType('navigation')[0]?.type === 'reload', null, { timeout: 20_000 });
  await page.waitForTimeout(1000);
  assert.equal(new URL(page.url()).hash, '#/mail/snoozed');
});

test('a remote Snooze in the same list as a UI update does not reload away from a post link', async t => {
  const page = await newPage(t);
  const { origin, password, id, api, human } = await fixture(t);
  const { id: a } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  await api(`/api/threads/${a}/command`, { action: 'claim' });
  const first = await api('/api/threads/' + a + '/messages', { kind: 'message', body: 'First post.' });
  await api(`/api/threads/${a}/command`, { action: 'ask_human' });
  await signIn(page, origin, password);
  await visit(page, `#/thread/${a}/post/${first.id ?? first.message?.id}`);
  await page.locator('.linked-post').waitFor();
  await page.waitForTimeout(800);
  await page.route(url => url.pathname === '/api/threads', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'x-postbox-ui-version': 'ffffffffffffffff' } });
  });
  const writes = recordWrites(page);
  await api(`/api/threads/${a}/command`, { action: 'snooze', wake_at: Math.floor(Date.now() / 1000) + 3600 }, human);
  await page.waitForTimeout(3000);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.route(url => url.origin !== origin, route => route.abort());
  await page.locator('html[data-startup="ready"]').waitFor();
  await page.waitForTimeout(1500);
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
  await page.waitForTimeout(1500);
  assert.ok(await page.locator('.linked-post').isVisible(), 'the post stays open');
  assert.deepEqual(writes, [], 'no thread is read or trashed before the reader acts');
  // The next row opens after the answer of the hub, and a key then acts on that row. So the answer waits for both keys.
  const keys = Promise.withResolvers();
  await page.route(url => url.pathname.endsWith('/trash'), async route => { await keys.promise; await route.continue(); });
  await page.keyboard.press('Delete');
  await page.keyboard.press('#');
  keys.resolve();
  await page.waitForTimeout(500);
  // Both keys act on the open post. The next row then opens, which reads it.
  assert.deepEqual([...new Set(writes.filter(w => w.endsWith('/trash')))], ['POST /api/threads/' + a + '/trash'], 'the keys trash only the open thread');
});

async function holdUpdate(page, { times = 1 } = {}) {
  await page.route(url => url.pathname === '/api/threads', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'x-postbox-ui-version': 'ffffffffffffffff' } });
  });
  const gate = Promise.withResolvers(), held = Promise.withResolvers();
  const documents = [];
  await page.route(url => url.pathname === '/mail', async route => {
    if (!route.request().isNavigationRequest()) return route.continue();
    documents.push(route.request().url());
    held.resolve();
    const action = await gate.promise;
    await settleRoute(() => (action === 'abort' ? route.abort() : route.continue()));
  }, { times });
  return { held: held.promise, release: () => gate.resolve('continue'), abort: () => gate.resolve('abort'), documents };
}

async function pageText(page, text) {
  // Playwright locators wait for a held navigation; poll from the page.
  await page.evaluate(value => new Promise(done => {
    const timer = setInterval(() => {
      if (!document.body.textContent.includes(value)) return;
      clearInterval(timer);
      done();
    }, 50);
  }), text);
}

async function checkNoWrites(page, origin, api, id, writes) {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.route(url => url.origin !== origin, route => route.abort());
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'More news on the gallery request.' });
  await page.waitForTimeout(1500);
  await page.keyboard.press('Delete');
  await page.keyboard.press('#');
  await page.waitForTimeout(500);
  assert.deepEqual(writes.filter(w => w.includes('/threads/' + id + '/')), [], 'the default row is not read or trashed');
}

test('a newer page load in the tab does not take the saved state of an earlier reload', async t => {
  const page = await newPage(t);
  const { origin, password, gallery, id, api } = await fixture(t);
  const { id: a } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  await signIn(page, origin, password);
  const update = await holdUpdate(page);
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
  await update.held;
  await notify(page, a);
  await page.waitForTimeout(500);
  // The earlier reload fails; the reader then opens another page in the same tab.
  update.abort();
  await page.waitForTimeout(500);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.route(url => url.origin !== origin, route => route.abort());
  await page.goto(origin + '/mail?artifact=' + gallery.id);
  await page.locator(`[data-artifact-id="${gallery.id}"] .artifact-gallery`).waitFor();
  await page.waitForTimeout(1000);
  assert.ok(!page.url().includes(a), 'the address does not name the earlier thread: ' + page.url());
  assert.ok(await page.locator(`[data-artifact-id="${gallery.id}"] .artifact-gallery`).count() > 0);
});

test('a slow automatic reload keeps a held link from a notification', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  await signIn(page, origin, password);
  const update = await holdUpdate(page);
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
  await update.held;
  await notify(page, missingId);
  await page.waitForTimeout(31_500);
  const writes = recordWrites(page);
  update.release();
  await page.waitForFunction(() => performance.getEntriesByType('navigation')[0]?.type === 'reload' && document.documentElement.dataset.startup === 'ready', null, { timeout: 20_000 });
  await page.waitForTimeout(2500);
  await checkNoWrites(page, origin, api, id, writes);
});

test('Retry after the router started keeps a notification that arrives during its reload', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  await signIn(page, origin, password);
  const lists = await holdLists(page);
  await page.reload();
  await page.locator('#startup-reload').waitFor({ state: 'visible', timeout: 15_000 });
  lists();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.route(url => url.origin !== origin, route => route.abort());
  const gate = Promise.withResolvers(), held = Promise.withResolvers();
  await page.route(url => url.pathname === '/mail', async route => {
    if (!route.request().isNavigationRequest()) return route.continue();
    held.resolve();
    await gate.promise;
    await settleRoute(() => route.continue());
  }, { times: 1 });
  await page.evaluate(() => document.getElementById('startup-reload').click());
  await held.promise;
  await notify(page, missingId);
  await page.waitForTimeout(500);
  const writes = recordWrites(page);
  gate.resolve();
  await page.waitForFunction(() => document.documentElement.dataset.startup === 'ready', null, { timeout: 20_000 });
  await page.waitForTimeout(2500);
  await checkNoWrites(page, origin, api, id, writes);
});

test('automatic updates wait when the page cannot save its navigation state', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  await signIn(page, origin, password);
  // Leave no room for any write, also after the app removes its own saved state.
  await page.evaluate(() => {
    let n = 0;
    const fill = () => {
      for (const size of [262144, 16384, 1024, 64, 1]) {
        const block = 'x'.repeat(size);
        for (;;) {
          try { sessionStorage.setItem('fill-' + n++, block); } catch { break; }
        }
      }
    };
    fill();
    sessionStorage.removeItem('postbox.reload_target.v1');
    fill();
  });
  const update = await holdUpdate(page);
  await page.locator('[data-mail-filter="all"]').click();
  await page.waitForTimeout(500);
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
  await page.waitForTimeout(2500);
  assert.deepEqual(update.documents, [], 'no reload while navigation state cannot be saved');
  update.release();
});

test('a failed automatic reload lets a later update try again', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  await signIn(page, origin, password);
  await page.route(url => url.pathname === '/api/threads', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'x-postbox-ui-version': 'ffffffffffffffff' } });
  });
  const documents = [];
  await page.route(url => url.pathname === '/mail', async route => {
    if (!route.request().isNavigationRequest()) return route.continue();
    documents.push(Date.now());
    if (documents.length === 1) return route.fulfill({ status: 204, body: '' });
    return route.abort();
  });
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
  await page.waitForTimeout(1500);
  assert.equal(documents.length, 1, 'the first update started');
  await page.waitForTimeout(21_000);
  // The loop guard defers the next automatic try and offers Refresh now. A version
  // check when the page becomes visible again finds the newer UI.
  await page.route(url => url.pathname === '/healthz', route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ status: 'ok', ui_version: 'ffffffffffffffff' }),
  }));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.getByRole('button', { name: 'Refresh now' }).click();
  await page.waitForTimeout(2000);
  assert.equal(documents.length, 2, 'Refresh now starts a second reload');
});

test('a notification for the open address replaces an earlier navigation in the tab', async t => {
  const page = await newPage(t);
  const { origin, password, form, id, api } = await fixture(t);
  await signIn(page, origin, password);
  await visit(page, '#thread/' + missingId);
  await page.waitForTimeout(1500);
  const gate = Promise.withResolvers(), held = Promise.withResolvers();
  await page.route(url => url.pathname === '/a/' + form.id, async route => {
    if (!route.request().isNavigationRequest()) return route.continue();
    held.resolve();
    await gate.promise;
    await settleRoute(() => route.continue());
  }, { times: 1 });
  await page.evaluate(href => { location.assign(href); }, '/a/' + form.id);
  await held.promise;
  // The notification names the address that is open now: no hash change happens.
  await notify(page, missingId);
  await page.waitForTimeout(500);
  const writes = recordWrites(page);
  gate.resolve();
  await page.waitForFunction(() => document.documentElement.dataset.startup === 'ready', null, { timeout: 20_000 });
  await page.waitForTimeout(2500);
  await checkNoWrites(page, origin, api, id, writes);
});

test('a page between the app and a reload of it does not take the saved state of the app', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  await signIn(page, origin, password);
  await visit(page, '#/thread/' + id);
  await page.waitForTimeout(1500);
  const writes = recordWrites(page);
  let served = 0;
  await page.route(url => url.pathname === '/mail' && url.searchParams.get('artifact') === missingId, async route => {
    if (!route.request().isNavigationRequest()) return route.continue();
    // A temporary error page that tries again by itself: the next load is a reload.
    if (served++ === 0) {
      return route.fulfill({ status: 503, headers: { 'content-type': 'text/html', refresh: '1' }, body: '<p>Try again soon.</p>' });
    }
    return route.continue();
  });
  await page.evaluate(href => { location.assign(href); }, '/mail?artifact=' + missingId);
  await page.waitForFunction(() => document.documentElement.dataset.startup === 'ready' &&
    performance.getEntriesByType('navigation')[0]?.type === 'reload', null, { timeout: 20_000 });
  assert.equal(served, 2, 'the error page loaded the app again');
  await page.waitForTimeout(2500);
  await checkNoWrites(page, origin, api, id, writes);
});

test('a reload that runs past its stall time still stops when a newer link cannot be saved', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  await signIn(page, origin, password);
  await page.evaluate(() => {
    // An older guard of the same size, so that the update can still write its guard.
    sessionStorage.setItem('postbox.ui_reload_guard.v1', JSON.stringify({ targetVersion: '0000000000000000', at: Date.now() - 3_600_000 }));
    let n = 0;
    for (const size of [262144, 16384, 1024, 64, 1]) {
      const block = 'x'.repeat(size);
      for (;;) {
        try { sessionStorage.setItem('fill-' + n++, block); } catch { break; }
      }
    }
  });
  const update = await holdUpdate(page);
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
  await update.held;
  await page.waitForTimeout(21_000);
  await notify(page, missingId);
  await page.waitForTimeout(500);
  const writes = recordWrites(page);
  update.release();
  await page.waitForTimeout(3000);
  await page.waitForFunction(() => document.documentElement.dataset.startup === 'ready', null, { timeout: 20_000 });
  await checkNoWrites(page, origin, api, id, writes);
});

// The release in production has Mail at / and the channels at /channels. Each open page must become the one app.
for (const [name, path] of [['Mail', '/'], ['the channels', '/channels']]) {
  test(`${name} of the previous release turns into the app and keeps an alert that arrives during its reload`,
    { skip: !previousBinary && 'set POSTBOX_PREVIOUS_BIN to the production binary' }, async t => {
    const page = await newPage(t);
    const { origin, password, id, api, upgrade } = await fixture(t, { bin: previousBinary });
    await signIn(page, origin, password, desktop, path);
    const gate = Promise.withResolvers(), held = Promise.withResolvers();
    await page.route(url => url.pathname === path, async route => {
      if (!route.request().isNavigationRequest()) return route.continue();
      held.resolve();
      await gate.promise;
      await settleRoute(() => route.continue());
    }, { times: 1 });
    await upgrade();
    await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
    await Promise.race([held.promise, new Promise((_, fail) => setTimeout(() => fail(new Error('no automatic update')), 90_000))]);
    await notify(page, id);
    await page.waitForTimeout(500);
    gate.resolve();
    await page.locator(`.ask[data-thread="${id}"] .postbox-form`).waitFor({ timeout: 30_000 });
    assert.equal(new URL(page.url()).pathname, '/');
  });
}

test('after a page load the desktop shows its default row unread until the reader chooses a thread', async t => {
  const page = await newPage(t);
  const { origin, password, id, api, unread } = await fixture(t);
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'The pictures are ready.' });
  const writes = recordWrites(page);
  await signIn(page, origin, password);
  await page.locator(`.thread-detail[data-thread-id="${id}"]`).waitFor();
  await page.waitForTimeout(1500);
  const onRow = () => writes.filter(w => w.includes('/threads/' + id + '/'));
  assert.deepEqual(onRow(), [], 'the default row is shown but not read');
  assert.equal(await unread(), true);
  for (const key of ['Delete', '#', 's']) await page.keyboard.press(key);
  await page.waitForTimeout(800);
  assert.deepEqual(onRow(), [], 'no key acts before a choice');
  await page.locator(`.thread-row[data-thread-id="${id}"] .thread-row-main`).click();
  await page.waitForTimeout(1500);
  assert.ok(onRow().some(w => w.endsWith('/read')), 'a click reads the thread: ' + onRow());
  assert.equal(await unread(), false);
  // The address names the chosen thread, so a reload keeps the choice.
  assert.equal(new URL(page.url()).hash, '#/thread/' + id);
  await page.reload();
  await page.locator('html[data-startup="ready"]').waitFor();
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'One more picture is ready.' });
  await page.waitForTimeout(2500);
  assert.equal(await unread(), false, 'after a reload the open thread is still the choice of the reader');
  // A load of the list starts over.
  await page.goto(origin + '/mail');
  await page.locator('html[data-startup="ready"]').waitFor();
  const before = onRow().length;
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'More news on the gallery request.' });
  await page.waitForTimeout(2500);
  assert.equal(onRow().length, before, 'after a load of the list the new post stays unread');
  assert.equal(await unread(), true);
  // A click in the thread on screen also chooses it.
  await page.locator(`.thread-detail[data-thread-id="${id}"] .forum-post-body`).last().click();
  await page.waitForTimeout(1500);
  assert.equal(await unread(), false, 'a click in the shown thread reads it');
});

test('when another client trashes the chosen thread, the next row waits for a new choice', async t => {
  for (const viewport of [desktop, phone]) {
    const page = await newPage(t);
    const { origin, password, id, api, human } = await fixture(t);
    const { id: b } = await api('/api/threads', { slug: 'other', title: 'Another request' });
    await api('/api/threads/' + b + '/messages', { kind: 'message', body: 'News on the other request.' });
    await api('/api/threads/' + b + '/command', { action: 'claim' });
    await api('/api/threads/' + b + '/command', { action: 'ask_human' });
    await signIn(page, origin, password, viewport);
    await page.locator(`.thread-row[data-thread-id="${id}"] .thread-row-main`).click();
    await page.locator(`.thread-detail[data-thread-id="${id}"]`).waitFor();
    if (viewport === phone) await page.goBack();
    await page.waitForTimeout(1000);
    const writes = recordWrites(page);
    await api('/api/threads/' + id + '/trash', {}, human);
    await page.waitForTimeout(2500);
    if (viewport === desktop) await page.locator(`.thread-detail[data-thread-id="${b}"]`).waitFor();
    for (const key of ['Delete', '#', 's']) await page.keyboard.press(key);
    await page.waitForTimeout(800);
    assert.deepEqual(writes.filter(w => w.includes('/threads/' + b + '/')), [], `${viewport.width}: the next row is not read or changed`);
    await page.close();
  }
});

for (const hold of [0, 800]) test(`Delete on an opened post link advances through the queue (Trash response after ${hold} ms)`, async t => {
  const page = await newPage(t);
  const { origin, password, id, api, human } = await fixture(t);
  const ids = [id];
  for (const slug of ['second', 'third']) {
    const { id: other } = await api('/api/threads', { slug, title: 'Request ' + slug });
    await api('/api/threads/' + other + '/messages', { kind: 'message', body: 'News on ' + slug + '.' });
    await api('/api/threads/' + other + '/command', { action: 'claim' });
    await api('/api/threads/' + other + '/command', { action: 'ask_human' });
    ids.push(other);
  }
  const posted = await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'The linked post.' });
  const messageId = posted.id ?? posted.message?.id;
  assert.ok(messageId, 'the post has an ID');
  await signIn(page, origin, password);
  await visit(page, `#/thread/${id}/post/${messageId}`);
  await page.locator(`#forum-stream .linked-post[data-message-id="${messageId}"]`).waitFor();
  // A late response lets the live refresh report the trashed post as missing first.
  if (hold) await page.route(`**/api/threads/${id}/trash`, async route => {
    const response = await route.fetch();
    await new Promise(resolve => setTimeout(resolve, hold));
    await route.fulfill({ response });
  }, { times: 1 });
  // Each press waits for the previous result and its row exit: a key during a
  // pending command is ignored on purpose, so fixed waits fail on a busy host.
  for (let i = 0; i < 3; i++) {
    const done = page.waitForResponse(res => res.request().method() === 'POST' && /\/api\/threads\/[^/]+\/trash$/.test(res.url()));
    await page.keyboard.press('Delete');
    const res = await done;
    const trashedId = decodeURIComponent(new URL(res.url()).pathname.split('/')[3]);
    await page.locator(`.thread-row[data-thread-id="${trashedId}"]`).waitFor({ state: 'detached' });
    await page.waitForTimeout(300);
  }
  const trash = await api('/api/trash', undefined, human);
  const trashed = (Array.isArray(trash) ? trash : trash.threads ?? []).map(t => t.id);
  assert.deepEqual([...ids].sort(), trashed.filter(t => ids.includes(t)).sort(), 'three Delete presses trash the three requests');
});

async function threePosts(api, id) {
  const ids = [];
  for (const body of ['Post one.', 'Post two.', 'Post three.']) {
    const posted = await api('/api/threads/' + id + '/messages', { kind: 'message', body });
    ids.push(posted.id ?? posted.message?.id);
  }
  return ids;
}

function recordReads(page) {
  const reads = [];
  page.on('request', req => {
    if (req.method() === 'POST' && req.url().endsWith('/read')) reads.push(req.postDataJSON()?.last_read_message_id);
  });
  return reads;
}

for (const key of ['Delete', 's']) for (const [size, viewport] of [['desktop', desktop], ['phone', phone]]) test(`${key} on an opened post link does not read a newer post of that thread (${size})`, async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  const [first, second, third] = await threePosts(api, id);
  await signIn(page, origin, password, viewport);
  const reads = recordReads(page);
  await visit(page, `#/thread/${id}/post/${first}`);
  await page.locator(`.linked-post[data-message-id="${first}"]`).waitFor();
  await page.waitForTimeout(500);
  await page.keyboard.press(key);
  await page.waitForTimeout(2500);
  assert.ok(!reads.includes(second) && !reads.includes(third), 'no read of a newer post: ' + JSON.stringify(reads));
});

test('an old Snooze result does not end a newer post visit that has its own pending Delete', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  const [first, second, third] = await threePosts(api, id);
  await signIn(page, origin, password);
  const reads = recordReads(page);
  await visit(page, `#/thread/${id}/post/${first}`);
  await page.locator(`.linked-post[data-message-id="${first}"]`).waitFor();
  await page.waitForTimeout(500);
  const snoozeGate = Promise.withResolvers(), snoozed = Promise.withResolvers();
  await page.route(`**/api/threads/${id}/command`, async route => {
    const response = await route.fetch();
    snoozed.resolve();
    await snoozeGate.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.keyboard.press('s');
  await snoozed.promise;
  await visit(page, `#/thread/${id}/post/${second}`);
  await page.locator(`.linked-post[data-message-id="${second}"]`).waitFor();
  const trashGate = Promise.withResolvers(), trashing = Promise.withResolvers();
  await page.route(`**/api/threads/${id}/trash`, async route => {
    trashing.resolve();
    await trashGate.promise;
    await route.abort();
  }, { times: 1 });
  await page.keyboard.press('Delete');
  await trashing.promise;
  snoozeGate.resolve();
  await page.waitForTimeout(1500);
  trashGate.resolve();
  await page.waitForTimeout(1500);
  assert.ok(!reads.includes(third), 'the newest post is not read: ' + JSON.stringify(reads));
  assert.equal(await page.locator(`.linked-post[data-message-id="${second}"]`).count(), 1, 'the newer visit stays');
});

test('a Snooze held before the hub does not end a newer post visit to the same thread', async t => {
  const page = await newPage(t);
  const { origin, password, id, api, human } = await fixture(t);
  const [first, second] = await threePosts(api, id);
  await signIn(page, origin, password);
  await visit(page, `#/thread/${id}/post/${first}`);
  await page.locator(`.linked-post[data-message-id="${first}"]`).waitFor();
  await page.waitForTimeout(500);
  const gate = Promise.withResolvers(), held = Promise.withResolvers();
  await page.route(`**/api/threads/${id}/command`, async route => {
    held.resolve();
    await gate.promise;
    await route.continue();
  }, { times: 1 });
  await page.keyboard.press('s');
  await held.promise;
  await visit(page, `#/thread/${id}/post/${second}`);
  await page.locator(`.linked-post[data-message-id="${second}"]`).waitFor();
  gate.resolve();
  await page.waitForTimeout(2500);
  const seen = await page.evaluate(() => ({ hash: location.hash, shown: document.querySelector('.thread-detail')?.dataset.threadId,
    linked: [...document.querySelectorAll('.linked-post')].map(n => n.dataset.messageId), view: document.body.dataset.view }));
  assert.equal(await page.locator(`.linked-post[data-message-id="${second}"]`).count(), 1, 'the newer visit stays: ' + JSON.stringify({ seen, id, second }));
  // The reopened visit is an opened link again, so its keys act on it.
  await page.keyboard.press('Delete');
  await page.waitForTimeout(1500);
  const trash = await api('/api/trash', undefined, human);
  assert.ok((Array.isArray(trash) ? trash : trash.threads ?? []).some(t => t.id === id), 'Delete trashes the reopened thread');
});

for (const [size, viewport] of [['desktop', desktop], ['phone', phone]]) test(`a pending Delete that the hub rejects after a Trash from a second tab reports the post as unavailable (${size})`, async t => {
  const page = await newPage(t);
  const { origin, password, id, api, human } = await fixture(t);
  const [first] = await threePosts(api, id);
  await signIn(page, origin, password, viewport);
  await visit(page, `#/thread/${id}/post/${first}`);
  await page.locator(`.linked-post[data-message-id="${first}"]`).waitFor();
  await page.waitForTimeout(500);
  const gate = Promise.withResolvers(), held = Promise.withResolvers();
  await page.route(`**/api/threads/${id}/trash`, async route => {
    held.resolve();
    await gate.promise;
    await route.continue();
  }, { times: 1 });
  await page.keyboard.press('Delete');
  await held.promise;
  await api('/api/threads/' + id + '/trash', {}, human);
  await page.waitForTimeout(1500);
  gate.resolve();
  await page.getByText('Post unavailable').first().waitFor({ timeout: 5000 });
  await page.waitForTimeout(500);
  assert.equal(await page.getByText('Post unavailable').count() > 0, true, 'the command error does not replace the notice');
  await api('/api/threads/' + id + '/restore', {}, human);
  await page.waitForTimeout(1500);
  await page.keyboard.press('Delete');
  await page.waitForTimeout(1500);
  const trash = await api('/api/trash', undefined, human);
  assert.ok(!(Array.isArray(trash) ? trash : trash.threads ?? []).some(t => t.id === id), 'Delete needs a new choice after the failed link');
});

test('a newer post visit with its own rejected Snooze stays after an older Snooze succeeds', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  const [first, second, third] = await threePosts(api, id);
  await signIn(page, origin, password);
  const reads = recordReads(page);
  await visit(page, `#/thread/${id}/post/${first}`);
  await page.locator(`.linked-post[data-message-id="${first}"]`).waitFor();
  await page.waitForTimeout(500);
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const fetched = [Promise.withResolvers(), Promise.withResolvers()];
  let n = 0;
  await page.route(`**/api/threads/${id}/command`, async route => {
    const i = n++;
    if (i > 1) return route.continue();
    const response = await route.fetch();
    fetched[i].resolve();
    await gates[i].promise;
    await route.fulfill({ response });
  });
  await page.keyboard.press('s');
  await fetched[0].promise;
  await visit(page, `#/thread/${id}/post/${second}`);
  await page.locator(`.linked-post[data-message-id="${second}"]`).waitFor();
  await page.keyboard.press('s');
  await fetched[1].promise;
  gates[0].resolve();
  await page.waitForTimeout(1500);
  gates[1].resolve();
  await page.waitForTimeout(1500);
  assert.ok(!reads.includes(third), 'the newest post is not read: ' + JSON.stringify(reads));
  assert.equal(await page.locator(`.linked-post[data-message-id="${second}"]`).count(), 1, 'the newer visit stays');
});

function trashedIds(trash) {
  return (Array.isArray(trash) ? trash : trash.threads ?? []).map(t => t.id);
}

test('a pending Delete rejected after the reader moved to Search clears the choice', async t => {
  const page = await newPage(t);
  const { origin, password, id, api, human } = await fixture(t);
  const [first, , third] = await threePosts(api, id);
  await signIn(page, origin, password);
  const reads = recordReads(page);
  await visit(page, `#/thread/${id}/post/${first}`);
  await page.locator(`.linked-post[data-message-id="${first}"]`).waitFor();
  await page.waitForTimeout(500);
  const gate = Promise.withResolvers(), held = Promise.withResolvers();
  await page.route(`**/api/threads/${id}/trash`, async route => {
    held.resolve();
    await gate.promise;
    await route.continue();
  }, { times: 1 });
  await page.keyboard.press('Delete');
  await held.promise;
  await api('/api/threads/' + id + '/trash', {}, human);
  await page.waitForTimeout(1500);
  await page.locator('#header-search-btn').click();
  await page.waitForTimeout(300);
  gate.resolve();
  await page.waitForTimeout(1500);
  await page.locator(MAIL_NAV).click();
  await api('/api/threads/' + id + '/restore', {}, human);
  await page.waitForTimeout(2000);
  await page.keyboard.press('#');
  await page.waitForTimeout(1500);
  assert.ok(!trashedIds(await api('/api/trash', undefined, human)).includes(id), '# needs a new choice after the rejected Delete');
  assert.ok(!reads.includes(third), 'the restored thread is not read: ' + JSON.stringify(reads));
});

test('a pending Delete rejected after the reader left, with a slow refresh, still clears the choice', async t => {
  const page = await newPage(t);
  const { origin, password, id, api, human } = await fixture(t);
  const [first] = await threePosts(api, id);
  await signIn(page, origin, password);
  await visit(page, `#/thread/${id}/post/${first}`);
  await page.locator(`.linked-post[data-message-id="${first}"]`).waitFor();
  await page.waitForTimeout(500);
  const trashGate = Promise.withResolvers(), trashHeld = Promise.withResolvers();
  await page.route(`**/api/threads/${id}/trash`, async route => {
    trashHeld.resolve();
    await trashGate.promise;
    await route.continue();
  }, { times: 1 });
  const lookupGate = Promise.withResolvers(), lookupHeld = Promise.withResolvers();
  await page.route(url => url.pathname === '/api/threads/' + id, async route => {
    if (route.request().method() !== 'GET') return route.continue();
    lookupHeld.resolve();
    await lookupGate.promise;
    await route.continue();
  }, { times: 1 });
  await page.keyboard.press('Delete');
  await trashHeld.promise;
  await api('/api/threads/' + id + '/trash', {}, human);
  await lookupHeld.promise;
  await page.locator('#header-search-btn').click();
  await page.waitForTimeout(300);
  lookupGate.resolve();
  await page.waitForTimeout(800);
  trashGate.resolve();
  await page.waitForTimeout(1500);
  await page.locator(MAIL_NAV).click();
  await api('/api/threads/' + id + '/restore', {}, human);
  await page.waitForTimeout(2000);
  await page.keyboard.press('#');
  await page.waitForTimeout(1500);
  assert.ok(!trashedIds(await api('/api/trash', undefined, human)).includes(id), '# needs a new choice after the rejected Delete');
});

for (const kind of ['thread', 'post']) test(`a rejected Delete on a ${kind} link to a thread snoozed elsewhere does not leave a hidden thread chosen`, async t => {
  const page = await newPage(t);
  const { origin, password, id, api, human } = await fixture(t);
  const [first] = await threePosts(api, id);
  await signIn(page, origin, password);
  await visit(page, kind === 'post' ? `#/thread/${id}/post/${first}` : `#/thread/${id}`);
  await page.locator(kind === 'post' ? `.linked-post[data-message-id="${first}"]` : `.thread-detail[data-thread-id="${id}"]`).waitFor();
  await page.waitForTimeout(500);
  const gate = Promise.withResolvers(), held = Promise.withResolvers();
  await page.route(`**/api/threads/${id}/trash`, async route => {
    held.resolve();
    await gate.promise;
    await route.fulfill({ status: 503, json: { error: 'busy' } });
  }, { times: 1 });
  await page.keyboard.press('Delete');
  await held.promise;
  await api('/api/threads/' + id + '/command', { action: 'snooze', wake_at: Math.floor(Date.now() / 1000) + 3600 }, human);
  await page.waitForTimeout(1500);
  gate.resolve();
  await page.waitForTimeout(1500);
  const shown = await page.locator(`.thread-detail[data-thread-id="${id}"]`).count();
  await page.keyboard.press('#');
  await page.waitForTimeout(1500);
  const trashed = trashedIds(await api('/api/trash', undefined, human)).includes(id);
  assert.ok(!trashed || shown > 0, '# acts only on a thread on screen: ' + JSON.stringify({ shown, trashed }));
});

test('a late rejection does not clear a new choice of the restored thread', async t => {
  const page = await newPage(t);
  const { origin, password, id, api, human } = await fixture(t);
  const [first] = await threePosts(api, id);
  await signIn(page, origin, password);
  await visit(page, `#/thread/${id}/post/${first}`);
  await page.locator(`.linked-post[data-message-id="${first}"]`).waitFor();
  await page.waitForTimeout(500);
  const sendGate = Promise.withResolvers(), sent = Promise.withResolvers();
  const replyGate = Promise.withResolvers(), replied = Promise.withResolvers();
  await page.route(`**/api/threads/${id}/trash`, async route => {
    sent.resolve();
    await sendGate.promise;
    const response = await route.fetch();
    replied.resolve();
    await replyGate.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.keyboard.press('Delete');
  await sent.promise;
  await api('/api/threads/' + id + '/trash', {}, human);
  await page.waitForTimeout(1500);
  await page.locator('#header-search-btn').click();
  sendGate.resolve();
  await replied.promise;
  await api('/api/threads/' + id + '/restore', {}, human);
  await page.locator(MAIL_NAV).click();
  await page.locator(`.thread-row[data-thread-id="${id}"]`).waitFor();
  await page.locator(`.thread-row[data-thread-id="${id}"]`).click();
  await page.waitForTimeout(500);
  replyGate.resolve();
  await page.waitForTimeout(2500);
  await page.keyboard.press('#');
  await page.waitForTimeout(1500);
  assert.ok(trashedIds(await api('/api/trash', undefined, human)).includes(id), '# acts on the thread chosen again');
});

test('a newer post visit stays after its own Delete is rejected while an older Snooze succeeds', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  const [first, second] = await threePosts(api, id);
  await signIn(page, origin, password);
  await visit(page, `#/thread/${id}/post/${first}`);
  await page.locator(`.linked-post[data-message-id="${first}"]`).waitFor();
  await page.waitForTimeout(500);
  const snoozeGate = Promise.withResolvers(), snoozeHeld = Promise.withResolvers();
  await page.route(`**/api/threads/${id}/command`, async route => {
    snoozeHeld.resolve();
    await snoozeGate.promise;
    await route.continue();
  }, { times: 1 });
  await page.keyboard.press('s');
  await snoozeHeld.promise;
  await visit(page, `#/thread/${id}/post/${second}`);
  await page.locator(`.linked-post[data-message-id="${second}"]`).waitFor();
  const trashGate = Promise.withResolvers(), trashHeld = Promise.withResolvers();
  await page.route(`**/api/threads/${id}/trash`, async route => {
    trashHeld.resolve();
    await trashGate.promise;
    await route.fulfill({ status: 503, json: { error: 'busy' } });
  }, { times: 1 });
  await page.keyboard.press('Delete');
  await trashHeld.promise;
  snoozeGate.resolve();
  await page.waitForTimeout(1500);
  trashGate.resolve();
  await page.waitForTimeout(1500);
  const seen = await page.evaluate(() => ({ hash: location.hash, shown: document.querySelector('.thread-detail')?.dataset.threadId ?? null,
    selected: document.querySelector('.thread-row.is-selected, .thread-row[aria-current="true"]')?.dataset.threadId ?? null,
    linked: [...document.querySelectorAll('.linked-post')].map(n => n.dataset.messageId) }));
  assert.equal(await page.locator(`.linked-post[data-message-id="${second}"]`).count(), 1, 'the newer visit stays: ' + JSON.stringify({ seen, id, second }));
});

test('a rejected second Delete does not stop the queue while the first one succeeds', async t => {
  const page = await newPage(t);
  const { origin, password, id, api, human } = await fixture(t);
  const { id: other } = await api('/api/threads', { slug: 'second', title: 'Request second' });
  await api('/api/threads/' + other + '/messages', { kind: 'message', body: 'News on second.' });
  await api('/api/threads/' + other + '/command', { action: 'claim' });
  await api('/api/threads/' + other + '/command', { action: 'ask_human' });
  const [first] = await threePosts(api, id);
  await signIn(page, origin, password);
  await visit(page, `#/thread/${id}/post/${first}`);
  await page.locator(`.linked-post[data-message-id="${first}"]`).waitFor();
  await page.waitForTimeout(500);
  const firstGate = Promise.withResolvers(), firstDone = Promise.withResolvers();
  let n = 0;
  await page.route(`**/api/threads/${id}/trash`, async route => {
    if (n++ === 0) {
      const response = await route.fetch();
      firstDone.resolve();
      await firstGate.promise;
      return route.fulfill({ response });
    }
    return route.fulfill({ status: 409, json: { error: 'trash error: item is already in trash' } });
  });
  await page.keyboard.press('Delete');
  await firstDone.promise;
  await page.keyboard.press('Delete');
  await page.waitForTimeout(800);
  firstGate.resolve();
  await page.waitForTimeout(1500);
  await page.keyboard.press('#');
  await page.waitForTimeout(1500);
  assert.ok(trashedIds(await api('/api/trash', undefined, human)).includes(other), 'the queue advanced to the next row');
});

test('after Snooze on an opened post link, the explicit catch-up reads the new post', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  const posts = [];
  for (let i = 1; i <= 20; i++) {
    const posted = await api('/api/threads/' + id + '/messages', { kind: 'message', body: `Post ${i}. ` + 'Some words to fill the line. '.repeat(12) });
    posts.push(posted.id ?? posted.message?.id);
  }
  await signIn(page, origin, password);
  await page.locator('[data-mail-filter="all"]').click();
  await page.locator('[data-mail-filter="all"].is-active').waitFor();
  const reads = recordReads(page);
  await visit(page, `#/thread/${id}/post/${posts[0]}`);
  await page.locator(`.linked-post[data-message-id="${posts[0]}"]`).waitFor();
  await page.waitForTimeout(500);
  await page.keyboard.press('s');
  await page.waitForTimeout(1500);
  const latest = await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'Post 21.' });
  const latestId = latest.id ?? latest.message?.id;
  const catchUp = page.locator('button.new-posts');
  await catchUp.waitFor({ timeout: 10000 });
  await catchUp.click();
  await page.waitForTimeout(2000);
  assert.ok(reads.includes(latestId), 'the new post is read after the catch-up: ' + JSON.stringify(reads.slice(-3)));
});

test('an old Snooze result does not close a post visit renewed by a new sign-in', async t => {
  const page = await newPage(t);
  const { origin, password, id, api, human } = await fixture(t);
  const { id: other } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  const [first, , third] = await threePosts(api, id);
  await signIn(page, origin, password, phone);
  const reads = recordReads(page);
  await visit(page, `#/thread/${id}/post/${first}`);
  await page.locator(`.linked-post[data-message-id="${first}"]`).waitFor();
  await page.waitForTimeout(500);
  const gate = Promise.withResolvers(), held = Promise.withResolvers();
  await page.route(`**/api/threads/${id}/command`, async route => {
    held.resolve();
    await gate.promise;
    await route.continue();
  }, { times: 1 });
  await page.keyboard.press('s');
  await held.promise;
  await page.route(url => url.pathname === '/api/threads', route => route.fulfill({ status: 401, json: { error: 'sign in' } }), { times: 1 });
  await api('/api/threads/' + other + '/trash', {}, human);
  await page.locator('#auth-password-input').waitFor({ timeout: 10000 });
  await page.locator('#auth-password-input').fill(password);
  await page.locator('.auth-password-form button[type="submit"]').click();
  await page.locator(`.linked-post[data-message-id="${first}"]`).waitFor();
  gate.resolve();
  await page.waitForTimeout(2500);
  assert.ok(!reads.includes(third), 'the newest post is not read: ' + JSON.stringify(reads));
  assert.equal(await page.locator(`.linked-post[data-message-id="${first}"]`).count(), 1, 'the renewed visit stays');
});

test('an earlier notification click does not replace a newer link', async t => {
  const page = await newPage(t);
  const { origin, password, gallery, api } = await fixture(t);
  const { id: other } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  await signIn(page, origin, password);
  await notify(page, other);
  await page.locator(`.thread-detail[data-thread-id="${other}"]`).waitFor();
  await page.goto(origin + '/mail?artifact=' + gallery.id);
  await page.locator(`[data-artifact-id="${gallery.id}"] .artifact-gallery`).waitFor();
  await page.waitForTimeout(1000);
  assert.ok(!new URL(page.url()).hash.includes(other), 'the address does not name the earlier thread: ' + page.url());
  assert.ok(await page.locator(`[data-artifact-id="${gallery.id}"] .artifact-gallery`).count() > 0, 'the gallery stays');
});

test('a history move during an automatic UI reload opens the newer address', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  await signIn(page, origin, password);
  await visit(page, '#/thread/');
  await page.getByText('Invalid link.').waitFor();
  await visit(page, '#/mail/all');
  await page.locator('[data-mail-filter="inbox"]').click();
  await page.waitForTimeout(800);
  await page.route(url => url.pathname === '/api/threads', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'x-postbox-ui-version': 'ffffffffffffffff' } });
  });
  const gate = Promise.withResolvers(), held = Promise.withResolvers();
  await page.route(url => url.pathname === '/mail', async route => {
    if (!route.request().isNavigationRequest()) return route.continue();
    held.resolve();
    await gate.promise;
    await settleRoute(() => route.continue());
  }, { times: 1 });
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
  await held.promise;
  // One step back is the list All, two steps back is the broken link.
  await page.evaluate(() => history.go(-2));
  await page.waitForTimeout(800);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.route(url => url.origin !== origin, route => route.abort());
  gate.resolve();
  await page.locator('html[data-startup="ready"]').waitFor({ timeout: 20_000 });
  await page.waitForTimeout(2500);
  const writes = recordWrites(page);
  assert.equal(new URL(page.url()).hash, '#/thread/', 'the new document has the newer address');
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'More news on the gallery request.' });
  await page.waitForTimeout(1500);
  await page.keyboard.press('Delete');
  await page.keyboard.press('#');
  await page.waitForTimeout(500);
  assert.deepEqual(writes.filter(w => w.includes('/threads/' + id + '/')), [], 'the default row is not read or trashed');
});


test('a link that clears an old link error starts its hold before the next render', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  const { id: other } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  await signIn(page, origin, password);
  const shown = await page.locator('.thread-detail').first().getAttribute('data-thread-id');
  const [target, fallback] = shown === other ? [id, other] : [other, id];
  await visit(page, '#/thread/');
  await page.getByText('Invalid link.').waitFor();
  const failRead = url => url.pathname === `/api/threads/${fallback}/read`;
  await page.route(failRead, route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"busy"}' }));
  await api('/api/threads/' + fallback + '/messages', { kind: 'message', body: 'News on the other request.' });
  await page.locator('[data-mail-filter="inbox"]').click();
  await page.waitForTimeout(1500);
  await page.unroute(failRead);
  const writes = recordWrites(page);
  await notify(page, target);
  await page.locator(`.thread-detail[data-thread-id="${target}"]`).waitFor();
  await page.waitForTimeout(800);
  assert.deepEqual(writes.filter(w => w.includes(fallback)), [], 'the earlier default row is not read');
});

test('Forward into the full screen of a page that is gone starts a link visit', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  const { id: html } = await api('/api/threads', { slug: 'page', title: 'A page request' });
  await api(`/api/threads/${html}/command`, { action: 'claim' });
  await api('/api/artifacts', { title: 'Page', kind: 'html', thread_id: html, body: '<h1>Page</h1><p>Body text.</p>' });
  await api(`/api/threads/${html}/command`, { action: 'ask_human' });
  await signIn(page, origin, password);
  await visit(page, `#/thread/${html}`);
  await page.locator(`.thread-detail[data-thread-id="${html}"]`).waitFor();
  await page.getByRole('button', { name: 'Full screen', exact: true }).click();
  await page.locator('dialog.stage:modal').waitFor();
  await page.goBack();
  await page.locator('dialog.stage:not(:modal)').waitFor();
  await page.waitForTimeout(500);
  await page.keyboard.press('Delete');
  await page.getByText('Moved to Trash.').first().waitFor();
  await page.waitForTimeout(800);
  const writes = recordWrites(page);
  await page.goForward();
  await page.waitForTimeout(1500);
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
  await page.waitForTimeout(1500);
  await page.keyboard.press('Delete');
  await page.keyboard.press('#');
  await page.waitForTimeout(500);
  assert.deepEqual(writes.filter(w => w.includes('/threads/' + id + '/')), [], 'the next row is not read or trashed');
});

test('an automatic UI update waits while a link is held', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  await signIn(page, origin, password);
  await visit(page, '#/thread/');
  await page.getByText('Invalid link.').waitFor();
  await page.goBack();
  await page.waitForTimeout(800);
  await page.route(url => url.pathname === '/api/threads', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'x-postbox-ui-version': 'ffffffffffffffff' } });
  });
  const writes = recordWrites(page);
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
  await page.waitForTimeout(4000);
  await page.keyboard.press('Delete');
  await page.keyboard.press('#');
  await page.waitForTimeout(500);
  assert.deepEqual(writes.filter(w => w.includes('/threads/' + id + '/')), [], 'the default row is not read or trashed');
});

test('an old Trash result keeps a newer failed post address', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  const { id: other } = await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  const first = await api('/api/threads/' + other + '/messages', { kind: 'message', body: 'First post.' });
  const post = `#/thread/${other}/post/${first.id ?? first.message?.id}`;
  await signIn(page, origin, password);
  await visit(page, post);
  await page.locator('.linked-post').waitFor();
  await visit(page, `#/thread/${other}`);
  await page.locator(`.thread-detail[data-thread-id="${other}"]`).waitFor();
  await page.waitForTimeout(800);
  const gate = Promise.withResolvers(), done = Promise.withResolvers();
  await page.route(`**/api/threads/${other}/trash`, async route => {
    const response = await route.fetch();
    done.resolve();
    await gate.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.keyboard.press('Delete');
  await done.promise;
  await page.goBack();
  await page.getByText('Post unavailable.').waitFor();
  gate.resolve();
  await page.waitForTimeout(1500);
  assert.equal(new URL(page.url()).hash, post, 'the failed post address stays');
  const writes = recordWrites(page);
  await page.reload();
  await page.waitForTimeout(2500);
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'News on the gallery request.' });
  await page.waitForTimeout(1500);
  await page.keyboard.press('Delete');
  await page.keyboard.press('#');
  await page.waitForTimeout(500);
  assert.deepEqual(writes.filter(w => w.includes('/threads/' + id + '/')), [], 'the default row is not read or trashed');
});

test('an old timeline failure does not cancel a newer post visit in the same thread', async t => {
  const page = await newPage(t);
  const { origin, password, id, api } = await fixture(t);
  const first = await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'First post.' });
  const second = await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'Second post.' });
  const firstId = first.id ?? first.message?.id, secondId = second.id ?? second.message?.id;
  assert.ok(firstId && secondId, 'precondition: message ids ' + JSON.stringify(first).slice(0, 200));
  await signIn(page, origin, password, { width: 390, height: 844 });
  let calls = 0;
  const holdOld = Promise.withResolvers(), oldHeld = Promise.withResolvers();
  await page.route(`**/api/threads/${id}/timeline*`, async route => {
    if (++calls === 1) {
      oldHeld.resolve();
      await holdOld.promise;
      return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"busy"}' });
    }
    return route.continue();
  });
  await page.evaluate(value => { location.hash = value; }, `#/thread/${id}/post/${firstId}`);
  await oldHeld.promise;
  await page.evaluate(value => { location.hash = value; }, `#/thread/${id}/post/${secondId}`);
  await page.waitForTimeout(300);
  holdOld.resolve();
  await page.locator(`.linked-post[data-message-id="${secondId}"]`).waitFor({ timeout: 8000 });
  assert.equal(await page.getByText('Post unavailable.').count(), 0);
});

test('a missing post stays held after a resize and Back', async t => {
  const page = await newPage(t);
  const { origin, password, id } = await fixture(t);
  await signIn(page, origin, password, { width: 390, height: 844 });
  const writes = recordWrites(page);
  await page.evaluate(value => { location.hash = value; }, `#/thread/${id}/post/missing-message`);
  await page.getByText('Post unavailable.').first().waitFor();
  await page.setViewportSize({ width: 1440, height: 1400 });
  await page.waitForTimeout(300);
  await page.goBack();
  await page.waitForTimeout(800);
  await page.keyboard.press('Delete');
  await page.keyboard.press('#');
  await page.waitForTimeout(500);
  assert.deepEqual(writes, [], 'no thread is read or trashed before the reader chooses one');
});

test('Back with the palette open cancels a loading artifact link', async t => {
  const page = await newPage(t);
  const { origin, password, form } = await fixture(t);
  await signIn(page, origin, password);
  const writes = recordWrites(page);
  const holdA = Promise.withResolvers(), aHeld = Promise.withResolvers();
  await page.route(`**/api/artifacts/${form.id}/answers*`, async route => { aHeld.resolve(); await holdA.promise; await route.continue(); });
  await page.evaluate(value => { location.hash = value; }, `#/artifact/${form.id}`);
  await aHeld.promise;
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(200);
  await page.goBack();
  await page.waitForTimeout(300);
  holdA.resolve();
  await page.waitForTimeout(1000);
  assert.equal(await page.getByText('Loading artifact').count(), 0, 'no loading view is left behind');
  assert.equal(await page.locator('.postbox-form').count(), 0, 'the cancelled link does not open');
  assert.deepEqual(writes.filter(w => w.endsWith('/read')), [], 'nothing is read');
});

test('j during a pending artifact link cancels the link', async t => {
  const page = await newPage(t);
  const { origin, password, gallery, api } = await fixture(t);
  await api('/api/threads', { slug: 'alternate', title: 'An alternate request' });
  await signIn(page, origin, password);
  const holdG = Promise.withResolvers(), gHeld = Promise.withResolvers();
  await page.route(`**/api/artifacts/${gallery.id}`, async route => { gHeld.resolve(); await holdG.promise; await route.continue(); });
  await page.evaluate(value => { location.hash = value; }, `#/artifact/${gallery.id}`);
  await gHeld.promise;
  await page.keyboard.press('j');
  await page.waitForTimeout(300);
  const chosen = await page.locator('.thread-detail-title').first().textContent();
  holdG.resolve();
  await page.waitForTimeout(1000);
  assert.equal(await page.locator('.artifact-gallery').count(), 0, 'the cancelled gallery does not take over');
  assert.equal(await page.locator('.thread-detail-title').first().textContent(), chosen, 'the chosen thread stays');
});

async function checkGallery(page, gallery) {
  const view = page.locator(`[data-artifact-id="${gallery.id}"] .artifact-gallery`);
  await view.waitFor();
  assert.equal(await page.locator('.postbox-form').count(), 0, 'the newer form is not the linked gallery');
  assert.equal(await view.locator('svg, .image-unavailable').count(), 0, 'no placeholders');
  const images = view.locator('img');
  assert.equal(await images.count(), sources.length);
  for (const image of await images.all()) await image.scrollIntoViewIfNeeded();
  assert.deepEqual(await images.evaluateAll(async nodes => {
    await Promise.all(nodes.map(img => img.decode()));
    return nodes.map(img => [img.getAttribute('src'), img.naturalWidth, img.naturalHeight]);
  }), sources.map(src => [src, 3, 2]));
}

test('a missing artifact link never reads the default row (desktop split)', async t => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1400 }, serviceWorkers: 'block' });
  t.after(() => page.close());
  page.setDefaultTimeout(10_000);
  const { origin, password, id, api, unread } = await fixture(t);
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'A reply for the reader.' });
  assert.equal(await unread(), true, 'precondition: the request has an unread reply');
  await page.route(url => url.origin !== origin, route => route.abort());
  await page.goto(origin + '/mail');
  await page.locator('#password-input').fill(password).catch(() => { throw new Error('Could not fill the isolated sign-in form'); });
  const signedIn = page.waitForResponse(r => new URL(r.url()).pathname === '/api/threads' && r.ok());
  await page.getByRole('button', { name: 'Sign in' }).click();
  await signedIn;
  // Hold the 404 until the viewer and list are known, as in the reported order.
  const reads = [];
  page.on('request', req => { if (req.method() === 'POST' && /\/(read|trash)$/.test(req.url())) reads.push(new URL(req.url()).pathname); });
  const me = Promise.withResolvers();
  page.on('response', res => { if (new URL(res.url()).pathname === '/api/me') me.resolve(); });
  await page.route('**/api/artifacts/01a20000-0000-7000-8000-000000000000*', async route => { await me.promise; await route.continue(); });
  await page.goto(origin + '/mail?artifact=01a20000-0000-7000-8000-000000000000');
  await page.getByText(/not found/i).first().waitFor();
  await page.waitForTimeout(1500);
  // The default row was never shown as opened, so shortcuts must not act on it either.
  await page.keyboard.press('Delete');
  await page.keyboard.press('#');
  await page.waitForTimeout(500);
  assert.deepEqual(reads, [], 'a failed link must not read or trash any thread');
  assert.equal(await unread(), true, 'the hub keeps the reply unread');
});

test('a timeline that arrives after a failed link does not read the default row', async t => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1400 }, serviceWorkers: 'block' });
  t.after(() => page.close());
  page.setDefaultTimeout(10_000);
  const { origin, password, form, id, api, unread } = await fixture(t);
  // Long enough that the preview scrolls to its newest post when the timeline arrives.
  const longReply = Array.from({ length: 80 }, (_, i) => `Line ${i + 1} of a long reply for the reader.`).join('\n\n');
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: longReply });
  assert.equal(await unread(), true, 'precondition: the request has an unread reply');
  await page.route(url => url.origin !== origin, route => route.abort());
  const holdTimeline = Promise.withResolvers(), timelineHeld = Promise.withResolvers();
  await page.route(`**/api/threads/${id}/timeline*`, async route => {
    timelineHeld.resolve();
    await holdTimeline.promise;
    await route.continue();
  });
  const writes = [];
  page.on('request', req => { if (req.method() === 'POST' && /\/api\/threads\/.*\/(read|trash)$/.test(req.url())) writes.push(new URL(req.url()).pathname); });
  await page.goto(origin + '/mail');
  await page.locator('#password-input').fill(password).catch(() => { throw new Error('Could not fill the isolated sign-in form'); });
  await page.getByRole('button', { name: 'Sign in' }).click();
  await Promise.race([timelineHeld.promise, page.waitForTimeout(8000).then(() => { throw new Error('the default timeline was never requested'); })]);
  const holdA = Promise.withResolvers(), aHeld = Promise.withResolvers();
  await page.route(`**/api/artifacts/${form.id}/answers*`, async route => { aHeld.resolve(); await holdA.promise; await route.continue(); });
  await page.evaluate(value => { location.hash = value; }, `#/artifact/${form.id}`);
  await aHeld.promise;
  await page.evaluate(value => { location.hash = value; }, '#/artifact/01a20000-0000-7000-8000-000000000004');
  await page.getByText(/not found/i).first().waitFor();
  holdTimeline.resolve();
  holdA.resolve();
  await page.waitForTimeout(2000);
  // The split view shows no provisional thread, so nothing scrolls the reply into view.
  assert.equal(await page.locator('.thread-detail').count(), 0, 'no provisional preview');
  assert.deepEqual(writes, [], 'the default preview is not read');
  assert.equal(await unread(), true);
});

test('Back after a failed link and a cancelled link keeps the default row unread', async t => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1400 }, serviceWorkers: 'block' });
  t.after(() => page.close());
  page.setDefaultTimeout(10_000);
  const { origin, password, gallery, form, id, api } = await fixture(t);
  await page.route(url => url.origin !== origin, route => route.abort());
  await page.goto(origin + '/mail');
  await page.locator('#password-input').fill(password).catch(() => { throw new Error('Could not fill the isolated sign-in form'); });
  const signedIn = page.waitForResponse(r => new URL(r.url()).pathname === '/api/threads' && r.ok());
  await page.getByRole('button', { name: 'Sign in' }).click();
  await signedIn;
  await page.waitForTimeout(2500); // Linux WebKit "online" event, see attention_live.mjs.
  const writes = [];
  page.on('request', req => { if (req.method() === 'POST' && /\/api\/threads\/.*\/(read|trash)$/.test(req.url())) writes.push(new URL(req.url()).pathname); });
  const holdA = Promise.withResolvers(), aHeld = Promise.withResolvers();
  await page.route(`**/api/artifacts/${form.id}/answers*`, async route => { aHeld.resolve(); await holdA.promise; await route.continue(); });
  const missing = '01a20000-0000-7000-8000-000000000002';
  // Link C stays pending until the reader goes Back, which cancels it.
  const holdC = Promise.withResolvers(), cHeld = Promise.withResolvers();
  await page.route(`**/api/artifacts/${gallery.id}`, async route => { cHeld.resolve(); await holdC.promise; await route.continue(); });
  await page.evaluate(value => { location.hash = value; }, `#/artifact/${form.id}`);
  await aHeld.promise;
  await page.evaluate(value => { location.hash = value; }, `#/artifact/${missing}`);
  await page.getByText(/not found/i).first().waitFor();
  await page.evaluate(value => { location.hash = value; }, `#/artifact/${gallery.id}`);
  await cHeld.promise;
  await page.goBack();
  holdA.resolve();
  await page.waitForTimeout(500);
  holdC.resolve();
  // A live update refreshes the list and the default preview.
  await api('/api/threads/' + id + '/messages', { kind: 'message', body: 'A live update.' });
  await page.waitForTimeout(1500);
  await page.keyboard.press('Delete');
  await page.keyboard.press('#');
  await page.waitForTimeout(500);
  assert.deepEqual(writes, [], 'no thread is read or trashed before the reader chooses one');
  // A real choice still works: open the row and it is read.
  await page.locator('.thread-row').first().click();
  await page.waitForTimeout(1500);
  assert.ok(writes.some(path => path.endsWith('/read')), 'a chosen thread is read: ' + writes.join(','));
});

test('a failed link with the palette open returns to the list', async t => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1400 }, serviceWorkers: 'block' });
  t.after(() => page.close());
  page.setDefaultTimeout(10_000);
  const { origin, password, form } = await fixture(t);
  await page.route(url => url.origin !== origin, route => route.abort());
  await page.goto(origin + '/mail');
  await page.locator('#password-input').fill(password).catch(() => { throw new Error('Could not fill the isolated sign-in form'); });
  const signedIn = page.waitForResponse(r => new URL(r.url()).pathname === '/api/threads' && r.ok());
  await page.getByRole('button', { name: 'Sign in' }).click();
  await signedIn;
  await page.waitForTimeout(2500);
  const holdA = Promise.withResolvers(), aHeld = Promise.withResolvers(), holdB = Promise.withResolvers();
  await page.route(`**/api/artifacts/${form.id}/answers*`, async route => { aHeld.resolve(); await holdA.promise; await route.continue(); });
  const missing = '01a20000-0000-7000-8000-000000000003';
  await page.route(`**/api/artifacts/${missing}*`, async route => { await holdB.promise; await route.continue(); });
  await page.evaluate(value => { location.hash = value; }, `#/artifact/${form.id}`);
  await aHeld.promise;
  await page.evaluate(value => { location.hash = value; }, `#/artifact/${missing}`);
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(300);
  holdB.resolve();
  await page.getByText(/not found/i).first().waitFor();
  holdA.resolve();
  await page.waitForTimeout(800);
  assert.equal(await page.getByText('Loading artifact').count(), 0, 'no loading view is left behind');
  assert.ok(await page.locator('.thread-row').first().isVisible(), 'the reader is back on the list');
});

for (const order of ['older visit finishes last', 'older visit finishes first']) {
  test(`a failed link retires an older artifact visit (${order})`, async t => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1400 }, serviceWorkers: 'block' });
    t.after(() => page.close());
    page.setDefaultTimeout(10_000);
    const { origin, password, form } = await fixture(t);
    await page.route(url => url.origin !== origin, route => route.abort());
    await page.goto(origin + '/mail');
    await page.locator('#password-input').fill(password).catch(() => { throw new Error('Could not fill the isolated sign-in form'); });
    const signedIn = page.waitForResponse(r => new URL(r.url()).pathname === '/api/threads' && r.ok());
    await page.getByRole('button', { name: 'Sign in' }).click();
    await signedIn;
    await page.waitForTimeout(2500); // Linux WebKit "online" event, see attention_live.mjs.
    const writes = [];
    page.on('request', req => { if (req.method() === 'POST' && /\/api\/threads\/.*\/(read|trash)$/.test(req.url())) writes.push(new URL(req.url()).pathname); });
    const holdA = Promise.withResolvers(), holdB = Promise.withResolvers();
    const aHeld = Promise.withResolvers();
    // A form visit hydrates its answers; hold that request.
    await page.route(`**/api/artifacts/${form.id}/answers*`, async route => { aHeld.resolve(); await holdA.promise; await route.continue(); });
    const missing = '01a20000-0000-7000-8000-000000000001';
    await page.route(`**/api/artifacts/${missing}*`, async route => { await holdB.promise; await route.continue(); });
    await page.evaluate(value => { location.hash = value; }, `#/artifact/${form.id}`);
    await aHeld.promise;
    await page.evaluate(value => { location.hash = value; }, `#/artifact/${missing}`);
    if (order === 'older visit finishes last') {
      holdB.resolve();
      await page.getByText(/not found/i).first().waitFor();
      holdA.resolve();
    } else {
      holdA.resolve();
      await page.waitForTimeout(300);
      holdB.resolve();
    }
    await page.getByText(/not found/i).first().waitFor();
    await page.waitForTimeout(800);
    assert.equal(await page.getByText('Loading artifact').count(), 0, 'no loading view is left behind');
    // The split view may preview its default row; it stays unread and unchosen.
    assert.ok(!new URL(page.url()).hash.includes(form.id), 'the older visit does not take over the address');
    assert.ok(await page.locator('.thread-row').first().isVisible(), 'the reader is back on the list');
    await page.keyboard.press('Delete');
    await page.keyboard.press('#');
    await page.waitForTimeout(500);
    // Desktop sign-in opens the default row before the links, so only writes after it count.
    assert.deepEqual(writes, [], 'no thread is read or trashed');
  });
}

for (const profile of ['iPhone 15', 'iPad Pro 11']) {
  test(`${profile}: a gallery link survives sign-in, cold load, Back and a late list`, async t => {
    const page = await browser.newPage({ ...devices[profile], serviceWorkers: 'block' });
    t.after(() => page.close());
    page.setDefaultTimeout(10_000);
    const { origin, password, gallery, id } = await fixture(t);
    const errors = [], reads = [];
    page.on('pageerror', err => { if (!cancelledFetch(err)) errors.push(err.message); });
    await page.exposeFunction('recordCspViolation', directive => errors.push(`Blocked by ${directive}`));
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', event => window.recordCspViolation(event.effectiveDirective));
    });
    page.on('request', req => {
      if (req.method() === 'POST' && req.url().endsWith('/read')) reads.push(req.url());
    });
    await page.route(url => url.origin !== origin, route => route.abort());
    const link = `${origin}/mail?artifact=${gallery.id}`;
    await page.goto(link);
    try {
      await page.locator('#password-input').fill(password);
    } catch {
      throw new Error('Could not fill the isolated sign-in form');
    }
    await page.getByRole('button', { name: 'Sign in' }).tap();
    await checkGallery(page, gallery);
    const response = await page.goto(link);
    await checkGallery(page, gallery);
    // Opening the report records its own read marker. No other write may happen.
    const own = new URL(`/api/artifacts/${gallery.id}/read`, origin).href;
    assert.ok(reads.length > 0 && reads.every(url => url === own),
      'opening an attachment reads only that attachment: ' + JSON.stringify(reads.map(url => new URL(url).pathname)));
    const csp = await response.headerValue('content-security-policy');
    assert.deepEqual(csp.split(';').map(s => s.trim()).filter(s => s.includes('data:')), [
      "img-src 'self' data: blob:", "font-src 'self' data:",
    ]);

    const visitGallery = () => page.evaluate(value => { location.hash = value; }, `#/artifact/${gallery.id}`);
    const openThread = page.getByRole('link', { name: 'Open thread' });
    assert.equal(await openThread.getAttribute('href'), `#/thread/${id}`);
    await openThread.tap();
    await page.locator('.postbox-form').waitFor();
    await page.goBack();
    await checkGallery(page, gallery);
    await page.goForward();
    assert.equal(new URL(page.url()).hash, `#/thread/${id}`);
    await page.locator('.postbox-form').waitFor();
    await page.goBack();
    await checkGallery(page, gallery);
    await openThread.tap();
    await page.locator('.postbox-form').waitFor();
    await visitGallery();
    await checkGallery(page, gallery);

    // A Linux WebKit online event can request a second list. Hold every list until the hash visit finishes.
    const gate = Promise.withResolvers();
    await page.route('**/api/threads', async route => { await gate.promise; await route.continue(); });
    const list = page.waitForRequest('**/api/threads');
    let refreshed;
    try {
      await page.goto(origin + '/mail');
      await list;
      await visitGallery();
      await checkGallery(page, gallery);
      refreshed = page.waitForResponse('**/api/trash');
    } finally {
      gate.resolve();
    }
    await refreshed;
    await checkGallery(page, gallery);
    assert.deepEqual(errors, []);
  });
}
