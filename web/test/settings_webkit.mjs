// The sign-in screen, Settings and bulk results on a real hub, with touch.
//   cargo build -p postbox-cli && node --test web/test/settings_webkit.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hub, password, publish, signedIn } from './stage_hub.mjs';

const headers = { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' };
const topic = async (slug, title) => {
  const answer = await fetch(`${hub.origin}/api/threads`, { method: 'POST', headers, body: JSON.stringify({ slug, title, initial_phase: 'inbox', body: title }) });
  assert.ok(answer.ok, String(answer.status));
};
await topic('one', 'Private topic one');
await topic('two', 'Private topic two');

const row = (page) => page.locator('.thread-row');
const notice = (page, text) => page.locator('#notice-bar').getByText(text);
const release = () => { let go; const held = new Promise((done) => { go = done; }); return { held, go }; };
/** The hub refuses the next request of the page, because its session ended. */
const endSession = async (page) => {
  await page.context().clearCookies();
  await topic(`end-${crypto.randomUUID()}`, 'Private topic later');
  await page.locator('.auth-gate').waitFor();
};
const settings = async (page) => {
  await page.evaluate(() => { location.hash = '#/settings'; });
  await page.locator('.settings-view').waitFor();
};

for (const profile of ['iPad', 'iPhone']) {
  test(`${profile}: the sign-in screen of an ended session shows no topic and no commands`, async (t) => {
    const { page } = await signedIn(t, profile);
    await row(page).first().waitFor();
    const palette = page.locator('#command-palette');
    // The palette can be open when the session ends.
    await page.keyboard.press('Control+k');
    await palette.waitFor();
    await endSession(page);
    await palette.waitFor({ state: 'hidden' });
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('Control+k');
    await page.keyboard.press('/');
    await page.waitForTimeout(200);
    assert.equal(await palette.isVisible(), false);
    assert.doesNotMatch(await page.locator('body').innerText(), /Private topic/);
    // Settings stays open to a signed-out reader. It must not lead to the topics either.
    await settings(page);
    assert.equal(await page.locator('#header-palette-btn').isVisible(), false);
    assert.equal(await page.locator('#header-search-btn').isVisible(), false);
    await page.keyboard.press('Control+k');
    await page.waitForTimeout(200);
    assert.equal(await palette.isVisible(), false);
  });
}

test('a sign-in that the hub does not answer shows no topic of the last session', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  await row(page).first().waitFor();
  await endSession(page);
  await page.route('**/api/**', (route) => route.abort());
  await page.getByText('Use bearer token').tap();
  await page.getByLabel('Bearer token').fill('not-a-token');
  await page.locator('.auth-token-form button').tap();
  await page.waitForTimeout(1500);
  await page.keyboard.press('Control+k');
  assert.ok(await page.locator('.auth-gate').isVisible());
  assert.equal(await page.locator('#command-palette').isVisible(), false);
  assert.doesNotMatch(await page.locator('body').innerText(), /Private topic/);
  await page.unroute('**/api/**');
  await page.locator('#auth-password-input').fill(password);
  await page.locator('.auth-submit-btn').tap();
  await row(page).first().waitFor();
});

test('an open menu and a new token go away when the session ends', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  const made = publish('plan', { 'index.html': '<h1>Plan</h1>', 'secret-plan.txt': 'x' });
  await page.evaluate((to) => { location.hash = to; }, `#/thread/${made.thread}`);
  await page.locator('.thread-more-btn').filter({ visible: true }).tap();
  await page.getByRole('menuitem', { name: 'Copy link' }).waitFor();
  await endSession(page);
  assert.equal(await page.getByRole('menuitem').count(), 0);

  await page.locator('#auth-password-input').fill(password);
  await page.locator('.auth-submit-btn').tap();
  await page.locator('.auth-gate').waitFor({ state: 'detached' });
  await settings(page);
  await page.getByLabel('Token label').fill('short');
  await page.getByRole('button', { name: 'Create token' }).tap();
  await page.locator('.minted-token-secret').waitFor();
  await page.context().clearCookies();
  await topic('end-token', 'Private topic last');
  await page.locator('.minted-token-secret').waitFor({ state: 'detached' });
});

test('Copy says that a new token was copied only when it was', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  await page.reload();
  await settings(page);
  await page.route('**/api/tokens', (route) => (route.request().method() === 'POST'
    ? route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ token: 'shown-once', id: 'x', scope: 'agent', label: 'ci' }) }) : route.continue()));
  await page.getByLabel('Token label').fill('ci');
  await page.getByRole('button', { name: 'Create token' }).tap();
  await page.locator('.minted-copy-btn').tap();
  await notice(page, 'did not allow the copy').waitFor();
  assert.equal(await page.getByText('Copied', { exact: true }).count(), 0);
  assert.equal(await page.locator('.minted-token-secret').textContent(), 'shown-once');
});

test('Settings names the way of sign-in after a token is saved and cleared', async (t) => {
  const { page } = await signedIn(t, 'iPhone');
  await settings(page);
  const section = page.locator('.settings-card', { hasText: 'Browser session token' });
  await section.getByText('Signed in with HttpOnly session cookie.').waitFor();
  await section.locator('input').fill(hub.token);
  await section.getByRole('button', { name: 'Save' }).tap();
  await section.getByText('Manual bearer token saved in this browser.').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Save', 'the focus stays in the form');
  await section.getByRole('button', { name: 'Clear' }).tap();
  await section.getByText('Signed in with HttpOnly session cookie.').waitFor();
  assert.equal(await section.getByRole('button', { name: 'Clear' }).count(), 0);
});

test('an older answer does not replace a newer list of tokens in Settings', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  await row(page).first().waitFor();
  const slow = release();
  let asked = 0;
  await page.route('**/api/tokens', async (route) => {
    asked += 1;
    const label = asked === 1 ? 'old list' : 'new list';
    if (asked === 1) await slow.held;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ id: label, scope: 'agent', principal_id: label, label, created_at: 1, status: 'active' }]) });
  });
  await settings(page);
  await page.evaluate(() => { location.hash = '#/mail/inbox'; });
  await page.locator('.settings-view').waitFor({ state: 'detached' });
  await settings(page);
  await page.getByText('new list').first().waitFor();
  slow.go();
  await page.waitForTimeout(400);
  assert.equal(await page.getByText('old list').count(), 0);
});

test('the revision that the reader chose last stays when an older choice loads late', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  const file = (word) => ({ 'index.html': `<!doctype html><h1>${word}</h1>` });
  const made = publish('three', file('First'));
  publish('three', file('Second'), '--update', made.id);
  publish('three', file('Third'), '--update', made.id);
  const slow = release();
  await page.route(new RegExp(`/api/artifacts/${made.id}\\?.*rev=1\\b`), async (route) => { await slow.held; await route.continue(); });
  await page.evaluate((to) => { location.hash = to; }, `#/thread/${made.thread}`);
  const heading = (word) => page.locator('iframe.stage-frame').contentFrame().getByRole('heading', { name: word });
  await heading('Third').waitFor();
  const choose = async (name) => {
    await page.locator('.thread-more-btn').filter({ visible: true }).tap();
    await page.getByRole('menuitemradio', { name }).tap();
  };
  await choose('Revision 1');
  await choose('Revision 2');
  await heading('Second').waitFor();
  slow.go();
  await page.waitForTimeout(800);
  assert.ok(await heading('Second').isVisible());
});

test('a bulk command says how many topics it did not change', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  await row(page).first().waitFor();
  const ids = await row(page).evaluateAll((rows) => rows.map((r) => r.dataset.threadId));
  await page.route(`**/api/threads/${ids[0]}/command`, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"The hub is busy."}' }));
  await page.evaluate(() => document.activeElement?.blur());
  for (const key of ['x', 'j', 'x', 's']) await page.keyboard.press(key);
  await notice(page, 'Snoozed 1 thread. 1 did not change: The hub is busy.').waitFor();
});
