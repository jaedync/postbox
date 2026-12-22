// Use the PLAYWRIGHT_MODULE and WEBKIT_LAUNCHER overrides from touch_gate.mjs.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPlaywright, startUxMockServer } from './ux_stability_gate.mjs';
import { cancelledFetch } from './webkit-errors.mjs';
import { MAIL_NAV } from './layout_contract.mjs';

const { webkit, devices } = await loadPlaywright();
const browser = await webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER });
const root = fileURLToPath(new URL('../', import.meta.url));
after(() => browser.close());

function fixture() {
  const data = { threads: [], trashedThreads: [], artifacts: {}, timelines: {}, peers: [], activity: [] };
  function add(id, phase, unread, pending = false) {
    const title = `Review ${id}`;
    const artifact_id = `art-${id}`;
    data.threads.push({ id, title, artifact_id, artifact_kind: 'markdown', unread_for_human: unread,
      message_count: 1, updated_at: 100 - data.threads.length, record: { state: { phase }, approval: { pending } } });
    data.artifacts[artifact_id] = {
      artifact: { id: artifact_id, thread_id: id, kind: 'markdown', title, server_rev: 1, current_rev: 1 },
      revision: { rev: 1, body_text: 'All samples passed.' },
    };
    data.timelines[id] = { messages: [{ id: `post-${id}`, author_handle: 'editor', via: 'agent', body: 'Final sample.', created_at: 1 }] };
  }
  add('request', 'inbox', true, true);
  add('later', 'snoozed', true);
  add('seen', 'settled', false);
  for (let i = 1; i <= 8; i++) add(`report-${i}`, i === 8 ? 'working' : 'inbox', true);
  return data;
}

// A phone has Artifacts in its tab bar. Every other filter is a pill or a sidebar entry.
const pill = name => `[data-mail-filter="${name}"]:visible, [data-mobile-tab="${name}"]:visible`;
const active = name => `[data-mail-filter="${name}"].is-active:visible, [data-mobile-tab="${name}"].is-active:visible`;
const row = id => `.thread-row[data-thread-id="${id}"] .thread-row-main`;
const count = '[data-mail-filter="artifacts"]:visible .mail-filter-count, [data-mobile-tab="artifacts"]:visible .mobile-tab-badge';
const rows = page => page.locator('.thread-row').evaluateAll(items => items.map(n => n.dataset.threadId));
const markAll = page => page.getByRole('button', { name: 'Mark all read' });

async function splitReports(t, profile = { viewport: { width: 1440, height: 900 } }) {
  const data = fixture();
  data.threads = data.threads.filter(item => ['report-1', 'report-2'].includes(item.id));
  const mock = await startUxMockServer(root, data);
  const page = await browser.newPage({ ...profile, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  t.after(async () => { await page.close(); mock.closeAll(); });
  const writes = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (req.method() === 'POST' && /\/(read|trash)$/.test(path)) writes.push(path);
  });
  return { page, data, writes, mock, url: mock.url };
}

test('opening a palette result after an Agents preview reads only the selected report', async t => {
  const { page, writes, url } = await splitReports(t);
  await page.goto(url);
  await page.locator('#nav-agents-btn').click();
  await page.locator('.agent-forum-stream[data-thread-id="report-1"] [data-message-id]').first().waitFor();
  await page.locator(MAIL_NAV).click();
  await page.keyboard.press('Control+k');
  await page.locator('#palette-input').fill('Review report-2');
  const selected = page.waitForResponse('**/api/threads/report-2/read');
  await page.keyboard.press('Enter');
  await selected;
  assert.deepEqual(writes, ['/api/threads/report-2/read']);
});

test('a pending thread link cancels the previous palette action', async t => {
  const { page, writes, url } = await splitReports(t);
  const gate = Promise.withResolvers();
  await page.route('**/api/threads/other', async route => {
    await gate.promise;
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto(url + '/#/mail/artifacts');
  await page.locator(row('report-1')).waitFor();
  await page.keyboard.press('Control+k');
  await page.locator('#palette-input').fill('Move to Trash');
  await page.locator('.palette-option[aria-selected="true"]').getByText('Move to Trash').waitFor();
  const request = page.waitForRequest('**/api/threads/other');
  await page.evaluate(() => { location.hash = '#/thread/other'; });
  await request;
  await page.keyboard.press('Enter');
  gate.resolve();
  await page.locator('.notice-bar.is-error').waitFor();
  assert.deepEqual(writes.filter(path => path.endsWith('/trash')), []);
});

test('linking to an older post enables Mark all read after the post appears', async t => {
  const { page, data, url } = await splitReports(t);
  data.threads[0].message_count++;
  data.timelines['report-1'].messages.push({ id: 'new', via: 'agent', body: 'New', created_at: 2 });
  const gate = Promise.withResolvers();
  await page.route('**/api/threads/report-1/timeline', async route => {
    await gate.promise;
    return route.continue();
  });
  const viewer = page.waitForResponse('**/api/me');
  await page.goto(url + '/#/thread/report-1/post/post-report-1');
  await (await viewer).finished();
  await markAll(page).waitFor();
  assert.ok(await markAll(page).isDisabled());
  gate.resolve();
  await page.locator('.linked-post').waitFor();
  assert.ok(await markAll(page).isEnabled());
});

test('an agent viewer cannot mark human reports read', async t => {
  const { page, writes, url } = await splitReports(t, devices['iPhone 15']);
  await page.route('**/api/me', route => route.fulfill({ json: { via: 'agent', handle: 'editor', principal_id: 'editor' } }));
  const viewer = page.waitForResponse('**/api/me');
  await page.goto(url + '/#/mail/artifacts');
  await (await viewer).finished();
  await page.locator(row('report-1')).waitFor();
  assert.equal(await markAll(page).count(), 0);
  await page.locator(row('report-1')).tap();
  await page.locator('.forum-post-body').waitFor();
  assert.deepEqual(writes, []);
});

test('Mark all read rejects agent receipts and human receipts for another post', async t => {
  const { page, url } = await splitReports(t, devices['iPhone 15']);
  await page.route('**/api/threads/*/read', route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2);
    const receipt = id === 'report-1'
      ? { via: 'agent', principal_id: 'owner', last_read_message_id: `post-${id}` }
      : { via: 'human', principal_id: 'owner', last_read_message_id: 'old' };
    return route.fulfill({ json: { thread_id: id, reads: [receipt] } });
  });
  await page.goto(url + '/#/mail/artifacts');
  await markAll(page).tap();
  await page.locator('.notice-bar.is-error').waitFor();
  assert.equal(await page.locator(count).innerText(), '2');
});

test('a standalone report link marks only the displayed revision', async t => {
  const { page, data, url, writes } = await splitReports(t, devices['iPhone 15']);
  data.artifacts.single = {
    artifact: { id: 'single', title: 'Standalone report', kind: 'markdown', current_rev: 4 },
    revision: { rev: 4, body_text: 'Stand-alone report' }, artifact_unread: true,
  };
  const receipt = page.waitForRequest('**/api/artifacts/single/read');
  await page.route('**/api/artifacts/single/read', route => route.fulfill({ json: {
    artifact_id: 'single', artifact_rev: 4, via: 'human', principal_id: 'owner',
  } }));
  await page.goto(url + '/#/artifact/single');
  await page.locator('.standalone-artifact-detail .artifact-markdown').waitFor();
  assert.deepEqual((await receipt).postDataJSON(), { artifact_rev: 4 });
  assert.deepEqual(writes, ['/api/artifacts/single/read']);
});

function reportsWithoutPosts(data) {
  for (const thread of data.threads) {
    Object.assign(thread, { artifact_unread: true, artifact_rev: 1, message_count: 0, unread_for_human: false });
    data.timelines[thread.id].messages = [];
  }
}

test('only a deliberate open reads a report revision, and Mark all read uses the same receipt', async t => {
  const { page, data, writes, mock, url } = await splitReports(t);
  reportsWithoutPosts(data);
  const revisions = [];
  await page.route('**/api/artifacts/*/read', route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2);
    const rev = route.request().postDataJSON().artifact_rev;
    revisions.push([id, rev]);
    data.threads.find(item => item.artifact_id === id).artifact_unread = false;
    return route.fulfill({ json: { artifact_id: id, artifact_rev: rev, via: 'human', principal_id: 'owner' } });
  });
  await page.goto(url + '/#/mail/artifacts');
  await page.locator('.thread-detail .artifact-markdown').waitFor();
  assert.equal(await page.locator(count).textContent(), '2');
  assert.deepEqual(writes, [], 'the split preview is not a deliberate open');
  await page.locator(row('report-1')).click();
  await page.locator(count).filter({ hasText: /^1$/ }).waitFor();
  assert.deepEqual(revisions, [['art-report-1', 1]]);
  Object.assign(data.threads[0], { artifact_unread: true, artifact_rev: 2 });
  const next = data.artifacts['art-report-1'];
  next.artifact.current_rev = 2;
  next.revision = { rev: 2, body_text: 'Revised report' };
  mock.emitSse('thread_updated', { thread_id: 'report-1' });
  await page.locator('.thread-detail .artifact-markdown').getByText('Revised report', { exact: true }).waitFor();
  assert.equal(await page.locator(count).textContent(), '2');
  const finished = Promise.all(data.threads.map(item => page.waitForResponse(`**/api/artifacts/${item.artifact_id}/read`)));
  await markAll(page).click();
  await finished;
  assert.deepEqual(revisions.sort(), [['art-report-1', 1], ['art-report-1', 2], ['art-report-2', 1]]);
  assert.ok(writes.every(path => path.startsWith('/api/artifacts/')));
  await page.reload();
  await page.locator(row('report-1')).waitFor();
  assert.equal(await page.locator(count).textContent(), '');
});

test('a different revision or reader cannot clear an unread report', async t => {
  const { page, data, url } = await splitReports(t, devices['iPhone 15']);
  reportsWithoutPosts(data);
  await page.route('**/api/artifacts/*/read', route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2);
    const wrong = id.endsWith('-1') ? { artifact_rev: 2 } : { principal_id: 'other' };
    return route.fulfill({ json: { artifact_id: id, artifact_rev: 1, via: 'human', principal_id: 'owner', ...wrong } });
  });
  await page.goto(url + '/#/mail/artifacts');
  await markAll(page).tap();
  await page.locator('.notice-bar.is-error').waitFor();
  assert.equal(await page.locator(count).innerText(), '2');
});

async function painting(page) {
  const result = await page.locator('.is-calm .calm.done img').evaluate(async image => {
    await Promise.all(image.getAnimations().map(a => a.finished));
    const hit = (node, x, y) => {
      const r = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(r.left + r.width * x, r.top + r.height * y));
    };
    const tab = [...document.querySelectorAll('[data-mail-filter="artifacts"], [data-mobile-tab="artifacts"]')].find(n => n.getClientRects().length);
    const { width, height, top, bottom, left } = image.getBoundingClientRect();
    const at = tab.getBoundingClientRect();
    return {
      width, height, loaded: image.complete && image.naturalWidth > 0, opacity: getComputedStyle(image).opacity,
      uncovered: [.2, .5, .8].every(x => [.2, .5, .8].every(y => hit(image, x, y))),
      reachable: (at.bottom <= top || at.top >= bottom || at.right <= left) && hit(tab, .5, .5) && hit(tab.querySelector('.mail-filter-count, .mobile-tab-badge'), .5, .5),
    };
  });
  assert.ok(result.loaded && result.width >= 300 && result.height >= 180 && result.opacity === '1' && result.uncovered && result.reachable,
    JSON.stringify(result));
  return result;
}

for (const [name, profile] of [['iPhone 15', devices['iPhone 15']], ['iPad Pro 11', devices['iPad Pro 11']],
  ['iPad Pro 11 landscape', { ...devices['iPad Pro 11'], viewport: { width: 1194, height: 834 } }]]) {
  test(`${name}: reports leave Inbox clear, open and mark read without losing a failed receipt`, async t => {
    const data = fixture();
    const mock = await startUxMockServer(root, data);
    const page = await browser.newPage({ ...profile, serviceWorkers: 'block' });
    const compact = profile.viewport.width < 1024;
    const release = Promise.withResolvers();
    t.after(async () => { release.resolve(); await page.close(); mock.closeAll(); });
    page.setDefaultTimeout(6000);
    const errors = [], reads = [];
    let inFlight = 0, peak = 0;
    const failures = new Set(['report-4', 'report-5']);
    page.on('pageerror', e => { if (!cancelledFetch(e)) errors.push(e.message); });
    await page.route('**/api/calm/current', route => route.fulfill({ json: { available: true,
      painting: { id: 'landscape', title: 'River', artist: 'Painter', url: '/slow-media/canary-snapshot.webp' } } }));
    await page.route('**/api/threads/*/read', async route => {
      const id = new URL(route.request().url()).pathname.split('/').at(-2);
      if (!id.startsWith('report-')) return route.continue();
      reads.push([id, route.request().postDataJSON().last_read_message_id]);
      peak = Math.max(peak, ++inFlight);
      if (id !== 'report-1') await release.promise;
      inFlight--;
      if (failures.delete(id)) return id === 'report-4'
        ? route.fulfill({ status: 503, json: {} })
        : route.fulfill({ json: { thread_id: id, reads: 'invalid' } });
      data.threads.find(item => item.id === id).unread_for_human = false;
      const receipt = { via: 'human', principal_id: 'owner', last_read_message_id: `post-${id}` };
      return route.fulfill({ json: { thread_id: id, reads: [receipt] } });
    });
    await page.goto(mock.url);
    await page.locator(row('request')).waitFor();
    assert.deepEqual(await rows(page), ['request']);
    assert.match(await page.locator('.queue-heading:visible').innerText(), /^Needs you/);
    assert.deepEqual(await page.locator('.mail-filter-label').allTextContents(), ['Inbox', 'Artifacts', 'Snoozed', 'All', 'Trash']);
    assert.equal(await page.locator(count).innerText(), '8');
    assert.equal(await page.locator('.mail-filter-tabs').evaluate(n => n.scrollWidth - n.clientWidth), 0);
    assert.equal(await page.locator('#nav-mail-badge').textContent(), '1');
    assert.equal(await page.locator('#mobile-tab-mail-badge').textContent(), '1');
    assert.equal(await markAll(page).count(), 0);
    if (compact) await page.locator(row('request')).tap();
    await page.locator('.thread-snooze-btn').tap();
    const art = await painting(page);
    t.diagnostic(`Uncovered painting: ${art.width} x ${art.height} CSS px`);
    assert.equal(await page.locator('#nav-mail-badge').textContent(), '');
    assert.equal(await page.locator(count).innerText(), '8');
    await page.locator(pill('artifacts')).tap();
    const reports = data.threads.slice(2).map(item => item.id);
    assert.deepEqual(await rows(page), reports);
    assert.equal(await page.locator('.unread-dot:visible').count(), 8);
    assert.deepEqual(reads, []);
    await page.locator(row('report-1')).tap();
    await page.locator('.thread-detail[data-thread-id="report-1"] .forum-post-body').waitFor();
    if (compact) await page.getByRole('button', { name: 'Back to Artifacts' }).tap();
    await page.locator(count).filter({ hasText: /^7$/ }).waitFor();
    assert.deepEqual(reads, [['report-1', 'post-report-1']]);
    assert.equal(await page.locator(`${row('report-1')} .unread-dot`).isVisible(), false);
    await markAll(page).tap();
    // Hold the writes so a summary refresh cannot hide a non-optimistic UI.
    await page.locator(count).waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.unread-dot:visible').count(), 0);
    const refreshed = page.waitForResponse('**/api/trash');
    mock.emitSse('thread_read', { thread_id: 'seen' });
    await (await refreshed).finished();
    assert.equal(await page.locator(count).textContent(), '');
    release.resolve();
    await page.locator('.notice-bar.is-error').waitFor();
    assert.ok(peak >= 1 && peak <= 4, `Peak writes: ${peak}`);
    assert.deepEqual(reads.slice().sort(), reports.slice(1).map(id => [id, `post-${id}`]));
    assert.equal(await page.locator(count).innerText(), '2');
    for (const id of ['report-4', 'report-5']) assert.equal(await page.locator(`${row(id)} .unread-dot`).isVisible(), true);
    assert.deepEqual(await rows(page), reports);
    const retry = Promise.all(['report-4', 'report-5'].map(id => page.waitForResponse(`**/api/threads/${id}/read`)));
    await markAll(page).tap();
    await page.locator(count).waitFor({ state: 'hidden' });
    assert.ok((await retry).every(response => response.ok()));
    await page.reload();
    await page.locator(active('artifacts')).waitFor();
    assert.equal(await markAll(page).count(), 0);
    assert.equal(await page.locator(count).textContent(), '');
    assert.deepEqual(await rows(page), reports);
    assert.deepEqual(errors, []);
  });
}

for (const name of ['iPhone 15', 'iPad Pro 11']) {
  test(`${name}: the in-browser demo keeps the full painting and the Artifacts address`, async t => {
    const mock = await startUxMockServer(root);
    const page = await browser.newPage({ ...devices[name], serviceWorkers: 'block' });
    t.after(async () => { await page.close(); mock.closeAll(); });
    page.setDefaultTimeout(6000);
    await page.route('**/paintings/*.webp', route => route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="960"><rect width="1400" height="960" fill="#c8bfaa"/></svg>' }));
    await page.goto(`${mock.url}/?demo=1`);
    await page.locator(row('t-form')).waitFor();
    assert.deepEqual(await rows(page), ['t-form']);
    await page.locator(row('t-form')).tap();
    await page.locator('.thread-snooze-btn').tap();
    const result = await painting(page);
    assert.equal(result.width, devices[name].viewport.width - (name === 'iPhone 15' ? 32 : 64));
    t.diagnostic(`Full-size fixture: ${result.width} x ${result.height} CSS px`);
    await page.locator(pill('artifacts')).tap();
    assert.equal(await page.locator(count).innerText(), '2');
    assert.equal((await rows(page)).length, 5);
    if (name === 'iPhone 15') {
      // The latest post below the long report is not visible on this screen.
      await page.locator(row('t-report')).tap();
      await page.getByRole('button', { name: 'Back to Artifacts' }).tap();
      assert.equal(await page.locator(count).innerText(), '2');
    }
    await page.locator(row('t-settled')).tap();
    await page.getByRole('button', { name: 'Back to Artifacts' }).tap();
    assert.equal(await page.locator(count).innerText(), '1');
    await markAll(page).tap();
    await page.locator(count).waitFor({ state: 'hidden' });
    assert.equal(await markAll(page).count(), 0);
    await page.reload();
    await page.locator(active('artifacts')).waitFor();
    assert.equal((await rows(page)).length, 5);
  });
}

test('demo: the Artifacts filter and the command palette open the same reports', async t => {
  const mock = await startUxMockServer(root);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  t.after(async () => { await page.close(); mock.closeAll(); });
  page.setDefaultTimeout(6000);
  await page.goto(`${mock.url}/?demo=1`);
  await page.locator(row('t-form')).waitFor();
  assert.deepEqual(await rows(page), ['t-form']);
  assert.equal(await page.locator(count).innerText(), '2');
  await page.keyboard.press('Control+k');
  await page.locator('#palette-input').fill('Artifacts');
  await page.keyboard.press('Enter');
  await page.locator(row('t-report')).waitFor();
  assert.ok((await rows(page)).includes('t-diff'));
  assert.equal(new URL(page.url()).hash, '#/mail/artifacts');
  await page.locator('#nav-agents-btn').click();
  await page.locator(pill('artifacts')).click();
  await page.locator(active('artifacts')).waitFor();
  await page.locator('#header-search-btn').click();
  await page.locator('.search-form input').fill('v0.4 deployment');
  await page.locator('.search-form input').press('Enter');
  await page.locator('.search-hit').click();
  await page.locator(active('inbox')).waitFor();
  assert.equal(new URL(page.url()).hash, '#/thread/t-form', 'the address names the thread that the search opened');
  await page.evaluate(() => { location.hash = '#/mail/artifacts'; });
  await page.locator(active('artifacts')).waitFor();
});
