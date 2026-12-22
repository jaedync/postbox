// Back, Forward and a reload, as in any web app: each view has an address and an entry in the history.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { browser, devicesUnderTest, hub, password, publish } from './stage_hub.mjs';

const long = Array.from({ length: 120 }, (_, i) => `Paragraph ${i + 1} of the plan.`).join('\n\n');
const made = {};
for (const name of ['Alpha plan', 'Beta plan', 'Gamma plan']) made[name] = publish(name, { 'report.md': `# ${name}\n\n${long}\n` });
const page3 = publish('Delta page', { 'index.html': '<!doctype html><title>Delta</title><p>Delta</p>' });

// POSTBOX_WEB_DIR tests the scripts of a folder without a new build of the hub.
async function scriptsFromDisk(page) {
  const folder = process.env.POSTBOX_WEB_DIR;
  if (!folder) return;
  await page.route(/\/src\/[a-z-]+\.js(?:\?|$)/, (route) => route.fulfill({
    path: join(folder, 'src', new URL(route.request().url()).pathname.split('/').pop()), contentType: 'text/javascript' }));
}

const sizes = { ...devicesUnderTest, Mac: { viewport: { width: 1440, height: 900 } } };
async function app(t, size, address = '', prepare = null) {
  const page = await browser.newPage({ ...sizes[size], serviceWorkers: 'block' });
  if (prepare) await page.addInitScript(prepare);
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on('pageerror', (error) => { if (!/Service Worker is disabled|cancelled|Load failed/.test(error.message)) errors.push(error.message); });
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await scriptsFromDisk(page);
  await page.goto(hub.origin);
  await page.locator('#password-input').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.locator('#password-input').waitFor({ state: 'detached' });
  if (address) await page.goto(`${hub.origin}/${address}`);
  await page.locator('html:not([data-startup]), html[data-startup=ready]').waitFor();
  const at = () => new URL(page.url()).hash;
  const press = (locator) => (sizes[size].hasTouch ? locator.tap() : locator.click());
  const row = (name) => page.locator('.thread-row-main', { hasText: name }).filter({ visible: true }).first();
  return {
    page, at, press,
    open: async (name) => { await press(row(name)); await shown(page, name); },
    nav: (name) => press(page.locator(`[data-nav="${name}"], [data-filter="${name}"], #${name}-nav-btn`).filter({ visible: true }).first()),
    entries: () => page.evaluate(() => history.length),
    step: async (direction, address) => {
      await page.evaluate((by) => history.go(by), direction === 'back' ? -1 : 1);
      await page.waitForFunction((to) => location.hash === to, address);
    },
  };
}
const shown = (page, name) => page.locator('.thread-detail, .detail-pane').getByRole('heading', { name }).filter({ visible: true }).first().waitFor();
const thread = (name) => `#/thread/${made[name].thread}`;

for (const size of ['iPhone', 'iPad', 'Mac']) {
  test(`Back and Forward walk through the views on the ${size}`, async (t) => {
    const { page, at, open, step, entries } = await app(t, size, '#/mail/artifacts');
    const before = await entries();
    await open('Alpha plan');
    assert.equal(at(), thread('Alpha plan'));
    assert.match(await page.title(), /^Alpha plan · Postbox$/);
    await page.keyboard.press('Meta+k');
    await page.locator('#palette-input').fill('Settings');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => location.hash === '#/settings');
    assert.equal(await entries(), before + 2);
    assert.match(await page.title(), /^Settings/);

    await step('back', thread('Alpha plan'));
    await shown(page, 'Alpha plan');
    await step('back', '#/mail/artifacts');
    await page.locator('.thread-row-main', { hasText: 'Beta plan' }).filter({ visible: true }).waitFor();
    assert.match(await page.title(), /^Artifacts/);
    await step('forward', thread('Alpha plan'));
    await shown(page, 'Alpha plan');
    await step('forward', '#/settings');
    await page.getByRole('heading', { name: 'Keyboard shortcuts' }).waitFor();
    assert.equal(await entries(), before + 2, 'Back and Forward make no entry');

    await page.reload();
    await page.getByRole('heading', { name: 'Keyboard shortcuts' }).waitFor();
    await step('back', thread('Alpha plan'));
    await shown(page, 'Alpha plan');
    await step('back', '#/mail/artifacts');
  });
}

test('the Back button of the app and the one of the browser are the same step', async (t) => {
  const { page, at, open, press, step, entries } = await app(t, 'iPhone', '#/mail/artifacts');
  await open('Alpha plan');
  const count = await entries();
  await press(page.locator('#mobile-back-btn'));
  await page.waitForFunction(() => location.hash === '#/mail/artifacts');
  await open('Beta plan');
  assert.equal(await entries(), count, 'the way back is no new entry');
  await step('back', '#/mail/artifacts');
  await step('forward', thread('Beta plan'));
  await shown(page, 'Beta plan');
  // Three quick presses act on one thread only.
  await page.evaluate(() => { const back = document.querySelector('#mobile-back-btn'); back.click(); back.click(); back.click(); });
  await page.waitForFunction(() => location.hash === '#/mail/artifacts');
  await page.waitForTimeout(300);
  assert.equal(at(), '#/mail/artifacts');
});

test('a link that opens first has a list to go back to, and the link stays in the history', async (t) => {
  const { page, at, press, step } = await app(t, 'iPhone', thread('Gamma plan'));
  await shown(page, 'Gamma plan');
  await press(page.locator('#mobile-back-btn'));
  await page.locator('.thread-row-main', { hasText: 'Beta plan' }).filter({ visible: true }).waitFor();
  assert.notEqual(at(), thread('Gamma plan'));
  await step('back', thread('Gamma plan'));
  await shown(page, 'Gamma plan');
});

test('a thread from the search goes back to its results', async (t) => {
  const { page, at, press, step } = await app(t, 'iPhone', '#/search/Alpha%20plan');
  const hit = page.locator('.search-hit').first();
  await hit.waitFor();
  await press(hit.locator('button').or(hit).first());
  await page.waitForFunction(() => /^#\/thread\//.test(location.hash));
  const opened = at();
  assert.match(await page.locator('#mobile-back-btn').getAttribute('aria-label'), /Search/);
  await press(page.locator('#mobile-back-btn'));
  await page.waitForFunction(() => location.hash === '#/search/Alpha%20plan');
  await hit.waitFor();
  assert.equal(await page.locator('input[aria-label="Search query"]').inputValue(), 'Alpha plan');
  assert.equal(await page.evaluate(() => document.activeElement?.tagName === 'INPUT'), false, 'no keyboard on the way back');
  await step('forward', opened);
});

test('Back takes a link that still loads with it', async (t) => {
  const { page, at, step } = await app(t, 'iPhone', '#/mail/all');
  const { id } = made['Alpha plan'];
  const asked = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route((url) => url.pathname === `/api/artifacts/${id}`, async (route) => {
    asked.resolve();
    await release.promise;
    await route.continue();
  });
  await page.evaluate((to) => { location.hash = to; }, `#/artifact/${id}`);
  await asked.promise;
  await step('back', '#/mail/all');
  release.resolve();
  await page.waitForTimeout(800);
  assert.equal(at(), '#/mail/all');
  await page.locator('.thread-row-main', { hasText: 'Alpha plan' }).filter({ visible: true }).waitFor();
  assert.equal(await page.locator('#mobile-back-btn').isVisible(), false, 'the list stays');
});

test('the Back button of the app goes where the reader came from', async (t) => {
  const { page, at, press, entries, step } = await app(t, 'iPhone');
  const back = page.locator('#mobile-back-btn');
  const goes = async (label, address) => {
    assert.match(await back.getAttribute('aria-label'), label);
    await press(back);
    await page.waitForFunction((to) => location.hash === to, address);
  };
  // The thread is in Artifacts, but the reader came from Inbox.
  await page.keyboard.press('Meta+k');
  await page.locator('#palette-input').fill('Alpha plan');
  await page.locator('.palette-option, [role="option"]').filter({ hasText: 'Alpha plan' }).first().waitFor();
  await page.keyboard.press('Enter');
  await shown(page, 'Alpha plan');
  const count = await entries();
  await goes(/Inbox/, '');
  assert.equal(await entries(), count);
  await step('forward', thread('Alpha plan'));
  // A link in the page makes its own entry, as a search hit for a post does.
  await page.evaluate((to) => { location.hash = to; }, thread('Beta plan'));
  await shown(page, 'Beta plan');
  await goes(/^Back$/, thread('Alpha plan'));
  await shown(page, 'Alpha plan');
  await goes(/Inbox/, '');
  await page.evaluate(() => { location.hash = '#/settings'; });
  await page.getByRole('heading', { name: 'Keyboard shortcuts' }).waitFor();
  await page.evaluate((to) => { location.hash = to; }, thread('Beta plan'));
  await shown(page, 'Beta plan');
  // Three quick presses are one step.
  await page.evaluate(() => { const button = document.querySelector('#mobile-back-btn'); button.click(); button.click(); button.click(); });
  await page.waitForFunction(() => location.hash === '#/settings');
  await page.waitForTimeout(300);
  assert.equal(at(), '#/settings');
});

test('the address follows the view when the browser refuses or loses a step', async (t) => {
  const gone = publish('Eta note', { 'report.md': '# Eta note\n\nText\n' });
  const { page, at, open, press } = await app(t, 'iPhone', '#/mail/all');
  await open('Eta note');
  assert.equal(at(), `#/thread/${gone.thread}`);
  await page.evaluate(() => { history.back = () => {}; });
  await press(page.getByRole('button', { name: /Trash/ }).filter({ visible: true }).first());
  await page.waitForFunction(() => location.hash === '#/mail/all');
  // Safari refuses more than 100 changes in 10 seconds.
  await page.evaluate(() => {
    const push = history.pushState;
    history.pushState = () => { history.pushState = push; throw new DOMException('too many', 'SecurityError'); };
  });
  await open('Beta plan');
  await page.waitForFunction((to) => location.hash === to, thread('Beta plan'));
});

test('j and k share one entry', async (t) => {
  const { page, at, step, entries } = await app(t, 'Mac', '#/mail/artifacts');
  const before = await entries();
  for (const key of ['j', 'j', 'k', 'j']) await page.keyboard.press(key);
  assert.match(at(), /^#\/thread\//);
  assert.equal(await entries(), before + 1);
  await step('back', '#/mail/artifacts');
});

test('Back shows the same lines of a thread', async (t) => {
  const { page, open, step } = await app(t, 'iPad', '#/mail/artifacts');
  await open('Alpha plan');
  const pane = page.locator('#detail-pane');
  await pane.evaluate((node) => { node.scrollTop = 1500; });
  await open('Beta plan');
  await step('back', thread('Alpha plan'));
  await shown(page, 'Alpha plan');
  await page.waitForFunction(() => Math.abs(document.querySelector('#detail-pane').scrollTop - 1500) < 3);
});

test('a file in full screen is one step above its thread', async (t) => {
  const { page, at, step, open, entries } = await app(t, 'iPhone', '#/mail/artifacts');
  await open('Delta page');
  const address = at();
  await page.locator('.stage-full-btn').tap();
  await page.locator('dialog.stage:modal').waitFor();
  await page.evaluate(() => history.back());
  await page.locator('dialog.stage:not(:modal)').waitFor();
  assert.equal(at(), address);
  await step('back', '#/mail/artifacts');
  assert.ok(await entries() > 1);
  assert.ok(page3.thread);
});

// Safari before 26.2 has no Navigation API, so the app does not know the direction of a step there.
for (const [name, prepare] of [['with', null], ['without', () => Object.defineProperty(window, 'navigation', { value: undefined })]]) {
  test(`the entry of a closed full screen shows nothing twice, ${name} the Navigation API`, async (t) => {
    const { page, at, press, open, step } = await app(t, 'iPhone', '#/mail/artifacts', prepare);
    const back = page.locator('#mobile-back-btn');
    await open('Delta page');
    const delta = at();
    await page.locator('.stage-full-btn').tap();
    await page.locator('dialog.stage:modal').waitFor();
    await page.evaluate((to) => { location.hash = to; }, thread('Alpha plan'));
    await shown(page, 'Alpha plan');
    await press(back);
    await page.waitForFunction((to) => location.hash === to, delta);
    await page.locator('dialog.stage:not(:modal)').waitFor();
    await page.waitForTimeout(700);
    assert.match(await back.getAttribute('aria-label'), /Artifacts/);
    await press(back);
    await page.waitForFunction(() => location.hash === '#/mail/artifacts');

    await open('Delta page');
    await page.locator('.stage-full-btn').tap();
    await page.locator('dialog.stage:modal').waitFor();
    await page.evaluate(() => history.back());
    await page.locator('dialog.stage:not(:modal)').waitFor();
    await page.evaluate(() => history.forward());
    await page.waitForTimeout(700);
    assert.equal(at(), delta);
    await step('back', '#/mail/artifacts');
  });
}

test('a refused address is written later, also after a link', async (t) => {
  const { page, press } = await app(t, 'iPhone', thread('Gamma plan'));
  await shown(page, 'Gamma plan');
  await page.evaluate(() => {
    const push = history.pushState;
    history.pushState = () => { history.pushState = push; throw new DOMException('too many', 'SecurityError'); };
  });
  await press(page.locator('#mobile-back-btn'));
  await page.locator('.thread-row-main', { hasText: 'Beta plan' }).filter({ visible: true }).waitFor();
  await page.waitForFunction((from) => location.hash !== from, thread('Gamma plan'));
});

test('a link that arrives during a step back of the app opens', async (t) => {
  const gone = publish('Theta note', { 'report.md': '# Theta note\n\nText\n' });
  const { page, open, press, at } = await app(t, 'iPhone', '#/mail/all');
  await open('Theta note');
  assert.equal(at(), `#/thread/${gone.thread}`);
  await page.evaluate(() => { history.back = () => {}; });
  await press(page.getByRole('button', { name: /Trash/ }).filter({ visible: true }).first());
  await page.locator('.thread-row-main', { hasText: 'Beta plan' }).filter({ visible: true }).waitFor();
  await page.evaluate((to) => { location.hash = to; }, thread('Beta plan'));
  await shown(page, 'Beta plan');
  assert.equal(at(), thread('Beta plan'));
});

test('a thread that goes to the trash leaves no dead entry', async (t) => {
  const gone = publish('Zeta note', { 'report.md': '# Zeta note\n\nText\n' });
  const { page, at, open, press, step } = await app(t, 'iPhone', '#/mail/artifacts');
  await page.evaluate(() => { location.hash = '#/mail/all'; });
  await open('Zeta note');
  assert.equal(at(), `#/thread/${gone.thread}`);
  await press(page.getByRole('button', { name: /Trash/ }).filter({ visible: true }).first());
  await page.waitForFunction(() => location.hash === '#/mail/all');
  await step('back', '#/mail/artifacts');
});
