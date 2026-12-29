// Exercise the first visible frame separately from a fully initialized app.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadPlaywright, startUxMockServer } from './ux_stability_gate.mjs';
import { resolveActiveTheme } from '../src/themes.js';

const { webkit, devices } = await loadPlaywright();
const root = fileURLToPath(new URL('../', import.meta.url));
const mock = await startUxMockServer(root);
const browser = await webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER });
const custom = { id:'deep-blue', appearance:'dark', background:'#101c32', foreground:'#e6f1ff' };
const scenarios = [
  ['dark', 'cassis', 'light'], ['light', 'postmark', 'dark'], ['system', 'catppuccin', 'dark'],
  ['system', 'nord', 'light'], ['light', 'custom', 'light', custom],
  ['system', 'custom', 'dark', {background:'invalid'}], ['blocked', 'airmail', 'dark'],
];

async function paint(page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    const style = getComputedStyle(root);
    return [style.getPropertyValue('--bg').trim(), style.colorScheme,
      ...Array.from(document.querySelectorAll('meta[name="theme-color"]'), m => m.content)];
  });
}

async function probe(options, [mode,presetId,system,customScheme]) {
  const page = await browser.newPage({...options, serviceWorkers:'block', colorScheme:system});
  const { compiled } = resolveActiveTheme({mode, presetId, customScheme, systemPrefersDark:system==='dark'});
  const bg = compiled['--bg'];
  const expected = [bg, compiled.colorScheme, bg, bg];
  const gate = Promise.withResolvers();
  page.setDefaultTimeout(6000);
  try {
    await page.addInitScript(({mode,presetId,customScheme}) => {
      if (mode === 'blocked') {
        Object.defineProperty(window, 'localStorage', {get(){throw new DOMException('Storage disabled','SecurityError')}});
        Object.defineProperty(window, 'sessionStorage', {get(){throw new DOMException('Storage disabled','SecurityError')}});
        return;
      }
      localStorage.setItem('postbox_theme', mode);
      localStorage.setItem('postbox_theme_preset', presetId);
      if (customScheme) localStorage.setItem('postbox.custom_theme.v1', JSON.stringify(customScheme));
    }, {mode,presetId,customScheme});
    await page.route('**/src/app.js', async route => { await gate.promise; await route.continue(); });
    await page.goto(mock.url + '/?demo=1', {waitUntil:'commit'});
    await page.locator('.app-shell').waitFor({state:'attached'});
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    assert.deepEqual(await paint(page), expected, 'before app.js: '+presetId);
    assert.equal(await page.locator('.app-shell').isVisible(), false);
    await page.locator('#startup').waitFor();
    gate.resolve();
    await page.locator('.thread-row').first().waitFor();
    assert.deepEqual(await paint(page), expected, 'after app.js: '+presetId);
    assert.equal(await page.locator('#startup').isVisible(), false);
    await page.goto(mock.url + '/landing.html');
    await page.locator('#signin-btn').waitFor();
    assert.deepEqual(await paint(page), expected, 'sign in: '+presetId);
  } finally {gate.resolve(); await page.close()}
}

async function slowSheet(options) {
  const page = await browser.newPage({...options,serviceWorkers:'block'});
  const gate = Promise.withResolvers();
  page.setDefaultTimeout(4500);
  try {
    await page.route('**/styles.css', async route => { await gate.promise; await route.continue(); });
    await page.goto(mock.url+'/?demo=1', {waitUntil:'commit'});
    await page.locator('#startup .wordmark').waitFor();
    // Playwright screenshots normally wait for fonts, which depend on the held CSS.
    await page.waitForFunction(() => {
      const word = document.querySelector('#startup .wordmark');
      return getComputedStyle(word).opacity === '1' && word.getBoundingClientRect().height > 0;
    });
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await page.locator('.app-shell').isVisible(),false);
    gate.resolve();
    await page.locator('.thread-row').first().waitFor();
  } finally {gate.resolve();await page.close()}
}

async function delayedInbox(options) {
  const page = await browser.newPage({...options,serviceWorkers:'block'});
  const gate = Promise.withResolvers();
  page.setDefaultTimeout(4000);
  try {
    await page.route('**/api/threads', async route=>{await gate.promise;await route.continue()});
    await page.route('**/api/events/ticket', route=>route.fulfill({status:401,json:{}}));
    await page.goto(mock.url+'/#/thread/t-ux-3',{waitUntil:'commit'});
    const password = page.locator('#auth-password-input');
    await password.waitFor();
    assert.equal(await page.locator('#startup').isVisible(),false);
    const response=page.waitForResponse('**/api/threads');
    gate.resolve();
    await (await response).finished();
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    assert.ok(await password.isVisible(), 'a stale list cannot dismiss sign-in');
    assert.equal(new URL(page.url()).hash,'#/thread/t-ux-3');
  } finally {gate.resolve();await page.close()}
}

async function retry(options, path) {
  const page = await browser.newPage({...options,serviceWorkers:'block'});
  page.setDefaultTimeout(6000);
  try {
    // The recovery must also work in a Safari that has no AbortSignal.timeout.
    await page.addInitScript(() => { delete AbortSignal.timeout; });
    // WebKit can retry a failed speculative preload during the same navigation.
    await page.route('**/'+path, route=>route.abort());
    const requests = [];
    page.on('request', r => { if (new URL(r.url()).pathname.startsWith('/api/')) requests.push(r.method()); });
    await page.goto(mock.url+'/#/thread/t-ux-3');
    const reload = page.getByRole('button',{name:'Reload Postbox'});
    await reload.waitFor();
    assert.equal(await page.locator('.app-shell').isVisible(), false);
    await page.keyboard.press('Backspace');
    assert.deepEqual(requests, [], path+' failure must not start the app');
    assert.equal(new URL(page.url()).hash,'#/thread/t-ux-3');
    await page.unroute('**/'+path);
    await reload.tap();
    await page.locator('html[data-startup="ready"] #forum-stream').waitFor();
    // An opened link keeps its address, so Back, Forward and reload return to it.
    assert.equal(new URL(page.url()).hash,'#/thread/t-ux-3');
    assert.equal(await page.locator('#startup').isVisible(),false);
  } finally {await page.close()}
}

// On narrow screens, opening a thread first would hide the startup bug. Split Mail opens one automatically.
async function firstAgentsVisit(options) {
  const page = await browser.newPage({...options, serviceWorkers:'block'});
  page.setDefaultTimeout(6000);
  try {
    await page.goto(mock.url);
    await page.locator('.thread-row').first().waitFor();
    const { width } = options.viewport;
    if (width >= 768 && width < 1024) await page.tap('#menu-btn');
    await page.tap(width < 768 ? '[data-mobile-tab="agents"]' : '#nav-agents-btn');
    const workspace = page.locator('.agents-workspace');
    await workspace.locator('.forum-topic-row').first().waitFor();
    assert.ok(await workspace.isVisible(), 'Agents workspace at ' + width);
    const filter = workspace.getByRole('combobox', {name:'Filter conversations'});
    assert.ok(await filter.isVisible(), 'Conversation filter at ' + width);
  } finally {await page.close()}
}

try {
  const phone = devices['iPhone 15'];
  const tablet = devices['iPad Pro 11'];
  const large = {...tablet, viewport:{width:1024,height:1366}};
  for (const options of [phone, tablet, large]) await firstAgentsVisit(options);
  for (const options of [phone, large]) {
    await delayedInbox(options);
    await slowSheet(options);
    for (const scenario of scenarios) await probe(options,scenario);
    for (const path of ['src/app.js','src/themes.js','styles.css','agents.css']) await retry(options,path);
    console.log(browser.version(),options.viewport,scenarios.length,'startup and sign-in palettes, script and stylesheet recovery passed');
  }
} finally {await browser.close();mock.closeAll()}
