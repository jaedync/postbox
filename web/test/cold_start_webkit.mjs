// The requests of a first visit, on a real server without a password.
//   cargo build -p postbox-cli && node --test web/test/cold_start_webkit.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshBrowser, signInScreens, startServer } from './lan_hub.mjs';

const LAN_SESSION = '/api/auth/lan-session';
const isScript = (path) => /^\/ui\/[0-9a-f]{16}\/src\//.test(path);

/** Opens `path` in a new browser and records each request from the first one. */
async function visit(t, server, path, prepare) {
  const sent = [];
  const { page, context } = await freshBrowser(t, server, 'iPhone 15', {
    path,
    prepare: async (page, context) => {
      page.on('request', (request) => sent.push({ path: new URL(request.url()).pathname, request }));
      await prepare?.(page, context);
    },
  });
  const refused = async () => {
    const answers = await Promise.all(sent.map(async ({ path, request }) => [path, (await request.response())?.status()]));
    return answers.filter(([, status]) => status === 401).map(([path]) => path);
  };
  return { page, context, sent, refused, paths: () => sent.map(({ path }) => path) };
}
const opened = async (page) => {
  await page.locator('.thread-detail-title').filter({ hasText: 'Findings of today', visible: true }).first().waitFor();
  // The photos are the last request of the first view.
  await page.waitForFunction(() => performance.getEntriesByType('resource').some(({ name }) => name.endsWith('/api/profile-photos')));
};

test('a first visit downloads each script once and sends no request that needs a session before it has one', async (t) => {
  const server = await startServer(t, '--mode', 'local');
  const made = await server.post('/api/artifacts', { title: 'Findings of today', kind: 'markdown', create_thread: true, body: '# Findings' });
  const first = await visit(t, server, `/a/${made.artifact.id}`);
  await opened(first.page);

  const scripts = first.paths().filter(isScript);
  assert.deepEqual(scripts.toSorted(), [...new Set(scripts)].sort(), 'no script is requested twice');
  const preloaded = await first.page.evaluate(() => [...document.querySelectorAll('link[rel="modulepreload"]')].map((link) => new URL(link.href).pathname));
  const late = scripts.filter((path) => !preloaded.includes(path));
  assert.deepEqual(late.map((path) => path.split('/').pop()).filter((name) => name !== 'paintings.js'), [], 'only a dynamic import comes later');
  assert.deepEqual(preloaded.filter((path) => !scripts.includes(path)), []);

  const calls = first.paths().filter((path) => path.startsWith('/api/'));
  assert.equal(calls[0], LAN_SESSION);
  assert.equal(calls.filter((path) => path === LAN_SESSION).length, 1);
  assert.deepEqual(await first.refused(), []);
  assert.deepEqual(await signInScreens(first.page), []);

  first.sent.length = 0;
  await first.page.reload();
  await opened(first.page);
  assert.ok(!first.paths().includes(LAN_SESSION), 'a browser with a session keeps it');
  assert.deepEqual(await first.refused(), []);
});

test('a refused LAN session opens the sign-in screen after one request for it', async (t) => {
  const server = await startServer(t, '--mode', 'local');
  const refuse = (route) => route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"sign in with the password"}' });
  const { page, paths } = await visit(t, server, '/', (page) => page.route(`**${LAN_SESSION}`, refuse));
  await page.locator('.auth-gate').waitFor();
  assert.equal(paths().filter((path) => path === LAN_SESSION).length, 1);
});
