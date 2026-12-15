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
  ['system', 'custom', 'dark', {background:'invalid'}], ['blocked', 'letterpress', 'dark'],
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

async function retry(options, path) {
  const page = await browser.newPage({...options,serviceWorkers:'block'});
  page.setDefaultTimeout(6000);
  try {
    // WebKit can retry a failed speculative preload during the same navigation.
    await page.route('**/'+path, route=>route.abort());
    await page.goto(mock.url+'/?demo=1');
    const reload = page.getByRole('button',{name:'Reload Postbox'});
    await reload.waitFor();
    assert.equal(await page.locator('.app-shell').isVisible(), false);
    await page.unroute('**/'+path);
    await reload.tap();
    await page.locator('.thread-row').first().waitFor();
    assert.equal(await page.locator('#startup').isVisible(),false);
  } finally {await page.close()}
}

try {
  for (const options of [devices['iPhone 15'], {...devices['iPad Pro 11'],viewport:{width:1024,height:1366}}]) {
    for (const scenario of scenarios) await probe(options,scenario);
    for (const path of ['src/app.js','src/themes.js','styles.css','agents.css']) await retry(options,path);
    console.log(browser.version(),options.viewport,scenarios.length,'startup and sign-in palettes, script and stylesheet recovery passed');
  }
} finally {await browser.close();mock.closeAll()}
