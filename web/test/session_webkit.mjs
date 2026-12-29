// The end of a session, Sign out, a failed list and an update of the UI, with touch at the iPhone and iPad sizes.
// Use the Playwright and WebKit overrides from touch_gate.mjs.
// Run: node --test web/test/session_webkit.mjs
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPlaywright, startUxMockServer } from './ux_stability_gate.mjs';
import { makeTouchData } from './touch_gate.mjs';
import { cancelledFetch } from './webkit-errors.mjs';

const { webkit, devices } = await loadPlaywright();
const root = process.env.TOUCH_WEB_ROOT || fileURLToPath(new URL('../', import.meta.url));
const shots = process.env.SESSION_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const browser = await webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER, headless: true });
after(() => browser.close());

const BOOTED = 'aaaaaaaa11111111';
const NEWER = 'bbbbbbbb22222222';
const gate = '#auth-password-input';
const row = (id) => `.thread-row[data-thread-id="${id}"]`;
const json = (status, body = {}) => ({ status, json: body });
const now = () => Math.floor(Date.now() / 1000);

function fixture() {
  const data = makeTouchData();
  // Four short topics fit one screen, so a tap needs no scroll.
  data.threads = data.threads.slice(2, 6).map((thread) => ({ ...thread, summary: 'Short note.' }));
  data.threads.unshift({
    id: 'ask', title: 'Approve the release', summary: 'One question.', updated_at: now(), message_count: 0,
    artifact_id: 'ask-form', artifact_kind: 'form', artifact_rev: 1, artifact_server_rev: 1, participants: [],
    record: { state: { phase: 'inbox' }, approval: { pending: true } }, delivery: { stage: 'waiting_human', artifact_id: 'ask-form' },
  });
  data.timelines.ask = { messages: [], participants: [], events: [], reads: [] };
  data.artifacts['ask-form'] = {
    artifact: { id: 'ask-form', title: 'Approve the release', thread_id: 'ask', kind: 'form', current_rev: 1, server_rev: 1 },
    revision: { rev: 1, payload: { fields: [{ id: 'notes', kind: 'text', label: 'Notes' }] } },
  };
  return data;
}

/** The mock hub, with a session that the test can end and a UI version that it can change. */
async function openHub(profile) {
  const data = fixture();
  const mock = await startUxMockServer(root, data);
  const page = await browser.newPage({ ...devices[profile], serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const hub = { data, mock, page, ended: false, endsAt: null, version: null, answers: new Map(), sent: [], errors: [] };
  page.on('pageerror', (error) => { if (!cancelledFetch(error)) hub.errors.push(error.message); });
  await page.route((url) => url.pathname === '/', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: (await res.text()).replaceAll('__POSTBOX_UI_VERSION__', BOOTED) });
  });
  await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (request.method() !== 'GET') hub.sent.push(pathname);
    if (request.method() !== 'GET' && hub.endsAt?.test(`${request.method()} ${pathname}`)) hub.ended = true;
    const answer = await hub.answers.get(pathname)?.(route);
    if (answer) return route.fulfill(answer);
    if (pathname === '/api/auth/lan-session') return route.fulfill(json(403, { error: 'sign in with the password' }));
    if (pathname === '/api/auth/login') hub.ended = false;
    else if (hub.ended) return route.fulfill(json(401, { error: 'unauthorized' }));
    if (pathname === '/api/events' || !hub.version) return route.fallback();
    const res = await route.fetch();
    return route.fulfill({ response: res, headers: { ...res.headers(), 'x-postbox-ui-version': hub.version } });
  });
  await page.goto(`${mock.url}/`);
  await page.locator(row('review-2')).waitFor();
  await page.locator('[data-sync="live"]').first().waitFor({ state: 'attached' });
  await page.evaluate(() => { window.firstDocument = true; });
  hub.notice = page.locator('#notice-bar');
  hub.sentTo = (part) => hub.sent.filter((path) => path.endsWith(part));
  hub.reloaded = () => page.waitForFunction(() => !window.firstDocument && document.documentElement.dataset.startup === 'ready');
  hub.sameDocument = () => page.evaluate(() => window.firstDocument === true);
  hub.openTopic = async (id) => {
    await page.evaluate((to) => { location.hash = to; }, `#/thread/${id}`);
    await page.locator(`.thread-detail[data-thread-id="${id}"]`).waitFor();
  };
  hub.tapTopic = async (id) => {
    await page.locator(`${row(id)} .thread-row-main`).tap();
    await page.locator(`.thread-detail[data-thread-id="${id}"]`).waitFor();
  };
  hub.select = async (...ids) => {
    await page.locator('.mail-select-toggle-btn').filter({ visible: true }).first().tap();
    for (const id of ids) await page.locator(`${row(id)} .row-check-btn`).tap();
  };
  hub.bulk = (name) => page.locator('.bulk-command').filter({ hasText: name }).tap();
  hub.signIn = async () => {
    await page.locator(gate).fill('secret');
    await page.locator('.auth-submit-btn').tap();
    await page.locator(gate).waitFor({ state: 'detached' });
  };
  hub.settings = async () => {
    await page.evaluate(() => { location.hash = '#/settings'; });
    await page.locator('#settings-signout-btn').waitFor();
  };
  /** The page reads a newer version from another answer of the hub. */
  hub.announce = async () => {
    hub.version = NEWER;
    const read = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/threads');
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await (await read).finished();
    await page.waitForTimeout(300);
  };
  hub.shot = async (name) => {
    if (!shots) return;
    // A notice or a screen that still moves in is not what the reader sees.
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(shots, `${profile.replaceAll(' ', '-')}-${name}.png`) });
  };
  return hub;
}

for (const profile of ['iPhone 15', 'iPad Pro 11']) {
  const scenario = (name, run) => test(`${profile}: ${name}`, async () => {
    const hub = await openHub(profile);
    try {
      await run(hub);
      assert.deepEqual(hub.errors, []);
    } finally {
      // A request that still runs has no page to answer.
      await hub.page.unrouteAll({ behavior: 'ignoreErrors' });
      await hub.page.close();
      hub.mock.closeAll();
    }
  });

  for (const [name, act] of [
    ['Snooze', async (hub) => { await hub.openTopic('review-2'); await hub.page.locator('.thread-snooze-btn').tap(); }],
    ['Trash', async (hub) => { await hub.openTopic('review-2'); await hub.page.locator('.thread-trash-btn').tap(); }],
    ['permanent delete', async (hub) => {
      await hub.page.evaluate(() => { location.hash = '#/mail/trash'; });
      await hub.page.locator('.trash-delete-btn').first().tap();
      await hub.page.locator('.trash-confirm-purge-btn').tap();
    }],
    ['a reaction', async (hub) => {
      await hub.openTopic('review-2');
      await hub.page.locator('.reaction-trigger-btn').first().tap();
      await hub.page.locator('.reaction-picker button').first().tap();
    }],
  ]) {
    scenario(`${name} after the session ended opens the sign-in screen, without an error notice`, async (hub) => {
      hub.endsAt = /^DELETE |\/(command|trash|reactions)$/;
      await act(hub);
      await hub.page.locator(gate).waitFor();
      hub.endsAt = null;
      assert.equal(await hub.notice.isVisible(), false);
      assert.equal(await hub.page.locator('.thread-row').count(), 0);
      await hub.shot(`session-ended-${name.replaceAll(' ', '-')}`);
      await hub.signIn();
      await hub.page.locator(`${row('review-2')}, [data-thread-id="review-2"], .thread-row`).first().waitFor();
    });
  }

  scenario('a bulk Trash stops at the end of the session, and nothing runs for the next sign-in', async (hub) => {
    hub.answers.set('/api/threads/review-3/trash', () => { hub.ended = true; return json(401); });
    await hub.select('review-2', 'review-3', 'review-4');
    await hub.bulk('Trash');
    await hub.page.locator(gate).waitFor();
    assert.equal(await hub.notice.isVisible(), false);
    hub.answers.clear();
    await hub.signIn();
    await hub.page.locator(row('review-4')).waitFor();
    assert.deepEqual(hub.sentTo('/trash'), ['/api/threads/review-2/trash', '/api/threads/review-3/trash']);
  });

  scenario('a late 401 of the last sign-in does not close the new one', async (hub) => {
    const { page } = hub;
    const late = Promise.withResolvers();
    await hub.openTopic('review-2');
    hub.answers.set('/api/threads/review-2/command', async () => { await late.promise; return json(401); });
    await page.locator('.thread-snooze-btn').tap();
    hub.ended = true;
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await page.locator(gate).waitFor();
    await hub.signIn();
    await page.locator('[data-sync="live"]').first().waitFor({ state: 'attached' });
    const answered = page.waitForResponse('**/api/threads/review-2/command');
    late.resolve();
    await (await answered).finished();
    await page.waitForTimeout(300);
    assert.equal(await page.locator(gate).count(), 0);
    assert.equal(await hub.notice.isVisible(), false, 'the new sign-in has no error of the last one');
  });

  scenario('a wrong current password keeps the session', async (hub) => {
    await hub.settings();
    hub.answers.set('/api/auth/password', () => json(401, { error: 'current password is incorrect' }));
    await hub.page.locator('#pw-current-input').fill('wrong-one');
    await hub.page.locator('#pw-new-input').fill('next-secret');
    await hub.page.locator('#pw-confirm-input').fill('next-secret');
    await hub.page.getByRole('button', { name: 'Update password' }).tap();
    await hub.page.locator('#settings-pw-error').getByText('current password is incorrect').waitFor();
    await hub.page.waitForTimeout(200);
    assert.equal(await hub.page.locator('[data-sync="auth"]').count(), 0);
  });

  scenario('Sign out stays on the page until the hub confirms it', async (hub) => {
    const { page } = hub;
    await hub.settings();
    const button = page.locator('#settings-signout-btn');
    for (const fail of [() => json(503), 'lost']) {
      hub.answers.set('/api/auth/logout', fail === 'lost' ? async (route) => { await route.abort(); return null; } : fail);
      if (fail === 'lost') hub.answers.set('/api/auth/logout', (route) => new Promise(() => { void route.abort(); }));
      await button.tap();
      await hub.notice.getByText('You are still signed in').waitFor();
      assert.equal(await button.isEnabled(), true);
      assert.equal(await page.locator('[data-sync="auth"]').count(), 0);
      assert.ok(await hub.sameDocument());
      await hub.shot(`sign-out-failed-${fail === 'lost' ? 'connection' : '503'}`);
      await hub.notice.getByRole('button', { name: 'Dismiss' }).tap();
      await hub.notice.waitFor({ state: 'hidden' });
    }
    hub.answers.set('/api/auth/logout', () => { hub.ended = true; return json(200, { ok: true }); });
    await button.tap();
    await page.locator(gate).waitFor();
    assert.equal(hub.sentTo('/logout').length, 3);
  });

  scenario('a list that fails while the stream is open comes back without an event', async (hub) => {
    const { page, data } = hub;
    let lists = 0;
    hub.answers.set('/api/threads', () => { lists += 1; return lists <= 2 ? json(500, { error: 'busy' }) : null; });
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await page.locator('[data-sync="error"]').first().waitFor({ state: 'attached' });
    await hub.shot('list-error');
    data.threads.unshift({ ...data.threads.at(-1), id: 'fresh', title: 'New request', updated_at: now() + 5 });
    await page.locator(row('fresh')).waitFor({ timeout: 12_000 });
    assert.equal(lists, 3, 'one retry at a time, and none after the list is back');
    await page.waitForTimeout(500);
    assert.equal(lists, 3);
    assert.equal(await page.locator('[data-sync="error"]').count(), 0);
  });

  scenario('the sign-in screen ends the retry of a failed list', async (hub) => {
    const { page } = hub;
    let lists = 0;
    hub.answers.set('/api/threads', () => { lists += 1; return json(lists === 1 ? 500 : 401); });
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await page.locator(gate).waitFor({ timeout: 12_000 });
    await page.waitForTimeout(5000);
    assert.equal(lists, 2);
  });

  scenario('an update waits for a bulk Trash and for its Undo', async (hub) => {
    const { page } = hub;
    await hub.select('review-2', 'review-3', 'review-4');
    hub.version = NEWER;
    await hub.bulk('Trash');
    await hub.notice.getByText('Moved 3 threads to Trash.').waitFor();
    assert.equal(hub.sentTo('/trash').length, 3);
    assert.ok(await hub.sameDocument());
    // Later answers of the hub name the new version again. The Undo stays.
    hub.mock.emitSse('thread_updated', { thread_id: 'review-5' });
    await page.waitForResponse('**/api/activity');
    await page.waitForTimeout(300);
    assert.ok(await hub.sameDocument());
    await hub.shot('update-waits-for-undo');
    await hub.notice.getByRole('button', { name: 'Undo' }).tap();
    await hub.reloaded();
    assert.equal(hub.sentTo('/restore').length, 3);
    for (const id of ['review-2', 'review-3', 'review-4']) await page.locator(row(id)).waitFor();
  });

  scenario('an update that waits for a draft shows its notice one time', async (hub) => {
    const { page } = hub;
    await hub.openTopic('ask');
    await page.locator('.postbox-form textarea').first().fill('Not sent yet');
    hub.version = NEWER;
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await hub.notice.getByText('A newer Postbox UI is ready.').waitFor();
    await hub.shot('update-announced');
    await hub.openTopic('review-2');
    await page.locator('.thread-trash-btn').tap();
    await hub.notice.getByText('Moved to Trash.').waitFor();
    for (let i = 0; i < 3; i += 1) {
      const read = page.waitForResponse('**/api/activity');
      hub.mock.emitSse('peer_updated', { handle: 'reviewer-1' });
      await read;
      await page.waitForTimeout(150);
    }
    assert.match(await hub.notice.innerText(), /Moved to Trash\.[\s\S]*Undo/);
    assert.ok(await hub.sameDocument(), 'the draft can still be sent');
  });

  scenario('the error of a command stays, and the notice of an update waits for it', async (hub) => {
    const { page } = hub;
    await hub.openTopic('ask');
    await page.locator('.postbox-form textarea').first().fill('Not sent yet');
    await hub.openTopic('review-2');
    hub.answers.set('/api/threads/review-2/trash', async () => {
      // Another answer names the new version while the command runs.
      hub.version = NEWER;
      const read = page.waitForResponse('**/api/activity');
      hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
      await read;
      return json(500, { error: 'disk full' });
    });
    await page.locator('.thread-trash-btn').tap();
    await hub.notice.getByText('disk full').waitFor();
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await page.waitForResponse('**/api/activity');
    await page.waitForTimeout(300);
    assert.match(await hub.notice.innerText(), /disk full/);
    // An error that nobody dismisses gives its place to the update after a moment.
    await hub.notice.getByText('A newer Postbox UI is ready.').waitFor({ timeout: 12_000 });
  });

  scenario('the error of a refused answer stays on the page before an update', async (hub) => {
    const { page } = hub;
    await hub.tapTopic('ask');
    hub.answers.set('/api/artifacts/ask-form/answers', (route) => {
      if (route.request().method() === 'GET') return null;
      hub.version = NEWER;
      return { ...json(500, { error: 'disk full' }), headers: { 'x-postbox-ui-version': NEWER } };
    });
    await page.locator('.postbox-form').getByRole('button', { name: 'Submit' }).tap();
    await hub.notice.getByText('disk full').waitFor();
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await page.waitForResponse('**/api/activity');
    await page.waitForTimeout(300);
    assert.match(await hub.notice.innerText(), /disk full/);
    assert.ok(await hub.sameDocument());
    await hub.notice.getByRole('button', { name: 'Dismiss' }).tap();
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await hub.reloaded();
  });

  scenario('the error of a token that the hub did not make stays before an update', async (hub) => {
    const { page } = hub;
    await hub.settings();
    hub.answers.set('/api/tokens', async (route) => {
      if (route.request().method() === 'GET') return null;
      await hub.announce();
      return json(500, { error: 'disk full' });
    });
    const form = page.locator('.create-token-form');
    await form.getByLabel('Token label').fill('build-agent');
    await form.getByLabel('Token label').blur();
    await form.getByRole('button', { name: 'Create token' }).tap();
    await hub.notice.getByText('disk full').waitFor();
    await page.waitForTimeout(500);
    assert.ok(await hub.sameDocument());
    assert.equal(await form.getByRole('button', { name: 'Create token' }).isEnabled(), true);
    await hub.shot('update-waits-for-token-error');
    await hub.notice.getByRole('button', { name: 'Dismiss' }).tap();
    await hub.reloaded();
  });

  scenario('an update waits for the sign-out and for its error', async (hub) => {
    const { page } = hub;
    await hub.settings();
    const button = page.locator('#settings-signout-btn');
    hub.answers.set('/api/auth/logout', async () => { await hub.announce(); return json(503); });
    await button.tap();
    await hub.notice.getByText('You are still signed in').waitFor();
    await page.waitForTimeout(500);
    assert.ok(await hub.sameDocument());
    assert.equal(await button.isEnabled(), true);
    hub.answers.set('/api/auth/logout', async () => { hub.ended = true; return json(200, { ok: true }); });
    await button.tap();
    await page.locator(gate).waitFor();
    await page.waitForURL(`${hub.mock.url}/`);
    assert.equal(hub.sentTo('/logout').length, 2);
  });

  for (const [name, end] of [
    ['Dismiss', (hub) => hub.notice.getByRole('button', { name: 'Dismiss' }).tap()],
    ['a moment', () => {}],
  ]) {
    scenario(`after the error of a reaction, ${name} brings the notice of an update without another answer`, async (hub) => {
      const { page, data } = hub;
      await hub.openTopic('ask');
      await page.locator('.postbox-form textarea').first().fill('Not sent yet');
      await hub.openTopic('review-2');
      for (const { id } of data.timelines['review-2'].messages) {
        hub.answers.set(`/api/threads/review-2/messages/${id}/reactions`, () => json(500, { error: 'disk full' }));
      }
      await page.locator('.reaction-trigger-btn').first().tap();
      await page.locator('.reaction-picker button').first().tap();
      await hub.notice.getByText('disk full').waitFor();
      await hub.announce();
      assert.match(await hub.notice.innerText(), /disk full/);
      await end(hub);
      await hub.notice.getByText('A newer Postbox UI is ready.').waitFor({ timeout: 12_000 });
      assert.ok(await hub.sameDocument());
    });
  }

  scenario('a new token stops a bulk Trash, and the notice says what did not change', async (hub) => {
    const { page } = hub;
    const slow = Promise.withResolvers();
    hub.answers.set('/api/threads/review-3/trash', async () => { await slow.promise; return null; });
    await hub.select('review-2', 'review-3', 'review-4');
    await hub.bulk('Trash');
    await hub.settings();
    await page.getByLabel('Bearer token').fill('another-token');
    await page.locator('.token-form').getByRole('button', { name: 'Save' }).tap();
    await hub.notice.getByText('Token saved.').waitFor();
    slow.resolve();
    await hub.notice.getByText('Moved 2 threads to Trash. 1 did not change: The sign-in changed.').waitFor();
    assert.ok(await hub.notice.getByRole('button', { name: 'Undo' }).isVisible());
    assert.equal(hub.sentTo('/trash').length, 2);
  });

  scenario('a draft of a request that closed on another device does not hold the update', async (hub) => {
    const { page, data } = hub;
    await hub.tapTopic('ask');
    await page.locator('.postbox-form textarea').first().fill('Too late');
    hub.version = NEWER;
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await hub.notice.getByText('A newer Postbox UI is ready.').waitFor();
    assert.ok(await hub.sameDocument());
    // The answer comes from another device.
    const ask = data.threads.find((thread) => thread.id === 'ask');
    Object.assign(ask, { artifact_server_rev: 2, delivery: { stage: 'sent', artifact_id: 'ask-form' },
      record: { state: { phase: 'waiting_agent', target: 'any' }, approval: { pending: false } } });
    data.artifacts['ask-form'].artifact.server_rev = 2;
    data.artifacts['ask-form'].answers = [{ answers: { notes: 'From the phone' }, artifact_rev: 1, created_at: now() }];
    hub.mock.emitSse('form_answered', { thread_id: 'ask', artifact_id: 'ask-form' });
    await hub.reloaded();
    await page.locator('.answer-receipt').getByText('From the phone').waitFor();
  });

  scenario('a second press on Trash while it runs sends no second request', async (hub) => {
    const { page } = hub;
    const slow = Promise.withResolvers();
    hub.answers.set('/api/threads/review-2/trash', async () => { await slow.promise; return null; });
    await hub.openTopic('review-2');
    const trash = page.locator('.thread-trash-btn');
    await trash.evaluate((button) => { button.click(); button.click(); });
    slow.resolve();
    await hub.notice.getByText('Moved to Trash.').waitFor();
    await page.waitForTimeout(200);
    assert.equal(hub.sentTo('/trash').length, 1);
    assert.match(await hub.notice.innerText(), /Moved to Trash\./);
  });

  scenario('the card for decision alerts goes with the session and comes back with a token', async (hub) => {
    const { page } = hub;
    await hub.settings();
    const card = page.getByRole('heading', { name: 'Decision alerts' });
    await card.waitFor();
    hub.ended = true;
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await card.waitFor({ state: 'detached' });
    hub.ended = false;
    await page.getByLabel('Bearer token').fill('a-token');
    await page.locator('.token-form').getByRole('button', { name: 'Save' }).tap();
    await card.waitFor();
    assert.equal(await card.count(), 1);
    await hub.shot('settings-after-sign-in');
  });

  scenario('a new token in Settings ends the highlight of an agent that worked', async (hub) => {
    const { page } = hub;
    await hub.settings();
    hub.mock.emitSse('peer_activity', { actor_handle: 'reviewer-1' });
    await page.waitForResponse('**/api/activity');
    await page.getByLabel('Bearer token').fill('another-token');
    await page.locator('.token-form').getByRole('button', { name: 'Save' }).tap();
    await hub.notice.getByText('Token saved.').waitFor();
    await page.waitForTimeout(4000);
    await page.evaluate(() => { location.hash = '#/agents'; });
    await page.locator('[data-agent-handle="reviewer-1"]').first().waitFor();
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.is-activity-pulse').count(), 0);
  });
}
