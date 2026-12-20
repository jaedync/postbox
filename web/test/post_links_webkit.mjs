// Run with the same local Playwright and WebKit overrides as touch_gate.mjs.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadPlaywright, startUxMockServer } from './ux_stability_gate.mjs';
import { makeTouchData } from './touch_gate.mjs';

const { webkit, devices } = await loadPlaywright();
const root = fileURLToPath(new URL('../', import.meta.url));
const browser = await webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER, headless: true });

// Hold identity and timeline reads separately. A receipt can arrive before either
// comment, and a live session can later take over the original wire address.
// Playwright's WebKit backend reports each JavaScript console error as a page error
// (playwright-core WKPage _onConsoleMessage). WebKit logs a same-origin fetch that a
// navigation cancels as "Fetch API cannot load <url> due to access control checks."
// The app makes only same-origin requests, so this text means a cancelled request.
// Playwright splits the text at its first colon (splitErrorMessage): the name is
// "Fetch API cannot load http" and the message is the rest of the address.
function cancelledFetch(error) {
  return /^Fetch API cannot load https?$/.test(String(error?.name || '')) &&
    /^\/[^\s]+ due to access control checks\.$/.test(String(error?.message || ''));
}

async function readerChecks() {
  const data = makeTouchData();
  const [topic, next] = data.threads;
  const peer = { handle: 'designer', address: 'designer@lab', status: 'online', forum_listening: true };
  data.peers = [peer];
  const timeline = data.timelines[topic.id];
  timeline.participants = topic.participants = ['designer','replacement'].map(handle => ({ handle, via: 'agent' }));
  const post = (id, n) => ({ id, body: id, created_at: 100 + n, author_handle: 'reader', via: 'human', kind: 'comment' });
  timeline.messages = [post('addressed', 0), post('post-only', 1)];
  topic.message_count = timeline.messages.length;
  data.artifacts[topic.id].revision.body_text = 'Review';
  const photos = ['reader','owner'].map((handle, i) => ({ handle, via: 'human', revision: `00000000-0000-7000-8000-00000000000${i}` }));
  const pickup = { thread_id: topic.id, message_id: 'addressed', delivery_id: 'initial', notify_peer: peer.address,
    status: 'picked_up', requested_at: 100, picked_up_at: 101 };
  const mock = await startUxMockServer(root, data);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  const viewer = Promise.withResolvers();
  let history = Promise.withResolvers();
  const errors = [];
  page.on('pageerror', err => { if (!cancelledFetch(err)) errors.push(err.message); });
  try {
    await page.route('**/api/me', async route => {
      await viewer.promise;
      await route.fulfill({ json: { handle: 'reader', via: 'human', principal_id: 'reader' } });
    });
    await page.route('**/api/profile-photos', route => route.fulfill({ json: photos }));
    await page.route('**/api/profile-photos/*', route => route.fulfill({ path: root + 'favicon-32.png', contentType: 'image/png' }));
    await page.route(`**/api/threads/${topic.id}/timeline`, async route => {
      await history.promise;
      await route.fulfill({ json: timeline });
    });
    const notifications = `**/api/threads/${topic.id}/notifications`;
    await page.route(notifications, route => route.fulfill({ json: [pickup] }));
    // Retry provides a deterministic signal that the receipt rendered, even when empty.
    await page.route(notifications, route => route.fulfill({ status: 503, json: {} }), { times: 1 });
    await page.goto(`${mock.url}/#/thread/${topic.id}/post/post-only`);
    const input = page.locator('.forum-composer textarea');
    await input.fill('Keep this draft');
    const profiles = page.locator('#sidebar-owner-btn, .forum-composer > [data-profile-handle]');
    assert.equal(await profiles.locator('[data-avatar-key="human:owner"]').count(), 0, 'no owner fallback before the viewer loads');
    viewer.resolve();
    await page.locator('#sidebar-owner-btn [data-photo]').waitFor({ state: 'attached' });
    assert.deepEqual(await profiles.evaluateAll(nodes => nodes.map(n => n.dataset.profileHandle)), ['reader', 'reader']);
    await page.locator(`.forum-composer [data-avatar-key="human:reader"][data-photo="${photos[0].revision}"]`).waitFor();
    assert.equal(await input.inputValue(), 'Keep this draft');
    assert.ok(await input.evaluate(el => el === document.activeElement));
    const receipt = page.locator('.forum-receipt');
    const retry = receipt.getByRole('button', { name: 'Check again' });
    await retry.click();
    await retry.waitFor({ state: 'detached' });
    assert.equal(await page.locator('#forum-stream article').count(), 0);
    assert.equal(await receipt.textContent(), '', 'no historical pickup before hydration');
    history.resolve();
    await page.locator('#forum-stream .linked-post[data-message-id="post-only"]').waitFor();
    assert.equal(await receipt.textContent(), '', 'post-only cannot inherit a receipt');
    await page.locator('[data-sync="live"]').first().waitFor({ state: 'attached' });
    timeline.messages.push(post('new-addressed', 2));
    topic.message_count++;
    Object.assign(pickup, { message_id: 'new-addressed', delivery_id: 'next' });
    mock.emitSse('thread_reply', { thread_id: topic.id, notify_peer: peer.address });
    await page.getByText('Picked up by designer', { exact: true }).waitFor();
    peer.handle = 'replacement';
    mock.emitSse('peer_updated', { address: peer.address, handle: peer.handle });
    await page.locator('.forum-recipient option').filter({ hasText: 'Notify replacement' }).waitFor({ state: 'attached' });
    assert.match(await receipt.textContent(), /^Picked up by designer(@lab)?$/);
    // The cached messages are now behind the refreshed count. Do not keep
    // claiming the old pickup until the new last comment can be checked.
    history = Promise.withResolvers();
    timeline.messages.push(post('another-post-only', 3));
    topic.message_count++;
    mock.emitSse('thread_reply', { thread_id: topic.id });
    await page.waitForFunction(() => document.querySelector('.forum-receipt')?.textContent === '');
    assert.equal(await page.locator('[data-message-id="another-post-only"]').count(), 0, 'hide pickup before hydration');
    history.resolve();
    await page.locator('[data-message-id="another-post-only"]').waitFor();
    assert.equal(await receipt.textContent(), '');
    // The hub publishes thread_updated before returning the command result.
    // Let the list refresh complete first, as with a slow HTTP response.
    await page.route(`**/api/threads/${topic.id}/command`, async route => {
      const response = await route.fetch();
      const refreshed = page.waitForRequest('**/api/trash');
      mock.emitSse('thread_updated', { thread_id: topic.id, phase: 'snoozed' });
      await refreshed;
      await route.fulfill({ response });
    });
    const readNext = () => page.waitForResponse(`**/api/threads/${next.id}/read`).then(response => response.finished());
    await Promise.all([readNext(), page.keyboard.press('s')]);
    await page.getByText('Snoozed thread.', { exact: true }).waitFor();
    const nextForm = page.locator(`.forum-composer[data-thread-id="${next.id}"]`);
    await nextForm.waitFor();
    assert.equal(new URL(page.url()).hash, '', 'snoozing a linked post must clear its address');
    // After a reload the shown row waits for a reader choice.
    const readsAfterReload = [];
    const countRead = req => { if (req.url().includes(`/api/threads/${next.id}/read`)) readsAfterReload.push(req.url()); };
    page.on('request', countRead);
    await page.reload();
    await nextForm.waitFor();
    await page.waitForTimeout(1500);
    page.off('request', countRead);
    assert.deepEqual(readsAfterReload, [], 'after a reload the default row is not read');
    // A deliberate new visit to the snoozed topic is still valid.
    await page.goto(`${mock.url}/?visit=2#/thread/${topic.id}/post/post-only`);
    await page.locator('#forum-stream .linked-post[data-message-id="post-only"]').waitFor();
    assert.equal(new URL(page.url()).hash, `#/thread/${topic.id}/post/post-only`);
    assert.deepEqual(errors, []);
    console.log('Delayed viewer, pickup, roster change and linked snooze passed');
  } finally {
    viewer.resolve();
    history.resolve();
    await page.close();
    mock.closeAll();
  }
}

async function run(name, options, signIn) {
  const data = makeTouchData();
  const [topic] = data.threads;
  const posts = data.timelines[topic.id].messages;
  const mock = await startUxMockServer(root, data);
  const page = await browser.newPage({ ...options, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  const errors = [], reads = [];
  let present = true, listed = false, lookups = 0;
  const phone = options.viewport.width < 768;
  const url = id => `${mock.url}/#/thread/${topic.id}/post/${id}`;
  const openSearch = () => page.locator(phone ? '[data-mobile-tab="search"]' : '#header-search-btn').tap();
  const linked = id => page.locator(`#forum-stream [data-message-id="${id}"].linked-post`);
  page.on('pageerror', error => { if (!cancelledFetch(error)) errors.push(error.message); });
  page.on('request', req => {
    if (req.url().endsWith('/read') && req.method() === 'POST') reads.push([new URL(req.url()).pathname, req.postDataJSON().last_read_message_id]);
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.copied = value; } } });
  });
  await page.route('**/api/events/ticket', route => signIn
    ? route.fulfill({ status: 401, json: {} }) : route.continue());
  await page.route('**/api/threads', route => {
    if (signIn) return route.fulfill({ status: 401, json: {} });
    return route.fulfill({ json: listed && present ? data.threads : data.threads.slice(1) });
  });
  await page.route(`**/api/threads/${topic.id}`, route => {
    lookups++;
    return route.fulfill(present ? { json: topic } : { status: 404, json: {} });
  });
  await page.route('**/api/search?*', route => route.fulfill({ json: [2, 8].map(i => ({
    thread_id: topic.id, message_id: posts[i].id, title: topic.title, snippet: posts[i].body,
  })) }));
  async function visible(id) {
    const article = linked(id);
    await article.waitFor();
    const hit = await article.evaluate(el => {
      const body = el.querySelector('.forum-post-body');
      const box = body.getBoundingClientRect();
      return body.contains(document.elementFromPoint(box.left + 10, box.top + 12));
    });
    assert.ok(hit, `${name}: linked post ${id} is offscreen`);
    return article;
  }
  async function copy(article, id) {
    const trigger = article.locator('.reaction-trigger-btn');
    await trigger.tap();
    const link = page.getByRole('link', { name: 'Copy post link' });
    assert.equal(await link.getAttribute('href'), url(id));
    await link.evaluate(el => Promise.all(el.parentElement.getAnimations().map(a => a.finished)));
    const rect = await link.boundingBox();
    assert.ok(rect.height >= 44 && rect.width >= 44 && rect.x >= 0 && rect.x + rect.width <= options.viewport.width,
      `touch target: ${JSON.stringify(rect)}`);
    await link.tap();
    await page.waitForFunction(expected => window.copied === expected, url(id));
    await page.keyboard.press('Escape');
  }
  try {
    const opaque = !signIn;
    if (opaque) {
      // The hub serves a different HTML document at the same URL until login.
      await page.route('**/*', route => route.fulfill({ path: `${root}/landing.html`, contentType: 'text/html' }), { times: 1 });
    }
    await page.goto(`${mock.url}/?discard=extra#/thread/${topic.id}/post/post-3`);
    if (opaque) {
      await page.locator('#password-input').fill('test');
      await page.locator('#signin-btn').tap();
    } else {
      await page.locator('#auth-password-input').fill('test');
      signIn = false;
      await page.locator('.auth-submit-btn').tap();
    }
    const article = await visible('post-3');
    assert.ok(lookups > 0, 'thread absent from list needs a lookup');
    assert.ok(await article.evaluate(el => el === document.activeElement), 'post takes focus once');
    await copy(article, 'post-3');
    if (options.viewport.width >= 1024) {
      await page.setViewportSize({ width: 820, height: 1180 });
      await page.locator('#mobile-back-btn').waitFor();
      await visible('post-3');
      await page.setViewportSize(options.viewport);
      await page.locator('.thread-row.is-selected').waitFor();
      await visible('post-3');
    }
    const before = await article.evaluate(el => el.getBoundingClientRect().top);
    posts[3].body = 'Updated text';
    posts.push({ ...posts.at(-1), id: 'tail', body: 'Last message', created_at: posts.at(-1).created_at + 1 });
    topic.message_count = posts.length;
    mock.emitSse('thread_reply', { thread_id: topic.id });
    await article.getByText('Updated text').waitFor();
    await page.locator('#forum-stream [data-message-id="tail"]').waitFor({ state: 'attached' });
    assert.ok(Math.abs((await article.evaluate(el => el.getBoundingClientRect().top)) - before) <= 1, 'live edit moved the link');
    assert.deepEqual(reads, [], 'cold link and a late reply must not read the tail or the default selection');
    await openSearch();
    await page.locator('.search-form input').fill('Run');
    await page.locator('.search-form button').tap();
    await page.locator('.search-hit').last().tap();
    await visible('post-8');
    await openSearch();
    assert.equal(await page.locator('.search-hit').count(), 2);
    await page.locator('.search-hit').first().tap();
    await visible('post-2');
    assert.deepEqual(reads, []);
    // A pending visit must not steal focus from a different tab.
    const lookup = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route(`**/api/threads/${topic.id}`, async route => {
      lookup.resolve();
      await release.promise;
      await route.fulfill({ json: topic });
    }, { times: 1 });
    await page.evaluate(() => { location.hash = '#/thread/review-0/post/post-6'; });
    await lookup.promise;
    await openSearch();
    const response = page.waitForResponse(r => r.url().endsWith(`/api/threads/${topic.id}`));
    release.resolve();
    await response;
    await page.locator('.search-form input').fill('Pending draft');
    assert.equal(new URL(page.url()).hash, '');
    assert.deepEqual(reads, []);
    // A miss must not fall through to the bottom, even on a short thread.
    await page.evaluate(() => { location.hash = '#/thread/review-1/post/missing'; });
    await page.getByText('Post unavailable.').waitFor();
    assert.deepEqual(reads, []);
    await page.locator('.notice-dismiss').tap();
    present = false;
    await page.evaluate(() => { location.hash = '#/thread/review-0/post/post-2'; });
    await page.getByText('Post unavailable.').waitFor();
    assert.deepEqual(reads, [], 'missing thread must not read the adjacent row');
    assert.equal(await page.locator('.thread-detail:visible').count(), 0, 'missing thread must not display another post');
    await page.locator('.notice-dismiss').tap();
    await page.evaluate(() => { location.hash = '#/thread/review-1/post/bad%20id'; });
    await page.getByText('Post unavailable.').waitFor();
    assert.deepEqual(reads, [], 'a malformed post address must not read a fallback');
    await page.locator('.notice-dismiss').tap();
    listed = present = true;
    await page.evaluate(() => { location.hash = '#/thread/review-0/post/post-4'; });
    await visible('post-4');
    if (!phone && options.viewport.width < 1024) await page.locator('#menu-btn').tap();
    await page.locator(phone ? '[data-mobile-tab="agents"]' : '#nav-agents-btn').tap();
    if (options.viewport.width < 1024) await page.locator('.forum-topic-row[data-thread-id="review-0"]').tap();
    await copy(page.locator('.agent-forum-entry[data-message-id="tail"]'), 'tail');
    assert.equal(new URL(page.url()).hash, '');
    reads.length = 0;
    // A visible, directly linked latest post can issue its own receipt.
    const receipt = page.waitForRequest(req => req.url().endsWith(`/api/threads/${topic.id}/read`));
    await page.goto(url('tail'));
    await visible('tail');
    assert.equal((await receipt).postDataJSON().last_read_message_id, 'tail');
    assert.ok(reads.every(([path, id]) => path === `/api/threads/${topic.id}/read` && id === 'tail'));
    reads.length = 0;
    const short = data.threads[1];
    const shortPosts = data.timelines[short.id].messages;
    shortPosts[0].body = 'Earlier';
    shortPosts.push({ ...shortPosts[0], id: 'latest', body: 'Later', created_at: shortPosts[0].created_at + 1 });
    short.message_count = shortPosts.length;
    await page.goto(`${mock.url}/?short=1#/thread/${short.id}/post/post-0`);
    await visible('post-0');
    await page.waitForSelector('[data-sync="live"]', { state: 'attached' });
    assert.deepEqual(reads, [], 'showing the end of a short discussion beside a link must not send a receipt');
    shortPosts.push({ ...shortPosts.at(-1), id: 'fresh', body: 'Live', created_at: shortPosts.at(-1).created_at + 1 });
    short.message_count++;
    short.unread_for_human = true;
    mock.emitSse('thread_reply', { thread_id: short.id });
    const catchUp = page.locator('button.new-posts').filter({ hasText: /^1 new post$/ });
    await catchUp.waitFor();
    if (!phone) assert.ok(await page.locator('#forum-stream').evaluate(el => el.scrollHeight === el.clientHeight));
    assert.deepEqual(reads, [], 'do not read the live tail before the explicit jump');
    await Promise.all([page.waitForRequest(`**/api/threads/${short.id}/read`), catchUp.tap()]);
    await catchUp.waitFor({ state: 'detached' });
    assert.equal(new URL(page.url()).hash, '', 'explicit catch-up leaves the earlier post');
    await page.locator('#forum-stream .linked-post').waitFor({ state: 'detached' });
    assert.deepEqual(reads, [[`/api/threads/${short.id}/read`, 'fresh']]);
    await page.goto(mock.url + '/?plain=1');
    if (options.viewport.width < 1024) await page.locator('.thread-row[data-thread-id="review-0"] .thread-row-main').tap();
    await page.locator('#forum-stream [data-message-id="tail"]').waitFor({ state: 'attached' });
    assert.ok(await page.locator('#forum-stream').evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop < 2), 'normal navigation must follow latest');
    assert.deepEqual(errors, []);
    console.log(`${name}: post links, search, copy, SSE, misses and normal following passed`);
  } catch (error) {
    console.error(name, { errors, reads, lookups, hash: new URL(page.url()).hash, notice: await page.locator('.notice-text').allTextContents() });
    throw error;
  } finally {
    await page.close();
    mock.closeAll();
  }
}

try {
  await run('iPad split', { ...devices['iPad Pro 11'], viewport: { width: 1024, height: 1366 } }, false);
  await run('iPhone', devices['iPhone 15'], true);
  await readerChecks();
} finally {
  await browser.close();
}
