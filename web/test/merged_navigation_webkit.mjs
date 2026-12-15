// Use the Playwright and WebKit overrides from touch_gate.mjs.
// Run: node web/test/merged_navigation_webkit.mjs
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPlaywright, startUxMockServer } from './ux_stability_gate.mjs';
import { makeTouchData } from './touch_gate.mjs';

const { webkit, devices } = await loadPlaywright();
const root = process.env.TOUCH_WEB_ROOT || fileURLToPath(new URL('../', import.meta.url));
const browser = await webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER, headless: true });
after(() => browser.close());

const post = '#/thread/review-0/post/post-0';
const solo = '#/artifact/solo';
const thread = '#/thread/review-1';
const article = '#forum-stream .linked-post[data-message-id="post-0"]';
const report = '.standalone-artifact-detail[data-artifact-id="solo"] .artifact-markdown';
const row = '.thread-row[data-thread-id="review-0"]';
const selected = id => `.forum-composer[data-thread-id="${id}"]`;
const hash = page => new URL(page.url()).hash;
const paint = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const visit = (page, target) => page.evaluate(value => new Promise(resolve => {
  window.addEventListener('hashchange', () => resolve(), { once: true });
  location.hash = value;
}), target);

function fixture() {
  const data = makeTouchData();
  // Both messages fit. Exposing the tail next to a link is not a deliberate read.
  const first = data.threads[0];
  first.unread_for_human = true;
  first.message_count = 2;
  const timeline = data.timelines[first.id];
  timeline.messages = timeline.messages.slice(0, 2).map((message, i) => ({ ...message, body: `Update ${i}` }));
  data.artifacts[first.id].revision.body_text = 'Thread report';
  data.artifacts.solo = {
    artifact: { id: 'solo', title: 'Standalone report', thread_id: null, kind: 'markdown', current_rev: 1, server_rev: 1 },
    revision: { rev: 1, body_text: 'Standalone content' },
  };
  data.artifacts.form = {
    artifact: { id: 'form', title: 'Review', thread_id: null, kind: 'form', current_rev: 1, server_rev: 1 },
    revision: { rev: 1, payload: { fields: [{ id: 'notes', kind: 'text', label: 'Notes' }] } },
  };
  return data;
}

async function checkPost(page) {
  await page.locator(article).waitFor();
  await page.locator(selected('review-0')).waitFor();
  assert.equal(hash(page), post);
  assert.equal(await page.locator('.standalone-artifact-detail').count(), 0);
  assert.ok(await page.locator(article).evaluate(node => node === document.activeElement), 'focus the linked post');
}

async function checkReport(page) {
  await page.locator(report).getByText('Standalone content', { exact: true }).waitFor();
  assert.equal(hash(page), solo);
  assert.equal(await page.locator('#forum-stream').count(), 0);
}

// Hold exactly one request. A newer visit to the same URL must be able to finish.
async function hold(page, pattern, failure) {
  const gate = Promise.withResolvers();
  await page.route(pattern, async route => {
    await gate.promise;
    if (failure) await route.fulfill({ status: failure, json: {} });
    else await route.continue();
  }, { times: 1 });
  const request = page.waitForRequest(pattern);
  return {
    request,
    async release() {
      gate.resolve();
      const response = await (await request).response();
      await response.finished();
      await paint(page);
    },
  };
}

for (const [name, options] of [
  ['compact Mail', devices['iPhone 15']],
  ['split Mail', { ...devices['iPad Pro 11'], viewport: { width: 1024, height: 1366 } }],
]) {
  function scenario(label, run) {
    test(`${name}: ${label}`, async () => {
      const mock = await startUxMockServer(root, fixture());
      const page = await browser.newPage({ ...options, serviceWorkers: 'block' });
      page.setDefaultTimeout(4000);
      const errors = [], reads = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', req => {
        if (req.method() === 'POST' && req.url().endsWith('/read')) {
          reads.push([new URL(req.url()).pathname, req.postDataJSON().last_read_message_id]);
        }
      });
      try {
        await run({ page, mock, reads, url: mock.url + '/' });
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
        mock.closeAll();
      }
    });
  }

  scenario('post, report, Back and thread links do not read a different tail', async ({ page, url, reads }) => {
    await page.goto(url + post);
    await checkPost(page);
    await visit(page, solo);
    await checkReport(page);
    await page.goBack();
    await checkPost(page);
    await page.reload();
    await checkPost(page);
    assert.deepEqual(reads, []);
    await Promise.all([page.waitForRequest('**/api/threads/review-1/read'), visit(page, thread)]);
    await page.locator(selected('review-1')).waitFor();
    assert.deepEqual(reads, [['/api/threads/review-1/read', 'post-0']]);
    await page.goBack();
    await checkPost(page);
    await visit(page, solo);
    await checkReport(page);
    await visit(page, '#/artifact/review-1');
    await page.locator(selected('review-1')).waitFor();
    await page.goBack();
    await checkReport(page);
    await page.locator('.standalone-back-btn').tap();
    await page.locator(row).waitFor();
    assert.equal(hash(page), '');
  });

  scenario('Back to a bare Mail address leaves the standalone report', async ({ page, url }) => {
    await page.goto(url);
    await page.locator(row).waitFor();
    await visit(page, solo);
    await checkReport(page);
    await page.goBack();
    await paint(page);
    assert.equal(hash(page), '');
    assert.ok(await page.locator(row).isVisible(), 'Back must show Mail');
  });

  scenario('a slow cold report and reload do not mark the default thread read', async ({ page, mock, url, reads }) => {
    const delayed = await hold(page, '**/api/artifacts/solo');
    await page.goto(url + solo);
    await delayed.request;
    await page.locator('[data-sync="live"]').first().waitFor({ state: 'attached' });
    const destructive = [];
    page.on('request', request => {
      if (request.method()==='POST' && request.url().endsWith('/trash')) destructive.push('trash');
    });
    await page.keyboard.press('Backspace');
    // Let a real list refresh complete while the report is not yet available.
    const refreshed = page.waitForResponse('**/api/trash');
    mock.emitSse('thread_updated', { thread_id: 'review-0', phase: 'inbox' });
    await (await refreshed).finished();
    await delayed.release();
    assert.deepEqual(destructive, [], 'a pending link does not target the default row');
    await checkReport(page);
    await page.reload();
    await checkReport(page);
    assert.deepEqual(reads, []);
  });

  scenario('sign in during report to post navigation preserves the new address', async ({ page, url }) => {
    await page.goto(url + solo);
    await checkReport(page);
    await page.route('**/api/threads', route => route.fulfill({ status: 401, json: {} }), { times: 1 });
    await visit(page, post);
    await page.locator('#auth-password-input').fill('test');
    await page.locator('.auth-submit-btn').tap();
    await checkPost(page);
    await page.reload();
    await checkPost(page);
  });

  for (const status of [401, 503]) {
    scenario(`an old form error (${status}) cannot replace a newer post link`, async ({ page, url }) => {
      const delayed = await hold(page, '**/api/artifacts/form/answers', status);
      await page.goto(url + '#/artifact/form');
      await delayed.request;
      await visit(page, post);
      await checkPost(page);
      await delayed.release();
      assert.equal(await page.locator('#auth-password-input').count(), 0, 'discard a stale sign-in prompt');
      await checkPost(page);
    });
  }

  scenario('explicit Mail navigation cancels a pending report', async ({ page, url }) => {
    await page.goto(url + post);
    await checkPost(page);
    const delayed = await hold(page, '**/api/artifacts/solo');
    await visit(page, solo);
    await delayed.request;
    const compact = options.viewport.width < 1024;
    const destination = page.locator(compact ? row : selected('review-1'));
    await page.locator(compact ? '#mobile-back-btn' : '.thread-row[data-thread-id="review-1"] .thread-row-main').tap();
    await destination.waitFor();
    await delayed.release();
    assert.ok(await destination.isVisible(), 'a late report must not take over Mail');
    assert.equal(hash(page), '');
  });

  scenario('a second visit to the same pending report wins over the old request', async ({ page, url }) => {
    const delayed = await hold(page, '**/api/artifacts/solo');
    await page.goto(url + solo);
    await delayed.request;
    await visit(page, post);
    await checkPost(page);
    // The new visit must work even when the old request has not returned.
    await visit(page, solo);
    try {
      await checkReport(page);
    } finally {
      await delayed.release();
    }
    await checkReport(page);
  });
}
