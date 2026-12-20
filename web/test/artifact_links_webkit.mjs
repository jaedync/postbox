// cargo build -p postbox-cli && node --test web/test/artifact_links_webkit.mjs
// The hub serves the embedded app. Rebuild the binary after editing web/.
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

async function fixture(t) {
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
  const boot = spawnSync(binary, ['--data-dir', dir, 'token', 'bootstrap', '--principal', 'owner', '--label', 'live-test'], { env, encoding: 'utf8' });
  assert.equal(boot.status, 0, 'Failed to bootstrap the isolated hub');
  const human = JSON.parse(boot.stdout).token;
  const local = Object.values(networkInterfaces()).flat().find(net => net.internal && net.family === 'IPv4');
  const socket = createServer().listen(0, local.address);
  await once(socket, 'listening');
  const addr = `${local.address}:${socket.address().port}`;
  await new Promise((done, fail) => socket.close(err => err ? fail(err) : done()));
  const origin = `http://${addr}`;
  child = spawn(binary, ['serve', '--mode', 'hub', '--addr', addr, '--data-dir', dir], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  const [banner] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  assert.ok(banner.toString().includes('listening (mode=hub) on ' + origin));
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
  return { origin, password, gallery, form, id, api, unread };
}

async function signIn(page, origin, password, viewport = { width: 1440, height: 1400 }) {
  await page.setViewportSize(viewport);
  await page.route(url => url.origin !== origin, route => route.abort());
  await page.goto(origin);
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
  await page.goto(origin);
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
  await page.goto(origin + '/a/01a20000-0000-7000-8000-000000000000');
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
  await page.goto(origin);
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
  await page.goto(origin);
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
  await page.goto(origin);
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
    await page.goto(origin);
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
    page.on('pageerror', err => errors.push(err.message));
    await page.exposeFunction('recordCspViolation', directive => errors.push(`Blocked by ${directive}`));
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', event => window.recordCspViolation(event.effectiveDirective));
    });
    page.on('request', req => {
      if (req.method() === 'POST' && req.url().endsWith('/read')) reads.push(req.url());
    });
    await page.route(url => url.origin !== origin, route => route.abort());
    const link = `${origin}/a/${gallery.id}`;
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
      await page.goto(origin);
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
