// Links to the app that open first in a browser without a session, a hub that restarts, and a session that ends.
//   cargo build -p postbox-cli && node --test web/test/cold_app_webkit.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshBrowser, signInScreens, startServer } from './lan_hub.mjs';

const FORM = { kind: 'form', payload: { fields: [{ id: 'go', type: 'choice', label: 'Ready to ship?', options: ['Yes', 'No'] }] } };
const REPORT = { kind: 'markdown', body: '# Findings\n\nThe gate passed.' };
const ADDRESSES = {
  'the short link': ({ artifact }) => `/a/${artifact.id}`,
  'the query address': ({ artifact }) => `/?artifact=${artifact.id}`,
  'the artifact address': ({ artifact }) => `/#/artifact/${artifact.id}`,
  'the thread address': ({ artifact }) => `/#/thread/${artifact.thread_id}`,
  'the address of an alert before the one app': ({ artifact }) => `/#thread/${artifact.thread_id}`,
  'the address of a channel before the one app': ({ artifact }) => `/channels#/thread/${artifact.thread_id}`,
};
const ARTIFACTS = (path) => (url) => new RegExp(`^/api/artifacts/[^/]+${path}$`).test(url.pathname);
const publish = (server, what, title) => server.post('/api/artifacts', { title, create_thread: true, ...(what.kind === 'form' ? { initial_phase: 'inbox' } : {}), ...what });
const card = (page) => page.locator('.flow-list > .ask').filter({ has: page.locator('.ask-title', { hasText: 'Release decision' }) });
const errors = (page) => page.locator('.notice-bar.is-error').filter({ visible: true });
const local = (t) => startServer(t, '--mode', 'local');

async function assertOpen(page, shown) {
  await shown.waitFor();
  assert.equal(await errors(page).count(), 0, 'the link opened without an error');
  assert.deepEqual(await signInScreens(page), [], 'no sign-in screen shows, not even for one frame');
}

for (const profile of ['iPhone 15', 'iPad Pro 11', 'desktop']) {
  const press = (locator) => (profile === 'desktop' ? locator.click() : locator.tap());
  const report = (page) => page.locator('#pane').getByText('The gate passed.').filter({ visible: true }).first();

  test(`${profile}: each address of a question and of a report opens in a browser without a session`, async (t) => {
    const server = await local(t);
    const made = { question: await publish(server, FORM, 'Release decision'), report: await publish(server, REPORT, 'Findings of today') };
    for (const [name, address] of Object.entries(ADDRESSES)) {
      await t.test(name, async (t) => {
        const { page, lanSessions } = await freshBrowser(t, server, profile, { path: address(made.question) });
        await assertOpen(page, card(page).getByText('Ready to ship?'));
        assert.deepEqual(lanSessions, [200], 'the requests of the start share one session');
        const other = await freshBrowser(t, server, profile, { path: address(made.report) });
        await assertOpen(other.page, report(other.page));
      });
    }
  });

  test(`${profile}: an answer goes out after the session of the page ended`, async (t) => {
    const server = await local(t);
    const made = await publish(server, FORM, 'Release decision');
    const { page, context } = await freshBrowser(t, server, profile, { path: `/a/${made.artifact.id}` });
    await press(card(page).getByText('Yes', { exact: true }));
    await context.clearCookies();
    const answered = page.waitForResponse((res) => ARTIFACTS('/answers')(new URL(res.url())) && res.request().method() === 'POST' && res.ok());
    await press(card(page).locator('.form-actions [type=submit]'));
    await answered;
    await card(page).waitFor({ state: 'detached' });
    assert.equal(await errors(page).count(), 0);
    assert.deepEqual(await signInScreens(page), []);
  });

  test(`${profile}: a password that comes during an answer asks for a sign-in and keeps the answer`, async (t) => {
    const server = await local(t);
    const secret = 'first-secret-11';
    const made = await publish(server, { ...FORM, payload: { fields: [{ id: 'why', type: 'text', label: 'Why?' }] } }, 'Release decision');
    const { page } = await freshBrowser(t, server, profile, { path: `/a/${made.artifact.id}` });
    await card(page).getByLabel('Why?').fill('The tests pass.');
    const { page: owner } = await freshBrowser(t, server, 'desktop', { path: '/' });
    await card(owner).waitFor();
    assert.equal(await owner.evaluate(async (json) => (await fetch('/api/auth/password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json),
    })).status, { new_password: secret }), 200);
    const password = page.locator('#password-input');
    if (!(await password.isVisible())) await press(card(page).locator('.form-actions [type=submit]'));
    await password.fill(secret);
    await press(page.getByRole('button', { name: 'Sign in' }));
    await card(page).waitFor();
    assert.equal(await card(page).getByLabel('Why?').inputValue(), 'The tests pass.');
    await press(card(page).locator('.form-actions [type=submit]'));
    await card(page).waitFor({ state: 'detached' });
  });

  test(`${profile}: a link waits for a hub that restarts, and shows no sign-in screen`, async (t) => {
    const server = await local(t);
    const made = await publish(server, REPORT, 'Findings of today');
    const down = (route) => route.fulfill({ status: 502, body: '' });
    for (const [name, url, times] of [
      ['the artifact', ARTIFACTS(''), 2],
      ['the LAN session', '**/api/auth/lan-session', 2],
      ['the lists', /\/api\/(threads|channels)$/, 3],
      ['all of it', /\/api\//, 4],
    ]) {
      await t.test(name, async (t) => {
        const { page } = await freshBrowser(t, server, profile, {
          path: `/a/${made.artifact.id}`, prepare: (page) => page.route(url, down, { times }),
        });
        await assertOpen(page, report(page));
      });
    }
  });
}

test('iPhone 15: a link that the hub cannot open yet says so, and opens when the hub answers', async (t) => {
  const server = await local(t);
  const made = await publish(server, REPORT, 'Findings of today');
  const { page } = await freshBrowser(t, server, 'iPhone 15', {
    path: `/a/${made.artifact.id}`, prepare: (page) => page.route(ARTIFACTS(''), (route) => route.fulfill({ status: 502, body: '' })),
  });
  await errors(page).getByText('The hub did not answer. The page tries again.').waitFor();
  await page.locator('.tab-bar').getByRole('link', { name: 'Artifacts' }).waitFor();
  assert.match(page.url(), /[?]artifact=/, 'the address keeps the link');
  await page.unrouteAll({ behavior: 'wait' });
  await page.locator('#pane').getByText('The gate passed.').first().waitFor();
  const gone = await freshBrowser(t, server, 'iPhone 15', { path: '/a/01a00000-0000-7000-8000-000000000000' });
  await gone.page.getByText('This file is in the trash or does not exist.').waitFor();
});
