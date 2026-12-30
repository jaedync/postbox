// A new release of the hub while a tab is open, and a service worker that does not answer.
// WebKit keeps the scripts of a page in memory and can run them again after a reload without a question to the
// hub. A script of the old release then met the files of the new one, and the app never started (2026-12-22).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test, { after } from 'node:test';
import { browser, hub } from './stage_hub.mjs';

const current = (await (await fetch(`${hub.origin}/healthz`)).json()).ui_version;
const earlier = '0123456789abcdef';
const upstream = new URL(hub.origin);
const site = { release: current, asked: [], open: new Set() };

// Each page of the workspace and its first script.
const PAGES = { '/': 'channels.js', '/mail': 'app.js' };

// The hub behind this server seems to run an earlier release until site.release changes. In the earlier
// release the first script needs a name from state.js that the current release does not have.
const server = http.createServer((request, response) => {
  const old = site.release === earlier;
  const path = request.url.split('?')[0];
  site.asked.push(path);
  const headers = { ...request.headers, host: upstream.host, authorization: `Bearer ${hub.token}`, 'accept-encoding': 'identity' };
  if (headers.origin) headers.origin = hub.origin;
  const url = old ? request.url.replace(earlier, current) : request.url;
  const onward = http.request({ host: upstream.hostname, port: upstream.port, path: url, method: request.method, headers }, (answer) => {
    const rename = (text) => (old ? text.replaceAll(current, earlier) : text);
    const head = Object.fromEntries(Object.entries(answer.headers).map(([key, value]) => [key, typeof value === 'string' ? rename(value) : value]));
    delete head['content-length'];
    response.writeHead(answer.statusCode, head);
    if (old && Object.values(PAGES).some((script) => path.endsWith(`/src/${script}`))) response.write("import { onlyInTheEarlierRelease } from './state.js';\n");
    if (old && path.endsWith('/src/state.js')) response.write('export const onlyInTheEarlierRelease = 1;\n');
    if (/^(text|application)\//.test(head['content-type'] ?? '')) {
      answer.setEncoding('utf8');
      answer.on('data', (text) => response.write(rename(text)));
      answer.on('end', () => {
        if (path === '/sw.js') response.write("\nself.addEventListener('message', ({ data }) => { if (data === 'test:block') for (;;); });\n");
        response.end();
      });
    } else answer.pipe(response);
  });
  site.open.add(response);
  onward.on('error', () => response.destroy());
  response.on('close', () => { site.open.delete(response); onward.destroy(); });
  request.pipe(onward);
}).listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.closeAllConnections(); server.close(); });
const origin = `http://127.0.0.1:${server.address().port}`;

function release(version) {
  site.release = version;
  site.asked.length = 0;
  // A hub that starts again ends each open connection.
  for (const response of site.open) response.destroy();
}

const started = (page) => page.locator('html[data-startup="ready"]').waitFor({ timeout: 6_000 });
const version = (page) => page.locator('meta[name="postbox-ui-version"]').getAttribute('content');

async function openTab(t, path, options) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', ({ message }) => { if (/import|export/i.test(message)) errors.push(message); });
  t.after(async () => { await context.close(); assert.deepEqual(errors, []); });
  await page.goto(origin + path);
  await started(page);
  return page;
}

for (const path of Object.keys(PAGES)) test(`${path}: an open tab moves to a new release by itself`, async (t) => {
  release(earlier);
  const page = await openTab(t, path, { serviceWorkers: 'block' });
  assert.equal(await version(page), earlier);
  release(current);
  await page.locator(`meta[name="postbox-ui-version"][content="${current}"]`).waitFor({ state: 'attached', timeout: 15_000 });
  await started(page);
});

for (const path of Object.keys(PAGES)) for (const [name, again] of Object.entries({
  'a reload': (page) => page.reload({ waitUntil: 'commit' }),
  'the address again': (page) => page.goto(origin + path, { waitUntil: 'commit' }),
  'the way back': (page) => page.goBack({ waitUntil: 'commit' }),
})) {
  test(`${path} starts after a new release with ${name}`, async (t) => {
    release(earlier);
    const page = await openTab(t, path, { serviceWorkers: 'block' });
    if (name === 'the way back') await page.goto(`${origin}/healthz`);
    release(current);
    await again(page);
    await started(page);
    assert.equal(await version(page), current);
    const scripts = site.asked.filter((path) => path.endsWith('.js') && path !== '/sw.js');
    assert.ok(scripts.length > 20, `${scripts.length} scripts`);
    assert.deepEqual(scripts.filter((path) => !path.startsWith(`/ui/${current}/`)), []);
  });
}

for (const path of Object.keys(PAGES)) test(`${path}: a second start takes the scripts from the cache`, async (t) => {
  release(current);
  const page = await openTab(t, path, { serviceWorkers: 'block' });
  site.asked.length = 0;
  await page.goto(origin + path);
  await started(page);
  assert.ok(site.asked.includes(path));
  assert.deepEqual(site.asked.filter((path) => /\.(js|css|woff2)$/.test(path) && path !== '/sw.js'), []);
});

for (const path of Object.keys(PAGES)) test(`${path}: a service worker that does not answer cannot hold a page`, async (t) => {
  release(current);
  const page = await openTab(t, path);
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('./sw.js');
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await started(page);
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  await page.evaluate(() => navigator.serviceWorker.controller.postMessage('test:block'));
  await page.waitForTimeout(300);
  await page.reload({ waitUntil: 'commit', timeout: 5_000 });
  await started(page);
});
