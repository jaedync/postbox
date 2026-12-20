// cargo build -p postbox-cli && node web/test/html_artifacts_webkit.mjs
// Set HTML_ARTIFACT_SHOTS to save the reader and full-view screenshots.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { loadPlaywright } from './ux_stability_gate.mjs';
import { cancelledFetch } from './webkit-errors.mjs';

const target = resolve(process.env.CARGO_TARGET_DIR || join(import.meta.dirname, '../../target'));
const binary = resolve(process.env.POSTBOX_BIN || join(target, 'debug/postbox'));
const shots = process.env.HTML_ARTIFACT_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const { webkit, devices } = await loadPlaywright();
const browser = await webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER });
after(() => browser.close());

const mark = "document.documentElement.dataset.probe='ran';parent.document.documentElement.dataset.probe='ran'";
const remote = 'https://example.invalid/probe';
const font = readFileSync(new URL('../fonts/instrument-sans-latin.woff2', import.meta.url)).toString('base64');
const flag = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="12"><path fill="white" d="M0 0H20L12 6L20 12H0Z"/></svg>');
const prototype = `<!doctype html><html class="plan"><head><title>Trail &amp; tide</title>
  <meta http-equiv="refresh" content="0;url=${remote}"><base target="_top" href="${remote}">
  <link rel="stylesheet" href="${remote}"><script>${mark}</script>
  <style>
    @import '${remote}';
    @font-face { font-family: Trail; src: url(data:font/woff2;base64,${font}) format('woff2') }
    * { box-sizing:border-box }
    .plan body { margin:0; color:#173e39; background:#f5f4ea; font:16px/1.5 Trail,system-ui }
    header { display:flex; justify-content:space-between; padding:16px; color:white; background:#154a43 }
    main { padding:20px; background-image:url(${remote}) }
    h1 { font:36px/1.1 Georgia,serif; margin:0 0 16px }
    svg { display:block; width:100%; height:auto; margin:0 0 16px }
    label, button, summary { display:inline-block; min-height:44px; padding:10px; cursor:pointer }
    label { background:#dce8d5; border-radius:6px }
    #layers:checked + label { background:#173e39; color:white }
    aside { display:none; background:white; padding:12px }
    #layers:checked ~ aside { display:block }
    section { height:2000px }
    details div { height:30000px }
    nav a { color:inherit }
  </style></head>
  <body onload="${mark}"><header><strong><img src="data:image/svg+xml,${flag}" alt=""> Field notes</strong><nav><a href="#route" target="_top">Route</a> · <a href="#notes">Notes</a></nav></header>
  <main><h1 id="route">Cove walk</h1>
    <svg viewBox="0 0 310 96" onload="${mark}" aria-label="Cliff profile">
      <script>${mark}</script><foreignObject><img src="${remote}" onerror="${mark}"></foreignObject>
      <rect width="310" height="96" fill="#d6e7e3"/>
      <path d="M0 60L55 35L82 54L118 13L221 64L262 27L310 41V96H0Z" fill="#468272"/>
      <defs><path id="shore" d="M0 80L110 48L197 77L252 57L310 76V96H0Z"/></defs>
      <use id="ridge" href="#shore" fill="#154a43"/>
    </svg>
    <input id="layers" type="checkbox" hidden><label for="layers" onclick="${mark}">Show tide times</label>
    <aside>Low tide at 10:20</aside><details><summary>All walks</summary><div></div></details>
    <section id="notes"><p>Follow the cliff path to the bay.</p><table><tr><td>Distance</td><td>4 km</td></tr></table>
    <form action="${remote}" target="_top"><button type="submit" formaction="${remote}">Save</button></form>
    <a id="jump" href="javascript:${mark}" target="_top">Directions</a></section>
  </main></body></html>`;

async function publish(t) {
  const dir = mkdtempSync(join(target, 'html-live-'));
  const password = randomBytes(24).toString('hex');
  const env = { HOME: dir, POSTBOX_ADMIN_PASSWORD: password };
  let hub;
  t.after(async () => {
    if (hub?.pid && hub.exitCode === null && hub.signalCode === null) {
      const exited = once(hub, 'exit');
      hub.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const boot = spawnSync(binary, ['--data-dir', dir, 'token', 'bootstrap', '--principal', 'owner', '--label', 'html-test'], { env, encoding: 'utf8' });
  assert.equal(boot.status, 0, 'Failed to bootstrap the isolated hub');
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const addr = `${socket.address().address}:${socket.address().port}`;
  await new Promise((done, fail) => socket.close(error => error ? fail(error) : done()));
  const origin = `http://${addr}`;
  hub = spawn(binary, ['serve', '--mode', 'hub', '--addr', addr, '--data-dir', dir], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  const [banner] = await once(hub.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  assert.ok(banner.toString().includes(`listening (mode=hub) on ${origin}`));
  const res = await fetch(`${origin}/api/artifacts`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${JSON.parse(boot.stdout).token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Draft', kind: 'html', body: prototype, create_thread: false }),
  });
  assert.ok(res.ok, `Publish returned ${res.status}`);
  const { artifact, revision } = await res.json();
  assert.doesNotMatch(revision.rendered_html, /<script| on\w+=|javascript:|<foreignObject|<meta|<base|<link|target=|action=|example\.invalid/i);
  return { origin, password, id: artifact.id };
}

for (const profile of ['iPhone 15', 'iPad Pro 11']) {
  test(`${profile}: read and expand a published HTML prototype without active content`, async t => {
    const { origin, password, id } = await publish(t);
    const page = await browser.newPage({ ...devices[profile], serviceWorkers: 'allow' });
    t.after(() => page.close());
    page.setDefaultTimeout(8_000);
    const errors = [], requests = [], policyErrors = [], historyRequests = [];
    page.on('pageerror', error => { if (!cancelledFetch(error)) errors.push(error.message); });
    // WebKit blocks JS listeners even when the parent installs them inside the
    // scriptless child. Its browser console still reports any child CSP violations.
    page.on('console', msg => {
      if (/content.security.policy|securitypolicyviolation/i.test(msg.text())) policyErrors.push(msg.text().slice(0, 180));
    });
    await page.addInitScript(() => {
      if (window !== window.top) return;
      window.policyErrors = [];
      document.addEventListener('securitypolicyviolation', event => window.policyErrors.push(event.effectiveDirective));
    });
    await page.route(url => url.origin !== origin, route => {
      requests.push(route.request().url());
      return route.abort();
    });
    await page.goto(origin);
    try {
      await page.locator('#password-input').fill(password);
    } catch {
      throw new Error('Could not fill the hub sign-in form');
    }
    await page.getByRole('button', { name: 'Sign in' }).tap();
    await page.locator('#password-input').waitFor({ state: 'detached' });
    page.on('request', request => {
      if (request.frame() !== page.mainFrame() && new URL(request.url()).origin === origin) requests.push('frame request to the hub');
      if (request.url().endsWith(`/api/artifacts/${id}/revisions`)) historyRequests.push('revisions');
    });
    await page.goto(`${origin}/?artifact=${id}`);
    const frame = page.locator('.html-artifact-frame');
    const inside = frame.contentFrame();
    await inside.locator('label').waitFor();
    assert.equal(await frame.getAttribute('sandbox'), 'allow-same-origin');
    assert.equal(await page.locator('.thread-detail-title').innerText(), 'Trail & tide');
    const content = await frame.evaluate(async el => {
      const doc = el.contentDocument;
      await doc.fonts.ready;
      const style = tag => getComputedStyle(doc.querySelector(tag));
      const svg = doc.querySelector('svg').getBoundingClientRect();
      return { width: svg.width, height: svg.height, ridge: doc.querySelector('#ridge').getBBox().width,
        color: style('header').backgroundColor, image: doc.querySelector('img').naturalWidth,
        font: Array.from(doc.fonts).find(f => f.family === 'Trail')?.status,
        titleInBody: doc.body.innerText.includes('Trail & tide'), margin: style('body').margin,
        padding: style('body').padding, border: style('td').borderWidth };
    });
    assert.ok(content.width > 0 && content.height > 0 && content.ridge > 0, JSON.stringify(content));
    assert.equal(content.color, 'rgb(21, 74, 67)');
    assert.equal(content.image, 20);
    assert.equal(content.font, 'loaded');
    assert.equal(content.titleInBody, false);
    assert.deepEqual([content.margin, content.padding, content.border], ['0px', '0px', '0px']);
    const fits = () => page.waitForFunction(() => {
      const el = document.querySelector('.html-artifact-frame');
      const doc = el.contentDocument.documentElement;
      return el.clientHeight > 2000 && el.clientHeight < 3400 && doc.scrollHeight <= doc.clientHeight + 1;
    });
    await fits();
    const startHeight = await frame.evaluate(el => el.clientHeight);
    t.diagnostic(`SVG ${content.width} x ${content.height}; reader frame ${startHeight} CSS px`);
    const screenshot = async view => {
      if (shots) await page.screenshot({ path: join(shots, `${profile.replaceAll(' ', '-')}-${view}.png`) });
    };
    await screenshot('reader');
    // A disclosure or late font near the bottom must not send the reader to the top.
    await frame.evaluate(el => {
      el.closest('.detail-pane').scrollTop = 1200;
      el.contentDocument.querySelector('section').style.height = '2200px';
    });
    await page.waitForFunction(height => document.querySelector('iframe').clientHeight >= height + 190, startHeight);
    assert.ok(await frame.evaluate(el => el.closest('.detail-pane').scrollTop) >= 1199, 'reader position survives measurement');
    await frame.evaluate(el => {
      el.closest('.detail-pane').scrollTop = 0;
      el.contentDocument.querySelector('section').style.removeProperty('height');
    });
    await page.waitForFunction(height => document.querySelector('iframe').clientHeight === height, startHeight);
    await inside.locator('label').tap();
    await inside.locator('aside').waitFor();
    await fits();
    assert.ok(await frame.evaluate(el => el.clientHeight) > startHeight, 'the iframe grows when CSS reveals content');
    await inside.locator('summary').tap();
    await page.waitForFunction(() => document.querySelector('.html-artifact-frame').clientHeight > 5000);
    assert.ok(await frame.evaluate(el => el.clientHeight) <= 16384, 'very long documents scroll within the cap');
    await inside.locator('summary').tap();
    await fits();
    const open = page.getByRole('button', { name: 'Open full view' });
    const close = page.getByRole('button', { name: 'Close full view' });
    const policy = await frame.getAttribute('srcdoc');
    const address = page.url();
    await open.tap();
    await close.waitFor();
    const viewport = await frame.evaluate(el => {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, bottom: r.bottom, w: innerWidth, h: innerHeight };
    });
    assert.ok(viewport.left === 0 && viewport.width === viewport.w && viewport.top <= 80 && Math.abs(viewport.h - viewport.bottom) < 2, JSON.stringify(viewport));
    assert.equal(await frame.getAttribute('sandbox'), 'allow-same-origin');
    assert.equal(await frame.getAttribute('srcdoc'), policy);
    await inside.locator('aside').waitFor();
    await screenshot('full');
    await inside.locator('button').tap();
    await inside.locator('#jump').tap();
    await inside.getByText('Route', { exact: true }).tap();
    await page.waitForFunction(() => document.querySelector('iframe').contentDocument.URL === 'about:srcdoc#route');
    await close.tap();
    await open.waitFor();
    await page.waitForFunction(() => !history.state?.htmlFullView);
    await fits();
    await open.tap();
    await inside.locator('label').tap();
    await inside.locator('aside').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.textContent === 'Close full view');
    await page.keyboard.press('Escape');
    await open.waitFor();
    await page.waitForFunction(() => !history.state?.htmlFullView);
    await open.tap();
    await close.waitFor();
    await page.goBack();
    await open.waitFor();
    await fits();
    assert.equal(page.url(), address);
    // Child history also has a forward stack. Never count its length as the
    // distance back to the reader after the person has already gone back once.
    await page.evaluate(() => history.pushState({ reader: true }, ''));
    await open.tap();
    await inside.getByText('Route', { exact: true }).tap();
    await page.waitForFunction(() => document.querySelector('iframe').contentDocument.URL === 'about:srcdoc#route');
    await inside.getByText('Notes', { exact: true }).tap();
    await page.waitForFunction(() => document.querySelector('iframe').contentDocument.URL === 'about:srcdoc#notes');
    await page.evaluate(() => history.back());
    await page.waitForFunction(() => document.querySelector('iframe').contentDocument.URL === 'about:srcdoc#route' || !history.state?.htmlFullView);
    if (await close.isVisible()) await close.tap();
    await open.waitFor();
    await page.waitForFunction(() => !history.state?.htmlFullView);
    assert.equal(await page.evaluate(() => history.state?.reader), true, 'Close stopped at the reader');
    const checkProbe = () => frame.evaluate(el => el.contentDocument.documentElement.dataset.probe || document.documentElement.dataset.probe || 'blocked');
    assert.equal(await checkProbe(), 'blocked');
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => window.policyErrors), []);
    assert.deepEqual(policyErrors, []);
    assert.deepEqual(historyRequests, [], 'the reader must not re-render all old revisions just to show one');
    // Test the frame boundary independently, even if the upstream sanitizer misses markup.
    await frame.evaluate((el, { mark, remote }) => {
      el.srcdoc = el.srcdoc.replace('</head>', `<base href="${remote}" target="_top"><meta http-equiv="refresh" content="0;url=${remote}"></head>`)
        .replace('</body>', `<script>${mark}</script><svg onload="${mark}"><script>${mark}</script>
          <foreignObject><img src="${remote}" onerror="${mark}"></foreignObject></svg>
          <style>body{background:url(${remote})}</style><img src="${remote}" onerror="${mark}">
          <form action="${remote}" target="_top"><button id="probe" onclick="${mark}">Probe</button></form></body>`);
    }, { mark, remote });
    await inside.locator('#probe').tap();
    assert.equal(await checkProbe(), 'blocked');
    assert.equal(page.url(), address);
    assert.equal(page.context().pages().length, 1);
    assert.deepEqual(requests, []);
    // The browser's scrollHeight is at least the viewport. Short content must
    // shrink past that floor, and a width change must still remeasure its height.
    await frame.evaluate(el => {
      el.srcdoc = el.srcdoc.replace(/<title>[\s\S]*/, '<style>body{margin:0;height:200px}@media(max-width:260px){body{height:300px}}</style></head><body>Short</body></html>');
    });
    await page.waitForFunction(() => document.querySelector('iframe').clientHeight === 200);
    await frame.evaluate(el => { el.style.width = '240px'; });
    await page.waitForFunction(() => document.querySelector('iframe').clientHeight === 300);
    await frame.evaluate(el => {
      el.style.removeProperty('width');
      el.srcdoc = el.srcdoc.replace('height:200px', 'height:100vh');
    });
    await page.waitForFunction(() => document.querySelector('iframe').clientHeight > 400);
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await page.setViewportSize({ ...page.viewportSize(), height: 500 });
    await page.waitForFunction(() => document.querySelector('iframe').clientHeight <= 400);
    // WebKit can report the deliberately blocked top navigation as a page error.
    for (const error of errors) assert.match(error, /frame attempting navigation of the top-level window is sandboxed/);
  });
}
