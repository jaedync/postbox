// Use the Playwright and WebKit overrides from touch_gate.mjs.
// Run: node web/test/merged_navigation_webkit.mjs
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPlaywright, startUxMockServer } from './ux_stability_gate.mjs';
import { makeTouchData } from './touch_gate.mjs';
import { cancelledFetch } from './webkit-errors.mjs';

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
const olderPayloads = {
  form: { fields: [{ id: 'notes', type: 'text', label: 'Notes' }] },
  markdown: {}, html: {}, diff: { files: [{ new_path: 'report.txt', hunks: [] }] },
  gallery: { items: [{ id: 'picture', title: 'Picture', src: '/favicon-32.png' }] },
  dashboard: { kpis: [{ label: 'Pictures', value: 6 }] },
  motion: { fps: 24, tracks: [] }, card: { description: 'Earlier card' },
};
const older = kind => `.standalone-artifact-detail[data-artifact-id="old-${kind}"] ${kind === 'html' ? '.stage' : `.artifact-${kind}`}`;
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
  data.artifacts.titled = {
    artifact: { id: 'titled', title: 'Weekly report', thread_id: null, kind: 'markdown', current_rev: 1, server_rev: 1 },
    revision: { rev: 1, body_text: '# Weekly  Report\n\nIts content\n\n# Second' },
  };
  data.artifacts.form = {
    artifact: { id: 'form', title: 'Review', thread_id: null, kind: 'form', current_rev: 1, server_rev: 1 },
    revision: { rev: 1, payload: { fields: [{ id: 'notes', kind: 'text', label: 'Notes' }] } },
  };
  for (const [kind, payload] of Object.entries(olderPayloads)) {
    const id = `old-${kind}`;
    data.artifacts[id] = {
      artifact: { id, title: `Older ${kind}`, thread_id: first.id, kind, current_rev: 1, server_rev: 1 },
      revision: { rev: 1, body_text: 'Older content', payload },
    };
  }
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

// The app leaves the sign-in screen by itself when the session works again, so each 401 lasts until the sign-in.
async function endSession(page, ...patterns) {
  let ended = true;
  page.on('request', request => { if (request.url().includes('/api/auth/login')) ended = false; });
  for (const pattern of patterns) {
    await page.route(pattern, route => ended ? route.fulfill({ status: 401, json: {} }) : route.fallback());
  }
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
  function scenario(label, run, serviceWorkers = 'block') {
    test(`${name}: ${label}`, async () => {
      const mock = await startUxMockServer(root, fixture());
      const page = await browser.newPage({ ...options, serviceWorkers });
      page.setDefaultTimeout(4000);
      const errors = [], reads = [];
      page.on('pageerror', error => { if (!cancelledFetch(error)) errors.push(error.message); });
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
    // The reader came to the report from the post, so Back goes there first.
    const back = page.locator('#mobile-back-btn, .standalone-back-btn').filter({ visible: true });
    await back.tap();
    await checkPost(page);
    if (options.viewport.width < 1024) {
      await back.tap();
      await page.locator(row).waitFor();
      assert.equal(hash(page), '');
    }
  });

  scenario('a report link opens in its thread, also when the list is slower than the report', async ({ page, url }) => {
    const list = await hold(page, '**/api/threads');
    await page.goto(url + '#/artifact/review-0');
    await list.request;
    await page.waitForTimeout(400);
    await list.release();
    await page.locator(selected('review-0')).waitFor();
    assert.equal(await page.locator('.standalone-artifact-detail').count(), 0);
  });

  scenario('a report does not repeat its title', async ({ page, url, }) => {
    await page.goto(url + '#/artifact/titled');
    await page.getByText('Its content', { exact: true }).waitFor();
    const headings = await page.locator('.standalone-artifact-detail').getByRole('heading').allTextContents();
    assert.deepEqual(headings, ['Weekly report', 'Second']);
  });

  scenario('all older attachments open by ID without reading the parent thread', async ({ page, url, reads }) => {
    const shell = await page.goto(url + post);
    assert.match(await shell.headerValue('content-security-policy'), /frame-ancestors 'none'/);
    await checkPost(page);
    for (const kind of Object.keys(olderPayloads)) {
      await visit(page, `#/artifact/old-${kind}`);
      await page.locator(older(kind)).waitFor();
      assert.equal(await page.getByRole('link', { name: 'Open thread' }).getAttribute('href'), '#/thread/review-0');
      assert.equal(await page.locator('#forum-stream').count(), 0);
    }
    assert.deepEqual(reads, []);
  }, 'allow'); // Playwright's worker-blocking shim cannot run inside the HTML reader's opaque sandbox.

  scenario('a cold attachment can render before the list and survive reauthentication', async ({ page, url, reads }) => {
    const gate = Promise.withResolvers();
    await page.route('**/api/threads', async route => { await gate.promise; await route.continue(); });
    const list = page.waitForRequest('**/api/threads');
    try {
      await page.goto(url + '?artifact=old-form');
      await list;
      await page.locator(older('form')).waitFor();
    } finally {
      gate.resolve();
    }
    const response = await (await list).response();
    await response.finished();
    await endSession(page, '**/api/artifacts/old-card', '**/api/threads');
    await visit(page, '#/artifact/old-card');
    await page.locator('#auth-password-input').fill('test');
    await page.locator('.auth-submit-btn').tap();
    await page.locator(older('card')).waitFor();
    assert.deepEqual(reads, []);
    await page.goBack();
    await page.locator(older('form')).waitFor();
  });

  scenario('a refreshed summary cannot swap an attachment before it opens', async ({ page, mock, url, reads }) => {
    await page.goto(url + post);
    await checkPost(page);
    const delayed = await hold(page, '**/api/artifacts/review-1');
    await visit(page, '#/artifact/review-1');
    await delayed.request;
    try {
      // Wait for the changed list itself: a startup list can arrive after the route is set.
      const changed = Promise.withResolvers();
      await page.route('**/api/threads', async route => {
        const data = fixture();
        data.threads[1].artifact_id = 'form';
        data.threads[1].artifact_kind = 'form';
        await route.fulfill({ json: data.threads });
        changed.resolve(route.request());
      });
      mock.emitSse('thread_updated', { thread_id: 'review-1', phase: 'inbox' });
      await (await (await changed.promise).response()).finished();
    } finally {
      await delayed.release();
    }
    await page.locator('[data-artifact-id="review-1"] .artifact-markdown').waitFor();
    assert.deepEqual(reads, []);
  });

  scenario('an unrelated ID cannot stand in for the requested attachment', async ({ page, url }) => {
    await page.route('**/api/artifacts/old-card', route => route.fulfill({ json: {
      id: 'old-card', artifact: { kind: 'card', thread_id: 'review-0' }, revision: { rev: 1 },
    } }));
    await page.goto(url + '#/artifact/old-card');
    await page.locator('.notice-bar.is-error, .standalone-artifact-error').first().waitFor();
    assert.equal(await page.locator('.artifact-card').count(), 0);
  });

  scenario('Back restores a pending artifact redirect and ignores its stale sign-in response', async ({ page, url }) => {
    const pending = await hold(page, '**/api/artifacts/old-markdown', 401);
    await page.goto(url + '?artifact=old-markdown');
    await pending.request;
    await page.locator('html[data-startup="ready"]').waitFor();
    await visit(page, thread);
    await page.locator(selected('review-1')).waitFor();
    await page.goBack();
    try {
      await page.locator(older('markdown')).waitFor();
    } finally {
      await pending.release();
    }
    assert.equal(await page.locator('#auth-password-input').count(), 0);
    assert.ok(await page.locator(older('markdown')).isVisible());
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
    await endSession(page, '**/api/threads');
    await visit(page, post);
    await page.locator('#auth-password-input').fill('test');
    await page.locator('.auth-submit-btn').tap();
    await checkPost(page);
    await page.reload();
    await checkPost(page);
  });

  // The editor can come back before the app knows who signed in.
  for (const [place, address, editor, editorId] of [
    ['a standalone form', '#/artifact/form', '.standalone-artifact-detail textarea', 'form'],
    ['an Agents reply', '#/agents', '.agent-forum-input', 'review-0'],
  ]) {
    const openEditor = async page => {
      const box = page.locator(editor).first();
      const topic = page.locator(`[data-convo-key*="${editorId}"]`).first();
      if (address === '#/agents' && await box.count() === 0) await topic.tap();
      await box.waitFor();
      return box;
    };

    scenario(`${place} returns after a sign-in when the profile comes last`, async ({ page, mock, url }) => {
      await page.goto(url + address);
      await page.locator('[data-sync="live"]').first().waitFor({ state: 'attached' });
      await (await openEditor(page)).fill('Not sent yet');
      await endSession(page, '**/api/threads');
      mock.emitSse('thread_updated', { thread_id: 'review-0', phase: 'inbox' });
      const password = page.locator('#auth-password-input');
      await password.waitFor();
      const profile = Promise.withResolvers();
      await page.route('**/api/me', async route => { await profile.promise; await route.fallback(); });
      const asked = page.waitForRequest('**/api/me');
      await password.fill('test');
      await page.locator('.auth-submit-btn').tap();
      await asked;
      const box = await openEditor(page);
      assert.equal(await box.inputValue(), '', 'the text waits until the writer is known');
      profile.resolve();
      await page.waitForFunction(selector => document.querySelector(selector)?.value === 'Not sent yet', editor);
    });

    scenario(`${place} is empty for the next person`, async ({ page, mock, url }) => {
      await page.goto(url + address);
      await page.locator('[data-sync="live"]').first().waitFor({ state: 'attached' });
      await (await openEditor(page)).fill('Only for the first person');
      await page.route('**/api/me', route => route.fulfill({ json: { principal_id: 'second', via: 'human', handle: 'second' } }));
      mock.emitSse('thread_updated', { thread_id: 'review-0', phase: 'inbox' });
      await page.waitForFunction(selector => document.querySelector(selector)?.value === '', editor);
    });
  }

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
    if (compact) {
      // The first Back takes the report that still loads with it, as in a browser.
      await page.locator('#mobile-back-btn').tap();
      await page.waitForFunction(to => location.hash === to, post);
      await checkPost(page);
    }
    await page.locator(compact ? '#mobile-back-btn' : '.thread-row[data-thread-id="review-1"] .thread-row-main').tap();
    await destination.waitFor();
    await delayed.release();
    assert.ok(await destination.isVisible(), 'a late report must not take over Mail');
    assert.equal(hash(page), compact ? '' : '#/thread/review-1');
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
