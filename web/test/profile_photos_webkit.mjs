// Synthetic server and PNGs only. Uses the WebKit launcher from touch_gate.mjs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadPlaywright, startUxMockServer } from './ux_stability_gate.mjs';
import { makeTouchData } from './touch_gate.mjs';
import { cancelledFetch } from './webkit-errors.mjs';

const { webkit, devices } = await loadPlaywright();
const browser = await webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER, headless: true });
const web = fileURLToPath(new URL('../', import.meta.url));
const png = await readFile(new URL('../favicon-32.png', import.meta.url));
const agent = { handle: 'reviewer-1', via: 'agent', revision: '00000000-0000-7000-8000-000000000000' };

async function run(options) {
  const data = makeTouchData();
  data.threads[0].contributors = [agent, { handle: 'owner', via: 'human' }];
  const mock = await startUxMockServer(web, data);
  const page = await browser.newPage({ ...options, serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', error => { if (!cancelledFetch(error)) errors.push(error.message); });
  page.setDefaultTimeout(5000);
  const writes = [];
  let human = null;
  let failNext = false;
  const release = Promise.withResolvers();
  try {
    await page.route('**/api/profile-photos', route => route.fulfill({ json: human ? [agent, human] : [agent] }));
    await page.route('**/api/profile-photos/*', route => route.fulfill({ body: png, contentType: 'image/png' }));
    data.photoChange = async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      writes.push({ method: req.method, headers: req.headers, body: Buffer.concat(chunks) });
      if (failNext) { failNext = false; res.writeHead(503); return res.end(); }
      if (writes.length === 5) await release.promise;
      const revision = req.method === 'PUT' ? `00000000-0000-7000-8000-00000000000${writes.length}` : null;
      const entry = { via: 'human', handle: 'owner', revision };
      human = revision ? entry : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(entry));
    };
    await page.goto(mock.url);
    const press = async locator => options.hasTouch ? locator.tap() : locator.click();
    const button = name => page.getByRole('button', { name, exact: true });
    await page.locator('#sync-status[data-sync="live"]').waitFor({ state: 'attached' });
    await press(page.locator(options.hasTouch ? '[data-mobile-tab="agents"]' : '#nav-agents-btn'));
    await page.locator('.contributor-stack .avatar-agent[data-photo]').first().waitFor({ state: 'attached' });
    await press(page.locator(options.hasTouch ? '[data-mobile-tab="settings"]' : '#nav-settings-btn'));
    const editor = page.locator('#photo-settings');
    const input = editor.locator('input[type=file]');
    await button('Choose photo').waitFor();
    const setFile = (buffer, mimeType = 'image/png') => input.setInputFiles({ name: 'pic.png', mimeType, buffer });
    await setFile(Buffer.from('<svg/>'));
    await editor.locator('[role=status]').filter({ hasText: /PNG/ }).waitFor();
    await setFile(png);
    await editor.locator('canvas').waitFor();
    await press(button('Cancel'));
    assert.equal(writes.length, 0);
    const jpeg = await page.evaluate(() => {
      const square = document.createElement('canvas');
      square.width = 1200; square.height = 800;
      const ctx = square.getContext('2d');
      ctx.fillStyle = 'red'; ctx.fillRect(450, 300, 300, 200);
      return square.toDataURL('image/jpeg').split(',')[1];
    });
    await setFile(Buffer.from(jpeg, 'base64'), 'image/jpeg');
    const preview = editor.locator('canvas');
    await preview.waitFor();
    const pixels = () => preview.evaluate(canvas => Array.from(canvas.getContext('2d').getImageData(42, 72, 1, 1).data));
    const initial = await pixels();
    await editor.getByRole('slider').evaluate(el => { el.value = '4'; el.dispatchEvent(new Event('input')); });
    assert.notDeepEqual(await pixels(), initial, 'zoom must update the canvas');
    if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/photo-${options.hasTouch ? 'phone' : 'desktop'}.png` });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    failNext = true;
    await press(button('Save photo'));
    await editor.locator('[role=status]').filter({ hasText: /try again/i }).waitFor();
    assert.equal(await preview.isVisible(), true);
    await press(button('Save photo'));
    await editor.locator('.avatar-human[data-photo]').waitFor();
    const uploaded = writes[1].body;
    assert.equal(uploaded.subarray(0,8).equals(png.subarray(0,8)), true);
    assert.equal(uploaded.readUInt32BE(16), 192);
    assert.equal(uploaded.readUInt32BE(20), 192);
    assert.equal(writes[1].headers['x-postbox-photo-for'], 'human:owner');
    await button('Replace photo').waitFor();
    await setFile(png);
    await press(button('Save photo'));
    await button('Replace photo').waitFor();
    await press(button('Remove photo'));
    await press(button('Cancel'));
    await press(button('Remove photo'));
    await press(button('Remove'));
    await button('Choose photo').waitFor();
    assert.equal(await page.locator('.avatar-human[data-photo]').count(), 0);
    assert.equal(await editor.locator('.avatar-human circle').count(), 2);
    assert.deepEqual(writes.map(r => r.method), ['PUT','PUT','PUT','DELETE']);
    // A slow response can finish after Settings has been reopened.
    await setFile(png);
    const started = page.waitForRequest('**/api/me/photo');
    await press(button('Save photo'));
    await started;
    await press(page.locator(options.hasTouch ? '[data-mobile-tab="agents"]' : '#nav-agents-btn'));
    await press(page.locator(options.hasTouch ? '[data-mobile-tab="settings"]' : '#nav-settings-btn'));
    await editor.waitFor();
    release.resolve();
    await editor.locator('.avatar-human[data-photo]').waitFor();
    await button('Replace photo').waitFor();
    assert.deepEqual(errors, []);
    console.log(`Photo controls and private avatars passed in WebKit: ${options.hasTouch ? 'phone' : 'desktop'}.`);
  } finally {
    release.resolve();
    await page.close();
    mock.closeAll();
  }
}
try {
  await run(devices['iPhone 15']);
  await run({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
} finally { await browser.close(); }
