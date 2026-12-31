// Links to Mail that open first in a browser without a session, on a real server without a password.
// cold_app_webkit.mjs has the same for the app.
//   cargo build -p postbox-cli && node --test web/test/cold_links_webkit.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshBrowser, signInScreens, startServer } from './lan_hub.mjs';

const DIFF = '--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-old line\n+new line\n';
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAMAAACqqpYoAAAAA1BMVEUAAP+KeNJXAAAAC0lEQVQI12NggAAAAAgAAS8g3TEAAAAASUVORK5CYII=';
const KINDS = {
  form: { payload: { fields: [{ id: 'go', type: 'choice', label: 'Ready to ship?', options: ['Yes', 'No'] }] } },
  markdown: { body: '# Findings\n\nThe gate passed.' },
  html: { body: '<!doctype html><title>Page</title><p>A page of its own</p>' },
  diff: { body: DIFF },
  gallery: { payload: { items: [{ id: 'one', title: 'Picture one', src: PIXEL }] } },
};
const ADDRESSES = {
  'the query address': ({ artifact }) => `/mail?artifact=${artifact.id}`,
  'the artifact address': ({ artifact }) => `/mail#/artifact/${artifact.id}`,
  'the thread address': ({ artifact }) => `/mail#/thread/${artifact.thread_id}`,
};
const ARTIFACTS = (path) => (url) => new RegExp(`^/api/artifacts/[^/]+${path}$`).test(url.pathname);

const publish = (server, kind, title) => server.post('/api/artifacts', { title, kind, create_thread: true, ...KINDS[kind] });
const title = (page, text) => page.locator('.thread-detail-title').filter({ hasText: text, visible: true }).first();
const errorNotice = (page) => page.locator('#notice-bar .banner-error, #notice-bar [role="alert"]').filter({ visible: true });
async function assertOpen(page, text) {
  await title(page, text).waitFor();
  assert.equal(await errorNotice(page).count(), 0, 'the link opened without an error');
  assert.deepEqual(await signInScreens(page), [], 'no sign-in screen shows, not even for one frame');
}

for (const profile of ['iPhone 15', 'iPad Pro 11', 'desktop']) {
  const touch = profile !== 'desktop';
  const press = (locator) => (touch ? locator.tap() : locator.click());

  test(`${profile}: each address of a private artifact opens in a browser without a session`, async (t) => {
    const server = await startServer(t, '--mode', 'local');
    const made = await publish(server, 'form', 'Release decision');
    for (const [name, address] of Object.entries(ADDRESSES)) {
      await t.test(name, async (t) => {
        const { page, lanSessions } = await freshBrowser(t, server, profile, { path: address(made) });
        await assertOpen(page, 'Release decision');
        assert.deepEqual(lanSessions, [200], 'the requests of the start share one session');
      });
    }
    await t.test('a cookie that ended', async (t) => {
      const { page } = await freshBrowser(t, server, profile, {
        path: ADDRESSES['the query address'](made),
        prepare: (_page, context) => context.addCookies([{ name: 'postbox_session', value: 'pbx_ended', url: server.origin }]),
      });
      await assertOpen(page, 'Release decision');
    });
  });

  test(`${profile}: each kind of private artifact opens from its address`, async (t) => {
    const server = await startServer(t, '--mode', 'local');
    for (const kind of Object.keys(KINDS)) {
      await t.test(kind, async (t) => {
        const made = await publish(server, kind, `A ${kind} to read`);
        const { page } = await freshBrowser(t, server, profile, { path: ADDRESSES['the query address'](made) });
        await assertOpen(page, `A ${kind} to read`);
      });
    }
  });

  test(`${profile}: an answer goes out after the session of the page ended`, async (t) => {
    const server = await startServer(t, '--mode', 'local');
    const made = await publish(server, 'form', 'Release decision');
    const { page, context } = await freshBrowser(t, server, profile, { path: ADDRESSES['the query address'](made) });
    await assertOpen(page, 'Release decision');
    await press(page.getByText('Yes', { exact: true }).first());
    await context.clearCookies();
    const answered = page.waitForResponse((res) => ARTIFACTS('/answers')(new URL(res.url())) && res.request().method() === 'POST' && res.ok());
    await press(page.locator('.artifact-form button[type="submit"], form button[type="submit"]').filter({ visible: true }).first());
    await answered;
    await page.locator('.answer-receipt').filter({ visible: true }).first().waitFor();
    assert.equal(await errorNotice(page).count(), 0);
    await page.reload();
    await page.locator('.answer-receipt').filter({ visible: true }).first().waitFor();
    assert.deepEqual(await signInScreens(page), []);
  });

  test(`${profile}: a password that comes during an answer asks for a sign-in and keeps the answer`, async (t) => {
    const server = await startServer(t, '--mode', 'local');
    const secret = 'first-secret-11';
    const payload = { fields: [{ id: 'why', type: 'text', label: 'Why?' }] };
    const own = await server.post('/api/artifacts', { title: 'Standalone question', kind: 'form', payload });
    const linked = await server.post('/api/artifacts', { title: 'Question on a thread', kind: 'form', create_thread: true, payload });
    const pages = [];
    for (const [made, text] of [[own, 'Standalone question'], [linked, 'Question on a thread']]) {
      const { page } = await freshBrowser(t, server, profile, { path: ADDRESSES['the query address'](made) });
      const box = page.getByLabel('Why?').filter({ visible: true }).first();
      await box.fill('The tests pass.');
      pages.push({ page, box, text });
    }
    const { page: owner } = await freshBrowser(t, server, 'desktop');
    await owner.locator('.thread-row').first().waitFor();
    assert.equal(await owner.evaluate(async (json) => (await fetch('/api/auth/password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json),
    })).status, { new_password: secret }), 200);
    for (const { page, box, text } of pages) {
      const send = page.locator('form button[type="submit"]').filter({ visible: true }).first();
      if (await page.locator('.auth-gate').count() === 0) await press(send);
      await page.locator('.auth-gate').waitFor();
      await page.locator('#auth-password-input').fill(secret);
      await press(page.getByRole('button', { name: 'Sign in' }));
      await page.getByText(text).filter({ visible: true }).first().waitFor();
      await page.waitForFunction(() => [...document.querySelectorAll('form textarea, form input')].some((n) => n.value === 'The tests pass.'));
      await press(send);
      await page.locator('.answer-receipt').filter({ visible: true }).first().waitFor();
      assert.equal(await box.count(), 0, 'the receipt takes the place of the form');
    }
  });

  test(`${profile}: a link waits for a hub that restarts, and shows no sign-in screen`, async (t) => {
    const server = await startServer(t, '--mode', 'local');
    const made = await publish(server, 'markdown', 'Findings of today');
    const down = (route) => route.fulfill({ status: 502, body: '' });
    for (const [name, url, times] of [
      ['the artifact', ARTIFACTS(''), 2],
      ['the LAN session', '**/api/auth/lan-session', 2],
      ['the comments and the list', /\/api\/(threads|artifacts\/[^/]+)$/, 3],
    ]) {
      await t.test(name, async (t) => {
        const { page } = await freshBrowser(t, server, profile, {
          path: ADDRESSES['the query address'](made), prepare: (page) => page.route(url, down, { times }),
        });
        await assertOpen(page, 'Findings of today');
      });
    }
  });
}

test('iPhone 15: a notice about a failed answer leaves Submit free', async (t) => {
  const server = await startServer(t, '--mode', 'local');
  const made = await publish(server, 'form', 'Release decision');
  const { page } = await freshBrowser(t, server, 'iPhone 15', {
    path: ADDRESSES['the query address'](made), prepare: (page) => page.route(ARTIFACTS('/answers'), (route) => (route.request().method() === 'POST' ? route.abort() : route.continue()), { times: 3 }),
  });
  await assertOpen(page, 'Release decision');
  await page.getByText('Yes', { exact: true }).first().tap();
  const send = page.locator('form button[type="submit"]').filter({ visible: true }).first();
  await send.tap();
  await page.getByText('The hub did not answer. Try again.').waitFor();
  const [button, notice] = [await send.boundingBox(), await page.locator('#notice-bar').boundingBox()];
  assert.ok(notice.y >= 0 && notice.y + notice.height <= button.y, JSON.stringify({ button, notice }));
});

test('a link that the hub cannot open says so, and does not blame a permission', async (t) => {
  const server = await startServer(t, '--mode', 'local');
  const made = await publish(server, 'markdown', 'Findings of today');
  const { page } = await freshBrowser(t, server, 'iPhone 15', {
    path: ADDRESSES['the query address'](made), prepare: (page) => page.route(ARTIFACTS(''), (route) => route.fulfill({ status: 502, body: '' })),
  });
  await page.getByText('Could not open this artifact. The hub did not answer.').first().waitFor();
  const gone = await freshBrowser(t, server, 'iPhone 15', { path: '/mail?artifact=01a00000-0000-7000-8000-000000000000' });
  await gone.page.getByText('Artifact not found. It may have been deleted.').first().waitFor();
});

test('a sign-in screen closes when another tab signs in', async (t) => {
  const server = await startServer(t, '--mode', 'local');
  const { page, context } = await freshBrowser(t, server, 'iPad Pro 11');
  await page.locator('.thread-row').first().waitFor();
  const secret = 'first-secret-11';
  const other = await context.newPage();
  await other.goto(server.origin + '/mail');
  await other.locator('.thread-row').first().waitFor();
  const post = (path, body) => other.evaluate(async ([to, json]) => (await fetch(to, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json),
  })).status, [path, body]);
  assert.equal(await post('/api/auth/password', { new_password: secret }), 200);
  await context.clearCookies();
  await server.topic('Topic after the password');
  await page.locator('.auth-gate').waitFor();
  assert.equal(await post('/api/auth/login', { password: secret }), 200);
  await page.evaluate(() => {
    for (const visibility of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
      document.dispatchEvent(new Event('visibilitychange'));
    }
  });
  await page.locator('.auth-gate').waitFor({ state: 'detached' });
  await page.getByText('Topic after the password').first().waitFor();
});
